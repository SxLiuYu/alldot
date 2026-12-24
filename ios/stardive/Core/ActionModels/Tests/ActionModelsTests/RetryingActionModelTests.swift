import XCTest
import StardiveProtocol
@testable import ActionModels

final class RetryingActionModelTests: XCTestCase {
    private let request = ModelRequest(instruction: "x", observation: Observation(jpeg: nil, width: 440, height: 956, elements: []))
    private let reply: [ModelEvent] = [.action(.tap(element: 1)), .finished(ModelTiming(firstTokenMs: 1, firstActionMs: 2, totalMs: 3))]
    private let empty = ActionModelError.badReply("the model's answer was empty")

    func testAnEmptyAnswerIsAskedAgain() async throws {
        let model = FakeModel(.fail([], empty), .events(reply))
        let events = try await collect(RetryingActionModel(model))
        XCTAssertEqual(events, reply)
        XCTAssertEqual(model.calls, 2)
    }

    func testAnAnswerIsNotAskedAgain() async throws {
        let model = FakeModel(.events(reply))
        let events = try await collect(RetryingActionModel(model))
        XCTAssertEqual(events, reply)
        XCTAssertEqual(model.calls, 1)
    }

    func testEmptyAnswersBeyondTheRetriesFail() async {
        let model = FakeModel(.fail([], empty))
        await assertThrows(RetryingActionModel(model, retries: 2), empty)
        XCTAssertEqual(model.calls, 3)
    }

    func testOtherFailuresAreNotRetried() async {
        for error in [ActionModelError.rateLimited(retryAfter: 5, message: "slow down"), .timedOut(seconds: 10), .network("offline")] {
            let model = FakeModel(.fail([], error), .events(reply))
            await assertThrows(RetryingActionModel(model), error)
            XCTAssertEqual(model.calls, 1, "\(error)")
        }
    }

    func testAFailureAfterAnActionIsNotRetried() async {
        // The action may already have run on the phone.
        let model = FakeModel(.fail([.action(.tap(element: 1))], empty), .events(reply))
        await assertThrows(RetryingActionModel(model), empty)
        XCTAssertEqual(model.calls, 1)
    }

    func testItKeepsTheWrappedModelsName() {
        XCTAssertEqual(RetryingActionModel(FakeModel(.events(reply), name: "inkling-2-small")).name, "inkling-2-small")
    }

    private func collect(_ model: RetryingActionModel) async throws -> [ModelEvent] {
        var events: [ModelEvent] = []
        for try await event in model.actions(for: request) { events.append(event) }
        return events
    }

    private func assertThrows(_ model: RetryingActionModel, _ expected: ActionModelError, line: UInt = #line) async {
        do {
            _ = try await collect(model)
            XCTFail("expected \(expected)", line: line)
        } catch {
            XCTAssertEqual(error as? ActionModelError, expected, line: line)
        }
    }
}
