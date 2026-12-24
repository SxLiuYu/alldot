import Combine
import Foundation

@MainActor
final class AppModel: ObservableObject {
    @Published var baseURL = SettingsStore.baseURL
    @Published var hasToken = KeychainStore.load() != nil
    @Published var connection: ConnectionState = .unknown
    @Published var selectedTab = 0
    @Published var composeText = ""
    @Published var toast: String?

    var isConfigured: Bool { hasToken && !baseURL.isEmpty }

    func reloadSettings() {
        baseURL = SettingsStore.baseURL
        hasToken = KeychainStore.load() != nil
    }

    func setBaseURL(_ raw: String) {
        SettingsStore.baseURL = raw
        baseURL = SettingsStore.baseURL
    }

    func setToken(_ token: String) throws {
        try KeychainStore.save(token)
        hasToken = true
    }

    func clearToken() {
        try? KeychainStore.delete()
        hasToken = false
        connection = .notConfigured
    }

    /// GET /health + GET /api/token 检查隧道和令牌。
    func checkConnection() async {
        reloadSettings()
        guard hasToken else {
            connection = .notConfigured
            return
        }
        connection = .checking
        do {
            let api = try ApiClient.fromStorage()
            let health = try await api.health()
            _ = try await api.verifyToken()
            let version = health.version.map { "v\($0)" } ?? ""
            connection = .online(version)
        } catch APIError.unauthorized {
            connection = .unauthorized
        } catch {
            let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            connection = .offline(message)
        }
    }

    func handleDeepLink(_ url: URL) {
        guard let link = DeepLink.parse(url) else { return }
        switch link {
        case .voice(let text), .chat(let text), .task(let text):
            if let text, !text.isEmpty {
                composeText = text
                selectedTab = 0
            }
            if case .task = link {
                toast = "已填入内容，点「发送」即可派给电脑"
            }
        case .status:
            selectedTab = 1
        case .approve(let id, let answer):
            selectedTab = 2
            toast = "收到审批 \(id)\(answer.map { "（建议答复：\($0)）" } ?? "")，请在审批页确认"
        }
    }
}
