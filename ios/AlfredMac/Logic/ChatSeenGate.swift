/// Tells the model which chat the owner can see. The chat stays mounted while the window is hidden, minimized or fully
/// covered, but nothing is read then: the model must not mark messages seen until the window shows again.
struct ChatSeenGate: Equatable {
    enum Action: Equatable {
        case appeared(botId: String?)
        case disappeared(botId: String?)
    }

    private(set) var isWindowVisible = true
    /// The chat view that is mounted: nil when none is, `.some(nil)` for Alfred's own chat.
    private var mounted: String??

    /// A chat view appeared. It is reported to the model only while the window is visible.
    mutating func chatMounted(_ botId: String?) -> [Action] {
        mounted = .some(botId)
        return isWindowVisible ? [.appeared(botId: botId)] : []
    }

    /// A chat view went away. A chat mounted since stays the mounted one.
    mutating func chatUnmounted(_ botId: String?) -> [Action] {
        if let current = mounted, current == botId { mounted = nil }
        return isWindowVisible ? [.disappeared(botId: botId)] : []
    }

    /// The window became visible or stopped being visible to the owner.
    mutating func windowVisibility(_ visible: Bool) -> [Action] {
        guard visible != isWindowVisible else { return [] }
        isWindowVisible = visible
        guard let botId = mounted else { return [] }
        return [visible ? .appeared(botId: botId) : .disappeared(botId: botId)]
    }
}
