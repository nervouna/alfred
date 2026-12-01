import AlfredAppCore
import AlfredKit
import SwiftUI

/// Alfred's long-term memories, one section for each kind, with a search over name, description and body. A row opens
/// the memory's page; ＋ opens the form for a new one; the context menu and the delete key delete one, behind a
/// confirmation. The list comes from the model, which keeps the owner's own changes in it.
struct MacMemoryList: View {
    let model: AppModel
    @State private var path: [String] = []
    @State private var query = ""
    @State private var creating = false
    @State private var deleting: Memory?
    @State private var confirmsReloading = false
    /// Whether the first read has come back, so that the page does not offer a retry before it has tried.
    @State private var hasRead = false

    var body: some View {
        NavigationStack(path: $path) {
            list
                .navigationDestination(for: String.self) { file in
                    MacMemoryDetail(model: model, file: file, path: $path)
                }
        }
    }

    private var list: some View {
        let sections = model.memoryCatalog.sections(matching: query)
        return VStack(spacing: 0) {
            HStack {
                TextField("搜索记忆", text: $query)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("memory.search")
                Button {
                    creating = true
                } label: {
                    Image(systemName: "plus")
                }
                .help("新建记忆")
                .accessibilityLabel("新建记忆")
                .accessibilityIdentifier("memory.add")
            }
            .padding(12)
            List {
                if sections.isEmpty {
                    placeholder
                }
                ForEach(sections) { section in
                    Section {
                        ForEach(section.memories, id: \.file) { memory in
                            row(memory)
                        }
                    } header: {
                        Label(section.kind.title, systemImage: section.kind.symbol)
                            .accessibilityIdentifier("memory.section.\(section.kind.identifier)")
                    }
                }
            }
        }
        .task {
            _ = await model.refreshMemories()
            hasRead = true
        }
        .sheet(isPresented: $creating) {
            MacMemoryForm(model: model)
        }
        .alert(
            "删除这条记忆？",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            presenting: deleting
        ) { memory in
            Button("删除", role: .destructive) { Task { await delete(memory) } }
            Button("取消", role: .cancel) {}
        } message: { memory in
            Text(memory.name)
        }
        .alert("记忆已被改动", isPresented: $confirmsReloading) {
            Button("重新载入") { Task { _ = await model.refreshMemories() } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("它在别处被改过，没有删除。")
        }
    }

    private func row(_ memory: Memory) -> some View {
        NavigationLink(value: memory.file) {
            MacMemoryRow(memory: memory, isInPrompt: model.memoryCatalog.isInPrompt(memory))
        }
        .accessibilityIdentifier("memory.row.\(memory.file)")
        .contextMenu {
            Button(role: .destructive) {
                deleting = memory
            } label: {
                Label("删除", systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    private var placeholder: some View {
        let catalog = model.memoryCatalog
        Section {
            if catalog.hasLoaded, catalog.memories.isEmpty {
                ContentUnavailableView("还没有记忆", systemImage: "brain")
                    .accessibilityIdentifier("memory.empty")
            } else if catalog.hasLoaded {
                ContentUnavailableView.search(text: query)
                    .accessibilityIdentifier("memory.noMatch")
            } else if model.isLoadingMemories || !hasRead {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("memory.loading")
            } else {
                ContentUnavailableView {
                    Label("无法载入记忆", systemImage: "exclamationmark.triangle")
                } actions: {
                    Button("重试") { Task { _ = await model.refreshMemories() } }
                        .accessibilityIdentifier("memory.retry")
                }
            }
        }
    }

    private func delete(_ memory: Memory) async {
        switch await model.deleteMemory(memory) {
        case .deleted, .gone:
            // The memory has left the list; the read puts the rest in the server's order and counts the prompt again.
            _ = await model.refreshMemories()
        case .stale:
            confirmsReloading = true
        case .refused:
            // The usual alert has said why.
            break
        }
    }
}

/// A memory in the list: its name, its description on one line, the date it was last written, and a note when it is
/// beyond the part of the list that is in Alfred's prompt.
private struct MacMemoryRow: View {
    let memory: Memory
    let isInPrompt: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(memory.name)
                    .lineLimit(2)
                if !memory.description.isEmpty {
                    Text(memory.description)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                if !isInPrompt {
                    Text("不在提示中")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if !memory.updated.isEmpty {
                Text(memory.updated)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// One memory's page: its name, kind and date, the description, and the body as Markdown. 编辑 opens the form in a sheet.
/// The page shows the memory as the model holds it, so a save shows at once; when the memory leaves the list (a read that
/// no longer has it, or a 404), the page closes.
private struct MacMemoryDetail: View {
    let model: AppModel
    let file: String
    @Binding var path: [String]
    /// The memory the form is open on, as it was when the owner clicked 编辑; `nil` while the form is closed.
    @State private var edited: Memory?

    var body: some View {
        let memory = model.memoryCatalog.memory(file: file)
        VStack(spacing: 0) {
            HStack {
                Button {
                    path.removeAll()
                } label: {
                    Label("记忆", systemImage: "chevron.left")
                }
                .accessibilityIdentifier("memory.detail.back")
                Spacer()
                Button("编辑") { edited = memory }
                    .disabled(memory == nil)
                    .accessibilityIdentifier("memory.detail.edit")
            }
            .padding(12)
            Divider()
            if let memory {
                page(memory)
            } else {
                ContentUnavailableView("这条记忆已不存在", systemImage: "brain")
            }
        }
        .sheet(isPresented: Binding(get: { edited != nil }, set: { if !$0 { edited = nil } })) {
            if let edited {
                MacMemoryForm(model: model, editing: edited, onGone: close)
            }
        }
        .onChange(of: memory == nil) { _, isGone in
            // While the form is open it decides what to do with a memory that went (MacMemoryForm).
            if isGone, edited == nil { close() }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("memory.detail")
    }

    /// The form found the memory gone: it and this page close together.
    private func close() {
        edited = nil
        path.removeAll()
    }

    private func page(_ memory: Memory) -> some View {
        let kind = MemoryKind(memory.kind)
        return ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(memory.name)
                    .font(.title2.bold())
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("memory.detail.name")
                HStack {
                    Label(kind.title, systemImage: kind.symbol)
                        .accessibilityIdentifier("memory.detail.kind")
                    Spacer(minLength: 8)
                    if !memory.updated.isEmpty {
                        Text(memory.updated)
                            .accessibilityIdentifier("memory.detail.date")
                    }
                }
                .font(.subheadline)
                .foregroundStyle(.secondary)
                if !memory.description.isEmpty {
                    Text(memory.description)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("memory.detail.description")
                }
                Divider()
                if memory.body.isEmpty {
                    Text("没有正文")
                        .foregroundStyle(.secondary)
                } else {
                    MessageMarkdown(blocks: MarkdownDocument.blocks(from: memory.body), palette: .alfred)
                        .textSelection(.enabled)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("memory.detail.body")
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The form that adds a memory or changes one: a name, a description, a kind and the body. It checks what the contract
/// checks before it sends (`MemoryDraft`). It is left only through 取消, which asks when something was typed, or by saving.
///
/// A 409 for a stale version offers 重新载入: the list is read again and the draft becomes the memory as it is now, or the
/// pages close when it is gone. Any other refusal, Alfred's own 409 included (he is tidying memory), is shown at the top
/// with the draft kept. A 404 closes the pages and the list is read again.
struct MacMemoryForm: View {
    private enum Field: Hashable {
        case name
        case description
    }

    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var draft: MemoryDraft
    @State private var isSaving = false
    @State private var confirmsDiscarding = false
    @State private var confirmsReloading = false
    /// The words Alfred or the server refused with, until the next save.
    @State private var refusal: String?
    @FocusState private var focus: Field?

    /// Told when the memory turns out to be gone, so that the page under the sheet closes too.
    private let onGone: () -> Void

    /// A form for a new memory, or for changing `memory`.
    init(model: AppModel, editing memory: Memory? = nil, onGone: @escaping () -> Void = {}) {
        self.model = model
        _draft = State(initialValue: memory.map(MemoryDraft.init(editing:)) ?? MemoryDraft())
        self.onGone = onGone
    }

    var body: some View {
        VStack(spacing: 0) {
            Form {
                if let refusal {
                    Section {
                        Label(refusal, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                            .textSelection(.enabled)
                    }
                    .accessibilityIdentifier("memory.form.error")
                }
                Section {
                    TextField("名称", text: $draft.name)
                        .focused($focus, equals: .name)
                        .onSubmit { focus = .description }
                        .accessibilityIdentifier("memory.form.name")
                    TextField("描述", text: $draft.description, axis: .vertical)
                        .lineLimit(1...4)
                        .focused($focus, equals: .description)
                        .accessibilityIdentifier("memory.form.description")
                    notes(for: [.nameTooLong, .nameNotOneLine, .descriptionTooLong, .descriptionNotOneLine])
                        .accessibilityIdentifier("memory.form.notes")
                }
                Section {
                    Picker("类型", selection: $draft.kind) {
                        ForEach(draft.kindChoices, id: \.self) { kind in
                            Text(MemoryKind(kind).title).tag(kind)
                        }
                    }
                    .accessibilityIdentifier("memory.form.kind")
                    notes(for: [.kindUnknown])
                }
                Section("正文") {
                    TextEditor(text: $draft.body)
                        .font(.body)
                        .frame(minHeight: 160)
                        .accessibilityIdentifier("memory.form.body")
                    Text(draft.bodyCountText)
                        .monospacedDigit()
                        .foregroundStyle(draft.isBodyOverLimit ? Color.red : Color.secondary)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .accessibilityValue(draft.isBodyOverLimit ? "超出上限" : "")
                        .accessibilityIdentifier("memory.form.count")
                }
            }
            .formStyle(.grouped)
            .disabled(isSaving)
            Divider()
            HStack {
                Text(draft.isNew ? "新建记忆" : "编辑记忆")
                    .font(.headline)
                Spacer()
                Button("取消") { cancel() }
                    .keyboardShortcut(.cancelAction)
                    .accessibilityIdentifier("memory.form.cancel")
                Button("保存") { Task { await save() } }
                    .keyboardShortcut(.defaultAction)
                    .disabled(!draft.canSave(isSaving: isSaving))
                    .accessibilityIdentifier("memory.form.save")
            }
            .padding(12)
        }
        .frame(width: 520, height: 560)
        // The form is left through 取消, which asks when something was typed: no click outside, no Escape past it.
        .interactiveDismissDisabled(true)
        .onAppear {
            if draft.isNew { focus = .name }
        }
        .confirmationDialog("放弃修改？", isPresented: $confirmsDiscarding, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { dismiss() }
        }
        .alert("记忆已被改动", isPresented: $confirmsReloading) {
            Button("重新载入") { Task { await reload() } }
            Button("取消", role: .cancel) {}
        } message: {
            Text("重新载入会放弃你在这里的修改。")
        }
    }

    /// What is wrong with the fields above, in red, or nothing.
    @ViewBuilder
    private func notes(for problems: [MemoryDraft.Problem]) -> some View {
        let messages = draft.problems.filter { problems.contains($0) }.compactMap(\.message)
        if !messages.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(messages, id: \.self) { message in
                    Text(message)
                }
            }
            .font(.footnote)
            .foregroundStyle(.red)
        }
    }

    /// Leaves the form, after asking when something was typed.
    private func cancel() {
        if draft.isChanged {
            confirmsDiscarding = true
        } else {
            dismiss()
        }
    }

    private func save() async {
        guard draft.canSave(isSaving: isSaving) else { return }
        isSaving = true
        refusal = nil
        defer { isSaving = false }
        switch await model.saveMemory(draft) {
        case .saved:
            dismiss()
            // The memory is listed already; the read puts the list in the server's order and counts the prompt again.
            _ = await model.refreshMemories()
        case .stale:
            confirmsReloading = true
        case .gone:
            onGone()
            dismiss()
            _ = await model.refreshMemories()
        case let .refused(message):
            refusal = message
        }
    }

    /// 重新载入: the list is read again, and the draft becomes the memory as it is now. When the read fails, the usual
    /// alert says so and the draft stays; when the memory is not in the list any more, the pages close.
    private func reload() async {
        guard let list = await model.refreshMemories() else { return }
        if let fresh = list.memories.first(where: { $0.file == draft.file }) {
            draft.reload(fresh)
        } else {
            onGone()
            dismiss()
        }
    }
}
