import AlfredKit
import Foundation

/// The watchers as the app knows them: the list `GET /api/watchers` returned, and every `watcher.updated` and
/// `watcher.removed` event since. Each watcher takes its latest version, so a list that was read before a change cannot
/// undo it, and a replayed event cannot either. A removed watcher stays removed: a list that was read before its removal
/// cannot bring it back (ids are not reused).
public struct WatcherCatalog: Hashable {
    /// Whether a list has been read.
    public private(set) var hasLoaded = false
    private var byId: [String: Watcher] = [:]
    private var removed: Set<String> = []

    /// Merges a list the server returned.
    public mutating func load(_ list: WatcherList) {
        hasLoaded = true
        for watcher in list.watchers {
            apply(watcher)
        }
    }

    /// A stored `watcher.updated` or `watcher.removed` event changes the catalog; any other event changes nothing.
    public mutating func apply(_ event: StreamEvent) {
        guard case let .event(stored) = event else { return }
        switch stored.payload {
        case let .watcherUpdated(watcher): apply(watcher)
        case let .watcherRemoved(id, _): remove(id: id)
        default: break
        }
    }

    /// Takes a watcher unless the catalog holds a newer version of it, or it was removed.
    public mutating func apply(_ watcher: Watcher) {
        if removed.contains(watcher.id) { return }
        if let known = byId[watcher.id], known.updatedAt > watcher.updatedAt { return }
        byId[watcher.id] = watcher
    }

    /// Drops a watcher, for good.
    public mutating func remove(id: String) {
        byId[id] = nil
        removed.insert(id)
    }

    public func watcher(id: String) -> Watcher? {
        byId[id]
    }

    /// Every watcher, oldest created first.
    public var all: [Watcher] {
        byId.values.sorted { first, second in
            first.createdAt != second.createdAt ? first.createdAt < second.createdAt : first.id < second.id
        }
    }

    /// The watchers of one owner, oldest created first: `nil` and `"alfred"` are Alfred's.
    public func watchers(ofBot botId: String?) -> [Watcher] {
        all.filter { Bot.isAlfred($0.botId) ? Bot.isAlfred(botId) : $0.botId == botId }
    }
}
