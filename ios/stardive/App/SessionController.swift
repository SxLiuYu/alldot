import ActionModels
import AgentLoop
import AVFoundation
import Combine
import Foundation
import RunnerClient
import SonioxSpeech
import StardiveProtocol
import UIKit

/// One voice session: microphone and speech in, actions on the phone, Dynamic Island out.
@MainActor
final class SessionController: ObservableObject {
    typealias Phase = StardiveActivityAttributes.Phase

    enum Failure: Error, CustomStringConvertible {
        case microphoneDenied
        case noModelKey
        case missingKey(String)

        var description: String {
            switch self {
            case .microphoneDenied: String(localized: "Microphone access was denied.")
            case .noModelKey: String(localized: "Add an OpenRouter API key or a Charlie bridge token in Settings to start.")
            case .missingKey(let provider): String(localized: "Missing \(provider) API key. Add it in Settings, fill the Charlie bridge token, or choose another model.")
            }
        }
    }

    static let shared = SessionController()

    let actionCatalog = ActionCatalog()
    @Published var actionChoice = ActionChoice(rawValue: UserDefaults.standard.string(forKey: "actionModel") ?? "") ?? .automatic {
        didSet { UserDefaults.standard.set(actionChoice.rawValue, forKey: "actionModel") }
    }
    @Published var voiceChoice = VoiceChoice(rawValue: UserDefaults.standard.string(forKey: "voiceModel") ?? "") ?? .automatic {
        didSet { UserDefaults.standard.set(voiceChoice.rawValue, forKey: "voiceModel") }
    }
    @Published var skipActionCountdowns = UserDefaults.standard.bool(forKey: "skipActionCountdowns") {
        didSet { UserDefaults.standard.set(skipActionCountdowns, forKey: "skipActionCountdowns") }
    }
    @Published private(set) var isStarting = false
    @Published private(set) var isStopping = false
    @Published private(set) var isRunning = false
    var canConfigure: Bool { !isRunning && !isStarting && !isStopping }
    @Published private(set) var phase: Phase = .listening
    @Published private(set) var label = String(localized: "Idle")
    @Published private(set) var heard = ""
    @Published private(set) var utterances: [String] = []
    @Published private(set) var problem = ""
    @Published private(set) var level: Float = 0

    private let mic = MicCapture()
    private var appleSpeech: SpeechPipeline?
    private var inputMonitor: AudioInputMonitor?
    private var speechTask: Task<Void, Never>?
    private var speechName = "off"
    private let island = IslandController()
    private let speaker = SpeechSpeaker()
    private var voiceSessionId = UUID().uuidString.lowercased()
    private var recognizer: (any SpeechRecognizing)?
    private var loop: AgentLoop?
    private var phone: RunnerClient?
    private var work: [Task<Void, Never>] = []
    private var meter: Timer?
    private var startup: Task<Void, Error>?
    private var startedAt: Date?
    private var modelName = ""
    private var lastTask: TaskMetrics?
    private var log = SessionLog()
    /// Short-lived cache of the runner's lock state, refreshed on voice input.
    private var lockState: (checkedAt: Date, locked: Bool)?
    private var pendingResults: [CharlieClient.PhoneResult] = []
    private var handledResultIDs: Set<String> = []

    private init() {
        NotificationCenter.default.addObserver(forName: .stardiveStopRequested, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.stop() }
        }
        NotificationCenter.default.addObserver(forName: .stardiveCancelRequested, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in await self?.loop?.cancelPendingConfirmation() }
        }
    }

    // MARK: - Lifecycle

    func settingsDidChange() {
        if canConfigure { problem = "" }
    }

    /// `listening: false` starts a test session: the microphone runs only to keep the app alive
    /// in the background, and nothing it picks up is recognised or sent anywhere.
    func start(listening: Bool = true) async {
        guard canConfigure else { return }
        isStarting = true
        defer {
            startup = nil
            isStarting = false
        }
        problem = ""
        utterances = []
        pendingResults = []
        handledResultIDs = []
        voiceSessionId = UUID().uuidString.lowercased()
        lastTask = nil
        lockState = nil
        log.add("session started")
        phase = .thinking
        label = String(localized: "Starting")
        heard = ""
        let startup = Task {
            let model = try makeModel()
            if listening { try prepareSpeech() }
            guard await AVAudioApplication.requestRecordPermission() else { throw Failure.microphoneDenied }
            try Task.checkCancellation()
            await island.start(.init(phase: .thinking, label: String(localized: "Starting"), heard: ""))
            try Task.checkCancellation()
            let phone = try await connectRunner()
            try Task.checkCancellation()
            self.phone = phone
            var config = AgentLoopConfig()
            if skipActionCountdowns { config.confirmationSeconds = 0 }
            let loop = AgentLoop(phone: LoggedPhone(phone: phone, log: log), model: model, config: config)
            self.loop = loop
            modelName = model.name
            if listening {
                try await startListening(loop: loop)
            } else {
                try mic.start()
                log.add("test session: speech is not recognised")
            }
            follow(loop)
        }
        self.startup = startup
        do {
            try await startup.value
            if startup.isCancelled { throw CancellationError() }
        } catch {
            if !startup.isCancelled { problem = describe(error) }
            await teardown()
            await island.end()
            label = String(localized: "Idle")
            return
        }

        isRunning = true
        monitorInput(listening: listening)
        startedAt = .now
        if !island.lastError.isEmpty { problem = island.lastError }
        meter = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.isRunning else { return }
                let stats = self.mic.stats
                self.inputMonitor?.check(buffers: stats.buffers)
                if self.inputMonitor?.paused == false, self.level != stats.level {
                    self.level = stats.level
                }
            }
        }
    }

    func stop() async {
        if let startup {
            startup.cancel()
            await recognizer?.stop()
            return
        }
        guard isRunning else { return }
        isStopping = true
        defer { isStopping = false }
        isRunning = false
        await teardown()
        level = 0
        label = String(localized: "Idle")
        await island.end()
    }

    private func teardown() async {
        meter?.invalidate()
        meter = nil
        inputMonitor?.stop()
        inputMonitor = nil
        work.forEach { $0.cancel() }
        work = []
        pendingResults = []
        handledResultIDs = []
        speaker.stop()
        UIApplication.shared.isIdleTimerDisabled = false
        lockState = nil
        let recognizer = detachInput()
        speechName = "off"
        let previous = loop
        loop = nil
        phone = nil
        await previous?.stop()
        await recognizer?.stop()
    }

    private func detachInput() -> (any SpeechRecognizing)? {
        speechTask?.cancel()
        speechTask = nil
        mic.stop()
        appleSpeech?.stop()
        appleSpeech = nil
        let previous = recognizer
        recognizer = nil
        return previous
    }

    private func monitorInput(listening: Bool) {
        inputMonitor = AudioInputMonitor(engine: { [weak self] in self?.mic.engine }, pause: { [weak self] in
            guard let self, let loop = self.loop else { return }
            // Never join the start of a command from the old route to speech after the gap.
            let previous = self.detachInput()
            self.level = 0
            UIApplication.shared.isIdleTimerDisabled = false
            self.show(.thinking, String(localized: "Mic paused"), heard: String(localized: "Waiting for microphone input."))
            Task {
                await loop.stop()
                await previous?.stop()
            }
        }, resume: { [weak self] in
            guard let self, self.isRunning, let loop = self.loop else { throw CancellationError() }
            if listening {
                try self.prepareSpeech()
                try await self.startListening(loop: loop)
            } else {
                try self.mic.start()
            }
            self.show(.listening, String(localized: "Listening"), heard: "")
        }, fail: { [weak self] message in
            guard let self, let loop = self.loop else { return }
            self.problem = message
            Task { [weak self] in
                guard self?.loop === loop else { return }
                await self?.stop()
            }
        })
    }

    // MARK: - Parts

    /// With an charlie bridge token, the bridge's action model decides first; hosted models
    /// (OpenRouter, Cerebras, GMI) are the fallback. Only Automatic may send a request to a
    /// different model after a failure.
    private func makeModel() throws -> any ActionModel {
        let log = log
        func logged(_ model: ChatCompletionsActionModel) -> LoggedActionModel {
            LoggedActionModel(model: model, log: log)
        }
        let charlie: (any ActionModel)? = CharlieSettings.client().map { client in
            RetryingActionModel(LoggedActionModel(model: CharlieActionModel(client: client), log: log))
        }
        let hosted: (any ActionModel)?
        let backup: (any ActionModel)?
        if let openRouter = SecretStore.get(.openrouter) {
            let models = actionCatalog.actionModels(for: actionChoice, apiKey: openRouter)
            hosted = RetryingActionModel(logged(models.primary))
            backup = models.fallback.map(logged)
        } else if actionChoice != .automatic && charlie == nil {
            throw Failure.missingKey("OpenRouter")
        } else if actionChoice == .automatic {
            hosted = SecretStore.get(.cerebras).map { RetryingActionModel(logged(.inkling(apiKey: $0))) }
            backup = SecretStore.get(.gmi).map { logged(.terra(apiKey: $0)) }
        } else {
            hosted = nil
            backup = nil
        }
        let secondary: (any ActionModel)?
        switch (hosted, backup) {
        case let (first?, second?): secondary = FallbackActionModel(primary: first, secondary: second)
        case let (model?, nil), let (nil, model?): secondary = model
        case (nil, nil): secondary = nil
        }
        switch (charlie, secondary) {
        case let (first?, second?): return FallbackActionModel(primary: first, secondary: second)
        case let (model?, nil), let (nil, model?): return model
        case (nil, nil): throw Failure.noModelKey
        }
    }

    /// Uses the stored pairing with the on-phone runner, or asks the user to approve a new one.
    private func connectRunner() async throws -> RunnerClient {
        if let stored = SecretStore.get(.runner),
           let credentials = try? JSONDecoder().decode(RunnerCredentials.self, from: Data(stored.utf8)) {
            let client = RunnerClient(credentials: credentials)
            do {
                _ = try await client.call("device_info")
                return client
            } catch RunnerError.unauthorized {
                // The runner no longer knows this key; pair again below.
                SecretStore.remove(.runner)
            }
        }
        show(.confirming, String(localized: "Pairing"), heard: String(localized: "Allow the pairing request notification from the runner."))
        let client = RunnerClient(credentials: nil)
        let credentials = try await client.pair(clientName: "Stardive")
        SecretStore.set(String(decoding: try JSONEncoder().encode(credentials), as: UTF8.self), for: .runner)
        show(.thinking, String(localized: "Starting"), heard: "")
        return client
    }

    private func prepareSpeech() throws {
        switch voiceChoice {
        case .automatic, .soniox:
            if let key = SecretStore.get(.soniox) {
                recognizer = SonioxSpeechRecognizer(apiKey: key, languageHints: ["zh", "en"])
                speechName = "soniox"
            } else if voiceChoice == .soniox {
                throw Failure.missingKey("Soniox")
            } else {
                speechName = "apple"
            }
        case .apple:
            speechName = "apple"
        case .openRouter(let model):
            guard let key = SecretStore.get(.openrouter) else { throw Failure.missingKey("OpenRouter") }
            recognizer = OpenRouterSpeechRecognizer(apiKey: key, model: model)
            speechName = model.rawValue
        }
    }

    private func startListening(loop: AgentLoop) async throws {
        guard let recognizer else {
            try await SpeechPipeline.requestPermissions()
            try Task.checkCancellation()
            let appleSpeech = SpeechPipeline()
            self.appleSpeech = appleSpeech
            appleSpeech.onPartial = { [weak self, weak appleSpeech] text in
                Task { @MainActor in
                    guard let appleSpeech, self?.appleSpeech === appleSpeech else { return }
                    await self?.receive(.partial(text), from: loop)
                }
            }
            appleSpeech.onUtterance = { [weak self, weak appleSpeech] text in
                Task { @MainActor in
                    guard let appleSpeech, self?.appleSpeech === appleSpeech else { return }
                    await self?.receive(.utterance(text), from: loop)
                }
            }
            try mic.start(.native(appleSpeech.append))
            try appleSpeech.start()
            return
        }
        try await recognizer.start(sampleRate: MicCapture.outputSampleRate)
        try Task.checkCancellation()
        speechTask = Task { [weak self] in
            for await event in recognizer.events {
                guard !Task.isCancelled else { break }
                await self?.receive(event, from: loop)
            }
        }
        try mic.start(.pcm16 { audio in recognizer.append(pcm16: audio) })
    }

    private func follow(_ loop: AgentLoop) {
        work.append(Task { [weak self] in
            for await status in loop.statuses {
                guard !Task.isCancelled else { break }
                self?.apply(status)
            }
        })
        work.append(Task { [weak self] in
            for await metrics in loop.metrics {
                guard !Task.isCancelled else { break }
                self?.lastTask = metrics
                let early = metrics.startedEarlyBy > 0
                    ? String(format: ", started %.2f s before the sentence ended (%d early calls)", metrics.startedEarlyBy, metrics.earlyModelCalls)
                    : ""
                self?.log.add("task \(metrics.outcome): \(metrics.actions) actions, \(metrics.modelCalls) model calls, \(String(format: "%.2f", metrics.totalTime)) s after the sentence\(early)")
            }
        })
        if let client = CharlieSettings.client() {
            work.append(Task { [weak self] in
                await self?.pollPhoneResults(client: client, loop: loop)
            })
        }
    }

    // MARK: - Events

    private func receive(_ event: SpeechEvent, from loop: AgentLoop) async {
        guard self.loop === loop else { return }
        switch event {
        case .partial(let text):
            // While a reply is read aloud the microphone hears us; don’t feed the echo to the loop.
            if speaker.isEchoWindow { return }
            // A partial that starts with a trigger belongs to charlie, not to the on-phone loop;
            // feeding it here could start an early action before the sentence is finished.
            if CharlieSettings.client() != nil, CharlieCommand.isAddressed(text) {
                if phase == .listening { show(.listening, String(localized: "Listening"), heard: text) }
                return
            }
            if await phoneLocked() {
                if phase == .listening { show(.listening, String(localized: "Locked"), heard: String(localized: "Unlock the iPhone first.")) }
                return
            }
            if phase == .listening { show(.listening, String(localized: "Listening"), heard: text) }
            await loop.handle(partial: text)
        case .utterance(let text):
            if speaker.isEchoWindow {
                log.add("ignored while Charlie speaks: \(text)")
                return
            }
            utterances.append(text)
            log.add("heard: \(text)")
            // Requests addressed to charlie go to the brain instead of the on-phone loop.
            // Without a saved token the trigger is ignored and the local loop handles it.
            if let request = CharlieCommand.parse(text), let client = CharlieSettings.client() {
                log.add("Charlie: \(request)")
                askCharlie(request, client: client, loop: loop)
                return
            }
            if await phoneLocked() {
                log.add("phone locked: \(text)")
                show(.listening, String(localized: "Locked"), heard: String(localized: "Unlock the iPhone first."))
                await speaker.speak("手机锁着，请先解锁再操作。", using: CharlieSettings.client())
                guard self.loop === loop, isRunning else { return }
                show(.listening, String(localized: "Listening"), heard: "")
                return
            }
            await loop.handle(utterance: text)
        case .failed(let reason):
            log.add("speech failed: \(reason)")
            problem = reason
            await stop()
        }
    }

    /// Whether the paired runner says the iPhone is locked. Cached briefly so a burst of
    /// partial transcripts does not make a runner call for each one; a failed check is treated
    /// as unlocked so a dead runner does not block the normal error path.
    private func phoneLocked() async -> Bool {
        if let cached = lockState, Date.now.timeIntervalSince(cached.checkedAt) < 1.5 {
            return cached.locked
        }
        guard let phone else { return false }
        let reply = try? await phone.call("is_locked", timeout: 2)
        let locked = reply?["locked"]?.boolValue ?? false
        lockState = (checkedAt: Date.now, locked: locked)
        return locked
    }

    /// Hands `text` to the charlie brain and reads the reply aloud. The on-phone loop never sees it.
    private func askCharlie(_ text: String, client: CharlieClient, loop: AgentLoop) {
        show(.thinking, "Charlie", heard: text)
        let voiceSessionId = self.voiceSessionId
        work.append(Task { [weak self] in
            do {
                let reply = try await client.sendMessage(text: text, conversationId: "main", voiceSessionId: voiceSessionId)
                guard !Task.isCancelled, let self, self.loop === loop else { return }
                let spoken = reply.speechText
                let shown = spoken.isEmpty ? (reply.kind.isEmpty ? String(localized: "Done") : reply.kind) : spoken
                self.log.add("Charlie \(reply.kind.isEmpty ? "reply" : reply.kind): \(shown)")
                self.show(.listening, "Charlie", heard: self.excerpt(shown))
                if !spoken.isEmpty {
                    await self.speaker.speak(spoken, using: client)
                }
                guard !Task.isCancelled, self.loop === loop, self.isRunning else { return }
                self.show(.listening, String(localized: "Listening"), heard: "")
            } catch is CancellationError {
                return
            } catch {
                guard !Task.isCancelled, let self, self.loop === loop else { return }
                let message = self.describe(error)
                self.log.add("Charlie failed: \(message)")
                self.problem = message
                if self.isRunning { self.show(.listening, String(localized: "Charlie failed"), heard: message) }
            }
        })
    }

    /// Polls the bridge for finished background tasks while this session is running.
    private func pollPhoneResults(client: CharlieClient, loop: AgentLoop) async {
        while !Task.isCancelled {
            do {
                try await Task.sleep(nanoseconds: 5_000_000_000)
            } catch {
                return
            }
            guard !Task.isCancelled, isRunning, self.loop === loop else { return }
            guard let results = try? await client.phoneResults(limit: 10) else { continue }
            for result in results where !handledResultIDs.contains(result.id)
                && !pendingResults.contains(where: { $0.id == result.id }) {
                pendingResults.append(result)
            }
            await flushPhoneResults(client: client, loop: loop)
        }
    }

    /// Speaks queued results once the phone is idle, then acknowledges each one.
    private func flushPhoneResults(client: CharlieClient, loop: AgentLoop) async {
        while !pendingResults.isEmpty, !Task.isCancelled, isRunning, self.loop === loop {
            guard phase == .listening, !speaker.isEchoWindow else { return }
            let result = pendingResults.removeFirst()
            handledResultIDs.insert(result.id)
            let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                log.add("Charlie result \(result.taskID): \(text)")
                show(.listening, "Charlie", heard: excerpt(text))
                await speaker.speak(text, using: client)
                await speaker.waitUntilFinished()
            }
            guard !Task.isCancelled, self.loop === loop else { return }
            do {
                try await client.ackPhoneResults(ids: [result.id])
            } catch {
                log.add("Charlie result ack failed: \(describe(error))")
            }
            guard !Task.isCancelled, isRunning, self.loop === loop else { return }
            show(.listening, String(localized: "Listening"), heard: "")
        }
    }

    private func excerpt(_ text: String) -> String {
        text.count <= 120 ? text : String(text.prefix(120)) + "…"
    }

    /// Sends text through the loop as if it had been spoken. For tests.
    func inject(utterance text: String) async {
        guard let loop, !text.isEmpty else { return }
        utterances.append(text)
        log.add("injected: \(text)")
        await loop.handle(utterance: text)
    }

    /// Sends an unfinished transcript through the loop as if the user were still speaking. For tests.
    func inject(partial text: String) async {
        guard let loop, !text.isEmpty else { return }
        if phase == .listening { show(.listening, String(localized: "Listening"), heard: text) }
        await loop.handle(partial: text)
    }

    /// What the session sees on the phone right now: the numbered element list the model would
    /// get, and how long the read took. For tests.
    func look() async -> [String: Any] {
        guard let phone else { return ["error": "no session is running"] }
        let began = Date()
        do {
            let seen = try await phone.observe(includeImage: true)
            return [
                "took_ms": Int(Date().timeIntervalSince(began) * 1000),
                "app": seen.appBundleID,
                "size": [seen.width, seen.height],
                "image_bytes": seen.jpeg?.count ?? 0,
                "elements": seen.elements.map { "\($0.index) \($0.kind) \"\($0.label)\" at \(Int($0.x + $0.width / 2)),\(Int($0.y + $0.height / 2))" },
            ]
        } catch {
            return ["error": String(describing: error)]
        }
    }

    func cancelConfirmation() async {
        await loop?.cancelPendingConfirmation()
    }

    private func apply(_ status: AgentStatus) {
        guard inputMonitor?.paused != true else { return }
        // A task needs the screen unlocked; keep the phone awake only while it is working,
        // and let the system lock again as soon as the loop returns to listening.
        UIApplication.shared.isIdleTimerDisabled = status.phase != .listening
        let phase = Phase(rawValue: status.phase.rawValue) ?? .listening
        let detail = status.detail.isEmpty ? (utterances.last ?? "") : status.detail
        show(phase, status.label, heard: detail, countdown: status.countdown.map { Int($0.rounded(.up)) })
    }

    private func show(_ phase: Phase, _ label: String, heard: String, countdown: Int? = nil) {
        self.phase = phase
        self.label = label
        self.heard = heard
        island.set(.init(phase: phase, label: label, heard: heard, countdown: countdown))
    }

    private func describe(_ error: Error) -> String {
        (error as? LocalizedError)?.errorDescription ?? "\(error)"
    }

    // MARK: - Status

    var recentTaps: [String] { log.recentTaps }

    func clearTaps() { log.clearTaps() }

    /// A snapshot for the debug server and for tests.
    func status() -> [String: Any] {
        let audio = mic.stats
        var result: [String: Any] = [
            "running": isRunning,
            "phase": phase.rawValue,
            "label": label,
            "heard": heard,
            "utterances": utterances,
            "problem": problem,
            "audio_buffers": audio.buffers,
            "audio_level": audio.level,
            "model": modelName,
            "speech": speechName,
            "island_showing": island.isShowing,
            "island_updates": island.updatesSent,
            "island_error": island.lastError,
            "uptime_s": startedAt.map { Date.now.timeIntervalSince($0) } ?? 0,
            "app_state": AppState.current,
            "secrets": SecretStore.present,
            "log": log.recent,
        ]
        if let task = lastTask {
            result["last_task"] = [
                "instruction": task.instruction,
                "outcome": "\(task.outcome)",
                "first_action_emitted_s": task.firstActionEmittedAfter ?? -1,
                "first_action_performed_s": task.firstActionPerformedAfter ?? -1,
                "model_calls": task.modelCalls,
                "early_model_calls": task.earlyModelCalls,
                "started_early_by_s": task.startedEarlyBy,
                "actions": task.actions,
                "total_s": task.totalTime,
                "model_first_action_ms": task.modelTimings.map(\.firstActionMs),
                "model_first_token_ms": task.modelTimings.map(\.firstTokenMs),
            ] as [String: Any]
        }
        return result
    }
}
