import Foundation
import StardiveProtocol

/// Answers with `primary`, or with `secondary` when the primary fails before its first action.
///
/// Any failure before the first action falls back: rate limiting, timeouts, network and HTTP
/// errors alike. After the primary is rate limited, requests go straight to the secondary until
/// the limit window has passed: the `Retry-After` the endpoint gave, or `rateLimitWindow` when it
/// gave none. If the primary fails after emitting actions, its error propagates, because those
/// actions may already have run. Cancellation never falls back. The events, including
/// `.finished`, are those of whichever model answered.
public struct FallbackActionModel: ActionModel {
    public let primary: any ActionModel
    public let secondary: any ActionModel
    /// Seconds to keep using the secondary after a rate limit that came without `Retry-After`.
    public let rateLimitWindow: TimeInterval
    private let limit = RateLimit()
    private let now: @Sendable () -> Date

    public var name: String { "\(primary.name) or \(secondary.name)" }

    public init(primary: any ActionModel, secondary: any ActionModel, rateLimitWindow: TimeInterval = 60) {
        self.init(primary: primary, secondary: secondary, rateLimitWindow: rateLimitWindow, now: { Date() })
    }

    /// Reads the time from `now`; tests pass a fake clock.
    init(primary: any ActionModel, secondary: any ActionModel, rateLimitWindow: TimeInterval, now: @escaping @Sendable () -> Date) {
        self.primary = primary
        self.secondary = secondary
        self.rateLimitWindow = rateLimitWindow
        self.now = now
    }

    public func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    try await run(request) { continuation.yield($0) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func run(_ request: ModelRequest, emit: (ModelEvent) -> Void) async throws {
        if await limit.isActive(at: now()) {
            try await forward(secondary.actions(for: request), emit: emit)
            return
        }
        var emittedAction = false
        do {
            for try await event in primary.actions(for: request) {
                if case .action = event { emittedAction = true }
                emit(event)
            }
            try Task.checkCancellation()
        } catch {
            guard !emittedAction, !(error is CancellationError), !Task.isCancelled else { throw error }
            if case ActionModelError.rateLimited(let retryAfter, _) = error {
                await limit.activate(until: now().addingTimeInterval(retryAfter ?? rateLimitWindow))
            }
            try await forward(secondary.actions(for: request), emit: emit)
        }
    }

    private func forward(_ events: AsyncThrowingStream<ModelEvent, Error>, emit: (ModelEvent) -> Void) async throws {
        for try await event in events { emit(event) }
        try Task.checkCancellation()
    }
}

/// When the primary's rate limit ends, shared by copies of a `FallbackActionModel`.
private actor RateLimit {
    private var until: Date?

    func isActive(at now: Date) -> Bool {
        guard let until else { return false }
        return now < until
    }

    func activate(until end: Date) {
        until = max(until ?? end, end)
    }
}
