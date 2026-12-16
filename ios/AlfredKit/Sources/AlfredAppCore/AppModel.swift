import AlfredKit
import Foundation
import Observation
import os

/// The app's tabs. The model owns the one on screen so a notification can open the chat.
public enum AppTab: Hashable {
    case chat
    case tasks
    case documents
    case ideas
    case settings
}

/// What the app knows and does: whether it is paired, the stream of events from Alfred and the timeline they
/// build, and the owner's sends. Views read it and call it; they hold no state of their own beyond what they edit.
@MainActor
@Observable
public final class AppModel {
    /// Why a pairing attempt did not pair.
    public enum PairingFailure: Hashable {
        /// The code is not a pairing this app can read.
        case invalidCode
        /// 401: the server does not accept the device token.
        case deviceRefused
        /// 403: Cloudflare Access refused the service token.
        case accessRefused
        case server(status: Int)
        case network(String)
        /// The keychain would not take the credentials.
        case storage

        /// The text the pairing screen shows.
        public var message: String {
            switch self {
            case .invalidCode: "这不是有效的配对信息"
            case .deviceRefused: "服务器拒绝了这台设备，请重新生成配对信息"
            case .accessRefused: "Cloudflare Access 拒绝了请求"
            case let .server(status): "服务器返回了意外的状态 \(status)"
            case let .network(reason): "无法连接服务器：\(reason)"
            case .storage: "无法把配对信息存入钥匙串"
            }
        }
    }

    /// What the chat shows below the messages for a run: the parts of the reply written so far, whether Alfred is
    /// writing, and the step the run is on.
    public struct LiveReply: Identifiable, Hashable {
        public let runId: String
        /// The whole parts of the draft: while the run runs, those a separator has closed, so that a bubble shows only
        /// once its text is complete; afterwards, all of them.
        public let parts: [String]
        /// Whether the run has ended, so that `parts` is the whole reply and no part is still to come.
        public let isWhole: Bool
        /// Whether the chat shows Alfred typing: the run runs, has not answered since the owner's last message or has
        /// started writing again, and is not waiting on the owner's answer to a question.
        public let isTyping: Bool
        /// Whether the stream's backlog has confirmed this state: false for a run known only from the cached events of a
        /// cold launch, which keeps its typing bubble but may have ended while the app was closed. Only a run the chat sees
        /// typing once confirmed has its bubbles paced; the stored replies the backlog brings for any other show at once.
        public let isConfirmed: Bool
        public let stepText: String?

        public var id: String { runId }
    }

    /// A scheduled task's run that is running, as the banner above the composer shows it: the task's title (the run's
    /// when the app does not know the task) and the latest step.
    public struct TaskRunBanner: Identifiable, Hashable {
        public let runId: String
        public let title: String
        public let stepText: String?

        public var id: String { runId }
    }

    /// A message or a question card the chat should scroll to. `chatId` is the chat the row is in (`Bot.alfredId` or a
    /// bot's id): only that chat's view acts on the request. `number` is new for each request, so asking for the same
    /// row twice scrolls twice.
    public struct RevealRequest: Hashable {
        public let chatId: String
        public let itemId: String
        public let number: Int
    }

    /// A task the 任务 tab should show. `number` is new for each request, so asking for the same task twice opens it twice.
    public struct TaskOpenRequest: Hashable {
        public let taskId: String
        public let number: Int
    }

    /// Opens the event stream of a client from an event id. The app opens an `EventStream`; tests open streams they script.
    /// It is not async: an async opener reached through the default argument crashed on its first resume under Swift 6.2.
    /// Fetches a reply's audio from the server by message id. The app calls the client; tests script it.
    public typealias SpeechAudioFetcher = @Sendable (AlfredClient, String) async throws -> Data
    public typealias StreamOpener = @Sendable (AlfredClient, Int64) -> AsyncStream<EventStreamUpdate>

    /// The device's credentials; `nil` until it is paired.
    public private(set) var credentials: Credentials?
    /// Alfred's chat and every bot's. It is changed only through `changeChats`: the value is written first and the views
    /// are told after. An observed property announces a change before it makes it, and SwiftUI can update the views right
    /// then, so a view that read the chats there saw the old ones, and was not told again when the new ones landed (#218).
    public var chats: Chats {
        _ = chatsVersion
        return storedChats
    }
    @ObservationIgnored private var storedChats = Chats()
    private var chatsVersion = 0
    /// Changes whenever a stored event, or a live event that creates a chat, changes the chats: not for a live event
    /// that only grows a draft or moves a step, which tells the views that read `liveReplies(botId:)` and no others.
    /// What a view derives from the chats can be kept for as long as this stays.
    public var chatsRevision: Int { chatsVersion }
    /// One signal for each chat, told when what `liveReplies(botId:)` returns for it changes between two changes of the
    /// chats. It is told after the cache is written, for the reason `chats` is.
    @ObservationIgnored private var liveSignals: [String: LiveSignal] = [:]
    /// What `liveReplies(botId:)` last computed for each chat, and what it was computed from.
    @ObservationIgnored private var liveCaches: [String: LiveCache] = [:]
    /// What the chat shows: Alfred's own timeline.
    public var timeline: Timeline {
        chats.alfred
    }
    /// The timeline of the chat a `botId` names (nil is Alfred's): empty for a bot whose chat has no objects yet.
    public func timeline(botId: String?) -> Timeline {
        chats.timeline(botId: botId) ?? Timeline(botId: botId)
    }
    /// The bots, oldest created first.
    public var bots: [Bot] {
        chats.bots
    }
    /// The runs of every chat, by run id.
    public var runs: [String: Run] {
        chats.runs
    }
    /// The owner's tasks: the list read from the server, kept current by `task.updated` events.
    public private(set) var taskCatalog = TaskCatalog()
    /// Why the last read of the task list failed, until a read works.
    public private(set) var taskFailure: String?
    /// The owner's documents: the list read from the server, kept current by `document.updated` events.
    public private(set) var documentCatalog = DocumentCatalog()
    /// Why the last read of the document list failed, until a read works.
    public private(set) var documentFailure: String?
    /// Alfred's ideas: the list read from the server, kept current by `idea.updated` events.
    public private(set) var ideaCatalog = IdeaCatalog()
    /// Why the last read of the idea list failed, until a read works.
    public private(set) var ideaFailure: String?
    /// The root ALFRED.md as the server last gave it: read by `refreshRules`, replaced by a save of the owner's.
    public private(set) var rules: Rules?
    /// How many reads of the rules are out.
    private var rulesReads = 0
    /// Alfred's long-term memories: the list read from the server, with the owner's own changes applied as they are made.
    public private(set) var memoryCatalog = MemoryCatalog()
    /// How many reads of the memory list are out.
    private var memoryReads = 0
    /// Alfred's settings: what the server says, with the owner's unsaved changes laid over them.
    public private(set) var settingsCatalog = SettingsCatalog()
    /// How many settings reads have been sent, and the number of the newest one that has answered. They live here and
    /// not in the catalog, which is replaced when the pairing ends, so a read sent for the old one cannot count for the new.
    private var settingsReadsSent = 0
    private var settingsReadsAnswered = 0
    /// Why the last read of the settings failed, until a read works.
    public private(set) var settingsFailure: String?
    /// What the owner has allowed for notifications, once the system has said.
    public private(set) var notificationAuthorization: NotificationAuthorization?
    /// The ideas the owner has seen, kept on the phone.
    public let seenIdeas: SeenIdeas
    /// The event each chat has been seen up to: what the unread counts are counted from.
    public let seenChats: SeenChats
    /// The chat on screen (its id: `Bot.alfredId` for Alfred's), or nil when none is. A chat reports itself in
    /// `chatAppeared` and `chatDisappeared`.
    private(set) var visibleChat: String?
    /// The chats pushed on the 对话 tab's stack, below the list.
    public var chatPath: [ChatRoute] = []
    /// The comments on documents that the owner wrote and has not submitted. They are kept on the phone.
    public let annotationDrafts: DraftStore
    /// The workspace files kept on disk, `nil` for a model made without one. Unpairing removes them.
    public let fileCache: FileCache?
    /// The stored events kept on disk, `nil` for a model made without one: a launch applies them before the first frame
    /// and the stream resumes after them. Unpairing removes them.
    @ObservationIgnored private let eventCache: EventCache?
    /// The cache's last line, until the stream has shown that the server holds the same event at its id: the stream
    /// resumes one event early to check it, and a server without it, or with another text, is another log.
    @ObservationIgnored private var cacheCheck: StoredFrame?
    /// The id of the last stored frame taken, from the cache or the stream, decoded or not.
    @ObservationIgnored private var lastStoredId: Int64 = 0
    /// Whether the event stream is connected right now.
    public private(set) var isConnected = false
    /// The access error that stopped the stream, until the owner pairs again or retries.
    public private(set) var streamFailure: AlfredError?
    public private(set) var pairingFailure: PairingFailure?
    public private(set) var isPairing = false
    /// The client ids of pending messages whose send failed.
    public private(set) var failedClientIds: Set<String> = []
    /// A failure to show once, for an action the owner took.
    public var actionFailure: String?
    /// The files chosen for the next message, in the order they were chosen.
    public private(set) var draftAttachments: [Attachment] = []
    /// The files of the owner's pending messages by client id, each with how far its upload is. A message's entry goes
    /// when its echo arrives.
    public private(set) var outgoingAttachments: [String: [Attachment]] = [:]
    /// The questions with an answer on its way, until they close.
    public private(set) var answeringQuestions: Set<String> = []
    /// Why the last answer to a question failed, by question id. The question stays open.
    public private(set) var answerFailures: [String: String] = [:]
    /// How many calls to `attach` are bringing files in.
    private var stagingCount = 0
    /// The tab on screen.
    public var selectedTab = AppTab.chat {
        didSet {
            if selectedTab != .chat {
                stopDictation()
                stopSpeaking()
            }
            noteIdeasSeen()
            noteChatsSeen()
        }
    }
    /// What the owner has typed in the chat's composer and not sent. 讨论 adds an idea to it. Once it is blank, by
    /// whatever path, the draft is no longer a dictation.
    public var composerText = "" {
        didSet {
            if !ComposerKey.canSend(composerText) { isVoiceDraft = false }
        }
    }
    /// Whether the composer's text holds a dictated part: the message it becomes is sent as voice.
    public private(set) var isVoiceDraft = false
    /// The locales the composer dictates in at once, once the phone has said it can: Chinese and English, or the one
    /// it supports. Empty shows no microphone.
    public private(set) var dictationLocales: [Locale] = []
    /// The first locale the composer dictates in; nil shows no microphone.
    public var dictationLocale: Locale? {
        dictationLocales.first
    }
    /// Whether the recogniser's models for every one of `dictationLocales` are on the phone.
    public private(set) var dictationInstalled = false
    /// Where dictation is: what the composer's microphone and field show.
    public private(set) var dictationState = DictationState.idle
    /// Whether a reply is being read aloud, or waits to be: the chat shows a stop control.
    public private(set) var isSpeaking = false
    /// The owner's choices for reading replies aloud, kept on the phone.
    public let speechPreferences: SpeechPreferences
    /// The task whose detail the 任务 tab should open. It stays until the tab has opened it (`taskOpenHandled`).
    public private(set) var taskOpenRequest: TaskOpenRequest?
    /// Where the chat should scroll to. It stays until the chat has seen the row on screen (`revealHandled`).
    public private(set) var revealRequest: RevealRequest?

    /// The read of the idea list that follows a generation's end, while it runs, and whether another end came meanwhile.
    @ObservationIgnored private var ideaRefreshAfterGeneration: Task<Void, Never>?
    @ObservationIgnored private var ideaRefreshAgain = false

    /// How long a settings stepper waits after a tap before it sends, so several taps make one command.
    @ObservationIgnored private let settingsCoalescing: Duration
    /// How long an answer may wait for another one to the same question before it is given up.
    @ObservationIgnored private let answerWaitLimit: Duration
    /// The wait that follows a tap on a stepper, and the calls that send what is staged, while either runs.
    @ObservationIgnored private var settingsTimer: Task<Void, Never>?
    @ObservationIgnored private var settingsSender: Task<Void, Never>?

    @ObservationIgnored private let store: any CredentialStore
    @ObservationIgnored private let session: URLSession
    @ObservationIgnored private let makeClientId: () -> String
    @ObservationIgnored private let openStream: StreamOpener
    @ObservationIgnored private let push: any PushSystem
    @ObservationIgnored private let dictation: any DictationSystem
    @ObservationIgnored private let dictationTiming: DictationTiming
    /// Counts the presses of the microphone. Whatever belongs to an older press (its preparation, its session's results,
    /// its timers) is dropped.
    @ObservationIgnored private var dictationGeneration = 0
    /// Why the microphone is wanted for the current press, if it still is.
    @ObservationIgnored private var microphoneWant = MicrophoneWant.none
    /// The session of the current press, from its start until its text is in the composer.
    @ObservationIgnored private var dictationSession: (any DictationSession)?
    /// The last session that was stopped: the next start waits for it to be fully done.
    @ObservationIgnored private var lastSession: (any DictationSession)?
    /// What the current session's transcribers have recognised; the state shows the chosen transcript.
    @ObservationIgnored private var dictationHearing = DictationHearing(transcribers: 0)
    /// The current press's work (preparation, then reading the session) and its limit and finishing timers.
    @ObservationIgnored private var dictationTask: Task<Void, Never>?
    @ObservationIgnored private var dictationTimer: Task<Void, Never>?
    @ObservationIgnored private let speech: any SpeechSystem
    @ObservationIgnored private let fetchSpeechAudio: SpeechAudioFetcher
    /// The client ids of the voice messages this launch sent whose echo has not come yet.
    @ObservationIgnored private var sentVoiceClientIds: Set<String> = []
    /// The runs whose replies are read aloud: a voice message of this launch started or steered them, and they have not
    /// ended. Every stop forgets them.
    @ObservationIgnored private var spokenRuns: Set<String> = []
    /// Every reply of a spoken run that was considered, read or not, so that none is read twice or later.
    @ObservationIgnored private var consideredReplies: Set<String> = []
    /// The replies waiting to be read, in order, with the chat each is in.
    @ObservationIgnored private var speechQueue: [(messageId: String, botId: String?, utterance: Utterance)] = []
    /// The reply being read.
    @ObservationIgnored private var speechTask: Task<Void, Never>?
    /// Counts the stops, so an utterance that ends after one is not taken for the current one.
    @ObservationIgnored private var speechGeneration = 0
    /// The APNs environment this build registers with; `nil` registers nothing.
    @ObservationIgnored private let pushEnvironment: PushEnvironment?
    /// Which app the token is registered for; `nil` is the iPhone app, which the server takes for an absent value.
    @ObservationIgnored private let pushApp: PushApp?
    /// The APNs device token the system last handed over.
    @ObservationIgnored private var pushToken: Data?
    /// The registration Alfred accepted for these credentials, so the same token is not sent again.
    @ObservationIgnored private var registeredPush: PushRegistration?
    /// The timeline row of each stored message and question, and the chat it is in, by the id of the event that created
    /// it. A notification names an event.
    @ObservationIgnored private var itemsByEvent: [Int64: (chatId: String, itemId: String)] = [:]
    @ObservationIgnored private var revealCount = 0
    /// The folded text of the messages the search has read.
    @ObservationIgnored private var search = ChatSearch()
    /// The event of a tapped notification that the timeline does not have yet (a cold launch taps before the stream has
    /// replayed it). It is revealed when that event is tracked, if its chat is still the one pushed; a later tap replaces it.
    @ObservationIgnored private var pendingRevealEventId: Int64?
    /// A tapped notification of a bot the app has not listed yet (a cold launch taps before the bot list arrives): it is
    /// opened when that bot appears. A later tap replaces it.
    @ObservationIgnored private var pendingTarget: NotificationTarget?
    @ObservationIgnored private var taskOpenCount = 0
    /// The answer to each question that is on its way, so that the next one is sent after it has ended.
    @ObservationIgnored private var answerChains: [String: Task<(any Error)?, Never>] = [:]
    /// Whether the scene is in the foreground. The stream runs only then.
    @ObservationIgnored private var isForeground = false
    @ObservationIgnored private var streamTask: Task<Void, Never>?
    /// Counts the streams started, so a stream that ended can tell it is not the current one.
    @ObservationIgnored private var streamGeneration = 0
    /// Whether the stream has delivered its backlog since the pairing: a chat first listed before that would count the
    /// replay of its old history as unread.
    @ObservationIgnored private var hasBacklog = false
    /// Whether a connection has delivered its whole backlog since the pairing or a rebuild: until then a run known only
    /// from the cached events is not confirmed (`LiveReply.isConfirmed`).
    @ObservationIgnored private var hasCaughtUp = false

    public init(
        store: any CredentialStore,
        session: URLSession = .shared,
        push: any PushSystem = NoPushSystem(),
        pushEnvironment: PushEnvironment? = nil,
        pushApp: PushApp? = nil,
        dictation: any DictationSystem = NoDictation(),
        dictationTiming: DictationTiming = DictationTiming(),
        speech: any SpeechSystem = NoSpeech(),
        speechPreferences: SpeechPreferences = SpeechPreferences(),
        draftFile: DraftFile? = nil,
        fileCache: FileCache? = nil,
        eventCache: EventCache? = nil,
        seenIdeas: SeenIdeas = SeenIdeas(),
        seenChats: SeenChats = SeenChats(),
        settingsCoalescing: Duration = .milliseconds(500),
        answerWaitLimit: Duration = .seconds(15),
        makeClientId: @escaping () -> String = { "c-" + UUID().uuidString.lowercased() },
        openStream: @escaping StreamOpener = AppModel.openEventStream,
        fetchSpeechAudio: @escaping SpeechAudioFetcher = AppModel.fetchSpeechAudio
    ) {
        self.store = store
        annotationDrafts = DraftStore(file: draftFile)
        self.fileCache = fileCache
        self.seenIdeas = seenIdeas
        self.seenChats = seenChats
        self.settingsCoalescing = settingsCoalescing
        self.answerWaitLimit = answerWaitLimit
        self.session = session
        self.push = push
        self.pushEnvironment = pushEnvironment
        self.pushApp = pushApp
        self.dictation = dictation
        self.dictationTiming = dictationTiming
        self.speech = speech
        self.fetchSpeechAudio = fetchSpeechAudio
        self.speechPreferences = speechPreferences
        self.makeClientId = makeClientId
        self.openStream = openStream
        self.eventCache = eventCache
        credentials = try? store.load()
        applyCache()
    }

    /// Applies the cached events in one piece, before any view reads the model: the chats, the catalogs and the items a
    /// notification can name, with no request and without counting as the stream's backlog for what is unread. A cache
    /// without a pairing belongs to none and is removed.
    private func applyCache() {
        guard let eventCache else { return }
        guard credentials != nil else {
            eventCache.clear()
            return
        }
        let lines = eventCache.load()
        guard let last = lines.last else { return }
        for line in lines {
            if let event = line.event { apply(event, replaying: true) }
        }
        lastStoredId = last.frame.id
        cacheCheck = last.frame
    }

    /// Fetches the server's MP3 of a reply by its message id.
    nonisolated public static func fetchSpeechAudio(_ client: AlfredClient, messageId: String) async throws -> Data {
        try await client.speechAudio(messageId: messageId)
    }

    nonisolated public static func openEventStream(_ client: AlfredClient, after lastEventId: Int64) -> AsyncStream<EventStreamUpdate> {
        EventStream(client: client, after: lastEventId).updates()
    }

    public var isPaired: Bool {
        credentials != nil
    }

    public var client: AlfredClient? {
        credentials.map { AlfredClient(credentials: $0, session: session) }
    }

    // MARK: Pairing

    /// Pairs from what a QR code or the pasteboard held: the pairing JSON, alone or after other text such as the
    /// `[pairing]` label `app-dev` prints. The credentials are saved only once the server accepts them.
    public func pair(with payload: String) async {
        guard !isPairing else { return }
        isPairing = true
        pairingFailure = nil
        defer { isPairing = false }

        guard let pairing = Self.pairing(in: payload) else {
            pairingFailure = .invalidCode
            return
        }
        let candidate = Credentials(pairing: pairing)
        do {
            try await AlfredClient(credentials: candidate, session: session).ping()
        } catch {
            pairingFailure = Self.failure(of: error)
            return
        }
        do {
            try store.save(candidate)
        } catch {
            pairingFailure = .storage
            return
        }
        stopStream()
        reset()
        credentials = candidate
        startStreamIfNeeded()
        Task { await refreshBots() }
        startPush()
        await registerPushIfPossible()
    }

    /// Forgets the pairing: deletes the credentials and the timeline, and returns to the pairing screen.
    public func unpair() {
        do {
            try store.delete()
        } catch {
            actionFailure = "无法清除钥匙串中的配对信息"
            return
        }
        stopStream()
        reset()
        credentials = nil
        pairingFailure = nil
        push.unregisterForRemoteNotifications()
        pushToken = nil
    }

    private func reset() {
        changeChats { $0 = Chats() }
        taskCatalog = TaskCatalog()
        taskFailure = nil
        documentCatalog = DocumentCatalog()
        documentFailure = nil
        ideaCatalog = IdeaCatalog()
        ideaFailure = nil
        ideaRefreshAgain = false
        rules = nil
        memoryCatalog = MemoryCatalog()
        settingsCatalog = SettingsCatalog()
        // A read still out was sent for the catalog that is gone.
        settingsReadsAnswered = settingsReadsSent
        settingsFailure = nil
        settingsTimer?.cancel()
        settingsTimer = nil
        seenIdeas.clear()
        seenChats.clear()
        hasBacklog = false
        hasCaughtUp = false
        eventCache?.clear()
        cacheCheck = nil
        lastStoredId = 0
        stopSpeaking()
        sentVoiceClientIds = []
        consideredReplies = []
        visibleChat = nil
        chatPath = []
        cancelDictation()
        composerText = ""
        isVoiceDraft = false
        taskOpenRequest = nil
        annotationDrafts.clear()
        fileCache?.clear()
        failedClientIds = []
        AttachmentStaging.discard(draftAttachments + outgoingAttachments.values.flatMap { $0 })
        draftAttachments = []
        outgoingAttachments = [:]
        answeringQuestions = []
        answerFailures = [:]
        streamFailure = nil
        isConnected = false
        registeredPush = nil
        itemsByEvent = [:]
        search = ChatSearch()
        revealRequest = nil
        pendingRevealEventId = nil
        pendingTarget = nil
    }

    private static func pairing(in text: String) -> Pairing? {
        guard let open = text.firstIndex(of: "{"), let close = text.lastIndex(of: "}"), open < close else { return nil }
        return try? JSONDecoder().decode(Pairing.self, from: Data(text[open...close].utf8))
    }

    private static func failure(of error: any Error) -> PairingFailure {
        switch error {
        case AlfredError.unauthorized: .deviceRefused
        case AlfredError.forbidden: .accessRefused
        case let AlfredError.http(status, _): .server(status: status)
        default: .network(error.localizedDescription)
        }
    }

    // MARK: The event stream

    /// The scene is active: follow the stream from the last event the timeline has.
    public func foreground() {
        isForeground = true
        startStreamIfNeeded()
        noteIdeasSeen()
        noteChatsSeen()
        Task { await refreshBots() }
        // The owner may have changed the permission in the system's settings.
        Task { await refreshNotificationState() }
    }

    /// The scene went to the background: drop the stream. The timeline keeps its place for the next `foreground`.
    public func background() {
        isForeground = false
        stopDictation()
        stopSpeaking()
        stopStream()
    }

    /// Tries again after Cloudflare Access refused the stream. A stream task still held is stopped first, so the retry
    /// always starts a fresh stream, from the last event the timeline has.
    public func retryStream() {
        stopStream()
        streamFailure = nil
        startStreamIfNeeded()
    }

    private func startStreamIfNeeded() {
        guard isForeground, streamTask == nil, streamFailure == nil, let client else { return }
        // Until the cache is checked, the stream starts at its last event, to compare it.
        let after = cacheCheck.map { $0.id - 1 } ?? max(chats.lastEventId, lastStoredId)
        let open = openStream
        streamGeneration += 1
        let generation = streamGeneration
        streamTask = Task { [weak self] in
            for await update in open(client, after) {
                guard let self, !Task.isCancelled else { return }
                self.handle(update)
            }
            self?.streamEnded(generation)
        }
    }

    private func stopStream() {
        streamTask?.cancel()
        streamTask = nil
        isConnected = false
    }

    private func streamEnded(_ generation: Int) {
        guard generation == streamGeneration else { return }
        streamTask = nil
        isConnected = false
    }

    private func handle(_ update: EventStreamUpdate) {
        switch update {
        case .connected:
            isConnected = true
            // The stream is up, or up again: whatever changed while it was down is in the list.
            Task { await refreshTasks() }
            Task { await refreshIdeas() }
            // A provider is switched by restarting the server, so the models the tiers are labelled with come again (#634).
            Task { await refreshSettings() }
        case let .received(event, stored):
            if let stored, !checkCache(against: [stored]) { return }
            let applied = appliedId
            if isNew(event, after: applied) { apply(event) }
            take(stored.map { [$0] } ?? [])
            noteIdeasSeen()
            noteChatsSeen()
            forgetClosedQuestions()
        case let .skipped(stored):
            guard checkCache(against: [stored]) else { return }
            take([stored])
        case let .backlog(events, stored, caughtUp):
            guard checkCache(against: stored) else { return }
            // One pass with no suspension, so the views see the list go from what it was to the whole backlog in one
            // update, not grow by an event at a time.
            let applied = appliedId
            for event in events where isNew(event, after: applied) { apply(event) }
            take(stored)
            hasBacklog = true
            if caughtUp { hasCaughtUp = true }
            noteIdeasSeen()
            noteChatsSeen()
            forgetClosedQuestions()
        case .disconnected:
            isConnected = false
        case let .stopped(error):
            isConnected = false
            streamFailure = error
        }
    }

    /// The id of the last stored event applied or skipped: where the stream would resume.
    private var appliedId: Int64 {
        max(storedChats.lastEventId, lastStoredId)
    }

    /// Whether an event is not applied yet: a live one, or a stored one after `applied`. The stream of a launch over a
    /// cache starts with the cache's last event, which is applied already.
    private func isNew(_ event: StreamEvent, after applied: Int64) -> Bool {
        guard case let .event(stored) = event else { return true }
        return stored.id > applied
    }

    /// Takes the stream's stored frames into the cache.
    private func take(_ frames: [StoredFrame]) {
        guard let last = frames.last else { return }
        lastStoredId = max(lastStoredId, last.id)
        eventCache?.append(frames)
    }

    /// Checks the cache's last line against the first stored frame of the stream that resumed one event before it, once.
    /// When the server has no event at that id, or another text, its log is not the one the cache was built from: the
    /// cache and everything folded from the events go, and the stream starts again from event 0. The pairing, the seen
    /// positions, the drafts and the file cache stay. Returns whether the update may be applied.
    private func checkCache(against frames: [StoredFrame]) -> Bool {
        guard let check = cacheCheck else { return true }
        if let first = frames.first, first.id == check.id, first.text == check.text {
            cacheCheck = nil
            return true
        }
        rebuildFromStart()
        return false
    }

    private func rebuildFromStart() {
        stopStream()
        stopSpeaking()
        eventCache?.clear()
        cacheCheck = nil
        lastStoredId = 0
        changeChats { $0 = Chats() }
        taskCatalog = TaskCatalog()
        documentCatalog = DocumentCatalog()
        ideaCatalog = IdeaCatalog()
        settingsCatalog = SettingsCatalog()
        // A read still out was sent for the catalog that is gone.
        settingsReadsAnswered = settingsReadsSent
        hasBacklog = false
        hasCaughtUp = false
        itemsByEvent = [:]
        search = ChatSearch()
        startStreamIfNeeded()
        // The stream's connect reads the tasks and ideas again; the rest is read here.
        Task { await refreshDocuments() }
        Task { await refreshSettings() }
    }

    /// What one stream event changes. The work that only needs doing once per update is left to `handle`. A cached event
    /// (`replaying`) asks the server for nothing.
    private func apply(_ event: StreamEvent, replaying: Bool = false) {
        if case let .live(live) = event {
            // The catalogs, the reveal and the speech take stored events only. Calling a mutating method on them would
            // tell their observers (every row that reads a task's label) of a change, with a delta every few milliseconds.
            applyLive(live)
            return
        }
        changeChats { $0.apply(event) }
        taskCatalog.apply(event)
        documentCatalog.apply(event)
        ideaCatalog.apply(event)
        settingsCatalog.apply(event)
        // How a generation went is in the list, not in its run: read it again now that the run has ended.
        if !replaying, IdeaCatalog.endsGeneration(event) { refreshIdeasAfterGeneration() }
        trackItem(of: event)
        if !replaying { considerSpeaking(event) }
        if case let .event(stored) = event, case let .messageCreated(message) = stored.payload, let clientId = message.clientId {
            failedClientIds.remove(clientId)
            if let sent = outgoingAttachments.removeValue(forKey: clientId) {
                AttachmentStaging.discard(sent)
            }
        }
    }

    /// Applies a live event. It does not tell every view that reads the chats: a draft and a step are read through
    /// `liveReplies(botId:)`, which is updated for the run alone and tells its readers only when the reply changed.
    private func applyLive(_ live: LiveEvent) {
        guard let change = storedChats.applyLive(live) else { return }
        if change.createdChat {
            // A chat that had no timeline has one now: a structural change.
            changeChats { _ in }
            return
        }
        var isStep = false
        if case .runStep = live.payload { isStep = true }
        refreshLiveReply(of: change.runId, in: change.chat, isStep: isStep)
    }

    /// Changes the chats, then tells the views.
    private func changeChats(_ change: (inout Chats) -> Void) {
        change(&storedChats)
        chatsVersion += 1
        let path = ChatRoute.withoutAnEmptyBotsList(chatPath, botCount: storedChats.bots.count)
        if path != chatPath { chatPath = path }
        if let pending = pendingTarget, let botId = pending.botId, storedChats.bots.contains(where: { $0.id == botId }) {
            openChat(for: pending)
        }
    }

    // MARK: Seen and unread

    /// A chat is on screen: the owner reads it.
    public func chatAppeared(_ botId: String?) {
        visibleChat = Bot.chatId(of: botId)
        noteChatsSeen()
    }

    /// A chat left the screen. Another chat that has appeared since stays the visible one.
    public func chatDisappeared(_ botId: String?) {
        stopDictation()
        stopSpeaking()
        if visibleChat == Bot.chatId(of: botId) { visibleChat = nil }
    }

    /// How many of a chat's messages the owner has not seen: Alfred's outbound messages stored after the event the chat
    /// has been seen up to. A chat that has not been listed yet has none.
    public func unreadCount(botId: String?) -> Int {
        guard let seen = seenChats.eventId(of: Bot.chatId(of: botId)) else { return 0 }
        return chats.unread(botId: botId, after: seen)
    }

    /// The unread messages of every bot's chat together: the badge of the 「Bots」 row on the chat list.
    public var botsUnreadCount: Int {
        ChatRoute.botsUnread(bots.map { unreadCount(botId: $0.id) })
    }

    /// Starts the chats that were not seen before at the stream's last event, and moves the chat on screen up to its last
    /// event while the app is in the foreground on the chat tab.
    private func noteChatsSeen() {
        guard hasBacklog else { return }
        for chat in [Bot.alfredId] + chats.bots.map(\.id) {
            seenChats.start(chat, at: chats.lastEventId)
        }
        guard isForeground, selectedTab == .chat, let visibleChat, let timeline = chats.timeline(botId: visibleChat) else { return }
        seenChats.advance(visibleChat, to: timeline.lastEventId)
    }

    /// An access error from a command means the stream's failure too: show it instead of a chat that cannot send.
    private func noteAccess(_ error: any Error) {
        guard let error = error as? AlfredError, error == .unauthorized || error == .forbidden else { return }
        streamFailure = error
    }

    // MARK: Push

    /// Asks the owner for permission to notify (alert, sound, badge) and the system for an APNs token. It runs when the
    /// app starts paired and when a pairing succeeds; the system asks the owner only once. The token arrives in
    /// `registerPushToken`.
    public func startPush() {
        guard isPaired else { return }
        push.requestAuthorization()
        push.registerForRemoteNotifications()
    }

    /// The system handed over the APNs token, at launch or because it changed: register it with Alfred. A token that
    /// came before the pairing is registered once the app is paired. A 401 or 403 is an access error, and the pairing
    /// flow shows it; any other failure leaves the token unregistered, and the next launch sends it again.
    public func registerPushToken(_ token: Data) async {
        pushToken = token
        await registerPushIfPossible()
    }

    private func registerPushIfPossible() async {
        guard let client, let credentials, let pushToken, let pushEnvironment else { return }
        let registration = PushRegistration(token: PushToken.hex(pushToken), environment: pushEnvironment, app: pushApp)
        guard registration != registeredPush else { return }
        do {
            try await client.registerPush(registration)
            // The pairing may have changed while the request was out.
            if self.credentials == credentials {
                registeredPush = registration
            }
        } catch {
            if self.credentials == credentials {
                noteAccess(error)
            }
        }
    }

    /// Whether a chat is what the owner is looking at: the app is active, paired and showing the chat tab, and that chat (a
    /// bot's, or Alfred's for nil) is the one on screen rather than the list or another chat. A notification of that chat
    /// that arrives then is not shown, because the chat already has the message.
    public func isChatVisible(botId: String?) -> Bool {
        isForeground && isPaired && streamFailure == nil && selectedTab == .chat
            && visibleChat == Bot.chatId(of: botId)
    }

    /// The owner tapped a notification: show its chat, scrolled to the message or question it was about when the timeline
    /// has it. A bot the app has not listed yet opens Alfred's chat for now, and its own chat once the bot appears.
    public func openChat(for target: NotificationTarget) {
        pendingTarget = nil
        pendingRevealEventId = nil
        var chatId = Bot.alfredId
        if let botId = target.botId, bots.contains(where: { $0.id == botId }) {
            chatId = botId
            showChat(botId)
        } else {
            if target.botId != nil { pendingTarget = target }
            showAlfredsChat()
        }
        guard let eventId = target.eventId else { return }
        guard let item = itemsByEvent[eventId] else {
            pendingRevealEventId = eventId
            return
        }
        guard item.chatId == chatId else { return }
        revealItem(item)
    }

    /// The owner tapped a search result: show its chat, scrolled to the item. The way is the notification's.
    public func openChat(for result: ChatSearchResult) {
        pendingTarget = nil
        pendingRevealEventId = nil
        showChat(result.chatId)
        revealItem((result.chatId, result.itemId))
    }

    /// The items of every listed chat (Alfred's and each bot's) that match `query`, newest first. It reads the chats, so a
    /// view that calls it is drawn again when a message arrives.
    public func searchChats(_ query: String) -> [ChatSearchResult] {
        let listed = [chats.alfred] + bots.compactMap { chats.timeline(botId: $0.id) }
        return search.results(for: query, in: listed)
    }

    /// Shows a chat: Alfred's, or a bot's pushed on the list.
    private func showChat(_ chatId: String) {
        if Bot.isAlfred(chatId) {
            showAlfredsChat()
        } else {
            selectedTab = .chat
            chatPath = [ChatRoute(chatId: chatId)]
        }
    }

    private func revealItem(_ item: (chatId: String, itemId: String)) {
        revealCount += 1
        revealRequest = RevealRequest(chatId: item.chatId, itemId: item.itemId, number: revealCount)
    }

    /// Whether the owner is in this chat: the chat tab shows it, pushed on the list.
    private func isChatPushed(_ chatId: String) -> Bool {
        guard selectedTab == .chat else { return false }
        return chatPath.last?.chatId == chatId
    }

    /// The chat has shown a request's row (or given up on it): the request is done. A newer request stays.
    public func revealHandled(_ request: RevealRequest) {
        if revealRequest == request {
            revealRequest = nil
        }
    }

    private func trackItem(of event: StreamEvent) {
        guard case let .event(stored) = event else { return }
        switch stored.payload {
        case let .messageCreated(message):
            itemsByEvent[stored.id] = (Bot.chatId(of: message.botId), TimelineItem.message(message).id)
        case let .questionAsked(asked):
            if let record = timeline(botId: asked.botId).questions.first(where: { $0.id == asked.id }) {
                itemsByEvent[stored.id] = (Bot.chatId(of: asked.botId), TimelineItem.question(record).id)
            }
        default:
            break
        }
        guard stored.id == pendingRevealEventId, let item = itemsByEvent[stored.id] else { return }
        pendingRevealEventId = nil
        if isChatPushed(item.chatId) { revealItem(item) }
    }

    // MARK: Tasks

    /// Reads the task list (`GET /api/tasks`) and merges it with what events have told. The tab asks for it when it appears
    /// and on pull to refresh, and the stream asks each time it connects. A failure is kept in `taskFailure`.
    public func refreshTasks() async {
        guard let client, let credentials else { return }
        do {
            let list = try await client.tasks()
            // The pairing may have changed while the request was out.
            guard self.credentials == credentials else { return }
            taskCatalog.load(list)
            taskFailure = nil
        } catch where LoadFailure.isCancellation(error) {
            return
        } catch {
            guard self.credentials == credentials else { return }
            taskFailure = LoadFailure.message(for: error)
        }
    }

    /// Creates a task, and lists it at once, ahead of its `task.updated` event. A refusal is thrown, for the form to show.
    public func createTask(_ draft: TaskDraft) async throws {
        try await perform({ try await $0.createTask(draft) }, then: { taskCatalog.apply($0) })
    }

    /// Changes a task: the form's fields, or its status to pause, resume or end it. The result is listed at once.
    public func updateTask(id: String, changes: TaskChanges) async throws {
        try await perform({ try await $0.updateTask(id: id, changes: changes) }, then: { taskCatalog.apply($0) })
    }

    /// Queues a run of the task now. Its next scheduled time stays as it was, and the run arrives as a `run.updated` event.
    public func runTask(id: String) async throws {
        try await perform({ try await $0.runTask(id: id) }, then: { _ in })
    }

    /// The title to show above a message a task's run delivered, when the app knows the task.
    public func taskLabel(for message: Message) -> String? {
        taskCatalog.label(for: message)
    }

    /// Makes a call that changes a task and passes a refusal on, for the screen that asked to show. An access error also
    /// reaches the stream's screen, as it does for the owner's messages. `apply` takes the result, unless the app was
    /// paired again meanwhile.
    @discardableResult
    private func perform<T: Sendable>(_ call: (AlfredClient) async throws -> T, then apply: (T) -> Void) async throws -> T {
        guard let client, let credentials else { throw URLError(.userAuthenticationRequired) }
        do {
            let result = try await call(client)
            if self.credentials == credentials {
                apply(result)
            }
            return result
        } catch {
            if self.credentials == credentials {
                noteAccess(error)
            }
            throw error
        }
    }

    /// Makes the 任务 tab open a task's detail: the tab is shown, and opens it once it has appeared.
    public func openTask(id: String) {
        taskOpenCount += 1
        taskOpenRequest = TaskOpenRequest(taskId: id, number: taskOpenCount)
        selectedTab = .tasks
    }

    /// The tab has opened a request's task (or given up on it): the request is done. A newer request stays.
    public func taskOpenHandled(_ request: TaskOpenRequest) {
        if taskOpenRequest == request {
            taskOpenRequest = nil
        }
    }

    // MARK: Ideas

    /// Reads the idea list (`GET /api/ideas`) and merges it with what events have told. The stream asks for it each time
    /// it connects, and the tab asks on pull to refresh. A failure is kept in `ideaFailure`. Once a list is read, the
    /// seen ideas are pruned to the ones the catalog holds.
    public func refreshIdeas() async {
        guard let client, let credentials else { return }
        do {
            let list = try await client.ideas()
            // The pairing may have changed while the request was out.
            guard self.credentials == credentials else { return }
            ideaCatalog.load(list)
            ideaFailure = nil
            seenIdeas.prune(keeping: ideaCatalog.ids)
            noteIdeasSeen()
        } catch where LoadFailure.isCancellation(error) {
            return
        } catch {
            guard self.credentials == credentials else { return }
            ideaFailure = LoadFailure.message(for: error)
        }
    }

    /// Reads the idea list again because a generation's run ended, which is when its outcome (`lastGeneration`) is
    /// there. Ends that arrive while a read is out, as a replay of the event log brings many, are covered by one more
    /// read after it, not one each.
    private func refreshIdeasAfterGeneration() {
        guard ideaRefreshAfterGeneration == nil else {
            ideaRefreshAgain = true
            return
        }
        ideaRefreshAfterGeneration = Task {
            repeat {
                ideaRefreshAgain = false
                await refreshIdeas()
            } while ideaRefreshAgain
            ideaRefreshAfterGeneration = nil
        }
    }

    /// The open ideas the owner has not seen: the 想法 tab's badge.
    public var unseenIdeaCount: Int {
        ideaCatalog.open.filter { !seenIdeas.contains($0.id) }.count
    }

    /// Whether the 想法 tab is what the owner is looking at: the app is active and paired, and the tab is selected.
    private var isIdeasVisible: Bool {
        isForeground && isPaired && streamFailure == nil && selectedTab == .ideas
    }

    /// Every open idea is seen while the tab is on screen, the ones that arrive meanwhile included.
    private func noteIdeasSeen() {
        guard isIdeasVisible else { return }
        seenIdeas.markSeen(ideaCatalog.open.map(\.id))
    }

    /// Accepts an idea as the task the owner confirmed in the form. The idea and its task are listed at once. A refusal is
    /// thrown, for the form to show.
    @discardableResult
    public func acceptIdea(_ idea: AlfredIdea, as acceptance: IdeaAcceptance) async throws -> AlfredTask {
        let accepted = try await perform({
            try await $0.acceptIdea(
                ideaId: idea.id,
                title: acceptance.title,
                brief: acceptance.brief,
                schedule: acceptance.schedule,
                model: acceptance.model,
                budgetUsd: acceptance.budgetUsd
            )
        }, then: { accepted in
            ideaCatalog.apply(accepted.idea)
            taskCatalog.apply(accepted.task)
        })
        return accepted.task
    }

    /// Turns an idea down with a reason and a note, if the owner wrote one. The idea moves to history at once. A refusal
    /// is thrown.
    public func rejectIdea(id: String, reason: RejectionReason, note: String?) async throws {
        let note = note.flatMap(IdeaPresentation.note(from:))
        try await perform({ try await $0.rejectIdea(ideaId: id, reason: reason, note: note) }, then: { ideaCatalog.apply($0) })
    }

    /// Asks Alfred to think of ideas now. The generation shows as under way at once; its run follows in the events. A
    /// refusal is thrown.
    public func generateIdeas() async throws {
        try await perform({ try await $0.generateIdeas() }, then: { ideaCatalog.noteGeneration(runId: $0) })
    }

    /// 讨论: shows the chat with the idea's title and brief in the composer, after whatever the owner had typed there.
    /// Nothing is sent.
    public func discuss(_ idea: AlfredIdea) {
        composerText = IdeaPresentation.discussion(of: idea, after: composerText)
        showAlfredsChat()
    }

    /// Shows Alfred's chat: the chat tab, with Alfred's chat pushed on the list, whatever chat was on screen before.
    private func showAlfredsChat() {
        selectedTab = .chat
        chatPath = [.alfred]
    }

    // MARK: Settings

    /// Reads the settings and today's spend (`GET /api/settings`). The tab asks for it when it appears and on pull to
    /// refresh. A failure is kept in `settingsFailure`.
    public func refreshSettings() async {
        guard let client, let credentials else { return }
        let revision = settingsCatalog.revision
        settingsReadsSent += 1
        let sequence = settingsReadsSent
        do {
            let detail = try await client.settings()
            // The pairing may have changed while the request was out; and an answer to a read sent before one that has
            // answered is older than what the catalog shows, whatever order they came back in.
            guard self.credentials == credentials, sequence > settingsReadsAnswered else { return }
            settingsReadsAnswered = sequence
            settingsCatalog.load(detail, requestedAt: revision)
            settingsFailure = nil
        } catch where LoadFailure.isCancellation(error) {
            return
        } catch {
            guard self.credentials == credentials, sequence > settingsReadsAnswered else { return }
            settingsFailure = LoadFailure.message(for: error)
        }
    }

    /// Changes settings and waits for Alfred's answer. The catalog shows the new values at once; if the call fails they go
    /// back to what the settings said, and `actionFailure` says why. What is staged by `adjustSettings` goes with it.
    public func updateSettings(_ changes: SettingsChanges) async {
        settingsCatalog.stage(changes)
        await sendStagedSettings()
    }

    /// Changes settings for a control the owner taps repeatedly. The catalog shows the new values at once; they are sent
    /// once the owner has stopped for `settingsCoalescing`, as one command with the last value of each.
    public func adjustSettings(_ changes: SettingsChanges) {
        settingsCatalog.stage(changes)
        settingsTimer?.cancel()
        settingsTimer = Task {
            try? await Task.sleep(for: settingsCoalescing)
            guard !Task.isCancelled else { return }
            settingsTimer = nil
            await sendStagedSettings()
        }
    }

    /// Sends what is staged. One call is out at a time, so the answers come back in the order the changes were made; what
    /// is staged meanwhile follows in the same run.
    private func sendStagedSettings() async {
        settingsTimer?.cancel()
        settingsTimer = nil
        if let running = settingsSender {
            await running.value
            return
        }
        let sender = Task {
            while let batch = settingsCatalog.beginSending() {
                await send(batch)
            }
            settingsSender = nil
        }
        settingsSender = sender
        await sender.value
    }

    private func send(_ batch: SettingsChanges) async {
        guard let credentials else {
            settingsCatalog.finishSending()
            return
        }
        let revision = settingsCatalog.revision
        do {
            try await perform({ try await $0.updateSettings(batch) }, then: { settingsCatalog.confirm($0, requestedAt: revision) })
            settingsCatalog.finishSending()
        } catch {
            // The pairing may have changed while the call was out, and the catalog with it.
            guard self.credentials == credentials else { return }
            settingsCatalog.finishSending()
            actionFailure = SettingsPresentation.saveFailure(error)
        }
    }

    /// Reads what the owner has allowed for notifications from the system.
    public func refreshNotificationState() async {
        notificationAuthorization = await push.authorization()
    }

    /// Opens the system's settings for Alfred's notifications.
    public func openNotificationSettings() {
        push.openNotificationSettings()
    }

    // MARK: Bots

    /// Reads the bot list (`GET /api/bots`) into the chats. After pairing and on each `foreground`. Any failure leaves
    /// the list as it was, with no banner.
    func refreshBots() async {
        guard let client, let credentials else { return }
        guard let list = try? await client.bots() else { return }
        // The pairing may have changed while the request was out.
        guard self.credentials == credentials else { return }
        changeChats { $0.setBots(list) }
        noteChatsSeen()
    }

    // MARK: Documents

    /// Reads the document list (`GET /api/documents`) and merges it with what events have told. The tab asks for it when
    /// it appears and on pull to refresh. A failure is kept in `documentFailure`.
    public func refreshDocuments() async {
        guard let client, let credentials else { return }
        do {
            let list = try await client.documents()
            // The pairing may have changed while the request was out.
            guard self.credentials == credentials else { return }
            documentCatalog.load(list)
            documentFailure = nil
        } catch where LoadFailure.isCancellation(error) {
            return
        } catch {
            guard self.credentials == credentials else { return }
            documentFailure = LoadFailure.message(for: error)
        }
    }

    // MARK: Rules

    /// Whether a read of the rules is out.
    public var isLoadingRules: Bool {
        rulesReads > 0
    }

    /// Reads ALFRED.md (`GET /api/rules`) and keeps it. The profile page asks for it when it appears and on pull to
    /// refresh, and 载入新内容 asks after a conflict. A failure is shown in the usual alert and leaves what was kept. The
    /// rules read are handed back, `nil` when the read did not work.
    @discardableResult
    public func refreshRules() async -> Rules? {
        guard let client, let credentials else { return nil }
        rulesReads += 1
        defer { rulesReads -= 1 }
        do {
            let read = try await client.rules()
            // The pairing may have changed while the request was out.
            guard self.credentials == credentials else { return nil }
            rules = read
            return read
        } catch where LoadFailure.isCancellation(error) {
            return nil
        } catch {
            guard self.credentials == credentials else { return nil }
            noteAccess(error)
            actionFailure = LoadFailure.message(for: error)
            return nil
        }
    }

    /// Replaces ALFRED.md with `text`, against the `version` the owner edited. The rules the server answers with are kept at
    /// once. A 409, a version that is not the file's current one, is `.conflict` and shows nothing: the editor asks the
    /// owner what to do. Any other refusal or failure shows in the usual alert, with the server's message when it gave one.
    public func saveRules(text: String, version: String) async -> RulesSaving {
        do {
            let saved = try await perform({ try await $0.saveRules(text: text, version: version) }, then: { rules = $0 })
            return .saved(saved)
        } catch AlfredError.http(status: 409, message: _) {
            return .conflict
        } catch {
            actionFailure = LoadFailure.commandMessage(for: error)
            return .failed
        }
    }

    // MARK: Memory

    /// Whether a read of the memory list is out.
    public var isLoadingMemories: Bool {
        memoryReads > 0
    }

    /// Reads the memory list (`GET /api/memories`) and keeps it. The profile page asks for it when 记忆 shows, on pull to
    /// refresh, after a change of the owner's (which has already been applied, so the read only puts the list in the
    /// server's order and says how many are in the prompt), and 重新载入 asks after a conflict. A failure is shown in the
    /// usual alert and leaves what was kept. The list read is handed back, `nil` when the read did not work. A list read
    /// before a change of the owner's came in is handed back too but not kept (`MemoryCatalog.load`).
    @discardableResult
    public func refreshMemories() async -> MemoryList? {
        guard let client, let credentials else { return nil }
        memoryReads += 1
        defer { memoryReads -= 1 }
        let revision = memoryCatalog.revision
        do {
            let read = try await client.memories()
            // The pairing may have changed while the request was out.
            guard self.credentials == credentials else { return nil }
            memoryCatalog.load(read, requestedAt: revision)
            return read
        } catch where LoadFailure.isCancellation(error) {
            return nil
        } catch {
            guard self.credentials == credentials else { return nil }
            noteAccess(error)
            actionFailure = LoadFailure.message(for: error)
            return nil
        }
    }

    /// Adds a memory, or replaces a changed one against the version its draft started from. The memory the server answers
    /// with is listed at once, first. A 409 for a stale version is `.stale` and shows nothing: the form asks the owner what to
    /// do. A 404 removes the memory from the list. Any other refusal, Alfred's own 409 included (he is tidying memory),
    /// is `.refused` with its message and shows nothing here either: the form puts it beside the draft, where the owner
    /// can see it over a sheet, which the usual alert cannot.
    public func saveMemory(_ draft: MemoryDraft) async -> MemorySaving {
        let name = draft.sentName
        let description = draft.sentDescription
        do {
            let saved = try await perform({ client in
                if let file = draft.file, let version = draft.version {
                    try await client.updateMemory(
                        file: file, version: version, name: name, description: description, kind: draft.kind, body: draft.body
                    )
                } else {
                    try await client.createMemory(name: name, description: description, kind: draft.kind, body: draft.body)
                }
            }, then: { memoryCatalog.apply($0) })
            return .saved(saved)
        } catch AlfredError.http(status: 409, message: let message) {
            if let message, !MemoryConflict.isStaleVersion(message: message) { return .refused(message) }
            return .stale
        } catch AlfredError.http(status: 404, message: _) where draft.file != nil {
            if let file = draft.file { memoryCatalog.remove(file: file) }
            return .gone
        } catch {
            return .refused(LoadFailure.commandMessage(for: error))
        }
    }

    /// Deletes a memory against the version the owner read: its file moves into `.trash/memory/`, and it leaves the list at
    /// once. A 409 for a stale version is `.stale` and shows nothing: the list asks the owner what to do. A 404 means it
    /// was gone already and removes it from the list. Any other refusal, Alfred's own 409 included, or no answer, shows in
    /// the usual alert with the server's message when it gave one.
    public func deleteMemory(_ memory: Memory) async -> MemoryDeleting {
        do {
            try await perform({ try await $0.deleteMemory(file: memory.file, version: memory.version) }, then: { _ in
                memoryCatalog.remove(file: memory.file)
            })
            return .deleted
        } catch AlfredError.http(status: 409, message: let message) {
            if let message, !MemoryConflict.isStaleVersion(message: message) {
                actionFailure = message
                return .refused(message)
            }
            return .stale
        } catch AlfredError.http(status: 404, message: _) {
            memoryCatalog.remove(file: memory.file)
            return .gone
        } catch {
            let message = LoadFailure.commandMessage(for: error)
            actionFailure = message
            return .refused(message)
        }
    }

    // MARK: Annotations

    /// Sends the document's drafts as one revision of `version`, its current version, whose text is `text` (`nil` for a
    /// document with no text to anchor on). The batch is the whole-document comments and the passages that fit `text`, in the
    /// order they were written; a draft that does not fit stays. On 202 the drafts that went are removed and the annotations
    /// Alfred recorded show as submitted at once. On 409 the document's detail is read again and handed back, and the
    /// drafts stay; on any other refusal, and on a network error, they stay too.
    public func submitAnnotations(documentId: String, version: String, text: AnchorText?) async -> AnnotationSubmission {
        let batch = annotationDrafts.list.batch(documentId: documentId, in: text)
        guard !batch.isEmpty else { return .nothingToSend }
        guard let client, let credentials else { return .failed(message: LoadFailure.unpaired) }
        do {
            let accepted = try await client.revise(
                documentId: documentId,
                version: version,
                annotations: batch.map { AnnotationDraft(target: $0.target, comment: $0.comment) }
            )
            // The pairing may have changed while the request was out.
            if self.credentials == credentials {
                annotationDrafts.remove(ids: Set(batch.map(\.id)))
                for annotation in accepted.annotations {
                    documentCatalog.apply(annotation)
                }
            }
            return .accepted(runId: accepted.runId, annotations: accepted.annotations)
        } catch AlfredError.http(status: 409, message: let message) {
            let detail = try? await client.document(id: documentId)
            if let detail, self.credentials == credentials {
                documentCatalog.apply(detail.document)
            }
            return .conflict(message: message ?? "文档已经有了新的版本，请核对后再提交", detail: detail)
        } catch {
            if self.credentials == credentials {
                noteAccess(error)
            }
            if case AlfredError.http = error {
                return .rejected(message: LoadFailure.commandMessage(for: error))
            }
            return .failed(message: LoadFailure.message(for: error))
        }
    }

    /// Makes a draft from an annotation that went back, written on the document's `current` version: a passage is
    /// anchored on `text`, the current version's text, when it is known and the passage fits it. Otherwise the draft keeps
    /// the context and the version of the annotation, and is anchored when the current version is shown (and lands in
    /// 已失配 until then, and after, if it does not fit).
    @discardableResult
    public func reedit(_ annotation: Annotation, current: String, text: AnchorText?) -> StoredDraft {
        let draft = annotationDrafts.add(
            documentId: annotation.documentId,
            version: annotation.version,
            target: annotation.target,
            comment: annotation.comment,
            origin: annotation.id
        )
        annotationDrafts.reanchor(documentId: annotation.documentId, to: current, in: text)
        return annotationDrafts.list.draft(id: draft.id) ?? draft
    }

    /// Undoes the revision `runId` made of a document: the document comes back as a new version, which is listed at once.
    /// A refusal is returned with the server's own words.
    public func undoRevision(documentId: String, runId: String) async -> UndoOutcome {
        do {
            let document = try await perform({ try await $0.undoRevision(documentId: documentId, runId: runId) }, then: { documentCatalog.apply($0) })
            return .undone(document)
        } catch {
            return .refused(LoadFailure.commandMessage(for: error))
        }
    }

    // MARK: Sending

    /// Sends the owner's message with the files chosen for it, and clears them from the draft.
    /// `input` is how the text was given: the view reads `draftInput` before it empties the composer.
    public func sendDraft(_ text: String, input: InputKind? = nil, botId: String? = nil) async {
        let attachments = draftAttachments
        draftAttachments = []
        await send(text, attachments: attachments, input: input, botId: botId)
    }

    /// How the composer's text was given: voice for a dictation, nil for typed text.
    public var draftInput: InputKind? {
        isVoiceDraft ? .voice : nil
    }

    /// Sends the owner's message: it shows as pending at once, and stays pending until its echo arrives. Its files
    /// are uploaded first, in order; the message goes out once every one is saved. The text may be empty with files.
    public func send(_ text: String, attachments: [Attachment] = [], input: InputKind? = nil, botId: String? = nil) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !attachments.isEmpty else { return }
        let clientId = makeClientId()
        let botId = Bot.isAlfred(botId) ? nil : botId
        if input == .voice { sentVoiceClientIds.insert(clientId) }
        changeChats { $0.addPending(botId: botId, clientId: clientId, text: text, input: input) }
        if !attachments.isEmpty {
            outgoingAttachments[clientId] = attachments
        }
        await deliver(clientId: clientId, text: text, input: input, botId: botId)
    }

    /// Sends a failed message again with the same client id, so a message that did arrive is not stored twice. Files
    /// that were saved are not uploaded again.
    public func retry(clientId: String, botId: String? = nil) async {
        let botId = Bot.isAlfred(botId) ? nil : botId
        guard failedClientIds.contains(clientId), let pending = timeline(botId: botId).pending.first(where: { $0.clientId == clientId }) else { return }
        failedClientIds.remove(clientId)
        await deliver(clientId: clientId, text: pending.text, input: pending.input, botId: botId)
    }

    private func deliver(clientId: String, text: String, input: InputKind?, botId: String?) async {
        do {
            guard let client else { throw URLError(.userAuthenticationRequired) }
            let files = try await upload(filesOf: clientId, using: client)
            try await client.send(.messageSend(clientId: clientId, text: text, files: files, botId: botId, input: input))
        } catch {
            // The echo may have come first, with the response lost on the way back.
            if timeline(botId: botId).pending.contains(where: { $0.clientId == clientId }) {
                failedClientIds.insert(clientId)
            }
            noteAccess(error)
        }
    }

    /// Uploads the files of a pending message that are not saved yet, one after the other in the order they were
    /// chosen, and returns every file's inbox path in that order. A file that fails is marked and the rest still go
    /// up; then this throws, so the message is not sent.
    private func upload(filesOf clientId: String, using client: AlfredClient) async throws -> [FileRef] {
        var failure: (any Error)?
        for index in 0..<(outgoingAttachments[clientId]?.count ?? 0) {
            // The echo came, or the pairing went: the message is no longer ours to send.
            guard let attachment = outgoingAttachments[clientId]?[index] else { throw CancellationError() }
            if case .uploaded = attachment.state { continue }
            setState(.uploading(0), ofAttachment: attachment.id, in: clientId)
            do {
                let file = try await client.upload(
                    fileAt: attachment.fileURL,
                    name: attachment.name,
                    contentType: attachment.contentType
                ) { [weak self] fraction in
                    Task { @MainActor in self?.noteProgress(fraction, ofAttachment: attachment.id, in: clientId) }
                }
                setState(.uploaded(file), ofAttachment: attachment.id, in: clientId)
            } catch {
                setState(.failed, ofAttachment: attachment.id, in: clientId)
                failure = failure ?? error
                noteAccess(error)
            }
        }
        if let failure { throw failure }
        return (outgoingAttachments[clientId] ?? []).compactMap { attachment in
            if case let .uploaded(file) = attachment.state { file } else { nil }
        }
    }

    private func setState(_ state: Attachment.State, ofAttachment id: UUID, in clientId: String) {
        guard let index = outgoingAttachments[clientId]?.firstIndex(where: { $0.id == id }) else { return }
        outgoingAttachments[clientId]?[index].state = state
    }

    /// Moves a progress bar forward, never back: reports come from another thread and may be late.
    private func noteProgress(_ fraction: Double, ofAttachment id: UUID, in clientId: String) {
        guard case let .uploading(known)? = outgoingAttachments[clientId]?.first(where: { $0.id == id })?.state, fraction > known else { return }
        setState(.uploading(fraction), ofAttachment: id, in: clientId)
    }

    // MARK: Dictation

    /// The English locales to pair with Chinese, in order: US English, then the owner's preferred English locales.
    private static var englishCandidates: [Locale] {
        [Locale(identifier: "en-US")] + Locale.preferredLanguages.map(Locale.init(identifier:)).filter { $0.language.languageCode == .english }
    }

    /// The locales to try alone when the phone does not recognise Chinese: the owner's preferred languages, in order.
    private static var fallbackCandidates: [Locale] {
        Locale.preferredLanguages.map(Locale.init(identifier:))
    }

    /// The first of `candidates` the phone's recogniser supports, and whether its model is on the phone.
    private func firstSupported(_ candidates: [Locale]) async -> (Locale, installed: Bool)? {
        for candidate in candidates {
            if case let .supported(locale, installed) = await dictation.availability(for: candidate) {
                return (locale, installed)
            }
        }
        return nil
    }

    /// Finds the locales the composer dictates in: Chinese and an English locale together when the phone supports both,
    /// otherwise the one it supports (Chinese, or the first preferred language). Nothing changes while a press is under
    /// way.
    public func refreshDictation() async {
        var found: [(Locale, installed: Bool)] = []
        if let chinese = await firstSupported([Locale(identifier: "zh-CN")]) {
            found = [chinese]
            if let english = await firstSupported(Self.englishCandidates) { found.append(english) }
        } else if let other = await firstSupported(Self.fallbackCandidates) {
            found = [other]
        }
        guard dictationState == .idle else { return }
        dictationLocales = found.map(\.0)
        dictationInstalled = found.allSatisfy(\.installed)
    }

    /// How long a press lasts before it is a hold: the field's long press waits as long.
    public var dictationHold: Duration {
        dictationTiming.minimumHold
    }

    /// Whether a press is under way: the composer shows the press and no send button until its text is in.
    public var isDictating: Bool {
        switch dictationState {
        case .preparing, .listening, .finishing: true
        case .idle, .installing: false
        }
    }

    /// The owner's finger went down on the microphone, or a long press of the empty field reached the hold
    /// (`afterHold`). A first press downloads the model if it is missing and asks for the microphone; recording starts
    /// once the hold is long enough. A touch released before the hold is a tap: listening then stays on until the next
    /// tap. A touch held past it, and the field's long press, end listening on release. A touch while a dictation is
    /// under way starts nothing: its release decides.
    public func pressMicrophone(afterHold: Bool = false) {
        // Before dictation touches the audio: otherwise Alfred's voice is what it hears.
        stopSpeaking()
        guard dictationState == .idle else { return }
        if afterHold {
            begin(.held, holdUntil: .now)
        } else {
            let now = ContinuousClock.now
            begin(.finger(since: now), holdUntil: now + dictationTiming.minimumHold)
        }
    }

    /// The finger left the microphone or the field, or the system took the touch away. Released before the hold, the
    /// touch that started the press is a tap and leaves the microphone wanted; a later touch is the next tap and stops
    /// listening, unless a tap's start is still preparing. Anything else stops.
    public func releaseMicrophone() {
        switch microphoneWant {
        case let .finger(since) where ContinuousClock.now - since < dictationTiming.minimumHold:
            microphoneWant = .tapped
        case .tapped where dictationState == .preparing:
            break
        case .none, .finger, .held, .tapped:
            stopDictation()
        }
    }

    /// A tap on the microphone that is not a touch (an accessibility activation): starts listening when idle, stops it
    /// while listening, and is ignored while a start prepares, the last results come in, or the model downloads.
    public func tapMicrophone() {
        stopSpeaking()
        switch dictationState {
        case .idle:
            begin(.tapped, holdUntil: .now)
        case .preparing:
            if case .finger = microphoneWant { microphoneWant = .tapped }
        case .listening:
            stopDictation()
        case .installing, .finishing:
            break
        }
    }

    private func begin(_ want: MicrophoneWant, holdUntil deadline: ContinuousClock.Instant) {
        let locales = dictationLocales
        guard !locales.isEmpty else { return }
        dictationGeneration += 1
        let generation = dictationGeneration
        microphoneWant = want
        dictationTask = Task { await self.beginDictation(generation, locales: locales, holdUntil: deadline) }
    }

    /// Turns the microphone off: the next tap, the release of a hold, the limit, an interruption, the app leaving the
    /// foreground, the chat leaving the screen or another tab. What was heard goes into the composer once its last
    /// results are in; a press that has not started recording records nothing. A download goes on: it does not use the
    /// microphone.
    public func stopDictation() {
        microphoneWant = .none
        switch dictationState {
        case .preparing:
            dictationGeneration += 1
            dictationTask?.cancel()
            dictationTask = nil
            dictationState = .idle
        case let .listening(transcript):
            dictationState = .finishing(transcript)
            dictationSession?.stop()
            let generation = dictationGeneration
            dictationTimer?.cancel()
            dictationTimer = Task { [finishing = dictationTiming.finishing] in
                try? await Task.sleep(for: finishing)
                guard !Task.isCancelled, generation == self.dictationGeneration else { return }
                self.commitDictation()
            }
        case .idle, .installing, .finishing:
            break
        }
    }

    private func isCurrent(_ generation: Int) -> Bool {
        generation == dictationGeneration && !Task.isCancelled
    }

    private func beginDictation(_ generation: Int, locales: [Locale], holdUntil deadline: ContinuousClock.Instant) async {
        if !dictationInstalled {
            await installDictation(generation, locales: locales)
            return
        }
        dictationState = .preparing
        let allowed = await dictation.requestMicrophone()
        // The owner lifts the finger to answer the system's prompt, which ends the press: a refusal is still said.
        guard allowed else {
            actionFailure = "没有麦克风权限，可以在设置里打开。"
            if generation == dictationGeneration { endPress() }
            return
        }
        guard isCurrent(generation) else { return }
        try? await Task.sleep(until: deadline)
        // The last recording may still be tearing down (its analyzer, its engine): a start on top of it can fail.
        if let last = lastSession {
            await last.finished()
            if lastSession === last { lastSession = nil }
        }
        guard isCurrent(generation), microphoneWant != .none else {
            if generation == dictationGeneration { endPress() }
            return
        }
        let session: any DictationSession
        do {
            session = try await dictation.start(locales)
        } catch {
            guard isCurrent(generation) else { return }
            let cause = DictationStartFailure.suffix(for: error)
            Logger(subsystem: "io.damao.alfred", category: "dictation").error("dictation start failed: \(cause, privacy: .public)")
            actionFailure = "无法开始听写（\(cause)）"
            endPress()
            return
        }
        // The press may have ended while the recogniser started: the microphone goes off and nothing is kept.
        guard isCurrent(generation), microphoneWant != .none else {
            session.stop()
            lastSession = session
            if generation == dictationGeneration { endPress() }
            return
        }
        dictationSession = session
        dictationHearing = DictationHearing(transcribers: locales.count)
        dictationState = .listening(dictationHearing.live)
        dictationTimer = Task { [limit = dictationTiming.limit] in
            try? await Task.sleep(for: limit)
            guard !Task.isCancelled, generation == self.dictationGeneration else { return }
            self.stopDictation()
        }
        // The press ends once every transcriber has ended or failed (or the updates end), so no final of either
        // lands after the commit.
        for await event in session.updates {
            guard generation == dictationGeneration else { return }
            dictationHearing.apply(event)
            switch dictationState {
            case .listening:
                dictationState = .listening(dictationHearing.live)
            case .finishing:
                dictationState = .finishing(dictationHearing.live)
            case .idle, .preparing, .installing:
                return
            }
            if event == .interrupted { stopDictation() }
            if dictationHearing.isComplete { break }
        }
        guard generation == dictationGeneration else { return }
        commitDictation()
    }

    private func installDictation(_ generation: Int, locales: [Locale]) async {
        dictationState = .installing(0)
        do {
            try await dictation.install(locales) { [weak self] fraction in
                guard let self, generation == self.dictationGeneration, case .installing = self.dictationState else { return }
                self.dictationState = .installing(fraction)
            }
            if dictationLocales == locales { dictationInstalled = true }
        } catch {
            if generation == dictationGeneration { actionFailure = "无法下载语音识别模型" }
        }
        if generation == dictationGeneration, case .installing = dictationState {
            endPress()
        }
    }

    /// Puts what the session heard into the composer and ends the press: one transcriber's finalised text, chosen on
    /// the finalised texts, never a guess and never a mix; nothing when every transcriber failed. Anything the session
    /// reports after this is dropped. Text added to a draft follows it on the same line, after a space when the draft
    /// ends in Latin script; the draft then holds a dictated part.
    private func commitDictation() {
        let heard: String?
        switch dictationState {
        case .listening, .finishing: heard = dictationHearing.final
        case .idle, .preparing, .installing: heard = nil
        }
        endPress()
        let text = (heard ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if ComposerKey.canSend(composerText) {
            composerText += Self.separator(after: composerText) + text
        } else {
            composerText = text
        }
        isVoiceDraft = true
    }

    /// What goes between a draft and the dictation appended to it: a space after a Latin letter, a digit or Latin
    /// punctuation, nothing after CJK text or punctuation, nor after a space or a line break that is already there.
    static func separator(after draft: String) -> String {
        // The last grapheme's base scalar: `e` followed by a combining accent counts as the letter it is.
        guard let grapheme = draft.last, !grapheme.isWhitespace, let last = grapheme.unicodeScalars.first else { return "" }
        if last.isASCII { return " " }
        // Latin-1 Supplement letters through Latin Extended-B, and Latin Extended Additional.
        let isLatin = (0x00C0...0x024F).contains(last.value) || (0x1E00...0x1EFF).contains(last.value)
        return isLatin ? " " : ""
    }

    /// Ends the current press without writing anything: the session's microphone is off and its later results dropped.
    private func endPress() {
        dictationGeneration += 1
        microphoneWant = .none
        if let session = dictationSession {
            session.stop()
            lastSession = session
        }
        dictationSession = nil
        dictationTask?.cancel()
        dictationTask = nil
        dictationTimer?.cancel()
        dictationTimer = nil
        dictationHearing = DictationHearing(transcribers: 0)
        dictationState = .idle
    }

    /// Ends any press and drops what it heard (unpairing).
    private func cancelDictation() {
        endPress()
    }

    // MARK: Reading replies aloud

    /// Whether replies to a voice message are read aloud. Turning it off stops what is being read.
    public var speaksReplies: Bool {
        get { speechPreferences.speaksReplies }
        set {
            speechPreferences.speaksReplies = newValue
            if !newValue { stopSpeaking() }
        }
    }

    /// The voices installed on the phone, read once and kept: enumerating them is slow and Settings reads them on every
    /// render. Dropped by `forgetInstalledVoices`, which Settings calls when it goes away.
    @ObservationIgnored private var installedVoices: [SpeechVoice]?

    private func installed() -> [SpeechVoice] {
        if let installedVoices { return installedVoices }
        let voices = speech.voices()
        installedVoices = voices
        return voices
    }

    /// Drops the kept list, so the next visit to Settings reads the installed voices afresh.
    public func forgetInstalledVoices() {
        installedVoices = nil
    }

    /// The Chinese voices installed on the phone, best first.
    public var chineseVoices: [SpeechVoice] {
        installed().best { $0.language == "zh-CN" }
    }

    /// The Chinese voice replies are read in: the owner's choice while it is installed, otherwise the best installed one.
    public var speechVoiceId: String? {
        get { chineseVoiceId(among: chineseVoices) }
        set { speechPreferences.voiceId = newValue }
    }

    private func chineseVoiceId(among voices: [SpeechVoice]) -> String? {
        if let chosen = speechPreferences.voiceId, voices.contains(where: { $0.id == chosen }) { return chosen }
        return voices.first?.id
    }

    /// The voice for a language: the chosen Chinese voice, or the best installed English one. Speaking uses the kept
    /// list while Settings holds a non-empty one, and otherwise reads the voices without keeping them, so a reply spoken
    /// while Settings is closed never hands the next visit an old list.
    private func voiceId(for language: SpeechLanguage) -> String? {
        let voices = installedVoices.flatMap { $0.isEmpty ? nil : $0 } ?? speech.voices()
        switch language {
        case .chinese: return chineseVoiceId(among: voices.best { $0.language == "zh-CN" })
        case .english: return voices.best { $0.language.hasPrefix("en") }.first?.id
        }
    }

    /// Stops reading at once and forgets what waits, every spoken run and every voice message whose echo has not come:
    /// their later replies are shown, not read.
    public func stopSpeaking() {
        speechGeneration += 1
        speechTask?.cancel()
        speechTask = nil
        speechQueue = []
        spokenRuns = []
        sentVoiceClientIds = []
        if isSpeaking { isSpeaking = false }
        speech.stop()
    }

    /// Whether a reply in a chat may be read now: the switch is on, the chat is the one on screen with the app in front,
    /// and no dictation is under way.
    private func maySpeak(in botId: String?) -> Bool {
        speaksReplies && isChatVisible(botId: botId) && dictationState == .idle
    }

    /// What a live stored event means for reading aloud: the echo of a voice message this launch sent makes its run spoken,
    /// a reply of a spoken run is queued, and a run that ends is spoken no longer.
    private func considerSpeaking(_ event: StreamEvent) {
        guard case let .event(stored) = event else { return }
        switch stored.payload {
        case let .messageCreated(message) where message.direction == .inbound:
            guard let clientId = message.clientId, sentVoiceClientIds.remove(clientId) != nil, message.input == .voice,
                  let runId = message.runId
            else { return }
            spokenRuns.insert(runId)
        case let .messageCreated(message) where message.direction == .outbound:
            guard let runId = message.runId, spokenRuns.contains(runId),
                  consideredReplies.insert(message.id).inserted,
                  maySpeak(in: message.botId),
                  let utterance = SpokenText.utterance(for: message)
            else { return }
            speechQueue.append((message.id, message.botId, utterance))
            isSpeaking = true
            speakNext()
        case let .runUpdated(run) where RunPresentation.isEnded(run.status):
            // What is queued is still read; what comes after is not.
            spokenRuns.remove(run.id)
        default:
            break
        }
    }

    /// Reads the next queued reply once the one before has been said; with none left, gives the audio back.
    private func speakNext() {
        guard speechTask == nil else { return }
        guard let next = speechQueue.first else {
            if isSpeaking {
                isSpeaking = false
                speech.stop()
            }
            return
        }
        guard maySpeak(in: next.botId) else {
            stopSpeaking()
            return
        }
        speechQueue.removeFirst()
        let generation = speechGeneration
        let voice = voiceId(for: next.utterance.language)
        let client = client
        let fetch = fetchSpeechAudio
        speechTask = Task {
            // A stop between scheduling this read and its start: say nothing.
            guard generation == speechGeneration, !Task.isCancelled else { return }
            // The server's audio first; any failure, or none, falls back to the on-device voice. A stop while it is
            // fetched cancels this task, and whatever arrives after it is dropped here, never played.
            var audio: Data?
            if let client { audio = try? await fetch(client, next.messageId) }
            guard generation == speechGeneration, !Task.isCancelled else { return }
            var end: SpeechEnd?
            if let audio, !audio.isEmpty {
                switch await speech.play(audio) {
                case let .ended(how): end = how
                case .unplayable: end = nil
                }
                guard generation == speechGeneration else { return }
            }
            if end == nil {
                end = await speech.speak(next.utterance.text, voiceId: voice, language: next.utterance.language)
                guard generation == speechGeneration else { return }
            }
            speechTask = nil
            // Cut off by something the model did not ask for (an interruption, a route lost): stop.
            if end == .finished { speakNext() } else { stopSpeaking() }
        }
    }

    // MARK: Attachments

    /// Whether files are being brought in right now.
    public var isStaging: Bool {
        stagingCount > 0
    }

    /// Adds files to the draft. Each is copied, so the original may go away, and a photo Claude cannot read becomes a
    /// JPEG. A file that is too large, or that would be the eleventh, is refused by name in `actionFailure`; the
    /// others are still added.
    public func attach(_ inputs: [AttachmentInput]) async {
        guard !inputs.isEmpty else { return }
        stagingCount += 1
        defer { stagingCount -= 1 }
        var refusals: [AttachmentRefusal] = []
        for input in inputs {
            guard draftAttachments.count < AttachmentLimits.maxCount else {
                refusals.append(.tooMany(name: input.name))
                AttachmentStaging.discard(input)
                continue
            }
            do {
                let staged = try await Task.detached { try AttachmentStaging.stage(input) }.value
                // Another call may have filled the draft meanwhile.
                if draftAttachments.count < AttachmentLimits.maxCount {
                    draftAttachments.append(staged)
                } else {
                    AttachmentStaging.discard([staged])
                    refusals.append(.tooMany(name: input.name))
                }
            } catch let refusal as AttachmentRefusal {
                refusals.append(refusal)
            } catch {
                refusals.append(.unreadable(name: input.name))
            }
        }
        if !refusals.isEmpty {
            actionFailure = refusals.map(\.message).joined(separator: "\n")
        }
    }

    /// Takes a file out of the draft.
    public func removeAttachment(id: Attachment.ID) {
        guard let index = draftAttachments.firstIndex(where: { $0.id == id }) else { return }
        AttachmentStaging.discard([draftAttachments.remove(at: index)])
    }

    // MARK: Questions

    /// Answers a question that is one single-select question with the option the owner tapped.
    public func answer(_ asked: QuestionAsked, choosing label: String) async {
        guard asked.questions.count == 1, let question = asked.questions.first, !question.multiSelect,
              question.options.contains(where: { $0.label == label })
        else { return }
        await submitAnswers([question.question: label], to: asked.id)
    }

    /// Answers a question with what the owner picked on its card, once every question has a pick.
    public func answer(_ asked: QuestionAsked, selection: QuestionSelection) async {
        guard let answers = selection.answers(for: asked.questions) else { return }
        await submitAnswers(answers, to: asked.id)
    }

    private func submitAnswers(_ answers: [String: String], to questionId: String) async {
        guard !answeringQuestions.contains(questionId) else { return }
        _ = await sendAnswers(answers, to: questionId)
    }

    /// The owner tapped an answer action on a question's notification. Returns nil once the answer is accepted, and
    /// otherwise why not, for the notification that tells the owner. It needs no scene, stream or timeline: only the
    /// credentials. An answer to a question that has one on its way waits until that one has ended.
    public func answerQuestion(fromNotification userInfo: [AnyHashable: Any], category: String, action: String) async -> String? {
        guard let answer = NotificationAnswer(userInfo: userInfo, category: category, action: action) else {
            return QuestionNotification.unreadable
        }
        guard isPaired else { return QuestionNotification.notPaired }
        guard let error = await sendAnswers([answer.key: answer.label], to: answer.questionId) else { return nil }
        if let urlError = error as? URLError, Self.connectionCodes.contains(urlError.code) {
            return QuestionNotification.noConnection
        }
        return Self.answerFailure(of: error)
    }

    /// The system gives an app about 30 seconds for a notification's action. An answer has to end before that, its wait for
    /// another one to the same question included (`answerWaitLimit`), so that the owner is told when it did not go through.
    private static let answerTimeout: TimeInterval = 10

    private static let connectionCodes: Set<URLError.Code> = [
        .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotConnectToHost, .cannotFindHost,
        .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff,
    ]

    /// Sends the answers to a question, after any that is on its way for the same question, and returns the error or nil.
    /// One that has waited for longer than `answerWaitLimit` is not sent.
    /// The card is off from here until the question closes, and shows the failure if there is one.
    private func sendAnswers(_ answers: [String: String], to questionId: String) async -> (any Error)? {
        answeringQuestions.insert(questionId)
        answerFailures[questionId] = nil
        let previous = answerChains[questionId]
        let began = ContinuousClock.now
        let task = Task { @MainActor [self] () -> (any Error)? in
            if let previous {
                _ = await previous.value
                // The one before may have failed, which turned the card on again and put its error there.
                answeringQuestions.insert(questionId)
                answerFailures[questionId] = nil
            }
            do {
                if ContinuousClock.now - began > answerWaitLimit { throw URLError(.timedOut) }
                guard let client else { throw URLError(.userAuthenticationRequired) }
                try await client.send(.questionAnswer(questionId: questionId, answers: answers), timeout: Self.answerTimeout)
                // The card stays disabled until the question.answered event arrives, which may have come already.
                forgetClosedQuestions()
                return nil
            } catch {
                answeringQuestions.remove(questionId)
                answerFailures[questionId] = Self.answerFailure(of: error)
                noteAccess(error)
                return error
            }
        }
        answerChains[questionId] = task
        let error = await task.value
        if answerChains[questionId] == task { answerChains[questionId] = nil }
        return error
    }

    /// A question that closed needs neither its answer on its way nor an error.
    private func forgetClosedQuestions() {
        guard !answeringQuestions.isEmpty || !answerFailures.isEmpty else { return }
        let closed = Set(chats.timelines.flatMap(\.questions).filter { $0.state != .open }.map(\.id))
        answeringQuestions.subtract(closed)
        answerFailures = answerFailures.filter { !closed.contains($0.key) }
    }

    private static func answerFailure(of error: any Error) -> String {
        if case AlfredError.http(404, _) = error { return "这个问题已不在等待回答" }
        return "回答失败，请重试"
    }

    /// Interrupts a run's current turn.
    public func stop(runId: String) async {
        do {
            guard let client else { return }
            try await client.send(.runStop(runId: runId))
        } catch {
            actionFailure = "停止失败"
            noteAccess(error)
        }
    }

    // MARK: What the chat shows

    /// The newest chat run that is running, which the avatar works for. A chat run is a run of kind `task` without a
    /// `taskId`. A scheduled task's run is not the chat's; `taskRunBanners` shows it.
    public var runningChatRun: Run? {
        runningChatRun(botId: nil)
    }

    /// The newest chat run of a chat that is running.
    public func runningChatRun(botId: String?) -> Run? {
        timeline(botId: botId).runs.values
            .filter { $0.kind == .task && $0.taskId == nil && $0.status == .running }
            .max { $0.startedAt < $1.startedAt }
    }

    /// The scheduled task runs that are running, oldest first, for the banner above the composer.
    public var taskRunBanners: [TaskRunBanner] {
        taskRunBanners(botId: nil)
    }

    public func taskRunBanners(botId: String?) -> [TaskRunBanner] {
        // A step of a task's run moves the banner and is not told with the chats.
        _ = liveSignal(of: Bot.chatId(of: botId)).version
        let timeline = timeline(botId: botId)
        return timeline.runs.values
            .filter { $0.kind == .task && $0.taskId != nil && $0.status == .running }
            .sorted { ($0.startedAt, $0.id) < ($1.startedAt, $1.id) }
            .map { run in
                let title = run.taskId.flatMap { taskCatalog.task(id: $0)?.title } ?? run.title
                return TaskRunBanner(runId: run.id, title: title, stepText: stepText(of: run.id, in: timeline))
            }
    }

    /// The replies being written and the steps being taken, oldest run first. A run shows when it is a running chat run,
    /// or when it has a draft. A scheduled task's run never shows here: the banner does.
    public var liveReplies: [LiveReply] {
        liveReplies(botId: nil)
    }

    /// What a chat's replies are, kept for as long as the chats and the stream's state are as they were, and moved on by a
    /// live event for its run alone. A view that reads it is told when this changes, not on every delta.
    public func liveReplies(botId: String?) -> [LiveReply] {
        let chat = Bot.chatId(of: botId)
        _ = chatsVersion
        _ = liveSignal(of: chat).version
        if let cache = liveCaches[chat], cache.isCurrent(revision: chatsVersion, caughtUp: hasCaughtUp) {
            return cache.replies
        }
        let cache = buildLiveCache(of: chat)
        liveCaches[chat] = cache
        return cache.replies
    }

    private func liveSignal(of chat: String) -> LiveSignal {
        if let signal = liveSignals[chat] { return signal }
        let signal = LiveSignal()
        liveSignals[chat] = signal
        return signal
    }

    private func buildLiveCache(of chat: String) -> LiveCache {
        let timeline = timeline(botId: chat)
        let runIds = Set(timeline.drafts.keys).union(
            timeline.runs.values.filter { $0.kind == .task && $0.status == .running }.map(\.id)
        )
        var facts: [String: LiveFacts] = [:]
        let replies = runIds
            .filter { timeline.runs[$0]?.taskId == nil }
            .compactMap { runId -> (Date, LiveReply)? in
                let isRunning = timeline.runs[runId]?.status == .running
                let draft = timeline.drafts[runId]
                let parts = isRunning ? draft?.finishedParts ?? [] : draft?.parts ?? []
                guard isRunning || !parts.isEmpty else { return nil }
                let started = timeline.runs[runId]?.startedAt ?? .distantPast
                let run = LiveFacts(isRunning: isRunning, hasAnswered: hasAnswered(runId, in: timeline), asks: asksTheOwner(runId, in: timeline))
                facts[runId] = run
                return (started, LiveReply(runId: runId, parts: parts, isWhole: !isRunning, isTyping: run.isTyping(hasDraft: draft != nil), isConfirmed: hasCaughtUp, stepText: stepText(of: runId, in: timeline)))
            }
            .sorted { ($0.0, $0.1.runId) < ($1.0, $1.1.runId) }
            .map(\.1)
        return LiveCache(revision: chatsVersion, caughtUp: hasCaughtUp, replies: replies, facts: facts)
    }

    /// A live event changed a run's draft or step: moves the cached reply of that run on, and tells the readers of the
    /// chat's replies only when the reply is different. A run the cache does not hold (its first delta) drops the cache.
    private func refreshLiveReply(of runId: String, in chat: String, isStep: Bool) {
        let signal = liveSignal(of: chat)
        // A scheduled task's run shows only its step (in the banner); its draft is shown nowhere.
        if !isStep, storedChats.timeline(botId: chat)?.runs[runId]?.taskId != nil { return }
        guard var cache = liveCaches[chat], cache.isCurrent(revision: chatsVersion, caughtUp: hasCaughtUp),
              let index = cache.replies.firstIndex(where: { $0.runId == runId }),
              let facts = cache.facts[runId],
              let timeline = storedChats.timeline(botId: chat)
        else {
            liveCaches[chat] = nil
            signal.version += 1
            return
        }
        let old = cache.replies[index]
        let draft = timeline.drafts[runId]
        let new = LiveReply(
            runId: runId,
            parts: facts.isRunning ? draft?.finishedParts ?? [] : draft?.parts ?? [],
            isWhole: !facts.isRunning,
            isTyping: facts.isTyping(hasDraft: draft != nil),
            isConfirmed: old.isConfirmed,
            stepText: stepText(of: runId, in: timeline)
        )
        guard new != old else { return }
        cache.replies[index] = new
        liveCaches[chat] = cache
        signal.version += 1
    }

    /// Whether the newest message is the run's own reply: a run that stays on after it answered (its background
    /// subagents are working) is not typing.
    private func hasAnswered(_ runId: String, in timeline: Timeline) -> Bool {
        guard let last = timeline.messages.last else { return false }
        return last.direction == .outbound && last.runId == runId
    }

    /// Whether the run waits on the owner's answer to one of its questions.
    private func asksTheOwner(_ runId: String, in timeline: Timeline) -> Bool {
        timeline.questions.contains { $0.asked.runId == runId && $0.state == .open }
    }

    /// A run's latest step as the chat shows it: `WebFetch：https://…`.
    private func stepText(of runId: String, in timeline: Timeline) -> String? {
        timeline.latestStep[runId].map { "\($0.tool)：\($0.detail)" }
    }
}

/// Tells the views that read a chat's live replies that they changed.
@MainActor
@Observable
private final class LiveSignal {
    var version = 0
}

/// What the live replies of a chat are, and what they came from.
private struct LiveCache {
    let revision: Int
    let caughtUp: Bool
    var replies: [AppModel.LiveReply]
    /// What a live event does not change about each run in `replies`.
    let facts: [String: LiveFacts]

    func isCurrent(revision: Int, caughtUp: Bool) -> Bool {
        self.revision == revision && self.caughtUp == caughtUp
    }
}

/// What a run's reply depends on besides its draft and step.
private struct LiveFacts {
    let isRunning: Bool
    let hasAnswered: Bool
    let asks: Bool

    func isTyping(hasDraft: Bool) -> Bool {
        isRunning && (hasDraft || !hasAnswered) && !asks
    }
}
