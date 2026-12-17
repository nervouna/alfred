import AlfredAppCore
import AlfredKit
import SwiftUI

/// The Settings window (⌘,): 通用, what is configurable, and 档案, Alfred's rules and memories. Unpairing stays in the app
/// menu.
struct MacSettingsView: View {
    @Bindable var model: AppModel

    var body: some View {
        Group {
            if model.isPaired {
                TabView {
                    Tab("通用", systemImage: "gearshape") {
                        MacGeneralSettings(model: model)
                    }
                    Tab("档案", systemImage: "person.text.rectangle") {
                        MacProfileSettings(model: model)
                    }
                }
            } else {
                ContentUnavailableView("尚未配对", systemImage: "link.badge.plus")
            }
        }
        .environment(model)
        // Every link the app shows was written by the agent: only web addresses reach the system.
        .environment(\.openURL, OpenURLAction { WebLink.opens($0) ? .systemAction : .discarded })
        .frame(width: 620, height: 560)
        .alert(model.actionFailure ?? "", isPresented: failureShown) {}
    }

    private var failureShown: Binding<Bool> {
        Binding(
            get: { model.actionFailure != nil },
            set: { if !$0 { model.actionFailure = nil } }
        )
    }
}

/// 通用: the settings the iPhone's 设置 screen shows. A change is sent as soon as it is made and shows as saved at once;
/// one another device makes arrives from the stream.
private struct MacGeneralSettings: View {
    let model: AppModel
    @State private var confirmsResetting = false

    private var catalog: SettingsCatalog {
        model.settingsCatalog
    }

    var body: some View {
        Form {
            if catalog.settings == nil {
                loading
            } else {
                if let failure = model.settingsFailure {
                    Label(failure, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("settings.error")
                }
                modelSection
                spendSection
                sessionSection
                memorySection
                ideasSection
                resetSection
            }
            notificationSection
            deviceSection
            versionSection
        }
        .formStyle(.grouped)
        .task {
            async let notifications: Void = model.refreshNotificationState()
            await model.refreshSettings()
            await notifications
        }
        .confirmationDialog("全部恢复默认？", isPresented: $confirmsResetting, titleVisibility: .visible) {
            Button("全部恢复默认", role: .destructive) {
                Task { await model.updateSettings(SettingsChanges(reset: model.settingsCatalog.resetAllKeys)) }
            }
            .accessibilityIdentifier("settings.resetAll.confirm")
        }
    }

    private var loading: some View {
        Section {
            if let failure = model.settingsFailure {
                Label(failure, systemImage: "exclamationmark.triangle")
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("settings.error")
                Button("重试") { Task { await model.refreshSettings() } }
                    .accessibilityIdentifier("settings.retry")
            } else {
                ProgressView()
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("settings.loading")
            }
        }
    }

    private var modelSection: some View {
        Section {
            Picker(
                "模型",
                selection: Binding(
                    get: { catalog.model ?? .sonnet },
                    set: { choice in Task { await model.updateSettings(SettingsChanges(model: choice)) } }
                )
            ) {
                ForEach(catalog.modelChoices, id: \.rawValue) { choice in
                    Text(catalog.chatModelLabel(choice)).tag(choice)
                }
            }
            .accessibilityIdentifier("settings.model")
        }
    }

    private var spendSection: some View {
        Section("花费") {
            CapField(
                title: "每日上限", id: "settings.dailyBudget", range: SettingsPresentation.dailyBudget,
                current: catalog.dailyBudgetUsd
            ) { model.adjustSettings(SettingsChanges(dailyBudgetUsd: $0)) }
            CapField(
                title: "每月上限", id: "settings.monthlyBudget", range: SettingsPresentation.monthlyBudget,
                current: catalog.monthlyBudgetUsd
            ) { model.adjustSettings(SettingsChanges(monthlyBudgetUsd: $0)) }
            stepper(
                "单次运行上限", id: "settings.runBudget", range: SettingsPresentation.runBudget,
                value: \.runBudgetUsd, text: SettingsPresentation.cap
            ) { SettingsChanges(runBudgetUsd: $0) }
            LabeledContent("今日已花", value: catalog.spentTodayUsd.map(SettingsPresentation.spent) ?? "—")
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("settings.spentToday")
            LabeledContent("本月已花", value: catalog.spentMonthUsd.map(SettingsPresentation.spent) ?? "—")
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("settings.spentMonth")
        }
    }

    private var sessionSection: some View {
        Section("会话") {
            stepper(
                "空闲自动换会话", id: "settings.sessionIdleHours", range: SettingsPresentation.sessionIdleHours,
                value: \.sessionIdleHours, text: SettingsPresentation.idleHours
            ) { SettingsChanges(sessionIdleHours: $0) }
            Picker(
                "压缩阈值",
                selection: Binding(
                    get: { catalog.compactTokens ?? 0 },
                    set: { choice in Task { await model.updateSettings(SettingsChanges(compactTokens: choice)) } }
                )
            ) {
                ForEach(catalog.compactTokensChoices, id: \.self) { choice in
                    Text(SettingsPresentation.compactTokens(choice)).tag(choice)
                }
            }
            .accessibilityIdentifier("settings.compactTokens")
        }
    }

    private var memorySection: some View {
        Section("记忆") {
            stepper(
                "扫描间隔", id: "settings.memoryScanMinutes", range: SettingsPresentation.memoryScanMinutes,
                value: \.memoryScanMinutes, text: SettingsPresentation.scanInterval
            ) { SettingsChanges(memoryScanMinutes: $0) }
            stepper(
                "单次预算", id: "settings.memoryScanBudget", range: SettingsPresentation.memoryScanBudget,
                value: \.memoryScanBudgetUsd, text: SettingsPresentation.cap
            ) { SettingsChanges(memoryScanBudgetUsd: $0) }
        }
    }

    private var ideasSection: some View {
        Section("想法") {
            Toggle(
                "每天生成",
                isOn: Binding(
                    get: { catalog.ideasAt != nil },
                    set: { on in
                        let change = SettingsChanges.IdeasAt.at(SettingsPresentation.defaultIdeasAt)
                        Task { await model.updateSettings(SettingsChanges(ideasAt: on ? change : .off)) }
                    }
                )
            )
            .accessibilityIdentifier("settings.ideasEnabled")
            if let time = catalog.ideasAt {
                DatePicker(
                    "时间",
                    selection: Binding(
                        get: { SettingsPresentation.date(for: catalog.ideasAt ?? time) },
                        set: { model.adjustSettings(SettingsChanges(ideasAt: .at(SettingsPresentation.time(of: $0)))) }
                    ),
                    displayedComponents: .hourAndMinute
                )
                .environment(\.timeZone, SettingsPresentation.timeZone)
                .accessibilityIdentifier("settings.ideasAt")
            }
        }
    }

    private var resetSection: some View {
        Section {
            Button("全部恢复默认", role: .destructive) { confirmsResetting = true }
                .disabled(!catalog.canResetAll)
                .accessibilityIdentifier("settings.resetAll")
        }
    }

    /// A row with a stepper for a number: its value is in the row, shows as changed at once, and is sent once the owner
    /// has stopped clicking. A value outside the range (a deployment may set one) comes into it on the first click.
    private func stepper(
        _ title: String,
        id: String,
        range: SettingsRange,
        value: KeyPath<SettingsCatalog, Double?>,
        text: @escaping (Double) -> String,
        change: @escaping (Double) -> SettingsChanges
    ) -> some View {
        let current = catalog[keyPath: value] ?? range.bounds.lowerBound
        return Stepper(
            value: Binding(
                get: { model.settingsCatalog[keyPath: value] ?? range.bounds.lowerBound },
                set: { proposed in
                    let next = range.normalized(proposed)
                    guard next != model.settingsCatalog[keyPath: value] else { return }
                    model.adjustSettings(change(next))
                }
            ),
            in: range.bounds,
            step: range.step
        ) {
            HStack {
                Text(title)
                Spacer(minLength: 8)
                Text(text(current))
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityLabel(title)
        .accessibilityValue(text(current))
        .accessibilityIdentifier(id)
    }

    private var notificationSection: some View {
        Section("通知") {
            LabeledContent("系统通知", value: SettingsPresentation.authorizationLabel(model.notificationAuthorization))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("settings.notifications")
            Button("打开系统设置") { model.openNotificationSettings() }
                .accessibilityIdentifier("settings.notifications.open")
        }
    }

    @ViewBuilder
    private var deviceSection: some View {
        if let credentials = model.credentials {
            Section("设备") {
                LabeledContent("服务器", value: SettingsPresentation.serverHost(credentials.server))
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("settings.server")
                LabeledContent("设备", value: credentials.deviceId)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("settings.device")
            }
        }
    }

    private var versionSection: some View {
        Section {
            Text(SettingsPresentation.version(Bundle.main.infoDictionary))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
                .textSelection(.enabled)
                .accessibilityIdentifier("settings.version")
        }
    }
}
