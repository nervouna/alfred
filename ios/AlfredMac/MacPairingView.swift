import AlfredAppCore
import SwiftUI
import UniformTypeIdentifiers

/// The window of an unpaired app: paste the pairing JSON (`pair --json` prints it), choose its `.json` file, or drop the
/// file on the window.
struct MacPairingView: View {
    let model: AppModel
    @State private var text = ""
    @State private var fileFailure: String?
    @State private var choosesFile = false
    @State private var isDropTarget = false

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 56))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)
            TextField("配对信息", text: $text, axis: .vertical)
                .lineLimit(4...8)
                .textFieldStyle(.roundedBorder)
                .font(.body.monospaced())
                .accessibilityIdentifier("pairing.text")
            HStack {
                Button("选择文件…") { choosesFile = true }
                    .disabled(model.isPairing)
                Spacer()
                if model.isPairing {
                    ProgressView()
                        .controlSize(.small)
                }
                Button("配对") { pair(text) }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .disabled(model.isPairing || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if let failure = fileFailure ?? model.pairingFailure?.message {
                Text(failure)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("pairing.error")
            }
        }
        .padding(24)
        .frame(width: 460)
        .frame(minHeight: 320)
        .overlay {
            if isDropTarget {
                RoundedRectangle(cornerRadius: 12)
                    .stroke(Color.accentColor, lineWidth: 2)
                    .padding(8)
            }
        }
        .dropDestination(for: URL.self) { urls, _ in
            guard let url = urls.first else { return false }
            pair(fileAt: url)
            return true
        } isTargeted: {
            isDropTarget = $0
        }
        .fileImporter(isPresented: $choosesFile, allowedContentTypes: [.json]) { result in
            switch result {
            case let .success(url): pair(fileAt: url)
            case .failure: fileFailure = PairingFile.message(for: .unreadable)
            }
        }
    }

    private func pair(fileAt url: URL) {
        do {
            pair(try PairingFile.text(at: url))
        } catch let failure as PairingFile.Failure {
            fileFailure = PairingFile.message(for: failure)
        } catch {
            fileFailure = PairingFile.message(for: .unreadable)
        }
    }

    private func pair(_ payload: String) {
        fileFailure = nil
        Task { @MainActor in await model.pair(with: payload) }
    }
}
