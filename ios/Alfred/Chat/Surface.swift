import SwiftUI

/// The fills of the shared views (`SharedUI/`) that differ by platform: a bubble and a card, and what sits on them.
enum Surface {
    static var secondary: Color { Color(.secondarySystemBackground) }
    static var tertiary: Color { Color(.tertiarySystemBackground) }
}
