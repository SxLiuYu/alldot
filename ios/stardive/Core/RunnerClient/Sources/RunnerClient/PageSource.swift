import Foundation

/// A rectangle in points, origin at the top left of the screen.
struct Frame: Equatable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double

    var maxX: Double { x + width }
    var maxY: Double { y + height }

    /// The overlap of the two rectangles; nil when they do not overlap.
    func intersection(_ other: Frame) -> Frame? {
        let left = max(x, other.x), top = max(y, other.y)
        let right = min(maxX, other.maxX), bottom = min(maxY, other.maxY)
        guard right > left, bottom > top else { return nil }
        return Frame(x: left, y: top, width: right - left, height: bottom - top)
    }

    /// Whether `other` lies inside this rectangle, allowing one point of slack on each side for the
    /// runner's rounding of frames to whole points.
    func contains(_ other: Frame) -> Bool {
        other.x >= x - 1 && other.y >= y - 1 && other.maxX <= maxX + 1 && other.maxY <= maxY + 1
    }
}

/// One element of the tree `page_source` returns.
struct PageNode: Equatable {
    /// Nesting level; the root is 0.
    var depth: Int
    /// The element type, such as "Button" or "StaticText". Types the runner prints only as a raw
    /// number ("Type41") are given their XCUIElement.ElementType name ("Toggle").
    var kind: String
    var label: String
    var value: String
    var identifier: String
    var frame: Frame
}

/// Reads the text tree that `page_source` returns.
///
/// The runner prints each element on one line, indented two spaces per level of nesting:
///
///     Type[, label: '<label>'][, value: '<value>'][, id: '<identifier>'], {{x, y}, {width, height}}
///
/// It escapes nothing (iCTRLUITests' `ICTRLBuildLine` and `describeSnapshot` insert the raw
/// strings), so a label may contain quotes, commas and line breaks. The reader therefore anchors
/// on the frame at the end of the record and peels the fields off from the right, and a record
/// whose first line does not end in a frame continues on the following lines (a label with a line
/// break). The one case the format cannot tell apart is a field absent while an earlier field's
/// text contains its marker, such as a label containing `, id: '` on an element without an id;
/// such a label is split at that marker.
enum PageSource {
    static func parse(_ text: String) -> [PageNode] {
        var nodes: [PageNode] = []
        var record: String?
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            if startsRecord(line) {
                record = String(line)
            } else if let started = record {
                record = started + "\n" + line
            } else {
                continue
            }
            if let finished = record, let node = node(from: finished) {
                nodes.append(node)
                record = nil
            }
        }
        return nodes
    }

    /// XCUIElement.ElementType names for the raw values the runner prints as "Type<number>".
    private static let typeNames: [String: String] = [
        "Type10": "RadioButton", "Type12": "CheckBox", "Type13": "DisclosureTriangle",
        "Type14": "PopUpButton", "Type15": "ComboBox", "Type16": "MenuButton", "Type17": "ToolbarButton",
        "Type34": "PageIndicator", "Type35": "ProgressIndicator", "Type36": "ActivityIndicator",
        "Type41": "Toggle", "Type54": "MenuItem", "Type59": "IncrementArrow", "Type60": "DecrementArrow",
        "Type62": "RatingIndicator", "Type63": "ValueIndicator", "Type74": "LevelIndicator",
        "Type79": "Stepper", "Type80": "Tab",
    ]

    /// Whether the line opens an element record: indentation, a type name, then a field or the frame.
    private static func startsRecord(_ line: Substring) -> Bool {
        let body = line.drop { $0 == " " }
        guard let first = body.first, first.isASCII, first.isUppercase else { return false }
        let rest = body.drop { $0.isASCII && ($0.isLetter || $0.isNumber) }
        return rest.hasPrefix(", label: '") || rest.hasPrefix(", value: '")
            || rest.hasPrefix(", id: '") || rest.hasPrefix(", {{")
    }

    /// Parses one complete record; nil when it does not end in a frame or its fields do not parse.
    private static func node(from record: String) -> PageNode? {
        let depth = record.prefix { $0 == " " }.count
        let body = record.dropFirst(depth)
        guard let frameMarker = body.range(of: ", {{", options: .backwards),
              let frame = frame(body[body.index(frameMarker.lowerBound, offsetBy: 2)...]) else { return nil }
        let head = body[..<frameMarker.lowerBound]
        let type = head.prefix { $0 != "," }
        var fields = head[type.endIndex...]
        var values: [String: String] = [:]
        for key in ["id", "value", "label"] {
            guard fields.hasSuffix("'"), let marker = fields.range(of: ", \(key): '", options: .backwards),
                  marker.upperBound < fields.endIndex else { continue }
            values[key] = String(fields[marker.upperBound..<fields.index(before: fields.endIndex)])
            fields = fields[..<marker.lowerBound]
        }
        guard fields.isEmpty, !type.isEmpty else { return nil }
        return PageNode(depth: depth / 2, kind: typeNames[String(type)] ?? String(type),
                        label: values["label"] ?? "", value: values["value"] ?? "",
                        identifier: values["id"] ?? "", frame: frame)
    }

    /// Parses exactly `{{x, y}, {width, height}}`.
    private static func frame(_ text: Substring) -> Frame? {
        guard text.hasPrefix("{{"), text.hasSuffix("}}") else { return nil }
        let pairs = text.dropFirst(2).dropLast(2).components(separatedBy: "}, {")
        guard pairs.count == 2 else { return nil }
        let origin = pairs[0].components(separatedBy: ", ")
        let size = pairs[1].components(separatedBy: ", ")
        guard origin.count == 2, size.count == 2,
              let x = Double(origin[0]), let y = Double(origin[1]),
              let width = Double(size[0]), let height = Double(size[1]),
              x.isFinite, y.isFinite, width.isFinite, height.isFinite else { return nil }
        return Frame(x: x, y: y, width: width, height: height)
    }
}
