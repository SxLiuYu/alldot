import XCTest
import StardiveProtocol
@testable import RunnerClient

/// Drives the real phone through the runner at 127.0.0.1:8200 (a USB port forward) with the key
/// the Python client cached in ~/.ictrl/token.json. Runs only with STARDIVE_LIVE=1. It reads the
/// screen, opens Calculator, taps 7 there and always finishes by going home.
final class LiveRunnerTests: XCTestCase {
    func testCalculatorRoundTrip() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["STARDIVE_LIVE"] == "1", "set STARDIVE_LIVE=1 to drive the phone")
        let client = RunnerClient(credentials: try await storedCredentials())
        var failure: Error?
        do {
            try await calculatorRoundTrip(client)
        } catch {
            failure = error
        }
        try await timed("home") { try await client.perform(.home, decidedFrom: Observation(jpeg: nil, width: 0, height: 0, elements: [])) }
        if let failure { throw failure }
    }

    private func calculatorRoundTrip(_ client: RunnerClient) async throws {
        let info = try await timed("device_info") { try await client.call("device_info") }
        XCTAssertEqual(info["point_width"]?.doubleValue, 440)

        let first = try await timed("observe(includeImage: true)") { try await client.observe(includeImage: true) }
        XCTAssertEqual([first.width, first.height], [440, 956])
        XCTAssertGreaterThan(first.jpeg?.count ?? 0, 1000)
        XCTAssertEqual(first.jpeg?.prefix(2), Data([0xFF, 0xD8]), "a JPEG")
        print("live: first look at \(first.appBundleID): \(first.elements.count) elements, \(first.jpeg?.count ?? 0) B JPEG")

        try await timed("open Calculator") { try await client.perform(.open(app: "Calculator"), decidedFrom: first) }

        var calculator = first
        var seven: ScreenElement?
        for _ in 0..<10 where seven == nil {
            calculator = try await timed("observe(includeImage: false)") { try await client.observe(includeImage: false) }
            seven = calculator.elements.first { $0.label == "7" }
        }
        let key = try XCTUnwrap(seven, "Calculator's 7 key never appeared")
        XCTAssertEqual(calculator.appBundleID, "com.apple.calculator")
        let displayBefore = display(calculator)

        try await timed("tap element \(key.index) (7)") {
            try await client.perform(.tap(element: key.index), decidedFrom: calculator)
        }

        var after = calculator
        for _ in 0..<10 where display(after) == displayBefore {
            after = try await timed("observe(includeImage: true)") { try await client.observe(includeImage: true) }
        }
        print("live: display \(displayBefore ?? "?") -> \(display(after) ?? "?")")
        XCTAssertNotEqual(display(after), displayBefore, "tapping 7 changed the display")
        XCTAssertNotNil(after.jpeg)

        // Steady-state costs on one screen, and the two reads observe makes, each on its own.
        for _ in 0..<3 { _ = try await timed("observe(includeImage: false)") { try await client.observe(includeImage: false) } }
        for _ in 0..<3 { _ = try await timed("observe(includeImage: true)") { try await client.observe(includeImage: true) } }
        for _ in 0..<3 { _ = try await timed("page_source alone") { try await client.call("page_source", ["visible_only": true]) } }
        for _ in 0..<3 {
            _ = try await timed("screenshot alone") {
                try await client.call("screenshot", ["format": "jpeg", "scale": 1, "quality": 0.5])
            }
        }
    }

    private func display(_ observation: Observation) -> String? {
        observation.elements.first { $0.kind == "StaticText" && $0.label.hasPrefix("Edit field") }?.label
    }

    /// Runs `body`, printing how long it took.
    private func timed<T>(_ name: String, _ body: () async throws -> T) async throws -> T {
        let start = ContinuousClock.now
        let result = try await body()
        let elapsed = (ContinuousClock.now - start).components
        let ms = Double(elapsed.seconds) * 1000 + Double(elapsed.attoseconds) / 1e15
        print("live: \(name) \(String(format: "%.0f", ms)) ms")
        return result
    }

    /// The record the Python client keeps for this device: "device:<id>" with the id from
    /// GET /whoami, else the older entry named by address.
    private func storedCredentials() async throws -> RunnerCredentials {
        let storeURL = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".ictrl/token.json")
        let store = try JSONDecoder().decode([String: JSONValue].self, from: Data(contentsOf: storeURL))
        let (identity, _) = try await URLSession.shared.data(from: URL(string: "http://127.0.0.1:8200/whoami")!)
        let deviceID = try JSONDecoder().decode(JSONValue.self, from: identity)["device_id"]?.stringValue
        let record = try XCTUnwrap(deviceID.flatMap { store["device:\($0)"] } ?? store["127.0.0.1:8200"],
                                   "no key for this phone in ~/.ictrl/token.json; pair with ictrl_rpc.py first")
        return try JSONDecoder().decode(RunnerCredentials.self, from: JSONEncoder().encode(record))
    }
}
