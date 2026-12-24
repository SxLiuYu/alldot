import XCTest
import StardiveProtocol
@testable import AgentLoop

/// The countdown before risky actions: both triggers, completion and every way to cancel.
final class ConfirmationTests: XCTestCase {
    // MARK: Triggers and completion

    func testTheGateCountsDownBeforeTappingSend() async {
        let h = Harness(screen: Screens.compose)
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))

        await h.say("send it")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|send it",
            "confirming Confirming|Tap Send|3",
            "confirming Confirming|Tap Send|2",
            "confirming Confirming|Tap Send|1",
            "acting Tapping|send it",
            "done Done|Sent",
            "listening Listening",
        ])
    }

    func testTheModelCanAskForACountdownBeforeItsNextAction() async {
        let h = Harness(screen: Screens.calculator)
        h.model.reply(.confirm(what: "Clear the result"), .tap(element: 2), .tap(element: 3), .done(summary: "Pressed"))

        await h.say("press seven eight")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 3)])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|press seven eight",
            "confirming Confirming|Clear the result|3",
            "confirming Confirming|Clear the result|2",
            "confirming Confirming|Clear the result|1",
            "acting Tapping|press seven eight",
            "done Done|Pressed",
            "listening Listening",
        ], "one countdown, for the first tap only")
    }

    func testBothTriggersTogetherCountDownOnceInTheModelsWords() async {
        let h = Harness(screen: Screens.compose)
        h.model.reply(.confirm(what: "Send \u{201C}hi\u{201D} to Sam"), .tap(element: 2), .done(summary: "Sent"))

        await h.say("send it")
        await h.backToListening()

        let countdowns = h.statuses.values.filter { $0.phase == .confirming }
        XCTAssertEqual(countdowns.map(\.countdown), [3, 2, 1])
        XCTAssertEqual(Set(countdowns.map(\.detail)), ["Send \u{201C}hi\u{201D} to Sam"])
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
    }

    func testEnterInAMessageFieldCountsDown() async {
        let h = Harness(screen: Screens.compose)
        h.model.reply(.tap(element: 1), .type(text: "hi"), .enter, .done(summary: "Sent"))

        await h.say("text hi")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1), .type(text: "hi"), .enter])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|text hi",
            "acting Tapping|text hi",
            "acting Typing|text hi",
            "confirming Confirming|Send with the Return key|3",
            "confirming Confirming|Send with the Return key|2",
            "confirming Confirming|Send with the Return key|1",
            "acting Entering|text hi",
            "done Done|Sent",
            "listening Listening",
        ])
    }

    func testEnterInASearchDoesNotCountDown() async {
        let h = Harness(screen: Screens.search)
        h.model.reply(.tap(element: 1), .type(text: "coffee"), .enter, .done(summary: "Searched"))

        await h.say("search coffee")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1), .type(text: "coffee"), .enter])
        XCTAssertFalse(h.statuses.values.contains { $0.phase == .confirming })
    }

    func testTheCountdownLengthIsConfigurable() async {
        let h = Harness(screen: Screens.compose) { $0.confirmationSeconds = 2 }
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))

        await h.say("send it")
        await h.backToListening()

        XCTAssertEqual(h.statuses.values.compactMap(\.countdown), [2, 1])
    }

    func testZeroSecondsSkipsBothRiskGateAndModelCountdowns() async throws {
        let send = try XCTUnwrap(Screens.compose.element(2))
        let actions: [Action] = [.tap(element: 2), .tapPoint(x: send.centerX, y: send.centerY), .enter]
        for action in actions {
            let h = Harness(screen: Screens.compose) { $0.confirmationSeconds = 0 }
            h.model.reply(action, .done(summary: "Sent"))
            await h.say("send it")
            await h.backToListening()
            XCTAssertEqual(h.phone.performed.values, [action])
            XCTAssertFalse(h.statuses.values.contains { $0.phase == .confirming })
        }

        let h = Harness(screen: Screens.compose) { $0.confirmationSeconds = 0 }
        h.model.reply(.confirm(what: "Discard draft"), .tap(element: 3), .done(summary: "Closed"))
        await h.say("discard it")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertFalse(h.statuses.values.contains { $0.phase == .confirming })
    }

    // MARK: Cancelling

    /// A loop paused two seconds before tapping Send, on a clock the test moves by hand.
    private func harnessMidCountdown() async -> Harness {
        let h = Harness(screen: Screens.compose, manualClock: true)
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))
        await h.say("send it")
        await h.status("countdown at 3") { $0.countdown == 3 }
        await h.clock.advanceSleeper(by: 1)
        await h.status("countdown at 2") { $0.countdown == 2 }
        return h
    }

    func testTheCancelButtonCancelsTheRiskyActionAndEndsTheTask() async {
        let h = await harnessMidCountdown()

        await h.loop.cancelPendingConfirmation()
        await h.clock.advanceSleeper(by: 1.2)
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertEqual(h.model.requests.count, 1, "the model is not asked again")
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|send it",
            "confirming Confirming|Tap Send|3",
            "confirming Confirming|Tap Send|2",
            "done Cancelled|Tap Send",
            "listening Listening",
        ])

        // The cancelled task is gone: what comes next is a fresh instruction.
        h.model.reply(.done(summary: "Opened Maps"))
        await h.say("open Maps")
        await h.status("done") { $0.phase == .done && $0.label == "Done" }
        XCTAssertEqual(h.instructions.last, "open Maps")
        XCTAssertEqual(h.phone.started.values, [])
    }

    func testAStopCommandCancelsTheRiskyAction() async {
        let h = await harnessMidCountdown()

        await h.say("Stop!")
        await h.clock.advanceSleeper(by: 1.2)
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertEqual(h.statusLines.suffix(3), ["confirming Confirming|Tap Send|2", "done Stopped|Stop!", "listening Listening"])
    }

    func testANewUtteranceCancelsTheRiskyActionAndCorrectsTheTask() async {
        let h = await harnessMidCountdown()
        h.model.reply(.done(summary: "Left it unsent"))

        await h.say("wait, don't send it")
        await h.status("done") { $0.phase == .done }
        await h.clock.advanceSleeper(by: 1.2)
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertEqual(h.instructions, ["send it", "send it\nwait, don't send it"])
        XCTAssertEqual(h.statusLines.suffix(4), [
            "confirming Confirming|Tap Send|2",
            "thinking Thinking|wait, don't send it",
            "done Done|Left it unsent",
            "listening Listening",
        ])
    }

    func testTheFirstPartialOfNewSpeechCancelsTheRiskyAction() async {
        let h = await harnessMidCountdown()
        h.model.reply(.done(summary: "Left it unsent"))

        await h.loop.handle(partial: "wait")
        await h.backToListening()
        XCTAssertEqual(h.statusLines.suffix(2), ["confirming Confirming|Tap Send|2", "listening Listening"])
        await eventually("the interrupted turn to report") { h.metrics.values.map(\.outcome) == [.interrupted] }
        h.clock.advance(by: 3)
        XCTAssertEqual(h.phone.started.values, [], "the countdown is gone; time passing sends nothing")

        await h.say("wait, don't send it")
        await h.status("done") { $0.phase == .done }
        XCTAssertEqual(h.instructions, ["send it", "send it\nwait, don't send it"])
        XCTAssertEqual(h.phone.started.values, [])
    }

    func testACancelThatArrivesAsTheCountdownEndsStillStopsTheAction() async {
        let clock = LateWakingClock()
        let h = Harness(screen: Screens.compose, loopClock: clock) { $0.confirmationSeconds = 1 }
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))

        await h.say("send it")
        await h.status("the last second of the countdown") { $0.countdown == 1 }
        await h.loop.cancelPendingConfirmation()
        clock.gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [], "the countdown's sleep ended normally, yet nothing is sent")
        XCTAssertEqual(h.statusLines.suffix(3), ["confirming Confirming|Tap Send|1", "done Cancelled|Tap Send", "listening Listening"])
    }

    func testTheCancelButtonDoesNothingWithoutACountdown() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.loop.cancelPendingConfirmation()
        await h.say("open Maps")
        await h.backToListening()
        await h.loop.cancelPendingConfirmation()

        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|open Maps",
            "acting Opening Maps|open Maps",
            "done Done|Opened Maps",
            "listening Listening",
        ])
    }
}
