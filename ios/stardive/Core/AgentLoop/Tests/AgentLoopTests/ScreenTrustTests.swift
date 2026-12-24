import XCTest
import StardiveProtocol
@testable import AgentLoop

final class ScreenTrustTests: XCTestCase {
    func testAnObservedScreenPermitsEverything() {
        for action in [Action.tap(element: 1), .tapPoint(x: 1, y: 1), .type(text: "a"), .enter, .swipe(.up), .home, .open(app: "Maps"), .wait(seconds: 1)] {
            XCTAssertTrue(ScreenTrust.asObserved.permits(action), "\(action)")
        }
    }

    func testAFocusedFieldPermitsOnlyTypingAndEnter() {
        XCTAssertTrue(ScreenTrust.focusOnly.permits(.type(text: "a")))
        XCTAssertTrue(ScreenTrust.focusOnly.permits(.enter))
        for action in [Action.tap(element: 1), .tapPoint(x: 1, y: 1), .swipe(.up), .home, .open(app: "Maps"), .wait(seconds: 1)] {
            XCTAssertFalse(ScreenTrust.focusOnly.permits(action), "\(action)")
        }
    }

    func testAnUnknownScreenPermitsNothing() {
        for action in [Action.tap(element: 1), .type(text: "a"), .enter, .home, .open(app: "Maps"), .wait(seconds: 1)] {
            XCTAssertFalse(ScreenTrust.unknown.permits(action), "\(action)")
        }
    }

    func testKeyTapsKeepTheScreenTrusted() {
        let screen = Screens.calculator
        XCTAssertEqual(ScreenTrust.asObserved.after(.tap(element: 2), decidedFrom: screen), .asObserved)
        XCTAssertEqual(ScreenTrust.asObserved.after(Screens.equalsKey, decidedFrom: screen), .asObserved)
        XCTAssertEqual(ScreenTrust.asObserved.after(.wait(seconds: 1), decidedFrom: screen), .asObserved)
    }

    func testTappingAnotherControlLosesTheScreen() {
        XCTAssertEqual(ScreenTrust.asObserved.after(.tap(element: 1), decidedFrom: Screens.calculator), .unknown)
        XCTAssertEqual(ScreenTrust.asObserved.after(.tapPoint(x: 42, y: 84), decidedFrom: Screens.calculator), .unknown)
        XCTAssertEqual(ScreenTrust.asObserved.after(.tapPoint(x: 220, y: 300), decidedFrom: Screens.calculator), .unknown)
    }

    func testFocusingAFieldOrTypingKeepsOnlyFocus() {
        let field = Screens.search.elements[0]
        XCTAssertEqual(ScreenTrust.asObserved.after(.tap(element: 1), decidedFrom: Screens.search), .focusOnly)
        XCTAssertEqual(ScreenTrust.asObserved.after(.tapPoint(x: field.centerX, y: field.centerY), decidedFrom: Screens.search), .focusOnly)
        XCTAssertEqual(ScreenTrust.asObserved.after(.type(text: "a"), decidedFrom: Screens.search), .focusOnly)
        XCTAssertEqual(ScreenTrust.focusOnly.after(.type(text: "b"), decidedFrom: Screens.search), .focusOnly)
    }

    func testNavigationLosesTheScreen() {
        for action in [Action.enter, .swipe(.up), .home, .open(app: "Maps")] {
            XCTAssertEqual(ScreenTrust.asObserved.after(action, decidedFrom: Screens.search), .unknown, "\(action)")
        }
        XCTAssertEqual(ScreenTrust.focusOnly.after(.enter, decidedFrom: Screens.search), .unknown)
    }

    func testAKeyboardButtonInsideTheKeypadIsNotAKey() {
        // A keyboard row: two letter keys with the Return button between them.
        let keyboard = Screens.screen(app: "app", keyboardVisible: true, [
            ScreenElement(index: 1, kind: "Key", label: "a", x: 0, y: 800, width: 100, height: 50),
            ScreenElement(index: 2, kind: "Button", label: "Return", x: 110, y: 800, width: 100, height: 50),
            ScreenElement(index: 3, kind: "Key", label: "b", x: 220, y: 800, width: 100, height: 50),
            ScreenElement(index: 4, kind: "Other", label: "", x: 0, y: 0, width: 440, height: 956),
        ])
        XCTAssertTrue(keyboard.isOnKeypad(x: 50, y: 825))
        XCTAssertFalse(keyboard.isOnKeypad(x: 160, y: 825))
        XCTAssertTrue(keyboard.isOnKeypad(x: 215, y: 825), "a gap between keys, over the backdrop only")
        XCTAssertFalse(keyboard.isOnKeypad(x: 400, y: 825))
        XCTAssertFalse(Screens.home.isOnKeypad(x: 50, y: 120))
    }
}
