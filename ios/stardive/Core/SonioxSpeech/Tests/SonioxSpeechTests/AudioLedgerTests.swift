import Foundation
import XCTest
@testable import SonioxSpeech

final class AudioLedgerTests: XCTestCase {
    func testAudioAppendedBeforeAStreamGoesOutFirstAndInOrder() {
        var ledger = AudioLedger(replayLimit: 1_000_000)
        ledger.append(audio(100, seed: 1))
        ledger.append(audio(50, seed: 2))
        XCTAssertEqual(ledger.backlog, 150)
        XCTAssertEqual(ledger.beginStream().reduce(Data(), +), audio(100, seed: 1) + audio(50, seed: 2))
        XCTAssertEqual(ledger.backlog, 0)
        ledger.append(audio(30, seed: 3))
        XCTAssertEqual(ledger.takeUnsent().reduce(Data(), +), audio(30, seed: 3))
        XCTAssertEqual(ledger.takeUnsent(), [])
    }

    func testLargeBacklogsAreSplitIntoFrames() {
        var ledger = AudioLedger(replayLimit: 1_000_000, maxFrame: 64)
        ledger.append(audio(150))
        XCTAssertEqual(ledger.beginStream().map(\.count), [64, 64, 22])
    }

    func testANewStreamResendsOnlyWhatWasNotConfirmed() {
        var ledger = AudioLedger(replayLimit: 1_000_000)
        let sent = audio(1000)
        ledger.append(sent)
        _ = ledger.beginStream()
        ledger.confirm(throughStreamByte: 600)
        ledger.streamEnded()
        ledger.append(audio(10, seed: 9))
        XCTAssertEqual(ledger.backlog, 410)
        XCTAssertEqual(ledger.beginStream().reduce(Data(), +), sent.suffix(400) + audio(10, seed: 9))

        // Offsets on the new stream count from its own start.
        ledger.confirm(throughStreamByte: 400)
        ledger.streamEnded()
        XCTAssertEqual(ledger.beginStream().reduce(Data(), +), audio(10, seed: 9))
    }

    func testConfirmationCannotReachPastWhatWasSent() {
        var ledger = AudioLedger(replayLimit: 1_000_000)
        ledger.append(audio(100))
        _ = ledger.beginStream()
        ledger.append(audio(50, seed: 4))
        ledger.confirm(throughStreamByte: 10_000)
        XCTAssertEqual(ledger.takeUnsent().reduce(Data(), +), audio(50, seed: 4))
    }

    func testAnUtteranceEmittedLocallyConfirmsAllSentAudio() {
        var ledger = AudioLedger(replayLimit: 1_000_000)
        ledger.append(audio(100))
        _ = ledger.beginStream()
        ledger.confirmSent()
        ledger.append(audio(20, seed: 5))
        _ = ledger.takeUnsent()
        // The stream's offsets still line up after the local confirmation.
        ledger.confirm(throughStreamByte: 110)
        ledger.streamEnded()
        XCTAssertEqual(ledger.beginStream().reduce(Data(), +), audio(20, seed: 5).suffix(10))
    }

    func testOnlyTheReplayLimitOfSentAudioIsKept() {
        var ledger = AudioLedger(replayLimit: 300)
        ledger.append(audio(1000))
        _ = ledger.beginStream()
        ledger.confirm(throughStreamByte: 800)
        ledger.streamEnded()
        XCTAssertEqual(ledger.beginStream().reduce(Data(), +), audio(1000).suffix(200))
    }
}
