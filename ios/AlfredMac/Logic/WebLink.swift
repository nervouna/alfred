import Foundation

/// Which links the Mac app lets the system open: web addresses only. Text the app shows (messages, workspace Markdown)
/// is written by the agent, and a `file:` link or an app's own scheme would hand something to Launch Services.
enum WebLink {
    static func opens(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "")
    }
}
