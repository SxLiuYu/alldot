import XCTest
import StardiveProtocol
@testable import RunnerClient

/// The element list built from real `page_source{visible_only: true}` replies of the target phone,
/// kept in Core/Fixtures.
final class ElementListTests: XCTestCase {
    static let containerKinds: Set<String> = [
        "Other", "Window", "Application", "Group", "NavigationBar", "TabBar", "Toolbar", "Table",
        "CollectionView", "ScrollView", "Keyboard", "WebView",
    ]

    /// The same screen on a phone 430 points wide: its "=" key is missing from the tree too.
    func testCalculatorOnANarrowerPhone() throws {
        let elements = try fixtureElements("calculator-430", width: 430, height: 932)
        assertWellFormed(elements)
        XCTAssertEqual(elements.count, 53)
        let equals = try XCTUnwrap(elements.last)
        XCTAssertEqual(equals.label, ElementList.unlistedKeyLabel)
        XCTAssertEqual([equals.x, equals.y, equals.width, equals.height], [320, 822, 93, 48])
        XCTAssertEqual(elements.filter { $0.label == ElementList.unlistedKeyLabel }.count, 1)
    }

    func testCalculator() throws {
        let elements = try fixtureElements("calculator")
        assertWellFormed(elements)
        XCTAssertEqual(elements.count, 53)

        // The tree has no "=" key; the empty cell of the keypad grid is listed in its place.
        let equals = try XCTUnwrap(elements.last)
        XCTAssertEqual(equals.kind, "Key")
        XCTAssertEqual(equals.label, ElementList.unlistedKeyLabel)
        XCTAssertEqual([equals.x, equals.y, equals.width, equals.height], [328, 846, 96, 48])
        XCTAssertEqual(elements.filter { $0.label == ElementList.unlistedKeyLabel }.count, 1)

        let eight = try XCTUnwrap(elements.first { $0.label == "8" })
        XCTAssertEqual(eight.kind, "Key")
        XCTAssertEqual(eight.identifier, "Eight")
        XCTAssertEqual([eight.x, eight.y, eight.width, eight.height], [120, 678, 96, 48])
        XCTAssertEqual([eight.centerX, eight.centerY], [168, 702])

        XCTAssertEqual(elements.first?.label, "History")
        XCTAssertEqual(elements.first?.index, 1)
        XCTAssertTrue(elements.contains { $0.kind == "StaticText" && $0.label == "Edit field (0)" },
                      "the display shows its value")
        let shift = try XCTUnwrap(elements.first { $0.identifier == "Shift" })
        XCTAssertEqual(shift.kind, "Toggle", "Type41 is XCUIElement.ElementType.toggle")
        XCTAssertEqual(shift.label, "Secondary Functions (off)")
    }

    func testSettings() throws {
        let elements = try fixtureElements("settings")
        assertWellFormed(elements)

        let airplane = try XCTUnwrap(elements.first { $0.identifier == "com.apple.settings.airplaneMode" })
        XCTAssertEqual(airplane.kind, "Switch")
        XCTAssertEqual(airplane.label, "Airplane Mode (off)")
        XCTAssertEqual([airplane.x, airplane.y, airplane.width, airplane.height], [20, 351, 400, 50])

        XCTAssertFalse(elements.contains { $0.kind == "StaticText" && $0.label == "Airplane Mode" },
                       "the text inside the switch repeats its label")
        XCTAssertEqual(elements.filter { $0.kind == "Switch" }.count, 1, "the unlabelled inner switch is dropped")
        XCTAssertTrue(elements.contains { $0.kind == "Button" && $0.label == "Wi-Fi, HomeWiFi" })
        XCTAssertFalse(elements.contains { $0.label == "HomeWiFi" || $0.label == "Wi-Fi" },
                       "parts of the row's label are not listed again")
        XCTAssertFalse(elements.contains { $0.kind == "Image" }, "row icons and chevrons belong to their rows")
        XCTAssertFalse(elements.contains { $0.label.contains("scroll bar") })
        XCTAssertTrue(elements.contains { $0.kind == "SearchField" && $0.label == "Search" })
        XCTAssertEqual(elements.first?.label, "Settings")

        let camera = try XCTUnwrap(elements.first { $0.label == "Camera" })
        XCTAssertEqual([camera.y, camera.height], [936, 20], "clipped to the bottom of the screen")
    }

    func testClock() throws {
        let elements = try fixtureElements("clock")
        assertWellFormed(elements)

        let add = try XCTUnwrap(elements.first { $0.label == "Add" })
        XCTAssertEqual(add.kind, "Button")
        XCTAssertEqual([add.x, add.y, add.width, add.height], [380, 66, 36, 36])
        XCTAssertEqual(Array(elements.prefix(3).map(\.label)), ["Alarms", "Edit", "Add"])

        let alarm = try XCTUnwrap(elements.first { $0.kind == "Switch" && $0.label.hasPrefix("10:15") })
        XCTAssertEqual(alarm.label, "10:15, Alarm (off)")
        XCTAssertTrue(elements.contains { $0.kind == "Cell" && $0.label == "10:15, Alarm" })
        XCTAssertFalse(elements.contains { $0.kind == "StaticText" && ($0.label == "10:15" || $0.label == "Alarm") },
                       "the time and name repeat the cell's label")
        XCTAssertEqual(elements.filter { $0.kind == "Button" }.map(\.label).suffix(4),
                       ["World Clock", "Alarms", "Stopwatch", "Timers"])

        let firstCell = try XCTUnwrap(elements.first { $0.kind == "Cell" })
        XCTAssertEqual([firstCell.y, firstCell.height], [0, 88], "clipped to the top of the screen")
    }

    // MARK: - Reading the text format

    func testInsetSheetClipsTranslatedControlsAndDoesNotShiftSiblings() {
        let nodes = PageSource.parse("""
        Application, {{0, 0}, {956, 440}}
          Sheet, {{218, 40}, {520, 360}}
            Image, {{218, 40}, {520, 360}}
            Other, {{0, 0}, {520, 360}}
              NavigationBar, {{0, 8}, {520, 48}}
                Button, label: 'OK', {{460, 12}, {40, 40}}
              Image, label: 'Partial', {{-20, 340}, {80, 80}}
              Button, label: 'Hidden', {{20, 365}, {40, 40}}
            Button, label: 'Outside', {{240, 60}, {40, 40}}
        """)
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 956, height: 440))
        XCTAssertEqual(elements.map(\.label), ["OK", "Partial", "Outside"])
        XCTAssertEqual(elements.map(\.centerX), [698, 248, 260])
        XCTAssertEqual(elements.map(\.centerY), [72, 390, 80])
    }

    func testAbsoluteAndAmbiguousSubtreesStayInScreenPoints() {
        let nodes = PageSource.parse("""
        Application, {{0, 0}, {440, 956}}
          Other, id: 'TUINativePhotoPicker', {{0, 62}, {440, 894}}
            Other, {{0, 0}, {440, 894}}
              NavigationBar, {{0, 82}, {440, 96}}
                Button, label: 'Done', {{380, 120}, {36, 36}}
          Other, {{0, 100}, {440, 500}}
            Other, {{0, 0}, {440, 500}}
              Button, label: 'No evidence', {{0, 200}, {40, 40}}
          ScrollView, {{0, 100}, {440, 500}}
            Other, {{0, 100}, {440, 500}}
              Other, {{0, 0}, {440, 500}}
                NavigationBar, {{0, 20}, {440, 96}}
                  Button, label: 'Scrolling', {{0, 58}, {40, 40}}
          Other, {{0, 62}, {440, 894}}
            Other, {{0, 0}, {440, 956}}
              NavigationBar, {{0, 20}, {440, 96}}
                Button, label: 'Different size', {{0, 58}, {40, 40}}
        """)
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.centerY), [138, 220, 78, 78])
    }

    func testMalformedFramesDoNotBecomeTapTargets() {
        let nodes = PageSource.parse("""
        Application, {{0, 0}, {440, 956}}
          Button, label: 'Infinite', {{0, 0}, {inf, 60}}
          Button, label: 'Extra', {{20, bad, 30}, {50, 60}}
          Button, label: 'Valid', {{20, 30}, {50, 60}}
        """)
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.label), ["Valid"])
    }

    func testLabelsKeepCommasAndQuotes() {
        let nodes = PageSource.parse(
            "Application, label: 'Notes', {{0, 0}, {440, 956}}\n"
            + "  StaticText, label: 'It's 5, o'clock', value: 'a, 'b'', id: 'note.title', {{-4, 2}, {30, 40}}")
        XCTAssertEqual(nodes.count, 2)
        XCTAssertEqual(nodes[1], PageNode(depth: 1, kind: "StaticText", label: "It's 5, o'clock", value: "a, 'b'",
                                          identifier: "note.title", frame: Frame(x: -4, y: 2, width: 30, height: 40)))
    }

    func testALabelWithALineBreakContinuesOnTheNextLine() {
        let nodes = PageSource.parse("""
        Application, label: 'Messages', {{0, 0}, {440, 956}}
          Cell, label: 'Sam
        See you at 7, {{ok}}', {{0, 200}, {440, 72}}
          Button, label: 'Send', {{380, 880}, {44, 44}}
        """)
        XCTAssertEqual(nodes.map(\.kind), ["Application", "Cell", "Button"])
        XCTAssertEqual(nodes[1].label, "Sam\nSee you at 7, {{ok}}")
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.label), ["Sam See you at 7, {{ok}}", "Send"])
    }

    func testFieldsAppearInAnyCombination() {
        let nodes = PageSource.parse("""
        Other, {{0, 0}, {440, 956}}
          TextField, value: 'hello', {{20, 100}, {400, 44}}
          Image, id: 'magnifyingglass', {{20, 200}, {20, 20}}
          Type41, label: 'Bold', value: '1', {{20, 300}, {44, 44}}
        """)
        XCTAssertEqual(nodes.map(\.kind), ["Other", "TextField", "Image", "Toggle"])
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.label), ["hello", "", "Bold (on)"])
        XCTAssertEqual(elements[1].identifier, "magnifyingglass")
    }

    func testAKeypadWithSeveralEmptyCellsIsLeftAsItIs() {
        func key(_ index: Int, _ column: Double, _ row: Double) -> ScreenElement {
            ScreenElement(index: index, kind: "Key", label: "\(index)", x: 20 + column * 100, y: 500 + row * 60, width: 90, height: 50)
        }
        // A 3 by 3 grid with three cells empty: a deliberate layout, not a key the tree lost.
        let sparse = [key(1, 0, 0), key(2, 1, 0), key(3, 2, 0), key(4, 0, 1), key(5, 1, 1), key(6, 1, 2)]
        XCTAssertEqual(ElementList.addingUnlistedKeys(to: sparse), sparse)

        // One empty cell is filled, unless another element already covers it.
        let oneMissing = sparse + [key(7, 2, 1), key(8, 0, 2)]
        let filled = ElementList.addingUnlistedKeys(to: oneMissing)
        XCTAssertEqual(filled.count, 9)
        XCTAssertEqual(filled.last.map { [$0.x, $0.y] }, [220, 620])
        XCTAssertEqual(filled.last?.index, 9)
        let covering = ScreenElement(index: 9, kind: "Button", label: "Call", x: 220, y: 620, width: 90, height: 50)
        XCTAssertEqual(ElementList.addingUnlistedKeys(to: oneMissing + [covering]).count, 9)
    }

    func testKeyboardKeysAreLeftOut() {
        let nodes = PageSource.parse("""
        Application, label: 'Notes', {{0, 0}, {440, 956}}
          SearchField, label: 'Search', value: 'pizza', {{20, 120}, {400, 36}}
          Keyboard, {{0, 600}, {440, 356}}
            Other, {{0, 600}, {440, 356}}
              Key, label: 'q', {{4, 610}, {40, 48}}
              Button, label: 'search', {{340, 850}, {96, 48}}
          Button, label: 'Cancel', {{360, 70}, {70, 36}}
        """)
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.label), ["Search (pizza)", "Cancel"])
        XCTAssertEqual(elements.map(\.index), [1, 2])
    }

    func testOffScreenTinyAndDuplicateElementsAreLeftOut() {
        let nodes = PageSource.parse("""
        Application, label: 'App', {{0, 0}, {440, 956}}
          Button, label: 'Below', {{0, 960}, {440, 50}}
          Button, label: 'Sliver', {{0, 954}, {440, 50}}
          Button, label: 'Dot', {{200, 200}, {3, 3}}
          Button, label: 'Twice', {{10, 10}, {100, 40}}
          Button, label: 'Twice', {{10, 10}, {100, 40}}
          Button, {{10, 400}, {100, 40}}
        """)
        let elements = ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: 440, height: 956))
        XCTAssertEqual(elements.map(\.label), ["Twice"])
    }

    // MARK: - Helpers

    private func fixtureElements(_ name: String, width: Double = 440, height: Double = 956) throws -> [ScreenElement] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Fixtures/\(name)-page_source.json")
        let reply = try JSONDecoder().decode(JSONValue.self, from: Data(contentsOf: url))
        let source = try XCTUnwrap(reply["source"]?.stringValue)
        let nodes = PageSource.parse(source)
        XCTAssertEqual(nodes.count, source.split(separator: "\n").count, "every line of the fixture parses")
        let root = try XCTUnwrap(nodes.first { $0.kind == "Application" })
        XCTAssertEqual([root.frame.width, root.frame.height], [width, height])
        return ElementList.elements(from: nodes, screen: Frame(x: 0, y: 0, width: width, height: height))
    }

    private func assertWellFormed(_ elements: [ScreenElement], file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(elements.isEmpty, file: file, line: line)
        XCTAssertEqual(elements.map(\.index), Array(1...elements.count), "numbered from 1 in order", file: file, line: line)
        for element in elements {
            XCTAssertFalse(Self.containerKinds.contains(element.kind), "container listed: \(element)", file: file, line: line)
            XCTAssertFalse(element.label.isEmpty && element.identifier.isEmpty, "unnamed: \(element)", file: file, line: line)
            XCTAssertTrue(element.x >= 0 && element.y >= 0 && element.x + element.width <= 440
                          && element.y + element.height <= 956, "off screen: \(element)", file: file, line: line)
        }
    }
}
