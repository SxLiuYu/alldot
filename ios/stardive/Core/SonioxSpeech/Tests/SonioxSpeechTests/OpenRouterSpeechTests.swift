import Foundation
import StardiveProtocol
import XCTest
@testable import SonioxSpeech

final class OpenRouterSpeechTests: XCTestCase {
    private let silence = Data(repeating: 0, count: 16_000)
    private let speech = audio(6_400)

    func testClipBoundariesAndWAVAcrossOddSizedBuffers() throws {
        var recorder = CommandAudio()
        let input = silence + speech + silence + speech + silence
        var clips: [Data] = []
        for start in stride(from: 0, to: input.count, by: 777) {
            clips += try recorder.append(input[start..<min(start + 777, input.count)])
        }
        XCTAssertEqual(clips.count, 2)
        let clip = try XCTUnwrap(clips.first)
        XCTAssertEqual(String(decoding: clip.prefix(4), as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: clip[8..<16], as: UTF8.self), "WAVEfmt ")
        XCTAssertEqual(Array(clip[20..<28]), [1, 0, 1, 0, 128, 62, 0, 0])
        XCTAssertEqual(Array(clip[34..<36]), [16, 0])
        XCTAssertEqual(String(decoding: clip[36..<40], as: UTF8.self), "data")
        XCTAssertEqual(clip.dropFirst(44), silence.prefix(6400) + speech + silence)
        XCTAssertEqual(clips.last?.dropFirst(44), speech + silence)
    }

    func testSilenceClicksAndUnboundedNoiseDoNotProduceCommands() throws {
        var recorder = CommandAudio()
        XCTAssertTrue(try recorder.append(silence + speech.prefix(640) + silence).isEmpty)
        XCTAssertThrowsError(try recorder.append(Data(repeating: 42, count: 32_000 * 31)))
    }

    func testScribeModelsSendPCMAndCommitOnlyOnce() async throws {
        for model in [OpenRouterSpeechRecognizer.Model.scribeRealtime, .scribeLive] {
            let service = FakeSoniox { socket, _ in socket.reply(#"{"message_type":"session_started"}"#) }
            let recognizer = OpenRouterSpeechRecognizer(apiKey: "test", model: model, session: .shared,
                                                        makeSocket: { service.makeSocket($0) })
            let recorder = EventRecorder(recognizer.events)
            try await recognizer.start(sampleRate: 16_000)
            let socket = try XCTUnwrap(service.sockets.first)
            XCTAssertEqual(socket.request.url?.host, "openrouter.ai")
            XCTAssertEqual(socket.request.url?.path, "/api/alpha/realtime")
            let components = try XCTUnwrap(URLComponents(url: XCTUnwrap(socket.request.url), resolvingAgainstBaseURL: false))
            XCTAssertEqual(components.queryItems?.first { $0.name == "model" }?.value, model.rawValue)
            XCTAssertEqual(components.queryItems?.first { $0.name == "commit_strategy" }?.value, "vad")
            XCTAssertEqual(socket.request.value(forHTTPHeaderField: "Authorization"), "Bearer test")
            recognizer.append(pcm16: speech)
            try await eventually { socket.sent.count == 1 }
            let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(socket.sentTexts[0].utf8)) as? [String: Any])
            XCTAssertEqual(frame["audio_base_64"] as? String, speech.base64EncodedString())
            XCTAssertEqual(frame["message_type"] as? String, "input_audio_chunk")
            socket.reply(#"{"message_type":"partial_transcript","text":"Go"}"#)
            socket.reply(#"{"message_type":"committed_transcript","text":" Go home "}"#)
            socket.reply(#"{"message_type":"committed_transcript_with_timestamps","text":"Go home"}"#)
            socket.reply(#"{"message_type":"committed_transcript","text":" "}"#)
            socket.reply(#"{"message_type":"auth_error","error":"sensitive contents"}"#)
            try await eventually { recorder.finished }
            XCTAssertEqual(recorder.partials, ["Go"])
            XCTAssertEqual(recorder.utterances, ["Go home"])
            XCTAssertEqual(recorder.failures.count, 1)
            XCTAssertFalse(recorder.failures[0].contains("sensitive contents"))
            XCTAssertTrue(socket.isClosed)
        }
    }

    func testDeniedLiveAccessExplainsNonLiveAlternative() async throws {
        let service = FakeSoniox { socket, _ in
            socket.disconnect(.init(httpStatus: 403, description: "Denied"))
        }
        let recognizer = OpenRouterSpeechRecognizer(apiKey: "test", model: .scribeLive, session: .shared,
                                                    makeSocket: { service.makeSocket($0) })
        do {
            try await recognizer.start(sampleRate: 16_000)
            XCTFail("Unexpected successful handshake")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("Realtime access"))
        }
        XCTAssertTrue(try XCTUnwrap(service.sockets.first).isClosed)
    }

    func testFileModelsUseTranscriptionRequestsAndSkipEmptyResults() async throws {
        for model in OpenRouterSpeechRecognizer.Model.allCases where !model.isLive {
            let session = TranscriptionStub.session()
            let recognizer = OpenRouterSpeechRecognizer(apiKey: "test", model: model, session: session,
                                                        makeSocket: { _ in fatalError("Unexpected live connection") })
            let recorder = EventRecorder(recognizer.events)
            try await recognizer.start(sampleRate: 16_000)
            recognizer.append(pcm16: speech + silence + speech + silence + speech + silence)
            try await eventually { recorder.finished }
            XCTAssertEqual(recorder.utterances, ["Go home"])
            XCTAssertTrue(recorder.partials.isEmpty)
            XCTAssertEqual(recorder.failures.count, 1)
            XCTAssertTrue(recorder.failures[0].contains("429"))
            let requests = TranscriptionStub.requests
            XCTAssertEqual(requests.count, 3)
            let request = try XCTUnwrap(requests.first)
            XCTAssertEqual(request.url?.absoluteString, "https://openrouter.ai/api/v1/audio/transcriptions")
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test")
            let stream = try XCTUnwrap(request.httpBodyStream ?? request.httpBody.map(InputStream.init(data:)))
            stream.open()
            defer { stream.close() }
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: stream) as? [String: Any])
            XCTAssertEqual(body["model"] as? String, model.rawValue)
            let input = try XCTUnwrap(body["input_audio"] as? [String: String])
            XCTAssertEqual(input["format"], "wav")
            let decoded = try XCTUnwrap(Data(base64Encoded: XCTUnwrap(input["data"])))
            XCTAssertEqual(decoded.dropFirst(44), speech + silence)
        }
    }

    func testStopWhileWaitingForTranscriptCancelsRequest() async throws {
        let session = TranscriptionStub.session(hang: true)
        let recognizer = OpenRouterSpeechRecognizer(apiKey: "test", model: .nova, session: session,
                                                    makeSocket: { _ in fatalError("Unexpected live connection") })
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        recognizer.append(pcm16: speech + silence)
        try await eventually { !TranscriptionStub.requests.isEmpty }
        await recognizer.stop()
        recognizer.append(pcm16: speech + silence)
        try await eventually { recorder.finished && TranscriptionStub.cancelled }
        XCTAssertEqual(TranscriptionStub.requests.count, 1)
        XCTAssertEqual(recorder.events, [])
    }
}

private final class TranscriptionStub: URLProtocol {
    private static let lock = NSLock()
    private static var received: [URLRequest] = []
    private static var hang = false
    private static var stopped = false

    static var requests: [URLRequest] { lock.withLock { received } }
    static var cancelled: Bool { lock.withLock { stopped } }

    static func session(hang: Bool = false) -> URLSession {
        lock.withLock {
            received = []
            stopped = false
            self.hang = hang
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Self.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let index = Self.lock.withLock {
            Self.received.append(request)
            return Self.hang ? 0 : Self.received.count
        }
        guard index != 0 else { return }
        let response = HTTPURLResponse(url: request.url!, statusCode: index == 3 ? 429 : 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        let body = index == 1 ? #"{"text":" "}"# : #"{"text":" Go home "}"#
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() { Self.lock.withLock { Self.stopped = true } }
}
