import XCTest
import StardiveProtocol
@testable import AgentLoop

/// The model sometimes repeats a `type` line while the field already shows that text.
final class DuplicateTypeTests: XCTestCase {
    private func notes(_ fieldLabel: String) -> Observation {
        Screens.screen(app: "com.apple.mobilenotes", [
            ScreenElement(index: 1, kind: "TextView", label: fieldLabel, x: 20, y: 100, width: 400, height: 200),
            ScreenElement(index: 2, kind: "Button", label: "Done", x: 350, y: 60, width: 70, height: 44),
        ])
    }

    func testATypeWhoseTextIsAlreadyInTheFieldIsSkipped() async {
        let h = Harness(screen: notes("你好测试"))
        h.model.reply(.type(text: "你好测试"), .done(summary: "Typed"))

        await h.say("在备忘录输入你好测试")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [])
        XCTAssertEqual(h.model.requests.count, 1)
        XCTAssertEqual(h.statusLines.last, "listening Listening")
    }

    func testPlaceholderAndValueLabelAlsoCountsAsAlreadyTyped() async {
        let h = Harness(screen: notes("Note (你好测试)"))
        h.model.reply(.type(text: "你好测试"), .done(summary: "Typed"))

        await h.say("在备忘录输入你好测试")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [])
    }

    func testATypeWithNewTextStillRuns() async {
        let h = Harness(screen: notes("你好"))
        h.model.reply(.type(text: "你好测试"), .done(summary: "Typed"))

        await h.say("在备忘录输入你好测试")
        await h.backToListening()

        XCTAssertEqual(h.phone.performed.values, [.type(text: "你好测试")])
    }
}
