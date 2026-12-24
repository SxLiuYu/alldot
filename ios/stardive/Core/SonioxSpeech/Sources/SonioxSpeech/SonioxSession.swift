import Foundation
import StardiveProtocol

/// One recognition session: keeps a Soniox stream open, feeds it audio in order, turns its replies
/// into speech events, and replaces the stream when it fails.
///
/// A replacement stream first receives the previous stream's unconfirmed audio (see `AudioLedger`),
/// so a reconnection neither loses nor repeats speech. Only refusals that retrying cannot fix
/// (bad key, exhausted balance, invalid settings) end the session early.
actor SonioxSession {
    struct Settings: Sendable {
        var apiKey: String
        var model: String
        var languageHints: [String]
        var endpoint: SonioxEndpointSettings
    }

    struct Timing: Sendable {
        /// How often to ping Soniox. A ping still unanswered when the next one is due means the
        /// connection is lost, as Soniox advises. Pings also keep a stream without audio within
        /// Soniox's 20-second idle timeout.
        var pingInterval: Duration = .seconds(5)
        /// The waits before successive attempts to open a replacement stream; the last one repeats.
        /// The count resets once a stream answers.
        var reconnectDelays: [Duration] = [.zero, .milliseconds(250), .milliseconds(500), .seconds(1), .seconds(2), .seconds(5)]
        /// How long `stop()` waits for Soniox to transcribe the audio already sent.
        var finishTimeout: Duration = .seconds(3)
        /// How much audio may wait for a connection before the session fails.
        var maxBacklog: Duration = .seconds(300)
        /// How much sent, unconfirmed audio is kept to resend on a replacement stream.
        var replayLimit: Duration = .seconds(30)
    }

    private enum Phase { case idle, running, stopping, ended }

    private struct Connection {
        let id: Int
        let socket: any SonioxSocket
        var pingsSent = 0
        /// The highest ping id answered.
        var pingsAnswered = 0
        var pinger: Task<Void, Never>?
        var processedMs = 0.0
        var awaitingFinalize = false
    }

    private let settings: Settings
    private let timing: Timing
    private let makeSocket: @Sendable (URLRequest) -> any SonioxSocket
    private let events: AsyncStream<SpeechEvent>.Continuation
    private let audio: AsyncStream<Data>
    private let audioInput: AsyncStream<Data>.Continuation

    private var phase = Phase.idle
    private var startRequest = ""
    private var bytesPerSecond = 0
    private var ledger = AudioLedger(replayLimit: 0)
    private var assembler: UtteranceAssembler
    private var connection: Connection?
    private var connectionCount = 0
    private var failedAttempts = 0
    private var startWaiter: CheckedContinuation<Void, Error>?
    /// Whether the current stream has sent its last response, or the wait for it is over.
    private var reachedEndOfStream = false
    private var endOfStreamWaiter: CheckedContinuation<Void, Never>?
    /// Further `stop()` calls made while one is finishing the session; they return when it ends.
    private var stopWaiters: [CheckedContinuation<Void, Never>] = []
    private var pump: Task<Void, Never>?
    private var reconnection: Task<Void, Never>?
    private var fallback: (deadline: ContinuousClock.Instant, task: Task<Void, Never>)?
    private var waitingForAudio: (deadline: ContinuousClock.Instant, bytes: Int)?

    /// - Parameters:
    ///   - events: where speech events go; finished when the session ends.
    ///   - audio: the PCM chunks appended by the recognizer, fed through `audioInput`.
    init(
        settings: Settings,
        timing: Timing,
        makeSocket: @escaping @Sendable (URLRequest) -> any SonioxSocket,
        events: AsyncStream<SpeechEvent>.Continuation,
        audio: AsyncStream<Data>,
        audioInput: AsyncStream<Data>.Continuation
    ) {
        self.settings = settings
        self.timing = timing
        self.makeSocket = makeSocket
        self.events = events
        self.audio = audio
        self.audioInput = audioInput
        assembler = UtteranceAssembler(fallbackDelay: settings.endpoint.fallbackDelay)
    }

    // MARK: - Lifecycle

    /// Opens the first stream and returns once Soniox has answered it. Throws `SonioxError` if
    /// Soniox refuses the session; returns anyway if the network fails, and keeps reconnecting.
    func start(sampleRate: Double) async throws {
        switch phase {
        case .idle: break
        // Every start connects at least once, so a session that ended without a connection was
        // stopped before it started.
        case .ended where connectionCount == 0: throw SonioxError.stopped
        default: throw SonioxError.alreadyStarted
        }
        guard sampleRate >= 1, sampleRate <= 1_000_000, sampleRate == sampleRate.rounded() else {
            throw SonioxError.invalidSampleRate(sampleRate)
        }
        phase = .running
        bytesPerSecond = Int(sampleRate) * 2
        startRequest = SonioxRequest.start(
            model: settings.model, languageHints: settings.languageHints,
            sampleRate: Int(sampleRate), endpoint: settings.endpoint
        )
        ledger = AudioLedger(replayLimit: bytes(in: timing.replayLimit))
        pump = Task { [audio] in
            for await chunk in audio { self.enqueue(chunk) }
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            startWaiter = continuation
            connect()
        }
    }

    /// Sends the remaining audio and waits up to `Timing.finishTimeout` for Soniox to transcribe it,
    /// then emits any pending text as a last utterance and finishes the events. During a
    /// reconnection there is no stream to finish: what was recognized so far is emitted, and audio
    /// still waiting to be sent is dropped. A call made while another is stopping returns when that
    /// one has finished.
    func stop() async {
        switch phase {
        case .running:
            break
        case .stopping:
            await withCheckedContinuation { stopWaiters.append($0) }
            return
        case .idle:
            end()
            return
        case .ended:
            return
        }
        phase = .stopping
        resolveStart(SonioxError.stopped)
        reconnection?.cancel()
        audioInput.finish()
        await pump?.value
        if let connection, !reachedEndOfStream {
            connection.pinger?.cancel()
            connection.socket.send(.text(SonioxRequest.endOfStream))
            await waitForEndOfStream()
        }
        guard phase == .stopping else { return }
        if let utterance = assembler.finish() { events.yield(utterance) }
        end()
    }

    /// Ends the session at once, without waiting for transcripts.
    func cancel() {
        guard phase != .ended else { return }
        resolveStart(SonioxError.stopped)
        end()
    }

    // MARK: - Audio

    private func enqueue(_ chunk: Data) {
        guard phase == .running || phase == .stopping else { return }
        ledger.append(chunk)
        if let connection {
            for frame in ledger.takeUnsent() { connection.socket.send(.binary(frame)) }
        } else if ledger.backlog > bytes(in: timing.maxBacklog) {
            fail(.unreachable(bufferedSeconds: Int(timing.maxBacklog / .seconds(1))))
        }
    }

    private func bytes(in duration: Duration) -> Int {
        Int(duration / .seconds(1) * Double(bytesPerSecond)) & ~1
    }

    // MARK: - Connections

    private func connect() {
        connectionCount += 1
        let id = connectionCount
        let socket = makeSocket(SonioxRequest.connection(apiKey: settings.apiKey))
        reachedEndOfStream = false
        socket.send(.text(startRequest))
        // Its pong shows that Soniox accepted the start request.
        socket.send(.text(SonioxRequest.ping(id: 1)))
        for frame in ledger.beginStream() { socket.send(.binary(frame)) }
        connection = Connection(id: id, socket: socket, pingsSent: 1, pinger: Task { await self.keepPinging(connectionID: id) })
        Task { await self.receive(from: socket, connectionID: id) }
        if id > 1 {
            assembler.streamRestarted(at: .now)
            scheduleFallback()
        }
    }

    private func receive(from socket: any SonioxSocket, connectionID id: Int) async {
        while true {
            let message: SonioxSocketMessage
            do {
                message = try await socket.receive()
            } catch {
                connectionEnded(id, error: error)
                return
            }
            guard connection?.id == id else { return }
            handle(message)
        }
    }

    private func keepPinging(connectionID id: Int) async {
        while true {
            do { try await Task.sleep(for: timing.pingInterval) } catch { return }
            guard phase == .running, var connection, connection.id == id else { return }
            guard connection.pingsAnswered >= connection.pingsSent else {
                replaceStream()
                return
            }
            connection.pingsSent += 1
            connection.socket.send(.text(SonioxRequest.ping(id: connection.pingsSent)))
            self.connection = connection
        }
    }

    private func handle(_ message: SonioxSocketMessage) {
        guard case let .text(text) = message else { return }
        let parsed: SonioxServerMessage?
        do {
            parsed = try SonioxServerMessage.parse(text)
        } catch {
            fail(.unreadableMessage(String(text.prefix(120))))
            return
        }
        switch parsed {
        case nil:
            return
        case let .pong(id):
            if var connection {
                connection.pingsAnswered = max(connection.pingsAnswered, id ?? connection.pingsSent)
                self.connection = connection
            }
            streamAnswered()
        case let .error(error):
            if phase == .stopping {
                // Such as "No audio received." when a session ends before any audio.
                endOfStream()
            } else if error.isRetryable {
                replaceStream()
            } else {
                fail(.refused(code: error.code, message: error.message))
            }
        case let .transcript(transcript):
            streamAnswered()
            connection?.processedMs = transcript.totalAudioMs
            if transcript.tokens.contains(where: { $0.isFinal && $0.text == SonioxToken.finalizeMarker }) {
                connection?.awaitingFinalize = false
            }
            ledger.confirm(throughStreamByte: Int(transcript.finalAudioMs * Double(bytesPerSecond) / 1000) & ~1)
            for event in assembler.consume(transcript.tokens, at: .now) { events.yield(event) }
            scheduleFallback()
            if transcript.finished { endOfStream() }
        }
    }

    private func streamAnswered() {
        failedAttempts = 0
        resolveStart(nil)
    }

    private func connectionEnded(_ id: Int, error: Error) {
        guard connection?.id == id else { return }
        if phase == .stopping {
            endOfStream()
        } else if let status = (error as? SonioxSocketError)?.httpStatus, (400...403).contains(status) {
            fail(.refused(code: status, message: "\(error)"))
        } else {
            replaceStream()
        }
    }

    /// Closes the current stream and opens another after a backoff delay. Unconfirmed audio waits
    /// in the ledger meanwhile.
    private func replaceStream() {
        dropConnection()
        // start() returns; the session keeps trying in the background.
        resolveStart(nil)
        let delay = timing.reconnectDelays[min(failedAttempts, timing.reconnectDelays.count - 1)]
        failedAttempts += 1
        reconnection = Task {
            do { try await Task.sleep(for: delay) } catch { return }
            guard self.phase == .running, self.connection == nil else { return }
            self.connect()
        }
    }

    private func dropConnection() {
        guard let connection else { return }
        connection.pinger?.cancel()
        connection.socket.close()
        self.connection = nil
        waitingForAudio = nil
        ledger.streamEnded()
    }

    // MARK: - Local fallback endpoint

    private func scheduleFallback() {
        let deadline = assembler.fallbackDeadline
        if waitingForAudio?.deadline != deadline { waitingForAudio = nil }
        guard deadline != fallback?.deadline else { return }
        fallback?.task.cancel()
        fallback = nil
        guard let deadline, connection?.awaitingFinalize == false else { return }
        if waitingForAudio != nil {
            fallbackDue()
            return
        }
        let task = Task {
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            self.fallbackDue()
        }
        fallback = (deadline, task)
    }

    /// Without a connection the fallback waits: the next stream restarts its delay.
    private func fallbackDue() {
        fallback = nil
        guard phase == .running, let connection, let deadline = assembler.fallbackDeadline else { return }
        // A quiet socket isn't evidence of silence. Wait for progress through the audio
        // present at expiry, not a moving target as more mic buffers arrive.
        let sent = ledger.streamBytesSent
        let target = waitingForAudio?.bytes ?? sent
        let processed = connection.processedMs * Double(bytesPerSecond) / 1000
        guard processed >= Double(target) else {
            waitingForAudio = (deadline, target)
            return
        }
        waitingForAudio = nil
        if processed < Double(sent) {
            // New audio is in flight. Let the final tokens close this utterance; dropping
            // everything through <fin> here could swallow the end of the command.
            self.connection?.awaitingFinalize = true
            connection.socket.send(.text(SonioxRequest.finalize))
            return
        }
        guard let utterance = assembler.expireFallback(at: .now) else {
            scheduleFallback()
            return
        }
        connection.socket.send(.text(SonioxRequest.finalize))
        // The utterance covers all audio sent so far; resending it after a reconnection would
        // transcribe it twice.
        ledger.confirmSent()
        events.yield(utterance)
    }

    // MARK: - Ending

    private func waitForEndOfStream() async {
        guard !reachedEndOfStream else { return }
        let timeout = Task {
            do { try await Task.sleep(for: timing.finishTimeout) } catch { return }
            self.endOfStream()
        }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            endOfStreamWaiter = continuation
        }
        timeout.cancel()
    }

    private func endOfStream() {
        reachedEndOfStream = true
        endOfStreamWaiter?.resume()
        endOfStreamWaiter = nil
    }

    private func fail(_ error: SonioxError) {
        guard phase != .ended else { return }
        if startWaiter != nil {
            resolveStart(error)
        } else {
            events.yield(.failed(error.description))
        }
        end()
    }

    private func resolveStart(_ error: Error?) {
        guard let waiter = startWaiter else { return }
        startWaiter = nil
        if let error { waiter.resume(throwing: error) } else { waiter.resume() }
    }

    private func end() {
        phase = .ended
        reconnection?.cancel()
        fallback?.task.cancel()
        fallback = nil
        if let connection {
            connection.pinger?.cancel()
            connection.socket.close()
        }
        connection = nil
        audioInput.finish()
        events.finish()
        endOfStream()
        for waiter in stopWaiters { waiter.resume() }
        stopWaiters = []
    }
}
