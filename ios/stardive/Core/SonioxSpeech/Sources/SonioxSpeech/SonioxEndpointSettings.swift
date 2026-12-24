import Foundation

/// How quickly an utterance ends after the user stops speaking.
///
/// Soniox ends an utterance with its endpoint marker. Its endpointing is semantic: it weighs
/// pauses, intonation and the words so far, so the first three settings tune a model rather than a
/// silence timer. The fourth is a local safety net for when the marker does not arrive.
///
/// The defaults are Soniox's recommended low-latency starting point for voice agents. Measured on
/// a synthesised command, they ended the utterance about 0.1 s after speech stopped, against about
/// 0.5 s with Soniox's own defaults (level 0, sensitivity 0, 2 s). If utterances split at pauses
/// mid-sentence, lower `latencyAdjustmentLevel` first, then `sensitivity`.
public struct SonioxEndpointSettings: Sendable, Equatable {
    /// Soniox's `endpoint_latency_adjustment_level`, 0 to 3. Higher levels end utterances sooner
    /// after speech stops but split long speech more often. Soniox's default is 0; this one's is 2.
    public var latencyAdjustmentLevel: Int

    /// Soniox's `endpoint_sensitivity`, -1.0 to 1.0. Higher values make a pause more likely to end
    /// the utterance. Soniox's default is 0.0; this one's is 0.3.
    public var sensitivity: Double

    /// Soniox's `max_endpoint_delay_ms`: the longest Soniox waits after speech ends before ending the
    /// utterance, 500 ms to 3 s. Soniox's default is 2 s; this one's is 1.5 s.
    public var maxDelay: Duration

    /// The local fallback endpoint: when the transcript of the utterance in progress has not changed
    /// for this long, the recognizer waits until Soniox has processed that audio before asking it
    /// to finalize. Keep it above `maxDelay` so that Soniox's marker normally comes first. `nil` turns the
    /// fallback off. Defaults to 2 s.
    public var fallbackDelay: Duration?

    public init(
        latencyAdjustmentLevel: Int = 2,
        sensitivity: Double = 0.3,
        maxDelay: Duration = .milliseconds(1500),
        fallbackDelay: Duration? = .seconds(2)
    ) {
        self.latencyAdjustmentLevel = latencyAdjustmentLevel
        self.sensitivity = sensitivity
        self.maxDelay = maxDelay
        self.fallbackDelay = fallbackDelay
    }
}
