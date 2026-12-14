import SwiftUI

/// The iPhone's parts of `CapField` (`SharedUI/`): the decimal pad, and a 完成 button above it, since the pad has no Return.
extension View {
    func capFieldKeyboard() -> some View {
        keyboardType(.decimalPad)
    }

    func capFieldDoneButton(focused: FocusState<Bool>.Binding) -> some View {
        toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                if focused.wrappedValue {
                    Spacer()
                    Button("完成") { focused.wrappedValue = false }
                }
            }
        }
    }
}
