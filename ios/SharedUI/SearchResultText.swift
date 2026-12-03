import AlfredAppCore
import SwiftUI

/// The texts of a search result's row, which the iPhone and the Mac draw the same.
enum SearchResultText {
    /// The result's date: the month and day, with the year when it is not this one.
    static func date(_ at: Date, now: Date = .now) -> Text {
        let sameYear = Calendar.current.isDate(at, equalTo: now, toGranularity: .year)
        return Text(at, format: sameYear ? .dateTime.month().day() : .dateTime.year().month().day())
    }

    /// The snippet with its words in bold, and the rest in the secondary colour.
    static func highlighted(_ snippet: ChatSearchSnippet) -> AttributedString {
        var text = AttributedString(snippet.text)
        text.foregroundColor = .secondary
        for range in snippet.matches {
            let start = text.index(text.startIndex, offsetByCharacters: range.lowerBound)
            let end = text.index(start, offsetByCharacters: range.count)
            text[start..<end].font = .subheadline.bold()
            text[start..<end].foregroundColor = .primary
        }
        return text
    }
}
