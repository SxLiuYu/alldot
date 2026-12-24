import Foundation
import StardiveProtocol

/// How fast one task ran. A task is the work started by one utterance; a correction that
/// interrupts it starts a new task with its own metrics.
public struct TaskMetrics: Sendable, Equatable {
    public enum Outcome: Sendable, Equatable {
        /// The model declared the instruction complete.
        case done
        /// A model error, a phone error or a step limit ended the task; the text is the status detail.
        case failed(String)
        /// New speech, a stop or a cancelled countdown ended the task.
        case interrupted
    }

    /// The instruction sent to the model, corrections included.
    public var instruction: String
    public var outcome: Outcome
    /// When the utterance ended. For a turn that started while the user was speaking and was
    /// interrupted before the sentence ended, when the turn started.
    public var utteranceReceivedAt: Date
    /// How long before the end of the utterance the turn started, in seconds; 0 for a turn
    /// started by the finished utterance.
    public var startedEarlyBy: TimeInterval
    /// Seconds from the end of the utterance to the first action the model emitted; nil if it
    /// emitted none. Negative when that was while the user was still speaking.
    public var firstActionEmittedAfter: TimeInterval?
    /// Seconds from the end of the utterance to the end of the first action performed on the
    /// phone; nil if none was performed. Negative when that was while the user was still speaking.
    public var firstActionPerformedAfter: TimeInterval?
    public var modelCalls: Int
    /// How many of `modelCalls` were made before the utterance ended.
    public var earlyModelCalls: Int
    /// Actions performed on the phone, including one that was in flight when the task was
    /// interrupted and went through.
    public var actions: Int
    /// Seconds from the end of the utterance to the end of the task.
    public var totalTime: TimeInterval
    /// The timing of each model call that ran to its end, in order. A call the loop stopped
    /// reading early (an interruption, or a batch that went stale) reports none.
    public var modelTimings: [ModelTiming]

    init(instruction: String, utteranceReceivedAt: Date) {
        self.instruction = instruction
        self.outcome = .interrupted
        self.utteranceReceivedAt = utteranceReceivedAt
        self.startedEarlyBy = 0
        self.modelCalls = 0
        self.earlyModelCalls = 0
        self.actions = 0
        self.totalTime = 0
        self.modelTimings = []
    }
}
