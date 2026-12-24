import Foundation
import AVFoundation
import SonioxSpeech

/// Both recognizers share this input path so an audio route change rebuilds either tap.
final class MicCapture {
    static let outputSampleRate: Double = 16_000

    enum Output {
        case native((AVAudioPCMBuffer) -> Void)
        case pcm16(@Sendable (Data) -> Void)
        case meterOnly
    }

    private(set) var engine: AVAudioEngine?
    private let lock = NSLock()
    private var buffers = 0
    private var latestLevel: Float = 0

    /// Monotonic across tap replacements, so the monitor can detect a stalled replacement.
    var stats: (buffers: Int, level: Float) {
        lock.lock(); defer { lock.unlock() }
        return (buffers, latestLevel)
    }

    func start(_ output: Output = .meterOnly) throws {
        guard engine == nil else { return }
        let session = AVAudioSession.sharedInstance()
        // Mixing keeps other apps' audio playing while we listen.
        try session.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker])
        try session.setActive(true)

        do {
            let engine = AVAudioEngine()
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0,
                  format.commonFormat == .pcmFormatFloat32, !format.isInterleaved else {
                throw MicError.noInput
            }
            let tap = Tap(output: output, sampleRate: format.sampleRate)
            let size: AVAudioFrameCount = if case .native = output { 1024 } else { 2048 }
            try input.installAudioTap(onBus: 0, bufferSize: size, format: format) { [weak self] buffer, _ in
                guard let self, let level = tap.receive(buffer) else { return }
                self.lock.withLock {
                    self.buffers += 1
                    self.latestLevel = level
                }
            }
            self.engine = engine
            engine.prepare()
            try engine.start()
        } catch {
            if engine != nil { stop() }
            else { try? session.setActive(false, options: .notifyOthersOnDeactivation) }
            throw error
        }
    }

    func stop() {
        guard let engine else { return }
        self.engine = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private enum MicError: LocalizedError {
        case noInput
        var errorDescription: String? { String(localized: "No usable microphone input is available.") }
    }

    // One tap owns one converter; only its serial audio callback touches the filter history.
    final class Tap: @unchecked Sendable {
        let output: Output
        var converter: PCM16Converter?

        init(output: Output, sampleRate: Double) {
            self.output = output
            if case .pcm16 = output {
                converter = PCM16Converter(inputSampleRate: sampleRate, outputSampleRate: MicCapture.outputSampleRate)
            }
        }

        func receive(_ buffer: AVReadOnlyAudioPCMBuffer) -> Float? {
            guard buffer.frameLength > 0, case .float(let channel) = buffer.channelData(0) else { return nil }
            return channel.withUnsafeBufferPointer { samples in
                var sum: Float = 0
                for sample in samples { sum += sample * sample }
                switch output {
                case .pcm16(let send):
                    if let data = converter?.convert(samples) { send(data) }
                case .native(let send): send(AVAudioPCMBuffer(copying: buffer))
                case .meterOnly: break
                }
                return min(1, (sum / Float(samples.count)).squareRoot() * 8)
            }
        }
    }
}
