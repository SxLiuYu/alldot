import XCTest
@testable import StardiveProtocol

final class ContractTests: XCTestCase {
    func testElementLookupUsesTheListIndex() {
        let key = ScreenElement(index: 3, kind: "Key", label: "7", x: 16, y: 678, width: 96, height: 48)
        let observation = Observation(jpeg: nil, width: 440, height: 956, elements: [key])
        XCTAssertEqual(observation.element(3)?.label, "7")
        XCTAssertNil(observation.element(1))
        XCTAssertEqual(key.centerX, 64)
        XCTAssertEqual(key.centerY, 702)
    }

    func testOnlyDeviceActionsTouchThePhone() {
        XCTAssertTrue(Action.tap(element: 1).touchesPhone)
        XCTAssertTrue(Action.enter.touchesPhone)
        XCTAssertFalse(Action.confirm(what: "Send the message").touchesPhone)
        XCTAssertFalse(Action.say(text: "It is 7 degrees").touchesPhone)
        XCTAssertFalse(Action.done(summary: "Sent").touchesPhone)
    }
}
