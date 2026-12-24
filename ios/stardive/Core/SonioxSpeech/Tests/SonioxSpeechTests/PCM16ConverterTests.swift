import Foundation
import XCTest
@testable import SonioxSpeech

final class PCM16ConverterTests: XCTestCase {
    private func samples(_ data: Data) -> [Int16] {
        stride(from: 0, to: data.count, by: 2).map {
            Int16(littleEndian: Int16(bitPattern: UInt16(data[data.startIndex + $0]) | UInt16(data[data.startIndex + $0 + 1]) << 8))
        }
    }

    private func sine(frequency: Double, amplitude: Float, rate: Double, seconds: Double) -> [Float] {
        (0..<Int(rate * seconds)).map { amplitude * Float(sin(2 * .pi * frequency * Double($0) / rate)) }
    }

    /// Root mean square in full-scale units, skipping the filter's start-up.
    private func rms(_ values: [Int16], skipping skip: Int = 100) -> Double {
        let body = values.dropFirst(skip)
        return (body.reduce(0) { $0 + Double($1) * Double($1) } / Double(body.count)).squareRoot() / 32767
    }

    func testEqualRatesQuantizeEachSampleAndClamp() {
        var converter = PCM16Converter(inputSampleRate: 16_000)
        let output = samples(converter.convert([0, 0.5, -0.5, 1, -1, 1.5, -2]))
        XCTAssertEqual(output, [0, 16384, -16384, 32767, -32767, 32767, -32767])
    }

    func testOutputIsLittleEndian() {
        var converter = PCM16Converter(inputSampleRate: 16_000)
        XCTAssertEqual(converter.convert([0.25]), Data([0x00, 0x20]))
    }

    func testDownsamplingKeepsTheLevelOfASpeechBandTone() {
        var converter = PCM16Converter(inputSampleRate: 48_000)
        let output = samples(converter.convert(sine(frequency: 1000, amplitude: 0.5, rate: 48_000, seconds: 1)))
        XCTAssertEqual(rms(output), 0.5 / 2.0.squareRoot(), accuracy: 0.005)
        // A 1 kHz tone crosses zero 2,000 times a second.
        let crossings = zip(output, output.dropFirst()).filter { ($0 < 0) != ($1 < 0) }.count
        XCTAssertEqual(Double(crossings), 2000 * Double(output.count) / 16_000, accuracy: 4)
    }

    func testDownsamplingRemovesToneAboveTheOutputNyquistFrequency() {
        var converter = PCM16Converter(inputSampleRate: 48_000)
        // Without filtering, 12 kHz would alias to 4 kHz at full level.
        let output = samples(converter.convert(sine(frequency: 12_000, amplitude: 0.5, rate: 48_000, seconds: 1)))
        XCTAssertLessThan(rms(output), 0.5 * 0.001)
    }

    func testAConstantSignalKeepsItsLevel() {
        var converter = PCM16Converter(inputSampleRate: 44_100)
        let output = samples(converter.convert([Float](repeating: 0.25, count: 4410)))
        XCTAssertTrue(output.dropFirst(50).allSatisfy { $0 == 8192 })
    }

    func testSilenceStaysSilent() {
        var converter = PCM16Converter(inputSampleRate: 48_000)
        XCTAssertTrue(samples(converter.convert([Float](repeating: 0, count: 4800))).allSatisfy { $0 == 0 })
    }

    func testOutputLengthFollowsTheRateRatioLessTheFilterDelay() {
        // The filter reaches 16 zero crossings ahead: about 18 output samples when downsampling to
        // 16 kHz, 36 when upsampling from 8 kHz.
        for (rate, maximumLag) in [(48_000.0, 20), (44_100.0, 20), (8_000.0, 38)] {
            var converter = PCM16Converter(inputSampleRate: rate)
            var count = 0
            for _ in 0..<10 { count += converter.convert([Float](repeating: 0.1, count: Int(rate) / 10)).count / 2 }
            XCTAssertLessThanOrEqual(count, 16_000, "\(rate)")
            XCTAssertGreaterThanOrEqual(count, 16_000 - maximumLag, "\(rate)")
        }
    }

    func testChunkBoundariesDoNotChangeTheOutput() {
        let input = sine(frequency: 440, amplitude: 0.8, rate: 44_100, seconds: 0.5)
        var whole = PCM16Converter(inputSampleRate: 44_100)
        let expected = whole.convert(input)

        var chunked = PCM16Converter(inputSampleRate: 44_100)
        var output = Data()
        var start = 0
        for size in [1, 7, 512, 3, 1024, 4410, 2] + Array(repeating: 1000, count: 30) where start < input.count {
            let end = min(start + size, input.count)
            output += chunked.convert(Array(input[start..<end]))
            start = end
        }
        output += chunked.convert(Array(input[start...]))
        XCTAssertEqual(output, expected)
    }
}
