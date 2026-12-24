import XCTest
import StardiveProtocol
@testable import AgentLoop

/// A task from utterance to outcome: turns, stale batches, limits, failures and status.
final class TaskTests: XCTestCase {
    private let ok = "ok"

    // MARK: Turns

    func testASingleBatchRunsInOrderFromOneLook() async {
        let h = Harness(screen: Screens.calculator)
        h.model.reply(.tap(element: 2), .tap(element: 5), .tap(element: 3), Screens.equalsKey, .done(summary: "Multiplied"))

        await h.say("what is seven times eight")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 5), .tap(element: 3), Screens.equalsKey])
        XCTAssertEqual(h.model.requests.count, 1)
        let request = h.model.requests.values[0]
        XCTAssertEqual(request.instruction, "what is seven times eight")
        XCTAssertNotNil(request.observation.jpeg)
        XCTAssertEqual(request.history, [])
        XCTAssertEqual(h.phone.decidedFrom.values, Array(repeating: request.observation, count: 4))
        XCTAssertEqual(h.phone.looks.values, [true], "keypad taps need no second look")
        XCTAssertEqual(h.settling.calls.count, 0)
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|what is seven times eight",
            "acting Tapping|what is seven times eight",
            "done Done|Multiplied",
            "listening Listening",
        ])
    }

    func testAReplyWithoutDoneSettlesLooksAgainAndPassesTheHistory() async {
        let h = Harness()
        h.phone.react { $0 == .open(app: "Maps") ? Screens.maps : nil }
        h.model.reply(.open(app: "Maps"))
        h.model.reply(.tap(element: 1), .type(text: "coffee"), .enter)
        h.model.reply(.done(summary: "Searched for coffee"))

        await h.say("find coffee in Maps")
        await h.backToListening()

        let requests = h.model.requests.values
        XCTAssertEqual(requests.map(\.instruction), Array(repeating: "find coffee in Maps", count: 3))
        XCTAssertEqual(requests.map(\.observation.appBundleID), ["com.apple.springboard", "com.apple.Maps", "com.apple.Maps"])
        XCTAssertTrue(requests.allSatisfy { $0.observation.jpeg != nil })
        XCTAssertEqual(requests[0].history, [])
        XCTAssertEqual(requests[1].history, [CompletedStep(action: .open(app: "Maps"))])
        XCTAssertEqual(requests[2].history.map(\.action), [.open(app: "Maps"), .tap(element: 1), .type(text: "coffee"), .enter])
        XCTAssertTrue(requests[2].history.allSatisfy { $0.outcome == ok })
        XCTAssertEqual(h.phone.decidedFrom.values.map(\.appBundleID), ["com.apple.springboard", "com.apple.Maps", "com.apple.Maps", "com.apple.Maps"])
        XCTAssertEqual(h.phone.looks.values, [true, true, true])
        XCTAssertEqual(h.settling.calls.count, 1, "not after open, which returns with the app drawn")
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|find coffee in Maps",
            "acting Opening Maps|find coffee in Maps",
            "thinking Thinking|find coffee in Maps",
            "acting Tapping|find coffee in Maps",
            "acting Typing|find coffee in Maps",
            "acting Entering|find coffee in Maps",
            "thinking Thinking|find coffee in Maps",
            "done Done|Searched for coffee",
            "listening Listening",
        ])
    }

    func testAnAnswerIsShownAndKeptWhenTheTaskIsDone() async {
        let h = Harness(screen: Screens.calculator)
        h.model.reply(.say(text: "It is 56"), .done(summary: "Answered"))

        await h.say("what does it say")
        await h.backToListening()

        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|what does it say",
            "acting Answering|It is 56",
            "done Done|It is 56",
            "listening Listening",
        ])
        XCTAssertEqual(h.phone.performed.values, [])
    }

    // MARK: Stale batches

    func testActionsWrittenForAScreenThatATapChangedAreDropped() async {
        let h = Harness()
        h.phone.react { $0 == .tap(element: 1) ? Screens.maps : nil }
        h.model.reply(steps: [.emit(.tap(element: 1)), .emit(.tap(element: 2)), .emit(.done(summary: "Too early")), .stayOpen])
        h.model.reply(.done(summary: "Opened Maps"))

        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1)])
        XCTAssertEqual(h.model.cancelledCalls.values, [0], "the loop stops reading a stale reply")
        XCTAssertEqual(h.model.requests.values[1].history, [CompletedStep(action: .tap(element: 1), target: "Maps")])
        XCTAssertEqual(h.model.requests.values[1].observation.appBundleID, "com.apple.Maps")
        XCTAssertEqual(h.settling.calls.count, 1)
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Opened Maps", "listening Listening"])
    }

    func testFocusingAFieldTypingAndEnterRunFromOneLook() async {
        let h = Harness(screen: Screens.search)
        h.model.reply(.tap(element: 1), .type(text: "coffee"), .enter, .tap(element: 2))
        h.model.reply(.done(summary: "Searched"))

        await h.say("search for coffee")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1), .type(text: "coffee"), .enter])
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.model.requests.count, 2)
    }

    func testATapAfterTypingWaitsForANewLook() async {
        let h = Harness(screen: Screens.search)
        h.model.reply(.type(text: "coffee"), .tap(element: 2))
        h.model.reply(.done(summary: "Typed"))

        await h.say("type coffee and pick the first result")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.type(text: "coffee")])
        XCTAssertEqual(h.model.requests.count, 2)
    }

    func testDoneRightAfterAScreenChangeNeedsNoSecondCall() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.phone.looks.values, [true])
        XCTAssertEqual(h.settling.calls.count, 0)
    }

    // MARK: Bad targets

    func testAnUnknownElementIsRecordedAsAFailedStepAndTheLoopLooksAgain() async {
        let h = Harness()
        h.model.reply(.tap(element: 99), .tap(element: 1))
        h.model.reply(.done(summary: "Gave up"))

        await h.say("tap the thing")
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [], "neither the bad tap nor the one after it reaches the phone")
        XCTAssertEqual(h.model.requests.values[1].history, [
            CompletedStep(action: .tap(element: 99), outcome: "failed: there is no element 99 on the screen"),
        ])
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.settling.calls.count, 0, "nothing was touched, so there is nothing to wait out")
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Gave up", "listening Listening"])
    }

    func testAPointOffTheScreenIsAFailedStep() async {
        let h = Harness()
        h.model.reply(.tapPoint(x: 500, y: 100))
        h.model.reply(.done(summary: "Gave up"))

        await h.say("tap over there")
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertEqual(h.model.requests.values[1].history.map(\.outcome), ["failed: the point is off the screen"])
    }

    // MARK: Limits

    func testTheActionLimitEndsTheTask() async {
        let h = Harness(screen: Screens.calculator) { $0.maxActions = 3 }
        h.model.reply(.tap(element: 2), .tap(element: 3), .tap(element: 4), .tap(element: 2), .tap(element: 3))

        await h.say("type a long number")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 3), .tap(element: 4)])
        XCTAssertEqual(h.statusLines.suffix(2), ["error Step Limit|Stopped after 3 actions without finishing", "listening Listening"])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.failed("Stopped after 3 actions without finishing")])
    }

    func testTheModelCallLimitEndsTheTask() async {
        let h = Harness { $0.maxModelCalls = 2 }
        h.model.reply(.say(text: "Looking"))
        h.model.reply(.say(text: "Still looking"))

        await h.say("find it")
        await h.backToListening()

        XCTAssertEqual(h.model.requests.count, 2)
        XCTAssertEqual(h.statusLines.suffix(2), ["error Step Limit|Stopped after 2 model calls without finishing", "listening Listening"])
    }

    func testTheModelCallLimitIsReportedWithoutLookingAgain() async {
        let h = Harness { $0.maxModelCalls = 2 }
        h.model.reply(.swipe(.up))
        h.model.reply(.swipe(.up))

        await h.say("find it")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.swipe(.up), .swipe(.up)])
        XCTAssertEqual(h.statusLines.suffix(2), ["error Step Limit|Stopped after 2 model calls without finishing", "listening Listening"])
        XCTAssertEqual(h.settling.calls.count, 1, "no settling for a look nobody will use")
        XCTAssertEqual(h.phone.looks.values, [true, true])
    }

    func testTheDefaultLimitsAre25ActionsAnd12ModelCalls() {
        XCTAssertEqual(AgentLoopConfig().maxActions, 25)
        XCTAssertEqual(AgentLoopConfig().maxModelCalls, 12)
    }

    // MARK: Failures

    func testAModelErrorEndsTheTaskAndTheLoopStaysUsable() async {
        let h = Harness()
        h.model.reply(steps: [.fail("The model is overloaded")])
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.say("open Maps")
        await h.backToListening()
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|open Maps",
            "error Model Error|The model is overloaded",
            "listening Listening",
        ])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.failed("The model is overloaded")])

        await h.say("try again")
        await h.backToListening(2)
        XCTAssertEqual(h.instructions, ["open Maps", "open Maps\ntry again"])
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Opened Maps", "listening Listening"])
    }

    func testAModelErrorAfterAnActionEndsTheTask() async {
        let h = Harness(screen: Screens.calculator)
        h.model.reply(steps: [.emit(.tap(element: 2)), .fail("Connection lost")])

        await h.say("press seven")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.statusLines.suffix(2), ["error Model Error|Connection lost", "listening Listening"])
    }

    func testAnEmptyReplyIsAModelError() async {
        let h = Harness()
        h.model.reply()

        await h.say("do something")
        await h.backToListening()

        XCTAssertEqual(h.statusLines.suffix(2), ["error Model Error|The model returned no actions", "listening Listening"])
    }

    func testAPhoneErrorEndsTheTaskAndTheLoopStaysUsable() async {
        let h = Harness(screen: Screens.calculator)
        h.phone.failNextPerform("The runner stopped responding")
        h.model.reply(.tap(element: 2), .tap(element: 3))
        h.model.reply(.tap(element: 2), .done(summary: "Pressed 7"))

        await h.say("press seven")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [])
        XCTAssertEqual(h.phone.started.values, [.tap(element: 2)], "nothing runs after the failed action")
        XCTAssertEqual(h.statusLines.suffix(2), ["error Phone Error|The runner stopped responding", "listening Listening"])

        await h.say("again")
        await h.backToListening(2)
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.model.requests.values[1].history, [
            CompletedStep(action: .tap(element: 2), target: "7", outcome: "failed: The runner stopped responding"),
        ])
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Pressed 7", "listening Listening"])
    }

    func testAFailedLookEndsTheTaskBeforeTheModelIsAsked() async {
        let h = Harness()
        h.phone.failNextObserve("The runner is not reachable")
        h.model.reply(.done(summary: "Nothing to do"))

        await h.say("open Maps")
        await h.backToListening()
        XCTAssertEqual(h.model.requests.count, 0)
        XCTAssertEqual(h.statusLines.suffix(2), ["error Phone Error|The runner is not reachable", "listening Listening"])

        await h.say("open Maps")
        await h.backToListening(2)
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Nothing to do", "listening Listening"])
    }

    func testALongErrorIsCutToOneShortLine() {
        let text = TaskFailure.describe(FakeFailure(String(repeating: "x", count: 300) + "\nsecond line"))
        XCTAssertEqual(text.count, 120)
        XCTAssertTrue(text.hasSuffix("\u{2026}"))
        XCTAssertEqual(TaskFailure.describe(URLError(.timedOut)), URLError(.timedOut).localizedDescription)
    }

    // MARK: Status and metrics

    func testNoStatusIsEmittedTwiceInARow() async {
        let h = Harness(screen: Screens.calculator)
        h.model.reply(.tap(element: 2), .tap(element: 3), .tap(element: 4), .tap(element: 1))
        h.model.reply(.say(text: "Opened history"), .say(text: "Opened history"), .done(summary: "Done"))

        await h.say("press some keys")
        await h.backToListening()

        assertNoRepeatedStatuses(h)
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|press some keys",
            "acting Tapping|press some keys",
            "thinking Thinking|press some keys",
            "acting Answering|Opened history",
            "done Done|Opened history",
            "listening Listening",
        ])
    }

    func testMetricsRecordTheSpeedOfATask() async {
        let h = Harness(screen: Screens.calculator)
        let start = h.clock.now()
        h.phone.spend(0.4, perPerformOn: h.clock)
        h.model.reply(steps: [.spend(1.3, on: h.clock), .emit(.tap(element: 2)), .emit(.tap(element: 1))])
        h.model.reply(steps: [.spend(1.0, on: h.clock), .emit(.done(summary: "Opened history"))])

        await h.say("press seven then open history")
        await h.backToListening()

        XCTAssertEqual(h.metrics.count, 1)
        let metrics = h.metrics.values[0]
        XCTAssertEqual(metrics.instruction, "press seven then open history")
        XCTAssertEqual(metrics.outcome, .done)
        XCTAssertEqual(metrics.utteranceReceivedAt, start)
        XCTAssertEqual(metrics.firstActionEmittedAfter ?? 0, 1.3, accuracy: 0.001)
        XCTAssertEqual(metrics.firstActionPerformedAfter ?? 0, 1.7, accuracy: 0.001)
        XCTAssertEqual(metrics.modelCalls, 2)
        XCTAssertEqual(metrics.actions, 2)
        XCTAssertEqual(metrics.totalTime, 3.1, accuracy: 0.001)
        XCTAssertEqual(metrics.modelTimings, [FakeModel.timing, FakeModel.timing])
    }
}
