import Foundation

/// A client for the iCTRL runner: the XCUITest process on the phone that reads the screen and
/// performs touches, serving JSON-RPC over HTTP on port 8200.
///
/// Every `/rpc` call is sealed with the key from pairing (see `Envelope`) under a fresh nonce and
/// the current time, and the reply's MAC is checked before it is read. Calls are never retried: a
/// call that timed out may still have run on the phone, and repeating a tap would tap twice.
public actor RunnerClient {
    /// The key calls are sealed with; nil until paired.
    public private(set) var credentials: RunnerCredentials?

    private let address: String
    private let baseURL: URL?
    private let session: URLSession
    private var nextRequestID = 1
    /// Latest screen size, used when a tree lacks its Application root.
    private var reportedScreen: Frame?
    /// Set once the runner has said it has no `tap_points`: an iCTRL build without Stardive's
    /// addition (vendor/VENDORED.md). Taps then go through its own, slower `tap`.
    var lacksTapPoints = false

    /// - Parameters:
    ///   - host: The runner's address. The app reaches the runner on the phone's own loopback; a
    ///     Mac reaches it through a USB port forward on its loopback.
    ///   - credentials: The key from an earlier pairing, or nil to pair first.
    public init(host: String = "127.0.0.1", port: Int = 8200, credentials: RunnerCredentials?) {
        var components = URLComponents()
        components.scheme = "http"
        components.host = host
        components.port = port
        self.address = "\(host):\(port)"
        self.baseURL = components.url
        self.credentials = credentials
        let configuration = URLSessionConfiguration.ephemeral
        // The runner is on loopback or the local network, where no proxy can reach it.
        configuration.connectionProxyDictionary = [:]
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: configuration)
    }

    /// Asks the runner for a key with the plain grant (`{"client_name": …, "plain": true}`), which
    /// it accepts only over loopback. Blocks until the user taps Allow or Deny on the phone; the
    /// runner refuses on its own after 60 seconds, and this waits up to 90. The client uses the new
    /// credentials for every later call; store them to skip pairing next time.
    public func pair(clientName: String) async throws -> RunnerCredentials {
        let request: JSONValue = ["client_name": .string(clientName), "plain": true]
        let (status, body) = try await Self.post("pair", body: try JSONEncoder().encode(request), session: session,
                                                 baseURL: baseURL, address: address, method: "pair", timeout: 90)
        guard status == 200 else { throw Self.httpError(status: status, body: body) }
        guard let grant = try? JSONDecoder().decode(PairGrant.self, from: body),
              let key = Data(hexString: grant.token), key.count == 32 else {
            throw RunnerError.invalidResponse("the pairing reply carries no 32-byte key")
        }
        let granted = RunnerCredentials(key: key, clientName: grant.clientName ?? clientName)
        credentials = granted
        return granted
    }

    /// Calls one runner method and returns its result object.
    ///
    /// - Parameters:
    ///   - params: The method's parameters, as listed at `GET /schema`.
    ///   - timeout: How long to wait for the reply. The runner's guidance is at least 30 seconds,
    ///     since a cold app launch can take several.
    /// - Throws: `RunnerError.notPaired` without credentials, `.rpc` when the method fails on the
    ///   phone, and the transport errors described on `RunnerError`.
    public func call(_ method: String, _ params: [String: JSONValue] = [:],
                     timeout: TimeInterval = 30) async throws -> [String: JSONValue] {
        guard let credentials else { throw RunnerError.notPaired }
        let request = RPCRequest(method: method, params: params, id: nextRequestID)
        nextRequestID += 1
        return try await Self.exchange(request, credentials: credentials, session: session,
                                       baseURL: baseURL, address: address, timeout: timeout)
    }

    /// The application frame in points, falling back to the last size or device_info.
    func screen(root: PageNode?) async throws -> Frame {
        if let root, root.frame.width > 0, root.frame.height > 0 {
            let screen = Frame(x: 0, y: 0, width: root.frame.width, height: root.frame.height)
            reportedScreen = screen
            return screen
        }
        if let reportedScreen { return reportedScreen }
        let info = try await call("device_info")
        guard let width = info["point_width"]?.doubleValue, let height = info["point_height"]?.doubleValue,
              width > 0, height > 0 else {
            throw RunnerError.invalidResponse("device_info reported no point_width and point_height")
        }
        let screen = Frame(x: 0, y: 0, width: width, height: height)
        reportedScreen = screen
        return screen
    }

    // MARK: - Transport

    /// Seals, sends and opens one call. Not isolated to the actor, so concurrent calls (the tree
    /// and the screenshot of one observation) encrypt, wait and decrypt in parallel.
    private static func exchange(_ request: RPCRequest, credentials: RunnerCredentials, session: URLSession,
                                 baseURL: URL?, address: String, timeout: TimeInterval) async throws -> [String: JSONValue] {
        let nonce = Envelope.makeNonce()
        let sealed = Envelope.seal(try JSONEncoder().encode(request), key: credentials.key, nonce: nonce,
                                   timestamp: Int(Date().timeIntervalSince1970))
        let (status, body) = try await post("rpc", body: try JSONEncoder().encode(sealed), session: session,
                                            baseURL: baseURL, address: address, method: request.method, timeout: timeout)
        guard status == 200 else { throw httpError(status: status, body: body) }
        guard let reply = try? JSONDecoder().decode(Envelope.Reply.self, from: body) else {
            throw RunnerError.invalidResponse("\(request.method): the reply is not a sealed envelope")
        }
        let plaintext = try Envelope.open(reply, key: credentials.key, nonce: nonce)
        guard let response = try? JSONDecoder().decode(RPCResponse.self, from: plaintext) else {
            throw RunnerError.invalidResponse("\(request.method): the decrypted reply is not a JSON-RPC response")
        }
        if let error = response.error { throw RunnerError.rpc(code: error.code, message: error.message) }
        guard let result = response.result else {
            throw RunnerError.invalidResponse("\(request.method): the reply has neither a result nor an error")
        }
        return result
    }

    private static func post(_ path: String, body: Data, session: URLSession, baseURL: URL?, address: String,
                             method: String, timeout: TimeInterval) async throws -> (status: Int, body: Data) {
        guard let url = baseURL?.appendingPathComponent(path) else {
            throw RunnerError.unreachable("\(address) is not a valid host and port")
        }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw RunnerError.invalidResponse("\(method): the reply is not HTTP")
            }
            return (http.statusCode, data)
        } catch let error as URLError {
            switch error.code {
            case .timedOut: throw RunnerError.timeout(method: method, seconds: timeout)
            case .cancelled: throw CancellationError()
            default: throw RunnerError.unreachable("\(address): \(error.localizedDescription)")
            }
        }
    }

    /// The error for a reply other than HTTP 200, from the runner's `{"error": {code, message}}` body.
    static func httpError(status: Int, body: Data) -> RunnerError {
        let detail = (try? JSONDecoder().decode(ErrorReply.self, from: body))?.error
        let code = detail?.code ?? ""
        let message = detail?.message ?? String(decoding: body.prefix(300), as: UTF8.self)
        switch (status, code) {
        case (403, "pair_denied"): return .pairingDenied(message)
        case (429, _): return .pairingBusy(retryAfterSeconds: detail?.retryAfter ?? 0, message: message)
        case (401, _): return .unauthorized(code: code, message: message)
        default: return .rejected(status: status, code: code, message: message)
        }
    }
}

// MARK: - Wire shapes

private struct RPCRequest: Encodable, Sendable {
    let jsonrpc = "2.0"
    let method: String
    let params: [String: JSONValue]
    let id: Int
}

private struct RPCResponse: Decodable {
    struct Failure: Decodable {
        let code: Int
        let message: String
    }

    let result: [String: JSONValue]?
    let error: Failure?
}

private struct PairGrant: Decodable {
    let token: String
    let clientName: String?

    enum CodingKeys: String, CodingKey {
        case token
        case clientName = "client_name"
    }
}

private struct ErrorReply: Decodable {
    struct Detail: Decodable {
        let code: String?
        let message: String?
        let retryAfter: Int?

        enum CodingKeys: String, CodingKey {
            case code, message
            case retryAfter = "retry_after"
        }
    }

    let error: Detail
}
