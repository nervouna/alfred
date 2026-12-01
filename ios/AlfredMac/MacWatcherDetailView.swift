import AlfredAppCore
import AlfredKit
import SwiftUI

/// One watcher: what it watches, how it last went, and the actions on it (pause or resume, delete). It never creates or
/// edits one. The watcher comes from the model, which the stream keeps current (`watcher.updated`): a pause shows when its
/// event lands, not before.
struct MacWatcherDetailView: View {
    let watcherId: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var actionFailure: String?
    @State private var isWorking = false
    @State private var confirmsDeleting = false

    var body: some View {
        List {
            if let failure = model.watcherFailure {
                Text(verbatim: failure)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            if let watcher = model.watcherCatalog.watcher(id: watcherId) {
                header(watcher)
                actions(watcher)
                details(watcher)
            }
        }
        .task { await model.refreshWatchers() }
        .overlay {
            if model.watcherCatalog.watcher(id: watcherId) == nil {
                ContentUnavailableView("这个监视器已删除", systemImage: "eye.slash")
            }
        }
        .navigationTitle(model.watcherCatalog.watcher(id: watcherId)?.title ?? "监视器")
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("watcher.detail")
        .alert("操作失败", isPresented: Binding(get: { actionFailure != nil }, set: { if !$0 { actionFailure = nil } })) {
            Button("好") {}
        } message: {
            Text(verbatim: actionFailure ?? "")
        }
        .confirmationDialog(
            "删除「\(model.watcherCatalog.watcher(id: watcherId)?.title ?? "")」？",
            isPresented: $confirmsDeleting,
            titleVisibility: .visible
        ) {
            Button("删除", role: .destructive) {
                Task { await delete() }
            }
        } message: {
            Text("删除后不再检查。")
        }
    }

    private func header(_ watcher: Watcher) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: watcher.title)
                    .font(.headline)
                Text(WatcherPresentation.statusLabel(watcher))
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(watcher.status == .active ? Color.green : Color.orange)
                    .accessibilityIdentifier("watcher.detail.status")
            }
        }
    }

    private func actions(_ watcher: Watcher) -> some View {
        Section {
            if watcher.status == .active {
                Button {
                    Task { await change { try await model.pauseWatcher(id: watcherId) } }
                } label: {
                    Label("暂停", systemImage: "pause")
                }
                .disabled(isWorking)
                .accessibilityIdentifier("watcher.pause")
            } else {
                Button {
                    Task { await change { try await model.resumeWatcher(id: watcherId) } }
                } label: {
                    Label("恢复", systemImage: "play.circle")
                }
                .disabled(isWorking)
                .accessibilityIdentifier("watcher.resume")
            }
            Button(role: .destructive) {
                confirmsDeleting = true
            } label: {
                Label("删除", systemImage: "trash")
            }
            .disabled(isWorking)
            .accessibilityIdentifier("watcher.delete")
        }
    }

    private func details(_ watcher: Watcher) -> some View {
        Section {
            LabeledContent("网址") { Text(verbatim: watcher.url).textSelection(.enabled) }
            LabeledContent("路径") { Text(verbatim: watcher.pointer).textSelection(.enabled) }
            LabeledContent("条件") { Text(verbatim: WatcherPresentation.condition(watcher.condition)) }
            LabeledContent("间隔", value: "每 \(watcher.intervalMinutes) 分钟")
            if let taskId = watcher.taskId {
                LabeledContent("唤醒任务") { Text(verbatim: model.taskCatalog.task(id: taskId)?.title ?? taskId) }
            }
            if let value = watcher.lastValue {
                LabeledContent("最近的值") { Text(verbatim: value).textSelection(.enabled) }
            }
            if let checked = watcher.lastCheckedAt {
                LabeledContent("上次检查", value: RunPresentation.dateTime(checked))
            }
            if let hit = watcher.lastHitAt {
                LabeledContent("上次命中", value: RunPresentation.dateTime(hit))
            }
            if let error = watcher.lastError {
                LabeledContent("最近的错误") {
                    Text(verbatim: watcher.failures > 0 ? "\(error)（连续失败 \(watcher.failures) 次）" : error)
                        .textSelection(.enabled)
                }
            }
        }
    }

    /// Runs one action, one at a time, and shows the server's own words when it refuses.
    private func change(_ action: () async throws -> Void) async {
        guard !isWorking else { return }
        isWorking = true
        defer { isWorking = false }
        do {
            try await action()
        } catch {
            actionFailure = LoadFailure.commandMessage(for: error)
        }
    }

    private func delete() async {
        var deleted = false
        await change {
            try await model.deleteWatcher(id: watcherId)
            deleted = true
        }
        if deleted { dismiss() }
    }
}
