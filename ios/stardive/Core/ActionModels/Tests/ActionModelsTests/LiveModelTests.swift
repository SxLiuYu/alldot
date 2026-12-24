import XCTest
import StardiveProtocol
@testable import ActionModels

/// Runs each preset against its real endpoint on the Calculator fixture. Skipped unless the
/// key is in the environment: `source tools/dev-keys.sh && swift test --filter LiveModelTests`.
/// Each test makes one request; mind the shared quotas.
final class LiveModelTests: XCTestCase {
    func testDeepSeekFlash() async throws {
        try await assertWorksOutSevenTimesEight(.deepSeekFlash(apiKey: key("OPENROUTER_API_KEY")))
    }

    func testTerraFast() async throws {
        try await assertWorksOutSevenTimesEight(.terraFast(apiKey: key("OPENROUTER_API_KEY")))
    }

    func testInkling() async throws {
        try await assertWorksOutSevenTimesEight(.inkling(apiKey: key("CEREBRAS_API_KEY")))
    }

    func testTerra() async throws {
        try await assertWorksOutSevenTimesEight(.terra(apiKey: key("GMI_API_KEY")))
    }

    func testFlashLite() async throws {
        try await assertWorksOutSevenTimesEight(.flashLite(apiKey: key("GMI_API_KEY")))
    }

    private func key(_ variable: String) throws -> String {
        guard let key = ProcessInfo.processInfo.environment[variable], !key.isEmpty else {
            throw XCTSkip("\(variable) is not set")
        }
        return key
    }

    /// The equals key is missing from the fixture's element list, so the last tap must be a
    /// point inside it: 96 by 48 points centred on (376, 870).
    private func assertWorksOutSevenTimesEight(_ model: ChatCompletionsActionModel) async throws {
        let observation = try FixtureScreens.calculator()
        func key(_ label: String) throws -> Int { try XCTUnwrap(observation.elements.first { $0.label == label }).index }

        var actions: [Action] = []
        var timing: ModelTiming?
        for try await event in model.actions(for: ModelRequest(instruction: "Work out 7 times 8", observation: observation)) {
            switch event {
            case .action(let action): actions.append(action)
            case .finished(let finished): timing = finished
            }
        }
        let summary = try XCTUnwrap(timing)
        print(String(
            format: "%@: first token %.0f ms, first action %.0f ms, total %.0f ms, tokens %d in %d out; %@",
            model.name, summary.firstTokenMs, summary.firstActionMs, summary.totalMs, summary.promptTokens,
            summary.completionTokens, actions.map(ActionLine.format).joined(separator: " | ")
        ))

        let taps = actions.filter(\.touchesPhone)
        XCTAssertEqual(Array(taps.prefix(3)), [.tap(element: try key("7")), .tap(element: try key("Multiply")), .tap(element: try key("8"))])
        XCTAssertEqual(taps.count, 4, "expected exactly four taps")
        guard taps.count >= 4, case .tapPoint(let x, let y) = taps[3] else {
            return XCTFail("the fourth tap should be a point tap on equals")
        }
        XCTAssertEqual(x, 376, accuracy: 48, "equals x")
        XCTAssertEqual(y, 870, accuracy: 24, "equals y")
    }
}
