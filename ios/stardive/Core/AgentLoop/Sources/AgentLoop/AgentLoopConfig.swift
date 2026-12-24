import Foundation

/// Limits and timings of an `AgentLoop`.
public struct AgentLoopConfig: Sendable {
    /// Phone actions one task may perform before it is stopped with an error.
    public var maxActions: Int
    /// Model calls one task may make before it is stopped with an error. A task always makes
    /// its first call.
    public var maxModelCalls: Int
    /// Length of the cancellable countdown in whole seconds. Zero skips the countdown
    /// but risky actions still wait for the end of the sentence.
    public var confirmationSeconds: Int
    /// How long "Done", an error, "Stopped" or "Cancelled" stays up before the status returns
    /// to listening.
    public var outcomePause: TimeInterval
    /// How long after a task ends an utterance still counts as a correction of it. An utterance
    /// that lands within this many seconds of the end is appended to the ended task's
    /// instruction; a later one starts a fresh task.
    public var correctionWindow: TimeInterval
    /// The oldest look taken during speech (see `AgentLoop.handle(partial:)`) that a new turn
    /// may start from, in seconds.
    public var glanceFreshness: TimeInterval
    /// How the loop waits for the screen to stop changing between model calls.
    public var settling: any ScreenSettling
    /// Whether a turn starts from the partial transcript while the user is still speaking,
    /// instead of when the utterance ends. See `AgentLoop`.
    public var startsWhileSpeaking: Bool
    /// Model calls one sentence may cost before it has ended. Later calls wait for its end.
    public var maxEarlyModelCalls: Int
    /// How long a look serves for asking the model again while the user is still speaking and
    /// nothing has been done on the phone since it was taken. An older one is replaced first.
    public var earlyLookLifetime: TimeInterval
    /// The most taps of one reply sent to the phone in a single request. See `AgentLoop`.
    public var maxTapsTogether: Int
    /// How long a tap waits for the next line of the reply, so that taps on a keypad go to the
    /// phone together. Only spent while the screen is still as the model saw it.
    public var tapGatherPause: TimeInterval

    public init(
        maxActions: Int = 25,
        maxModelCalls: Int = 12,
        confirmationSeconds: Int = 3,
        outcomePause: TimeInterval = 1.2,
        correctionWindow: TimeInterval = 5,
        glanceFreshness: TimeInterval = 0.7,
        settling: any ScreenSettling = ElementListSettling(),
        startsWhileSpeaking: Bool = true,
        maxEarlyModelCalls: Int = 8,
        earlyLookLifetime: TimeInterval = 2,
        maxTapsTogether: Int = 8,
        tapGatherPause: TimeInterval = 0.04
    ) {
        self.maxActions = maxActions
        self.maxModelCalls = maxModelCalls
        self.confirmationSeconds = confirmationSeconds
        self.outcomePause = outcomePause
        self.correctionWindow = correctionWindow
        self.glanceFreshness = glanceFreshness
        self.settling = settling
        self.startsWhileSpeaking = startsWhileSpeaking
        self.maxEarlyModelCalls = maxEarlyModelCalls
        self.earlyLookLifetime = earlyLookLifetime
        self.maxTapsTogether = maxTapsTogether
        self.tapGatherPause = tapGatherPause
    }
}
