import Foundation
import StardiveProtocol

/// Turns Soniox's token stream into speech events: a partial whenever the text of the utterance in
/// progress changes, and one utterance per endpoint.
///
/// The utterance in progress is its final tokens followed by the latest non-final ones. It ends at
/// Soniox's `<end>` or `<fin>` marker, or locally when its text has not changed for the fallback
/// delay. Time is passed in, so tests drive the fallback with their own instants.
struct UtteranceAssembler {
    /// See `SonioxEndpointSettings.fallbackDelay`.
    let fallbackDelay: Duration?

    private var finalText = ""
    private var provisionalText = ""
    /// The last partial emitted, or "" once the utterance it belonged to has ended.
    private var shownText = ""
    private var lastChange: ContinuousClock.Instant?
    /// After a local endpoint: tokens up to the `<fin>` that answers its finalize request repeat
    /// the utterance already emitted.
    private var discardingUntilFinalized = false
    /// After a stream restart: the new stream re-transcribes audio whose words are already shown,
    /// so partials that only regrow the shown text are held back.
    private var regrowing = false
    /// After a stream restart that kept final words: Soniox begins each stream's text without a
    /// leading space, so the new stream's first word needs one to stay apart from those words.
    private var separateNextWord = false

    init(fallbackDelay: Duration?) {
        self.fallbackDelay = fallbackDelay
    }

    /// The text of the utterance in progress, trimmed.
    var text: String { Self.trimmed(finalText + provisionalText) }

    /// When the fallback will end the utterance in progress, if it has any text.
    var fallbackDeadline: ContinuousClock.Instant? {
        guard let fallbackDelay, let lastChange, !text.isEmpty else { return nil }
        return lastChange + fallbackDelay
    }

    /// Applies the tokens of one response received at `now` and returns the events to emit, in order.
    mutating func consume(_ tokens: [SonioxToken], at now: ContinuousClock.Instant) -> [SpeechEvent] {
        var events: [SpeechEvent] = []
        let before = text
        provisionalText = ""
        for token in tokens {
            if discardingUntilFinalized {
                if token.isFinal, token.text == SonioxToken.finalizeMarker { discardingUntilFinalized = false }
                continue
            }
            if token.isMarker {
                if token.isFinal, let utterance = endUtterance() { events.append(utterance) }
            } else if token.isFinal {
                finalText += separated(token.text)
                if !token.text.isEmpty { separateNextWord = false }
            } else {
                provisionalText += provisionalText.isEmpty ? separated(token.text) : token.text
            }
        }
        let current = text
        // A new utterance that began in this response starts its own clock.
        if current != before || lastChange == nil { lastChange = now }
        if current != shownText, !(regrowing && shownText.hasPrefix(current)) {
            regrowing = false
            shownText = current
            events.append(.partial(current))
        }
        return events
    }

    /// Ends the utterance in progress if its text has not changed since `now - fallbackDelay`.
    /// The caller sends Soniox a finalize request with it; Soniox then re-sends this utterance's
    /// words as final tokens up to a `<fin>` marker, and those are dropped.
    mutating func expireFallback(at now: ContinuousClock.Instant) -> SpeechEvent? {
        guard let deadline = fallbackDeadline, now >= deadline else { return nil }
        discardingUntilFinalized = true
        return endUtterance(includingProvisional: true)
    }

    /// A replacement stream started at `now`. It is sent the previous stream's unconfirmed audio,
    /// which produced the tentative words, so they are forgotten and transcribed afresh. The
    /// fallback delay restarts, giving the new stream time to catch up.
    mutating func streamRestarted(at now: ContinuousClock.Instant) {
        provisionalText = ""
        discardingUntilFinalized = false
        regrowing = true
        separateNextWord = finalText.last.map { !$0.isWhitespace } ?? false
        lastChange = now
    }

    /// Ends the session: whatever text is pending becomes the last utterance.
    mutating func finish() -> SpeechEvent? {
        endUtterance(includingProvisional: true)
    }

    private mutating func endUtterance(includingProvisional: Bool = false) -> SpeechEvent? {
        let utterance = Self.trimmed(includingProvisional ? finalText + provisionalText : finalText)
        finalText = ""
        provisionalText = ""
        shownText = ""
        regrowing = false
        separateNextWord = false
        lastChange = nil
        // A stray "." or "?" is not something the user said.
        guard utterance.unicodeScalars.contains(where: CharacterSet.alphanumerics.contains) else { return nil }
        return .utterance(utterance)
    }

    /// `text` with a space in front when it begins the first word of a replacement stream that
    /// continues final words. Punctuation and text that already starts with a space are left alone.
    private func separated(_ text: String) -> String {
        guard separateNextWord, let first = text.first, first.isLetter || first.isNumber else { return text }
        return " " + text
    }

    private static func trimmed(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
