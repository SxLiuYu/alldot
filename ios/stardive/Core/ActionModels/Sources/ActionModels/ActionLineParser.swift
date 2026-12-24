import StardiveProtocol

/// Turns streamed model text into actions as soon as each line is complete.
///
/// Feed it the text deltas in order. A line ends at any newline ("\n", "\r\n" or "\r"); lines
/// that are not actions are skipped (see `ActionLine.parse`). A line holding several actions is
/// read as all of them when they are run together after a number, as in "tap 38tap_xy 376 905"
/// (Cerebras sometimes drops the newline between them), or separated by "," or ";", as in
/// "tap 37, tap 40". The text of `type`, `say`, `open`, `confirm` and `done` is never split.
public struct ActionLineParser: Sendable {
    private var pending = ""

    public init() {}

    /// Adds a text delta and returns the actions on the lines it completed, in order.
    public mutating func feed(_ delta: String) -> [Action] {
        pending += delta
        var actions: [Action] = []
        while let newline = pending.firstIndex(where: \.isNewline) {
            actions += Self.actions(onLine: pending[..<newline])
            pending.removeSubrange(...newline)
        }
        return actions
    }

    /// Parses the final line, which the stream ended without terminating, and clears it.
    public mutating func finish() -> [Action] {
        defer { pending = "" }
        return Self.actions(onLine: pending[...])
    }

    private static let keywords = ["tap", "type", "enter", "swipe", "home", "open", "wait", "confirm", "say", "done"]

    /// The actions on `line`: the pieces of a split line when there are two or more and every
    /// one parses, or else the line read as one action, or none.
    ///
    /// A line that reads as one action carrying text is kept whole. Any other single action is
    /// still tried as a split, since `ActionLine.parse` takes ", tap 40" after "tap 37" for a note.
    private static func actions(onLine line: Substring) -> [Action] {
        let whole = ActionLine.parse(String(line))
        if let whole, carriesText(whole) { return [whole] }
        let pieces = split(line)
        if pieces.count > 1 {
            let actions = pieces.compactMap { ActionLine.parse(String($0)) }
            if actions.count == pieces.count { return actions }
        }
        return whole.map { [$0] } ?? []
    }

    /// `line` cut before each keyword that directly follows a digit, or follows "," or ";" and
    /// any spaces.
    private static func split(_ line: Substring) -> [Substring] {
        var pieces: [Substring] = []
        var start = line.startIndex
        var index = line.startIndex
        while index < line.endIndex {
            var next = line.index(after: index)
            if line[index] == "," || line[index] == ";" {
                next = line[next...].firstIndex { !$0.isWhitespace } ?? line.endIndex
            } else if !line[index].isNumber {
                index = next
                continue
            }
            if next < line.endIndex, startsWithKeyword(line[next...]) {
                pieces.append(line[start..<next])
                start = next
            }
            index = next
        }
        pieces.append(line[start...])
        return pieces
    }

    private static func carriesText(_ action: Action) -> Bool {
        switch action {
        case .type, .say, .open, .confirm, .done: true
        default: false
        }
    }

    private static func startsWithKeyword(_ text: Substring) -> Bool {
        let word = text.prefix { $0.isLetter }.lowercased()
        return keywords.contains(word)
    }
}
