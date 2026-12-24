import ActivityKit
import Foundation

/// Owns the session's Live Activity and keeps updates to a rate the system accepts.
@MainActor
final class IslandController {
    typealias State = StardiveActivityAttributes.ContentState

    private var activity: Activity<StardiveActivityAttributes>?
    private var shown: State?
    private var wanted: State?
    private var flush: Task<Void, Never>?
    private var lastUpdate = Date.distantPast
    private(set) var updatesSent = 0
    private(set) var lastError = ""

    /// Shortest gap between two updates.
    private let minimumInterval: TimeInterval = 0.25

    var isShowing: Bool { activity != nil }

    func start(_ state: State) async {
        // A crash or a force quit can leave an old activity behind.
        for old in Activity<StardiveActivityAttributes>.activities {
            await old.end(nil, dismissalPolicy: .immediate)
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else {
            lastError = String(localized: "Live Activities are turned off for Stardive.")
            return
        }
        do {
            activity = try Activity.request(
                attributes: StardiveActivityAttributes(startedAt: .now),
                content: ActivityContent(state: state, staleDate: nil)
            )
            shown = state
            wanted = state
            lastUpdate = .now
            lastError = ""
        } catch {
            lastError = error.localizedDescription
        }
    }

    func set(_ state: State) {
        guard activity != nil, state != wanted else { return }
        wanted = state
        guard flush == nil else { return }
        let wait = max(0, minimumInterval - Date.now.timeIntervalSince(lastUpdate))
        flush = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            await self?.send()
        }
    }

    func end(showing final: State? = nil) async {
        flush?.cancel()
        flush = nil
        guard let activity else { return }
        self.activity = nil
        let content = final.map { ActivityContent(state: $0, staleDate: nil) }
        await activity.end(content, dismissalPolicy: final == nil ? .immediate : .after(.now + 3))
        shown = nil
        wanted = nil
    }

    private func send() async {
        flush = nil
        guard let activity, let wanted, wanted != shown else { return }
        let countdownBegan = wanted.countdown != nil && shown?.countdown == nil
        let alert = countdownBegan ? AlertConfiguration(title: "Stardive", body: LocalizedStringResource(stringLiteral: wanted.heard), sound: .default) : nil
        await activity.update(ActivityContent(state: wanted, staleDate: nil), alertConfiguration: alert)
        shown = wanted
        lastUpdate = .now
        updatesSent += 1
        // A newer state may have arrived while the update was in flight.
        if self.wanted != shown {
            set(self.wanted!)
        }
    }
}
