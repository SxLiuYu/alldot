import Foundation
import StardiveProtocol

public actor OpenRouterSpeechRecognizer: SpeechRecognizing {
    public enum Model: String, CaseIterable, Sendable {
        case scribeLive = "elevenlabs/scribe-v3-live"
        case scribeRealtime = "elevenlabs/scribe-v2-realtime"
        case whisperTurbo = "openai/whisper-large-v3-turbo"
        case transcribeMini = "openai/gpt-4o-mini-transcribe"
        case nova = "deepgram/nova-3"
        case scribe = "elevenlabs/scribe-v2"

        public var isLive: Bool { self == .scribeLive || self == .scribeRealtime }
    }

    enum Failure: LocalizedError {
        case cannotStart, tooLong, overrun, rejected(Int), invalidReply, disconnected

        var errorDescription: String? {
            switch self {
            case .cannotStart: String(localized: "Start a new speech session with 16 kHz audio.")
            case .tooLong: String(localized: "No pause detected for 30 seconds. Try a shorter command in a quieter place.")
            case .overrun: String(localized: "Transcription fell behind. Start a new session.")
            case .rejected(403): String(localized: "OpenRouter denied access. Live speech requires Realtime access. Try a non-live model.")
            case .rejected(let code): String(localized: "OpenRouter transcription failed (HTTP \(code)). Check your key, credits and model access.")
            case .invalidReply: String(localized: "OpenRouter returned an invalid transcription.")
            case .disconnected: String(localized: "OpenRouter speech disconnected. Check your connection and model access.")
            }
        }
    }

    public nonisolated let events: AsyncStream<SpeechEvent>
    private let output: AsyncStream<SpeechEvent>.Continuation
    private nonisolated let input: AsyncStream<Data>.Continuation
    private let audio: AsyncStream<Data>
    private let apiKey: String
    private let model: Model
    private let makeSocket: @Sendable (URLRequest) -> any SonioxSocket
    private let session: URLSession
    private var socket: (any SonioxSocket)?
    private var workers: [Task<Void, Never>] = []
    private var started = false
    private var stopped = false

    public init(apiKey: String, model: Model) {
        self.init(apiKey: apiKey, model: model, session: URLSession(configuration: .ephemeral),
                  makeSocket: { URLSessionSonioxSocket(request: $0) })
    }

    init(apiKey: String, model: Model, session: URLSession,
         makeSocket: @escaping @Sendable (URLRequest) -> any SonioxSocket) {
        self.apiKey = apiKey
        self.model = model
        self.session = session
        self.makeSocket = makeSocket
        (events, output) = AsyncStream.makeStream()
        (audio, input) = AsyncStream.makeStream(bufferingPolicy: .bufferingOldest(128))
    }

    public func start(sampleRate: Double) async throws {
        guard !started, !stopped, sampleRate == 16_000 else { throw Failure.cannotStart }
        started = true
        if model.isLive {
            let socket = makeSocket(liveRequest())
            self.socket = socket
            do {
                let hello = try await Self.message(from: socket)
                guard hello.message_type == "session_started", !stopped else { throw Failure.disconnected }
            } catch {
                stop()
                throw error
            }
            workers.append(Task { [audio] in
                for await data in audio {
                    guard !Task.isCancelled else { return }
                    socket.send(.text(#"{"message_type":"input_audio_chunk","audio_base_64":"\#(data.base64EncodedString())","sample_rate":16000,"commit":false}"#))
                }
            })
            workers.append(Task { [weak self] in
                do {
                    while !Task.isCancelled {
                        let message = try await Self.message(from: socket)
                        await self?.deliver(message)
                    }
                } catch { await self?.fail(error) }
            })
        } else {
            workers.append(Task { [weak self, audio] in
                var recording = CommandAudio()
                do {
                    for await data in audio {
                        try Task.checkCancellation()
                        for clip in try recording.append(data) {
                            try await self?.transcribe(clip)
                        }
                    }
                } catch { await self?.fail(error) }
            })
        }
    }

    public nonisolated func append(pcm16 audio: Data) {
        guard !audio.isEmpty else { return }
        if case .dropped = input.yield(audio) {
            input.finish()
            Task { await fail(Failure.overrun) }
        }
    }

    public func stop() {
        guard !stopped else { return }
        stopped = true
        input.finish()
        workers.forEach { $0.cancel() }
        workers = []
        socket?.close()
        socket = nil
        output.finish()
    }

    private func fail(_ error: Error) {
        guard !stopped else { return }
        output.yield(.failed(error.localizedDescription))
        stop()
    }

    private func liveRequest() -> URLRequest {
        var url = URLComponents(string: "wss://openrouter.ai/api/alpha/realtime")!
        url.queryItems = [
            .init(name: "model", value: model.rawValue),
            .init(name: "audio_format", value: "pcm_16000"),
            .init(name: "commit_strategy", value: "vad"),
            .init(name: "vad_silence_threshold_secs", value: "0.5"),
        ]
        var request = URLRequest(url: url.url!, timeoutInterval: 10)
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        return request
    }

    private struct Message: Decodable {
        let message_type: String
        let text: String?
        let error: String?
    }

    private static func message(from socket: any SonioxSocket) async throws -> Message {
        let data: Data
        do {
            switch try await socket.receive() {
            case .text(let text): data = Data(text.utf8)
            case .binary(let bytes): data = bytes
            }
        } catch let error as SonioxSocketError {
            if let code = error.httpStatus { throw Failure.rejected(code) }
            throw Failure.disconnected
        }
        guard let message = try? JSONDecoder().decode(Message.self, from: data) else { throw Failure.invalidReply }
        guard message.error == nil, !message.message_type.hasSuffix("error") else { throw Failure.disconnected }
        return message
    }

    private func deliver(_ message: Message) {
        guard !stopped, let text = message.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return }
        switch message.message_type {
        case "partial_transcript": output.yield(.partial(text))
        case "committed_transcript": output.yield(.utterance(text))
        default: break
        }
    }

    private func transcribe(_ wav: Data) async throws {
        var request = URLRequest(url: URL(string: "https://openrouter.ai/api/v1/audio/transcriptions")!, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "model": model.rawValue, "input_audio": ["format": "wav", "data": wav.base64EncodedString()]
        ])
        let (data, response) = try await session.data(for: request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse else { throw Failure.invalidReply }
        guard (200..<300).contains(http.statusCode) else { throw Failure.rejected(http.statusCode) }
        struct Transcript: Decodable { let text: String }
        guard let result = try? JSONDecoder().decode(Transcript.self, from: data) else { throw Failure.invalidReply }
        let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !stopped, !text.isEmpty { output.yield(.utterance(text)) }
    }
}
