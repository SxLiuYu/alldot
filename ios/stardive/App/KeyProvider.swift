import Foundation

enum KeyProvider: String, CaseIterable {
    case openRouter = "OpenRouter"
    case soniox = "Soniox"

    var account: SecretStore.Name {
        self == .openRouter ? .openrouter : .soniox
    }

    var dashboard: URL {
        URL(string: self == .openRouter ? "https://openrouter.ai/settings/keys" : "https://console.soniox.com/")!
    }

    static func cleaned(_ input: String) -> String? {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf8.allSatisfy({ (33...126).contains($0) }) else { return nil }
        return value
    }

    func request(key: String) -> URLRequest {
        let endpoint = self == .openRouter ? "https://openrouter.ai/api/v1/key" : "https://api.soniox.com/v1/models"
        var request = URLRequest(url: URL(string: endpoint)!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        return request
    }

    enum Check: Equatable {
        case accepted, rejected, limited, unavailable, offline

        var message: String {
            switch self {
            case .accepted: String(localized: "Connection successful. Key accepted.")
            case .rejected: String(localized: "Access denied. Check the key and its permissions.")
            case .limited: String(localized: "Too many requests. Try again later.")
            case .unavailable: String(localized: "Couldn’t verify this key. Try again later.")
            case .offline: String(localized: "Couldn’t connect. Check your internet connection.")
            }
        }
    }

    func result(status: Int, data: Data) -> Check {
        switch status {
        case 401, 403: return .rejected
        case 429: return .limited
        case 200:
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            let valid = self == .openRouter ? json?["data"] is [String: Any] : json?["models"] is [[String: Any]]
            return valid ? .accepted : .unavailable
        default: return .unavailable
        }
    }

    func check(key: String) async -> Check {
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        do {
            let (data, response) = try await session.data(for: request(key: key), delegate: NoRedirects())
            guard let http = response as? HTTPURLResponse else { return .unavailable }
            return result(status: http.statusCode, data: data)
        } catch {
            return .offline
        }
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}
