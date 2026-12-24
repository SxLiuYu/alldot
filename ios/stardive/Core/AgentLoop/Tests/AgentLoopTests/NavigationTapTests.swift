import XCTest
import StardiveProtocol
@testable import AgentLoop

final class NavigationTapTests: XCTestCase {
    private let timeline = Screens.screen(app: "social", [
        ScreenElement(index: 1, kind: "Button", label: "add", x: 396, y: 116, width: 44, height: 44),
        ScreenElement(index: 2, kind: "Cell", label: "Feed", x: 0, y: 228, width: 440, height: 728),
        ScreenElement(index: 3, kind: "Button", label: "Compose post", identifier: "ComposeButton",
                      x: 375, y: 808, width: 56, height: 56),
    ])
    private let editor = Screens.screen(app: "social", keyboardVisible: true, Screens.column([
        ("Button", "Cancel", ""), ("TextView", "Draft", ""), ("Button", "Post", ""),
    ]))

    func testSpecificComposerBeatsGenericAddAndChecksEditorWithoutAnotherModelCall() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        let editor = editor
        h.phone.react { $0 == .tap(element: 3) ? editor : nil }
        h.model.reply(.tap(element: 1), .done(summary: "Opened"))
        h.model.reply(.tap(element: 3), .done(summary: "Opened"))
        await h.say("tap create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertEqual(h.model.requests.count, 2)
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertTrue(h.model.requests.values.last?.history.first?.outcome.contains("Compose post") == true)
        XCTAssertEqual(h.metrics.values.first?.outcome, .done)
    }

    func testFreshCoordinateTapVerifiesThatTheEditorOpened() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        let editor = editor
        h.phone.react { _ in editor }
        h.model.reply(.tapPoint(x: 403, y: 836), .done(summary: "Opened"))
        await h.say("create a post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tapPoint(x: 403, y: 836)])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.settling.calls.count, 1)
    }

    func testExplicitNewPostOnAnAppDoesNotSelectGenericAdd() {
        XCTAssertNotNil(timeline.conflictingTap(.tapPoint(x: 418, y: 138), instruction: "create a new post on X"))
        XCTAssertNotNil(timeline.conflictingTap(.tap(element: 1), instruction: "in X create a new post"))
        XCTAssertNil(timeline.conflictingTap(.tap(element: 1), instruction: "add a photo to my post"))
        XCTAssertNil(timeline.conflictingTap(.tap(element: 3), instruction: "create a new post"))
    }

    func testMissingEditorRejectsPrematureDoneAndReusesTheCheckedScreen() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        h.phone.react { _ in Screens.maps }
        h.model.reply(.tap(element: 3), .done(summary: "Opened"))
        h.model.reply(.say(text: "Wrong screen"), .done(summary: "Stopped"))
        await h.say("create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.model.requests.values.last?.observation.appBundleID, Screens.maps.appBundleID)
        XCTAssertTrue(h.model.requests.values.last?.history.first?.outcome.contains("no editor") == true)
        XCTAssertFalse(h.statusLines.contains("done Done|Opened"))
    }

    func testOrdinaryAddIsNotRedirectedAndUnchangedLookIsReported() async {
        let h = Harness(screen: timeline)
        h.model.reply(.tap(element: 1))
        h.model.reply(.done(summary: "Stopped"))
        await h.say("tap add")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1)])
        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertTrue(h.model.requests.values.last?.history.first?.outcome.contains("unchanged") == true)
    }

    func testRepeatedEditorMissIsNotRetappedByCoordinates() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        h.model.reply(.tap(element: 3), .done(summary: "Opened"))
        h.model.reply(.tapPoint(x: 403, y: 836), .done(summary: "Opened"))
        await h.say("compose a post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 3)])
        XCTAssertEqual(h.model.requests.count, 2)
        XCTAssertTrue(h.statuses.values.contains { $0.phase == .error })
    }

    func testGenericAddAtEndOfAKeyBatchCannotBypassSelectionCheck() async {
        var screen = timeline
        screen.elements.append(ScreenElement(index: 4, kind: "Key", label: "a", x: 10, y: 880, width: 42, height: 42))
        let h = Harness(screen: screen) { $0.maxTapsTogether = 8; $0.tapGatherPause = 0.04 }
        h.model.reply(.tap(element: 4), .tap(element: 1), .done(summary: "Opened"))
        h.model.reply(.done(summary: "Stopped"))
        await h.say("press a then create a post")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 4)])
    }

    func testStopDuringStaleCheckPreventsDispatch() async {
        let h = Harness(screen: timeline)
        let reply = Gate(), look = Gate()
        h.model.reply(steps: [.hold(reply), .spend(3, on: h.clock), .emit(.tap(element: 1))])
        await h.say("tap add")
        await eventually("model request") { h.model.requests.count == 1 }
        h.phone.holdObserves(at: look)
        reply.open()
        await eventually("freshness check") { h.phone.looks.count == 2 }
        await h.say("stop")
        look.open()
        await h.backToListening()
        XCTAssertTrue(h.phone.started.values.isEmpty)
    }

    func testFreshButtonsUseOneObservationAndOneDispatch() async {
        let h = Harness(screen: timeline)
        h.model.reply(.tap(element: 1), .done(summary: "Added"))
        await h.say("tap add")
        await h.backToListening()
        XCTAssertEqual(h.phone.looks.values, [true])
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1)])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.settling.calls.count, 0)
    }

    func testStaleTargetReplacedAtSamePointIsNotTapped() async {
        let h = Harness(screen: timeline) { $0.confirmationSeconds = 0 }
        var changed = timeline.elements
        changed[2].label = "Post"
        h.phone.queue(elements: [timeline.elements, changed])
        h.model.reply(steps: [.spend(2.4, on: h.clock), .emit(.tap(element: 3)), .emit(.done(summary: "Opened"))])
        h.model.reply(.done(summary: "Stopped"))
        await h.say("create a new post")
        await h.backToListening()
        XCTAssertEqual(h.phone.started.values, [])
        XCTAssertEqual(h.phone.looks.values, [true, false, true])
        XCTAssertTrue(h.model.requests.values.last?.history.first?.outcome.contains("not tapped") == true)
    }

    func testStaleCoordinateCoveredByANewButtonIsNotTapped() async {
        let h = Harness(screen: timeline)
        let overlay = ScreenElement(index: 4, kind: "Button", label: "Delete", x: 408, y: 128, width: 20, height: 20)
        h.phone.queue(elements: [timeline.elements, timeline.elements + [overlay]])
        h.model.reply(steps: [.spend(3.2, on: h.clock), .emit(.tapPoint(x: 418, y: 138))])
        h.model.reply(.done(summary: "Stopped"))
        await h.say("tap add")
        await h.backToListening()
        XCTAssertEqual(h.phone.started.values, [])
    }

    func testStaleStableButtonRecheckedWithoutExtraModelCall() async {
        let h = Harness(screen: timeline)
        h.model.reply(steps: [.spend(3.2, on: h.clock), .emit(.tap(element: 1)), .emit(.done(summary: "Added"))])
        await h.say("tap add")
        await h.backToListening()
        XCTAssertEqual(h.phone.performed.values, [.tap(element: 1)])
        XCTAssertEqual(h.phone.looks.values, [true, false])
        XCTAssertEqual(h.model.requests.count, 1)
    }
}
