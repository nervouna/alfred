import AlfredAppCore
import AlfredKit
import SwiftUI

/// Where a push in the 任务 and 文档 columns leads. The detail views link to each other by value (a task to its runs and
/// documents, a run to its parent, its document and its files), so one destination table serves the whole stack.
enum MacRoute: Hashable {
    case task(String)
    case run(String)
    case watcher(String)
    case document(String)
    case file(String)
}

extension View {
    /// The destinations of `MacRoute`.
    func macRouteDestinations() -> some View {
        navigationDestination(for: MacRoute.self) { route in
            switch route {
            case let .task(id): MacTaskDetailView(taskId: id)
            case let .run(id): MacRunDetailView(runId: id)
            case let .watcher(id): MacWatcherDetailView(watcherId: id)
            case let .document(id): MacDocumentScreen(documentId: id)
            case let .file(path): MacFileScreen(path: path)
            }
        }
    }
}

/// The 任务 list: the owner's tasks, the ended ones collapsed below, then the watchers and the recent runs. The tasks and
/// watchers come from the model, which keeps them current from the stream; the runs are fetched when the list appears
/// and on 刷新, and a run the stream knows takes its status from there.
struct MacTasksView: View {
    @Environment(AppModel.self) private var model
    @State private var loaded = LoadedRuns()
    @State private var showsEnded = false
    @State private var creating = false

    private var runs: [Run] {
        RunPresentation.merged(loaded: loaded.runs, streamed: model.runs)
    }

    /// Every failed read of the list, in the order it reads them: the runs, the tasks, the watchers.
    private var failures: [String] {
        [loaded.failure, model.taskFailure, model.watcherFailure].compactMap { $0 }
    }

    var body: some View {
        let open = model.taskCatalog.open
        let ended = model.taskCatalog.ended
        let watchers = model.watcherCatalog.all
        let isEmpty = open.isEmpty && ended.isEmpty && runs.isEmpty && watchers.isEmpty
        NavigationStack {
            List {
                if !isEmpty {
                    ForEach(Array(failures.enumerated()), id: \.offset) { _, failure in
                        Label(failure, systemImage: "exclamationmark.triangle")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
                if !open.isEmpty {
                    Section {
                        ForEach(open) { task in row(task) }
                    }
                }
                if !ended.isEmpty {
                    Section {
                        endedToggle(count: ended.count)
                        if showsEnded {
                            ForEach(ended) { task in row(task) }
                        }
                    }
                }
                if !watchers.isEmpty {
                    Section("监视器") {
                        ForEach(watchers) { watcher in
                            NavigationLink(value: MacRoute.watcher(watcher.id)) {
                                MacWatcherRow(watcher: watcher, botName: BotTag.name(of: watcher.botId, in: model.bots))
                            }
                            .accessibilityIdentifier("watcher.row.\(watcher.id)")
                        }
                    }
                }
                if !runs.isEmpty {
                    Section("最近运行") {
                        ForEach(runs, id: \.id) { run in
                            NavigationLink(value: MacRoute.run(run.id)) {
                                RunRow(run: run, botName: BotTag.name(of: run.botId, in: model.bots))
                            }
                            .accessibilityIdentifier("run.row.\(run.id)")
                        }
                    }
                } else if loaded.hasLoaded, loaded.failure == nil, !(open.isEmpty && ended.isEmpty) {
                    Section("最近运行") {
                        Text("还没有运行")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .overlay { placeholder(empty: isEmpty) }
            .task { await reload() }
            .macRouteDestinations()
            .navigationTitle("任务")
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button {
                        Task { await reload() }
                    } label: {
                        Label("刷新", systemImage: "arrow.clockwise")
                    }
                    .accessibilityIdentifier("tasks.refresh")
                    Button {
                        creating = true
                    } label: {
                        Label("新建任务", systemImage: "plus")
                    }
                    .accessibilityIdentifier("tasks.add")
                }
            }
            .sheet(isPresented: $creating) {
                MacTaskFormView(editing: nil)
            }
        }
    }

    private func row(_ task: AlfredTask) -> some View {
        NavigationLink(value: MacRoute.task(task.id)) {
            MacTaskRow(task: task, ownerZone: model.taskCatalog.timeZone, botName: BotTag.name(of: task.botId, in: model.bots))
        }
        .accessibilityIdentifier("task.row.\(task.id)")
    }

    private func endedToggle(count: Int) -> some View {
        Button {
            withAnimation { showsEnded.toggle() }
        } label: {
            HStack {
                Text("已结束")
                Text("\(count)")
                    .foregroundStyle(.secondary)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(showsEnded ? 90 : 0))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(showsEnded ? "已展开" : "已折叠")
        .accessibilityIdentifier("tasks.ended")
    }

    @ViewBuilder
    private func placeholder(empty: Bool) -> some View {
        if empty {
            if let failure = failures.first {
                ContentUnavailableView {
                    Label("无法载入任务和运行", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure)
                } actions: {
                    Button("重试") { Task { await reload() } }
                }
            } else if loaded.hasLoaded {
                ContentUnavailableView("还没有运行", systemImage: "checklist")
            } else {
                ProgressView()
            }
        }
    }

    private func reload() async {
        async let tasks: Void = model.refreshTasks()
        async let watchers: Void = model.refreshWatchers()
        await loaded.load(using: model.client)
        await tasks
        await watchers
    }
}

/// A task in a list: its title, its schedule in words and when it runs next. A paused task says so instead.
private struct MacTaskRow: View {
    let task: AlfredTask
    let ownerZone: String?
    /// The bot's name the task carries as a tag, nil for Alfred's tasks (see `BotTag`).
    let botName: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(task.title)
                    .lineLimit(2)
                if task.status == .paused {
                    Text(TaskPresentation.statusLabel(.paused))
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .overlay(Capsule().stroke(.orange.opacity(0.6), lineWidth: 0.5))
                }
                if let botName, let botId = task.botId {
                    BotTagView(name: botName, id: botId)
                }
            }
            Text(SchedulePresentation.words(task.schedule, ownerZone: ownerZone))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            if let next = task.nextRunAt {
                Text("下次 " + RunPresentation.relative(next))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// A watcher in a list: its title, a tag when it is a bot's, and how it is polled or why it is not.
private struct MacWatcherRow: View {
    let watcher: Watcher
    let botName: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(verbatim: watcher.title)
                    .lineLimit(2)
                if let botName, let botId = watcher.botId {
                    BotTagView(name: botName, id: botId)
                }
            }
            Text(WatcherPresentation.statusLine(watcher))
                .font(.subheadline)
                .foregroundStyle(watcher.status == .active ? Color.secondary : Color.orange)
                .lineLimit(1)
        }
        .accessibilityElement(children: .combine)
    }
}
