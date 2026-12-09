import Foundation

/// What a press of Return does in the composer, shared by the Mac app and the iPhone and iPad app.
public enum ComposerKey {
    public enum Action: Equatable {
        case send
        case newline
    }

    /// What a press of Return on a hardware keyboard does. `newline` and `confirmComposition` pass the press on to the
    /// text view; `send` and `nothing` take it.
    public enum ReturnPress: Equatable {
        /// Sends the text.
        case send
        /// The text view inserts a line break at the cursor.
        case newline
        /// There is nothing to send: the press is swallowed, so Return adds no line break.
        case nothing
        /// An input method is composing (marked text): the text view confirms its candidate and does not send.
        case confirmComposition
    }

    public static func action(shiftHeld: Bool) -> Action {
        shiftHeld ? .newline : .send
    }

    public static func returnPress(shiftHeld: Bool, hasMarkedText: Bool, canSend: Bool) -> ReturnPress {
        if hasMarkedText { return .confirmComposition }
        if shiftHeld { return .newline }
        return canSend ? .send : .nothing
    }

    /// Whether there is something to send: the typed text is not blank, or files are attached.
    public static func canSend(_ text: String, hasAttachments: Bool = false) -> Bool {
        hasAttachments || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
