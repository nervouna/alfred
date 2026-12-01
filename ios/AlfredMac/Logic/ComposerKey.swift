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

    /// Whether there is something to send: the typed text is not blank, or files are attached.
    static func canSend(_ text: String, hasAttachments: Bool = false) -> Bool {
        hasAttachments || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
