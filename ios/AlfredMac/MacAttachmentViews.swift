import AlfredAppCore
import SwiftUI

/// A file on its way to Alfred: in the composer it can be removed; under a pending message it shows how its upload is.
struct MacAttachmentChip: View {
    let attachment: Attachment
    /// Set for a chip in the composer: the remove button.
    var onRemove: (() -> Void)?

    var body: some View {
        HStack(spacing: 6) {
            status
                .frame(width: 16, height: 16)
            VStack(alignment: .leading, spacing: 0) {
                Text(attachment.name)
                    .font(.footnote)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if attachment.state == .failed {
                    Text("上传失败")
                        .font(.caption2)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("attachment.failed")
                }
            }
            if let onRemove {
                Button(action: onRemove) {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("移除")
                .accessibilityLabel("移除 \(attachment.name)")
                .accessibilityIdentifier("attachment.remove")
            }
        }
        .padding(.leading, 10)
        .padding(.trailing, onRemove == nil ? 10 : 6)
        .padding(.vertical, 5)
        .frame(maxWidth: 240, alignment: .leading)
        .background(Surface.tertiary, in: Capsule())
        .overlay(Capsule().stroke(attachment.state == .failed ? Color.red.opacity(0.6) : .clear, lineWidth: 0.5))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("attachment.chip")
    }

    @ViewBuilder
    private var status: some View {
        switch attachment.state {
        case .ready:
            Image(systemName: attachment.isImage ? "photo" : "doc")
                .foregroundStyle(.secondary)
        case let .uploading(fraction):
            if fraction > 0 {
                ProgressView(value: fraction)
                    .progressViewStyle(.circular)
                    .controlSize(.small)
                    .accessibilityLabel("正在上传")
                    .accessibilityValue("\(Int(fraction * 100))%")
            } else {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("正在上传")
            }
        case .uploaded:
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
        case .failed:
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(.red)
        }
    }
}

/// The files chosen for the next message, above the text field.
struct MacAttachmentStrip: View {
    let model: AppModel

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.draftAttachments) { attachment in
                    MacAttachmentChip(attachment: attachment) {
                        model.removeAttachment(id: attachment.id)
                    }
                }
                if model.isStaging {
                    ProgressView()
                        .controlSize(.small)
                        .padding(.horizontal, 8)
                        .accessibilityIdentifier("attachment.loading")
                }
            }
        }
    }
}
