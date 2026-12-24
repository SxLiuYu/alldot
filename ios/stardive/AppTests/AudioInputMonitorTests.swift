import AVFoundation
import XCTest
@testable import Stardive

@MainActor
final class AudioInputMonitorTests: XCTestCase {
    private final class Input {
        let engine = AVAudioEngine()
        let center = NotificationCenter()
        var events: [String] = []
        var refuse = false

        @MainActor func monitor() -> AudioInputMonitor {
            AudioInputMonitor(center: center, engine: { self.engine }, pause: {
                self.events.append("pause")
            }, resume: {
                self.events.append("resume")
                if self.refuse { throw CocoaError(.featureUnsupported) }
            }, fail: { _ in self.events.append("error") })
        }

        func changeRoute() {
            center.post(name: AVAudioSession.routeChangeNotification, object: nil,
                        userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        }
    }

    func testInterruptionWaitsForSystemRecommendation() async throws {
        let input = Input()
        let monitor = input.monitor()
        defer { monitor.stop() }
        monitor.deactivated(by: .app)
        XCTAssertEqual(input.events, [])
        monitor.deactivated(by: .system)
        input.changeRoute()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause"])
        XCTAssertTrue(monitor.paused)
        monitor.resumption(.shouldResume)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause", "resume"])
        XCTAssertFalse(monitor.paused)
        monitor.deactivated(by: .system)
        monitor.resumption(.shouldNotResume)
        XCTAssertEqual(input.events, ["pause", "resume", "pause", "error"])
    }

    func testRouteAndEngineChangesCoalesceAndStopPreventsRestart() async throws {
        let input = Input()
        let monitor = input.monitor()
        input.center.post(name: .AVAudioEngineConfigurationChange, object: AVAudioEngine())
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(input.events, [])
        input.changeRoute()
        input.center.post(name: .AVAudioEngineConfigurationChange, object: input.engine)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause", "resume"])
        input.center.post(name: .AVAudioEngineConfigurationChange, object: input.engine)
        try await Task.sleep(for: .milliseconds(50))
        monitor.stop()
        input.changeRoute()
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause", "resume", "pause"])
    }

    func testResetAndFailedRestartReportAnError() async throws {
        let input = Input()
        input.refuse = true
        let monitor = input.monitor()
        defer { monitor.stop() }
        input.center.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause", "resume", "error"])
    }

    func testWatchdogRetriesOnceUntilBuffersMoveAgain() async throws {
        let input = Input()
        let monitor = input.monitor()
        defer { monitor.stop() }
        monitor.check(buffers: 3)
        monitor.check(buffers: 3, now: .now + .seconds(3))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(input.events, ["pause", "resume"])
        monitor.check(buffers: 4)
        monitor.check(buffers: 4, now: .now + .seconds(3))
        try await Task.sleep(for: .milliseconds(300))
        monitor.check(buffers: 4, now: .now + .seconds(3))
        XCTAssertEqual(input.events, ["pause", "resume", "pause", "resume", "error"])
    }

    func testReplacementTapsConvertNewInputRateAndDeliverNativeAudio() throws {
        let bytes = NSLock()
        final class Count: @unchecked Sendable { var value = 0 }
        for rate in [48_000, 44_100] {
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate)))
            buffer.frameLength = buffer.frameCapacity
            buffer.floatChannelData![0].update(repeating: 0.0625, count: rate)
            let input = AVReadOnlyAudioPCMBuffer(copying: buffer)
            let count = Count()
            let tap = MicCapture.Tap(output: .pcm16 { data in bytes.withLock { count.value += data.count } },
                                     sampleRate: Double(rate))
            XCTAssertEqual(tap.receive(input), 0.5)
            XCTAssertTrue((31_960...32_000).contains(bytes.withLock { count.value }))
            var nativeRate: Double?
            let native = MicCapture.Tap(output: .native { nativeRate = $0.format.sampleRate }, sampleRate: Double(rate))
            XCTAssertEqual(native.receive(input), 0.5)
            XCTAssertEqual(nativeRate, Double(rate))
        }
    }
}
