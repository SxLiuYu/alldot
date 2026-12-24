import Foundation
import StardiveProtocol
import XCTest
@testable import SonioxSpeech

/// Talks to the real Soniox service. Skipped unless SONIOX_API_KEY is set.
final class SonioxLiveTests: XCTestCase {
    func testLiveRecognitionOfASynthesisedCommand() async throws {
        guard let key = ProcessInfo.processInfo.environment["SONIOX_API_KEY"], !key.isEmpty else {
            throw XCTSkip("Set SONIOX_API_KEY to run the live Soniox test.")
        }
        #if os(macOS)
        let phrase = "Open the calculator and add two plus two"
        let speech = try synthesise(phrase)
        let chunkBytes = 3200  // 100 ms at 16 kHz
        let samples = speech.withUnsafeBytes { Array($0.bindMemory(to: Int16.self)) }
        // Speech is where a 20 ms window's mean level exceeds about -36 dBFS.
        let window = 320
        let loudWindows = stride(from: 0, to: samples.count - window, by: window).filter { start in
            samples[start..<start + window].reduce(0) { $0 + abs(Int($1)) } / window > 500
        }
        let firstLoud = try XCTUnwrap(loudWindows.first)
        let lastLoud = try XCTUnwrap(loudWindows.last) + window - 1
        let lastSpeechChunk = lastLoud * 2 / chunkBytes
        let stream = speech + Data(count: 3 * 32_000)  // then 3 s of silence

        let recognizer = SonioxSpeechRecognizer(apiKey: key)
        let recorder = EventRecorder(recognizer.events)
        let startBegan = ContinuousClock.now
        try await recognizer.start(sampleRate: 16_000)
        let started = ContinuousClock.now

        // Paced like a microphone: each 100 ms chunk is appended once it has been "captured".
        var lastSpeechAppended = started
        for (index, offset) in stride(from: 0, to: stream.count, by: chunkBytes).enumerated() {
            try await Task.sleep(until: started + .milliseconds(100 * (index + 1)), clock: .continuous)
            recognizer.append(pcm16: stream[offset..<min(offset + chunkBytes, stream.count)])
            if index == lastSpeechChunk { lastSpeechAppended = .now }
        }
        let firstAudioAppended = started + .milliseconds(100)
        await recognizer.stop()

        let timed = recorder.timedEvents
        let firstPartial = try XCTUnwrap(timed.first { if case .partial = $0.event { true } else { false } })
        let utterance = try XCTUnwrap(timed.first { if case .utterance = $0.event { true } else { false } })
        guard case let .utterance(text) = utterance.event else { return }
        XCTAssertEqual(recorder.failures, [])
        XCTAssertEqual(Self.normalised(recorder.utterances.joined(separator: " ")), Self.normalised(phrase))
        XCTAssertLessThan(utterance.at, lastSpeechAppended + .seconds(3), "the utterance should end before the silence does")

        func ms(_ duration: Duration) -> Int { Int((duration / .milliseconds(1)).rounded()) }
        let speechStartMs = firstLoud * 1000 / 16_000
        print("""
            Soniox live: utterance "\(text)"
              start() returned after \(ms(started - startBegan)) ms
              first audio -> first partial: \(ms(firstPartial.at - firstAudioAppended)) ms \
            (speech starts \(speechStartMs) ms into the audio)
              last speech audio -> utterance: \(ms(utterance.at - lastSpeechAppended)) ms
            """)
        #else
        throw XCTSkip("Speech synthesis needs macOS.")
        #endif
    }

    /// Lower-case words with digits spelled out, so "add 2 plus 2." matches "add two plus two".
    private static func normalised(_ text: String) -> String {
        let digits = ["0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine"]
        return text.lowercased()
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
            .map { digits[$0] ?? $0 }
            .joined(separator: " ")
    }

    #if os(macOS)
    /// Speaks `text` with macOS's `say` and returns it as 16 kHz mono 16-bit PCM.
    private func synthesise(_ text: String) throws -> Data {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let aiff = directory.appendingPathComponent("speech.aiff")
        let wav = directory.appendingPathComponent("speech.wav")
        try run("/usr/bin/say", "-o", aiff.path, text)
        try run("/usr/bin/afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff.path, wav.path)
        return try Self.pcm(fromWAV: Data(contentsOf: wav))
    }

    private func run(_ tool: String, _ arguments: String...) throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        try process.run()
        process.waitUntilExit()
        XCTAssertEqual(process.terminationStatus, 0, "\(tool) failed")
    }

    /// The samples of a WAVE file's data chunk.
    private static func pcm(fromWAV file: Data) throws -> Data {
        let bytes = [UInt8](file)
        var offset = 12
        while offset + 8 <= bytes.count {
            let id = String(decoding: bytes[offset..<offset + 4], as: UTF8.self)
            let size = Int(bytes[offset + 4]) | Int(bytes[offset + 5]) << 8 | Int(bytes[offset + 6]) << 16 | Int(bytes[offset + 7]) << 24
            if id == "data" { return Data(bytes[(offset + 8)..<min(bytes.count, offset + 8 + size)]) }
            offset += 8 + size + size % 2
        }
        throw CocoaError(.fileReadCorruptFile)
    }
    #endif
}
