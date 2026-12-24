import XCTest
import StardiveProtocol
@testable import AgentLoop

/// Turns that start from the partial transcript, while the user is still speaking.
final class EarlyStartTests: XCTestCase {
    private func harness(screen: Observation = Screens.home, configure: @escaping (inout AgentLoopConfig) -> Void = { _ in }) -> Harness {
        Harness(screen: screen) { config in
            config.startsWhileSpeaking = true
            configure(&config)
        }
    }

    /// Gives the loop real time to do something it must not do.
    private func pause() async {
        try? await Task.sleep(nanoseconds: 30_000_000)
    }

    func testAnAppIsOpenedBeforeTheSentenceEnds() async {
        let h = harness()
        h.phone.react { $0 == .open(app: "Maps") ? Screens.maps : nil }
        h.model.reply(.open(app: "Maps"))
        h.model.reply(.tap(element: 1), .type(text: "coffee"), .enter, .done(summary: "Searched for coffee"))

        await h.hear("open Maps and")
        await eventually("Maps to open") { h.phone.performed.values == [.open(app: "Maps")] }
        h.clock.advance(by: 2)
        await h.say("Open Maps and search for coffee.")
        await h.backToListening()

        let requests = h.model.requests.values
        XCTAssertEqual(requests.map(\.instruction), ["open Maps and", "Open Maps and search for coffee."])
        XCTAssertEqual(requests.map(\.sentenceUnfinished), [true, false])
        XCTAssertEqual(requests[1].history, [CompletedStep(action: .open(app: "Maps"))])
        XCTAssertEqual(requests[1].observation.appBundleID, "com.apple.Maps")
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps"), .tap(element: 1), .type(text: "coffee"), .enter])

        let metrics = h.metrics.values
        XCTAssertEqual(metrics.count, 1)
        XCTAssertEqual(metrics[0].outcome, .done)
        XCTAssertEqual(metrics[0].instruction, "Open Maps and search for coffee.")
        XCTAssertEqual(metrics[0].startedEarlyBy, 2)
        XCTAssertEqual(metrics[0].firstActionPerformedAfter, -2)
        XCTAssertEqual(metrics[0].modelCalls, 2)
        XCTAssertEqual(metrics[0].earlyModelCalls, 1)
        assertNoRepeatedStatuses(h)
    }

    func testAWaitFromAnUnfinishedSentenceIsNeverCarriedOut() async {
        let h = harness()
        h.model.reply(.wait(seconds: 2))
        h.model.reply(.done(summary: "Nothing to do"))

        await h.hear("work out seven times eight")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.say("Work out seven times eight.")
        await h.backToListening()

        XCTAssertEqual(h.phone.started.values, [], "the wait only meant that nothing was certain yet")
        XCTAssertEqual(h.model.requests.values.map(\.sentenceUnfinished), [true, false])
    }

    func testAskingAgainMidSentenceReusesTheLookUntilItIsOld() async {
        let h = harness()
        h.model.reply(.wait(seconds: 1))
        h.model.reply(.wait(seconds: 1))
        h.model.reply(.wait(seconds: 1))
        h.model.reply(.done(summary: "Nothing to do"))

        await h.hear("can you")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.hear("can you please")
        await eventually("the second request") { h.model.requests.count == 2 }
        XCTAssertEqual(h.phone.looks.count, 1, "nothing was touched, so the first look still serves")

        h.clock.advance(by: 3)
        await h.hear("can you please tell")
        await eventually("the third request") { h.model.requests.count == 3 }
        XCTAssertEqual(h.phone.looks.count, 2, "a look older than its lifetime is replaced")

        await h.say("Can you please tell.")
        await h.backToListening()
        XCTAssertEqual(h.phone.started.values, [])
    }

    func testANameTheTranscriptEndsInIsNotActedOnUntilMoreIsSaid() async {
        let h = harness()
        h.model.reply(.open(app: "Google"))
        h.model.reply(.open(app: "Google Translate"))
        h.model.reply(.done(summary: "Opened Google Translate"))

        await h.hear("open Google")
        await eventually("the first request") { h.model.requests.count == 1 }
        await pause()
        XCTAssertEqual(h.phone.started.values, [], "the name may not be complete yet")

        await h.hear("open Google Translate and")
        await eventually("Google Translate to open") { h.phone.performed.count == 1 }
        await h.say("open Google Translate and")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.open(app: "Google Translate")])
        XCTAssertEqual(h.instructions, ["open Google", "open Google Translate and", "open Google Translate and"])
    }

    func testTypingWaitsForTheSentenceAndRunsWhenItEndsAsHeard() async {
        let h = harness(screen: Screens.search)
        h.model.reply(.tap(element: 1), .type(text: "pizza"), .enter, .done(summary: "Searched for pizza"))

        await h.hear("look up pizza")
        await eventually("the field to be tapped") { h.phone.performed.values == [.tap(element: 1)] }
        await pause()
        XCTAssertEqual(h.phone.started.values, [.tap(element: 1)], "typing waits for the end of the sentence")

        await h.say("Look up pizza.")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1), .type(text: "pizza"), .enter])
        XCTAssertEqual(h.model.requests.count, 1, "the reply written on the partial was the reply to the sentence")
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.done])
        XCTAssertEqual(h.statuses.values.last { $0.phase == .done }?.detail, "Searched for pizza")
    }

    func testHeldStepsAreAskedAgainWhenTheUserSaidMore() async {
        let h = harness(screen: Screens.search)
        h.model.reply(.tap(element: 1), .type(text: "pizza"), .enter, .done(summary: "Searched for pizza"))
        h.model.reply(.type(text: "pizza near me"), .enter, .done(summary: "Searched"))

        await h.hear("look up pizza")
        await eventually("the field to be tapped") { h.phone.performed.values == [.tap(element: 1)] }
        await h.say("look up pizza near me")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1), .type(text: "pizza near me"), .enter])
        let requests = h.model.requests.values
        XCTAssertEqual(requests.map(\.sentenceUnfinished), [true, false])
        XCTAssertEqual(requests[1].history, [CompletedStep(action: .tap(element: 1), target: "Search")])
    }

    func testWaitMeansNothingIsCertainYet() async {
        let h = harness()
        h.model.reply(.wait(seconds: 1))
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.hear("can you")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.say("can you open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
        XCTAssertEqual(h.instructions, ["can you", "can you open Maps"])
    }

    func testAFailedRequestOnHalfASentenceIsNotAnError() async {
        let h = harness()
        h.model.reply(steps: [.fail("the model returned nothing")])
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.hear("open Maps and")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.say("open Maps and wait there")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
        XCTAssertFalse(h.statuses.values.contains { $0.phase == .error })
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.done])
    }

    func testWordsTheRecogniserRevisedDropTheRestOfTheReply() async {
        let h = harness(screen: Screens.calculator)
        let gate = Gate()
        h.model.reply(steps: [.emit(.tap(element: 2)), .hold(gate), .emit(.tap(element: 3))])
        h.model.reply(.tap(element: 7), .done(summary: "Entered seventy"))

        await h.hear("enter seven eight")
        await eventually("the first key") { h.phone.performed.values == [.tap(element: 2)] }
        await h.hear("enter seventy")
        gate.open()
        await eventually("the second request") { h.model.requests.count == 2 }
        await h.say("enter seventy")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2), .tap(element: 7)], "the 8 was for words that were revised")
        XCTAssertEqual(h.model.requests.values[1].history, [CompletedStep(action: .tap(element: 2), target: "7")])
    }

    func testARiskyStepWaitsForTheSentenceThenCountsDown() async {
        let h = harness(screen: Screens.compose)
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))

        await h.hear("send that message")
        await eventually("the request") { h.model.requests.count == 1 }
        await pause()
        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertFalse(h.statuses.values.contains { $0.phase == .confirming }, "no countdown on half a sentence")

        await h.say("send that message")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .confirming })
    }

    func testSkippingCountdownsStillWaitsForTheWholeSentence() async {
        let h = harness(screen: Screens.compose) { $0.confirmationSeconds = 0 }
        h.model.reply(.tap(element: 2), .done(summary: "Sent"))
        await h.hear("send that message")
        await eventually("the request") { h.model.requests.count == 1 }
        await pause()
        XCTAssertEqual(h.phone.started.values, [])

        await h.say("send that message")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 2)])
        XCTAssertFalse(h.statuses.values.contains { $0.phase == .confirming })
    }

    func testALocalCommandNeverStartsEarly() async {
        let h = harness()

        await h.hear("go home")
        await pause()
        XCTAssertEqual(h.model.requests.count, 0)
        await h.say("go home")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.home])
        XCTAssertEqual(h.model.requests.count, 0)
    }

    func testOneWordDoesNotStartATurn() async {
        let h = harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.hear("open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        XCTAssertEqual(h.model.requests.count, 0)
        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.model.requests.values.map(\.sentenceUnfinished), [false])
    }

    func testStopWhileStillSpeakingHaltsTheEarlyTurn() async {
        let h = harness()
        h.model.reply(steps: [.stayOpen])

        await h.hear("open Maps and")
        await eventually("the request") { h.model.requests.count == 1 }
        await h.say("stop")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [])
        XCTAssertEqual(h.model.cancelledCalls.values, [0])
        XCTAssertEqual(h.metrics.values.map(\.outcome), [.interrupted])
    }

    func testEarlyRequestsAreCappedPerSentence() async {
        let h = harness { $0.maxEarlyModelCalls = 1 }
        h.model.reply(.wait(seconds: 1))
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.hear("can you")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.hear("can you open")
        await pause()
        XCTAssertEqual(h.model.requests.count, 1, "the second request waits for the whole sentence")
        await h.say("can you open Maps")
        await h.backToListening()

        XCTAssertEqual(h.model.requests.values.map(\.sentenceUnfinished), [true, false])
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
    }

    func testANewSentenceCorrectsTheTaskItInterrupts() async {
        let h = harness()
        let gate = Gate()
        h.model.reply(steps: [.hold(gate)])
        h.model.reply(.open(app: "Safari"))
        h.model.reply(.done(summary: "Opened Safari"))

        await h.say("open Maps")
        await eventually("the first request") { h.model.requests.count == 1 }
        await h.hear("no wait Safari please")
        await eventually("the second request") { h.model.requests.count == 2 }
        await h.say("No wait, Safari please.")
        await h.backToListening()

        XCTAssertEqual(h.model.cancelledCalls.values, [0], "the first words of new speech interrupt")
        XCTAssertEqual(h.instructions[1], "open Maps\nno wait Safari please")
        XCTAssertEqual(h.instructions.last, "open Maps\nNo wait, Safari please.")
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Safari")])
    }
}

final class TranscriptTests: XCTestCase {
    func testExtends() {
        XCTAssertTrue(Transcript.extends("Open Google Translate and", "open google"))
        XCTAssertTrue(Transcript.extends("open Google Translate", "Open Google Trans"))
        XCTAssertTrue(Transcript.extends("Open Maps.", "open maps"))
        XCTAssertTrue(Transcript.extends("anything", ""))
        XCTAssertFalse(Transcript.extends("enter seventy", "enter seven eight"))
        XCTAssertFalse(Transcript.extends("open", "open maps"))
    }

    func testSameWordsIgnoresCaseAndPunctuation() {
        XCTAssertTrue(Transcript.sameWords("Look up pizza.", "look up pizza"))
        XCTAssertTrue(Transcript.sameWords("What's that?", "whats that"))
        XCTAssertFalse(Transcript.sameWords("look up pizza near me", "look up pizza"))
    }

    func testEndsInside() {
        XCTAssertTrue(Transcript.endsInside("open Google", name: "Google Translate"))
        XCTAssertTrue(Transcript.endsInside("open the calc", name: "Calculator"))
        XCTAssertTrue(Transcript.endsInside("open Google Translate", name: "Google Translate"))
        XCTAssertFalse(Transcript.endsInside("open Google Translate and", name: "Google Translate"))
        XCTAssertFalse(Transcript.endsInside("", name: "Maps"))
    }
}
