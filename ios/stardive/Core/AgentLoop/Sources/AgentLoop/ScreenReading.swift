import Foundation
import StardiveProtocol

extension ScreenElement {
    /// A keyboard or keypad key. Tapping one enters a character and leaves the layout alone.
    var isKey: Bool { kind == "Key" }

    /// A field that takes the keyboard when tapped.
    var isTextInput: Bool { ["TextField", "SecureTextField", "SearchField", "TextView"].contains(kind) }

    /// An on/off control. Tapping one changes a setting; it never sends or deletes.
    var isToggle: Bool { kind == "Switch" || kind == "Toggle" }

    func contains(x pointX: Double, y pointY: Double) -> Bool {
        pointX >= x && pointX <= x + width && pointY >= y && pointY <= y + height
    }
}

extension Observation {
    /// Every listed element whose frame contains the point, smallest first.
    func elements(atX x: Double, y: Double) -> [ScreenElement] {
        elements
            .filter { $0.contains(x: x, y: y) }
            .sorted { $0.width * $0.height < $1.width * $1.height }
    }

    /// The smallest listed element whose frame contains the point: the control a tap there
    /// most plausibly lands on. Nil when no listed element covers the point.
    func element(atX x: Double, y: Double) -> ScreenElement? {
        elements(atX: x, y: y).first
    }

    /// The element a tap acts on; nil for other actions and for taps that hit nothing listed.
    func target(of action: Action) -> ScreenElement? {
        switch action {
        case .tap(let index): element(index)
        case .tapPoint(let x, let y): element(atX: x, y: y)
        default: nil
        }
    }

    /// Where a tap touches the screen: the centre of a listed element, or the point given. Nil
    /// for other actions and for an element number that is not listed.
    func point(of action: Action) -> (x: Double, y: Double)? {
        switch action {
        case .tap(let index): element(index).map { ($0.centerX, $0.centerY) }
        case .tapPoint(let x, let y): (x, y)
        default: nil
        }
    }

    /// Whether a point is a key of the keypad or keyboard on screen, including a key the
    /// element list left out (Calculator's "=" is one).
    ///
    /// The keypad is the box around every listed key. A point inside it is a key unless it
    /// lands on a listed control that sits inside the keypad and is not a key, such as the
    /// keyboard's Return button. A larger element that merely contains the keypad is a backdrop
    /// and does not count.
    func isOnKeypad(x: Double, y: Double) -> Bool {
        let keys = elements.filter(\.isKey)
        guard let first = keys.first else { return false }
        var left = first.x, top = first.y, right = first.x + first.width, bottom = first.y + first.height
        for key in keys.dropFirst() {
            left = min(left, key.x)
            top = min(top, key.y)
            right = max(right, key.x + key.width)
            bottom = max(bottom, key.y + key.height)
        }
        guard x >= left, x <= right, y >= top, y <= bottom else { return false }
        guard let hit = element(atX: x, y: y), !hit.isKey else { return true }
        let hitIsInsideKeypad = hit.x >= left && hit.y >= top && hit.x + hit.width <= right && hit.y + hit.height <= bottom
        return !hitIsInsideKeypad
    }

    /// Whether a visible text input already shows `text` as its value. The phone client folds
    /// a field's value into its label as `"Name (value)"` or just `value` when unnamed.
    func alreadyContainsTypedText(_ text: String) -> Bool {
        let wanted = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !wanted.isEmpty else { return false }
        return elements.contains { element in
            guard element.isTextInput else { return false }
            return element.label == wanted || element.label.hasSuffix(" (\(wanted))")
        }
    }

    /// Why `action` cannot be performed on this screen, or nil when it can be attempted.
    func problem(with action: Action) -> String? {
        switch action {
        case .tap(let index) where element(index) == nil:
            "there is no element \(index) on the screen"
        case .tapPoint(let x, let y) where x < 0 || y < 0 || x > width || y > height:
            "the point is off the screen"
        default:
            nil
        }
    }
}
