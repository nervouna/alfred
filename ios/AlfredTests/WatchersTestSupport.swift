import AlfredKit
import Foundation

/// Watchers and watcher events for the watchers tests, decoded from the JSON the server sends.
extension TestData {
    /// A watcher as the server sends it.
    static func watcherObject(
        _ id: String,
        botId: String? = nil,
        title: String = "VPS 价格页",
        status: String = "active",
        pausedBy: String? = nil,
        createdAt: String = "2026-11-27T02:00:00.000Z",
        updatedAt: String? = nil
    ) -> [String: Any] {
        var object: [String: Any] = [
            "id": id, "title": title, "url": "https://prices.example.com/vps.json", "pointer": "/price",
            "condition": ["kind": "changes"], "intervalMinutes": 60, "status": status, "failures": 0,
            "createdAt": createdAt, "updatedAt": updatedAt ?? createdAt,
        ]
        object["botId"] = botId
        object["pausedBy"] = pausedBy
        return object
    }

    static func watcher(_ object: [String: Any]) throws -> Watcher {
        try JSONDecoder().decode(Watcher.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// The body of `GET /api/watchers`.
    static func watcherList(_ watchers: [[String: Any]]) throws -> WatcherList {
        try JSONDecoder().decode(WatcherList.self, from: JSONSerialization.data(withJSONObject: ["watchers": watchers]))
    }

    /// A stored `watcher.updated` event.
    static func watcherEvent(_ eventId: Int, watcher: [String: Any], at: String = "2026-11-27T02:00:00.000Z") -> [String: Any] {
        ["id": eventId, "at": at, "type": "watcher.updated", "data": watcher]
    }

    /// A stored `watcher.removed` event.
    static func watcherRemovedEvent(_ eventId: Int, id: String, botId: String? = nil, at: String = "2026-11-27T02:00:00.000Z") -> [String: Any] {
        var data: [String: Any] = ["id": id]
        data["botId"] = botId
        return ["id": eventId, "at": at, "type": "watcher.removed", "data": data]
    }
}
