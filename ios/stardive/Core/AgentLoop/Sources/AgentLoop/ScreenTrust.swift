import StardiveProtocol

/// How much of the observation a batch was decided from still holds while the batch runs.
///
/// A model writes a whole batch of actions from one look at the screen, and the loop performs
/// them as they stream in, without looking again. That is only sound while the screen is still
/// the one the model saw. The loop cannot see the screen between actions, so it reasons from
/// the action it just performed, and when in doubt it assumes the screen changed: a wrong tap
/// on a changed screen is worse than one extra model call.
///
/// Each action needs something from the screen, and may take something away:
///
/// - Taps, swipes and waits need the layout the model saw, so they run only while the screen
///   is `.asObserved`.
/// - `type` and `enter` need only a focused text field, so they also run after the layout has
///   become unknown but focus is still known (`.focusOnly`).
/// - Tapping a key of a keyboard or keypad changes nothing the model relied on, so the screen
///   stays `.asObserved`. A whole calculation or passcode runs from one look.
/// - Tapping a text field, or typing, leaves a field focused but may raise the keyboard, scroll
///   the page or replace a list with search results: `.focusOnly`. So "tap the search field,
///   type, enter" runs from one look, but a tap on another control after it does not.
/// - Everything else that touches the screen (tapping any other control or point, `enter`,
///   `swipe`, `home`, `open`) may show a different screen: `.unknown`.
///
/// When an action arrives that the current trust does not permit, the loop drops it and the
/// rest of the batch, stops reading the model's reply, waits for the screen to settle, looks
/// again and asks again. `say` and `done` touch nothing, so they are honoured at any level:
/// `open "Maps"` followed by `done` completes in one model call.
enum ScreenTrust: Equatable {
    /// The screen is as the model saw it.
    case asObserved
    /// A text field has focus, but controls may have moved or been replaced.
    case focusOnly
    /// Nothing the model saw can be relied on.
    case unknown

    /// Whether a phone action written for the observed screen may still run.
    func permits(_ action: Action) -> Bool {
        switch (self, action) {
        case (.asObserved, _): true
        case (.focusOnly, .type), (.focusOnly, .enter): true
        default: false
        }
    }

    /// The trust left after `action`, which this trust permitted, was performed.
    func after(_ action: Action, decidedFrom observation: Observation) -> ScreenTrust {
        switch action {
        case .wait, .confirm, .say, .done:
            return self
        case .type:
            return .focusOnly
        case .enter, .swipe, .home, .open:
            return .unknown
        case .tap(let index):
            guard let element = observation.element(index) else { return .unknown }
            if element.isKey { return self }
            return element.isTextInput ? .focusOnly : .unknown
        case .tapPoint(let x, let y):
            if observation.isOnKeypad(x: x, y: y) { return self }
            return observation.element(atX: x, y: y)?.isTextInput == true ? .focusOnly : .unknown
        }
    }
}
