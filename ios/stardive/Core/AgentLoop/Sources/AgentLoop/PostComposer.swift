import RegexBuilder
import StardiveProtocol

/// A complete request to open the X editor, never to fill or submit it.
enum PostComposer {
    static func isX(_ screen: Observation) -> Bool {
        screen.appBundleID.lowercased() == "com.atebits.tweetie2"
    }

    static func requested(_ speech: String, on screen: Observation) -> Bool {
        let words = LocalCommand.normalised(speech)
        guard isX(screen) || words.split(separator: " ").contains(where: { $0 == "x" || $0 == "twitter" }) else {
            return false
        }
        let request = Regex {
            #/(?:(?:can|could|would) you )?/#
            #/(?:(?:open |launch |go to |in |on )?(?:x|twitter) (?:and |then |and then )?)?/#
            #/(?:(?:tap|click|press)(?: on)? )?(?:the )?/#
            ChoiceOf {
                #/(?:create|compose|make|start|write) (?:a |the )?(?:new )?(?:post|tweet)/#
                #/(?:open (?:a |the )?)?new (?:post|tweet)/#
                #/open (?:the )?(?:post )?composer/#
            }
            #/(?: button)?(?: (?:on|in) (?:x|twitter))?/#
        }
        return words.wholeMatch(of: request) != nil
    }

    static func editorVisible(_ screen: Observation) -> Bool {
        isX(screen) && screen.elements.contains { $0.kind == "TextView" } &&
            screen.elements.contains { $0.kind == "Button" && $0.label.lowercased() == "post" } &&
            (screen.keyboardVisible || screen.elements.contains { $0.kind == "Button" && $0.label.lowercased() == "cancel" })
    }

    static func button(on screen: Observation) -> ScreenElement? {
        guard isX(screen), !screen.keyboardVisible, !editorVisible(screen) else { return nil }
        let buttons = screen.elements.filter { $0.editorKind == "post" }
        guard buttons.count == 1, let button = buttons.first else { return nil }
        let hits = screen.elements(atX: button.centerX, y: button.centerY)
        guard hits.allSatisfy({ $0.index == button.index || ["Cell", "Image", "StaticText"].contains($0.kind) }) else {
            return nil
        }
        return button
    }
}
