import AlfredAppCore
import SwiftUI
import UniformTypeIdentifiers

/// The text field under a chat. Return sends, Shift-Return inserts a newline. The text being typed is the model's
/// (`composerText`), as on iOS.
struct MacComposer: View {
    @Bindable var model: AppModel
    let botId: String?
    @FocusState private var isFocused: Bool
    @State private var showsFileImporter = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if hasStrip {
                MacAttachmentStrip(model: model)
            }
            row
        }
        .padding(10)
        .background(Surface.secondary, in: RoundedRectangle(cornerRadius: 12))
        .padding(12)
        .background(.bar)
        .onAppear { isFocused = true }
        .fileImporter(isPresented: $showsFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case let .success(urls):
                Task { await model.attachChosen(urls) }
            case let .failure(error):
                if (error as? CocoaError)?.code != .userCancelled {
                    model.actionFailure = "无法打开所选文件"
                }
            }
        }
    }

    private var row: some View {
        HStack(alignment: .bottom, spacing: 8) {
            Button { showsFileImporter = true } label: {
                Image(systemName: "paperclip")
                    .font(.title3)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .disabled(model.draftAttachments.count >= AttachmentLimits.maxCount)
            .help("添加附件")
            .accessibilityLabel("添加附件")
            .accessibilityIdentifier("composer.attach")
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
    }

    private var hasStrip: Bool {
        !model.draftAttachments.isEmpty || model.isStaging
    }

    private var canSend: Bool {
        ComposerKey.canSend(model.composerText, hasAttachments: !model.draftAttachments.isEmpty) && !model.isStaging
    }

    private func send() {
        guard canSend else { return }
        let sent = model.composerText
        model.composerText = ""
        Task { await model.sendDraft(sent, botId: botId) }
    }
}
