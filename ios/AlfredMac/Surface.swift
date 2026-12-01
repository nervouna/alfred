import SwiftUI

/// The fills of the shared views (`SharedUI/`) that differ by platform: a bubble and a card, and what sits on them.
/// The same levels as iOS's secondary and tertiary backgrounds, as a veil of the text colour so that both appearances work.
enum Surface {
    static var secondary: Color { Color.primary.opacity(0.07) }
    static var tertiary: Color { Color.primary.opacity(0.12) }
}
