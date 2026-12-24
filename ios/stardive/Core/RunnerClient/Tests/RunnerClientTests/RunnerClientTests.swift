import XCTest
import StardiveProtocol
@testable import RunnerClient

/// Client behaviour that needs no runner.
final class RunnerClientTests: XCTestCase {
    let credentials = RunnerCredentials(key: Data(repeating: 7, count: 32), clientName: "tests")
    let observation = Observation(jpeg: nil, width: 440, height: 956, elements: [
        ScreenElement(index: 1, kind: "Key", label: "7", identifier: "Seven", x: 16, y: 678, width: 96, height: 48),
    ])

    func testCallingBeforePairingFails() async {
        let client = RunnerClient(credentials: nil)
        await assertThrows(RunnerError.notPaired) { _ = try await client.call("device_info") }
    }

    func testTappingAnUnlistedElementFailsWithoutCallingTheRunner() async {
        let client = RunnerClient(credentials: nil)
        await assertThrows(RunnerError.unknownElement(4, listed: 1)) {
            try await client.perform(.tap(element: 4), decidedFrom: self.observation)
        }
    }

    func testLoopActionsAreRefused() async {
        let client = RunnerClient(credentials: nil)
        await assertThrows(RunnerError.notAPhoneAction("confirm")) {
            try await client.perform(.confirm(what: "Delete the alarm"), decidedFrom: self.observation)
        }
        await assertThrows(RunnerError.notAPhoneAction("say")) {
            try await client.perform(.say(text: "It is 42"), decidedFrom: self.observation)
        }
        await assertThrows(RunnerError.notAPhoneAction("done")) {
            try await client.perform(.done(summary: "Opened Calculator"), decidedFrom: self.observation)
        }
    }

    func testWaitSleepsWithoutTheRunner() async throws {
        let client = RunnerClient(credentials: nil)
        let start = Date()
        try await client.perform(.wait(seconds: 0.2), decidedFrom: observation)
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(start), 0.2)
    }

    func testWaitTurnsAnyNumberIntoASleepItCanTake() async throws {
        // A model can write `wait inf` or `wait nan`; converting those to nanoseconds used to trap.
        XCTAssertEqual(RunnerClient.nanoseconds(waiting: 1.5), 1_500_000_000)
        XCTAssertEqual(RunnerClient.nanoseconds(waiting: -2), 0)
        XCTAssertEqual(RunnerClient.nanoseconds(waiting: .nan), 0)
        XCTAssertEqual(RunnerClient.nanoseconds(waiting: .infinity), 86_400_000_000_000)
        XCTAssertEqual(RunnerClient.nanoseconds(waiting: 1e30), 86_400_000_000_000)
        try await RunnerClient(credentials: nil).perform(.wait(seconds: .nan), decidedFrom: observation)

        let endless = Task { try await RunnerClient(credentials: nil).perform(.wait(seconds: .infinity), decidedFrom: self.observation) }
        endless.cancel()
        do {
            try await endless.value
            XCTFail("expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError, "got \(error)")
        }
    }

    func testTimeoutDescriptionsReadAnyNumberOfSeconds() {
        // Formatting an infinite or huge timeout used to trap in Int(_:).
        XCTAssertEqual(RunnerError.timeout(method: "tap", seconds: 30).errorDescription,
                       "The runner did not answer tap within 30 s; it may still complete it.")
        XCTAssertEqual(RunnerError.timeout(method: "tap", seconds: 0.25).errorDescription,
                       "The runner did not answer tap within 0.25 s; it may still complete it.")
        XCTAssertEqual(RunnerError.timeout(method: "pair", seconds: .infinity).errorDescription,
                       "The runner did not answer pair within inf s; it may still complete it.")
    }

    func testJSONKeepsNumbersAndBooleansApart() throws {
        let decoded = try JSONDecoder().decode(JSONValue.self, from: Data(#"[1, 0, true, false, 2.5, "1", null]"#.utf8))
        XCTAssertEqual(decoded, .array([.number(1), .number(0), .bool(true), .bool(false), .number(2.5), .string("1"), .null]))
    }

    func testANonListeningPortIsUnreachable() async throws {
        let client = RunnerClient(port: 1, credentials: credentials)
        do {
            _ = try await client.call("device_info", timeout: 5)
            XCTFail("expected an error")
        } catch RunnerError.unreachable(let detail) {
            XCTAssertTrue(detail.hasPrefix("127.0.0.1:1"), detail)
        }
    }

    func testHTTPErrorsMapToTheRunnersMeaning() {
        func error(_ status: Int, _ body: String) -> RunnerError {
            RunnerClient.httpError(status: status, body: Data(body.utf8))
        }
        XCTAssertEqual(error(403, #"{"error":{"code":"pair_denied","message":"User rejected or approval timed out"}}"#),
                       .pairingDenied("User rejected or approval timed out"))
        XCTAssertEqual(error(429, #"{"error":{"code":"pair_cooldown","message":"try again in 12s","retry_after":12}}"#),
                       .pairingBusy(retryAfterSeconds: 12, message: "try again in 12s"))
        XCTAssertEqual(error(401, #"{"error":{"code":"ts_skew","message":"Timestamp outside ±120s window","server_ts":1}}"#),
                       .unauthorized(code: "ts_skew", message: "Timestamp outside ±120s window"))
        XCTAssertEqual(error(403, #"{"error":{"code":"plain_forbidden","message":"Plain grant is localhost/USB only"}}"#),
                       .rejected(status: 403, code: "plain_forbidden", message: "Plain grant is localhost/USB only"))
        XCTAssertEqual(error(404, "Not Found"), .rejected(status: 404, code: "", message: "Not Found"))
    }

    private func assertThrows(_ expected: RunnerError, _ body: () async throws -> Void,
                              file: StaticString = #filePath, line: UInt = #line) async {
        do {
            try await body()
            XCTFail("expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? RunnerError, expected, file: file, line: line)
        }
    }
}
