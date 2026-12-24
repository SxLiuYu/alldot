import Foundation

/// An utterance the loop acts on itself, at once, without asking the model.
///
/// A command is recognised only when it is the whole utterance after normalising: case and
/// punctuation are ignored, filler words ("please", "okay", "now", "just", "um", "uh") are
/// dropped and an immediately repeated word counts once, so "Stop!", "please stop" and
/// "stop stop stop" all stop. A longer instruction that merely contains a command, such as
/// "stop the timer" or "scroll down and tap Save", goes to the model.
///
/// "Go back" is deliberately absent: iOS has no universal back, so the model handles it.
enum LocalCommand: Equatable {
    /// Halt the current task and any countdown.
    case stop
    /// Press Home.
    case home
    /// Reveal content further down the page.
    case scrollDown
    /// Reveal content further up the page.
    case scrollUp

    init?(utterance: String) {
        switch Self.normalised(utterance) {
        case "stop", "stop it", "cancel", "cancel it", "cancel that", "never mind", "nevermind",
             "停", "停止", "停止吧", "取消", "取消吧", "算了", "不用了", "别做了", "停下":
            self = .stop
        case "home", "go home", "回家", "回到主屏幕", "主屏幕", "返回主屏幕":
            self = .home
        case "scroll down", "往下滑", "往下翻", "往下滚", "往下滚动", "向下滑", "向下翻":
            self = .scrollDown
        case "scroll up", "往上滑", "往上翻", "往上滚", "往上滚动", "向上滑", "向上翻":
            self = .scrollUp
        default:
            return nil
        }
    }

    private static let filler: Set<String> = ["please", "ok", "okay", "now", "just", "um", "uh"]

    /// Lower-case words joined by single spaces, without punctuation, filler or stutters.
    static func normalised(_ utterance: String) -> String {
        var words: [String] = []
        var cleaned = utterance.lowercased()
            .replacingOccurrences(of: "'", with: "")
            .replacingOccurrences(of: "\u{2019}", with: "")
        for prefix in ["请", "麻烦", "现在", "快"] {
            while cleaned.hasPrefix(prefix) { cleaned.removeFirst(prefix.count) }
        }
        for suffix in ["吧", "一下", "啊", "呀"] {
            while cleaned.hasSuffix(suffix) { cleaned.removeLast(suffix.count) }
        }
        let spoken = cleaned
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
        for word in spoken.map(String.init) where !filler.contains(word) && word != words.last {
            words.append(word)
        }
        return words.joined(separator: " ")
    }
}
