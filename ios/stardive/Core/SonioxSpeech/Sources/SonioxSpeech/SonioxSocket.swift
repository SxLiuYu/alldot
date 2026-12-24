import Foundation

enum SonioxSocketMessage: Equatable, Sendable {
    case text(String)
    case binary(Data)
}

/// Why a socket stopped working.
struct SonioxSocketError: Error, CustomStringConvertible {
    /// The HTTP status when the server refused the WebSocket handshake.
    var httpStatus: Int?
    var description: String
}

/// One WebSocket connection to Soniox. Tests substitute a scripted one.
protocol SonioxSocket: AnyObject, Sendable {
    /// Queues a message. Messages go out in the order of calls, including while the handshake is
    /// still in progress; a failure to send surfaces from `receive()`.
    func send(_ message: SonioxSocketMessage)
    /// The next message from the server. Throws `SonioxSocketError` once the connection has ended.
    func receive() async throws -> SonioxSocketMessage
    /// Closes the connection; a pending `receive()` throws.
    func close()
}

/// A `SonioxSocket` on `URLSessionWebSocketTask`, connecting as soon as it is made.
final class URLSessionSonioxSocket: SonioxSocket {
    private let session: URLSession
    private let task: URLSessionWebSocketTask

    init(request: URLRequest) {
        let configuration = URLSessionConfiguration.ephemeral
        // Bounds the handshake. Soniox answers a ping every few seconds, so an open socket is never
        // idle this long.
        configuration.timeoutIntervalForRequest = 10
        session = URLSession(configuration: configuration)
        task = session.webSocketTask(with: request)
        task.resume()
    }

    func send(_ message: SonioxSocketMessage) {
        let outgoing: URLSessionWebSocketTask.Message = switch message {
        case let .text(text): .string(text)
        case let .binary(data): .data(data)
        }
        task.send(outgoing) { [task] error in
            // A message that cannot be sent leaves a gap in the stream; ending the connection makes
            // the pending receive fail, so the stream is replaced and its audio resent.
            if error != nil { task.cancel(with: .goingAway, reason: nil) }
        }
    }

    func receive() async throws -> SonioxSocketMessage {
        do {
            switch try await task.receive() {
            case let .string(text): return .text(text)
            case let .data(data): return .binary(data)
            @unknown default: return .binary(Data())
            }
        } catch {
            let status = (task.response as? HTTPURLResponse)?.statusCode
            throw SonioxSocketError(httpStatus: status == 101 ? nil : status, description: error.localizedDescription)
        }
    }

    func close() {
        task.cancel(with: .normalClosure, reason: nil)
        session.finishTasksAndInvalidate()
    }
}
