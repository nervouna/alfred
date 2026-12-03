import Foundation

/// How a chat gets to the row a tapped notification names. One scroll is not enough: the list is usually new (the click
/// switched the sidebar), and a scroll made before it has laid out its rows lands on an estimate of where the row is, or
/// is overridden by the list's own start at the bottom, and then nothing corrects it. So the chat scrolls again at every
/// check, until the row is on screen at two checks in a row, or the tries run out.
struct RevealProgress: Equatable {
    /// How often, and how many times, the chat checks and scrolls.
    static let interval = Duration.milliseconds(100)
    static let attempts = 40

    enum Step: Equatable {
        /// The row is not on screen: scroll to it, then wait for the next check.
        case scroll
        /// The row is on screen: wait to see that it stays.
        case wait
        /// The row has been seen twice in a row, or the tries are used up: the request is handled.
        case done
    }

    private var tries = 0
    private var seen = 0

    /// Whether the row was seen on screen twice in a row, as opposed to the tries running out: only then is it marked.
    var rowWasSeen: Bool { seen >= 2 }

    /// What to do at this check, given whether the row is on screen now.
    mutating func next(rowVisible: Bool) -> Step {
        guard tries < Self.attempts else { return .done }
        tries += 1
        guard rowVisible else {
            seen = 0
            return .scroll
        }
        seen += 1
        return seen == 2 ? .done : .wait
    }
}
