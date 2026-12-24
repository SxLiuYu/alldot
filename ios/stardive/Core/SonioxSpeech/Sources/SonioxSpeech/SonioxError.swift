import Foundation

/// Why a recognizer could not start or had to give up. `description` is the text of the
/// `SpeechEvent.failed` event.
public enum SonioxError: Error, Equatable, CustomStringConvertible {
    /// Soniox refused the session for a reason retrying will not fix. `code` is Soniox's status:
    /// 400 invalid settings, 401 bad API key, 402 balance or budget exhausted, 403 no permission.
    case refused(code: Int, message: String)
    /// `start(sampleRate:)` was given a rate that is not a positive whole number of hertz.
    case invalidSampleRate(Double)
    /// `start(sampleRate:)` was called on a recognizer that had already started.
    case alreadyStarted
    /// `stop()` ran before `start(sampleRate:)`, or before Soniox accepted the first stream.
    case stopped
    /// Soniox sent a message this client cannot read.
    case unreadableMessage(String)
    /// Soniox stayed unreachable until this much unsent audio had piled up.
    case unreachable(bufferedSeconds: Int)

    public var description: String {
        switch self {
        case let .refused(code, message):
            "Soniox refused the session (\(code)): \(message)"
        case let .invalidSampleRate(rate):
            "The sample rate must be a positive whole number of hertz, not \(rate)."
        case .alreadyStarted:
            "The recognizer has already started; create a new one to listen again."
        case .stopped:
            "The recognizer was stopped before Soniox accepted the session."
        case let .unreadableMessage(prefix):
            "Soniox sent a message this client cannot read: \(prefix)"
        case let .unreachable(seconds):
            "Soniox has been unreachable for over \(seconds) s of audio; speech recognition stopped."
        }
    }
}
