import AlfredAppCore
import AlfredKit
import PhotosUI
import SwiftUI
#if DEBUG && targetEnvironment(simulator)
import Observation
#endif

/// One chat: Alfred's (`botId` nil) or a bot's. It sits in the 对话 tab's navigation stack, which `ChatsTab` owns.
struct ChatView: View {
    let model: AppModel
    /// The bot whose chat it is; nil for Alfred's.
    var botId: String?
    /// Whether the chat was pushed from the list of chats: its leading button goes back.
    var canGoBack = false
    @State private var confirmsUnpairing = false
    @State private var showsProfile = false
    /// The bot whose page is open: kept from the tap, so the page stays when the bot leaves the list.
    @State private var botPage: Bot?
    @Environment(\.dismiss) private var dismiss

    private var isAlfred: Bool { Bot.isAlfred(botId) }

    private var bot: Bot? { model.bots.first { $0.id == botId } }

    var body: some View {
        // The avatar hangs below the bar: the list starts under it. A bot's header has no avatar to make room for.
        MessageList(model: model, botId: botId, topMargin: isAlfred ? AvatarMetrics.hang : 0)
            // The bar holds only the two buttons and is as tall as the system's own: the list's soft edge
            // effect ends at its bottom edge.
            .safeAreaBar(edge: .top, spacing: 0) {
                ChatHeader(
                    isChatRunning: model.runningChatRun(botId: botId) != nil,
                    send: { command in Task { await ChatView.choose(command, in: model, botId: botId) } },
                    unpair: { confirmsUnpairing = true },
                    commands: ChatCommand.menu(botId: botId),
                    identity: isAlfred ? nil : ChatHeader.Identity(id: botId ?? "", name: bot?.name ?? botId ?? ""),
                    openBot: isAlfred || bot == nil ? nil : { botPage = bot },
                    back: canGoBack ? { dismiss() } : nil
                )
            }
            // Over the bar and the list, and not in the bar's content (see ChatHeader).
            .overlay(alignment: .top) {
                if isAlfred {
                    ChatHeaderOverlay(
                        state: AvatarState(isWorking: model.runningChatRun != nil),
                        isConnected: model.isConnected,
                        openProfile: { showsProfile = true }
                    )
                } else {
                    BotConnecting(isConnected: model.isConnected)
                }
            }
            // Like the header, a bar: the list's soft edge effect fades the messages out under the composer.
            .safeAreaBar(edge: .bottom, spacing: 0) {
                Composer(model: model, botId: botId)
            }
            // The header is drawn by hand. The title stays for the back button of the screens this one opens.
            .navigationTitle(isAlfred ? "对话" : (bot?.name ?? "对话"))
            .toolbar(.hidden, for: .navigationBar)
            .edgeSwipeBack()
            .navigationDestination(isPresented: $showsProfile) {
                ProfileView()
            }
            .navigationDestination(isPresented: Binding(get: { botPage != nil }, set: { if !$0 { botPage = nil } })) {
                if let botPage {
                    BotPage(botId: botPage.id, bot: botPage)
                }
            }
            .confirmationDialog("取消配对？", isPresented: $confirmsUnpairing, titleVisibility: .visible) {
                Button("取消配对", role: .destructive) { model.unpair() }
            }
            .onAppear { model.chatAppeared(botId) }
            .onDisappear { model.chatDisappeared(botId) }
    }

    /// Sends a menu command as the owner's message, as typed. The composer is not touched, so a draft being typed stays.
    @MainActor
    static func choose(_ command: ChatCommand, in model: AppModel, botId: String? = nil) async {
        await model.send(command.text, botId: botId)
    }
}

/// The conversation: stored messages in timeline order, then the owner's pending ones, then what Alfred is
/// writing. The list keeps to the bottom as content arrives, as long as it follows: it stops following when the owner
/// scrolls up, and a button above the composer takes it back to the newest message.
private struct MessageList: View {
    let model: AppModel
    /// The bot whose chat the list shows; nil for Alfred's.
    let botId: String?
    /// Space above the first message, for the avatar that hangs over the top of the list.
    let topMargin: CGFloat

    private var timeline: Timeline { model.timeline(botId: botId) }
    private var liveReplies: [AppModel.LiveReply] { model.liveReplies(botId: botId) }
    /// A tapped notification names a row of one chat: this list acts on it only when it is that chat's.
    private var revealRequest: AppModel.RevealRequest? {
        model.revealRequest.flatMap { $0.chatId == Bot.chatId(of: botId) ? $0 : nil }
    }
    /// The rows at least half on screen, by id.
    @State private var visibleIds: Set<String> = []
    /// Where the row a reveal is after is, in the list's own space, while it is laid out. Kept for that one row: a row
    /// taller than the list can never be half on screen, so `visibleIds` never holds it, and its place tells where it is.
    @State private var revealFrame: CGRect?
    /// The height of the list's window on its rows.
    @State private var viewportHeight: CGFloat = 0
    /// Whether new content takes the list to its end, and the button is hidden. True at first. Only the owner's own
    /// scrolling, the button, the owner sending and a reveal change it: content that arrives, or a container that changes
    /// size (the keyboard, the composer), moves the list's end away from the screen without the owner having left it.
    @State private var follows = true
    /// Whether the list is near its end now, from its geometry. It is kept up to date, and copied into `follows` only at the
    /// moments listed there.
    @State private var isNearEnd = true
    /// Whether the owner's finger is on the list, or the list coasts from a flick.
    @State private var isOwnerScrolling = false
    /// When the bubbles of the reply Alfred is sending show, and the time the list shows them at.
    @State private var pacing = ReplyPacing()
    @State private var now = Date()
    /// The steps the typing bubble last showed. The run's step goes when the run ends, which is often before the last
    /// bubbles of its reply show: the typing bubble keeps them while it shows and while it folds away, so that it does
    /// not change height meanwhile.
    @State private var heldSteps: [String] = []
    /// What the list showed when it last followed its end: it follows again only when that changes.
    @State private var followedLayout: ListContent.Layout?
    /// What the list derives from the chats, kept until they change: not state, so that keeping it redraws nothing.
    @State private var contentCache = ChatContentCache()
    private let bottom = "bottom"

    /// The row a reveal has shown, tinted for a moment. Its own state, not the request's: the request ends when the row
    /// has been seen, and a task that waits on it would end with it.
    private struct Highlight: Equatable {
        let rowId: String
        let number: Int
    }
    @State private var highlight: Highlight?
    @Environment(\.accessibilityReduceMotion) private var reducesMotion
    private static let highlightDuration = Duration.milliseconds(1500)

    /// How often, and how many times, a tapped notification's row is scrolled to until it is seen.
    private static let revealInterval = Duration.milliseconds(100)
    private static let revealAttempts = 40

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                // Each row sets the gap above it: small inside a run of one sender's messages, as in Messages.
                LazyVStack(spacing: 0) {
                    let content = content(at: now)
                    let rows = content.rows
                    let pending = timeline.pending
                    let steps = content.steps
                    let senders = content.senders + pending.map { _ in RowSender.owner }
                        + steps.map { _ in RowSender.alfred } + [RowSender.alfred]
                    let revealRowId = revealRequest.map { contentCache.replyKeys(model: model, botId: botId).rowId(forItem: $0.itemId) }
                    // Alfred's bubbles that wait are in the list already, folded to nothing, and unfold when they show:
                    // the lazy stack animates a row it inserts or removes unreliably (a removed row can go at once, and
                    // an update during an insertion can cut it short), and a property it animates reliably.
                    ForEach(content.indexedRows, id: \.element.id) { index, row in
                        // A stack, not a `Group`, which would hand its modifiers to the view inside: a draft part that its
                        // stored message replaces is the same row, unfolding on.
                        VStack(spacing: 0) {
                            switch row {
                            case let .item(.message(message), _, _):
                                MessageRow(message: message, taskTitle: model.taskLabel(for: message))
                            case let .item(.question(record), _, _): QuestionCard(model: model, record: record)
                            case let .part(text, _, index, _): PartRow(text: text, index: index)
                            }
                        }
                        // Behind the row and past its edges, so that it changes nothing of the row's size or place.
                        .background {
                            RoundedRectangle(cornerRadius: 12)
                                .fill(Color.accentColor.opacity(highlight?.rowId == row.id ? 0.18 : 0))
                                .padding(-6)
                                .allowsHitTesting(false)
                                // Only while it is tinted, so that a UI test can see a reveal.
                                .accessibilityIdentifier(highlight?.rowId == row.id ? "message.highlight" : "")
                        }
                        .padding(.top, RowSender.gap(at: index, in: senders))
                        .modifier(Unfolding(isShown: row.isShown))
                        .modifier(RevealProbe(isActive: row.id == revealRowId, frame: $revealFrame))
                    }
                    ForEach(Array(pending.enumerated()), id: \.element.clientId) { index, pending in
                        PendingRow(model: model, botId: botId, pending: pending)
                            .padding(.top, RowSender.gap(at: rows.count + index, in: senders))
                    }
                    ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                        StepText(text: step)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, RowSender.gap(at: rows.count + pending.count + index, in: senders))
                    }
                    // Always in the list, folded away when Alfred is not typing. When the last bubble of a reply shows, the
                    // bubble unfolds as this folds, in one animation: the list's height goes from one to the other.
                    // The pending messages and the steps, when there are any, are the last rows and always shown.
                    let tail = pending.map { _ in (sender: RowSender.owner, isShown: true) }
                        + steps.map { _ in (sender: RowSender.alfred, isShown: true) }
                    let typingGap = RowSender.typingGap(above: tail.isEmpty ? content.shownSenders : tail)
                    TypingRow(steps: content.typingSteps, isTyping: content.isTyping)
                        .padding(.top, typingGap)
                        .modifier(Unfolding(isShown: content.isTyping, keepsContent: true))
                        .animation(BubbleArrival.animation, value: content.isTyping)
                    Color.clear
                        .frame(height: 1)
                        .id(bottom)
                }
                .padding(.horizontal)
                .padding(.vertical, 12)
                .scrollTargetLayout()
            }
            .contentMargins(.top, topMargin, for: .scrollContent)
            .defaultScrollAnchor(.bottom)
            // The system's soft edge effect at the top: messages blur and fade out under the bar's bottom edge, as in
            // Photos. The composer's bar gets the same at the bottom.
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollEdgeEffectStyle(.soft, for: .bottom)
            .scrollDismissesKeyboard(.interactively)
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.5) { visibleIds = Set($0) }
            .onScrollGeometryChange(for: CGFloat.self, of: { $0.containerSize.height }) { _, height in
                viewportHeight = height
            }
            .onScrollGeometryChange(for: Bool.self, of: ListEnd.isNear) { _, isNear in
                isNearEnd = isNear
                if isOwnerScrolling { follows = isNear }
            }
            .onScrollPhaseChange { old, new, context in
                isOwnerScrolling = new.isOwners
                // The owner's scroll starts or ends (a drag, a flick's coasting): where the list is says whether it follows.
                // A scroll the app makes, the button's or a reveal's, is not one.
                if new.isOwners || old.isOwners { follows = ListEnd.isNear(context.geometry) }
            }
            .onScrollGeometryChange(
                for: [CGFloat].self,
                of: {
                    let fits = ListEnd.fits(contentHeight: $0.contentSize.height, topMargin: topMargin, containerHeight: $0.containerSize.height)
                    return [$0.containerSize.height, $0.contentInsets.bottom, $0.contentSize.height, fits ? 1 : 0]
                }
            ) { _, new in
                // The keyboard or the composer changed the room the list has, or its content grew or shrank: a list that
                // follows keeps its end in view. A bubble of Alfred's grows into the list over a few frames, and the list
                // follows it frame by frame, without an animation of its own (the anchor at the end does not follow
                // content that grows, and an animated scroll aims at an end that has not settled yet). Content that
                // fits is not scrolled to: the anchor at the end keeps it at the bottom, and a scroll made in the pass
                // where the content changed, before the anchor's room above it has, put the whole list a screen low
                // for a frame (a first chat, with nothing in it yet).
                guard follows, !isOwnerScrolling, revealRequest == nil, new[3] == 0 else { return }
                var transaction = Transaction()
                transaction.disablesAnimations = true
                withTransaction(transaction) { proxy.scrollTo(bottom, anchor: .bottom) }
            }
            .onChange(of: contentSignature, initial: true) { old, new in
                // The owner sent a message: it is shown, and what comes after it is followed.
                if new.pending > old.pending { follows = true }
                // Schedules Alfred's new bubbles and follows the list to its end, once.
                pace(using: proxy)
            }
            .onChange(of: liveReplies.compactMap(\.stepText)) { _, steps in
                if !steps.isEmpty { heldSteps = steps }
            }
            .task(id: pacing.nextShow(after: now)) {
                guard let next = pacing.nextShow(after: now) else { return }
                try? await Task.sleep(for: .seconds(max(0, next.timeIntervalSinceNow)))
                guard !Task.isCancelled else { return }
                show(at: .now, using: proxy)
            }
            .task(id: revealRequest) {
                await reveal(revealRequest, using: proxy)
            }
            .task(id: highlight) {
                guard highlight != nil else { return }
                try? await Task.sleep(for: Self.highlightDuration)
                guard !Task.isCancelled else { return }
                // It comes on at once and fades away; with Reduce Motion it goes without the fade.
                if reducesMotion {
                    highlight = nil
                } else {
                    withAnimation(.easeOut(duration: 0.6)) { highlight = nil }
                }
            }
            .task {
                await followWhenTheOwnerSends()
            }
            .overlay(alignment: .bottom) {
                ZStack {
                    if !follows {
                        Button {
                            follows = true
                            withAnimation { proxy.scrollTo(bottom, anchor: .bottom) }
                        } label: {
                            // The glass style pads its label by 7 pt on every side: 30 + 14 is the 44 pt circle.
                            Image(systemName: "arrow.down")
                                .font(.body.weight(.semibold))
                                .frame(width: 30, height: 30)
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(.circle)
                        .padding(.bottom, 12)
                        .transition(.scale.combined(with: .opacity))
                        .accessibilityLabel("回到最新")
                        .accessibilityIdentifier("chat.latest")
                    }
                }
                .animation(.snappy(duration: 0.25), value: follows)
            }
        }
    }

    /// What the list shows at `time`: the timeline without Alfred's messages still being typed, the parts of the drafts
    /// that have shown, and whether Alfred is typing. Kept while what it is made of holds (`ChatContentCache`).
    private func content(at time: Date) -> ListContent {
        contentCache.content(model: model, botId: botId, live: liveReplies, pacing: pacing, heldSteps: heldSteps, at: time)
    }

    /// Takes the list to its end, when it follows and no tapped notification's row is being shown.
    private func followEnd(using proxy: ScrollViewProxy) {
        guard revealRequest == nil, follows else { return }
        proxy.scrollTo(bottom, anchor: .bottom)
    }

    /// Shows the bubbles due at `time`. One of Alfred's paced bubbles that comes out while the list follows unfolds in an
    /// animation, and the list follows its end frame by frame as it does (`onScrollGeometryChange`); the last of a reply
    /// unfolds as the typing bubble folds away, so it takes the typing bubble's place. Anything else shows at once and
    /// takes the list to its end, but only when what the list shows has changed: a draft part that a stored message
    /// replaces, a message that lands while it waits to show, or the run ending under a typing bubble that stays, would
    /// otherwise scroll it in the middle of a bubble's arrival and make it jump.
    private func show(at time: Date, using proxy: ScrollViewProxy) {
        let previous = content(at: now)
        let next = content(at: time)
        let moves = next.layout != followedLayout
        followedLayout = next.layout
        // A new reply's typing bubble starts without the steps of the one before.
        if next.isTyping, !previous.isTyping { heldSteps = liveReplies.compactMap(\.stepText) }
        // Whatever made the list draw again (the tick of a bubble that is due, or a change of the model that comes at the
        // same moment), a bubble that comes out unfolds.
        if next.pacedRows > previous.pacedRows, follows {
            withAnimation(BubbleArrival.animation) { now = time }
        } else {
            now = time
            if moves { followEnd(using: proxy) }
        }
    }

    /// Schedules the bubbles of Alfred's replies that are new: the stored messages of the runs it is typing in, then the
    /// parts of their drafts, which come after them. A run known only from the cached events is not followed until the
    /// stream's backlog confirms it: the replies the backlog brings for it are stored already and show at once.
    private func pace(using proxy: ScrollViewProxy) {
        let current = Date()
        let replies = contentCache.replyKeys(model: model, botId: botId)
        let live = liveReplies
        for reply in live where reply.isTyping && reply.isConfirmed {
            // Everything the run has when it is first followed is on screen already, the draft's parts included.
            pacing.follow(reply.runId, existing: (replies.counts[reply.runId] ?? 0) + reply.parts.count)
        }
        for message in timeline.messages {
            guard let key = replies.keys[message.id] else { continue }
            pacing.see(key, length: message.text.count, now: current)
        }
        for reply in live {
            let offset = replies.counts[reply.runId] ?? 0
            for (index, part) in reply.parts.enumerated() {
                let key = ReplyPacing.Key(runId: reply.runId, index: offset + index)
                pacing.see(key, length: part.count, now: current)
                pacing.remember(key, text: part)
            }
        }
        show(at: current, using: proxy)
    }

    /// Shows the row a tapped notification names, and holds the request until the row has been seen. One scroll is not
    /// enough: the list is usually new (the tap switched tabs), and a scroll made before it has laid out its rows lands
    /// on an estimate of where the row is, or is overridden by the list's own start at the bottom, and then nothing
    /// corrects it. So it scrolls again, every 100 ms, until the row is on screen at two checks in a row, or 40 tries
    /// have passed.
    private func reveal(_ request: AppModel.RevealRequest?, using proxy: ScrollViewProxy) async {
        guard let request else { return }
        // The list's row of the item: a stored message of a run is not `m-<id>` there.
        let rowId = contentCache.replyKeys(model: model, botId: botId).rowId(forItem: request.itemId)
        var seen = 0
        revealFrame = nil
        defer { revealFrame = nil }
        for _ in 0..<Self.revealAttempts {
            // A row taller than the list is never half on screen, so it counts as shown when its top is on screen, and it is
            // scrolled to its top, where the owner sees where it begins. Any other row keeps the half and the centre.
            let tall = revealFrame.map { $0.height > viewportHeight } ?? false
            let isShown = tall ? revealFrame.map { $0.minY >= -1 && $0.minY < viewportHeight / 2 } ?? false : visibleIds.contains(rowId)
            if isShown {
                seen += 1
                if seen == 2 {
                    highlight = Highlight(rowId: rowId, number: request.number)
                    break
                }
            } else {
                seen = 0
                proxy.scrollTo(rowId, anchor: tall ? .top : .center)
            }
            try? await Task.sleep(for: Self.revealInterval)
            // A newer request, or the list going away, ends this one; the model keeps a request that was not seen.
            if Task.isCancelled { return }
        }
        // The row is where the owner wanted it, which is not the end of the list if it is an old one.
        follows = isNearEnd
        model.revealHandled(request)
    }

    /// Sets `follows` when the owner sends a message. The pending message and its echo can both come before the list draws
    /// again, and the list then sees only the echo, so the pending messages are watched as the model changes, not when the
    /// list draws. The list scrolls once it draws what was sent.
    private func followWhenTheOwnerSends() async {
        var count = timeline.pending.count
        for await now in Observations({ timeline.pending.count }) {
            if now > count { follows = true }
            count = now
        }
    }

    /// Changes whenever something is added to the list or grows.
    private var contentSignature: ContentSignature {
        let live = liveReplies
        return ContentSignature(
            pending: timeline.pending.count,
            rest: [
                timeline.messages.count,
                timeline.questions.count,
                contentCache.openQuestionCount(model: model, botId: botId),
                model.answerFailures.count,
                live.count,
                live.reduce(0) { $0 + $1.parts.count + ($1.isTyping ? 1 : 0) + ($1.stepText?.utf8.count ?? 0) },
            ]
        )
    }

    /// What `contentSignature` compares: the owner's pending messages apart, since a new one is the owner sending.
    private struct ContentSignature: Equatable {
        let pending: Int
        let rest: [Int]
    }
}

extension ReplyPacing.Key {
    /// The id of the list's row for this bubble: the same for the draft part and for the stored message.
    var rowId: String { "reply.\(runId).\(index)" }
}

/// The pacing key of each of Alfred's stored messages that a run sent, by message id, and how many each run has sent.
struct ReplyKeys {
    var keys: [String: ReplyPacing.Key] = [:]
    var counts: [String: Int] = [:]

    /// The id of the list's row for a timeline item (`TimelineItem.id`): a stored message of a run is the row of its place in
    /// the run's reply, anything else is the row of its own id.
    func rowId(forItem itemId: String) -> String {
        guard itemId.hasPrefix("m-"), let key = keys[String(itemId.dropFirst(2))] else { return itemId }
        return key.rowId
    }

    init(_ messages: [Message]) {
        for message in messages where message.direction == .outbound {
            guard let runId = message.runId else { continue }
            let index = counts[runId, default: 0]
            keys[message.id] = ReplyPacing.Key(runId: runId, index: index)
            counts[runId] = index + 1
        }
    }
}

/// What the chat's list shows.
struct ListContent {
    let rows: [ListRow]
    /// The rows with their places, for the list's `ForEach`.
    let indexedRows: [(offset: Int, element: ListRow)]
    /// Who each row is from, for the gap above it.
    let senders: [RowSender]
    /// The same, with whether the row shows, for the gap above the typing bubble.
    let shownSenders: [(sender: RowSender, isShown: Bool)]
    let steps: [String]
    let isTyping: Bool
    let typingSteps: [String]
    let pending: Int
    /// How many rows are bubbles of Alfred's replies, which come out paced.
    let pacedRows: Int

    /// What changes the list's height at its end: a row that shows (a draft part and the stored message that replaces
    /// it are one row), a pending message, a step line, the typing bubble and its step line.
    struct Layout: Equatable {
        let rows: Int
        let isTyping: Bool
        let typingSteps: Int
    }

    var layout: Layout {
        Layout(rows: rows.count { $0.isShown } + pending + steps.count, isTyping: isTyping, typingSteps: typingSteps.count)
    }
}

/// A row of the chat's list: an item of the timeline, or a part of a reply Alfred is writing. A part and the stored
/// message that later takes its place have one id, from their place in the run's reply, so that the list sees a row
/// whose content changes: a row that went and another that came would be laid out anew, first at a guessed height.
enum ListRow: Identifiable {
    case item(TimelineItem, id: String, isShown: Bool)
    /// The text of a draft part, its id, its place among the draft's parts, and whether it shows.
    case part(String, id: String, index: Int, isShown: Bool)

    var id: String {
        switch self {
        case let .item(_, id, _), let .part(_, id, _, _): id
        }
    }

    /// Whether the row shows: one of Alfred's bubbles that waits to come out is folded to nothing.
    var isShown: Bool {
        switch self {
        case let .item(_, _, isShown), let .part(_, _, _, isShown): isShown
        }
    }
}

/// Who a row of the list is from, for the gap above it.
enum RowSender: Equatable {
    case owner, alfred
    /// A row that is in no group: a question card, or a message under a task's label.
    case other

    /// The gap between bubbles of one sender in a row.
    static let groupGap: CGFloat = 4
    /// The gap between groups.
    static let gap: CGFloat = 12

    /// The gap above the row at `index`: none above the first, the small one when the row above is from the same sender.
    static func gap(at index: Int, in senders: [RowSender]) -> CGFloat {
        guard index > 0 else { return 0 }
        let sender = senders[index]
        return sender != .other && sender == senders[index - 1] ? groupGap : gap
    }

    /// The gap above the typing bubble at the end of the list, from the rows above it: it is to the last row that shows.
    /// A row that waits to unfold has no height yet, and counting it as the neighbour would take the gap from 12 to 4 at
    /// once when the reply's first bubble is added, a step in the list's height that moves a list sitting at the bottom.
    static func typingGap(above rows: [(sender: RowSender, isShown: Bool)]) -> CGFloat {
        guard let last = rows.last(where: \.isShown)?.sender else { return 0 }
        return last == .alfred ? groupGap : gap
    }
}

/// Where the end of the list is.
enum ListEnd {
    /// Whether the end of the content is at most a quarter of the visible height below the bottom of the visible area.
    /// The visible area is the container inside the bars' insets: `visibleRect` reaches under them.
    static func isNear(_ geometry: ScrollGeometry) -> Bool {
        let bottomOfVisibleArea = geometry.visibleRect.maxY - geometry.contentInsets.bottom
        return geometry.contentSize.height - bottomOfVisibleArea <= geometry.containerSize.height / 4
    }

    /// Whether the content, with the margin above it, fits in the container: the anchor at the end then keeps it at the
    /// bottom, and there is nothing to scroll to. A scroll made in the pass where such content changed was made before
    /// the anchor's room above it had, and put the whole list a screen low for a frame.
    static func fits(contentHeight: CGFloat, topMargin: CGFloat, containerHeight: CGFloat) -> Bool {
        contentHeight + topMargin <= containerHeight
    }
}

private extension ScrollPhase {
    /// The phases of the owner's own scrolling: dragging, and coasting after a flick. Not a scroll the app made.
    var isOwners: Bool { self == .interacting || self == .decelerating }
}

private struct Bubble: View {
    let text: String
    let isOwner: Bool
    let identifier: String

    var body: some View {
        // Parsed on every pass, so a draft that grows is laid out again as it is.
        let blocks = MessageText.blocks(text)
        let palette = isOwner ? MessagePalette.owner : .alfred
        HStack(spacing: 0) {
            if isOwner { Spacer(minLength: 48) }
            MessageMarkdown(blocks: blocks, palette: palette)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .foregroundStyle(palette.text)
                .background(isOwner ? Color.accentColor : Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
                .contentShape(RoundedRectangle(cornerRadius: 16))
                .contextMenu {
                    Button("复制", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = MessageText.plainText(blocks)
                    }
                }
                .modifier(BubbleAccessibility(isSingleText: MessageMarkdown.singleText(blocks) != nil, identifier: identifier))
            if !isOwner { Spacer(minLength: 48) }
        }
    }
}

/// A message of one paragraph stays a `Text`, which carries the identifier. Any other is one element for VoiceOver and
/// the UI tests, with the text of its blocks as its label.
private struct BubbleAccessibility: ViewModifier {
    let isSingleText: Bool
    let identifier: String

    func body(content: Content) -> some View {
        if isSingleText {
            content.accessibilityIdentifier(identifier)
        } else {
            content
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(identifier)
        }
    }
}

private struct MessageRow: View {
    let message: Message
    /// The title of the task whose run delivered the message, when the app knows the task.
    let taskTitle: String?

    private var isOwner: Bool { message.direction == .inbound }

    var body: some View {
        VStack(alignment: isOwner ? .trailing : .leading, spacing: 4) {
            if let taskTitle {
                TaskLabel(title: taskTitle, identifier: "message.task." + message.id)
            }
            if !message.text.isEmpty {
                Bubble(text: message.text, isOwner: isOwner, identifier: (isOwner ? "message.in." : "message.out.") + message.id)
            }
            ForEach(message.files, id: \.path) { file in
                FileChip(file: file, message: message)
            }
            if message.channel == .wechat || failedOnWeChat {
                HStack(spacing: 6) {
                    if message.channel == .wechat {
                        Tag(text: "微信", color: .secondary)
                    }
                    if failedOnWeChat {
                        Tag(text: "微信未送达", color: .red)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: isOwner ? .trailing : .leading)
    }

    private var failedOnWeChat: Bool {
        message.direction == .outbound && message.error != nil
    }
}

/// The task a message came from, small, above its bubble.
private struct TaskLabel: View {
    let title: String
    let identifier: String

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "checklist")
                .accessibilityHidden(true)
            Text(title)
                .lineLimit(1)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }
}

private struct Tag: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption2)
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .overlay(Capsule().stroke(color.opacity(0.6), lineWidth: 0.5))
    }
}

/// A file attached to a message: its name, which opens it. A file of Alfred's message that names a document opens the
/// document at the version the message delivered; any other file opens in the viewer.
private struct FileChip: View {
    let file: FileRef
    let message: Message

    var body: some View {
        NavigationLink {
            target
        } label: {
            Label(URL(filePath: file.path).lastPathComponent, systemImage: symbol)
                .font(.footnote)
                .lineLimit(1)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(.tertiarySystemBackground), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("file.chip.\(file.path)")
    }

    @ViewBuilder
    private var target: some View {
        switch DocumentPresentation.FileTarget(file: file, in: message) {
        case let .file(path):
            FileViewerScreen(path: path)
        case let .document(id, version):
            DocumentScreen(documentId: id, version: version)
        }
    }

    private var symbol: String {
        switch file.kind {
        case .image: "photo"
        case .voice: "waveform"
        case .video: "video"
        default: "doc"
        }
    }
}

/// A message the server has not stored yet: dimmed, and tappable to send again once its send failed.
private struct PendingRow: View {
    let model: AppModel
    let botId: String?
    let pending: PendingMessage

    private var failed: Bool { model.failedClientIds.contains(pending.clientId) }

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !pending.text.isEmpty {
                Bubble(text: pending.text, isOwner: true, identifier: "message.pending")
                    .opacity(0.5)
            }
            ForEach(model.outgoingAttachments[pending.clientId] ?? []) { attachment in
                AttachmentChip(attachment: attachment)
            }
            if failed {
                Text("发送失败，点按重试")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .contentShape(Rectangle())
        .onTapGesture {
            guard failed else { return }
            Task { await model.retry(clientId: pending.clientId, botId: botId) }
        }
        .accessibilityAddTraits(failed ? .isButton : [])
    }
}

/// A part of the reply a run is writing, as a whole bubble, as its message will be once it lands.
private struct PartRow: View {
    let text: String
    /// Its place among the parts the draft shows.
    let index: Int

    var body: some View {
        Bubble(text: text, isOwner: false, identifier: index == 0 ? "message.draft" : "message.draft.\(index)")
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// How one of Alfred's bubbles comes out: its row unfolds from nothing as the bubble rises into it and fades in, with no
/// bounce, which in the list reads as the list jumping.
private enum BubbleArrival {
    static let animation = Animation.smooth(duration: 0.35)
}

/// A row folded to nothing, or unfolded to its own height. A row that only ever unfolds (a bubble that waits to come
/// out) has no content while folded, out of the way of VoiceOver and touches: its views stayed in the accessibility tree
/// however they were hidden. A row that folds away again (the typing bubble) keeps its content, to fold it away smoothly.
private struct Unfolding: ViewModifier {
    let isShown: Bool
    var keepsContent = false

    func body(content: Content) -> some View {
        Group {
            if isShown || keepsContent {
                content
            }
        }
        .modifier(Folding(fraction: isShown ? 1 : 0))
        .allowsHitTesting(isShown)
    }
}

/// A row that takes `fraction` of its height, showing its bottom part as it rises into place, and fades in with it.
/// Animated, it changes the list's content height frame by frame, and the list follows.
nonisolated private struct Folding: ViewModifier, Animatable {
    var fraction: CGFloat

    var animatableData: CGFloat {
        get { fraction }
        set { fraction = newValue }
    }

    func body(content: Content) -> some View {
        FoldingLayout(fraction: fraction) { content }
            .clipShape(FoldingClip(isFolded: fraction < 1))
            .opacity(fraction)
    }
}

/// The row's bounds while it is folded, even partly, and nothing clipped once it has unfolded: a shape, not a modifier
/// that comes and goes, so that the row keeps its identity.
private struct FoldingClip: Shape {
    let isFolded: Bool

    func path(in rect: CGRect) -> Path {
        Path(isFolded ? rect : rect.insetBy(dx: -rect.width, dy: -rect.height))
    }
}

private struct FoldingLayout: Layout {
    let fraction: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let subview = subviews.first else { return .zero }
        let size = subview.sizeThatFits(proposal)
        return CGSize(width: size.width, height: size.height * fraction)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let subview = subviews.first else { return }
        let full = subview.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
        subview.place(
            at: CGPoint(x: bounds.minX, y: bounds.maxY),
            anchor: .bottomLeading,
            proposal: ProposedViewSize(width: bounds.width, height: full.height)
        )
    }
}

/// Alfred typing, at the end of the list, with the step its run is on under it, on one line so that the row keeps its
/// height as the steps change.
private struct TypingRow: View {
    let steps: [String]
    let isTyping: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: RowSender.groupGap) {
            TypingBubble(isActive: isTyping)
            // A step line that comes unfolds, and the list follows it, rather than the row jumping a line.
            StepText(text: steps.first ?? "", lines: 1, isShown: isTyping)
                .modifier(Unfolding(isShown: !steps.isEmpty, keepsContent: true))
                .animation(BubbleArrival.animation, value: steps.isEmpty)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// The step a run is on, in secondary text.
private struct StepText: View {
    let text: String
    var lines = 2
    /// Whether it says anything to VoiceOver and the UI tests: not while the typing bubble it is under is folded away.
    var isShown = true

    var body: some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(lines)
            .truncationMode(.middle)
            .padding(.horizontal, 4)
            .accessibilityIdentifier(isShown ? "run.step" : "")
            .accessibilityHidden(!isShown)
    }
}

/// Three dots that pulse in turn in one of Alfred's bubbles: Alfred is writing. Still when the owner reduces motion.
private struct TypingBubble: View {
    /// Whether the dots move: still while the bubble is folded away.
    var isActive = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let dot: CGFloat = 8
    private static let period = 1.2

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion || !isActive)) { context in
            let time = context.date.timeIntervalSinceReferenceDate
            HStack(spacing: 5) {
                ForEach(0..<3, id: \.self) { index in
                    let level = reduceMotion ? 0.5 : Self.level(at: time, dot: index)
                    Circle()
                        .frame(width: Self.dot, height: Self.dot)
                        .opacity(0.35 + 0.65 * level)
                        .offset(y: -2 * level)
                }
            }
        }
        .foregroundStyle(.secondary)
        .padding(.horizontal, 14)
        .padding(.vertical, 13)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
        // Folded away, the bubble stays in the accessibility tree whatever hides it: it says nothing then.
        .accessibilityElement()
        .accessibilityLabel(isActive ? "Alfred 正在输入" : "")
        .accessibilityIdentifier(isActive ? "chat.typing" : "")
        .accessibilityHidden(!isActive)
    }

    /// How far a dot is into its pulse, 0 to 1: each dot a third of a period after the one before.
    private static func level(at time: TimeInterval, dot: Int) -> Double {
        let phase = (time / period - Double(dot) / 3).truncatingRemainder(dividingBy: 1)
        return max(0, sin(phase * 2 * .pi))
    }
}

/// The scheduled task runs that are running, one thin row each above the composer, with the run's latest step under the
/// title. A row opens the run's detail, which has its own stop.
private struct TaskRunBanners: View {
    let model: AppModel
    let botId: String?

    var body: some View {
        VStack(spacing: 4) {
            ForEach(model.taskRunBanners(botId: botId)) { banner in
                NavigationLink {
                    RunDetailView(runId: banner.runId)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "checklist")
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("定时任务「\(banner.title)」运行中")
                                .lineLimit(1)
                            if let step = banner.stepText {
                                Text(step)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                    }
                    .font(.footnote)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("taskRunBanner")
            }
        }
        .frame(maxWidth: .infinity)
    }
}

#if DEBUG && targetEnvironment(simulator)
@MainActor
@Observable
private final class ComposerBounds {
    enum Part: String, CaseIterable {
        case bar, field, input, attachment, send
    }

    private var frames: [Part: CGRect] = [:]

    func record(_ frame: CGRect, for part: Part) {
        guard frames[part] != frame else { return }
        frames[part] = frame
    }

    var classification: String {
        var result = ["observed"]
        for part in Part.allCases {
            guard let frame = frames[part] else {
                result.append("missing-" + part.rawValue)
                continue
            }
            if frame.isEmpty { result.append("empty-" + part.rawValue) }
        }
        guard let field = frames[.field], !field.isEmpty, let send = frames[.send], !send.isEmpty else {
            return result.joined(separator: " ")
        }
        result.append("measured")
        if field.height > 45 { result.append("expanded") }
        if send.midY < field.minY { result.append("above") }
        if send.midY >= field.maxY { result.append("below") }
        if !(field.minX..<field.maxX).contains(send.midX) { result.append("side") }
        if let bar = frames[.bar], !bar.isEmpty, !bar.contains(send) { result.append("outsideBar") }
        if let attachment = frames[.attachment], !attachment.isEmpty {
            if abs(attachment.maxY - field.maxY) > 2 { result.append("attachment") }
            if abs(send.maxY - attachment.maxY) > 2 { result.append("row") }
        }
        if let input = frames[.input], !input.isEmpty, !field.contains(CGPoint(x: input.midX, y: input.midY)) {
            result.append("input")
        }
        return result.joined(separator: " ")
    }
}

private struct ComposerProbe: View {
    let bounds: ComposerBounds

    var body: some View {
        Color.clear
            .frame(width: 4, height: 4)
            .accessibilityElement(children: .ignore)
            .accessibilityIdentifier("annotation.composer.geometry")
            .accessibilityLabel("Composer layout")
            .accessibilityValue(Text(verbatim: bounds.classification))
            .allowsHitTesting(false)
    }
}

private extension View {
    @MainActor
    func measureComposer(_ part: ComposerBounds.Part, in bounds: ComposerBounds?) -> some View {
        let enabled = bounds != nil
        return onGeometryChange(for: CGRect.self) { geometry in
            enabled ? geometry.frame(in: .global) : .zero
        } action: { frame in
            bounds?.record(frame, for: part)
        }
    }
}
#endif

private struct Composer: View {
    #if DEBUG && targetEnvironment(simulator)
    @State private var measurements: ComposerBounds? = ProcessInfo.processInfo.arguments.contains("-AlfredMeasureAnnotationComposer")
        ? ComposerBounds() : nil
    #endif

    /// The text being typed is the model's (`composerText`), so 讨论 can add an idea to it from another tab.
    @Bindable var model: AppModel
    let botId: String?
    @State private var showsPhotoPicker = false
    @State private var showsFileImporter = false
    @State private var pickedPhotos: [PhotosPickerItem] = []
    @State private var loadingPhotos = 0
    @FocusState private var isFocused: Bool
    /// Whether the owner's finger is on the microphone. A gesture state goes back to false however the touch ends,
    /// cancelled included, so the release always reaches the model, which tells a tap from a hold: one touch, one path.
    @GestureState private var isHoldingMicrophone = false
    /// Whether a long press of the empty field holds the microphone on; false again however the touch ends.
    @GestureState private var isHoldingField = false
    @Environment(\.scenePhase) private var scenePhase

    private var room: Int {
        AttachmentLimits.maxCount - model.draftAttachments.count
    }

    /// Whether there is something to send, and no dictation is still bringing its text in.
    private var canSend: Bool {
        ComposerKey.canSend(model.composerText, hasAttachments: !model.draftAttachments.isEmpty)
            && !model.isStaging && loadingPhotos == 0 && !model.isDictating
    }

    /// Whether the composer holds nothing: no text, no files, none coming in.
    private var isDraftEmpty: Bool {
        !ComposerKey.canSend(model.composerText, hasAttachments: !model.draftAttachments.isEmpty)
            && !model.isStaging && loadingPhotos == 0
    }

    /// The microphone shows whenever the phone can recognise speech: in the send button's place while the composer is
    /// empty, to its leading side once there is a draft.
    private var showsMicrophone: Bool {
        model.dictationLocale != nil
    }

    /// Whether a long press of the field talks: the composer is empty, keyboard up or not, or the press already holds
    /// the microphone. Otherwise the field's long press is the system's.
    private var fieldTalks: Bool {
        composerFieldTalks(
            microphoneAvailable: showsMicrophone, isFocused: isFocused, isDraftEmpty: isDraftEmpty,
            dictationState: model.dictationState, isHolding: isHoldingField)
    }

    private var hasStrip: Bool {
        !model.draftAttachments.isEmpty || model.isStaging || loadingPhotos > 0
    }

    var body: some View {
        VStack(spacing: 8) {
            if model.isSpeaking {
                Button("停止朗读", systemImage: "stop.fill") { model.stopSpeaking() }
                    .font(.footnote)
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("stopSpeaking")
            }
            if !model.taskRunBanners(botId: botId).isEmpty {
                TaskRunBanners(model: model, botId: botId)
            }
            field
                #if DEBUG && targetEnvironment(simulator)
                .measureComposer(.field, in: measurements)
                #endif
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        #if DEBUG && targetEnvironment(simulator)
        .measureComposer(.bar, in: measurements)
        .overlay(alignment: .topLeading) {
            if let measurements { ComposerProbe(bounds: measurements) }
        }
        #endif
        .task { await model.refreshDictation() }
        // The microphone is on, and a reply is read aloud, only while the app is in front.
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                model.stopDictation()
                model.stopSpeaking()
            }
        }
        .onDisappear { model.stopDictation() }
        .onChange(of: isHoldingMicrophone) { _, holding in
            if holding {
                model.pressMicrophone()
            } else {
                model.releaseMicrophone()
            }
        }
        .onChange(of: isHoldingField) { _, holding in
            if holding {
                model.pressMicrophone(afterHold: true)
            } else {
                model.releaseMicrophone()
            }
        }
        // A picker covers the chat: the microphone is not on behind it.
        .onChange(of: showsPhotoPicker || showsFileImporter) { _, covered in
            if covered { model.stopDictation() }
        }
        .photosPicker(
            isPresented: $showsPhotoPicker,
            selection: $pickedPhotos,
            maxSelectionCount: max(room, 1),
            matching: .images
        )
        .fileImporter(isPresented: $showsFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case let .success(urls):
                Task { await model.attach(urls.map(AttachmentInput.file)) }
            case let .failure(error):
                if (error as? CocoaError)?.code != .userCancelled {
                    model.actionFailure = "无法打开所选文件"
                }
            }
        }
        .onChange(of: pickedPhotos) { _, items in
            guard !items.isEmpty else { return }
            pickedPhotos = []
            Task { await attachPhotos(items) }
        }
    }

    /// The height of a line of the field, which is also the tap target of the buttons in it.
    private static let rowHeight: CGFloat = 44
    private static let cornerRadius: CGFloat = 22

    /// One glass shape holding, top to bottom, the chosen files (only while there are some) and a row of the attach
    /// button, the text and the send button. A single line is as high as the row, which makes the shape a capsule; more
    /// lines make it a rounded rectangle with the same radius. Nothing inside is glass: the shape alone is.
    private var field: some View {
        VStack(spacing: 0) {
            if hasStrip {
                AttachmentStrip(model: model, loadingPhotos: loadingPhotos > 0)
                    .padding(.top, 8)
            }
            HStack(alignment: .bottom, spacing: 0) {
                attachButton
                    #if DEBUG && targetEnvironment(simulator)
                    .measureComposer(.attachment, in: measurements)
                    #endif
                ZStack(alignment: .leading) {
                    TextField("消息", text: $model.composerText, axis: .vertical)
                        .lineLimit(1...6)
                        .textFieldStyle(.plain)
                        .focused($isFocused)
                        .padding(.vertical, 10)
                        .frame(minHeight: Self.rowHeight)
                        // The whole row takes the tap, not only the line of text in it.
                        .contentShape(.rect)
                        .onTapGesture { isFocused = true }
                        .accessibilityIdentifier("composer")
                        // A hardware keyboard's Return: sends as the Mac does. The software keyboard's Return does not
                        // come here; it still inserts a line break. After the identifier, so the background view does
                        // not take it as a second element named composer.
                        .background(ComposerReturnKey(isActive: isFocused, canSend: canSend, send: send))
                        // Hidden, not removed, while a dictation shows: the field keeps its focus and the keyboard stays.
                        .opacity(liveTranscript == nil ? 1 : 0)
                        .allowsHitTesting(liveTranscript == nil)
                        #if DEBUG && targetEnvironment(simulator)
                        .measureComposer(.input, in: measurements)
                        #endif
                    if let liveTranscript {
                        Text(liveTranscript)
                            .lineLimit(1...6)
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity, minHeight: Self.rowHeight, alignment: .leading)
                            .accessibilityIdentifier("composer.transcript")
                    }
                }
                // Over the empty field: a tap focuses it (or keeps it focused), a long press talks until released. An
                // overlay, not a view in the ZStack: it takes the text's size instead of proposing its own, so the
                // field stays one row high (#598).
                .overlay {
                    if fieldTalks {
                        Color.clear
                            .contentShape(.rect)
                            .onTapGesture { isFocused = true }
                            .simultaneousGesture(fieldHold)
                            .accessibilityHidden(true)
                    }
                }
                trailingControls
            }
        }
        .clipShape(.rect(cornerRadius: Self.cornerRadius))
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: Self.cornerRadius))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.field")
    }

    private var attachButton: some View {
        Menu {
            Button("照片", systemImage: "photo.on.rectangle") { showsPhotoPicker = true }
            Button("文件", systemImage: "doc") { showsFileImporter = true }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(.secondary)
                .frame(width: Self.rowHeight, height: Self.rowHeight)
                .contentShape(.rect)
        }
        // A menu draws its label in the tint, which is the accent colour; the plus is secondary.
        .tint(.secondary)
        .disabled(room <= 0)
        .accessibilityLabel("添加附件")
    }

    /// What a dictation has recognised while it runs: the finalised words as text, the words still changing in the
    /// secondary colour. Nil when no dictation is under way.
    private var liveTranscript: AttributedString? {
        let transcript: DictationTranscript
        switch model.dictationState {
        case let .listening(heard), let .finishing(heard): transcript = heard
        case .idle, .preparing, .installing: return nil
        }
        var finalized = AttributedString(transcript.finalized)
        var volatile = AttributedString(transcript.volatile.isEmpty && transcript.finalized.isEmpty ? "正在听…" : transcript.volatile)
        finalized.foregroundColor = .primary
        volatile.foregroundColor = .secondary
        return finalized + volatile
    }

    /// The field's long press: held for `dictationHold`, it holds the microphone on until it ends. It runs beside the
    /// field's tap, which focuses the field; a touch held that long is no tap. Composed as `exclusively(before:)` with
    /// the tap, the tap never focused the field (#598).
    private var fieldHold: some Gesture {
        let hold = model.dictationHold.components
        return LongPressGesture(minimumDuration: Double(hold.seconds) + Double(hold.attoseconds) / 1e18)
            .sequenced(before: DragGesture(minimumDistance: 0))
            .updating($isHoldingField) { value, holding, _ in
                if case .second(true, _) = value { holding = true }
            }
    }

    /// The microphone, if the phone can recognise speech, then the send button's place at the trailing edge. While the
    /// composer is empty the microphone takes that place; once there is a draft it stays on the leading side of it. The
    /// microphone is the first view in both cases, so a touch on it is not cut off when the send button comes or goes.
    private var trailingControls: some View {
        HStack(spacing: 0) {
            if showsMicrophone {
                microphone
                    .transition(.scale.combined(with: .opacity))
            }
            if !showsMicrophone || !isDraftEmpty {
                sendSlot
            }
        }
        .animation(.easeOut(duration: 0.15), value: isDraftEmpty)
    }

    /// The send button's place, as wide as the button so that the text does not reflow when the button comes and goes.
    /// The send button is there only while there is something to send and no dictation is bringing its text in.
    private var sendSlot: some View {
        ZStack {
            if canSend {
                Button(action: send) {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 32, height: 32)
                        .background(Color.accentColor, in: .circle)
                        .frame(width: Self.rowHeight, height: Self.rowHeight)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("发送")
                .accessibilityIdentifier("send")
                #if DEBUG && targetEnvironment(simulator)
                .measureComposer(.send, in: measurements)
                #endif
                .transition(.scale.combined(with: .opacity))
            }
        }
        .frame(width: Self.rowHeight, height: Self.rowHeight)
        .animation(.easeOut(duration: 0.15), value: canSend)
    }

    /// Tap to talk until the next tap, or hold to talk until release: filled in the accent colour with a light pulse while it listens, a ring of the download's progress
    /// while the recogniser's model comes in.
    private var microphone: some View {
        let isListening = if case .listening = model.dictationState { true } else { false }
        return ZStack {
            if case let .installing(fraction) = model.dictationState {
                Circle()
                    .stroke(Color.secondary.opacity(0.3), lineWidth: 3)
                Circle()
                    .trim(from: 0, to: max(fraction, 0.02))
                    .stroke(Color.accentColor, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            } else {
                Circle()
                    .fill(isListening ? Color.accentColor : .clear)
                Image(systemName: isListening ? "mic.fill" : "mic")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(isListening ? AnyShapeStyle(.white) : AnyShapeStyle(.secondary))
                    .symbolEffect(.pulse, options: .repeating, isActive: isListening)
            }
        }
        .frame(width: 32, height: 32)
        .scaleEffect(isListening ? 1.1 : 1)
        .animation(.easeOut(duration: 0.15), value: isListening)
        .frame(width: Self.rowHeight, height: Self.rowHeight)
        .contentShape(.rect)
        .gesture(DragGesture(minimumDistance: 0).updating($isHoldingMicrophone) { _, holding, _ in holding = true })
        .accessibilityElement()
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(isListening ? "正在听，点按结束" : "点按或按住说话")
        .accessibilityAction { model.tapMicrophone() }
        .accessibilityIdentifier("mic")
    }

    /// Sends the typed text as the owner's message, from the send button or a hardware Return.
    private func send() {
        guard canSend else { return }
        let sent = model.composerText
        // Read before the composer is emptied, which ends the draft's dictation.
        let input = model.draftInput
        model.composerText = ""
        Self.resetFocusedTextView()
        Task { await model.sendDraft(sent, input: input, botId: botId) }
    }

    /// Empties the text view that holds focus, through UIKit. After an input method committed text (a picked candidate,
    /// a dictation result) the text view can still hold it when SwiftUI writes `""` into it, and then pushes it back
    /// into the binding. Setting the text on the view itself makes the input system drop its state for the old text,
    /// and the view keeps focus, so the keyboard stays up.
    private static func resetFocusedTextView() {
        let windows = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.windows }.joined()
        for window in windows {
            guard let textView = firstResponderTextView(in: window) else { continue }
            textView.unmarkText()
            textView.text = ""
            return
        }
    }

    private static func firstResponderTextView(in view: UIView) -> UITextView? {
        if let textView = view as? UITextView, textView.isFirstResponder { return textView }
        for subview in view.subviews {
            if let found = firstResponderTextView(in: subview) { return found }
        }
        return nil
    }

    /// Reads the photos the picker chose into the app and attaches them.
    private func attachPhotos(_ items: [PhotosPickerItem]) async {
        loadingPhotos += 1
        defer { loadingPhotos -= 1 }
        var inputs: [AttachmentInput] = []
        var unreadable = 0
        for item in items {
            if let photo = try? await item.loadTransferable(type: PickedPhoto.self) {
                inputs.append(.photo(photo.url))
            } else {
                unreadable += 1
            }
        }
        await model.attach(inputs)
        if unreadable > 0 {
            model.actionFailure = [model.actionFailure, "有 \(unreadable) 张照片无法读取"].compactMap { $0 }.joined(separator: "\n")
        }
    }
}

/// Reports the place of the row a reveal is after, in the list's space. Any other row reports a constant, so it adds no
/// updates, and the row keeps one view structure whether it is the target or not.
private struct RevealProbe: ViewModifier {
    let isActive: Bool
    @Binding var frame: CGRect?

    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGRect.self) { isActive ? $0.frame(in: .scrollView) : .zero } action: {
            if isActive { frame = $0 }
        }
    }
}
