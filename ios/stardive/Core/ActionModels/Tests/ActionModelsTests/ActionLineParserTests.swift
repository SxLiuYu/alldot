import XCTest
import StardiveProtocol
@testable import ActionModels

final class ActionLineParserTests: XCTestCase {
    /// A realistic reply with the quirks models produce: a fence, numbering, blank lines,
    /// typographic and escaped quotes, CRLF, and a final line with no newline.
    private let reply = """
    ```
    1. tap 37
    2. tap #40\r
    - tap_xy(376, 870)

    type "say \\"hi\\" to Sam"
    confirm “Send the message”
    ```
    done "Sent"
    """

    private let expected: [Action] = [
        .tap(element: 37),
        .tap(element: 40),
        .tapPoint(x: 376, y: 870),
        .type(text: #"say "hi" to Sam"#),
        .confirm(what: "Send the message"),
        .done(summary: "Sent"),
    ]

    func testWholeReplyAtOnce() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed(reply) + parser.finish(), expected)
    }

    func testEverySplitIntoTwoDeltas() {
        for offset in 0...reply.count {
            let split = reply.index(reply.startIndex, offsetBy: offset)
            var parser = ActionLineParser()
            let actions = parser.feed(String(reply[..<split])) + parser.feed(String(reply[split...])) + parser.finish()
            XCTAssertEqual(actions, expected, "split at \(offset)")
        }
    }

    func testOneCharacterAtATime() {
        var parser = ActionLineParser()
        var actions: [Action] = []
        for character in reply { actions += parser.feed(String(character)) }
        XCTAssertEqual(actions + parser.finish(), expected)
    }

    func testActionIsEmittedTheMomentItsLineEnds() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed("tap 3"), [])
        XCTAssertEqual(parser.feed("7"), [])
        XCTAssertEqual(parser.feed("\ntap_xy 376"), [.tap(element: 37)])
        XCTAssertEqual(parser.feed(" 870\n"), [.tapPoint(x: 376, y: 870)])
        XCTAssertEqual(parser.finish(), [])
    }

    func testEverySplitOfAQuotedStringWithEscapesAndTypographicQuotes() {
        let line = #"type “He said \"it’s 5\" — ok”"# + "\n"
        for offset in 0...line.count {
            let split = line.index(line.startIndex, offsetBy: offset)
            var parser = ActionLineParser()
            let actions = parser.feed(String(line[..<split])) + parser.feed(String(line[split...]))
            XCTAssertEqual(actions, [.type(text: #"He said "it’s 5" — ok"#)], "split at \(offset)")
        }
    }

    func testCarriageReturnAndLineFeedInSeparateDeltas() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed("home\r"), [.home])
        XCTAssertEqual(parser.feed("\nenter\r"), [.enter])
        XCTAssertEqual(parser.feed("\n"), [])
    }

    func testFinishFlushesTheUnterminatedLineOnce() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed("swipe up\ndone"), [.swipe(.up)])
        XCTAssertEqual(parser.finish(), [.done(summary: "")])
        XCTAssertEqual(parser.finish(), [])
    }

    func testNonActionLinesAreSkipped() {
        var parser = ActionLineParser()
        let text = "Here is what I will do:\n\ntap 12\nThis taps seven.\n```text\nhome\n```\n"
        XCTAssertEqual(parser.feed(text) + parser.finish(), [.tap(element: 12), .home])
    }

    /// Recorded from inkling-2-small on Cerebras: the newline between two actions was dropped.
    func testActionsRunTogetherAfterANumberAreSplit() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed("tap 38tap_xy 376 905\n"), [.tap(element: 38), .tapPoint(x: 376, y: 905)])
        XCTAssertEqual(parser.feed("tap 12done\n"), [.tap(element: 12), .done(summary: "")])
        XCTAssertEqual(parser.feed("wait 2seconds\n"), [.wait(seconds: 2)])
        XCTAssertEqual(parser.feed(#"say "Room 12done""# + "\n"), [.say(text: "Room 12done")])
        XCTAssertEqual(parser.feed("tap 12would tap 13\n"), [])
    }

    /// `ActionLine.parse` reads ", tap 40" after "tap 37" as a note, so on its own it would drop
    /// every action after the first.
    func testActionsSeparatedByCommasOrSemicolonsAreAllRead() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed("tap 37, tap 40,tap 38; tap_xy 376 870;  done\n"), [
            .tap(element: 37), .tap(element: 40), .tap(element: 38), .tapPoint(x: 376, y: 870), .done(summary: ""),
        ])
        XCTAssertEqual(parser.feed("swipe up; home\n"), [.swipe(.up), .home])
        XCTAssertEqual(parser.feed("tap_xy 376, 870\n"), [.tapPoint(x: 376, y: 870)])
        XCTAssertEqual(parser.feed("tap 12, the seven\n"), [.tap(element: 12)])
        XCTAssertEqual(parser.feed("tap 12, then tap 13\n"), [.tap(element: 12)], "a piece that is not an action keeps the line whole")
    }

    func testTextIsNeverSplit() {
        var parser = ActionLineParser()
        XCTAssertEqual(parser.feed(#"type "milk, eggs; tap 3""# + "\n"), [.type(text: "milk, eggs; tap 3")])
        XCTAssertEqual(parser.feed(#"say "Done, tap the button 2done""# + "\n"), [.say(text: "Done, tap the button 2done")])
        XCTAssertEqual(parser.feed("done Tapped 7, typed 8\n"), [.done(summary: "Tapped 7, typed 8")])
    }
}
