import XCTest
import StardiveProtocol
@testable import ActionModels

/// Real chat-completions streams recorded from each endpoint on the Calculator fixture with the
/// instruction "Work out 7 times 8", plus small synthetic streams for the edge cases.
final class RecordedStreamTests: XCTestCase {
    func testInklingStreamWithReasoningAndUsage() async throws {
        let events = try await Self.events(from: Self.recording("inkling-2-small"))
        XCTAssertEqual(Self.actions(in: events), [
            .tap(element: 37), .tap(element: 40), .tap(element: 38), .tapPoint(x: 376, y: 870),
            .done(summary: "7 times 8 calculated"),
        ])
        let timing = try XCTUnwrap(Self.timing(in: events))
        XCTAssertEqual(timing.promptTokens, 1397)
        XCTAssertEqual(timing.completionTokens, 677)
    }

    func testTerraStreamWithFilterResultsChunk() async throws {
        let events = try await Self.events(from: Self.recording("gpt-6.1-terra"))
        XCTAssertEqual(Self.actions(in: events), [
            .tap(element: 37), .tap(element: 40), .tap(element: 38), .tapPoint(x: 376, y: 870),
            .say(text: "7 times 8 is 56."), .done(summary: "Calculated 7 times 8"),
        ])
        XCTAssertEqual(Self.timing(in: events)?.promptTokens, 1571)
        XCTAssertEqual(Self.timing(in: events)?.completionTokens, 42)
    }

    /// Flash-lite is shown positions as 0-1000; the reply carries its point in that space and
    /// the model converts it (see `ModelCoordinates`).
    func testFlashLiteStreamWithThoughtSignature() async throws {
        let events = try await Self.events(from: Self.recording("gemini-3.5-flash-lite"))
        XCTAssertEqual(Self.actions(in: events), [
            .tap(element: 37), .tap(element: 40), .tap(element: 38), .tapPoint(x: 855, y: 910), .done(summary: "56"),
        ])
        XCTAssertEqual(Self.timing(in: events)?.completionTokens, 32)
    }

    /// Inkling sometimes drops its answer tokens: the stream carries empty deltas instead.
    func testInklingEmptyAnswerIsAnError() async throws {
        do {
            _ = try await Self.events(from: Self.recording("inkling-2-small-empty-answer"))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? ActionModelError, .badReply("the model's answer was empty"))
        }
    }

    /// Inkling dropped the newline between "tap 38" and "tap_xy 376 905".
    func testInklingJoinedLinesAreRecovered() async throws {
        let events = try await Self.events(from: Self.recording("inkling-2-small-joined-lines"))
        XCTAssertEqual(Self.actions(in: events), [
            .tap(element: 37), .tap(element: 40), .tap(element: 38), .tapPoint(x: 376, y: 905),
        ])
    }

    func testEventOrderAndTiming() async throws {
        let events = try await Self.events(from: Self.recording("inkling-2-small"))
        guard case .finished(let timing) = events.last else { return XCTFail("finished must come last") }
        XCTAssertEqual(events.filter { if case .finished = $0 { true } else { false } }.count, 1)
        XCTAssertLessThanOrEqual(timing.firstTokenMs, timing.firstActionMs)
        XCTAssertLessThanOrEqual(timing.firstActionMs, timing.totalMs)
    }

    func testNothingAfterDoneIsRead() async throws {
        var data = try Self.recording("gemini-3.5-flash-lite")
        data.append(Data("data: this is not JSON\n\n".utf8))
        let events = try await Self.events(from: data)
        XCTAssertEqual(Self.actions(in: events).count, 5)
    }

    func testStreamThatStopsEarlyIsAnError() async throws {
        let data = try Self.recording("gpt-6.1-terra")
        await assertBadReply(data.prefix(data.count / 2), "the stream ended before the reply was complete")
    }

    // MARK: - Synthetic streams

    func testReasoningIsNeverParsedButCountsAsFirstToken() throws {
        var reply = ChatCompletionsReply()
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"role":"assistant","content":""}}]}"#, at: .milliseconds(50)), [])
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"reasoning":"tap 12\n"}}]}"#, at: .milliseconds(100)), [])
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"reasoning_content":"tap 13\n"}}]}"#, at: .milliseconds(150)), [])
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"content":"tap 1"}}]}"#, at: .milliseconds(300)), [])
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"content":"4\nhome"},"finish_reason":"stop"}]}"#, at: .milliseconds(400)), [.tap(element: 14)])
        XCTAssertEqual(try reply.receive(#"{"choices":[],"usage":{"prompt_tokens":1397,"completion_tokens":677}}"#, at: .milliseconds(450)), [])
        let (actions, timing) = try reply.finish(at: .milliseconds(500))
        XCTAssertEqual(actions, [.home])
        XCTAssertEqual(timing, ModelTiming(firstTokenMs: 100, firstActionMs: 400, totalMs: 500, promptTokens: 1397, completionTokens: 677))
    }

    func testAnActionOnlyOnTheUnterminatedLastLineIsTimedAtTheEnd() throws {
        var reply = ChatCompletionsReply()
        XCTAssertEqual(try reply.receive(#"{"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}"#, at: .milliseconds(200)), [])
        let (actions, timing) = try reply.finish(at: .milliseconds(260))
        XCTAssertEqual(actions, [.done(summary: "")])
        XCTAssertEqual(timing, ModelTiming(firstTokenMs: 200, firstActionMs: 260, totalMs: 260))
    }

    func testTokenLimitKeepsEmittedActionsAndDropsTheCutLine() async throws {
        let events = try await Self.events(from: Self.stream([
            #"{"choices":[{"delta":{"content":"tap 12\ntap 1"},"finish_reason":"length"}]}"#,
            "[DONE]",
        ]))
        XCTAssertEqual(Self.actions(in: events), [.tap(element: 12)])
    }

    func testTokenLimitBeforeAnyActionIsAnError() async {
        await assertBadReply(
            Self.stream([#"{"choices":[{"delta":{"reasoning":"thinking"},"finish_reason":"length"}]}"#, "[DONE]"]),
            "the token limit (max_tokens) ended the reply before any action"
        )
    }

    func testAnswerWithoutActionsIsAnError() async {
        await assertBadReply(
            Self.stream([#"{"choices":[{"delta":{"content":"I cannot see a calculator."},"finish_reason":"stop"}]}"#, "[DONE]"]),
            "the model's answer held no action: I cannot see a calculator."
        )
    }

    func testErrorInsideTheStream() async {
        await assertBadReply(
            Self.stream([#"{"error":{"message":"model overloaded","code":503}}"#]),
            "the endpoint reported an error in the stream: model overloaded"
        )
        do {
            _ = try await Self.events(from: Self.stream([#"{"error":{"message":"slow down","code":"429"}}"#]))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? ActionModelError, .rateLimited(retryAfter: nil, message: "slow down"))
        }
    }

    func testChunkThatIsNotJSONIsAnError() async {
        await assertBadReply(Self.stream(["oops"]), "the stream sent something that is not a chat-completions chunk: oops")
    }

    func testEmptyStreamIsAnError() async {
        await assertBadReply(Data(), "the endpoint closed the stream without sending any data")
    }

    // MARK: - Helpers

    static func recording(_ name: String) throws -> Data {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("Recordings").appendingPathComponent("\(name).sse")
        return try Data(contentsOf: url)
    }

    static func stream(_ payloads: [String]) -> Data {
        Data(payloads.map { "data: \($0)\n\n" }.joined().utf8)
    }

    static func events(from data: Data) async throws -> [ModelEvent] {
        var events: [ModelEvent] = []
        try await ChatCompletionsActionModel.readEvents(from: ByteStream(data), startedAt: .now) { events.append($0) }
        return events
    }

    static func actions(in events: [ModelEvent]) -> [Action] {
        events.compactMap { if case .action(let action) = $0 { action } else { nil } }
    }

    static func timing(in events: [ModelEvent]) -> ModelTiming? {
        guard case .finished(let timing) = events.last else { return nil }
        return timing
    }

    private func assertBadReply(_ data: Data, _ reason: String, line: UInt = #line) async {
        do {
            _ = try await Self.events(from: data)
            XCTFail("expected an error", line: line)
        } catch {
            XCTAssertEqual(error as? ActionModelError, .badReply(reason), line: line)
        }
    }
}

/// Bytes delivered as an async sequence, like `URLSession.AsyncBytes`.
struct ByteStream: AsyncSequence {
    typealias Element = UInt8
    let data: Data

    init(_ data: Data) { self.data = data }

    struct AsyncIterator: AsyncIteratorProtocol {
        var index: Data.Index
        let data: Data

        mutating func next() async -> UInt8? {
            guard index < data.endIndex else { return nil }
            defer { index += 1 }
            return data[index]
        }
    }

    func makeAsyncIterator() -> AsyncIterator { AsyncIterator(index: data.startIndex, data: data) }
}
