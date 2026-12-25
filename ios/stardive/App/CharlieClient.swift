import Foundation

/// Where the charlie bridge lives and the credentials that reach it.
///
/// The base URL and a stable per-install endpoint id live in UserDefaults; the bridge token
/// lives in the Keychain through `SecretStore`.
enum CharlieSettings {
    static let defaultBaseURL = "https://relay.sxliuyu.bond/dot"
    private static let baseURLKey = "charlieBaseURL"
    private static let endpointIDKey = "charlieEndpointID"

    /// The bridge address including its sub-path, e.g. `https://relay.sxliuyu.bond/dot`.
    static var baseURL: String {
        get {
            let stored = UserDefaults.standard.string(forKey: baseURLKey)?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return stored.isEmpty ? defaultBaseURL : stored
        }
        set { UserDefaults.standard.set(newValue, forKey: baseURLKey) }
    }

    /// The bridge token, or nil until the user saves one. Never logged or shown.
    static var token: String? {
        guard let token = SecretStore.get(.charlieToken)?
            .trimmingCharacters(in: .whitespacesAndNewlines), !token.isEmpty else { return nil }
        return token
    }

    static var isConfigured: Bool { Self.token != nil }

    /// A stable id for this install so the bridge can tell the phone apart across sessions.
    static var endpointID: String {
        if let stored = UserDefaults.standard.string(forKey: endpointIDKey), !stored.isEmpty { return stored }
        let id = "ios-stardive-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(id, forKey: endpointIDKey)
        return id
    }

    /// Nil until a token is saved, so callers can fall back to the on-phone agent.
    static func client() -> CharlieClient? {
        guard let token = Self.token else { return nil }
        return CharlieClient(baseURL: baseURL, token: token, endpointID: endpointID)
    }

    // MARK: - Token input

    enum TokenInputError: Error, LocalizedError, CustomStringConvertible {
        case emptyInput
        case linkMissingToken

        var errorDescription: String? { description }

        var description: String {
            switch self {
            case .emptyInput: String(localized: "Enter the bridge token or its invite link.")
            case .linkMissingToken: String(localized: "That link has no token parameter. Paste the full invite link (…?token=…) or the token itself.")
            }
        }
    }

    /// Whether the input looks like a URL rather than a bare token.
    static func isLink(_ input: String) -> Bool {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://") { return true }
        guard let scheme = URLComponents(string: trimmed)?.scheme?.lowercased(),
              !scheme.isEmpty,
              trimmed.hasPrefix("\(scheme)://") else { return false }
        return true
    }

    /// Pulls `?token=` out of an invite link. The link itself is never stored.
    static func extractToken(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isLink(trimmed),
              let components = URLComponents(string: trimmed),
              let token = components.queryItems?.first(where: { $0.name == "token" })?.value?
                  .trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else { return nil }
        return token
    }

    /// Accepts a bare token or an invite link carrying a non-empty `token` parameter.
    /// A link without one is rejected instead of being stored as if it were the token.
    static func parseTokenInput(_ input: String) throws -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw TokenInputError.emptyInput }
        if isLink(trimmed) {
            guard let token = extractToken(from: trimmed) else { throw TokenInputError.linkMissingToken }
            return token
        }
        return trimmed
    }

    // MARK: - Base URL

    /// The base URL without trailing slashes, or nil unless it is an http(s) URL with a host.
    static func normalizedBaseURL(_ input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty else { return nil }
        var text = trimmed
        while text.hasSuffix("/") { text.removeLast() }
        return text
    }
}

/// Talks to an charlie bridge:
/// - `GET /health` checks the bridge is online,
/// - `POST /bridge/v2/messages` hands a request to the charlie brain,
/// - `POST /api/voice/speech` renders a reply to MP3.
///
/// Every request carries `x-dot-bridge-token` and `Content-Type: application/json`.
/// Error descriptions never include the token.
struct CharlieClient: Sendable {
    struct Reply: Sendable, Equatable {
        let ok: Bool
        let kind: String
        let text: String
        let spoken: String
        let taskID: String

        /// What the speaker should read: `spoken` when the bridge supplies it, otherwise `text`.
        var speechText: String {
            let spoken = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
            return spoken.isEmpty ? text.trimmingCharacters(in: .whitespacesAndNewlines) : spoken
        }
    }

    /// One finished background task waiting to be spoken on this phone.
    struct PhoneResult: Sendable, Equatable {
        let id: String
        let taskID: String
        let state: String
        let text: String
    }

    enum Failure: Error, LocalizedError, CustomStringConvertible {
        case invalidBaseURL
        case invalidReply
        case server(message: String)

        var errorDescription: String? { description }

        var description: String {
            switch self {
            case .invalidBaseURL: String(localized: "The Charlie base URL isn’t valid.")
            case .invalidReply: String(localized: "The Charlie bridge sent a reply that couldn’t be read.")
            case .server(let message): message
            }
        }
    }

    static let healthTimeout: TimeInterval = 15
    static let messageTimeout: TimeInterval = 170
    static let speechTimeout: TimeInterval = 30
    static let phoneResultsTimeout: TimeInterval = 15

    let baseURL: String
    let token: String
    let endpointID: String

    init(baseURL: String, token: String, endpointID: String = CharlieSettings.endpointID) {
        self.baseURL = baseURL
        self.token = token
        self.endpointID = endpointID
    }

    // MARK: - Requests

    /// True when the bridge answers `200`. Never throws.
    func health() async -> Bool {
        guard let url = url(["health"]) else { return false }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyHeaders(to: &request)
        request.timeoutInterval = Self.healthTimeout
        let session = makeSession(timeout: Self.healthTimeout)
        defer { session.invalidateAndCancel() }
        do {
            let (_, response) = try await session.data(for: request)
            return (response as? HTTPURLResponse)?.statusCode == 200
        } catch {
            return false
        }
    }

    /// Sends one request to the charlie brain. The bridge may take a while to answer, so this
    /// request allows up to 170 seconds.
    func sendMessage(text: String, conversationId: String = "main", voiceSessionId: String) async throws -> Reply {
        guard let url = url(["bridge", "v2", "messages"]) else { throw Failure.invalidBaseURL }
        let payload: [String: String] = [
            "text": text,
            "message_id": UUID().uuidString.lowercased(),
            "channel": "phone",
            "user_id": "ios-stardive",
            "endpoint_id": endpointID,
            "conversation_id": conversationId,
            "voice_session_id": voiceSessionId,
            "voice_delivery": "feishu",
        ]
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyHeaders(to: &request)
        request.timeoutInterval = Self.messageTimeout
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let session = makeSession(timeout: Self.messageTimeout)
        defer { session.invalidateAndCancel() }
        let received: (data: Data, response: URLResponse)
        do {
            received = try await session.data(for: request)
        } catch {
            throw Self.describeTransport(error)
        }
        guard let statusCode = (received.response as? HTTPURLResponse)?.statusCode else {
            throw Failure.invalidReply
        }
        let object = (try? JSONSerialization.jsonObject(with: received.data)) as? [String: Any]
        guard (200..<300).contains(statusCode) else {
            let message = Self.errorMessage(from: object) ?? String(localized: "Charlie bridge returned HTTP \(statusCode).")
            throw Failure.server(message: message)
        }
        guard let object else { throw Failure.invalidReply }
        let ok = (object["ok"] as? Bool) ?? true
        guard ok else {
            throw Failure.server(message: Self.errorMessage(from: object) ?? String(localized: "Charlie bridge declined the request."))
        }
        return Reply(
            ok: true,
            kind: object["kind"] as? String ?? "",
            text: object["text"] as? String ?? "",
            spoken: object["spoken"] as? String ?? "",
            taskID: object["task_id"] as? String ?? ""
        )
    }

    /// Pending background-task results for this phone endpoint, oldest first.
    func phoneResults(limit: Int = 10) async throws -> [PhoneResult] {
        guard let base = url(["bridge", "v2", "phone", "results"]),
              var components = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw Failure.invalidBaseURL
        }
        components.queryItems = [
            URLQueryItem(name: "endpoint_id", value: endpointID),
            URLQueryItem(name: "limit", value: String(max(1, min(limit, 50)))),
        ]
        guard let target = components.url else { throw Failure.invalidBaseURL }
        var request = URLRequest(url: target)
        request.httpMethod = "GET"
        applyHeaders(to: &request)
        request.timeoutInterval = Self.phoneResultsTimeout
        let session = makeSession(timeout: Self.phoneResultsTimeout)
        defer { session.invalidateAndCancel() }
        let received: (data: Data, response: URLResponse)
        do {
            received = try await session.data(for: request)
        } catch {
            throw Self.describeTransport(error)
        }
        guard let statusCode = (received.response as? HTTPURLResponse)?.statusCode else {
            throw Failure.invalidReply
        }
        let object = (try? JSONSerialization.jsonObject(with: received.data)) as? [String: Any]
        guard (200..<300).contains(statusCode) else {
            let message = Self.errorMessage(from: object) ?? String(localized: "Charlie bridge returned HTTP \(statusCode).")
            throw Failure.server(message: message)
        }
        guard let object else { throw Failure.invalidReply }
        guard (object["ok"] as? Bool) ?? true else {
            throw Failure.server(message: Self.errorMessage(from: object) ?? String(localized: "Charlie bridge declined the request."))
        }
        let items = object["events"] as? [[String: Any]] ?? []
        return items.compactMap(Self.phoneResult(from:))
    }

    /// Confirms these result ids were spoken, so the bridge stops returning them.
    func ackPhoneResults(ids: [String]) async throws {
        guard !ids.isEmpty else { return }
        guard let target = url(["bridge", "v2", "phone", "results", "ack"]) else {
            throw Failure.invalidBaseURL
        }
        let payload: [String: Any] = ["endpoint_id": endpointID, "ids": ids]
        var request = URLRequest(url: target)
        request.httpMethod = "POST"
        applyHeaders(to: &request)
        request.timeoutInterval = Self.phoneResultsTimeout
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        let session = makeSession(timeout: Self.phoneResultsTimeout)
        defer { session.invalidateAndCancel() }
        let received: (data: Data, response: URLResponse)
        do {
            received = try await session.data(for: request)
        } catch {
            throw Self.describeTransport(error)
        }
        guard let statusCode = (received.response as? HTTPURLResponse)?.statusCode else {
            throw Failure.invalidReply
        }
        guard (200..<300).contains(statusCode) else {
            let object = (try? JSONSerialization.jsonObject(with: received.data)) as? [String: Any]
            let message = Self.errorMessage(from: object) ?? String(localized: "Charlie bridge returned HTTP \(statusCode).")
            throw Failure.server(message: message)
        }
    }

    private static func phoneResult(from item: [String: Any]) -> PhoneResult? {
        guard let id = item["id"] as? String, !id.isEmpty else { return nil }
        return PhoneResult(
            id: id,
            taskID: item["task_id"] as? String ?? "",
            state: item["state"] as? String ?? "",
            text: item["text"] as? String ?? ""
        )
    }

    /// MP3 bytes for `text`, or nil on any failure so callers can fall back to local speech.
    func speech(text: String) async -> Data? {
        let spoken = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !spoken.isEmpty, let url = url(["api", "voice", "speech"]) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        applyHeaders(to: &request)
        request.timeoutInterval = Self.speechTimeout
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["text": spoken])
        let session = makeSession(timeout: Self.speechTimeout)
        defer { session.invalidateAndCancel() }
        do {
            let (data, response) = try await session.data(for: request)
            guard let statusCode = (response as? HTTPURLResponse)?.statusCode,
                  (200..<300).contains(statusCode),
                  !data.isEmpty else { return nil }
            return data
        } catch {
            return nil
        }
    }

    // MARK: - Building blocks

    func applyHeaders(to request: inout URLRequest) {
        request.setValue(token, forHTTPHeaderField: "x-dot-bridge-token")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }

    func makeSession(timeout: TimeInterval) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration)
    }

    /// Appends path segments one at a time so a base URL that already carries a sub-path
    /// (`https://host/dot`) keeps it: `…/dot` + `["health"]` → `…/dot/health`.
    func url(_ segments: [String]) -> URL? {
        let trimmed = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var url = URL(string: trimmed), url.scheme != nil else { return nil }
        for segment in segments {
            url.appendPathComponent(segment)
        }
        return url
    }

    private static func errorMessage(from object: [String: Any]?) -> String? {
        for key in ["message", "error"] {
            if let text = object?[key] as? String,
               !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return text
            }
        }
        return nil
    }

    private static func describeTransport(_ error: Error) -> Error {
        if error is CancellationError { return error }
        guard let urlError = error as? URLError else { return error }
        switch urlError.code {
        case .cancelled:
            return CancellationError()
        case .timedOut:
            return Failure.server(message: String(localized: "Charlie didn’t answer in time."))
        case .notConnectedToInternet, .networkConnectionLost:
            return Failure.server(message: String(localized: "No network connection to Charlie."))
        case .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed:
            return Failure.server(message: String(localized: "Couldn’t reach the Charlie bridge."))
        default:
            return Failure.server(message: urlError.localizedDescription)
        }
    }
}

/// Recognises an utterance addressed to the charlie brain and strips the trigger phrase.
enum CharlieCommand {
    /// Phrases that hand an utterance to charlie. Longer phrases come first so
    /// “跟言出说” wins over “言出”. Speech recognition often hears “言出” as the
    /// more common “演出” (or “言初”), so those variants route to charlie too.
    /// `charlie` matches regardless of case.
    private static let triggers = [
        "跟言出说", "跟演出说", "跟言初说",
        "对言出说", "对演出说", "对言初说",
        "问言出", "问演出", "问言初",
        "让言出", "让演出", "让言初",
        "叫言出", "叫演出", "叫言初",
        "找言出", "找演出", "找言初",
        "言出", "演出", "言初",
        "charlie",
        "charlie",
    ]

    /// Punctuation and whitespace allowed right after the trigger.
    private static let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":：,，"))

    private static func hasTriggerPrefix(_ text: String, _ trigger: String) -> Bool {
        if trigger == "charlie" || trigger == "charlie" {
            return text.count >= trigger.count && text.prefix(trigger.count).lowercased() == trigger
        }
        return text.hasPrefix(trigger)
    }

    /// Whether `text` starts with any trigger phrase, even with nothing after it yet.
    /// Used on partial transcripts so a sentence addressed to charlie never starts the
    /// on-phone action loop while the user is still speaking.
    static func isAddressed(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return triggers.contains { hasTriggerPrefix(trimmed, $0) }
    }

    /// Returns the request after the trigger, or nil when `text` isn’t addressed to charlie
    /// or nothing is left after the trigger.
    static func parse(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        for trigger in triggers {
            guard hasTriggerPrefix(trimmed, trigger) else { continue }
            let matched = trimmed.index(trimmed.startIndex, offsetBy: trigger.count)
            let remainder = String(trimmed[matched...])
            let request = remainder.trimmingCharacters(in: separators)
            return request.isEmpty ? nil : request
        }
        return nil
    }
}
