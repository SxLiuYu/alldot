import Foundation

/// The loop's source of time, so tests can run countdowns and pauses without waiting.
public protocol AgentClock: Sendable {
    func now() -> Date

    /// Suspends for `seconds`. Throws `CancellationError` if the task is cancelled first.
    func sleep(seconds: TimeInterval) async throws
}

/// Real time.
public struct SystemClock: AgentClock {
    public init() {}

    public func now() -> Date { Date() }

    public func sleep(seconds: TimeInterval) async throws {
        try await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    }
}
