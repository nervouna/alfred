import AlfredKit
import Foundation

/// What a bubble of Alfred's is, for whether the chat cuts it off when its text is long.
public enum BubbleKind: Equatable, Sendable {
    /// A part of a conversational reply of several bubbles: shown whole unless it is longer than a screen.
    case part
    /// Everything else (the only message of a run, a task's report, a command's answer, a message with no run): cut early,
    /// the reader behind a tap.
    case longForm
}

/// The kind of each of Alfred's stored messages, from what the timeline and the drafts hold.
///
/// A stored message with a `runId` and no `taskId` is a part when its run has another outbound message with text, stored or
/// still in a draft (a live reply's part, or one the chat remembers). That is a hint, not proof: a notice, a delivered file
/// with a caption or an error can share the run id of a reply, and the cut's margin bounds the cost of a wrong guess.
///
/// The first stored message of a reply of several lands while its draft, or the parts the chat remembers of it, still show
/// that more parts exist, so a row's kind does not change while it is on screen. The one case left is a first part that
/// lands with no draft known and before the second (a stream resumed in the middle of a reply): it is long-form until the
/// next message arrives.
public struct BubbleKinds: Sendable {
    private var stored: [String: Int] = [:]
    private var drafted: [String: Int] = [:]

    /// `draftParts` is how many parts with text each run has in a draft that no stored message has taken the place of.
    public init(messages: [Message], draftParts: [String: Int]) {
        for message in messages where message.direction == .outbound && !message.text.isEmpty {
            guard let runId = message.runId else { continue }
            stored[runId, default: 0] += 1
        }
        drafted = draftParts
    }

    /// The kind of one of Alfred's stored messages.
    public func kind(of message: Message) -> BubbleKind {
        guard let runId = message.runId, message.taskId == nil else { return .longForm }
        // The message itself counts once, when it has text.
        let others = (stored[runId] ?? 0) - (message.text.isEmpty ? 0 : 1) + (drafted[runId] ?? 0)
        return others > 0 ? .part : .longForm
    }

    /// The kind of a draft part of `runId`. While the run writes, a part shows only once a separator has closed it, so it
    /// is a part of several. Once the run has ended (`isWhole`) the draft is the whole reply: its only bubble is long-form,
    /// as the stored message that takes its place will be, so the bubble is not cut only when that message lands.
    public func kind(ofDraftPartOf runId: String, isWhole: Bool) -> BubbleKind {
        !isWhole || (stored[runId] ?? 0) + (drafted[runId] ?? 0) > 1 ? .part : .longForm
    }
}

/// Whether a bubble of Alfred's is cut off, in lines of body text at the current text size.
public enum BubbleCut {
    /// The lines a cut bubble shows.
    public static let shownLines = 10
    /// The lines a long-form bubble may run over `shownLines` before it is cut, so that a tap reveals at least half as much
    /// again.
    public static let longFormMargin = 5
    /// The same for a part: it is cut only when it is longer than a screen.
    public static let partMargin = 20

    /// The lines a bubble of `kind` may take whole.
    public static func wholeLines(_ kind: BubbleKind) -> Int {
        shownLines + (kind == .part ? partMargin : longFormMargin)
    }

    /// Whether a bubble whose whole text is `fullHeight` tall is cut. The half point keeps a text of exactly the limit whole.
    public static func isCut(fullHeight: Double, lineHeight: Double, kind: BubbleKind) -> Bool {
        fullHeight > lineHeight * Double(wholeLines(kind)) + 0.5
    }
}
