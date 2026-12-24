import Foundation

/// Converts mono Float32 samples at one sample rate into 16-bit little-endian PCM at another, such
/// as an `AVAudioEngine` tap's 48 kHz into Soniox's 16 kHz.
///
/// Resampling is band-limited interpolation: each output sample is the input convolved with a
/// Blackman-windowed sinc low-pass filter centred on the output sample's time. The filter's cutoff
/// is 90% of the lower of the two Nyquist frequencies (7.2 kHz for 48 → 16 kHz) and it spans 16
/// zero crossings each side, which removes what would otherwise alias into the speech band. Equal
/// rates skip the filter. Samples are clamped to [-1, 1] and scaled by 32767.
///
/// The converter keeps state between calls, so feed it consecutive chunks of one stream. Output
/// trails input by the filter's half width (about 1 ms at 48 kHz); that tail comes out with the
/// next chunk.
public struct PCM16Converter: Sendable {
    public let inputSampleRate: Double
    public let outputSampleRate: Double

    /// Input samples per output sample.
    private let step: Double
    /// The filter's half width in input samples; 0 when the rates are equal.
    private let halfWidth: Int
    /// The filter, sampled every 1/`tableResolution` input samples from 0 to `halfWidth`.
    private let table: [Float]
    private let integerKernel: [Float]
    private let integerGain: Float
    /// Input samples still needed, preceded at first by `halfWidth` samples of silence.
    private var history: [Float]
    /// The stream index of `history[0]`; the stream's first sample is 0.
    private var historyStart: Int
    /// Output samples produced so far. Output sample n lies at input time n × `step`, computed
    /// afresh each time so that the output does not depend on how the input was chunked.
    private var produced = 0

    private static let zeroCrossings = 16.0
    private static let rolloff = 0.9
    private static let tableResolution = 128

    /// Both rates are in hertz and must be positive.
    public init(inputSampleRate: Double, outputSampleRate: Double = 16_000) {
        precondition(inputSampleRate > 0 && outputSampleRate > 0, "Sample rates must be positive")
        self.inputSampleRate = inputSampleRate
        self.outputSampleRate = outputSampleRate
        step = inputSampleRate / outputSampleRate
        if inputSampleRate == outputSampleRate {
            halfWidth = 0
            table = []
        } else {
            // Cutoff as a fraction of the input's Nyquist frequency.
            let cutoff = Self.rolloff * min(1, outputSampleRate / inputSampleRate)
            let width = Int((Self.zeroCrossings / cutoff).rounded(.up))
            halfWidth = width
            table = (0...(width * Self.tableResolution + 1)).map { index in
                let t = Double(index) / Double(Self.tableResolution)
                guard t < Double(width) else { return 0 }
                let x = cutoff * t
                let sinc = x == 0 ? 1 : sin(.pi * x) / (.pi * x)
                let phase = Double.pi * t / Double(width)
                let blackman = 0.42 + 0.5 * cos(phase) + 0.08 * cos(2 * phase)
                return Float(cutoff * sinc * blackman)
            }
        }
        // At 48 → 16 kHz every output lands on a whole input sample. Reuse that
        // one filter phase in the original accumulation order, including its gain.
        if halfWidth > 0, step.rounded() == step {
            let table = table
            integerKernel = ((1 - halfWidth)...halfWidth).map { table[abs($0) * Self.tableResolution] }
        } else {
            integerKernel = []
        }
        integerGain = integerKernel.reduce(0, +)
        history = Array(repeating: 0, count: halfWidth)
        historyStart = -halfWidth
    }

    /// Converts the next chunk of the stream.
    public mutating func convert(_ samples: [Float]) -> Data {
        samples.withUnsafeBufferPointer { convert($0) }
    }

    /// Converts the next chunk of the stream, such as `UnsafeBufferPointer(start:
    /// buffer.floatChannelData![0], count: Int(buffer.frameLength))` from an `AVAudioPCMBuffer`.
    public mutating func convert(_ samples: UnsafeBufferPointer<Float>) -> Data {
        guard halfWidth > 0 else { return Self.pcm16(samples) }
        history.append(contentsOf: samples)
        let historyEnd = historyStart + history.count
        var output: [Float] = []
        output.reserveCapacity(Int(Double(samples.count) / step) + 2)
        while true {
            let time = Double(produced) * step
            guard Int(time) + halfWidth < historyEnd else { break }
            output.append(sample(at: time))
            produced += 1
        }
        // Keep what the next output sample's filter reaches back to.
        let needed = Int(Double(produced) * step) - halfWidth + 1
        let unneeded = min(max(0, needed - historyStart), history.count)
        history.removeFirst(unneeded)
        historyStart += unneeded
        return output.withUnsafeBufferPointer { Self.pcm16($0) }
    }

    /// The filtered input at stream time `time`, from the `halfWidth` samples each side of it.
    private func sample(at time: Double) -> Float {
        let center = Int(time)
        var sum: Float = 0
        if !integerKernel.isEmpty {
            let offset = center - halfWidth + 1 - historyStart
            for i in integerKernel.indices {
                sum += history[offset + i] * integerKernel[i]
            }
            return sum / integerGain
        }
        var weights: Float = 0
        for index in (center - halfWidth + 1)...(center + halfWidth) {
            let position = abs(time - Double(index)) * Double(Self.tableResolution)
            let lower = Int(position)
            let fraction = Float(position - Double(lower))
            let weight = table[lower] + fraction * (table[lower + 1] - table[lower])
            sum += history[index - historyStart] * weight
            weights += weight
        }
        // Dividing by the weights' sum keeps the gain at exactly 1 for a constant signal.
        return weights == 0 ? 0 : sum / weights
    }

    private static func pcm16(_ samples: UnsafeBufferPointer<Float>) -> Data {
        var data = Data(count: samples.count * 2)
        data.withUnsafeMutableBytes { raw in
            for (index, sample) in samples.enumerated() {
                let clamped = max(-1, min(1, sample))
                let value = Int16((clamped * 32767).rounded())
                raw.storeBytes(of: value.littleEndian, toByteOffset: index * 2, as: Int16.self)
            }
        }
        return data
    }
}
