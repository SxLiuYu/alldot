import XCTest
import StardiveProtocol
@testable import AgentLoop

/// Looking at the screen while the user is still speaking.
final class GlanceTests: XCTestCase {
    func testAFreshGlanceIsReusedByTheTurn() async {
        let h = Harness()
        h.model.reply(.open(app: "Maps"), .done(summary: "Opened Maps"))

        await h.loop.handle(partial: "open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        h.clock.advance(by: 0.5)
        await h.loop.handle(partial: "open Maps")
        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.looks.values, [true], "the turn starts from the glance")
        XCTAssertNotNil(h.model.requests.values[0].observation.jpeg)
        XCTAssertEqual(h.phone.performed.values, [.open(app: "Maps")])
    }

    /// The Home Screen takes most of a second to read: the look is as fresh as it gets when it
    /// comes back, however long ago it was asked for.
    func testAGlanceThatTookLongIsStillReused() async {
        let h = Harness()
        let gate = Gate()
        h.phone.holdObserves(at: gate)
        h.model.reply(.done(summary: "Nothing to do"))

        await h.loop.handle(partial: "open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        h.clock.advance(by: 1)
        await h.say("open Maps")
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.looks.values, [true], "the turn waits for the glance and starts from it")
    }

    func testAStaleGlanceIsNotReused() async {
        let h = Harness()
        h.model.reply(.done(summary: "Nothing to do"))

        await h.loop.handle(partial: "open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        // Its age counts from when it came back, a moment after it was asked for.
        try? await Task.sleep(nanoseconds: 20_000_000)
        h.clock.advance(by: 1)
        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.looks.values, [true, true])
    }

    func testPartialsRefreshAGlanceThatHasGoneStale() async {
        let h = Harness()

        await h.loop.handle(partial: "open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        h.clock.advance(by: 1)
        for _ in 0..<10_000 where h.phone.looks.count < 2 {
            await h.loop.handle(partial: "open Maps")
            await Task.yield()
        }
        for _ in 0..<50 {
            await h.loop.handle(partial: "open Maps please")
        }

        XCTAssertEqual(h.phone.looks.values, [true, true], "one look per freshness period, however many partials arrive")
        XCTAssertEqual(h.phone.started.values, [], "a partial never acts")
        XCTAssertEqual(h.model.requests.count, 0)
        XCTAssertEqual(h.statusLines, ["listening Listening"])
    }

    func testNoGlanceIsTakenWhileATaskRuns() async {
        let h = Harness()
        h.model.reply(steps: [.stayOpen])

        await h.say("open Maps")
        await eventually("the model to be asked") { h.model.requests.count == 1 }
        await h.loop.handle(partial: "no wait")
        await h.say("stop")
        await h.backToListening()

        XCTAssertEqual(h.phone.looks.values, [true], "only the turn's own look")
    }

    func testAFailedGlanceFallsBackToANewLook() async {
        let h = Harness()
        h.phone.failNextObserve("The runner is busy")
        h.model.reply(.done(summary: "Nothing to do"))

        await h.loop.handle(partial: "open")
        await eventually("the glance") { h.phone.looks.count == 1 }
        await h.say("open Maps")
        await h.backToListening()

        XCTAssertEqual(h.phone.looks.values, [true, true])
        XCTAssertEqual(h.statusLines.suffix(2), ["done Done|Nothing to do", "listening Listening"])
    }

    func testALocalCommandWaitsOutAGlanceInFlight() async {
        let h = Harness(screen: Screens.maps)
        let gate = Gate()
        h.phone.holdObserves(at: gate)

        await h.loop.handle(partial: "go")
        await eventually("the glance") { h.phone.looks.count == 1 }
        await h.say("go home")
        // Time for a loop that does not wait to send its own request alongside the glance.
        try? await Task.sleep(nanoseconds: 30_000_000)
        gate.open()
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.home])
        XCTAssertEqual(h.phone.busiest, 1, "the phone is never asked two things at once")
    }

    func testAGlanceFromBeforeALocalCommandIsNotReused() async {
        let h = Harness(screen: Screens.maps)
        h.phone.react { $0 == .home ? Screens.home : nil }
        h.model.reply(.done(summary: "Nothing to do"))

        await h.loop.handle(partial: "go")
        await eventually("the glance") { h.phone.looks.count == 1 }
        await h.say("go home")
        await h.backToListening()
        await h.say("what is on the screen")
        await h.backToListening(2)

        XCTAssertEqual(h.model.requests.values[0].observation.appBundleID, "com.apple.springboard", "the glance showed Maps, before Home was pressed")
        XCTAssertEqual(h.settling.calls.count, 1, "Home was pressed a moment ago and never waited out")
    }
}
