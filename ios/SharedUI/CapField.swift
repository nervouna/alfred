import AlfredAppCore
import SwiftUI

/// A settings row for a money cap the owner types: the title and the cap, which turns into the plain number while it is
/// edited. What is typed is checked when the field is left (Return, 完成 or a tap elsewhere): an amount in the range is
/// sent at once, anything else is refused under the row with the range, and the cap stays as it was.
struct CapField: View {
    let title: String
    let id: String
    let range: SettingsRange
    /// The cap as Alfred has it, if it has told.
    let current: Double?
    let commit: (Double) -> Void

    @State private var draft: String?
    @State private var refusal: String?
    @FocusState private var focused: Bool

    private var shown: Double { current ?? range.bounds.lowerBound }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(title)
                Spacer(minLength: 8)
                TextField(
                    title,
                    text: Binding(
                        get: { draft ?? SettingsPresentation.cap(shown) },
                        set: {
                            draft = $0
                            refusal = nil
                        }
                    )
                )
                .labelsHidden()
                .multilineTextAlignment(.trailing)
                .foregroundStyle(.secondary)
                .focused($focused)
                .onSubmit { focused = false }
                #if os(iOS)
                .keyboardType(.decimalPad)
                #endif
                .accessibilityLabel(title)
                .accessibilityIdentifier(id)
            }
            if let refusal {
                Text(refusal)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier(id + ".refusal")
            }
        }
        .onChange(of: focused) { _, isFocused in
            if isFocused {
                draft = range.editText(shown)
                refusal = nil
            } else {
                finish()
            }
        }
        #if os(iOS)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                if focused {
                    Spacer()
                    Button("完成") { focused = false }
                }
            }
        }
        #endif
    }

    private func finish() {
        guard let typed = draft else { return }
        draft = nil
        switch range.entry(typed) {
        case let .amount(amount):
            if amount != current { commit(amount) }
        case let .refused(reason):
            refusal = reason
        }
    }
}
