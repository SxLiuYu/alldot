import ActionModels
import Foundation
import StardiveProtocol
import UIKit

/// An `ActionModel` that asks the charlie bridge's vision model what to do next.
///
/// Each request posts the instruction, the steps already taken, the numbered element list and
/// (when it fits) a JPEG of the screen to `POST {base}/bridge/v2/ios/action`. The bridge answers
/// once with plain-text action lines, so every action arrives together and `.finished` comes last.
///
/// Failures are `ActionModelError`s: HTTP errors become `.http`, a missing or empty reply
/// `.badReply`, a timeout `.timedOut`, and other transport failures `.network`. Cancelling the
/// consuming task cancels the request and ends the stream with `CancellationError`. Error
/// descriptions never include the bridge token.
struct CharlieActionModel: ActionModel {
    /// The longest one request may take. The bridge's own vision model gives up after 30 s.
    static let timeout: TimeInterval = 45
    /// The bridge refuses request bodies over 1 MB, so the base64 screenshot stays below this.
    static let maxScreenshotBase64Length = 700_000
    static let conversationID = "ios-action"

    let client: CharlieClient

    var name: String { "Charlie" }

    init(client: CharlieClient) {
        self.client = client
    }

    func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        let client = client
        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for event in try await plan(for: request, client: client) {
                        try Task.checkCancellation()
                        continuation.yield(event)
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // MARK: - Request

    private func plan(for request: ModelRequest, client: CharlieClient) async throws -> [ModelEvent] {
        let started = Date()
        guard let url = client.url(["bridge", "v2", "ios", "action"]) else {
            throw ActionModelError.network(String(localized: "The Charlie base URL isn’t valid."))
        }
        var urlRequest = URLRequest(url: url, timeoutInterval: Self.timeout)
        urlRequest.httpMethod = "POST"
        client.applyHeaders(to: &urlRequest)
        urlRequest.httpBody = try JSONSerialization.data(withJSONObject: Self.body(for: request, client: client))
        try Task.checkCancellation()
        let session = client.makeSession(timeout: Self.timeout)
        defer { session.invalidateAndCancel() }
        let received: (data: Data, response: URLResponse)
        do {
            received = try await session.data(for: urlRequest)
        } catch {
            if Task.isCancelled { throw CancellationError() }
            throw Self.actionError(error, timeout: Self.timeout, token: client.token)
        }
        try Task.checkCancellation()
        let actions = try Self.actions(from: received.data, response: received.response)
        let total = Date().timeIntervalSince(started) * 1000
        var events: [ModelEvent] = actions.map { .action($0) }
        events.append(.finished(ModelTiming(firstTokenMs: total, firstActionMs: total, totalMs: total)))
        return events
    }

    static func body(for request: ModelRequest, client: CharlieClient) -> [String: Any] {
        let observation = request.observation
        let elements: [[String: Any]] = observation.elements.map { element in
            [
                "index": element.index,
                "kind": element.kind,
                "label": element.label,
                "identifier": element.identifier,
                "x": element.centerX,
                "y": element.centerY,
            ]
        }
        let history: [[String: Any]] = request.history.map { step in
            [
                "action": ActionLine.format(step.action),
                "target": step.target,
                "outcome": step.outcome,
            ]
        }
        var body: [String: Any] = [
            "instruction": request.instruction,
            "sentence_unfinished": request.sentenceUnfinished,
            "history": history,
            "screen": [
                "width": observation.width,
                "height": observation.height,
                "app_bundle_id": observation.appBundleID,
                "keyboard_visible": observation.keyboardVisible,
                "elements": elements,
            ],
            "endpoint_id": client.endpointID,
            "conversation_id": conversationID,
        ]
        if let screenshot = Screenshot.base64(from: observation.jpeg) {
            body["screenshot_base64"] = screenshot
        }
        return body
    }

    // MARK: - Reply

    private static func actions(from data: Data, response: URLResponse) throws -> [Action] {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let message = (object?["message"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard status == 200 else {
            let detail = (message?.isEmpty == false ? message : nil) ?? String(localized: "Charlie bridge returned HTTP \(status)")
            throw ActionModelError.http(status: status, message: detail)
        }
        guard let text = object?["text"] as? String, (object?["ok"] as? Bool) == true else {
            let detail = (message?.isEmpty == false ? message : nil) ?? String(localized: "Charlie bridge sent a reply that couldn’t be read.")
            throw ActionModelError.badReply(detail)
        }
        var parser = ActionLineParser()
        let actions = parser.feed(text) + parser.finish()
        guard !actions.isEmpty else { throw ActionModelError.badReply(String(localized: "Charlie returned no action")) }
        return actions
    }

    private static func actionError(_ error: Error, timeout: TimeInterval, token: String) -> Error {
        if error is CancellationError { return CancellationError() }
        guard let urlError = error as? URLError else {
            return ActionModelError.network(sanitize("\(error)", token: token))
        }
        switch urlError.code {
        case .cancelled:
            return CancellationError()
        case .timedOut:
            return ActionModelError.timedOut(seconds: timeout)
        default:
            return ActionModelError.network(sanitize(urlError.localizedDescription, token: token))
        }
    }

    /// Removes the bridge token if it ever appears in a transport error description.
    private static func sanitize(_ text: String, token: String) -> String {
        guard !token.isEmpty, text.contains(token) else { return text }
        return text.replacingOccurrences(of: token, with: "***")
    }
}

/// Turns the screen JPEG into base64 that fits the bridge's 1 MB request cap.
private enum Screenshot {
    /// Compression qualities tried before and after shrinking the image.
    private static let qualities: [CGFloat] = [0.6, 0.45, 0.3, 0.2]
    /// Longest side, in pixels, tried when quality alone is not enough.
    private static let reducedLongestSide: CGFloat = 1024

    /// Base64 of `jpeg`, recompressed when it is too large, or nil when it cannot fit.
    static func base64(from jpeg: Data?) -> String? {
        guard let jpeg, !jpeg.isEmpty else { return nil }
        let plain = jpeg.base64EncodedString()
        if plain.count <= CharlieActionModel.maxScreenshotBase64Length { return plain }
        guard let image = UIImage(data: jpeg) else { return nil }
        if let text = fit(image, longestSide: nil) { return text }
        return fit(image, longestSide: reducedLongestSide)
    }

    private static func fit(_ image: UIImage, longestSide: CGFloat?) -> String? {
        let source = longestSide.map { resized(image, longestSide: $0) } ?? image
        for quality in qualities {
            guard let data = source.jpegData(compressionQuality: quality) else { continue }
            let text = data.base64EncodedString()
            if text.count <= CharlieActionModel.maxScreenshotBase64Length { return text }
        }
        return nil
    }

    private static func resized(_ image: UIImage, longestSide: CGFloat) -> UIImage {
        let largest = max(image.size.width, image.size.height)
        guard largest > longestSide, largest > 0 else { return image }
        let scale = longestSide / largest
        let size = CGSize(width: (image.size.width * scale).rounded(), height: (image.size.height * scale).rounded())
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
    }
}
