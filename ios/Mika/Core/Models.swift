import Foundation

// MARK: - 统一消息入口 POST /bridge/v2/messages

struct MessageResponse: Decodable {
    let ok: Bool?
    let kind: String?
    let text: String?
    let taskId: String?
    let silent: Bool?
    let error: String?
    let message: String?

    enum CodingKeys: String, CodingKey {
        case ok, kind, text, silent, error, message
        case taskId = "task_id"
    }

    var displayText: String {
        if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return text
        }
        if let message, !message.isEmpty { return message }
        if let error, !error.isEmpty { return "出错了：\(error)" }
        if silent == true { return "已受理，办完告诉你" }
        return "（没有收到正文）"
    }
}

// MARK: - 本地聊天气泡

struct ChatMessage: Identifiable, Equatable {
    enum Role: Equatable {
        case user
        case assistant
        case system
    }

    let id: UUID
    let role: Role
    let text: String
    let date: Date

    init(role: Role, text: String, id: UUID = UUID(), date: Date = Date()) {
        self.id = id
        self.role = role
        self.text = text
        self.date = date
    }
}

// MARK: - GET /api/approvals

struct ApprovalItem: Decodable, Identifiable {
    let id: String?
    let taskId: String?
    let taskIdSnake: String?
    let title: String?
    let summary: String?
    let tier: Int?
    let expiresAt: String?
    let expiresAtSnake: String?
    let expired: Bool?

    enum CodingKeys: String, CodingKey {
        case id, title, summary, tier, expired
        case taskId = "taskId"
        case taskIdSnake = "task_id"
        case expiresAt = "expiresAt"
        case expiresAtSnake = "expires_at"
    }

    var resolvedTaskId: String? { taskId ?? taskIdSnake }
    var resolvedExpiresAt: String? { expiresAt ?? expiresAtSnake }

    var displayTitle: String {
        if let title, !title.isEmpty { return title }
        return "审批请求"
    }

    var displaySummary: String {
        if let summary, !summary.isEmpty { return summary }
        return displayTitle
    }
}

/// 兼容 { ok, items: [...] } 与 { ok, approvals: [...] } 两种包裹形状。
struct ApprovalsEnvelope: Decodable {
    let ok: Bool?
    let items: [ApprovalItem]?
    let approvals: [ApprovalItem]?
    let error: String?
    let message: String?

    var rows: [ApprovalItem] { items ?? approvals ?? [] }
}

// MARK: - GET /api/voice/status

struct VoiceLimits: Decodable {
    let maxAsrSeconds: Int?
    let maxTtsChars: Int?

    enum CodingKeys: String, CodingKey {
        case maxAsrSeconds = "max_asr_seconds"
        case maxTtsChars = "max_tts_chars"
    }
}

struct VoiceStatus: Decodable {
    let ok: Bool?
    let enabled: Bool?
    let keyPresent: Bool?
    let asr: String?
    let tts: String?
    let reason: String?
    let limits: VoiceLimits?

    enum CodingKeys: String, CodingKey {
        case ok, enabled, asr, tts, reason, limits
        case keyPresent = "key_present"
    }

    var maxASRSeconds: Int { limits?.maxAsrSeconds ?? 30 }
    var maxTTSChars: Int { limits?.maxTtsChars ?? 500 }
}

struct VoiceTranscriptResponse: Decodable {
    let ok: Bool?
    let text: String?
    let error: String?
    let reason: String?
    let message: String?
}

// MARK: - GET /health

struct HealthStatus: Decodable {
    let ok: Bool?
    let name: String?
    let version: String?
    let uptimeS: Double?

    enum CodingKeys: String, CodingKey {
        case ok, name, version
        case uptimeS = "uptime_s"
    }
}

// MARK: - POST /mcp (JSON-RPC 2.0)

struct MCPResponse: Decodable {
    let result: MCPResult?
    let error: MCPErrorInfo?
}

struct MCPResult: Decodable {
    let content: [MCPContent]?
    let isError: Bool?

    enum CodingKeys: String, CodingKey {
        case content
        case isError = "isError"
    }
}

struct MCPContent: Decodable {
    let type: String?
    let text: String?
}

struct MCPErrorInfo: Decodable {
    let code: Int?
    let message: String?
}

// MARK: - 连接状态与错误

enum ConnectionState: Equatable {
    case unknown
    case checking
    case online(String)
    case offline(String)
    case unauthorized
    case notConfigured

    var label: String {
        switch self {
        case .unknown:
            return "未检测"
        case .checking:
            return "正在检测…"
        case .online(let detail):
            return detail.isEmpty ? "桥在线" : "桥在线 · \(detail)"
        case .offline(let reason):
            return "连接失败：\(reason)"
        case .unauthorized:
            return "令牌无效或已过期"
        case .notConfigured:
            return "未配置服务器或令牌"
        }
    }
}

enum APIError: LocalizedError {
    case notConfigured
    case invalidURL
    case unauthorized
    case server(status: Int, message: String)
    case transport(String)
    case invalidResponse

    var errorDescription: String? {
        switch self {
        case .notConfigured:
            return "请先在「设置」里填写桥 token"
        case .invalidURL:
            return "服务器地址不合法，请检查 http/https 前缀"
        case .unauthorized:
            return "令牌无效或已轮换，请到「设置」重新粘贴"
        case .server(let status, let message):
            if status == 200 { return message }
            if status == 503 && message.contains("bridge_token_missing") {
                return "电脑上的桥没配 token"
            }
            if status == 503 && message.contains("voice_unavailable") {
                return "电脑端语音引擎未启用"
            }
            return "服务器错误（\(status)）：\(message)"
        case .transport(let detail):
            return "连不上电脑：可能不在线或隧道断了（\(detail)）"
        case .invalidResponse:
            return "服务器返回的格式无法解析"
        }
    }
}
