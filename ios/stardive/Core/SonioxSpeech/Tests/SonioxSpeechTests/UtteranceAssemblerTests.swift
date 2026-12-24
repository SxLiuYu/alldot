import Foundation
import StardiveProtocol
import XCTest
@testable import SonioxSpeech

final class UtteranceAssemblerTests: XCTestCase {
    private let origin = ContinuousClock.now

    private func at(_ milliseconds: Int) -> ContinuousClock.Instant {
        origin + .milliseconds(milliseconds)
    }

    /// Feeds a recorded session's transcripts to an assembler at their recorded times.
    private func replay(_ name: String, fallbackDelay: Duration? = nil) throws -> [SpeechEvent] {
        var assembler = UtteranceAssembler(fallbackDelay: fallbackDelay)
        var events: [SpeechEvent] = []
        for message in try RecordedSession.load(name).received {
            guard case let .transcript(transcript) = try SonioxServerMessage.parse(message.text) else { continue }
            events += assembler.consume(transcript.tokens, at: at(Int(message.t)))
        }
        return events
    }

    // MARK: Recorded sessions

    func testRecordedSessionYieldsGrowingPartialsThenOneUtterance() throws {
        XCTAssertEqual(try replay("default-endpoint"), [
            .partial("Open"),
            .partial("Open the"),
            .partial("Open the cal"),
            .partial("Open the calcul"),
            .partial("Open the calculator"),
            .partial("Open the calculator and"),
            .partial("Open the calculator and add"),
            .partial("Open the calculator and add 2"),
            .utterance("Open the calculator and add 2 plus 2."),
        ])
    }

    func testRecordedPauseYieldsTwoUtterances() throws {
        let events = try replay("two-utterances")
        XCTAssertEqual(events.filter { if case .utterance = $0 { true } else { false } }, [
            .utterance("Open the calculator."),
            .utterance("And add 2 plus 2."),
        ])
        XCTAssertEqual(events.first, .partial("Open"))
    }

    func testEndAndFinMarkersInOneResponseEndOneUtterance() throws {
        let utterances = try replay("finalize").filter { if case .utterance = $0 { true } else { false } }
        XCTAssertEqual(utterances, [.utterance("Open the calculator and add 2 plus 2.")])
    }

    // MARK: Assembly

    func testAnUtteranceCanEndMidResponse() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        let events = assembler.consume([
            SonioxToken("Call", isFinal: true), SonioxToken(" Sam", isFinal: true),
            SonioxToken("<end>", isFinal: true), SonioxToken(" Then", isFinal: false),
        ], at: at(0))
        XCTAssertEqual(events, [.utterance("Call Sam"), .partial("Then")])
    }

    func testRetractedTextClearsThePartial() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        XCTAssertEqual(assembler.consume([SonioxToken("Uh", isFinal: false)], at: at(0)), [.partial("Uh")])
        XCTAssertEqual(assembler.consume([], at: at(100)), [.partial("")])
        XCTAssertEqual(assembler.consume([], at: at(200)), [])
    }

    func testUnchangedTextEmitsNothing() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        _ = assembler.consume([SonioxToken("Open", isFinal: false)], at: at(0))
        XCTAssertEqual(assembler.consume([SonioxToken("Open", isFinal: true)], at: at(100)), [])
    }

    func testEndpointWithoutWordsEmitsNoUtterance() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        XCTAssertEqual(assembler.consume([SonioxToken(" ", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(0)), [])
        XCTAssertEqual(assembler.consume([SonioxToken(".", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(10)), [])
    }

    func testRestartedStreamKeepsFinalWordsAndForgetsTentativeOnes() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        _ = assembler.consume([SonioxToken("Open", isFinal: true), SonioxToken(" the", isFinal: false)], at: at(0))
        assembler.streamRestarted(at: at(100))
        XCTAssertEqual(assembler.text, "Open")
        XCTAssertEqual(
            assembler.consume([SonioxToken(" the", isFinal: true), SonioxToken(" app", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(500)),
            [.utterance("Open the app")]
        )
    }

    func testARestartedStreamsFirstWordIsSeparatedFromTheFinalWords() {
        // Soniox begins each stream's text without a leading space, as the recorded "Open" shows.
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        XCTAssertEqual(
            assembler.consume([SonioxToken("Open", isFinal: true), SonioxToken(" the", isFinal: false)], at: at(0)),
            [.partial("Open the")]
        )
        assembler.streamRestarted(at: at(100))
        XCTAssertEqual(assembler.consume([SonioxToken("the", isFinal: false)], at: at(200)), [], "the shown text is regrown")
        XCTAssertEqual(assembler.text, "Open the")
        XCTAssertEqual(
            assembler.consume([SonioxToken("the", isFinal: true), SonioxToken(" cal", isFinal: true), SonioxToken("culator", isFinal: true)], at: at(300)),
            [.partial("Open the calculator")]
        )
        XCTAssertEqual(assembler.consume([SonioxToken(".", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(400)), [.utterance("Open the calculator.")])

        // Punctuation starting a replacement stream stays attached.
        _ = assembler.consume([SonioxToken("Call", isFinal: true), SonioxToken(" Sam", isFinal: true)], at: at(500))
        assembler.streamRestarted(at: at(600))
        XCTAssertEqual(assembler.consume([SonioxToken(".", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(700)), [.utterance("Call Sam.")])
    }

    func testARestartedStreamCatchingUpDoesNotShrinkThePartial() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        _ = assembler.consume([SonioxToken("Open", isFinal: false), SonioxToken(" the", isFinal: false)], at: at(0))
        assembler.streamRestarted(at: at(100))
        XCTAssertEqual(assembler.consume([], at: at(200)), [])
        XCTAssertEqual(assembler.consume([SonioxToken("Open", isFinal: false)], at: at(300)), [])
        XCTAssertEqual(assembler.consume([SonioxToken("Open", isFinal: false), SonioxToken(" the", isFinal: false), SonioxToken(" app", isFinal: false)], at: at(400)), [.partial("Open the app")])
        // Caught up: shorter text is news again.
        XCTAssertEqual(assembler.consume([SonioxToken("Open", isFinal: false)], at: at(500)), [.partial("Open")])
    }

    func testARestartedStreamGetsAFreshFallbackDelay() {
        var assembler = UtteranceAssembler(fallbackDelay: .milliseconds(2000))
        _ = assembler.consume([SonioxToken("Open", isFinal: true)], at: at(0))
        assembler.streamRestarted(at: at(5000))
        XCTAssertEqual(assembler.fallbackDeadline, at(7000))
    }

    func testFinishTurnsPendingTextIntoTheLastUtterance() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        _ = assembler.consume([SonioxToken("Go", isFinal: true), SonioxToken(" home ", isFinal: false)], at: at(0))
        XCTAssertEqual(assembler.finish(), .utterance("Go home"))
        XCTAssertNil(assembler.finish())
    }

    // MARK: Local fallback endpoint

    func testFallbackEndsTheUtteranceWhenTextStopsChanging() {
        var assembler = UtteranceAssembler(fallbackDelay: .milliseconds(2000))
        _ = assembler.consume([SonioxToken("Open", isFinal: true), SonioxToken(" Notes", isFinal: false)], at: at(1000))
        XCTAssertEqual(assembler.fallbackDeadline, at(3000))
        XCTAssertNil(assembler.expireFallback(at: at(2999)))
        XCTAssertEqual(assembler.expireFallback(at: at(3000)), .utterance("Open Notes"))
        XCTAssertNil(assembler.fallbackDeadline)
    }

    func testEachChangeRestartsTheFallbackDelay() {
        var assembler = UtteranceAssembler(fallbackDelay: .milliseconds(2000))
        _ = assembler.consume([SonioxToken("Open", isFinal: false)], at: at(0))
        _ = assembler.consume([SonioxToken("Open", isFinal: false)], at: at(1500))
        XCTAssertEqual(assembler.fallbackDeadline, at(2000), "a repeated token is not new text")
        _ = assembler.consume([SonioxToken("Open", isFinal: false), SonioxToken(" Maps", isFinal: false)], at: at(1800))
        XCTAssertEqual(assembler.fallbackDeadline, at(3800))
        XCTAssertNil(assembler.expireFallback(at: at(3000)))
    }

    func testFallbackWaitsForText() {
        var assembler = UtteranceAssembler(fallbackDelay: .milliseconds(500))
        _ = assembler.consume([], at: at(0))
        XCTAssertNil(assembler.fallbackDeadline)
        XCTAssertNil(assembler.expireFallback(at: at(10_000)))
    }

    func testFallbackCanBeTurnedOff() {
        var assembler = UtteranceAssembler(fallbackDelay: nil)
        _ = assembler.consume([SonioxToken("Open", isFinal: false)], at: at(0))
        XCTAssertNil(assembler.fallbackDeadline)
        XCTAssertNil(assembler.expireFallback(at: at(60_000)))
    }

    func testAfterAFallbackTheFinalizedRepeatIsDroppedUpToFin() {
        var assembler = UtteranceAssembler(fallbackDelay: .milliseconds(2000))
        _ = assembler.consume([SonioxToken("Open", isFinal: false), SonioxToken(" Notes", isFinal: false)], at: at(0))
        XCTAssertEqual(assembler.expireFallback(at: at(2000)), .utterance("Open Notes"))
        // Soniox finalizes the same words, with its own endpoint, in answer to the finalize request.
        XCTAssertEqual(assembler.consume([SonioxToken("Open", isFinal: false), SonioxToken(" Notes", isFinal: false)], at: at(2050)), [])
        XCTAssertEqual(assembler.consume([
            SonioxToken("Open", isFinal: true), SonioxToken(" Notes", isFinal: true),
            SonioxToken("<end>", isFinal: true), SonioxToken("<fin>", isFinal: true), SonioxToken(" And", isFinal: false),
        ], at: at(2100)), [.partial("And")])
        XCTAssertEqual(
            assembler.consume([SonioxToken(" And", isFinal: true), SonioxToken(" type", isFinal: true), SonioxToken("<end>", isFinal: true)], at: at(2600)),
            [.utterance("And type")]
        )
    }
}
