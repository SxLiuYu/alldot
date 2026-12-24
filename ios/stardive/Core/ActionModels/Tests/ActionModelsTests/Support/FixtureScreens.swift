import Foundation
import StardiveProtocol

/// Real screens recorded from the phone, in Core/Fixtures, turned into observations.
///
/// The element list is a minimal reading of the runner's text page source, enough for these
/// tests: named, visible, tappable controls in tree order. The app uses the production parser.
enum FixtureScreens {
    static let directory = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Fixtures")

    static func calculator(withImage: Bool = true) throws -> Observation {
        try observation(named: "calculator", withImage: withImage)
    }

    static func clock(withImage: Bool = true) throws -> Observation {
        try observation(named: "clock", withImage: withImage)
    }

    static func observation(named name: String, withImage: Bool) throws -> Observation {
        let sourceData = try Data(contentsOf: directory.appendingPathComponent("\(name)-page_source.json"))
        let page = try JSONDecoder().decode(PageSource.self, from: sourceData)
        let jpeg = withImage ? try Data(contentsOf: directory.appendingPathComponent("\(name).jpg")) : nil
        return Observation(
            jpeg: jpeg,
            width: 440,
            height: 956,
            elements: elements(in: page.source, width: 440, height: 956),
            appBundleID: page.bundleID ?? ""
        )
    }

    private struct PageSource: Decodable {
        var source: String
        var bundleID: String?

        enum CodingKeys: String, CodingKey {
            case source
            case bundleID = "bundle_id"
        }
    }

    private static let kinds: Set<String> = [
        "Button", "Key", "Cell", "TextField", "SecureTextField", "SearchField", "Switch", "Link",
        "Icon", "Tab", "StaticText", "Slider", "TextView", "MenuItem",
    ]

    private static let linePattern = #/^\s*(\w+)(?:, label: '([^']*)')?(?:, value: '[^']*')?(?:, id: '([^']*)')?.*\{\{(-?[\d.]+), (-?[\d.]+)\}, \{([\d.]+), ([\d.]+)\}\}/#

    static func elements(in source: String, width: Double, height: Double) -> [ScreenElement] {
        var elements: [ScreenElement] = []
        for line in source.split(separator: "\n") {
            guard let match = line.firstMatch(of: linePattern),
                  kinds.contains(String(match.1)),
                  let x = Double(match.4), let y = Double(match.5), let w = Double(match.6), let h = Double(match.7),
                  w >= 4, h >= 4, x + w > 0, y + h > 0, x < width, y < height else { continue }
            let label = match.2.map(String.init) ?? ""
            let identifier = match.3.map(String.init) ?? ""
            guard !label.isEmpty || !identifier.isEmpty else { continue }
            elements.append(ScreenElement(index: elements.count + 1, kind: String(match.1), label: label,
                                          identifier: identifier, x: x, y: y, width: w, height: h))
        }
        return elements
    }
}
