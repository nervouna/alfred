import Foundation
import Observation

/// The event each chat has been seen up to, by chat id (`Bot.alfredId` for Alfred's): the unread count of a chat is its
/// outbound messages stored after that event. They are kept on the phone, in `UserDefaults`, and nowhere else. Without
/// defaults (a model made for a test) they are only in memory.
@MainActor
@Observable
public final class SeenChats {
    private static let key = "alfred.seenChatEvents"

    private(set) var eventIds: [String: Int64]
    @ObservationIgnored private let defaults: UserDefaults?

    public init(defaults: UserDefaults? = nil) {
        self.defaults = defaults
        let stored = defaults?.dictionary(forKey: Self.key) as? [String: Int] ?? [:]
        eventIds = stored.mapValues(Int64.init)
    }

    /// The event the chat has been seen up to, or nil for a chat that was never listed.
    func eventId(of chat: String) -> Int64? {
        eventIds[chat]
    }

    /// Starts a chat that was never listed as seen up to `eventId`. A chat that has a place is left alone.
    public func start(_ chat: String, at eventId: Int64) {
        guard eventIds[chat] == nil else { return }
        change(chat, to: eventId)
    }

    /// Moves a chat's place forward; it never goes back.
    func advance(_ chat: String, to eventId: Int64) {
        guard eventId > (eventIds[chat] ?? 0) else { return }
        change(chat, to: eventId)
    }

    /// Forgets everything: the pairing is gone.
    public func clear() {
        guard !eventIds.isEmpty || defaults?.object(forKey: Self.key) != nil else { return }
        eventIds = [:]
        defaults?.removeObject(forKey: Self.key)
    }

    private func change(_ chat: String, to eventId: Int64) {
        eventIds[chat] = eventId
        defaults?.set(eventIds.mapValues { Int($0) }, forKey: Self.key)
    }
}
