import AlfredAppCore
import SwiftUI
import UIKit

/// Catches a hardware keyboard's Return and Shift-Return while the composer is focused, as two key commands with
/// priority over the system behaviour, and decides what they do through `ComposerKey.returnPress`.
///
/// `onKeyPress` never sees a hardware Return in the vertical-axis `TextField` on iOS (a catch-all handler saw the
/// letters typed and no Return), and the text view alone does not break the line either. A key command is offered by
/// the view controller that hosts the field, which is in the responder chain of the focused text view, and it is
/// delivered only for hardware keys: the software keyboard's Return still inserts a line break.
struct ComposerReturnKey: UIViewRepresentable {
    /// The composer has focus: the commands are installed only then, so no other text field loses its Return.
    var isActive: Bool
    var canSend: Bool
    var send: () -> Void

    func makeUIView(context: Context) -> Anchor { Anchor() }

    func updateUIView(_ view: Anchor, context: Context) {
        view.action = Action(canSend: canSend, send: send)
        view.isActive = isActive
    }

    static func dismantleUIView(_ view: Anchor, coordinator: ()) {
        view.isActive = false
    }

    struct Action {
        let canSend: Bool
        let send: () -> Void
    }

    /// What the installed commands run. Set while the composer is focused.
    @MainActor fileprivate static var current: Action?

    @MainActor
    fileprivate static func press(shiftHeld: Bool) {
        guard let action = current else { return }
        let input = ComposerMarkedText.focusedInput()
        switch ComposerKey.returnPress(shiftHeld: shiftHeld, hasMarkedText: input?.markedTextRange != nil, canSend: action.canSend) {
        case .send: action.send()
        case .nothing: break
        case .newline: input?.insertText("\n")
        case .confirmComposition: input?.unmarkText()
        }
    }

    /// A view with no content that puts the commands on the view controller it sits under.
    final class Anchor: UIView {
        var action: Action? {
            didSet { if isActive { ComposerReturnKey.current = action } }
        }
        var isActive = false {
            didSet { if isActive != oldValue { install() } }
        }
        private var installed: (controller: UIViewController, commands: [UIKeyCommand])?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            install()
        }

        private func install() {
            if let installed {
                for command in installed.commands { installed.controller.removeKeyCommand(command) }
                self.installed = nil
                if !isActive { ComposerReturnKey.current = nil }
            }
            guard isActive, window != nil, let controller = hostingController() else { return }
            let commands = ([[], .shift] as [UIKeyModifierFlags]).map { modifiers -> UIKeyCommand in
                let command = UIKeyCommand(title: "", image: nil, action: #selector(UIResponder.alfredComposerReturn(_:)), input: "\r", modifierFlags: modifiers)
                command.wantsPriorityOverSystemBehavior = true
                return command
            }
            for command in commands { controller.addKeyCommand(command) }
            installed = (controller, commands)
            ComposerReturnKey.current = action
        }

        private func hostingController() -> UIViewController? {
            var responder: UIResponder? = self
            while let next = responder?.next {
                if let controller = next as? UIViewController { return controller }
                responder = next
            }
            return nil
        }
    }
}

extension UIResponder {
    /// The action of the composer's Return commands. The command is found through the responder chain, which asks each
    /// responder for this selector; the first one runs it.
    @objc fileprivate func alfredComposerReturn(_ command: UIKeyCommand) {
        MainActor.assumeIsolated {
            ComposerReturnKey.press(shiftHeld: command.modifierFlags.contains(.shift))
        }
    }
}
