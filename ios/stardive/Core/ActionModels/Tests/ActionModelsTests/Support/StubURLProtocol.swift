import Foundation

/// Answers every request of a stub session with a scripted reply. Tests run one at a time, so
/// the script is shared state behind a lock.
final class StubURLProtocol: URLProtocol {
    struct Reply {
        var status = 200
        /// Without a content type, URLSession holds the response back to sniff the body.
        var headers = ["Content-Type": "text/event-stream"]
        var chunks: [Data] = []
        /// Whether the body ends after the chunks; when false the request stays open.
        var finishes = true
        /// Fails the request instead of answering.
        var error: URLError?
    }

    private static let lock = NSLock()
    private static var reply = Reply()
    private static var onStop: (() -> Void)?

    static func script(_ reply: Reply, onStop: (() -> Void)? = nil) {
        lock.withLock {
            self.reply = reply
            self.onStop = onStop
        }
    }

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let reply = Self.lock.withLock { Self.reply }
        if let error = reply.error {
            client?.urlProtocol(self, didFailWithError: error)
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for chunk in reply.chunks { client?.urlProtocol(self, didLoad: chunk) }
        if reply.finishes { client?.urlProtocolDidFinishLoading(self) }
    }

    override func stopLoading() {
        Self.lock.withLock { Self.onStop }?()
    }
}
