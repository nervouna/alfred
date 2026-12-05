import UIKit

/// Whether the composer's text input holds marked text: an input method (pinyin, for one) is composing and has not
/// yet committed its candidate. Return then confirms the candidate and must not send.
enum ComposerMarkedText {
    /// The first responder that is a text input, which is the composer while it is being edited, and whether it has
    /// marked text. False when no text input is focused.
    static func isComposing() -> Bool {
        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows }.joined()
        for window in windows {
            if let input = focusedTextInput(in: window) {
                return input.markedTextRange != nil
            }
        }
        return false
    }

    private static func focusedTextInput(in view: UIView) -> UITextInput? {
        if view.isFirstResponder, let input = view as? UITextInput { return input }
        for subview in view.subviews {
            if let input = focusedTextInput(in: subview) { return input }
        }
        return nil
    }
}
