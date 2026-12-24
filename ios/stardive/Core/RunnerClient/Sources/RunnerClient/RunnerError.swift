import Foundation

/// What can go wrong talking to the iCTRL runner.
public enum RunnerError: Error, Equatable, LocalizedError {
    /// The client holds no credentials: pair first.
    case notPaired
    /// The user tapped Deny on the phone, or did not answer before the runner gave up (60 seconds).
    case pairingDenied(String)
    /// Another pairing request is already waiting on the phone, or one was refused moments ago.
    case pairingBusy(retryAfterSeconds: Int, message: String)
    /// The runner refused the envelope. `code` is the runner's: `auth_failed` means the key is no
    /// longer valid and the client must pair again; `ts_skew` means this device's clock is more than
    /// 120 seconds off the phone's; `nonce_replayed` means a request was sent twice.
    case unauthorized(code: String, message: String)
    /// Nothing answered at the runner's address, or the connection dropped before a reply.
    case unreachable(String)
    /// The runner ran the method and it failed; `code` and `message` are the runner's JSON-RPC error.
    case rpc(code: Int, message: String)
    /// No reply within the time allowed. The runner may still complete the call, so a retry can
    /// repeat it.
    case timeout(method: String, seconds: Double)
    /// The runner answered with an HTTP error other than the ones above; `code` and `message` come
    /// from its error body when it has one.
    case rejected(status: Int, code: String, message: String)
    /// The reply could not be read: a bad MAC, malformed JSON or a missing field.
    case invalidResponse(String)
    /// `Action.open(app:)` failed because the phone is locked; apps open only once it is unlocked.
    case phoneLocked
    /// `Action.tap(element:)` named a number the observation does not list.
    case unknownElement(Int, listed: Int)
    /// The action is the agent loop's to handle, not the phone's (`confirm`, `say`, `done`).
    case notAPhoneAction(String)

    public var errorDescription: String? {
        switch self {
        case .notPaired:
            String(localized: "Not paired with the iCTRL runner: pair first, then approve the request on the phone.")
        case .pairingDenied(let message):
            String(localized: "Pairing was denied on the phone: \(message)")
        case .pairingBusy(let seconds, let message):
            String(localized: "Pairing is not available right now (\(message)); try again in \(seconds) s.")
        case .unauthorized(let code, let message):
            String(localized: "The runner refused the request (\(code)): \(message)")
        case .unreachable(let detail):
            String(localized: "The iCTRL runner is not reachable: \(detail)")
        case .rpc(let code, let message):
            String(localized: "The runner reported an error (\(code)): \(message)")
        case .timeout(let method, let seconds):
            String(localized: "The runner did not answer \(method) within \(String(format: "%g", seconds)) s; it may still complete it.")
        case .rejected(let status, let code, let message):
            String(localized: "The runner rejected the request with HTTP \(status) (\(code)): \(message)")
        case .invalidResponse(let detail):
            String(localized: "The runner's reply could not be read: \(detail)")
        case .phoneLocked:
            String(localized: "The phone is locked, so no app can be opened until it is unlocked.")
        case .unknownElement(let index, let listed):
            String(localized: "There is no element \(index) on screen; the last look listed \(listed).")
        case .notAPhoneAction(let action):
            String(localized: "\(action) is handled by the agent loop, not performed on the phone.")
        }
    }
}
