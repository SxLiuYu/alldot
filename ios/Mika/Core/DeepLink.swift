import Foundation

/// 与 Android 言出对齐的 mika:// 深链。
/// 支持：mika://voice?text=…、mika://task?text=…、mika://chat?text=…、
///       mika://status、mika://approve?id=…&answer=agree|reject
enum DeepLink {
    case voice(text: String?)
    case task(text: String?)
    case chat(text: String?)
    case status
    case approve(id: String, answer: String?)

    static func parse(_ url: URL) -> DeepLink? {
        guard url.scheme?.lowercased() == "mika" else { return nil }
        let host = (url.host ?? "").lowercased()
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        func query(_ name: String) -> String? {
            components?.queryItems?.first(where: { $0.name == name })?.value
        }
        let pathText = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let text = query("text") ?? (pathText.isEmpty ? nil : pathText)

        switch host {
        case "voice", "ask":
            return .voice(text: text)
        case "task":
            return .task(text: text)
        case "chat":
            return .chat(text: text)
        case "status":
            return .status
        case "approve":
            guard let id = query("id") ?? query("approval_id"), !id.isEmpty else { return nil }
            return .approve(id: id, answer: query("answer"))
        default:
            if let text, !text.isEmpty {
                return .chat(text: text)
            }
            return nil
        }
    }
}
