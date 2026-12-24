import StardiveProtocol

/// The deterministic check, outside the model, for actions that send, post, pay, buy or delete.
/// The loop runs a cancellable countdown before any action this gate flags, whether or not the
/// model asked for one with `confirm`.
///
/// Taps are judged by every listed element under the point touched (the centre of the element
/// for `tap`), because a tap on the price text inside a "Pay" button presses the button. An
/// element's label and identifier are split into words, so "sendButton" and "Place Order" match
/// and "Posts" or "Payments" do not. Three kinds of element are never flagged, and a tap aimed
/// at one is never risky: keys (the keyboard's and Calculator's "Delete" erase a character),
/// text fields (tapping "Reply" or "Message" only focuses it) and switches. A label longer than
/// `longestControlName` words is content, such as a mail preview that happens to say "confirm",
/// and only its identifier is checked.
///
/// `enter` has no target element, and whether Return sends depends on the app. It is flagged
/// when the observed screen looks like a place where Return commits something: a control named
/// for sending or paying is visible (including a keyboard Return key that reads "Send"), or a
/// text field is named like a message box ("Message", "iMessage", "Reply", "Add a comment").
/// A text field's label is read whatever its length, because a phone client may append the
/// field's contents to its name ("Message (the draft so far)").
/// A search field on a screen with none of those is not flagged, so ordinary searches run
/// without a countdown. Where Return only adds a line (iMessage) the countdown is a false alarm
/// that costs three seconds; that is the side this gate errs on.
enum RiskGate {
    /// What is about to happen, when `action` needs a countdown; nil when it does not.
    static func risk(of action: Action, in observation: Observation) -> String? {
        switch action {
        case .tap, .tapPoint:
            guard let target = observation.target(of: action), !isNeverRisky(target),
                  let point = observation.point(of: action),
                  let risky = observation.elements(atX: point.x, y: point.y).first(where: { element in
                      !isNeverRisky(element)
                          && names(of: element).contains { mentions($0, committing) || mentions($0, deleting) }
                  })
            else { return nil }
            return "Tap \(risky.label.isEmpty ? risky.identifier : risky.label)"
        case .enter:
            return commitsOnReturn(observation) ? "Send with the Return key" : nil
        default:
            return nil
        }
    }

    static let longestControlName = 6

    /// Whole-label length cap so a long Chinese message preview (one "word" to `words(in:)`)
    /// is treated as content, not as the name of a control.
    private static let longestControlNameCharacters = 24

    /// Words and phrases that name sending, posting, paying or buying. Chinese labels are
    /// matched by substring so "确认支付" and "立即发送" are caught too.
    private static let committing: [[String]] = [
        ["send"], ["resend"], ["post"], ["repost"], ["reply"], ["tweet"], ["retweet"], ["publish"], ["submit"],
        ["pay"], ["buy"], ["purchase"], ["subscribe"], ["donate"], ["checkout"], ["transfer"], ["confirm"],
        ["place", "order"], ["order", "now"], ["complete", "order"],
        ["发送"], ["发表"], ["发布"], ["提交"], ["支付"], ["付款"], ["购买"], ["下单"], ["转账"],
        ["充值"], ["打赏"], ["订阅"], ["订购"], ["结算"], ["确认支付"], ["确认付款"], ["确认购买"],
        ["确认订单"], ["确认发送"], ["确认提交"], ["确认转账"], ["确认下单"], ["立即支付"], ["立即购买"],
        ["立即下单"], ["提交订单"], ["去支付"],
    ]

    /// Words that name destroying something.
    private static let deleting: [[String]] = [
        ["delete"], ["remove"], ["erase"], ["trash"],
        ["删除"], ["移除"], ["清空"], ["清除"], ["丢弃"], ["销毁"], ["注销"], ["抹掉"],
    ]

    /// Words in a text field's name that mark it as a message or comment box.
    private static let messaging: [[String]] = [
        ["message"], ["imessage"], ["reply"], ["comment"], ["chat"], ["send"], ["post"], ["tweet"],
        ["消息"], ["聊天"], ["评论"], ["回复"], ["发送"],
    ]

    private static func isNeverRisky(_ element: ScreenElement) -> Bool {
        element.isKey || element.isTextInput || element.isToggle
    }

    private static func commitsOnReturn(_ observation: Observation) -> Bool {
        observation.elements.contains { element in
            let vocabulary = element.isTextInput ? messaging : committing
            return !element.isToggle && names(of: element).contains { mentions($0, vocabulary) }
        }
    }

    /// The word lists that name an element: its label, unless that is long enough to be
    /// content and the element is not a text field, and its identifier.
    private static func names(of element: ScreenElement) -> [[String]] {
        let label = words(in: element.label)
        // Only Chinese labels are measured by characters: a long CJK preview is one "word"
        // to `words(in:)`, while English control names can be longer than 24 characters.
        let shortLabel = !containsCJK(element.label) || element.label.count <= longestControlNameCharacters
        let labelIsAName = element.isTextInput || (label.count <= longestControlName && shortLabel)
        return [labelIsAName ? label : [], words(in: element.identifier)]
    }

    private static func containsCJK(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value >= 0x4E00 && $0.value <= 0x9FFF }
    }

    /// Whether `words` contains one of `phrases`. English phrases match consecutive whole
    /// words; a Chinese phrase matches as a substring of a word, since Chinese labels have no
    /// spaces ("确认支付" stays one word).
    private static func mentions(_ words: [String], _ phrases: [[String]]) -> Bool {
        phrases.contains { phrase in
            if phrase.count == 1, let needle = phrase.first, containsCJK(needle) {
                return words.contains { $0.contains(needle) }
            }
            guard words.count >= phrase.count else { return false }
            return (0...(words.count - phrase.count)).contains { Array(words[$0..<($0 + phrase.count)]) == phrase }
        }
    }

    /// Lower-case words of a label or identifier, split at punctuation, spaces and camel-case
    /// humps: "sendButton" gives ["send", "button"].
    static func words(in text: String) -> [String] {
        var words: [String] = []
        var current = ""
        var previousWasLowercase = false
        for character in text {
            let isWordCharacter = character.isLetter || character.isNumber
            if !current.isEmpty, !isWordCharacter || (character.isUppercase && previousWasLowercase) {
                words.append(current)
                current = ""
            }
            if isWordCharacter { current += character.lowercased() }
            previousWasLowercase = character.isLowercase
        }
        if !current.isEmpty { words.append(current) }
        return words
    }
}
