import Foundation
import StardiveProtocol

/// Streaming speech recognition with Soniox's real-time API.
///
/// Feed it mono 16-bit little-endian PCM (`PCM16Converter` makes that from an `AVAudioEngine`
/// tap). It emits `.partial` with the text of the utterance in progress, its final words followed
/// by the words Soniox is still unsure of, whenever that text changes, and `.utterance` once per
/// utterance when Soniox's endpoint marker arrives (see `SonioxEndpointSettings`). Utterances are
/// trimmed and never empty.
///
/// Audio appended before `start(sampleRate:)` returns, or while a connection is being replaced, is
/// buffered and sent in order. A session may last for hours with long silences: the recognizer
/// pings Soniox every 5 s, which keeps the stream within Soniox's 20-second idle timeout and
/// detects a dead connection. When a stream ends unexpectedly, or Soniox ends it (idle timeout,
/// its 300-minute limit, rate limits, server errors), the recognizer opens a new one and resends
/// the audio Soniox had not yet finalized, so nothing is lost or transcribed twice. It emits
/// `.failed` only when Soniox refuses the session (bad key, exhausted balance, invalid settings),
/// or after 5 minutes of audio have piled up with no connection.
///
/// One recognizer runs one session: after `stop()` or `.failed`, create a new one to listen again.
public final class SonioxSpeechRecognizer: SpeechRecognizing {
    /// Soniox Realtime v6, its model for live dictation.
    public static let defaultModel = "stt-rt-v6"

    public let events: AsyncStream<SpeechEvent>
    private let audioInput: AsyncStream<Data>.Continuation
    private let session: SonioxSession

    /// - Parameters:
    ///   - apiKey: a Soniox API key. It is sent only in the connection's Authorization header.
    ///   - model: a Soniox real-time model.
    ///   - languageHints: language codes Soniox should expect; empty lets it detect any language.
    ///   - endpoint: how quickly an utterance ends after the user stops speaking.
    public convenience init(
        apiKey: String,
        model: String = defaultModel,
        languageHints: [String] = ["en"],
        endpoint: SonioxEndpointSettings = SonioxEndpointSettings()
    ) {
        self.init(
            settings: SonioxSession.Settings(apiKey: apiKey, model: model, languageHints: languageHints, endpoint: endpoint),
            timing: SonioxSession.Timing(),
            makeSocket: { URLSessionSonioxSocket(request: $0) }
        )
    }

    init(
        settings: SonioxSession.Settings,
        timing: SonioxSession.Timing,
        makeSocket: @escaping @Sendable (URLRequest) -> any SonioxSocket
    ) {
        let (events, eventInput) = AsyncStream<SpeechEvent>.makeStream()
        let (audio, audioInput) = AsyncStream<Data>.makeStream()
        self.events = events
        self.audioInput = audioInput
        session = SonioxSession(
            settings: settings, timing: timing, makeSocket: makeSocket,
            events: eventInput, audio: audio, audioInput: audioInput
        )
    }

    deinit {
        audioInput.finish()
        Task { [session] in await session.cancel() }
    }

    /// Opens the first stream and returns once Soniox has answered it.
    ///
    /// Throws `SonioxError.refused` if Soniox refuses the session, `.invalidSampleRate` for a rate
    /// that is not a positive whole number, `.alreadyStarted` for a second call, and `.stopped` if
    /// `stop()` came first. If the network fails instead, it returns anyway and the recognizer keeps
    /// reconnecting in the background, buffering audio.
    public func start(sampleRate: Double) async throws {
        try await session.start(sampleRate: sampleRate)
    }

    /// Adds mono 16-bit little-endian PCM at the rate given to `start`. Never blocks: the audio is
    /// queued and sent in order. Audio appended after `stop()` or `.failed` is ignored.
    public func append(pcm16 audio: Data) {
        guard !audio.isEmpty else { return }
        audioInput.yield(audio)
    }

    /// Sends the audio already appended, waits up to 3 s for Soniox to transcribe it, emits any
    /// remaining text as a last utterance, closes the connection and finishes `events`. If it is
    /// called while a connection is being replaced, it emits what was recognized so far and drops
    /// the audio still waiting to be sent. Every call returns only once `events` has finished.
    public func stop() async {
        await session.stop()
    }
}
