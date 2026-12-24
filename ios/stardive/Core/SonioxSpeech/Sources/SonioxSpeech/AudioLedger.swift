import Foundation

/// The audio Soniox has not yet confirmed: what went out on a stream but is not yet covered by
/// final tokens, followed by what has not been sent. When a stream fails, all of it goes out again
/// on the next one, so a reconnection loses nothing that was not already transcribed.
struct AudioLedger {
    /// Sent audio beyond this many bytes is forgotten, oldest first, even if unconfirmed. Soniox
    /// confirms audio at every endpoint and every few seconds of silence, so only a stream that
    /// stops confirming reaches it.
    let replayLimit: Int
    /// The most audio put in one WebSocket message. Soniox accepts up to 2,097,144 bytes.
    let maxFrame: Int

    /// Unconfirmed audio, oldest first.
    private var audio = Data()
    /// How many leading bytes of `audio` have gone out on some stream.
    private var sentCount = 0
    /// Whether a stream is open. While one is, `audio` begins at byte `streamOffset` of it.
    private var onStream = false
    private var streamOffset = 0

    init(replayLimit: Int, maxFrame: Int = 64_000) {
        self.replayLimit = replayLimit
        self.maxFrame = maxFrame
    }

    /// Bytes the next stream will be sent before any new audio: all unconfirmed audio while no
    /// stream is open.
    var backlog: Int { onStream ? audio.count - sentCount : audio.count }

    /// Position in the current stream, including audio already removed from the replay buffer.
    var streamBytesSent: Int { streamOffset + sentCount }

    mutating func append(_ chunk: Data) {
        audio.append(chunk)
    }

    /// Starts a stream: returns all unconfirmed audio as frames to send on it, in order.
    mutating func beginStream() -> [Data] {
        onStream = true
        streamOffset = 0
        sentCount = 0
        return takeUnsent()
    }

    /// Returns the audio appended since it was last taken, as frames to send on the open stream.
    mutating func takeUnsent() -> [Data] {
        precondition(onStream, "takeUnsent() needs an open stream")
        var frames: [Data] = []
        var start = audio.startIndex + sentCount
        while start < audio.endIndex {
            let end = min(start + maxFrame, audio.endIndex)
            frames.append(audio[start..<end])
            start = end
        }
        sentCount = audio.count
        if sentCount > replayLimit { drop(sentCount - replayLimit) }
        return frames
    }

    /// Soniox has final tokens for the open stream's audio up to byte `streamByte`.
    mutating func confirm(throughStreamByte streamByte: Int) {
        guard onStream else { return }
        drop(min(max(0, streamByte - streamOffset), sentCount))
    }

    /// Everything sent so far is accounted for: an utterance was emitted without waiting for
    /// Soniox to confirm it.
    mutating func confirmSent() {
        drop(sentCount)
    }

    /// The stream closed: its unconfirmed audio waits for the next stream.
    mutating func streamEnded() {
        onStream = false
    }

    private mutating func drop(_ count: Int) {
        guard count > 0 else { return }
        audio = Data(audio.dropFirst(count))
        sentCount -= count
        streamOffset += count
    }
}
