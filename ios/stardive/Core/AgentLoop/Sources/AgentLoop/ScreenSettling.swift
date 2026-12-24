import Foundation
import StardiveProtocol

/// Decides when the screen has stopped moving after a batch of actions, so the next look shows
/// the result and not an animation in flight.
public protocol ScreenSettling: Sendable {
    /// Returns once the screen has settled, or once the strategy gives up waiting. Throws only
    /// what `phone` or `clock` throw.
    func waitUntilSettled(phone: any PhoneControl, clock: any AgentClock) async throws

    /// Returns a look, with its image, at the settled screen. The default waits with
    /// `waitUntilSettled` and then looks; a strategy that can make the look part of the waiting
    /// saves a round trip to the phone.
    func settledLook(phone: any PhoneControl, clock: any AgentClock) async throws -> Observation
}

extension ScreenSettling {
    public func settledLook(phone: any PhoneControl, clock: any AgentClock) async throws -> Observation {
        try await waitUntilSettled(phone: phone, clock: clock)
        return try await phone.observe(includeImage: true)
    }
}

/// Settled means two consecutive element lists are equal.
///
/// Waits `pollInterval`, reads the elements without an image, and repeats until a read matches
/// the one before it or the next wait would end after `timeout`. The first wait gives the
/// screen time to start changing, so an action whose effect has not begun is not mistaken for
/// one that had none.
public struct ElementListSettling: ScreenSettling {
    public var timeout: TimeInterval
    public var pollInterval: TimeInterval

    public init(timeout: TimeInterval = 1.5, pollInterval: TimeInterval = 0.15) {
        self.timeout = timeout
        self.pollInterval = pollInterval
    }

    public func waitUntilSettled(phone: any PhoneControl, clock: any AgentClock) async throws {
        let deadline = clock.now().addingTimeInterval(timeout)
        var previous: [ScreenElement]?
        while clock.now().addingTimeInterval(pollInterval) <= deadline {
            try await clock.sleep(seconds: pollInterval)
            let elements = try await phone.observe(includeImage: false).elements
            if elements == previous { return }
            previous = elements
        }
    }

    /// Looks after one `pollInterval` and keeps that look if the element list read straight
    /// after it is the same: most taps change the screen within that time or not at all, and
    /// then the look that confirms the screen is still is the look the model gets. Otherwise
    /// the screen was moving: it keeps looking, with the image, every `pollInterval` until a
    /// look matches the read before it, and returns that look, or the last one when the next
    /// wait would end after `timeout`. So the look that finds the screen still is always the
    /// one returned, and no further look follows it.
    public func settledLook(phone: any PhoneControl, clock: any AgentClock) async throws -> Observation {
        let deadline = clock.now().addingTimeInterval(timeout)
        try await clock.sleep(seconds: pollInterval)
        var look = try await phone.observe(includeImage: true)
        var latest = try await phone.observe(includeImage: false).elements
        if latest == look.elements { return look }
        var looked = false
        while clock.now().addingTimeInterval(pollInterval) <= deadline {
            try await clock.sleep(seconds: pollInterval)
            look = try await phone.observe(includeImage: true)
            looked = true
            if look.elements == latest { return look }
            latest = look.elements
        }
        // Out of time. Without a pass through the loop, the look is older than the last read.
        return looked ? look : try await phone.observe(includeImage: true)
    }
}
