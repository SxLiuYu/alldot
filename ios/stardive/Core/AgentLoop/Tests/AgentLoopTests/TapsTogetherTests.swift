import XCTest
import StardiveProtocol
@testable import AgentLoop

/// Taps of one reply that go to the phone in a single request.
final class TapsTogetherTests: XCTestCase {
    /// A harness that sends taps together and waits (in real time, but only until the fake
    /// model's next line arrives) for the taps that follow one.
    private func harness(limit: Int = 8, configure: @escaping (inout AgentLoopConfig) -> Void = { _ in }) -> Harness {
        Harness(screen: Screens.calculator) { config in
            config.maxTapsTogether = limit
            config.tapGatherPause = 0.5
            configure(&config)
        }
    }

    func testStopDuringTapGatherDoesNotSendThePendingTap() async throws {
        let h = harness { $0.tapGatherPause = 2 }
        h.model.reply(steps: [.emit(.tap(element: 2)), .stayOpen])
        await h.say("press seven")
        await eventually("the model request") { h.model.requests.count == 1 }
        // Gathering waits on wall time, not the virtual clock.
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(h.phone.started.count, 0)
        await h.loop.stop()
        await h.backToListening()
        XCTAssertTrue(h.phone.started.values.isEmpty)
        XCTAssertFalse(h.statusLines.contains { $0.hasPrefix("acting Tapping") })
    }

    func testARevisionDuringTapGatherDiscardsTheOldReply() async throws {
        let h = harness { $0.startsWhileSpeaking = true }
        let gate = Gate()
        h.model.reply(steps: [.emit(.tap(element: 2)), .hold(gate)])
        h.model.reply(.tap(element: 3), .done(summary: "Eight"))
        await h.hear("press seven")
        await eventually("the early request") { h.model.requests.count == 1 }
        try await Task.sleep(for: .milliseconds(40))
        await h.say("press eight")
        gate.open()
        await h.backToListening()
        XCTAssertEqual(h.phone.started.values, [.tap(element: 3)])
    }

    func testTheKeysOfACalculationGoToThePhoneInOneRequest() async {
        let h = harness()
        let keys: [Action] = [.tap(element: 2), .tap(element: 5), .tap(element: 3), Screens.equalsKey]
        h.model.reply(steps: keys.map(FakeModel.Step.emit) + [.emit(.say(text: "56")), .emit(.done(summary: "Worked out"))])

        await h.say("Work out seven times eight.")
        await h.backToListening()

        XCTAssertEqual(h.phone.sentTogether.values, [keys])
        XCTAssertEqual(h.phone.performed.values, keys)
        XCTAssertEqual(h.metrics.values.map(\.actions), [4])
        XCTAssertEqual(h.metrics.values.map(\.modelCalls), [1])
    }

    func testATapThatMayChangeTheScreenIsTheLastOfItsGroup() async {
        let h = harness()
        // History is a button: after it the keypad may be gone, so the 8 is not sent.
        h.model.reply(.tap(element: 2), .tap(element: 1), .tap(element: 3))
        h.model.reply(.done(summary: "Opened the history"))

        await h.say("Press seven and show the history.")
        await h.backToListening()

        XCTAssertEqual(h.phone.sentTogether.values, [[.tap(element: 2), .tap(element: 1)]])
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 1)])
        XCTAssertEqual(h.model.requests.count, 2)
        XCTAssertEqual(h.model.requests.values[1].history.map(\.action), [.tap(element: 2), .tap(element: 1)])
    }

    func testNoMoreThanTheLimitGoInOneRequest() async {
        let h = harness(limit: 3)
        let keys: [Action] = [.tap(element: 2), .tap(element: 3), .tap(element: 4), .tap(element: 7), .tap(element: 8)]
        h.model.reply(steps: keys.map(FakeModel.Step.emit) + [.emit(.done(summary: "Typed"))])

        await h.say("Type seven eight nine zero point.")
        await h.backToListening()

        XCTAssertEqual(h.phone.sentTogether.values, [Array(keys[0..<3]), Array(keys[3..<5])])
        XCTAssertEqual(h.phone.performed.values, keys)
    }

    func testATapAtSomethingNotOnTheListIsNotSent() async {
        let h = harness()
        h.model.reply(.tap(element: 2), .tap(element: 99), .tap(element: 3))
        h.model.reply(.done(summary: "Pressed seven"))

        await h.say("Press seven.")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.phone.sentTogether.values, [], "a single tap is an ordinary request")
        XCTAssertEqual(h.model.requests.count, 2)
    }

    func testAFailedRequestMarksEveryTapOfIt() async {
        let h = harness()
        h.phone.failNextPerform("The runner stopped responding")
        h.model.reply(.tap(element: 2), .tap(element: 3), .done(summary: "Pressed"))
        h.model.reply(.done(summary: "Gave up"))

        await h.say("Press seven eight.")
        await h.backToListening()
        await h.say("Try again.")
        await h.backToListening(2)

        XCTAssertEqual(h.model.requests.count, 2)
        XCTAssertEqual(h.model.requests.values.last?.history.map(\.outcome), [
            "failed: The runner stopped responding", "failed: The runner stopped responding",
        ])
    }
}
