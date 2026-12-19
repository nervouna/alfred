import AlfredAppCore
import AlfredKit
import AppKit

private final class Offline: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
    }
    override func stopLoading() {}
}

@MainActor
final class MacAppDelegate: NSObject, NSApplicationDelegate {
    let model: AppModel
    let selection = ChatSelectionState()
    let seen: MacChatSeen

    override init() {
        guard ProcessInfo.processInfo.environment["RUNNER_ENVIRONMENT"] == "github-hosted" else { exit(1) }
        let json = """
        {"version":1,"server":"http://127.0.0.1:1","access":{"clientId":"fixture","clientSecret":"fixture"},
         "device":{"id":"fixture","token":"fixture"}}
        """
        guard let pairing = try? JSONDecoder().decode(Pairing.self, from: Data(json.utf8)) else { exit(1) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [Offline.self]
        configuration.urlCredentialStorage = nil
        model = AppModel(
            store: InMemoryCredentialStore(Credentials(pairing: pairing)),
            session: URLSession(configuration: configuration),
            push: NoPushSystem(),
            openStream: { _, _ in AsyncStream { $0.finish() } }
        )
        seen = MacChatSeen(model: model)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Task { await testCommandF() }
    }

    private func testCommandF() async {
        await waitFor("window") { NSApp.windows.contains(where: { $0.isVisible && $0.canBecomeKey }) }
        guard let window = NSApp.windows.first(where: { $0.isVisible && $0.canBecomeKey }) else { exit(1) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        await waitFor("activation") { window.isKeyWindow }
        await waitFor("chat") {
            guard let editor = window.firstResponder as? NSTextView else { return false }
            return self.model.isPaired && self.selection.item == .alfred && editor.isEditable && !editor.isFieldEditor
        }
        guard let composer = window.firstResponder as? NSTextView else { exit(1) }
        post("a", keyCode: 0, to: window)
        await waitFor("composer") {
            window.firstResponder === composer && composer.string == "a" && self.model.composerText == "a"
        }
        guard selection.searchRequests == 0 else { exit(1) }
        post("f", keyCode: 3, modifiers: .command, to: window)
        await waitFor("command") { self.selection.searchRequests == 1 }
        await waitFor("focus") { self.focusedSearch(in: window) != nil }
        post("s", keyCode: 1, to: window)
        await waitFor("input") {
            guard let search = self.focusedSearch(in: window) else { return false }
            return search.string == "s" && composer.string == "a" && self.model.composerText == "a"
        }
        print("testCommandF passed")
        exit(0)
    }

    private func focusedSearch(in window: NSWindow) -> NSTextView? {
        guard window.isVisible, window.isKeyWindow,
              let editor = window.firstResponder as? NSTextView,
              let field = editor.delegate as? NSSearchField,
              field.currentEditor() === editor,
              !field.isHiddenOrHasHiddenAncestor else { return nil }
        return editor
    }

    private func post(_ key: String, keyCode: UInt16, modifiers: NSEvent.ModifierFlags = [], to window: NSWindow) {
        guard window.isKeyWindow else { exit(1) }
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            guard let event = NSEvent.keyEvent(
                with: type, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, characters: key, charactersIgnoringModifiers: key,
                isARepeat: false, keyCode: keyCode
            ) else { exit(1) }
            NSApp.postEvent(event, atStart: false)
        }
    }

    private func waitFor(_ stage: String, until ready: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(10)
        while !ready() {
            guard ContinuousClock.now < deadline else {
                print("testCommandF failed " + stage)
                exit(1)
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }
}
