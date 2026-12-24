import ActionModels
import Foundation
import StardiveProtocol

/// An in-memory record of what the app's sessions did since it launched, read through the
/// debug endpoint. Times are seconds since launch.
final class SessionLog: @unchecked Sendable {
    private let lock = NSLock()
    private var lines: [String] = []
    private var taps: [String] = []
    private let limit = 400
    private let started = Date()

    func add(_ line: String) {
        let stamp = String(format: "%7.2f", Date().timeIntervalSince(started))
        lock.lock()
        lines.append("\(stamp)  \(line)")
        if lines.count > limit { lines.removeFirst(lines.count - limit) }
        lock.unlock()
    }

    var recent: [String] {
        lock.lock(); defer { lock.unlock() }
        return lines
    }

    var recentTaps: [String] {
        lock.withLock { Array(taps.reversed()) }
    }

    func clearTaps() {
        lock.withLock { taps.removeAll() }
    }

    /// Keep this separate from the debug log: that log can contain transcripts and typed text.
    func recordTap(_ action: Action, on screen: Observation) {
        let x: Double, y: Double, target: String
        switch action {
        case .tap(let index):
            guard let element = screen.element(index), element.kind != "Key" else { return }
            x = element.centerX
            y = element.centerY
            let names = ["compose post", "new post", "add", "post", "send", "cancel", "done", "back", "search"]
            let name = names.contains(element.label.lowercased()) ? element.label : element.kind
            target = "\(name) #\(index)"
        case .tapPoint(let px, let py):
            guard !screen.keyboardVisible, !screen.elements.contains(where: { $0.kind == "Key" }) else { return }
            x = px
            y = py
            target = String(localized: "Point")
        default:
            return
        }
        let age = max(0, Date().timeIntervalSince(screen.capturedAt))
        let ageText = String(format: "%.1f", age) + String(localized: " s old")
        let line = String(format: "%@  ·  %.0f, %.0f  ·  %@", target, x, y, ageText)
        lock.withLock {
            taps.append(line)
            if taps.count > 20 { taps.removeFirst() }
        }
    }
}

/// Records each call to `model`: how long it took and what it returned, or why it failed.
struct LoggedActionModel: ActionModel {
    let model: any ActionModel
    let log: SessionLog

    var name: String { model.name }

    func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        let name = name
        let started = Date()
        let heard = request.sentenceUnfinished ? ", mid-sentence" : ""
        let size = "\(request.observation.elements.count) elements, \((request.observation.jpeg?.count ?? 0) / 1024) KB image\(heard)"
        return AsyncThrowingStream { continuation in
            let task = Task {
                var actions = 0
                var lines: [String] = []
                do {
                    for try await event in model.actions(for: request) {
                        switch event {
                        case .action(let action):
                            actions += 1
                            lines.append(ActionLine.format(action))
                        case .finished(let timing):
                            log.add("\(name): \(actions) actions, first token \(Int(timing.firstTokenMs)) ms, first action \(Int(timing.firstActionMs)) ms, total \(Int(timing.totalMs)) ms (\(size)): \(lines.joined(separator: " | "))")
                        }
                        continuation.yield(event)
                    }
                    continuation.finish()
                } catch {
                    let seconds = String(format: "%.2f", Date().timeIntervalSince(started))
                    let reason = (error as? LocalizedError)?.errorDescription ?? "\(error)"
                    log.add("\(name) failed after \(seconds) s with \(actions) actions: \(reason) (\(size))")
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Records how long each request to the phone took.
struct LoggedPhone: PhoneControl {
    let phone: any PhoneControl
    let log: SessionLog

    func observe(includeImage: Bool) async throws -> Observation {
        try await timed({ "look\(includeImage ? "" : ", elements only") (\($0.elements.count) elements)" }) {
            try await phone.observe(includeImage: includeImage)
        }
    }

    func perform(_ action: Action, decidedFrom observation: Observation) async throws {
        log.recordTap(action, on: observation)
        try await timed({ ActionLine.format(action) }) { try await phone.perform(action, decidedFrom: observation) }
    }

    func perform(taps: [Action], decidedFrom observation: Observation) async throws {
        for tap in taps { log.recordTap(tap, on: observation) }
        try await timed({ "\(taps.count) taps together" }) { try await phone.perform(taps: taps, decidedFrom: observation) }
    }

    private func timed<T>(_ what: (T) -> String, _ request: () async throws -> T) async throws -> T {
        let began = Date()
        func milliseconds() -> Int { Int(Date().timeIntervalSince(began) * 1000) }
        do {
            let result = try await request()
            log.add("  phone: \(what(result)) took \(milliseconds()) ms")
            return result
        } catch {
            log.add("  phone: a request failed after \(milliseconds()) ms: \(error)")
            throw error
        }
    }
}
