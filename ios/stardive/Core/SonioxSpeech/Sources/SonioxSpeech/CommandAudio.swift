import Foundation

/// Endpoints that accept files need one WAV per command, not a request per mic buffer.
/// At 16 kHz each 20 ms frame contains 320 little-endian mono samples.
struct CommandAudio {
    private static let frameSize = 640
    private var pending = Data()
    private var samples = Data()
    private var voicedFrames = 0
    private var quietFrames = 0
    private var noiseFloor = 60.0

    mutating func append(_ chunk: Data) throws -> [Data] {
        var clips: [Data] = []
        pending.append(chunk)
        while pending.count >= Self.frameSize {
            let frame = pending.prefix(Self.frameSize)
            let energy = frame.withUnsafeBytes { bytes -> Double in
                var total = 0.0
                for i in stride(from: 0, to: bytes.count, by: 2) {
                    let value = Double(bytes.loadUnaligned(fromByteOffset: i, as: Int16.self))
                    total += value * value
                }
                return (total / 320).squareRoot()
            }
            samples.append(frame)
            pending.removeFirst(Self.frameSize)
            if energy > max(160, noiseFloor * 3) {
                voicedFrames += 1
                quietFrames = 0
            } else if voicedFrames == 0 {
                noiseFloor += (energy - noiseFloor) * 0.05
                // Keep 200 ms of leading audio for soft consonants.
                samples = samples.suffix(Self.frameSize * 10)
            } else {
                quietFrames += 1
                if quietFrames == 25 {
                    if voicedFrames >= 5 { clips.append(wav()) }
                    samples = Data()
                    voicedFrames = 0
                    quietFrames = 0
                }
            }
            // Never execute an arbitrary fragment of a long or noisy recording.
            if samples.count > 30 * 32_000 { throw OpenRouterSpeechRecognizer.Failure.tooLong }
        }
        return clips
    }

    private func wav() -> Data {
        var data = Data("RIFF".utf8)
        func write<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        write(UInt32(36 + samples.count))
        data.append(contentsOf: "WAVEfmt ".utf8)
        write(UInt32(16))
        write(UInt16(1))
        write(UInt16(1))
        write(UInt32(16_000))
        write(UInt32(32_000))
        write(UInt16(2))
        write(UInt16(16))
        data.append(contentsOf: "data".utf8)
        write(UInt32(samples.count))
        data.append(samples)
        return data
    }
}
