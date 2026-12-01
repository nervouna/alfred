import AlfredAppCore
import SwiftUI

/// The text field under a chat. Return sends, Shift-Return inserts a newline. The text being typed is the model's
/// (`composerText`), as on iOS.
struct MacComposer: View {
    @Bindable var model: AppModel
    let botId: String?
    @FocusState private var isFocused: Bool

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            TextEditor(text: $model.composerText)
                .font(.body)
                .scrollContentBackground(.hidden)
                .focused($isFocused)
                .frame(minHeight: 22, maxHeight: 120)
                .fixedSize(horizontal: false, vertical: true)
                .overlay(alignment: .topLeading) {
                    if model.composerText.isEmpty {
                        Text("消息")
                            .foregroundStyle(.secondary)
                            .padding(.leading, 5)
                            .allowsHitTesting(false)
                    }
                }
                .onKeyPress(.return, phases: .down) { press in
                    switch ComposerKey.action(shiftHeld: press.modifiers.contains(.shift)) {
                    case .send:
                        send()
                        return .handled
                    case .newline:
                        // The text view inserts it at the cursor.
                        return .ignored
                    }
                }
                .accessibilityIdentifier("composer.text")
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.title2)
            }
            .buttonStyle(.plain)
            .foregroundStyle(canSend ? Color.accentColor : .secondary)
            .disabled(!canSend)
            .help("发送")
            .accessibilityLabel("发送")
            .accessibilityIdentifier("composer.send")
        }
        .padding(10)
        .background(Surface.secondary, in: RoundedRectangle(cornerRadius: 12))
        .padding(12)
        .background(.bar)
        .onAppear { isFocused = true }
    }

    private var canSend: Bool {
        ComposerKey.canSend(model.composerText)
    }

    private func send() {
        guard canSend else { return }
        let sent = model.composerText
        model.composerText = ""
        Task { await model.send(sent, botId: botId) }
    }
}
