import Foundation

/// 统一网络层：所有请求带 x-dot-bridge-token，非流式，超时按接口类型区分。
/// 基址默认 https://relay.sxliuyu.bond/dot；实际路径 = baseURL + 桥内路径。
struct ApiClient {
    let baseURL: String
    let token: String?

    static func fromStorage() throws -> ApiClient {
        guard let token = KeychainStore.load(), !token.isEmpty else {
            throw APIError.notConfigured
        }
        return ApiClient(baseURL: SettingsStore.baseURL, token: token)
    }

    // MARK: - 探活与配置校验

    func health() async throws -> HealthStatus {
        let (data, _) = try await request(path: "/health", timeout: 10)
        return try decode(HealthStatus.self, from: data)
    }

    /// GET /api/token 用来验证 token 是否仍有效（需带鉴权头）。
    func verifyToken() async throws -> Bool {
        let (data, _) = try await request(path: "/api/token", timeout: 10)
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ok = object["ok"] as? Bool {
            return ok
        }
        return true
    }

    // MARK: - 统一消息入口（聊天 / 派任务 / Siri）

    /// POST /bridge/v2/messages；message_id 作为幂等键，网络错/5xx 用同一 message_id 重试 1 次。
    func sendMessage(
        text: String,
        messageID: String = UUID().uuidString,
        channel: String = "ios-shortcut"
    ) async throws -> MessageResponse {
        let body: [String: Any] = [
            "text": text,
            "message_id": messageID,
            "channel": channel,
            "user_id": "ios-app",
            "endpoint_id": SettingsStore.installID
        ]
        let data: Data
        do {
            (data, _) = try await request(
                path: "/bridge/v2/messages",
                method: "POST",
                jsonBody: body,
                timeout: 100
            )
        } catch let firstError as APIError {
            switch firstError {
            case .unauthorized, .notConfigured, .invalidURL, .invalidResponse:
                throw firstError
            case .server(let status, _) where status < 500:
                // 4xx 是请求/鉴权问题，重试没有意义。
                throw firstError
            default:
                (data, _) = try await request(
                    path: "/bridge/v2/messages",
                    method: "POST",
                    jsonBody: body,
                    timeout: 100
                )
            }
        } catch {
            (data, _) = try await request(
                path: "/bridge/v2/messages",
                method: "POST",
                jsonBody: body,
                timeout: 100
            )
        }

        let result = try decode(MessageResponse.self, from: data)
        if result.ok == false {
            throw APIError.server(status: 200, message: result.displayText)
        }
        return result
    }

    // MARK: - 审批

    func approvals() async throws -> [ApprovalItem] {
        let (data, _) = try await request(path: "/api/approvals", timeout: 10)
        let envelope = try decode(ApprovalsEnvelope.self, from: data)
        if envelope.ok == false {
            throw APIError.server(status: 200, message: envelope.message ?? envelope.error ?? "读取审批失败")
        }
        return envelope.rows
    }

    /// 实测桥路由 server.ts:1208 要求 { id, answer }（plan 里写的 approval_id 是 MCP brain_answer 的键名）。
    func answerApproval(id: String, answer: String) async throws -> Bool {
        let body: [String: Any] = ["id": id, "answer": answer]
        let (data, _) = try await request(
            path: "/api/approvals/answer",
            method: "POST",
            jsonBody: body,
            timeout: 10
        )
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let ok = object["ok"] as? Bool {
            return ok
        }
        return true
    }

    // MARK: - 语音

    func voiceStatus() async throws -> VoiceStatus {
        let (data, _) = try await request(path: "/api/voice/status", timeout: 10)
        return try decode(VoiceStatus.self, from: data)
    }

    /// 上传原始录音（iOS 产出 audio/mp4 / .m4a），上限 8MB，由电脑 whisper 转写。
    func transcribe(audio: Data, mimeType: String = "audio/mp4", filename: String = "voice.m4a") async throws -> String {
        let (data, _) = try await request(
            path: "/api/voice/transcript",
            method: "POST",
            rawBody: audio,
            headers: ["Content-Type": mimeType, "x-voice-filename": filename],
            timeout: 60
        )
        let result = try decode(VoiceTranscriptResponse.self, from: data)
        if result.ok == false || (result.text ?? "").isEmpty {
            throw APIError.server(
                status: 200,
                message: result.reason ?? result.message ?? result.error ?? "转写没有返回文字"
            )
        }
        return result.text ?? ""
    }

    /// 电脑合成 MP3；失败时由 SpeechPlayer 回退本机 AVSpeechSynthesizer。
    func speech(text: String) async throws -> Data {
        let (data, _) = try await request(
            path: "/api/voice/speech",
            method: "POST",
            jsonBody: ["text": text],
            timeout: 60
        )
        return data
    }

    // MARK: - 任务状态（Siri 朗读用纯文本）

    /// T4 计划提供 /api/shortcut/status 纯文本；未上线时回退 POST /mcp 的 brain_status。
    func statusText() async throws -> String {
        if SettingsStore.useShortcutEndpoint {
            do {
                let (data, _) = try await request(path: "/api/shortcut/status", timeout: 15)
                let text = String(data: data, encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !text.isEmpty { return text }
            } catch let error as APIError {
                switch error {
                case .server(let status, _) where status == 404:
                    break // 端点未上线，回退 MCP
                case .unauthorized, .notConfigured:
                    throw error
                default:
                    break // 其它网络/5xx 错误也尝试 MCP
                }
            } catch {
                // 非 APIError，尝试 MCP
            }
        }
        return try await mcp(tool: "brain_status", arguments: [:])
    }

    /// JSON-RPC 2.0 tools/call；返回 content[].text 拼接文本。
    func mcp(tool: String, arguments: [String: Any]) async throws -> String {
        let body: [String: Any] = [
            "jsonrpc": "2.0",
            "id": Int(Date().timeIntervalSince1970),
            "method": "tools/call",
            "params": ["name": tool, "arguments": arguments]
        ]
        let (data, _) = try await request(path: "/mcp", method: "POST", jsonBody: body, timeout: 30)
        let response = try decode(MCPResponse.self, from: data)
        if let error = response.error {
            throw APIError.server(status: 200, message: error.message ?? "MCP 调用失败")
        }
        if response.result?.isError == true {
            throw APIError.server(status: 200, message: "大脑返回错误")
        }
        let parts = (response.result?.content ?? []).compactMap { $0.text }.filter { !$0.isEmpty }
        guard !parts.isEmpty else { throw APIError.invalidResponse }
        return parts.joined(separator: "\n")
    }

    // MARK: - 底层请求

    private func request(
        path: String,
        method: String = "GET",
        jsonBody: [String: Any]? = nil,
        rawBody: Data? = nil,
        headers: [String: String] = [:],
        timeout: TimeInterval = 20
    ) async throws -> (Data, Int) {
        guard let url = URL(string: baseURL + path) else {
            throw APIError.invalidURL
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if let token, !token.isEmpty {
            req.setValue(token, forHTTPHeaderField: "x-dot-bridge-token")
        }
        for (key, value) in headers {
            req.setValue(value, forHTTPHeaderField: key)
        }
        if let jsonBody {
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: jsonBody, options: [])
        } else if let rawBody {
            req.httpBody = rawBody
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch {
            throw APIError.transport(error.localizedDescription)
        }

        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 {
            throw APIError.unauthorized
        }
        if !(200...299).contains(status) {
            throw APIError.server(status: status, message: Self.errorMessage(from: data) ?? "HTTP \(status)")
        }
        return (data, status)
    }

    private static func errorMessage(from data: Data) -> String? {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        for key in ["message", "reason", "error"] {
            if let value = object[key] as? String, !value.isEmpty {
                return value
            }
        }
        return nil
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw APIError.invalidResponse
        }
    }
}
