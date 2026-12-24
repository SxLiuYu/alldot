import Foundation
import StardiveProtocol

/// An `ActionModel` backed by an OpenAI-compatible streaming chat-completions endpoint.
///
/// Each request sends `ActionPrompt.system(coordinates:)` and one user message holding
/// `ActionPrompt.userText(for:coordinates:)` and, when enabled, the screenshot as a JPEG data URL.
/// Actions are emitted as soon as their lines arrive, with point taps converted to screen points;
/// `.finished` comes last. A reply without any action fails with `ActionModelError.badReply`,
/// since an empty answer would only make the caller ask again.
///
/// Failures are `ActionModelError`s, with two exceptions: cancelling the consuming task cancels
/// the HTTP request and ends the stream with `CancellationError`, and an extra body value JSON
/// cannot hold, such as NaN, fails with its `EncodingError`.
///
/// Create one instance per endpoint and keep it: requests share its URL session, so later
/// requests reuse the warm connection.
public struct ChatCompletionsActionModel: ActionModel {
    public struct Configuration: Sendable {
        /// The chat-completions URL, such as https://api.cerebras.ai/v1/chat/completions.
        public var endpoint: URL
        /// Sent as a bearer token. Never included in descriptions of the configuration.
        public var apiKey: String
        /// The model id sent in the request body.
        public var model: String
        /// The name for logs; see `ActionModel.name`.
        public var name: String
        /// Added to the request body, such as `["max_tokens": 2000]`. A key here replaces the
        /// default of the same name.
        public var extraBody: [String: JSONValue]
        /// The longest the whole reply may take, in seconds.
        public var timeout: TimeInterval
        /// Whether the screenshot is sent. Without it the model decides from the element list.
        public var sendsScreenshot: Bool
        /// The space the model is shown positions in and writes `tap_xy` in. Emitted point taps
        /// are always in screen points.
        public var coordinates: ModelCoordinates

        public init(
            endpoint: URL,
            apiKey: String,
            model: String,
            name: String? = nil,
            extraBody: [String: JSONValue] = [:],
            timeout: TimeInterval = 30,
            sendsScreenshot: Bool = true,
            coordinates: ModelCoordinates = .points
        ) {
            self.endpoint = endpoint
            self.apiKey = apiKey
            self.model = model
            self.name = name ?? model
            self.extraBody = extraBody
            self.timeout = timeout
            self.sendsScreenshot = sendsScreenshot
            self.coordinates = coordinates
        }
    }

    public let configuration: Configuration
    private let session: URLSession

    public var name: String { configuration.name }

    public init(_ configuration: Configuration) {
        let sessionConfiguration = URLSessionConfiguration.ephemeral
        sessionConfiguration.timeoutIntervalForRequest = configuration.timeout
        sessionConfiguration.timeoutIntervalForResource = configuration.timeout
        self.init(configuration, session: URLSession(configuration: sessionConfiguration))
    }

    /// Uses `session` for requests; tests pass one with a stub protocol.
    init(_ configuration: Configuration, session: URLSession) {
        self.configuration = configuration
        self.session = session
    }

    public func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        let urlRequest: URLRequest
        do {
            urlRequest = try makeURLRequest(for: request)
        } catch {
            return AsyncThrowingStream { $0.finish(throwing: error) }
        }
        let session = session
        let configuration = configuration
        let screen = (width: request.observation.width, height: request.observation.height)
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await Self.stream(urlRequest, session: session) { event in
                        if case .action(let action) = event {
                            continuation.yield(.action(configuration.coordinates.toScreen(action, width: screen.width, height: screen.height)))
                        } else {
                            continuation.yield(event)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.describe(error, configuration: configuration))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - Request

    /// The HTTP request for `request`: a streaming POST with the system prompt, one user message
    /// and the extra body parameters.
    func makeURLRequest(for request: ModelRequest) throws -> URLRequest {
        let text = ActionPrompt.userText(for: request, coordinates: configuration.coordinates)
        let userContent: JSONValue
        if configuration.sendsScreenshot, let jpeg = request.observation.jpeg {
            userContent = [
                ["type": "text", "text": .string(text)],
                ["type": "image_url", "image_url": ["url": .string("data:image/jpeg;base64," + jpeg.base64EncodedString())]],
            ]
        } else {
            userContent = .string(text)
        }
        var body: [String: JSONValue] = [
            "model": .string(configuration.model),
            "stream": true,
            "messages": [
                ["role": "system", "content": .string(ActionPrompt.system(coordinates: configuration.coordinates))],
                ["role": "user", "content": userContent],
            ],
        ]
        body.merge(configuration.extraBody) { _, extra in extra }

        var urlRequest = URLRequest(url: configuration.endpoint, timeoutInterval: configuration.timeout)
        urlRequest.httpMethod = "POST"
        urlRequest.setValue("Bearer \(configuration.apiKey)", forHTTPHeaderField: "Authorization")
        urlRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        urlRequest.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        urlRequest.httpBody = try JSONEncoder().encode(JSONValue.object(body))
        return urlRequest
    }

    // MARK: - Response

    private static func stream(_ urlRequest: URLRequest, session: URLSession, emit: (ModelEvent) -> Void) async throws {
        let start = ContinuousClock.now
        let (bytes, response) = try await session.bytes(for: urlRequest)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw await httpError(http, body: bytes)
        }
        try await readEvents(from: bytes, startedAt: start, emit: emit)
    }

    /// Reads an SSE chat-completions stream into events: each action as its line completes,
    /// then `.finished` with times measured from `start`.
    static func readEvents<Bytes: AsyncSequence>(
        from bytes: Bytes,
        startedAt start: ContinuousClock.Instant,
        emit: (ModelEvent) -> Void
    ) async throws where Bytes.Element == UInt8 {
        var decoder = ServerSentEventDecoder()
        var reply = ChatCompletionsReply()
        for try await byte in bytes {
            guard let payload = decoder.push(byte) else { continue }
            for action in try reply.receive(payload, at: .now - start) { emit(.action(action)) }
            if reply.isComplete { break }
        }
        try Task.checkCancellation()
        let (actions, timing) = try reply.finish(at: .now - start)
        for action in actions { emit(.action(action)) }
        emit(.finished(timing))
    }

    /// The error for a non-success response, with the server's message from a JSON error body
    /// (`{"error": {"message": ...}}` or `{"message": ...}`) or else its text.
    static func httpError<Bytes: AsyncSequence>(_ response: HTTPURLResponse, body: Bytes) async -> ActionModelError
    where Bytes.Element == UInt8 {
        var data = Data()
        do {
            for try await byte in body {
                data.append(byte)
                if data.count >= 8192 { break }
            }
        } catch {
            // The status alone still says what went wrong.
        }
        let message = serverMessage(in: data) ?? HTTPURLResponse.localizedString(forStatusCode: response.statusCode)
        guard response.statusCode == 429 else { return .http(status: response.statusCode, message: message) }
        let retryAfter = response.value(forHTTPHeaderField: "Retry-After").flatMap { TimeInterval($0.trimmingCharacters(in: .whitespaces)) }
        return .rateLimited(retryAfter: retryAfter, message: message)
    }

    private static func serverMessage(in data: Data) -> String? {
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let error = json["error"] as? [String: Any], let message = error["message"] as? String { return message }
            if let message = (json["message"] ?? json["error"] ?? json["detail"]) as? String { return message }
        }
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(500))
    }

    /// Maps a failure to `ActionModelError` or `CancellationError`, and removes the API key, its
    /// first 8 or its last 4 characters from messages, since servers echo masked keys.
    private static func describe(_ error: Error, configuration: Configuration) -> Error {
        let described: ActionModelError
        switch error {
        case is CancellationError:
            return error
        case let error as ActionModelError:
            described = error
        case let error as URLError where error.code == .cancelled:
            return CancellationError()
        case let error as URLError where error.code == .timedOut:
            return ActionModelError.timedOut(seconds: configuration.timeout)
        case let error as URLError:
            described = .network(error.localizedDescription)
        default:
            described = .network(String(describing: error))
        }
        return redactingKey(configuration.apiKey, in: described)
    }

    private static func redactingKey(_ key: String, in error: ActionModelError) -> ActionModelError {
        func redact(_ text: String) -> String {
            guard !key.isEmpty else { return text }
            guard key.count >= 12 else { return text.replacingOccurrences(of: key, with: "[key]") }
            return [key, String(key.prefix(8)), String(key.suffix(4))].reduce(text) {
                $0.replacingOccurrences(of: $1, with: "[key]")
            }
        }
        switch error {
        case .rateLimited(let retryAfter, let message): return .rateLimited(retryAfter: retryAfter, message: redact(message))
        case .http(let status, let message): return .http(status: status, message: redact(message))
        case .network(let reason): return .network(redact(reason))
        case .badReply(let reason): return .badReply(redact(reason))
        case .timedOut: return error
        }
    }
}

extension ChatCompletionsActionModel.Configuration: CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    public var description: String {
        "\(name) (\(model) at \(endpoint.absoluteString), timeout \(timeout) s, screenshot \(sendsScreenshot ? "on" : "off"), \(coordinates), extra \(extraBody.keys.sorted()))"
    }

    public var debugDescription: String { description }

    public var customMirror: Mirror { Mirror(self, children: ["description": description]) }
}
