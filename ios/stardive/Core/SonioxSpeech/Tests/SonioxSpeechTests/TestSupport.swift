import Foundation
import StardiveProtocol
import XCTest
@testable import SonioxSpeech

/// A Soniox session recorded with the real service (see each fixture's description). Only what
/// the server sent is kept, with arrival times in milliseconds from the start of the recording.
struct RecordedSession: Decodable {
    struct Message: Decodable {
        var t: Double
        var text: String
    }

    var description: String
    var received: [Message]

    static func load(_ name: String) throws -> RecordedSession {
        let url = try XCTUnwrap(
            Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"),
            "Missing fixture \(name).json"
        )
        return try JSONDecoder().decode(RecordedSession.self, from: Data(contentsOf: url))
    }

    /// The raw JSON object of the fixture's `startRequest`.
    static func startRequest(of name: String) throws -> NSDictionary {
        let url = try XCTUnwrap(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        return try XCTUnwrap(object?["startRequest"] as? NSDictionary)
    }
}

/// A transcription response in Soniox's format.
func transcriptJSON(_ tokens: [(String, Bool)], finalMs: Int = 0, finished: Bool = false) -> String {
    var object: [String: Any] = [
        "tokens": tokens.map { ["text": $0.0, "is_final": $0.1] },
        "final_audio_proc_ms": finalMs,
        "total_audio_proc_ms": finalMs,
    ]
    if finished { object["finished"] = true }
    return String(decoding: try! JSONSerialization.data(withJSONObject: object), as: UTF8.self)
}

/// A scripted Soniox connection. It answers pings unless told not to; the test supplies every
/// other reply.
final class FakeSocket: SonioxSocket, @unchecked Sendable {
    let request: URLRequest
    private let lock = NSLock()
    private var sentMessages: [SonioxSocketMessage] = []
    private var inbox: [Result<SonioxSocketMessage, Error>] = []
    private var waiter: CheckedContinuation<SonioxSocketMessage, Error>?
    private var closed = false
    private var pingsAnswered = true

    init(request: URLRequest) {
        self.request = request
    }

    var answersPings: Bool {
        get { lock.withLock { pingsAnswered } }
        set { lock.withLock { pingsAnswered = newValue } }
    }

    var isClosed: Bool { lock.withLock { closed } }
    var sent: [SonioxSocketMessage] { lock.withLock { sentMessages } }

    var sentTexts: [String] {
        sent.compactMap { if case let .text(text) = $0 { text } else { nil } }
    }

    var sentAudio: Data {
        sent.reduce(into: Data()) { if case let .binary(data) = $1 { $0.append(data) } }
    }

    func send(_ message: SonioxSocketMessage) {
        let answer = lock.withLock { () -> Bool in
            sentMessages.append(message)
            return pingsAnswered
        }
        if answer, case let .text(text) = message, text.contains(#""type":"ping""#),
           let object = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
           let id = object["id"] as? Int {
            reply(#"{"type":"pong","id":\#(id)}"#)
        }
    }

    func receive() async throws -> SonioxSocketMessage {
        try await withCheckedThrowingContinuation { continuation in
            lock.lock()
            if !inbox.isEmpty {
                let next = inbox.removeFirst()
                lock.unlock()
                continuation.resume(with: next)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }

    func close() {
        lock.withLock { closed = true }
        deliver(.failure(SonioxSocketError(description: "closed by the client")))
    }

    /// Delivers a text frame from the server.
    func reply(_ text: String) {
        deliver(.success(.text(text)))
    }

    /// Ends the connection from the server's side.
    func disconnect(_ error: SonioxSocketError = SonioxSocketError(description: "The network connection was lost.")) {
        deliver(.failure(error))
    }

    private func deliver(_ result: Result<SonioxSocketMessage, Error>) {
        lock.lock()
        if let waiter {
            self.waiter = nil
            lock.unlock()
            waiter.resume(with: result)
        } else {
            inbox.append(result)
            lock.unlock()
        }
    }
}

/// Hands out `FakeSocket`s and remembers them in order.
final class FakeSoniox: @unchecked Sendable {
    private let lock = NSLock()
    private var made: [FakeSocket] = []
    private let onConnect: @Sendable (FakeSocket, Int) -> Void

    /// `onConnect` runs for each new socket with its index, before the recognizer sends anything.
    init(onConnect: @escaping @Sendable (FakeSocket, Int) -> Void = { _, _ in }) {
        self.onConnect = onConnect
    }

    var sockets: [FakeSocket] { lock.withLock { made } }

    func makeSocket(_ request: URLRequest) -> any SonioxSocket {
        let socket = FakeSocket(request: request)
        let index = lock.withLock { () -> Int in
            made.append(socket)
            return made.count - 1
        }
        onConnect(socket, index)
        return socket
    }
}

/// Collects a recognizer's events, and when each arrived.
final class EventRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var received: [(event: SpeechEvent, at: ContinuousClock.Instant)] = []
    private var ended = false

    init(_ events: AsyncStream<SpeechEvent>) {
        Task {
            for await event in events { lock.withLock { received.append((event, .now)) } }
            lock.withLock { ended = true }
        }
    }

    var timedEvents: [(event: SpeechEvent, at: ContinuousClock.Instant)] { lock.withLock { received } }
    var events: [SpeechEvent] { timedEvents.map(\.event) }
    var finished: Bool { lock.withLock { ended } }

    var utterances: [String] {
        events.compactMap { if case let .utterance(text) = $0 { text } else { nil } }
    }

    var partials: [String] {
        events.compactMap { if case let .partial(text) = $0 { text } else { nil } }
    }

    var failures: [String] {
        events.compactMap { if case let .failed(text) = $0 { text } else { nil } }
    }
}

/// Waits until `condition` holds, failing the test after `timeout`.
func eventually(
    timeout: Duration = .seconds(2),
    _ message: @autoclosure () -> String = "condition not met in time",
    file: StaticString = #filePath, line: UInt = #line,
    _ condition: () -> Bool
) async throws {
    let deadline = ContinuousClock.now + timeout
    while !condition() {
        guard ContinuousClock.now < deadline else {
            XCTFail(message(), file: file, line: line)
            throw CancellationError()
        }
        try await Task.sleep(for: .milliseconds(5))
    }
}

/// Distinct bytes, so tests can tell which audio went where.
func audio(_ count: Int, seed: UInt8 = 0) -> Data {
    Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 7 &+ Int(seed)) })
}
