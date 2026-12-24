import Foundation

/// Comparisons between transcripts of the same sentence at different moments. Case and
/// punctuation are ignored, since a recogniser revises both as it hears more.
enum Transcript {
    /// The words of `text` in lower case, without punctuation.
    static func words(_ text: String) -> [String] {
        text.lowercased()
            .replacingOccurrences(of: "'", with: "")
            .replacingOccurrences(of: "\u{2019}", with: "")
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
            .map(String.init)
    }

    static func sameWords(_ one: String, _ other: String) -> Bool {
        words(one) == words(other)
    }

    /// Whether `later` says everything `earlier` did and possibly more. The last word of
    /// `earlier` may have been cut off: "open Google Trans" is extended by "open Google Translate".
    static func extends(_ later: String, _ earlier: String) -> Bool {
        let earlier = words(earlier), later = words(later)
        guard let cutOff = earlier.last else { return true }
        guard later.count >= earlier.count, later[earlier.count - 1].hasPrefix(cutOff) else { return false }
        return Array(later.prefix(earlier.count - 1)) == Array(earlier.dropLast())
    }

    /// Whether the last word of `transcript`, which may be cut off or about to be followed by
    /// more of a name, could be part of `name`: "open Google" ends inside "Google Translate",
    /// and "open the calc" inside "Calculator".
    static func endsInside(_ transcript: String, name: String) -> Bool {
        guard let last = words(transcript).last else { return false }
        return words(name).contains { $0.hasPrefix(last) || last.hasPrefix($0) }
    }
}
