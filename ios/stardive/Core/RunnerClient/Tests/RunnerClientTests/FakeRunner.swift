import CryptoKit
import Foundation
import Network
@testable import RunnerClient

/// A stand-in for the iCTRL runner on a loopback port.
///
/// Each `POST /rpc` is checked and opened the way the runner's `SecureEnvelope` and `AuthManager`
/// do it (token id, ±120 s timestamp, tag, a nonce never seen before), recorded, and answered
/// with a reply sealed under the request's nonce. A request that fails those checks gets the
/// runner's 401 in the clear. `POST /pair` is answered by `pairing`.
final class FakeRunner: @unchecked Sendable {
    struct Call: Equatable, CustomStringConvertible {
        var method: String
        var params: [String: JSONValue]

        init(_ method: String, _ params: [String: JSONValue] = [:]) {
            self.method = method
            self.params = params
        }

        var description: String { "\(method) \(params)" }
    }

    enum Answer {
        case result([String: JSONValue])
        case rpcError(code: Int, message: String)
        /// An HTTP error in the clear, as the runner sends auth failures.
        case http(status: Int, body: String)
        /// No reply at all.
        case silence
    }

    /// The key the runner granted, made up for the tests; `client()` seals with it.
    static let key = Data((0..<32).map { UInt8($0 * 7 % 256) })
    var key: Data { Self.key }
    private(set) var port = 0

    private let listener: NWListener
    private let queue = DispatchQueue(label: "FakeRunner")
    private let lock = NSLock()
    private var recordedCalls: [Call] = []
    private var recordedPairings: [JSONValue] = []
    private var seenNonces: Set<Data> = []
    private var connections: [NWConnection] = []
    private let answer: @Sendable (Call) -> Answer
    private let pairing: @Sendable (JSONValue) -> (status: Int, body: String)

    /// The calls opened so far, in the order they arrived.
    var calls: [Call] { lock.withLock { recordedCalls } }
    /// The bodies of the `/pair` requests so far.
    var pairings: [JSONValue] { lock.withLock { recordedPairings } }

    init(pairing: @escaping @Sendable (JSONValue) -> (status: Int, body: String) = { _ in (404, "Not Found") },
         answer: @escaping @Sendable (Call) -> Answer) async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        listener = try NWListener(using: parameters)
        self.answer = answer
        self.pairing = pairing
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        let listener = listener
        port = try await withCheckedThrowingContinuation { continuation in
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    listener.stateUpdateHandler = nil
                    continuation.resume(returning: Int(listener.port?.rawValue ?? 0))
                case .failed(let error):
                    listener.stateUpdateHandler = nil
                    continuation.resume(throwing: error)
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    /// A client for this runner, holding the key it granted.
    func client() -> RunnerClient {
        RunnerClient(port: port, credentials: RunnerCredentials(key: key, clientName: "tests"))
    }

    func stop() {
        listener.cancel()
        lock.withLock { connections }.forEach { $0.cancel() }
    }

    // MARK: - HTTP

    private func accept(_ connection: NWConnection) {
        lock.withLock { connections.append(connection) }
        connection.start(queue: queue)
        receive(on: connection, buffer: Data())
    }

    private func receive(on connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            let buffer = buffer + (data ?? Data())
            if let (path, body) = Self.request(in: buffer) {
                self.respond(path: path, body: body, on: connection)
            } else if error == nil, !isComplete {
                self.receive(on: connection, buffer: buffer)
            }
        }
    }

    /// The path and body of a complete HTTP request; nil while bytes are still missing.
    private static func request(in buffer: Data) -> (path: String, body: Data)? {
        guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
        let length = head.dropFirst().compactMap { line -> Int? in
            let parts = line.split(separator: ":", maxSplits: 1)
            guard parts.count == 2, parts[0].lowercased() == "content-length" else { return nil }
            return Int(parts[1].trimmingCharacters(in: .whitespaces))
        }.first ?? 0
        let body = buffer[end.upperBound...]
        guard body.count >= length, let requestLine = head.first else { return nil }
        let path = requestLine.split(separator: " ").dropFirst().first.map(String.init) ?? ""
        return (path, Data(body.prefix(length)))
    }

    private func respond(path: String, body: Data, on connection: NWConnection) {
        switch path {
        case "/pair":
            let request = (try? JSONDecoder().decode(JSONValue.self, from: body)) ?? .null
            lock.withLock { recordedPairings.append(request) }
            let (status, reply) = pairing(request)
            send(status, Data(reply.utf8), on: connection)
        case "/rpc":
            guard let (call, id, nonce) = open(body) else {
                return send(401, Data(#"{"error":{"code":"auth_failed","message":"fake runner refused the envelope"}}"#.utf8),
                            on: connection)
            }
            lock.withLock { recordedCalls.append(call) }
            switch answer(call) {
            case .result(let result):
                send(200, seal(["jsonrpc": "2.0", "result": .object(result), "id": id], nonce: nonce), on: connection)
            case .rpcError(let code, let message):
                let error: JSONValue = ["code": .number(Double(code)), "message": .string(message)]
                send(200, seal(["jsonrpc": "2.0", "error": error, "id": id], nonce: nonce), on: connection)
            case .http(let status, let reply):
                send(status, Data(reply.utf8), on: connection)
            case .silence:
                break
            }
        default:
            send(404, Data("Not Found".utf8), on: connection)
        }
    }

    private func send(_ status: Int, _ body: Data, on connection: NWConnection) {
        let head = "HTTP/1.1 \(status) Status\r\nContent-Type: application/json\r\n"
            + "Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8) + body, completion: .contentProcessed { _ in connection.cancel() })
    }

    // MARK: - Envelope, server side

    /// The call inside a sealed request, its JSON-RPC id and nonce; nil when the runner would refuse it.
    private func open(_ body: Data) -> (Call, JSONValue, Data)? {
        guard let envelope = try? JSONDecoder().decode(JSONValue.self, from: body),
              envelope["v"]?.doubleValue == 1,
              let tok = envelope["tok"]?.stringValue, tok == Envelope.tokenID(for: key),
              let ts = envelope["ts"]?.doubleValue, abs(ts - Date().timeIntervalSince1970) <= 120,
              let nonce = envelope["nonce"]?.stringValue.flatMap({ Data(hexString: $0) }), nonce.count == 16,
              let ciphertext = envelope["ct"]?.stringValue.flatMap({ Data(base64Encoded: $0) }),
              let tag = envelope["tag"]?.stringValue.flatMap({ Data(hexString: $0) }) else { return nil }
        let signed = Data("v1".utf8) + Data(hexString: tok)! + withUnsafeBytes(of: UInt64(ts).bigEndian) { Data($0) }
            + nonce + ciphertext
        guard hmac(macKey(nonce), signed) == tag,
              lock.withLock({ seenNonces.insert(nonce).inserted }) else { return nil }
        let plaintext = Envelope.keystreamXOR(key: hmac(key, Data("ictrl-v1|enc-req".utf8) + nonce), nonce: nonce,
                                              data: ciphertext)
        guard let request = try? JSONDecoder().decode(JSONValue.self, from: plaintext),
              request["jsonrpc"]?.stringValue == "2.0", let method = request["method"]?.stringValue,
              case .object(let params)? = request["params"] else { return nil }
        return (Call(method, params), request["id"] ?? .null, nonce)
    }

    private func seal(_ reply: JSONValue, nonce: Data) -> Data {
        let json = try! JSONEncoder().encode(reply)
        let ciphertext = Envelope.keystreamXOR(key: hmac(key, Data("ictrl-v1|enc-resp".utf8) + nonce), nonce: nonce,
                                               data: json)
        let tag = hmac(macKey(nonce), Data("resp".utf8) + nonce + ciphertext)
        let envelope: JSONValue = ["v": 1, "nonce": .string(nonce.hexString),
                                   "ct": .string(ciphertext.base64EncodedString()), "tag": .string(tag.hexString)]
        return try! JSONEncoder().encode(envelope)
    }

    private func macKey(_ nonce: Data) -> Data {
        hmac(key, Data("ictrl-v1|mac".utf8) + nonce)
    }

    private func hmac(_ key: Data, _ message: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: key)))
    }
}
