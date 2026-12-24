import XCTest
import StardiveProtocol
@testable import AgentLoop

final class PostComposerTests: XCTestCase {
    private let x = "com.atebits.Tweetie2"
    private var timeline: Observation {
        Screens.screen(app: x, [
            ScreenElement(index: 1, kind: "Button", label: "add", x: 396, y: 116, width: 44, height: 44),
            ScreenElement(index: 2, kind: "Cell", label: "Feed", x: 0, y: 228, width: 440, height: 728),
            ScreenElement(index: 3, kind: "Button", label: "Compose post", x: 375, y: 808, width: 56, height: 56),
        ])
    }
    private var draft: Observation {
        Screens.screen(app: x, keyboardVisible: true, Screens.column([
            ("Button", "Cancel", ""), ("TextView", "Draft", ""), ("Button", "Post", ""),
        ]))
    }

    func testOnlyAnUnambiguousRequestForTheXEditorMatches() {
        for instruction in ["Go to X and create a new post", "Open X and then click on create a new post",
                            "Please open Twitter and compose a tweet", "Can you open the composer on X?"] {
            XCTAssertTrue(PostComposer.requested(instruction, on: Screens.home), instruction)
        }
        for instruction in ["create a new post", "compose a post", "tap the Compose post button", "open the post composer"] {
            XCTAssertTrue(PostComposer.requested(instruction, on: timeline), instruction)
            XCTAssertFalse(PostComposer.requested(instruction, on: Screens.home), instruction)
        }
        for instruction in ["post", "open the post", "tap Post", "don't create a new post", "send the post",
                            "create a post saying hello", "tap new post and add photos", "create a new post on Facebook"] {
            XCTAssertFalse(PostComposer.requested(instruction, on: timeline), instruction)
        }
    }

    func testRecordedMissesAreNeverSentForASimpleComposeRequest() async {
        for words in ["Tap create a new post", "Open the composer", "Create a post on X", "Open Twitter and make a new post"] {
            let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
            let draft = draft
            h.phone.react { $0 == .tap(element: 3) ? draft : nil }
            for (x, y) in [(400, 300), (415, 303), (408, 303), (411, 302)] {
                h.model.reply(.tapPoint(x: Double(x), y: Double(y)))
            }
            await h.say(words)
            await h.backToListening()
            XCTAssertEqual(h.model.requests.count, 0, words)
            XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)], words)
            XCTAssertEqual(h.metrics.values.first?.outcome, .done)
        }
    }

    func testLaunchXAndUseFreshButtonNotHardcodedPosition() async {
        let h = Harness(screen: Screens.home) { $0.confirmationSeconds = 0 }
        var moved = timeline
        moved.elements[2].y = 720
        let screen = moved, draft = draft
        h.phone.react { $0 == .open(app: "X") ? screen : draft }
        await h.say("Open X and tap create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.open(app: "X"), .tap(element: 3)])
        XCTAssertEqual(h.phone.decidedFrom.values.last?.element(3)?.centerY, 748)
        XCTAssertEqual(h.model.requests.count, 0)
    }

    func testMissingButtonGetsOneRefreshAndCannotPost() async {
        let h = Harness(screen: timeline)
        h.phone.queue(elements: [[], [draft.elements[2]]])
        h.model.reply(.tapPoint(x: 411, y: 302))
        await h.say("create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.looks.count, 2)
        XCTAssertTrue(h.phone.started.values.isEmpty)
        XCTAssertEqual(h.model.requests.count, 0)
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
    }

    func testRefreshRecoversNamedTargetAndHonoursCountdown() async {
        let h = Harness(screen: timeline)
        let draft = draft
        h.phone.queue(elements: [[]])
        h.phone.react { _ in draft }
        await h.say("new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertEqual(h.statuses.values.compactMap(\.countdown), [3, 2, 1])
        XCTAssertEqual(h.metrics.values.first?.outcome, .done)
    }

    func testOpenDraftIsNotSubmittedOrReopened() async {
        let h = Harness(screen: draft)
        h.model.reply(.tap(element: 3))
        await h.say("open X and create a new post")
        await h.backToListening()
        XCTAssertTrue(h.phone.performed.values.isEmpty)
        XCTAssertEqual(h.model.requests.count, 0)
        XCTAssertEqual(h.metrics.values.first?.outcome, .done)
    }

    func testNoDuplicateAfterUnconfirmedAttemptOrOverlappingButton() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        await h.say("new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
        var covered = timeline
        covered.elements.append(ScreenElement(index: 4, kind: "Button", label: "Post", x: 380, y: 814, width: 44, height: 44))
        let other = Harness(screen: covered) { $0.confirmationSeconds = 0 }
        await other.say("new post")
        await other.backToListening()
        XCTAssertTrue(other.phone.performed.values.isEmpty)
    }

    func testPartialCannotTapAndRevisionGoesBackToModel() async {
        let h = Harness(screen: timeline) { $0.startsWhileSpeaking = true; $0.confirmationSeconds = 0 }
        h.model.reply(.done(summary: "Other request"))
        await h.hear("create a new post")
        await eventually("initial look") { h.phone.looks.count == 1 }
        await h.say("show my saved posts instead")
        await h.backToListening()
        XCTAssertTrue(h.phone.started.values.isEmpty)
        XCTAssertEqual(h.instructions, ["show my saved posts instead"])
    }

    func testPartialModelGuessCannotTapTheFeedOrAddBeforeTheSentenceEnds() async {
        for guess in [Action.tapPoint(x: 411, y: 302), .tap(element: 1)] {
            let h = Harness(screen: timeline) { $0.startsWhileSpeaking = true; $0.confirmationSeconds = 0 }
            let draft = draft
            h.phone.react { $0 == .tap(element: 3) ? draft : nil }
            h.model.reply(guess)
            await h.hear("create a new")
            await eventually("early request") { h.model.requests.count == 1 }
            try? await Task.sleep(nanoseconds: 30_000_000)
            XCTAssertTrue(h.phone.started.values.isEmpty)
            await h.say("create a new post")
            await h.backToListening()
            XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
            XCTAssertEqual(h.metrics.values.first?.outcome, .done)
        }
    }

    func testEarlyLaunchIsNotRepeatedAndUsesTheNewScreen() async {
        let h = Harness { $0.startsWhileSpeaking = true; $0.confirmationSeconds = 0 }
        let timeline = timeline, draft = draft
        h.phone.react { $0 == .open(app: "X") ? timeline : draft }
        h.model.reply(.open(app: "X"))
        await h.hear("open X and")
        await eventually("X to open") { h.phone.performed.count == 1 }
        await h.say("open X and create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.open(app: "X"), .tap(element: 3)])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.metrics.values.first?.outcome, .done)
    }

    func testStopDuringComposeCountdownCancelsTheTap() async {
        let h = Harness(screen: timeline, manualClock: true)
        await h.say("open the composer")
        await h.status("countdown") { $0.countdown == 3 }
        await h.say("stop")
        await h.clock.advanceSleeper(by: 2)
        await h.backToListening()
        XCTAssertTrue(h.phone.started.values.isEmpty)
        XCTAssertEqual(h.model.requests.count, 0)
    }

    func testCountdownCannotTapAReplacedOrNowAmbiguousButton() async {
        var replaced = timeline.elements
        replaced[2].label = "Post"
        let second = ScreenElement(index: 4, kind: "Button", label: "Compose post", x: 90, y: 200, width: 56, height: 56)
        for changed in [replaced, timeline.elements + [second]] {
            let h = Harness(screen: timeline)
            h.phone.queue(elements: [timeline.elements, changed])
            await h.say("new post")
            await h.backToListening()
            XCTAssertTrue(h.phone.started.values.isEmpty)
            XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
        }
    }

    func testUnrelatedTextViewDoesNotConfirmSuccess() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        let unrelated = Screens.screen(app: x, keyboardVisible: true, Screens.column([("TextView", "Search", "")]))
        h.phone.react { _ in unrelated }
        await h.say("new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
    }

    func testCompoundRequestStillUsesModel() async {
        let h = Harness(screen: timeline)
        h.model.reply(.done(summary: "Other request"))
        await h.say("create a new post and attach my photo")
        await h.backToListening()
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertTrue(h.phone.started.values.isEmpty)
    }

    func testNoCoordinateLoopOnAnEmptyControlList() async {
        let h = Harness(screen: Screens.screen(app: x, []))
        for (x, y) in [(415, 303), (408, 303), (415, 302), (414, 302), (411, 302)] {
            h.model.reply(.tapPoint(x: Double(x), y: Double(y)))
        }
        await h.say("find the little button")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.count, 2)
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
    }

    func testMissesDoNotBlockTheSameLocationAfterNavigation() async {
        let h = Harness(screen: timeline)
        let point = Action.tapPoint(x: 411, y: 302)
        h.phone.react { $0 == .open(app: "Maps") ? Screens.maps : nil }
        h.model.reply(point)
        h.model.reply(.tapPoint(x: 415, y: 303))
        h.model.reply(.open(app: "Maps"))
        h.model.reply(point, .done(summary: "Selected"))
        await h.say("find the little button")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [point, .tapPoint(x: 415, y: 303), .open(app: "Maps"), point])
        XCTAssertEqual(h.metrics.values.first?.outcome, .done)
    }
}
