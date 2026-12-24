import XCTest
import StardiveProtocol
@testable import AgentLoop

/// New speech while a task runs or just after it: interruptions, corrections and local commands.
final class InterruptionTests: XCTestCase {
    // MARK: Interruptions

    func testSpeechMidBatchStopsTheBatchCancelsTheModelAndMergesTheCorrection() async {
        let h = Harness(screen: Screens.calculator)
        let gate = Gate()
        h.phone.holdPerforms(at: gate)
        h.model.reply(steps: [.emit(.tap(element: 2)), .emit(.tap(element: 3)), .emit(.tap(element: 4)), .stayOpen])
        h.model.reply(.tap(element: 7), .done(summary: "Pressed 0"))

        await h.say("press seven eight nine")
        await eventually("the first tap to start") { h.phone.started.count == 1 }
        await h.say("no wait, zero")
        await eventually("the model request to be cancelled while the tap is still in flight") { h.model.cancelledCalls.values == [0] }
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 7)], "the queued taps never ran")
        XCTAssertEqual(h.instructions, ["press seven eight nine", "press seven eight nine\nno wait, zero"])
        XCTAssertEqual(h.model.requests.values[1].history, [CompletedStep(action: .tap(element: 2), target: "7")])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted, .done])
        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "thinking Thinking|press seven eight nine",
            "acting Tapping|press seven eight nine",
            "thinking Thinking|no wait, zero",
            "acting Tapping|no wait, zero",
            "done Done|Pressed 0",
            "listening Listening",
        ])
        assertNoRepeatedStatuses(h)
    }

    func testAnActionCutOffInFlightIsRecordedAsUncertain() async {
        let h = Harness(screen: Screens.calculator)
        let gate = Gate()
        h.phone.holdPerforms(at: gate, honouringCancellation: true)
        h.model.reply(steps: [.emit(.tap(element: 2)), .stayOpen])
        h.model.reply(.done(summary: "Nothing to do"))

        await h.say("press seven")
        await eventually("the tap to start") { h.phone.started.count == 1 }
        await h.say("never mind that, do nothing")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [])
        XCTAssertEqual(h.model.requests.values[1].history, [
            CompletedStep(action: .tap(element: 2), target: "7", outcome: "interrupted; it may not have happened"),
        ])
    }

    func testSpeechWhileTheModelIsThinkingCancelsTheRequest() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])
        h.model.reply(.open(app: "Safari"), .done(summary: "Opened Safari"))

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.say("no wait, Safari")
        await h.backToListening()

        XCTAssertEqual(h.model.cancelledCalls.values, [0])
        XCTAssertEqual(h.instructions, ["open Maps", "open Maps\nno wait, Safari"])
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Safari")])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted, .done])
    }

    func testAnActionThatFinishesAfterTheInterruptionIsStillCounted() async {
        let h = Harness(screen: Screens.calculator)
        let gate = Gate()
        h.phone.holdPerforms(at: gate)
        h.model.reply(steps: [.emit(.tap(element: 2)), .stayOpen])
        h.model.reply(.done(summary: "Left it"))

        await h.say("press seven")
        await eventually("the tap to start") { h.phone.started.count == 1 }
        await h.say("that will do")
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted, .done])
        XCTAssertEqual(h.metrics.values.map(\.actions), [1, 0], "the tap happened, so the interrupted task counts it")
        XCTAssertNotNil(h.metrics.values[0].firstActionPerformedAfter)
    }

    func testATurnThatInterruptsAnActionLetsTheScreenSettleBeforeLooking() async {
        let h = Harness(screen: Screens.calculator)
        let gate = Gate()
        h.phone.holdPerforms(at: gate)
        h.phone.react { $0 == .tap(element: 1) ? Screens.maps : nil }
        h.model.reply(steps: [.emit(.tap(element: 1)), .stayOpen])
        h.model.reply(.done(summary: "Left it"))

        await h.say("open the history")
        await eventually("the tap to start") { h.phone.started.count == 1 }
        await h.say("no, leave it")
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.settling.calls.count, 1, "the interrupted tap was never waited out, so the next turn waits first")
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.model.requests.values[1].observation.appBundleID, "com.apple.Maps")
    }

    func testACorrectionRightAfterDoneLetsTheLastActionSettle() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))
        h.model.reply(.done(summary: "Left it"))

        await h.say("open Maps")
        await h.backToListening()
        XCTAssertEqual(h.settling.calls.count, 0)
        await h.say("no wait, Safari")
        await h.backToListening(2)

        XCTAssertEqual(h.settling.calls.count, 1, "Maps began opening 1.2 seconds ago and nobody waited for it")
    }

    // MARK: Correction or fresh task

    func testAnUtteranceSoonAfterATaskEndsCorrectsIt() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))
        h.model.reply(.open(app: "Safari"), .done(summary: "Opened Safari"))

        await h.say("open Maps")
        await h.backToListening()
        h.clock.advance(by: 2)
        await h.say("no wait, Safari")
        await h.backToListening(2)

        XCTAssertEqual(h.instructions, ["open Maps", "open Maps\nno wait, Safari"])
        XCTAssertEqual(h.model.requests.values[1].history, [
            CompletedStep(action: .open(app: "Maps")),
            CompletedStep(action: .done(summary: "Opened Maps")),
        ])
        XCTAssertEqual(h.settling.calls.count, 0, "two seconds on, the screen has settled by itself")
    }

    func testAnUtteranceLongAfterATaskEndsStartsAFreshTask() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))
        h.model.reply(.open(app: "Safari"), .done(summary: "Opened Safari"))

        await h.say("open Maps")
        await h.backToListening()
        h.clock.advance(by: 10)
        await h.say("open Safari")
        await h.backToListening(2)

        XCTAssertEqual(h.instructions, ["open Maps", "open Safari"])
        XCTAssertEqual(h.model.requests.values[1].history, [])
    }

    func testAnUtteranceAfterAStopStartsAFreshTask() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])
        h.model.reply(.open(app: "Safari"), .done(summary: "Opened Safari"))

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.say("stop")
        await h.say("open Safari")
        await h.backToListening()

        XCTAssertEqual(h.instructions, ["open Maps", "open Safari"])
        XCTAssertEqual(h.model.requests.values[1].history, [])
    }

    func testATurnStoppedMidActionLeavesNoTraceInTheNextTask() async {
        let h = Harness(screen: Screens.calculator)
        let gate = Gate()
        h.phone.holdPerforms(at: gate)
        h.model.reply(steps: [.emit(.tap(element: 2)), .stayOpen])
        h.model.reply(.done(summary: "Nothing to do"))

        await h.say("press seven")
        await eventually("the tap to start") { h.phone.started.count == 1 }
        await h.say("stop")
        await h.say("what is on the screen")
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertEqual(h.instructions, ["press seven", "what is on the screen"])
        XCTAssertEqual(h.model.requests.values[1].history, [], "the stopped task's tap is not the new task's history")
    }

    func testAnUtteranceAfterANavigationCommandStartsAFreshTask() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])
        h.model.reply(.done(summary: "Nothing to do"))

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.say("go home")
        await h.backToListening()
        await h.say("what is on the screen")
        await h.backToListening(2)

        XCTAssertEqual(h.instructions, ["open Maps", "what is on the screen"])
    }

    func testATurnInterruptedDuringItsLookNeverAsksTheModel() async {
        let h = Harness()
        let gate = Gate()
        h.phone.holdObserves(at: gate)
        h.model.reply(.open(app: "Safari"), .done(summary: "Opened Safari"))

        await h.say("open Maps")
        await eventually("the first look") { h.phone.looks.count == 1 }
        await h.say("no wait, Safari")
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.instructions, ["open Maps\nno wait, Safari"], "the interrupted turn's look is thrown away")
        XCTAssertEqual(h.phone.busiest, 1)
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Safari")])
        XCTAssertEqual(h.metrics.values.map(\.modelCalls), [0, 1])
    }

    // MARK: Local commands

    func testStopCancelAndNeverMindHaltTheTaskWithoutReachingTheModel() async {
        for command in ["Stop.", "cancel", "Never mind"] {
            let h = Harness(screen: Screens.calculator)
            let gate = Gate()
            h.phone.holdPerforms(at: gate)
            h.model.reply(steps: [.emit(.tap(element: 2)), .emit(.tap(element: 3)), .stayOpen])

            await h.say("press seven eight")
            await eventually("the first tap to start") { h.phone.started.count == 1 }
            await h.say(command)
            gate.open()
            await h.backToListening()

            XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)], "\(command): the queued tap never ran")
            XCTAssertEqual(h.model.requests.count, 1, "\(command) never reaches the model")
            XCTAssertEqual(h.model.cancelledCalls.values, [0])
            XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted])
            XCTAssertEqual(h.statusLines, [
                "listening Listening",
                "thinking Thinking|press seven eight",
                "acting Tapping|press seven eight",
                "done Stopped|\(command)",
                "listening Listening",
            ])
        }
    }

    func testTheStopMethodHaltsTheTaskAndTheLoopStaysReady() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])
        h.model.reply(.done(summary: "Opened Safari"))

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.loop.stop()
        await h.backToListening()
        XCTAssertEqual(h.model.cancelledCalls.values, [0])
        XCTAssertEqual(h.statusLines.suffix(2), ["done Stopped", "listening Listening"])

        await h.say("open Safari")
        await h.backToListening(2)
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Opened Safari", "listening Listening"])
    }

    func testGoHomePressesHomeWithoutTheModel() async {
        for command in ["Go home.", "home"] {
            let h = Harness(screen: Screens.maps)
            h.phone.failNextObserve("unavailable screen")

            if command == "home" { await h.hear(command) }
            await h.say(command)
            await h.backToListening()

            XCTAssertEqual(h.phone.performed.values, [.home])
            XCTAssertTrue(h.phone.looks.values.isEmpty)
            XCTAssertEqual(h.model.requests.count, 0)
            XCTAssertEqual(h.statusLines, ["listening Listening", "acting Going Home|\(command)", "listening Listening"])
        }
    }

    func testScrollCommandsSwipeWithoutTheModel() async {
        for (command, swipe) in [("Scroll down", SwipeDirection.up), ("scroll up please", .down)] {
            let h = Harness(screen: Screens.maps)

            await h.say(command)
            await h.backToListening()

            XCTAssertEqual(h.phone.performed.values, [.swipe(swipe)])
            XCTAssertTrue(h.phone.looks.values.isEmpty)
            XCTAssertEqual(h.model.requests.count, 0)
            XCTAssertEqual(h.statusLines, ["listening Listening", "acting Scrolling|\(command)", "listening Listening"])
        }
    }

    func testInterruptedLocalScrollSettlesBeforeTheNextLook() async {
        let h = Harness(screen: Screens.maps)
        let gate = Gate()
        h.phone.holdPerforms(at: gate)
        h.model.reply(.done(summary: "ok"))
        await h.say("scroll down")
        await eventually("scroll in flight") { h.phone.started.count == 1 }
        await h.say("tap the first result")
        gate.open()
        await h.backToListening()
        XCTAssertEqual(h.settling.calls.count, 1)
        XCTAssertEqual(h.phone.busiest, 1)
    }

    func testANavigationCommandHaltsTheRunningTaskFirst() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.say("go home")
        await h.backToListening()

        XCTAssertEqual(h.model.cancelledCalls.values, [0])
        XCTAssertEqual(h.phone.performed.values, [.home])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.statusLines, ["listening Listening", "thinking Thinking|open Maps", "acting Going Home|go home", "listening Listening"])
    }

    func testAFailedLocalCommandReportsThePhoneError() async {
        let h = Harness()
        h.phone.failNextPerform("The runner stopped responding")

        await h.say("go home")
        await h.backToListening()

        XCTAssertEqual(h.statusLines, [
            "listening Listening",
            "acting Going Home|go home",
            "error Phone Error|The runner stopped responding",
            "listening Listening",
        ])
    }
}
