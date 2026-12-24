import XCTest
import StardiveProtocol
@testable import ActionModels

final class FallbackActionModelTests: XCTestCase {
    private let request = ModelRequest(instruction: "x", observation: Observation(jpeg: nil, width: 440, height: 956, elements: []))
    private let timing = ModelTiming(firstTokenMs: 1, firstActionMs: 2, totalMs: 3)
    private var primaryReply: [ModelEvent] { [.action(.tap(element: 1)), .finished(timing)] }
    private var secondaryReply: [ModelEvent] { [.action(.tap(element: 2)), .finished(timing)] }
    private let clock = FakeClock()

    private func fallback(_ primary: FakeModel, _ secondary: FakeModel, window: TimeInterval = 60) -> FallbackActionModel {
        let clock = clock
        return FallbackActionModel(primary: primary, secondary: secondary, rateLimitWindow: window, now: { clock.now })
    }

    func testPrimaryAnswersWhenItWorks() async throws {
        let primary = FakeModel(.events(primaryReply), name: "primary")
        let secondary = FakeModel(.events(secondaryReply), name: "secondary")
        let events = try await collect(fallback(primary, secondary))
        XCTAssertEqual(events, primaryReply)
        XCTAssertEqual(secondary.calls, 0)
        XCTAssertEqual(fallback(primary, secondary).name, "primary or secondary")
    }

    func testFailureBeforeAnyActionFallsBack() async throws {
        for error in [ActionModelError.network("offline"), .timedOut(seconds: 10), .http(status: 500, message: "boom"), .badReply("the model's answer was empty")] {
            let primary = FakeModel(.fail([], error))
            let secondary = FakeModel(.events(secondaryReply))
            let events = try await collect(fallback(primary, secondary))
            XCTAssertEqual(events, secondaryReply, "\(error)")
        }
    }

    func testFailureAfterAnActionPropagates() async {
        let primary = FakeModel(.fail([.action(.tap(element: 1))], ActionModelError.network("lost")))
        let secondary = FakeModel(.events(secondaryReply))
        var events: [ModelEvent] = []
        do {
            for try await event in fallback(primary, secondary).actions(for: request) { events.append(event) }
            XCTFail("expected the primary's error")
        } catch {
            XCTAssertEqual(error as? ActionModelError, .network("lost"))
        }
        XCTAssertEqual(events, [.action(.tap(element: 1))])
        XCTAssertEqual(secondary.calls, 0)
    }

    func testRateLimitKeepsUsingTheSecondaryUntilRetryAfterPasses() async throws {
        let primary = FakeModel(.fail([], ActionModelError.rateLimited(retryAfter: 30, message: "slow down")), .events(primaryReply))
        let secondary = FakeModel(.events(secondaryReply))
        let model = fallback(primary, secondary)

        try await assertNextReply(model, secondaryReply)
        clock.advance(29)
        try await assertNextReply(model, secondaryReply)
        XCTAssertEqual(primary.calls, 1, "the primary is not asked inside the window")
        clock.advance(2)
        try await assertNextReply(model, primaryReply)
        XCTAssertEqual(primary.calls, 2)
        XCTAssertEqual(secondary.calls, 2)
    }

    func testRateLimitWithoutRetryAfterUsesTheWindow() async throws {
        let primary = FakeModel(.fail([], ActionModelError.rateLimited(retryAfter: nil, message: "slow down")), .events(primaryReply))
        let secondary = FakeModel(.events(secondaryReply))
        let model = fallback(primary, secondary, window: 60)

        try await assertNextReply(model, secondaryReply)
        clock.advance(59)
        try await assertNextReply(model, secondaryReply)
        clock.advance(2)
        try await assertNextReply(model, primaryReply)
    }

    func testOtherFailuresDoNotOpenAWindow() async throws {
        let primary = FakeModel(.fail([], ActionModelError.network("offline")), .events(primaryReply))
        let secondary = FakeModel(.events(secondaryReply))
        let model = fallback(primary, secondary)

        try await assertNextReply(model, secondaryReply)
        try await assertNextReply(model, primaryReply)
    }

    func testSecondaryFailurePropagates() async {
        let primary = FakeModel(.fail([], ActionModelError.network("offline")))
        let secondary = FakeModel(.fail([], ActionModelError.http(status: 401, message: "bad key")))
        do {
            _ = try await collect(fallback(primary, secondary))
            XCTFail("expected the secondary's error")
        } catch {
            XCTAssertEqual(error as? ActionModelError, .http(status: 401, message: "bad key"))
        }
    }

    func testCancellationEndsThePrimaryAndDoesNotFallBack() async throws {
        let started = expectation(description: "primary started")
        let ended = expectation(description: "primary stream ended")
        let secondaryAsked = expectation(description: "secondary asked")
        secondaryAsked.isInverted = true
        let primary = FakeModel(.hang, onCall: { started.fulfill() }, onTermination: { ended.fulfill() })
        let secondary = FakeModel(.events(secondaryReply), onCall: { secondaryAsked.fulfill() })
        let model = fallback(primary, secondary)
        let consumer = Task { for try await _ in model.actions(for: request) {} }

        await fulfillment(of: [started], timeout: 5)
        consumer.cancel()
        await fulfillment(of: [ended], timeout: 5)
        // The fallback decides after the consumer has already stopped, so give it time to err.
        await fulfillment(of: [secondaryAsked], timeout: 0.5)
        XCTAssertEqual(secondary.calls, 0)
    }

    private func assertNextReply(_ model: FallbackActionModel, _ expected: [ModelEvent], line: UInt = #line) async throws {
        let events = try await collect(model)
        XCTAssertEqual(events, expected, line: line)
    }

    private func collect(_ model: FallbackActionModel) async throws -> [ModelEvent] {
        var events: [ModelEvent] = []
        for try await event in model.actions(for: request) { events.append(event) }
        return events
    }
}

/// An action model that plays scripted outcomes, one per call; the last one repeats.
final class FakeModel: ActionModel, @unchecked Sendable {
    enum Outcome {
        case events([ModelEvent])
        case fail([ModelEvent], Error)
        /// Never finishes.
        case hang
    }

    private let lock = NSLock()
    private var outcomes: [Outcome]
    private var callCount = 0
    private let onCall: (() -> Void)?
    private let onTermination: (() -> Void)?

    let name: String

    init(_ outcomes: Outcome..., name: String = "fake", onCall: (() -> Void)? = nil, onTermination: (() -> Void)? = nil) {
        self.outcomes = outcomes
        self.name = name
        self.onCall = onCall
        self.onTermination = onTermination
    }

    var calls: Int { lock.withLock { callCount } }

    func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        let outcome = lock.withLock {
            callCount += 1
            return outcomes.count > 1 ? outcomes.removeFirst() : outcomes[0]
        }
        onCall?()
        return AsyncThrowingStream { continuation in
            continuation.onTermination = { [onTermination] _ in onTermination?() }
            switch outcome {
            case .events(let events):
                events.forEach { continuation.yield($0) }
                continuation.finish()
            case .fail(let events, let error):
                events.forEach { continuation.yield($0) }
                continuation.finish(throwing: error)
            case .hang:
                break
            }
        }
    }
}

final class FakeClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current = Date(timeIntervalSince1970: 1_000_000)

    var now: Date { lock.withLock { current } }

    func advance(_ seconds: TimeInterval) {
        lock.withLock { current += seconds }
    }
}
