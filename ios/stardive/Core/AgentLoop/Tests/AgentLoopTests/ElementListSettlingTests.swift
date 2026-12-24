import XCTest
import StardiveProtocol
@testable import AgentLoop

final class ElementListSettlingTests: XCTestCase {
    private let a = Screens.home.elements
    private let b = Screens.maps.elements
    private let c = Screens.search.elements

    func testReturnsWhenTwoConsecutiveElementListsMatch() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        phone.queue(elements: [a, c])
        let start = clock.now()

        try await ElementListSettling().waitUntilSettled(phone: phone, clock: clock)

        // Reads a, c, then the settled screen twice.
        XCTAssertEqual(phone.looks.values, [false, false, false, false])
        XCTAssertEqual(clock.now().timeIntervalSince(start), 0.6, accuracy: 0.001)
    }

    func testWaitsOnePollBeforeTheFirstRead() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        let start = clock.now()

        try await ElementListSettling(timeout: 1.5, pollInterval: 0.15).waitUntilSettled(phone: phone, clock: clock)

        XCTAssertEqual(phone.looks.count, 2)
        XCTAssertEqual(clock.now().timeIntervalSince(start), 0.3, accuracy: 0.001)
    }

    func testGivesUpAtTheTimeoutWhenTheScreenKeepsChanging() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        phone.queue(elements: Array(repeating: [a, b, c], count: 10).flatMap { $0 })
        let start = clock.now()

        try await ElementListSettling(timeout: 1.5, pollInterval: 0.15).waitUntilSettled(phone: phone, clock: clock)

        XCTAssertEqual(phone.looks.count, 10)
        XCTAssertEqual(clock.now().timeIntervalSince(start), 1.5, accuracy: 0.001)
    }

    func testTheFirstLookIsKeptWhenTheScreenIsAlreadyStill() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        let start = clock.now()

        let look = try await ElementListSettling(timeout: 1.5, pollInterval: 0.15).settledLook(phone: phone, clock: clock)

        XCTAssertEqual(phone.looks.values, [true, false], "one look and one read to confirm it")
        XCTAssertNotNil(look.jpeg)
        XCTAssertEqual(look.elements, b)
        XCTAssertEqual(clock.now().timeIntervalSince(start), 0.15, accuracy: 0.001)
    }

    func testAScreenThatWasStillMovingIsLookedAtAgainOnceItSettles() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        phone.queue(elements: [a, c])

        let look = try await ElementListSettling(timeout: 1.5, pollInterval: 0.15).settledLook(phone: phone, clock: clock)

        // The look saw a and the read after it c; the next look saw b, and so did the one after
        // it, which is returned: no further look follows.
        XCTAssertEqual(phone.looks.values, [true, false, true, true])
        XCTAssertNotNil(look.jpeg)
        XCTAssertEqual(look.elements, b)
    }

    func testAScreenThatNeverSettlesIsLookedAtWhenTheTimeoutEnds() async throws {
        let phone = FakePhone(screen: Screens.maps)
        let clock = TestClock()
        phone.queue(elements: Array(repeating: [a, b, c], count: 10).flatMap { $0 })
        let start = clock.now()

        let look = try await ElementListSettling(timeout: 1.5, pollInterval: 0.15).settledLook(phone: phone, clock: clock)

        XCTAssertNotNil(look.jpeg)
        XCTAssertEqual(phone.looks.values.last, true)
        XCTAssertLessThanOrEqual(clock.now().timeIntervalSince(start), 1.5 + 0.001)
    }

    func testAPhoneErrorIsThrown() async {
        let phone = FakePhone(screen: Screens.maps)
        phone.failNextObserve("runner unreachable")
        do {
            try await ElementListSettling().waitUntilSettled(phone: phone, clock: TestClock())
            XCTFail("expected the phone error")
        } catch {
            XCTAssertEqual((error as? FakeFailure)?.errorDescription, "runner unreachable")
        }
    }
}
