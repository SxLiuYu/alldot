import Foundation
import StardiveProtocol

/// Asks `model` again when its reply held no action.
///
/// A fast model that sometimes answers with nothing (inkling-2-small does on about one look in
/// six) is still quicker asked twice than a slower model asked once. Only `badReply` failures
/// before the first action are retried: rate limits, timeouts and network errors go straight
/// to the caller, which may fall back to another model. The events, including `.finished`, are
/// those of the attempt that answered.
public struct RetryingActionModel: ActionModel {
    public let model: any ActionModel
    /// Extra attempts after the first.
    public let retries: Int

    public var name: String { model.name }

    public init(_ model: any ActionModel, retries: Int = 1) {
        self.model = model
        self.retries = max(0, retries)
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
        var attempt = 0
        while true {
            var emittedAction = false
            do {
                for try await event in model.actions(for: request) {
                    if case .action = event { emittedAction = true }
                    emit(event)
                }
                try Task.checkCancellation()
                return
            } catch ActionModelError.badReply(let reason) {
                guard !emittedAction, attempt < retries, !Task.isCancelled else {
                    throw ActionModelError.badReply(reason)
                }
                attempt += 1
            }
        }
    }
}
