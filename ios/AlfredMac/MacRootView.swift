import AlfredAppCore
import AlfredKit
import SwiftUI

struct MacRootView: View {
    @Bindable var model: AppModel
    let selection: ChatSelectionState
    @Binding var confirmsUnpairing: Bool

    var body: some View {
        content
            .task {
                // The window is the app: the stream runs as long as it does.
                model.foreground()
            }
            .alert(model.actionFailure ?? "", isPresented: failureShown) {}
            .confirmationDialog("退出配对？", isPresented: $confirmsUnpairing, titleVisibility: .visible) {
                Button("退出配对", role: .destructive) { model.unpair() }
            }
    }

    @ViewBuilder
    private var content: some View {
        if !model.isPaired {
            MacPairingView(model: model)
        } else if let failure = model.streamFailure {
            MacStreamFailureView(model: model, failure: failure)
        } else {
            MacChatsView(model: model, selection: selection)
                .environment(model)
        }
    }

    private var failureShown: Binding<Bool> {
        Binding(
            get: { model.actionFailure != nil },
            set: { if !$0 { model.actionFailure = nil } }
        )
    }
}

/// What the app shows when the stream cannot go on: the device is no longer accepted, or Access refuses it.
private struct MacStreamFailureView: View {
    let model: AppModel
    let failure: AlfredError

    var body: some View {
        ContentUnavailableView {
            Label(failure == .forbidden ? "Cloudflare Access 拒绝了请求" : "这台设备已被撤销或未配对", systemImage: "exclamationmark.lock")
        } actions: {
            if failure == .forbidden {
                Button("重试") { model.retryStream() }
                    .buttonStyle(.borderedProminent)
            } else {
                Button("重新配对") { model.unpair() }
                    .buttonStyle(.borderedProminent)
            }
        }
        .frame(minWidth: 420, minHeight: 320)
    }
}
