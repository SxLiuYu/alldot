import XCTest
import StardiveProtocol
@testable import ActionModels

final class ActionLineTests: XCTestCase {
    func testCanonicalGrammar() {
        let cases: [(String, Action)] = [
            ("tap 12", .tap(element: 12)),
            ("tap_xy 376 870", .tapPoint(x: 376, y: 870)),
            ("tap_xy 12.5 -3", .tapPoint(x: 12.5, y: -3)),
            (#"type "hello world""#, .type(text: "hello world")),
            ("enter", .enter),
            ("swipe up", .swipe(.up)),
            ("swipe left", .swipe(.left)),
            ("home", .home),
            (#"open "Calculator""#, .open(app: "Calculator")),
            ("wait 2", .wait(seconds: 2)),
            ("wait 0.5", .wait(seconds: 0.5)),
            (#"confirm "Send the message to Sam""#, .confirm(what: "Send the message to Sam")),
            (#"say "It is 56""#, .say(text: "It is 56")),
            (#"done "Calculated 7 x 8""#, .done(summary: "Calculated 7 x 8")),
            ("done", .done(summary: "")),
        ]
        for (line, action) in cases {
            XCTAssertEqual(ActionLine.parse(line), action, line)
        }
    }

    func testBulletsNumberingAndMarkdown() {
        let cases: [(String, Action)] = [
            ("- tap 12", .tap(element: 12)),
            ("* tap 12", .tap(element: 12)),
            ("• tap 12", .tap(element: 12)),
            ("1. tap 12", .tap(element: 12)),
            ("2) tap 12", .tap(element: 12)),
            ("(3) tap 12", .tap(element: 12)),
            ("Step 4: tap 12", .tap(element: 12)),
            ("  - 5. `tap 12`", .tap(element: 12)),
            ("**tap 12**", .tap(element: 12)),
            ("`home`", .home),
            ("> enter", .enter),
            ("TAP 12", .tap(element: 12)),
            ("Swipe Down", .swipe(.down)),
        ]
        for (line, action) in cases {
            XCTAssertEqual(ActionLine.parse(line), action, line)
        }
    }

    func testTapVariants() {
        let cases: [(String, Action)] = [
            ("tap #12", .tap(element: 12)),
            ("tap [12]", .tap(element: 12)),
            ("tap(12)", .tap(element: 12)),
            ("tap <12>", .tap(element: 12)),
            ("tap: 12", .tap(element: 12)),
            ("tap 12.", .tap(element: 12)),
            ("tap 12 (the 7 key)", .tap(element: 12)),
            ("tap 12 - seven", .tap(element: 12)),
            ("tap 12 # Seven", .tap(element: 12)),
            (#"tap 12 "7""#, .tap(element: 12)),
            ("tap 376, 870", .tapPoint(x: 376, y: 870)),
            ("tap_xy 376, 870", .tapPoint(x: 376, y: 870)),
            ("tap_xy 376,870", .tapPoint(x: 376, y: 870)),
            ("tap_xy(376, 870)", .tapPoint(x: 376, y: 870)),
            ("tap_xy (376, 870).", .tapPoint(x: 376, y: 870)),
            ("tap_xy [376, 870]", .tapPoint(x: 376, y: 870)),
            ("tap_xy x=376 y=870", .tapPoint(x: 376, y: 870)),
            ("tap_xy x: 376, y: 870", .tapPoint(x: 376, y: 870)),
            ("tap_xy 376 870 (equals)", .tapPoint(x: 376, y: 870)),
            ("tap-xy 376 870", .tapPoint(x: 376, y: 870)),
            ("TAP_XY 376 870", .tapPoint(x: 376, y: 870)),
        ]
        for (line, action) in cases {
            XCTAssertEqual(ActionLine.parse(line), action, line)
        }
    }

    func testQuotes() {
        let cases: [(String, Action)] = [
            ("type 'hello'", .type(text: "hello")),
            ("type “hello”", .type(text: "hello")),
            ("type ‘hello’", .type(text: "hello")),
            ("type “hello\"", .type(text: "hello")),
            (#"type "say \"hi\" now""#, .type(text: #"say "hi" now"#)),
            (#"type "back\\slash""#, .type(text: #"back\slash"#)),
            (#"type "two\nlines""#, .type(text: "two\nlines")),
            (#"type "C:\temp""#, .type(text: #"C:\temp"#)),
            (#"say "The film "Dune" is on""#, .say(text: #"The film "Dune" is on"#)),
            ("say 'It's 56'", .say(text: "It's 56")),
            ("say ‘It’s 56’", .say(text: "It’s 56")),
            (#"type "she said 'no'""#, .type(text: "she said 'no'")),
            (#"type """#, .type(text: "")),
            (#"type "  spaced  ""#, .type(text: "  spaced  ")),
            (#"type "unterminated"#, .type(text: "unterminated")),
            (#"type("in parens")"#, .type(text: "in parens")),
            (#"type: "after colon""#, .type(text: "after colon")),
            (#"type "hello"."#, .type(text: "hello")),
            (#"type "a (b)""#, .type(text: "a (b)")),
            (#"open "Safari"."#, .open(app: "Safari")),
            (#"confirm """#, .confirm(what: "")),
        ]
        for (line, action) in cases {
            XCTAssertEqual(ActionLine.parse(line), action, line)
        }
    }

    func testBareTextArguments() {
        let cases: [(String, Action)] = [
            ("open Safari", .open(app: "Safari")),
            ("open Safari.", .open(app: "Safari")),
            ("say It is 56.", .say(text: "It is 56")),
            ("done.", .done(summary: "")),
            ("Done!", .done(summary: "")),
            ("done: Calculated", .done(summary: "Calculated")),
            ("confirm", .confirm(what: "")),
            ("confirm Pay 5 dollars", .confirm(what: "Pay 5 dollars")),
            ("wait", .wait(seconds: 1)),
            ("wait 2s", .wait(seconds: 2)),
            ("wait 1.5 seconds.", .wait(seconds: 1.5)),
            ("swipe 'up'", .swipe(.up)),
            ("swipe(up)", .swipe(.up)),
            ("home.", .home),
            ("enter()", .enter),
        ]
        for (line, action) in cases {
            XCTAssertEqual(ActionLine.parse(line), action, line)
        }
    }

    func testLinesThatAreNotActions() {
        let lines = [
            "", "   ", "```", "```text", "Here are the actions:", "Sure!", "<think>",
            "tap 12 would be the 7 key", "tap the 7 key", "Type the number", "type hello",
            "Enter the number", "home screen", "tap 0", "tap", "tap_xy 376", "swipe sideways",
            "swipe up to see more", "wait for the page", "open", "say", "tapped 12", "tap12",
            "12", "7 times 8 is 56", "Thinking: tap 12",
        ]
        for line in lines {
            XCTAssertNil(ActionLine.parse(line), line)
        }
    }

    func testFormatIsCanonicalAndRoundTrips() {
        let actions: [Action] = [
            .tap(element: 3), .tapPoint(x: 376, y: 870), .tapPoint(x: 10.5, y: -2), .type(text: #"a "quoted" \ line"# + "\nnext"),
            .enter, .swipe(.right), .home, .open(app: "Calculator"), .wait(seconds: 1.5),
            .confirm(what: "Delete the alarm"), .say(text: "It's 56"), .done(summary: "Done it"), .done(summary: ""),
        ]
        XCTAssertEqual(ActionLine.format(.tapPoint(x: 376, y: 870)), "tap_xy 376 870")
        XCTAssertEqual(ActionLine.format(.type(text: #"say "hi""#)), #"type "say \"hi\"""#)
        XCTAssertEqual(ActionLine.format(.done(summary: "")), "done")
        for action in actions {
            XCTAssertEqual(ActionLine.parse(ActionLine.format(action)), action, ActionLine.format(action))
        }
    }
}
