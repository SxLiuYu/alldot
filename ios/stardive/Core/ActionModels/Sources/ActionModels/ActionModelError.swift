import Foundation

/// Why a hosted action model produced no complete reply.
public enum ActionModelError: Error, Equatable, LocalizedError {
    /// The endpoint answered HTTP 429. `retryAfter` is how long it asked callers to wait, in
    /// seconds, when it said.
    case rateLimited(retryAfter: TimeInterval?, message: String)
    /// The endpoint answered with another non-success HTTP status.
    case http(status: Int, message: String)
    /// The reply did not finish within the configured timeout, in seconds.
    case timedOut(seconds: TimeInterval)
    /// The connection failed before or during the reply.
    case network(String)
    /// The stream reported an error, carried data that is not a chat-completions chunk, ended
    /// early, or was cut off by the token limit before any action.
    case badReply(String)

    /// The HTTP status, for `rateLimited` and `http`.
    public var status: Int? {
        switch self {
        case .rateLimited: 429
        case .http(let status, _): status
        default: nil
        }
    }

    public var errorDescription: String? {
        switch self {
        case .rateLimited(let retryAfter, let message):
            String(localized: "Rate limited (HTTP 429)\(retryAfter.map { String(localized: ", retry after \(Int($0.rounded(.up))) s") } ?? ""): \(message)")
        case .http(let status, let message): String(localized: "HTTP \(status): \(message)")
        case .timedOut(let seconds): String(localized: "No complete reply within \(Int(seconds)) s")
        case .network(let reason): String(localized: "Network error: \(reason)")
        case .badReply(let reason): String(localized: "Bad reply: \(reason)")
        }
    }
}
