import AlfredAppCore
import AlfredKit
import SwiftUI

/// 档案: Alfred's rules (the root `ALFRED.md`, read as Markdown and edited as text) and his memories.
struct MacProfileSettings: View {
    let model: AppModel

    private enum Part: Hashable {
        case rules
        case memory
    }

    @State private var part = Part.rules
    /// Whether the rules are being edited, which keeps the owner on that part until they save or cancel.
    @State private var isEditingRules = false

    var body: some View {
        VStack(spacing: 0) {
            Picker("资料", selection: $part) {
                Text("规则").tag(Part.rules)
                Text("记忆").tag(Part.memory)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .disabled(isEditingRules)
            .padding(12)
            .frame(maxWidth: 260)
            .accessibilityIdentifier("profile.parts")
            Divider()
            switch part {
            case .rules:
                MacRulesView(model: model, isEditing: $isEditingRules)
            case .memory:
                MacMemoryList(model: model)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("profile.page")
    }
}

// MARK: Rules

private struct MacRulesView: View {
    let model: AppModel
    @Binding var isEditing: Bool
    /// The edit in progress; `nil` while the rules are only read.
    @State private var draft: RulesDraft?
    @State private var isSaving = false
    @State private var confirmsDiscarding = false
    /// Whether the first read has come back, so that the page does not offer a retry before it has tried.
    @State private var hasRead = false

    var body: some View {
        VStack(spacing: 0) {
            bar
            Divider()
            if draft == nil {
                reader
            } else {
                editor
            }
        }
        .task {
            _ = await model.refreshRules()
            hasRead = true
        }
        .onChange(of: draft == nil) { isEditing = draft != nil }
        .confirmationDialog("放弃修改？", isPresented: $confirmsDiscarding, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { draft = nil }
        }
        .alert("ALFRED.md 已被改动", isPresented: conflictShown) {
            Button("载入新内容") { Task { await reload() } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("载入新内容会放弃你在这里的修改。")
        }
    }

    private var bar: some View {
        HStack {
            Text(draft == nil ? "ALFRED.md" : "编辑规则")
                .font(.headline)
            Spacer()
            if let draft {
                Button("取消") { cancelEditing() }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("profile.cancel")
                Button("保存") { Task { await save() } }
                    .keyboardShortcut("s", modifiers: .command)
                    .disabled(!draft.canSave(isSaving: isSaving))
                    .accessibilityIdentifier("profile.save")
            } else {
                Button("刷新") { Task { _ = await model.refreshRules() } }
                    .accessibilityIdentifier("profile.rules.refresh")
                Button("编辑") { startEditing() }
                    .disabled(model.rules == nil)
                    .accessibilityIdentifier("profile.edit")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
    }

    private var reader: some View {
        ScrollView {
            rulesText
        }
    }

    @ViewBuilder
    private var rulesText: some View {
        if let rules = model.rules {
            if rules.text.isEmpty {
                ContentUnavailableView("还没有规则", systemImage: "doc.text")
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("profile.rules.empty")
            } else {
                MessageMarkdown(blocks: MarkdownDocument.blocks(from: rules.text), palette: .alfred)
                    .textSelection(.enabled)
                    .padding(20)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("profile.rules.text")
            }
        } else if model.isLoadingRules || !hasRead {
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.top, 48)
                .accessibilityIdentifier("profile.rules.loading")
        } else {
            ContentUnavailableView {
                Label("无法载入规则", systemImage: "exclamationmark.triangle")
            } actions: {
                Button("重试") { Task { _ = await model.refreshRules() } }
                    .accessibilityIdentifier("profile.rules.retry")
            }
            .frame(maxWidth: .infinity)
        }
    }

    private var editor: some View {
        VStack(spacing: 0) {
            TextEditor(text: draftText)
                .font(.system(.body, design: .monospaced))
                .disabled(isSaving)
                .padding(.horizontal, 8)
                .accessibilityIdentifier("profile.rules.editor")
            let isOver = draft?.isOverLimit ?? false
            Text(draft?.countText ?? "")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(isOver ? Color.red : Color.secondary)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .accessibilityValue(isOver ? "超出上限" : "")
                .accessibilityIdentifier("profile.rules.count")
        }
    }

    private var draftText: Binding<String> {
        Binding(get: { draft?.text ?? "" }, set: { draft?.text = $0 })
    }

    private var conflictShown: Binding<Bool> {
        Binding(
            get: { draft?.hasConflict ?? false },
            set: { if !$0 { draft?.keepDraft() } }
        )
    }

    private func startEditing() {
        guard let rules = model.rules else { return }
        draft = RulesDraft(rules)
    }

    /// Leaves the editor, after asking when something was typed.
    private func cancelEditing() {
        if draft?.isChanged == true {
            confirmsDiscarding = true
        } else {
            draft = nil
        }
    }

    private func save() async {
        guard let current = draft, current.canSave(isSaving: isSaving) else { return }
        isSaving = true
        defer { isSaving = false }
        switch await model.saveRules(text: current.text, version: current.version) {
        case .saved:
            draft = nil
        case .conflict:
            draft?.noteConflict()
        case .failed:
            // The usual alert says why, and the draft stays.
            break
        }
    }

    /// 载入新内容: the draft becomes what the server holds now. When the read fails, the alert says so and the draft stays.
    private func reload() async {
        guard let fresh = await model.refreshRules() else { return }
        draft?.reload(fresh)
    }
}
