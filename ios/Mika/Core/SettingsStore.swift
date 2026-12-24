import Foundation

/// 非敏感设置。桥 token 绝不写这里。
enum SettingsStore {
    private enum Key {
        static let baseURL = "mika.baseURL"
        static let installID = "mika.installID"
        static let autoSpeak = "mika.autoSpeak"
        static let useShortcutEndpoint = "mika.useShortcutEndpoint"
    }

    static let defaultBaseURL = "https://relay.sxliuyu.bond/dot"
    private static let defaults = UserDefaults.standard

    static var baseURL: String {
        get { normalize(defaults.string(forKey: Key.baseURL) ?? defaultBaseURL) }
        set { defaults.set(normalize(newValue), forKey: Key.baseURL) }
    }

    static func normalize(_ input: String) -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        var result = trimmed.isEmpty ? defaultBaseURL : trimmed
        while result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }

    static var installID: String {
        if let existing = defaults.string(forKey: Key.installID), !existing.isEmpty {
            return existing
        }
        let generated = UUID().uuidString
        defaults.set(generated, forKey: Key.installID)
        return generated
    }

    /// 自动朗读默认关闭：iOS 上播放受用户手势/音频会话限制，建议由消息上的"朗读"按钮触发。
    static var autoSpeak: Bool {
        get { defaults.bool(forKey: Key.autoSpeak) }
        set { defaults.set(newValue, forKey: Key.autoSpeak) }
    }

    /// T4 计划新增 /api/shortcut/*；未上线时自动回退 /mcp 与 /bridge/v2/messages。
    static var useShortcutEndpoint: Bool {
        get {
            defaults.object(forKey: Key.useShortcutEndpoint) as? Bool ?? true
        }
        set { defaults.set(newValue, forKey: Key.useShortcutEndpoint) }
    }

    enum TokenInputError: LocalizedError {
        case emptyInput
        case linkMissingToken

        var errorDescription: String? {
            switch self {
            case .emptyInput:
                return "请输入桥 token 或带 token 参数的专属链接"
            case .linkMissingToken:
                return "链接里没有 token 参数，请粘贴完整专属链接（…?token=…）或直接粘贴桥 token；不会把整条链接存为令牌"
            }
        }
    }

    /// 判断输入是否为链接（带 scheme:// 的 URL），用于区分「专属链接」与「裸 token」。
    static func isLink(_ input: String) -> Bool {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") { return true }
        guard let scheme = URLComponents(string: trimmed)?.scheme?.lowercased(),
              !scheme.isEmpty,
              trimmed.hasPrefix("\(scheme)://") else {
            return false
        }
        return true
    }

    /// 从"专属链接"里提取 ?token=，链接本身不落盘。
    /// 仅接受带非空 token 参数的链接；链接无 token 或非链接输入均返回 nil。
    static func extractToken(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isLink(trimmed),
              let components = URLComponents(string: trimmed),
              let token = components.queryItems?.first(where: { $0.name == "token" })?.value?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else {
            return nil
        }
        return token
    }

    /// 解析「桥 token」输入框内容：链接必须有非空 token；非链接非空字符串才按裸 token 处理。
    static func parseTokenInput(_ input: String) throws -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw TokenInputError.emptyInput }
        if isLink(trimmed) {
            guard let token = extractToken(from: trimmed) else {
                throw TokenInputError.linkMissingToken
            }
            return token
        }
        return trimmed
    }
}
