import Foundation
import XCTest
import StardiveProtocol
@testable import AgentLoop

/// Waits, without a fixed delay, for something another task is about to make true. Fails the
/// test after five real seconds so a broken loop cannot hang the suite.
func eventually(
    _ what: String,
    file: StaticString = #filePath,
    line: UInt = #line,
    _ condition: @Sendable () -> Bool
) async {
    let deadline = Date().addingTimeInterval(5)
    while !condition() {
        guard Date() < deadline else {
            XCTFail("Timed out waiting for \(what)", file: file, line: line)
            return
        }
        try? await Task.sleep(nanoseconds: 200_000)
    }
}

/// A thread-safe list that tests read while fakes append to it.
final class Log<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Value] = []

    var values: [Value] { lock.withLock { stored } }
    var count: Int { values.count }

    func append(_ value: Value) {
        lock.withLock { stored.append(value) }
    }
}

/// Something a fake waits at until the test opens it.
final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var isOpen = false

    func open() {
        lock.withLock { isOpen = true }
    }

    /// Returns true once opened, or false if the waiting task is cancelled first.
    func opened(honouringCancellation: Bool = true) async -> Bool {
        while !lock.withLock({ isOpen }) {
            if honouringCancellation, Task.isCancelled { return false }
            try? await Task.sleep(nanoseconds: 200_000)
        }
        return true
    }
}

struct FakeFailure: Error, LocalizedError {
    let errorDescription: String?

    init(_ text: String) {
        errorDescription = text
    }
}

/// Virtual time. By default a sleep returns at once and moves the time forward by its length.
/// With `manual: true` a sleep waits until the test calls `advance(by:)` past its deadline.
final class TestClock: AgentClock, @unchecked Sendable {
    private let lock = NSLock()
    private var time = Date(timeIntervalSince1970: 1_800_000_000)
    private let isManual: Bool
    private var sleepers: [UUID: (deadline: Date, wake: CheckedContinuation<Void, Error>)] = [:]

    init(manual: Bool = false) {
        isManual = manual
    }

    func now() -> Date { lock.withLock { time } }

    var sleeperCount: Int { lock.withLock { sleepers.count } }

    func sleep(seconds: TimeInterval) async throws {
        guard isManual else {
            lock.withLock { time += seconds }
            await Task.yield()
            try Task.checkCancellation()
            return
        }
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (wake: CheckedContinuation<Void, Error>) in
                let alreadyCancelled = lock.withLock { () -> Bool in
                    if Task.isCancelled { return true }
                    sleepers[id] = (time.addingTimeInterval(seconds), wake)
                    return false
                }
                if alreadyCancelled { wake.resume(throwing: CancellationError()) }
            }
        } onCancel: {
            lock.withLock { sleepers.removeValue(forKey: id) }?.wake.resume(throwing: CancellationError())
        }
    }

    /// Moves time forward and wakes every sleeper whose deadline has passed.
    func advance(by seconds: TimeInterval) {
        let due = lock.withLock { () -> [CheckedContinuation<Void, Error>] in
            time += seconds
            let ids = sleepers.filter { $0.value.deadline <= time }.keys
            return ids.compactMap { sleepers.removeValue(forKey: $0)?.wake }
        }
        due.forEach { $0.resume() }
    }

    /// Waits until a task is sleeping, then moves time forward by `seconds`.
    func advanceSleeper(by seconds: TimeInterval, file: StaticString = #filePath, line: UInt = #line) async {
        await eventually("a task to sleep", file: file, line: line) { self.sleeperCount > 0 }
        advance(by: seconds)
    }
}

/// A clock whose sleeps end only when the test opens `gate`, and then end normally even if the
/// sleeping task was cancelled meanwhile: the case of a cancellation that arrives just as a
/// sleep finishes.
final class LateWakingClock: AgentClock, @unchecked Sendable {
    let gate = Gate()

    func now() -> Date { Date(timeIntervalSince1970: 1_800_000_000) }

    func sleep(seconds: TimeInterval) async throws {
        _ = await gate.opened(honouringCancellation: false)
    }
}

/// A phone that shows scripted screens and records what was done to it.
final class FakePhone: PhoneControl, @unchecked Sendable {
    private let lock = NSLock()
    private let captureClock: (any AgentClock)?
    private var current: Observation
    private var queuedElements: [[ScreenElement]] = []
    private var reaction: (@Sendable (Action) -> Observation?)?
    private var gate: Gate?
    private var gateHonoursCancellation = false
    private var nextPerformFailure: String?
    private var nextObserveFailure: String?
    private var clock: TestClock?
    private var performSeconds: TimeInterval = 0
    private var observeGate: Gate?
    private var requestsInFlight = 0
    private var mostRequestsInFlight = 0

    /// Actions whose `perform` was entered, in order.
    let started = Log<Action>()
    /// Actions whose `perform` returned normally, in order.
    let performed = Log<Action>()
    /// The observation passed with each performed action.
    let decidedFrom = Log<Observation>()
    /// The `includeImage` flag of each `observe`.
    let looks = Log<Bool>()
    /// The taps of each `perform(taps:)` request.
    let sentTogether = Log<[Action]>()

    init(screen: Observation, captureClock: (any AgentClock)? = nil) {
        current = screen
        self.captureClock = captureClock
    }

    var screen: Observation {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }

    /// Element lists the next observations return, one each, before `screen` shows again.
    func queue(elements: [[ScreenElement]]) {
        lock.withLock { queuedElements = elements }
    }

    /// Chooses the screen shown after an action; nil leaves it as it is.
    func react(_ reaction: @escaping @Sendable (Action) -> Observation?) {
        lock.withLock { self.reaction = reaction }
    }

    /// Makes every `perform` wait at `gate`. With `honouringCancellation`, a cancelled perform
    /// throws without having acted, as a dropped request would.
    func holdPerforms(at gate: Gate, honouringCancellation: Bool = false) {
        lock.withLock {
            self.gate = gate
            gateHonoursCancellation = honouringCancellation
        }
    }

    /// Makes every `observe` wait at `gate`.
    func holdObserves(at gate: Gate) {
        lock.withLock { observeGate = gate }
    }

    /// The most requests (`observe` or `perform`) that were ever in flight at once.
    var busiest: Int { lock.withLock { mostRequestsInFlight } }

    private func beginRequest() {
        lock.withLock {
            requestsInFlight += 1
            mostRequestsInFlight = max(mostRequestsInFlight, requestsInFlight)
        }
    }

    private func endRequest() {
        lock.withLock { requestsInFlight -= 1 }
    }

    func failNextPerform(_ text: String) {
        lock.withLock { nextPerformFailure = text }
    }

    func failNextObserve(_ text: String) {
        lock.withLock { nextObserveFailure = text }
    }

    /// Makes each `perform` take `seconds` of virtual time.
    func spend(_ seconds: TimeInterval, perPerformOn clock: TestClock) {
        lock.withLock {
            self.clock = clock
            performSeconds = seconds
        }
    }

    func observe(includeImage: Bool) async throws -> Observation {
        let capturedAt = captureClock?.now()
        beginRequest()
        defer { endRequest() }
        looks.append(includeImage)
        if let gate = lock.withLock({ observeGate }) { _ = await gate.opened(honouringCancellation: false) }
        let (failure, elements, screen) = lock.withLock { () -> (String?, [ScreenElement]?, Observation) in
            defer { nextObserveFailure = nil }
            return (nextObserveFailure, queuedElements.isEmpty ? nil : queuedElements.removeFirst(), current)
        }
        if let failure { throw FakeFailure(failure) }
        var observation = screen
        if let capturedAt { observation.capturedAt = capturedAt }
        if let elements { observation.elements = elements }
        observation.jpeg = includeImage ? Data([0xFF, 0xD8]) : nil
        return observation
    }

    func perform(_ action: Action, decidedFrom observation: Observation) async throws {
        beginRequest()
        defer { endRequest() }
        started.append(action)
        let (gate, honoursCancellation, failure) = lock.withLock { () -> (Gate?, Bool, String?) in
            defer { nextPerformFailure = nil }
            return (self.gate, gateHonoursCancellation, nextPerformFailure)
        }
        if let gate, await !gate.opened(honouringCancellation: honoursCancellation) {
            throw CancellationError()
        }
        if let failure { throw FakeFailure(failure) }
        let (clock, seconds) = lock.withLock { (self.clock, performSeconds) }
        clock?.advance(by: seconds)
        performed.append(action)
        decidedFrom.append(observation)
        let next = lock.withLock { reaction }?(action)
        if let next { screen = next }
    }
}

extension FakePhone {
    func perform(taps: [Action], decidedFrom observation: Observation) async throws {
        sentTogether.append(taps)
        for tap in taps { try await perform(tap, decidedFrom: observation) }
    }
}

/// A model that replies to each call with the next scripted reply.
final class FakeModel: ActionModel, @unchecked Sendable {
    enum Step: Sendable {
        case emit(Action)
        /// Waits until the test opens the gate.
        case hold(Gate)
        /// Takes this much virtual time.
        case spend(TimeInterval, on: TestClock)
        /// Ends the reply with an error.
        case fail(String)
        /// Keeps the reply open until the loop stops reading it.
        case stayOpen
    }

    static let timing = ModelTiming(firstTokenMs: 200, firstActionMs: 300, totalMs: 400, promptTokens: 900, completionTokens: 12)

    let name = "fake"
    private let lock = NSLock()
    private var replies: [[Step]] = []

    /// The request of each call, in order.
    let requests = Log<ModelRequest>()
    /// The index of each call whose reply the loop stopped reading before it finished.
    let cancelledCalls = Log<Int>()

    /// Scripts the reply to the next unscripted call: these actions, then a normal finish.
    func reply(_ actions: Action...) {
        reply(steps: actions.map(Step.emit))
    }

    func reply(steps: [Step]) {
        lock.withLock { replies.append(steps) }
    }

    func actions(for request: ModelRequest) -> AsyncThrowingStream<ModelEvent, Error> {
        let index = requests.count
        requests.append(request)
        let steps = lock.withLock { replies.isEmpty ? [Step.fail("no reply scripted for call \(index)")] : replies.removeFirst() }
        return AsyncThrowingStream { output in
            let writer = Task {
                for step in steps {
                    switch step {
                    case .emit(let action):
                        output.yield(.action(action))
                    case .hold(let gate):
                        guard await gate.opened() else { return }
                    case .spend(let seconds, let clock):
                        clock.advance(by: seconds)
                    case .fail(let text):
                        output.finish(throwing: FakeFailure(text))
                        return
                    case .stayOpen:
                        _ = await Gate().opened()
                        return
                    }
                }
                output.yield(.finished(Self.timing))
                output.finish()
            }
            output.onTermination = { reason in
                if case .cancelled = reason { self.cancelledCalls.append(index) }
                writer.cancel()
            }
        }
    }
}

/// A settling strategy that returns at once and counts how often the loop asked.
final class CountingSettling: ScreenSettling, @unchecked Sendable {
    let calls = Log<Void>()

    func waitUntilSettled(phone: any PhoneControl, clock: any AgentClock) async throws {
        calls.append(())
    }
}

/// An `AgentLoop` wired to fakes, with everything it emits collected for assertions.
final class Harness: @unchecked Sendable {
    let phone: FakePhone
    let model = FakeModel()
    /// The virtual clock; unused when the harness was given another clock.
    let clock: TestClock
    let settling = CountingSettling()
    let loop: AgentLoop
    let statuses = Log<AgentStatus>()
    let metrics = Log<TaskMetrics>()
    private var collectors: [Task<Void, Never>] = []

    init(
        screen: Observation = Screens.home,
        manualClock: Bool = false,
        loopClock: (any AgentClock)? = nil,
        configure: (inout AgentLoopConfig) -> Void = { _ in }
    ) {
        clock = TestClock(manual: manualClock)
        phone = FakePhone(screen: screen, captureClock: loopClock ?? clock)
        // Tests of starting early turn it on; every other test speaks in whole utterances.
        var config = AgentLoopConfig(settling: settling, startsWhileSpeaking: false)
        // Tests of sending taps together turn it on; every other test follows a reply action by
        // action. No real-time pause for further taps either: the fake model's reply has
        // arrived in full, or the test holds it back on purpose.
        config.maxTapsTogether = 1
        config.tapGatherPause = 0
        configure(&config)
        let loop = AgentLoop(phone: phone, model: model, config: config, clock: loopClock ?? clock)
        self.loop = loop
        let statuses = statuses, metrics = metrics
        collectors = [
            Task { for await status in loop.statuses { statuses.append(status) } },
            Task { for await report in loop.metrics { metrics.append(report) } },
        ]
    }

    deinit {
        collectors.forEach { $0.cancel() }
    }

    func say(_ utterance: String) async {
        await loop.handle(utterance: utterance)
    }

    /// The transcript so far of a sentence still being spoken.
    func hear(_ partial: String) async {
        await loop.handle(partial: partial)
    }

    /// Waits until the loop has returned to listening `returns` times since it was created.
    func backToListening(_ returns: Int = 1, file: StaticString = #filePath, line: UInt = #line) async {
        await eventually("the loop to return to listening \(returns) time(s); statuses: \(statusLines)", file: file, line: line) {
            self.statuses.values.filter { $0 == .listening }.count >= returns + 1
        }
    }

    func status(_ what: String, file: StaticString = #filePath, line: UInt = #line, _ matches: @escaping @Sendable (AgentStatus) -> Bool) async {
        await eventually("status \(what); statuses: \(statusLines)", file: file, line: line) {
            self.statuses.values.last.map(matches) ?? false
        }
    }

    /// Each status as "phase label|detail|countdown", for compact assertions.
    var statusLines: [String] {
        statuses.values.map { status in
            var line = "\(status.phase.rawValue) \(status.label)"
            if !status.detail.isEmpty { line += "|\(status.detail)" }
            if let countdown = status.countdown { line += "|\(Int(countdown))" }
            return line
        }
    }

    var instructions: [String] { model.requests.values.map(\.instruction) }
}

extension XCTestCase {
    func assertNoRepeatedStatuses(_ harness: Harness, file: StaticString = #filePath, line: UInt = #line) {
        let statuses = harness.statuses.values
        for (earlier, later) in zip(statuses, statuses.dropFirst()) {
            XCTAssertNotEqual(earlier, later, "a status was emitted twice in a row", file: file, line: line)
        }
    }
}

/// Screens the fakes show. Element numbers are the positions in each list, from 1.
enum Screens {
    static func screen(app: String, keyboardVisible: Bool = false, _ elements: [ScreenElement]) -> Observation {
        Observation(jpeg: nil, width: 440, height: 956, elements: elements, appBundleID: app, keyboardVisible: keyboardVisible)
    }

    /// Elements stacked in a column, numbered in order.
    static func column(_ rows: [(kind: String, label: String, identifier: String)]) -> [ScreenElement] {
        rows.enumerated().map { offset, row in
            ScreenElement(index: offset + 1, kind: row.kind, label: row.label, identifier: row.identifier,
                          x: 20, y: 100 + Double(offset) * 60, width: 400, height: 44)
        }
    }

    /// 1 Maps, 2 Safari, 3 Messages.
    static let home = screen(app: "com.apple.springboard", column([
        ("Icon", "Maps", ""), ("Icon", "Safari", ""), ("Icon", "Messages", ""),
    ]))

    /// 1 Search field, 2 Directions.
    static let maps = screen(app: "com.apple.Maps", column([
        ("SearchField", "Search Maps", ""), ("Button", "Directions", ""),
    ]))

    /// 1 Search field, 2 a recent search, 3 Cancel.
    static let search = screen(app: "com.apple.mobilesafari", column([
        ("SearchField", "Search", ""), ("Cell", "coffee near me", ""), ("Button", "Cancel", ""),
    ]))

    /// 1 the message field, 2 Send, 3 Back.
    static let compose = screen(app: "com.apple.MobileSMS", column([
        ("TextField", "Message", "messageBodyField"), ("Button", "Send", "sendButton"), ("Button", "Back", ""),
    ]))

    /// A keypad laid out as on the real Calculator, with "=" missing from the list as it is
    /// there: 1 History, 2 "7", 3 "8", 4 "9", 5 Multiply, 6 Delete, 7 "0", 8 Point.
    static let calculator = screen(app: "com.apple.calculator", [
        ScreenElement(index: 1, kind: "Button", label: "History", identifier: "SidebarButton", x: 24, y: 66, width: 36, height: 36),
        ScreenElement(index: 2, kind: "Key", label: "7", identifier: "Seven", x: 16, y: 678, width: 96, height: 48),
        ScreenElement(index: 3, kind: "Key", label: "8", identifier: "Eight", x: 120, y: 678, width: 96, height: 48),
        ScreenElement(index: 4, kind: "Key", label: "9", identifier: "Nine", x: 224, y: 678, width: 96, height: 48),
        ScreenElement(index: 5, kind: "Key", label: "Multiply", identifier: "Multiply", x: 328, y: 678, width: 96, height: 48),
        ScreenElement(index: 6, kind: "Key", label: "Delete", identifier: "Delete", x: 16, y: 622, width: 96, height: 48),
        ScreenElement(index: 7, kind: "Key", label: "0", identifier: "Zero", x: 120, y: 846, width: 96, height: 48),
        ScreenElement(index: 8, kind: "Key", label: "Point", identifier: "Decimal", x: 224, y: 846, width: 96, height: 48),
    ])

    /// The centre of Calculator's unlisted "=" key.
    static let equalsKey = Action.tapPoint(x: 376, y: 870)
}
