import Foundation

/// What a press of Return does in the composer: it sends, and Shift-Return inserts a newline.
enum ComposerKey {
    enum Action: Equatable {
        case send
        case newline
    }

    static func action(shiftHeld: Bool) -> Action {
        shiftHeld ? .newline : .send
    }

    /// Whether the typed text is worth sending: it is not blank.
    static func canSend(_ text: String) -> Bool {
        !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
