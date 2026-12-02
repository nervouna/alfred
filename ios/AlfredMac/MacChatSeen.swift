import AlfredAppCore
import AppKit
import SwiftUI

/// Applies `ChatSeenGate` to the model. The event stream keeps running while the window is hidden, so messages still
/// arrive and count as unread; only the visible chat is cleared and set again.
@MainActor
@Observable
final class MacChatSeen {
    private var gate = ChatSeenGate()
    @ObservationIgnored private let model: AppModel

    init(model: AppModel) { self.model = model }

    /// Whether the window is visible to the owner now.
    var isWindowVisible: Bool { gate.isWindowVisible }

    func chatMounted(_ botId: String?) { apply(gate.chatMounted(botId)) }
    func chatUnmounted(_ botId: String?) { apply(gate.chatUnmounted(botId)) }
    func windowVisibility(_ visible: Bool) { apply(gate.windowVisibility(visible)) }

    private func apply(_ actions: [ChatSeenGate.Action]) {
        for action in actions {
            switch action {
            case let .appeared(botId): model.chatAppeared(botId)
            case let .disappeared(botId): model.chatDisappeared(botId)
            }
        }
    }
}

/// Reports whether the window is visible to the owner. AppKit's occlusion state covers hiding the app, minimizing and a
/// window fully covered by others; `scenePhase` does not follow these on macOS.
struct WindowVisibilityReader: NSViewRepresentable {
    let onChange: (Bool) -> Void

    func makeNSView(context: Context) -> NSView { Probe(onChange: onChange) }
    func updateNSView(_ view: NSView, context: Context) { (view as? Probe)?.onChange = onChange }

    private final class Probe: NSView {
        var onChange: (Bool) -> Void
        private var observer: (any NSObjectProtocol)?

        init(onChange: @escaping (Bool) -> Void) {
            self.onChange = onChange
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { nil }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            if let observer { NotificationCenter.default.removeObserver(observer) }
            observer = nil
        }

        override func viewDidMoveToWindow() {
            guard let window else { return onChange(false) }
            observer = NotificationCenter.default.addObserver(
                forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main
            ) { [weak self, weak window] _ in
                guard let window else { return }
                MainActor.assumeIsolated { self?.onChange(window.occlusionState.contains(.visible)) }
            }
            onChange(window.occlusionState.contains(.visible))
        }
    }
}
