import CoreGraphics

/// Whether a chat takes new content to its end. It does while the reader is at the end; scrolling up stops it, scrolling
/// back to the end or sending a message resumes it. Content that arrives, or a window that changes size, moves the end
/// away from the screen without the reader having left it, so only the reader's own scrolling changes the state.
struct ChatFollowing: Equatable {
    /// How far from the end, in points, still counts as being at it.
    static let nearEnd: CGFloat = 40

    private(set) var follows = true

    /// Whether a list `distance` points short of its end is near it. Past the end (a negative distance) is near too.
    static func isNear(distanceFromEnd distance: CGFloat) -> Bool {
        distance <= nearEnd
    }

    /// The list's distance from its end changed. Only the reader's scrolling decides from it.
    mutating func scrolled(isNearEnd: Bool, byReader: Bool) {
        if byReader { follows = isNearEnd }
    }

    /// The reader's scroll started or ended, where the list is says whether it follows.
    mutating func readerScrollChanged(isNearEnd: Bool) {
        follows = isNearEnd
    }

    /// The reader sent a message: it is shown, and what comes after it is followed.
    mutating func readerSent() {
        follows = true
    }

    /// A tapped notification's row was brought on screen, or given up on: the list follows only if it ended near its end.
    mutating func revealFinished(isNearEnd: Bool) {
        follows = isNearEnd
    }

    /// Whether new content or a resize takes the list to its end now: it follows, and the reader is not mid-scroll.
    func shouldScroll(readerScrolling: Bool) -> Bool {
        follows && !readerScrolling
    }
}
