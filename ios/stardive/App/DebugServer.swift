#if DEBUG
import Foundation
import Network
import UIKit

enum AppState {
    @MainActor static var current: String {
        switch UIApplication.shared.applicationState {
        case .active: "active"
        case .inactive: "inactive"
        case .background: "background"
        @unknown default: "unknown"
        }
    }
}

/// A loopback-only HTTP endpoint for development: a paired computer reaches it over the cable
/// (`iproxy 8201:8201`) to read session state, start or stop a session, and hand the app its
/// API keys. Debug builds only.
///
///     GET  /status                session state and the recent session log
///     GET  /look                  what the loop sees: the element list and timings
///     POST /start                 start a session (the app must be in front)
///     POST /start-without-speech  start one that recognises no speech, for scripted tests
///     POST /stop                  stop the session
///     POST /secrets               JSON object of secret name to value, stored in the Keychain
///     POST /utterance             the body is handled as if it had been spoken
///     POST /partial               the body is handled as speech still in progress
///     POST /cancel                cancel a pending risky action
@MainActor
final class DebugServer {
    static let shared = DebugServer()
    private var listener: NWListener?

    func start(port: UInt16 = 8201) {
        guard listener == nil, let port = NWEndpoint.Port(rawValue: port) else { return }
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: parameters, on: port) else { return }
        listener.newConnectionHandler = { [weak self] connection in
            Task { @MainActor in
                connection.start(queue: .main)
                self?.read(connection, buffer: Data())
            }
        }
        listener.start(queue: .main)
        self.listener = listener
    }

    /// Reads until the headers and the declared body have arrived, then answers.
    private func read(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, error in
            Task { @MainActor in
                guard let self else { return }
                var buffer = buffer
                if let data { buffer.append(data) }
                if let request = Request(buffer) {
                    await self.answer(request, on: connection)
                } else if isComplete || error != nil || buffer.count > 262_144 {
                    connection.cancel()
                } else {
                    self.read(connection, buffer: buffer)
                }
            }
        }
    }

    private func answer(_ request: Request, on connection: NWConnection) async {
        let body = await Self.route(request)
        let payload = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data("{}".utf8)
        var response = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(payload.count)\r\nConnection: close\r\n\r\n".utf8)
        response.append(payload)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }

    private static func route(_ request: Request) async -> [String: Any] {
        let session = SessionController.shared
        if (request.method, request.path) == ("GET", "/look") { return await session.look() }
        switch (request.method, request.path) {
        case ("POST", "/start"):
            await session.start()
        case ("POST", "/start-without-speech"):
            await session.start(listening: false)
        case ("POST", "/stop"):
            await session.stop()
        case ("POST", "/secrets"):
            let values = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: String] ?? [:]
            for (key, value) in values {
                guard let name = SecretStore.Name(rawValue: key), !value.isEmpty else { continue }
                SecretStore.set(value, for: name)
            }
        case ("POST", "/utterance"):
            await session.inject(utterance: String(decoding: request.body, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
        case ("POST", "/partial"):
            await session.inject(partial: String(decoding: request.body, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
        case ("POST", "/cancel"):
            await session.cancelConfirmation()
        default:
            break
        }
        return session.status()
    }

    /// A parsed HTTP request; nil until the whole body has arrived.
    private struct Request {
        let method: String
        let path: String
        let body: Data

        init?(_ data: Data) {
            guard let split = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
            let head = String(decoding: data[..<split.lowerBound], as: UTF8.self)
            let lines = head.components(separatedBy: "\r\n")
            let parts = lines.first?.split(separator: " ").map(String.init) ?? []
            guard parts.count >= 2 else { return nil }
            let length = lines.dropFirst()
                .first { $0.lowercased().hasPrefix("content-length:") }
                .flatMap { Int($0.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)) } ?? 0
            let received = data[split.upperBound...]
            guard received.count >= length else { return nil }
            method = parts[0]
            path = parts[1]
            body = Data(received.prefix(length))
        }
    }
}
#else
enum AppState {
    @MainActor static var current: String { "" }
}
#endif
