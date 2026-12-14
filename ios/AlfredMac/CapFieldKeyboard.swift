import SwiftUI

/// The Mac's parts of `CapField` (`SharedUI/`): none, since a Mac types the amount on its keyboard and Return leaves the field.
extension View {
    func capFieldKeyboard() -> some View { self }

    func capFieldDoneButton(focused: FocusState<Bool>.Binding) -> some View { self }
}
