import ActivityKit
import Foundation

/// What the Dynamic Island and Lock Screen show while a session runs.
struct StardiveActivityAttributes: ActivityAttributes {
    enum Phase: String, Codable, Hashable {
        case listening, thinking, acting, confirming, done, error

        var symbol: String {
            switch self {
            case .listening: "waveform"
            case .thinking: "ellipsis"
            case .acting: "hand.tap.fill"
            case .confirming: "exclamationmark.circle.fill"
            case .done: "checkmark.circle.fill"
            case .error: "xmark.octagon.fill"
            }
        }
    }

    struct ContentState: Codable, Hashable {
        var phase: Phase
        /// One or two words for the compact island, such as "Listening" or "Typing".
        var label: String
        /// The latest thing the user said, an answer, or what is about to happen.
        var heard: String
        /// Whole seconds left before a risky action runs; nil when nothing is pending.
        var countdown: Int?
    }

    var startedAt: Date
}
