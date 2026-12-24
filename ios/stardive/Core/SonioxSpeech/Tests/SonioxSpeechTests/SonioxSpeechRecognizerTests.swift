import Foundation
import StardiveProtocol
import XCTest
@testable import SonioxSpeech

final class SonioxSpeechRecognizerTests: XCTestCase {
    private func makeRecognizer(
        _ server: FakeSoniox,
        fallbackDelay: Duration? = nil,
        timing: SonioxSession.Timing = SonioxSession.Timing(pingInterval: .seconds(60), reconnectDelays: [.zero], finishTimeout: .seconds(1))
    ) -> SonioxSpeechRecognizer {
        SonioxSpeechRecognizer(
            settings: SonioxSession.Settings(
                apiKey: "test-key", model: "stt-rt-v6", languageHints: ["en"],
                endpoint: SonioxEndpointSettings(fallbackDelay: fallbackDelay)
            ),
            timing: timing,
            makeSocket: { server.makeSocket($0) }
        )
    }

    private var startRequest: String {
        SonioxRequest.start(model: "stt-rt-v6", languageHints: ["en"], sampleRate: 16_000, endpoint: SonioxEndpointSettings(fallbackDelay: nil))
    }

    // MARK: Starting

    func testStartSendsTheStartRequestAPingAndAudioBufferedBeforehand() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        recognizer.append(pcm16: audio(320, seed: 1))
        recognizer.append(pcm16: audio(320, seed: 2))
        try await recognizer.start(sampleRate: 16_000)

        let socket = try XCTUnwrap(server.sockets.first)
        XCTAssertEqual(socket.request.value(forHTTPHeaderField: "Authorization"), "Bearer test-key")
        try await eventually { socket.sentAudio.count == 640 }
        XCTAssertEqual(Array(socket.sent.prefix(2)), [.text(startRequest), .text(#"{"type":"ping","id":1}"#)])
        XCTAssertEqual(socket.sentAudio, audio(320, seed: 1) + audio(320, seed: 2))

        recognizer.append(pcm16: audio(100, seed: 3))
        try await eventually { socket.sentAudio.count == 740 }
        XCTAssertEqual(socket.sentAudio.suffix(100), audio(100, seed: 3))
    }

    func testABadKeyMakesStartThrow() async throws {
        let refusal = try XCTUnwrap(RecordedSession.load("bad-key").received.first).text
        let server = FakeSoniox { socket, _ in
            socket.answersPings = false
            socket.reply(refusal)
        }
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        do {
            try await recognizer.start(sampleRate: 16_000)
            XCTFail("start should throw")
        } catch let error as SonioxError {
            guard case let .refused(code, message) = error else { return XCTFail("unexpected \(error)") }
            XCTAssertEqual(code, 401)
            XCTAssertTrue(message.hasPrefix("Incorrect API key provided."))
        }
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.events, [])
        XCTAssertEqual(server.sockets.count, 1, "a refusal is not retried")
    }

    func testARefusedHandshakeMakesStartThrow() async throws {
        let server = FakeSoniox { socket, _ in
            socket.answersPings = false
            socket.disconnect(SonioxSocketError(httpStatus: 403, description: "bad server response"))
        }
        let recognizer = makeRecognizer(server)
        do {
            try await recognizer.start(sampleRate: 16_000)
            XCTFail("start should throw")
        } catch {
            XCTAssertEqual(error as? SonioxError, .refused(code: 403, message: "bad server response"))
        }
    }

    func testStartRejectsAFractionalSampleRateAndASecondCall() async throws {
        let recognizer = makeRecognizer(FakeSoniox())
        do {
            try await recognizer.start(sampleRate: 16_000.5)
            XCTFail("start should throw")
        } catch {
            XCTAssertEqual(error as? SonioxError, .invalidSampleRate(16_000.5))
        }
        try await recognizer.start(sampleRate: 16_000)
        do {
            try await recognizer.start(sampleRate: 16_000)
            XCTFail("start should throw")
        } catch {
            XCTAssertEqual(error as? SonioxError, .alreadyStarted)
        }
    }

    // MARK: Events

    func testRepliesBecomePartialsAndOneUtterance() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        for message in try RecordedSession.load("two-utterances").received { socket.reply(message.text) }
        try await eventually { recorder.utterances.count == 2 }
        XCTAssertEqual(recorder.utterances, ["Open the calculator.", "And add 2 plus 2."])
        XCTAssertEqual(recorder.partials.first, "Open")
    }

    func testAnAccountRefusalAfterStartEmitsFailedAndEnds() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        try XCTUnwrap(server.sockets.first).reply(
            #"{"tokens":[],"error_code":402,"error_type":"organization_balance_exhausted","error_message":"Organization balance exhausted."}"#
        )
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.events, [.failed("Soniox refused the session (402): Organization balance exhausted.")])
        XCTAssertEqual(server.sockets.count, 1)
    }

    // MARK: Reconnection

    func testAnUnexpectedCloseResumesOnANewStreamWithTheUnconfirmedAudio() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)

        let spoken = audio(32_000)  // 1 s
        recognizer.append(pcm16: spoken)
        try await eventually { first.sentAudio.count == 32_000 }
        // Soniox has final tokens for the first 500 ms.
        first.reply(transcriptJSON([("Open", true), (" the", false)], finalMs: 500))
        try await eventually { recorder.partials == ["Open the"] }
        first.disconnect()

        try await eventually { server.sockets.count == 2 }
        let second = server.sockets[1]
        XCTAssertTrue(first.isClosed)
        XCTAssertEqual(Array(second.sentTexts.prefix(2)), [startRequest, #"{"type":"ping","id":1}"#])
        try await eventually { second.sentAudio.count == 16_000 }
        XCTAssertEqual(second.sentAudio, spoken.suffix(16_000))

        recognizer.append(pcm16: audio(640, seed: 7))
        try await eventually { second.sentAudio.count == 16_640 }
        XCTAssertEqual(second.sentAudio.suffix(640), audio(640, seed: 7))

        // A new stream's first word comes without a leading space.
        second.reply(transcriptJSON([("the", true), (" calculator", true), ("<end>", true)], finalMs: 600))
        try await eventually { recorder.utterances == ["Open the calculator"] }
        XCTAssertEqual(recorder.failures, [])
    }

    func testAudioArrivingDuringAReconnectionDelayIsSentInOrder() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(
            server, timing: SonioxSession.Timing(pingInterval: .seconds(60), reconnectDelays: [.milliseconds(200)])
        )
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)
        recognizer.append(pcm16: audio(1000, seed: 1))
        try await eventually { first.sentAudio.count == 1000 }
        first.disconnect()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(server.sockets.count, 1)
        recognizer.append(pcm16: audio(500, seed: 2))
        recognizer.append(pcm16: audio(500, seed: 3))

        try await eventually { server.sockets.count == 2 && server.sockets[1].sentAudio.count == 2000 }
        XCTAssertEqual(server.sockets[1].sentAudio, audio(1000, seed: 1) + audio(500, seed: 2) + audio(500, seed: 3))
    }

    func testSonioxEndingTheStreamForItsDurationLimitOpensANewOne() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)
        first.reply(#"{"tokens":[],"error_code":413,"error_type":"max_duration_reached","error_message":"Maximum session duration reached."}"#)
        first.disconnect()
        try await eventually { server.sockets.count == 2 }
        server.sockets[1].reply(transcriptJSON([("Hello", true), ("<end>", true)]))
        try await eventually { recorder.utterances == ["Hello"] }
        XCTAssertEqual(recorder.failures, [])
    }

    func testAnUnansweredPingReplacesTheStream() async throws {
        let server = FakeSoniox { socket, index in socket.answersPings = index > 0 }
        let recognizer = makeRecognizer(
            server, timing: SonioxSession.Timing(pingInterval: .milliseconds(100), reconnectDelays: [.zero])
        )
        // The first stream never answers, so start returns once it is given up on.
        try await recognizer.start(sampleRate: 16_000)
        try await eventually { server.sockets.count == 2 }
        XCTAssertTrue(server.sockets[0].isClosed)
        // The second answers, so it is kept and pinged again.
        try await eventually { server.sockets[1].sentTexts.contains(#"{"type":"ping","id":3}"#) }
        XCTAssertEqual(server.sockets.count, 2)
    }

    func testTooMuchAudioWithoutAConnectionFails() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(
            server, timing: SonioxSession.Timing(pingInterval: .seconds(60), reconnectDelays: [.seconds(60)], maxBacklog: .seconds(1))
        )
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        try XCTUnwrap(server.sockets.first).disconnect()
        try await Task.sleep(for: .milliseconds(20))
        recognizer.append(pcm16: audio(32_000))
        recognizer.append(pcm16: audio(320))
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.failures, ["Soniox has been unreachable for over 1 s of audio; speech recognition stopped."])
    }

    // MARK: Local fallback endpoint

    func testTheFallbackEndsAnUtteranceWhenSonioxSendsNoEndpoint() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server, fallbackDelay: .milliseconds(150))
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        socket.reply(transcriptJSON([("Open", false), (" Notes", false)]))
        try await eventually { recorder.utterances == ["Open Notes"] }
        XCTAssertTrue(socket.sentTexts.contains(SonioxRequest.finalize))

        // Soniox's answer to the finalize request repeats the utterance and is dropped.
        socket.reply(transcriptJSON([("Open", true), (" Notes", true), ("<end>", true), ("<fin>", true)], finalMs: 900))
        socket.reply(transcriptJSON([(" Then", false)], finalMs: 900))
        try await eventually { recorder.partials.last == "Then" }
        XCTAssertEqual(recorder.utterances, ["Open Notes"])
    }

    func testDelayedFinalWordsAreNotLostToTheFallback() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server, fallbackDelay: .milliseconds(150))
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        recognizer.append(pcm16: audio(32_000))
        socket.reply(transcriptJSON([("Text mom that", false)]))
        try await eventually { recorder.partials.last == "Text mom that" }
        recognizer.append(pcm16: audio(64_000))
        try await eventually { socket.sentAudio.count == 96_000 }
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(recorder.utterances, [])
        XCTAssertFalse(socket.sentTexts.contains(SonioxRequest.finalize))

        socket.reply(transcriptJSON([("Text mom that I'm running late", true), ("<end>", true)], finalMs: 3000))
        socket.reply(transcriptJSON([("Next", false)], finalMs: 3000))
        try await eventually { recorder.partials.last == "Next" }
        XCTAssertEqual(recorder.utterances, ["Text mom that I'm running late"])
    }

    func testFallbackWaitsForFinalTokensWhenNewAudioKeepsArriving() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server, fallbackDelay: .milliseconds(100))
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        recognizer.append(pcm16: audio(32_000))
        try await eventually { socket.sentAudio.count == 32_000 }
        socket.reply(transcriptJSON([("Open", false)]))
        try await eventually { recorder.partials.last == "Open" }
        try await Task.sleep(for: .milliseconds(200))
        recognizer.append(pcm16: audio(3200))
        try await eventually { socket.sentAudio.count == 35_200 }
        socket.reply(#"{"tokens":[{"text":"Open","is_final":false}],"final_audio_proc_ms":0,"total_audio_proc_ms":1000}"#)
        try await eventually { socket.sentTexts.contains(SonioxRequest.finalize) }
        XCTAssertEqual(recorder.utterances, [])
        socket.reply(transcriptJSON([("Open Notes", true), ("<fin>", true)], finalMs: 1100))
        try await eventually { recorder.utterances == ["Open Notes"] }
        XCTAssertEqual(socket.sentTexts.filter { $0 == SonioxRequest.finalize }.count, 1)
    }

    func testFallbackDoesNotDiscardAudioPendingOnDisconnect() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server, fallbackDelay: .milliseconds(100))
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)
        let clip = audio(32_000)
        recognizer.append(pcm16: clip)
        try await eventually { first.sentAudio == clip }
        first.reply(transcriptJSON([("Open", false)]))
        try await eventually { recorder.partials.last == "Open" }
        try await Task.sleep(for: .milliseconds(200))
        first.disconnect()
        try await eventually { server.sockets.count == 2 && server.sockets[1].sentAudio == clip }
        server.sockets[1].reply(transcriptJSON([("Open Notes", true), ("<end>", true)], finalMs: 1000))
        try await eventually { !recorder.utterances.isEmpty }
        XCTAssertEqual(recorder.utterances, ["Open Notes"])
    }

    func testTheFallbackWaitsWhileReconnecting() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(
            server, fallbackDelay: .milliseconds(300),
            timing: SonioxSession.Timing(pingInterval: .seconds(60), reconnectDelays: [.milliseconds(600)])
        )
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)
        recognizer.append(pcm16: audio(16_000))
        first.reply(transcriptJSON([("Open", true), (" the", false)]))
        try await eventually { recorder.partials == ["Open the"] }
        first.disconnect()

        // The fallback deadline passes while there is no connection.
        try await Task.sleep(for: .milliseconds(450))
        XCTAssertEqual(server.sockets.count, 1)
        XCTAssertEqual(recorder.utterances, [], "no utterance while the audio waits to be resent")
        try await eventually { server.sockets.count == 2 && server.sockets[1].sentAudio.count == 16_000 }
        server.sockets[1].reply(transcriptJSON([(" the", true), (" app", true), ("<end>", true)], finalMs: 500))
        try await eventually { recorder.utterances == ["Open the app"] }
    }

    // MARK: Stopping

    func testStopEndsTheStreamAndEmitsTheLastWords() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        recognizer.append(pcm16: audio(3200))
        socket.reply(transcriptJSON([("Go", false)]))

        let stopping = Task { await recognizer.stop() }
        try await eventually { socket.sentTexts.last == "" }
        XCTAssertEqual(socket.sentAudio.count, 3200, "all audio goes out before the end of the stream")
        socket.reply(transcriptJSON([("Go", true), (" home", true)], finalMs: 100, finished: true))
        await stopping.value

        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.utterances, ["Go home"])
        XCTAssertTrue(socket.isClosed)
        recognizer.append(pcm16: audio(10))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(socket.sentAudio.count, 3200, "audio after stop() is ignored")
        XCTAssertEqual(server.sockets.count, 1)
    }

    func testStopAfterSonioxEndedAStreamStillFinishesTheNextOne() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let first = try XCTUnwrap(server.sockets.first)
        // Soniox ends the first stream without being asked to.
        first.reply(transcriptJSON([], finished: true))
        first.disconnect()
        try await eventually { server.sockets.count == 2 }
        let second = server.sockets[1]
        recognizer.append(pcm16: audio(3200))
        second.reply(transcriptJSON([("Go", false)]))
        try await eventually { recorder.partials == ["Go"] }

        let stopping = Task { await recognizer.stop() }
        try await eventually { second.sentTexts.last == "" }
        second.reply(transcriptJSON([("Go", true), (" home", true)], finalMs: 100, finished: true))
        await stopping.value
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.utterances, ["Go home"])
    }

    func testASecondStopReturnsOnceTheFirstHasFinished() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        let socket = try XCTUnwrap(server.sockets.first)
        socket.reply(transcriptJSON([("Go", false)]))
        try await eventually { recorder.partials == ["Go"] }

        let first = Task { await recognizer.stop() }
        try await eventually { socket.sentTexts.last == "" }
        let second = Task { await recognizer.stop() }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertFalse(socket.isClosed)
        socket.reply(transcriptJSON([("Go", true), (" home", true)], finalMs: 100, finished: true))
        await second.value
        XCTAssertTrue(socket.isClosed, "the second stop() returned before the session ended")
        await first.value
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.utterances, ["Go home"])
    }

    func testStopGivesUpWaitingAfterTheFinishTimeout() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(
            server, timing: SonioxSession.Timing(pingInterval: .seconds(60), reconnectDelays: [.zero], finishTimeout: .milliseconds(100))
        )
        let recorder = EventRecorder(recognizer.events)
        try await recognizer.start(sampleRate: 16_000)
        try XCTUnwrap(server.sockets.first).reply(transcriptJSON([("Maybe", false)]))
        try await eventually { recorder.partials == ["Maybe"] }
        let began = ContinuousClock.now
        await recognizer.stop()
        XCTAssertLessThan(ContinuousClock.now - began, .seconds(1))
        try await eventually { recorder.finished }
        XCTAssertEqual(recorder.utterances, ["Maybe"])
    }

    func testStopBeforeStartFinishesTheEventsAndStartThenThrowsStopped() async throws {
        let server = FakeSoniox()
        let recognizer = makeRecognizer(server)
        let recorder = EventRecorder(recognizer.events)
        await recognizer.stop()
        try await eventually { recorder.finished }
        do {
            try await recognizer.start(sampleRate: 16_000)
            XCTFail("start should throw")
        } catch {
            XCTAssertEqual(error as? SonioxError, .stopped)
        }
        XCTAssertEqual(server.sockets.count, 0)
    }
}
