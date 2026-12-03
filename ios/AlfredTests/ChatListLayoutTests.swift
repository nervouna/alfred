import XCTest

@testable import Alfred

/// The two rules that keep a bot's first conversation still while its reply comes in (#408): the list sits at the bottom
/// because its content is shorter than the screen, so a step in the height of its end moves every bubble.
final class ChatListLayoutTests: XCTestCase {
    /// The owner's message, then a reply bubble that waits to unfold: the typing bubble's gap above it stays the 12 pt
    /// between groups, since the waiting bubble has no height. It took the 4 pt of a run of Alfred's bubbles at once,
    /// which moved the owner's bubble down 8 pt before the reply's first bubble started to unfold.
    func testTheTypingBubbleKeepsItsGapWhileTheFirstBubbleWaits() {
        XCTAssertEqual(RowSender.typingGap(above: [(.owner, true), (.alfred, false)]), RowSender.gap)
        XCTAssertEqual(RowSender.typingGap(above: [(.owner, true), (.alfred, false), (.alfred, false)]), RowSender.gap)
    }

    /// Once a bubble of the reply shows, the typing bubble sits close under it.
    func testTheTypingBubbleSitsUnderTheBubbleThatShows() {
        XCTAssertEqual(RowSender.typingGap(above: [(.owner, true), (.alfred, true), (.alfred, false)]), RowSender.groupGap)
        XCTAssertEqual(RowSender.typingGap(above: [(.owner, true), (.alfred, true)]), RowSender.groupGap)
    }

    func testTheTypingBubbleGapAboveOtherRowsAndAnEmptyList() {
        XCTAssertEqual(RowSender.typingGap(above: [(.owner, true)]), RowSender.gap)
        XCTAssertEqual(RowSender.typingGap(above: [(.other, true)]), RowSender.gap)
        XCTAssertEqual(RowSender.typingGap(above: []), 0)
        XCTAssertEqual(RowSender.typingGap(above: [(.alfred, false)]), 0)
    }

    /// Content that fits is not scrolled to: the anchor keeps it at the bottom. Alfred's chat has the avatar's room above it.
    func testContentThatFitsIsNotScrolledTo() {
        XCTAssertTrue(ListEnd.fits(contentHeight: 105, topMargin: 0, containerHeight: 370))
        XCTAssertTrue(ListEnd.fits(contentHeight: 370, topMargin: 0, containerHeight: 370))
        XCTAssertFalse(ListEnd.fits(contentHeight: 371, topMargin: 0, containerHeight: 370))
        XCTAssertFalse(ListEnd.fits(contentHeight: 300, topMargin: 80, containerHeight: 370))
        XCTAssertTrue(ListEnd.fits(contentHeight: 290, topMargin: 80, containerHeight: 370))
    }
}
