import AlfredKit
import Foundation

/// How a watcher reads in the app. The values the server sent (title, URL, pointer, value, error) are shown as they are.
enum WatcherPresentation {
    /// The row's second line: the interval while the watcher is polled, else why it is not.
    static func statusLine(_ watcher: Watcher) -> String {
        switch watcher.status {
        case .active: "每 \(watcher.intervalMinutes) 分钟"
        case .paused: watcher.pausedBy == .failures ? "连续失败，已暂停" : "已暂停"
        default: watcher.status.rawValue
        }
    }

    /// The detail's status: 已启用, or why the watcher is paused.
    static func statusLabel(_ watcher: Watcher) -> String {
        watcher.status == .active ? "已启用" : statusLine(watcher)
    }

    static func condition(_ condition: WatcherCondition) -> String {
        switch condition {
        case .changes: "有变化时"
        case let .equals(value): "等于 \(value)"
        case let .contains(value): "包含 \(value)"
        }
    }
}
