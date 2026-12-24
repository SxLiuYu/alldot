import Foundation
import XCTest
@testable import SonioxSpeech

final class SonioxMessagesTests: XCTestCase {
    func testDefaultStartRequestIsTheOneRecordedWithTheLowLatencySettings() throws {
        let text = SonioxRequest.start(model: "stt-rt-v6", languageHints: ["en"], sampleRate: 16_000, endpoint: SonioxEndpointSettings())
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? NSDictionary)
        XCTAssertEqual(sent, try RecordedSession.startRequest(of: "low-latency-endpoint"))
    }

    func testStartRequestLeavesOutEmptyLanguageHints() throws {
        let text = SonioxRequest.start(model: "stt-rt-v6", languageHints: [], sampleRate: 48_000, endpoint: SonioxEndpointSettings(maxDelay: .milliseconds(800)))
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
        XCTAssertNil(sent["language_hints"])
        XCTAssertEqual(sent["sample_rate"] as? Int, 48_000)
        XCTAssertEqual(sent["max_endpoint_delay_ms"] as? Int, 800)
    }

    func testTheKeyTravelsInTheAuthorizationHeaderOnly() {
        let request = SonioxRequest.connection(apiKey: "test-key")
        XCTAssertEqual(request.url?.absoluteString, "wss://stt-rt.soniox.com/transcribe-websocket")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-key")
        let start = SonioxRequest.start(model: "stt-rt-v6", languageHints: ["en"], sampleRate: 16_000, endpoint: SonioxEndpointSettings())
        XCTAssertFalse(start.contains("test-key"))
    }

    func testParsesARecordedTranscriptWithFinalTokensAndTheEndpointMarker() throws {
        let transcripts = try RecordedSession.load("low-latency-endpoint").received.compactMap { message -> SonioxTranscript? in
            if case let .transcript(transcript) = try SonioxServerMessage.parse(message.text) { transcript } else { nil }
        }
        let transcript = try XCTUnwrap(transcripts.first { $0.tokens.contains { $0.text == "<end>" } })
        XCTAssertEqual(transcript.finalAudioMs, 2400)
        XCTAssertFalse(transcript.finished)
        XCTAssertEqual(transcript.tokens.map(\.text).joined(), "Open the calculator and add 2 plus 2.<end>")
        XCTAssertTrue(transcript.tokens.allSatisfy(\.isFinal))
    }

    func testParsesRecordedPongAndFinishedResponses() throws {
        let session = try RecordedSession.load("default-endpoint")
        let pong = try XCTUnwrap(session.received.first { $0.text.contains("pong") })
        XCTAssertEqual(try SonioxServerMessage.parse(pong.text), .pong(id: 1))

        let last = try XCTUnwrap(session.received.last)
        XCTAssertEqual(
            try SonioxServerMessage.parse(last.text),
            .transcript(SonioxTranscript(tokens: [], finalAudioMs: 10570, totalAudioMs: 10570, finished: true))
        )
    }

    func testParsesTheRecordedBadKeyError() throws {
        let session = try RecordedSession.load("bad-key")
        guard case let .error(error) = try SonioxServerMessage.parse(try XCTUnwrap(session.received.first).text) else {
            return XCTFail("expected an error")
        }
        XCTAssertEqual(error.code, 401)
        XCTAssertTrue(error.message.hasPrefix("Incorrect API key provided."))
        XCTAssertFalse(error.isRetryable)
    }

    func testOnlyRequestKeyAndAccountErrorsAreFinal() {
        func error(_ code: Int) -> SonioxServiceError { SonioxServiceError(code: code, message: "") }
        for code in [400, 401, 402, 403] { XCTAssertFalse(error(code).isRetryable, "\(code)") }
        for code in [408, 413, 429, 500, 503] { XCTAssertTrue(error(code).isRetryable, "\(code)") }
    }

    func testIgnoresMessageTypesItDoesNotUse() throws {
        XCTAssertNil(try SonioxServerMessage.parse(#"{"type":"reconnect","reconnect_token":"x","reconnect_url":"wss://example"}"#))
    }

    func testRejectsTextThatIsNotASonioxMessage() {
        XCTAssertThrowsError(try SonioxServerMessage.parse("Bad Gateway"))
        XCTAssertThrowsError(try SonioxServerMessage.parse(#"{"tokens":[{"is_final":true}]}"#))
    }
}
