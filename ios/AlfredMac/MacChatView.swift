import AlfredAppCore
import AlfredKit
import AppKit
import SwiftUI

/// One chat: Alfred's (`botId` nil) or a bot's. The messages in timeline order, the owner's pending ones, then what
/// Alfred is writing, and the composer under them.
struct MacChatView: View {
    @Bindable var model: AppModel
    let botId: String?
    @Environment(MacChatSeen.self) private var seen

    private var timeline: Timeline { model.timeline(botId: botId) }
    private var bot: Bot? { model.bots.first { $0.id == botId } }
    private let bottom = "bottom"
    @State private var following = ChatFollowing()
    /// Whether the list is near its end now; copied into `following` only when the reader scrolls.
    @State private var isNearEnd = true
    /// Whether the reader's hand, wheel or trackpad moves the list, or it coasts from a flick.
    @State private var isReaderScrolling = false
    /// Whether files are being dragged over the chat.
    @State private var isDropTarget = false
    /// The rows at least half on screen, by id.
    @State private var visibleIds: Set<String> = []
    /// A tapped notification names a row of one chat: this list acts on it only when it is that chat's.
    private var revealRequest: AppModel.RevealRequest? {
        model.revealRequest.flatMap { $0.chatId == Bot.chatId(of: botId) ? $0 : nil }
    }

    /// The row a reveal has shown, tinted for a moment. Its own state, not the request's: the request ends when the row
    /// has been seen, and a task that waits on it would end with it. `number` is the request's, so a second reveal of the
    /// same row tints again.
    private struct Highlight: Equatable {
        let rowId: String
        let number: Int
    }
    @State private var highlight: Highlight?
    @Environment(\.accessibilityReduceMotion) private var reducesMotion
    private static let highlightDuration = Duration.milliseconds(1500)

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(spacing: 12) {
                    ForEach(timeline.items) { item in
                        VStack(spacing: 0) {
                            switch item {
                            case let .message(message):
                                MacMessageRow(message: message, taskTitle: model.taskLabel(for: message))
                            case let .question(record):
                                QuestionCard(model: model, record: record)
                            }
                        }
                        // Behind the row and past its edges, so that it changes nothing of the row's size or place.
                        .background {
                            RoundedRectangle(cornerRadius: 12)
                                .fill(Color.accentColor.opacity(highlight?.rowId == item.id ? 0.18 : 0))
                                .padding(-6)
                                .allowsHitTesting(false)
                        }
                    }
                    ForEach(liveParts) { part in
                        MacBubble(text: part.text, isOwner: false, identifier: "message.draft")
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    ForEach(timeline.pending, id: \.clientId) { pending in
                        MacPendingRow(model: model, botId: botId, pending: pending)
                    }
                    if let status = typingStatus {
                        MacTypingRow(step: status)
                    }
                    Color.clear.frame(height: 1).id(bottom)
                }
                .padding(16)
                .scrollTargetLayout()
            }
            .defaultScrollAnchor(.bottom)
            .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.5) { visibleIds = Set($0) }
            .onScrollGeometryChange(for: Bool.self, of: Self.isNearEnd) { _, isNear in
                isNearEnd = isNear
                following.scrolled(isNearEnd: isNear, byReader: isReaderScrolling)
            }
            .onScrollPhaseChange { old, new, context in
                let reader = Self.isReader(new)
                isReaderScrolling = reader
                if reader || Self.isReader(old) {
                    following.readerScrollChanged(isNearEnd: Self.isNearEnd(context.geometry))
                }
            }
            .task { await followWhenTheReaderSends(using: proxy) }
            .task(id: revealRequest) { await reveal(revealRequest, using: proxy) }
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
            .onChange(of: signature) {
                if revealRequest == nil, following.shouldScroll(readerScrolling: isReaderScrolling) {
                    proxy.scrollTo(bottom, anchor: .bottom)
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            MacComposer(model: model, botId: botId)
        }
        .overlay { if isDropTarget { dropHint } }
        .dropDestination(for: URL.self) { urls, _ in
            Task { await model.attachChosen(urls) }
            return true
        } isTargeted: { isDropTarget = $0 }
        .navigationTitle(bot?.name ?? "Alfred")
        .onAppear { seen.chatMounted(botId) }
        .onDisappear { seen.chatUnmounted(botId) }
    }

    private var dropHint: some View {
        RoundedRectangle(cornerRadius: 12)
            .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [6]))
            .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
            .padding(8)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    private struct LivePart: Identifiable {
        let id: String
        let text: String
    }

    /// The parts of the replies being written that are not stored messages yet. The draft holds only those, so every part
    /// shows; the messages the run has stored only offset each part's identity, which a stored message keeps.
    private var liveParts: [LivePart] {
        let identity = LiveReplyIdentity(
            storedRunIds: timeline.messages.filter { $0.direction == .outbound }.compactMap(\.runId)
        )
        return model.liveReplies(botId: botId).flatMap { reply in
            reply.parts.enumerated().map {
                LivePart(id: identity.id(runId: reply.runId, index: $0.offset), text: $0.element)
            }
        }
    }

    /// Resumes following when the reader sends a message. The pending message and its echo can both come before the list
    /// draws again, so the pending messages are watched as the model changes, not when the list draws.
    /// The list may have drawn what was sent already, so it scrolls here too.
    private func followWhenTheReaderSends(using proxy: ScrollViewProxy) async {
        var count = timeline.pending.count
        for await now in Observations({ timeline.pending.count }) {
            if now > count {
                following.readerSent()
                if revealRequest == nil, following.shouldScroll(readerScrolling: isReaderScrolling) {
                    proxy.scrollTo(bottom, anchor: .bottom)
                }
            }
            count = now
        }
    }

    /// Shows the row a tapped notification names, and holds the request until the row has been seen (`RevealProgress`).
    /// The model keeps a request that was not seen, so a row that arrives after a cold launch is shown when it does.
    private func reveal(_ request: AppModel.RevealRequest?, using proxy: ScrollViewProxy) async {
        guard let request else { return }
        var progress = RevealProgress()
        while true {
            switch progress.next(rowVisible: visibleIds.contains(request.itemId)) {
            case .scroll: proxy.scrollTo(request.itemId, anchor: .center)
            case .wait: break
            case .done:
                // The row is where the owner wanted it, which is not the end of the list if it is an old one.
                following.revealFinished(isNearEnd: isNearEnd)
                if progress.rowWasSeen { highlight = Highlight(rowId: request.itemId, number: request.number) }
                model.revealHandled(request)
                return
            }
            try? await Task.sleep(for: RevealProgress.interval)
            // A newer request, or the list going away, ends this one; the model keeps a request that was not seen.
            if Task.isCancelled { return }
        }
    }

    /// Whether Alfred is writing, with the step its run is on; nil when it is not.
    private var typingStatus: String? {
        let replies = model.liveReplies(botId: botId)
        guard replies.contains(where: \.isTyping) else { return nil }
        return replies.compactMap(\.stepText).first ?? ""
    }

    /// What the list holds, which changes whenever something is added to it or grows.
    private struct Signature: Equatable {
        var pending: Int
        var rest: [Int]
    }

    private var signature: Signature {
        let replies = model.liveReplies(botId: botId)
        return Signature(
            pending: timeline.pending.count,
            rest: [
                timeline.messages.count,
                timeline.questions.count,
                model.answerFailures.count,
                replies.reduce(0) { $0 + $1.parts.count + ($1.isTyping ? 1 : 0) + ($1.stepText?.utf8.count ?? 0) },
            ]
        )
    }

    private static func isNearEnd(_ geometry: ScrollGeometry) -> Bool {
        let distance = geometry.contentSize.height + geometry.contentInsets.bottom
            - (geometry.contentOffset.y + geometry.containerSize.height)
        return ChatFollowing.isNear(distanceFromEnd: distance)
    }

    /// The reader moves the list: a drag, a wheel or trackpad scroll, or the coasting after one.
    private static func isReader(_ phase: ScrollPhase) -> Bool {
        phase == .tracking || phase == .interacting || phase == .decelerating
    }
}

private struct MacMessageRow: View {
    let message: Message
    let taskTitle: String?

    private var isOwner: Bool { message.direction == .inbound }

    var body: some View {
        VStack(alignment: isOwner ? .trailing : .leading, spacing: 4) {
            if let taskTitle {
                Label(taskTitle, systemImage: "checklist")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if !message.text.isEmpty {
                MacBubble(text: message.text, isOwner: isOwner, identifier: (isOwner ? "message.in." : "message.out.") + message.id)
            }
            ForEach(message.files, id: \.path) { file in
                Label(URL(filePath: file.path).lastPathComponent, systemImage: "doc")
                    .font(.footnote)
                    .lineLimit(1)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Surface.tertiary, in: Capsule())
            }
        }
        .frame(maxWidth: .infinity, alignment: isOwner ? .trailing : .leading)
    }
}

/// A message's text as Markdown in a bubble: the owner's in the accent colour, Alfred's on a veil.
private struct MacBubble: View {
    let text: String
    let isOwner: Bool
    let identifier: String

    var body: some View {
        let blocks = MessageText.blocks(text)
        let palette = isOwner ? MessagePalette.owner : .alfred
        HStack(spacing: 0) {
            if isOwner { Spacer(minLength: 64) }
            MessageMarkdown(blocks: blocks, palette: palette)
                .textSelection(.enabled)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .foregroundStyle(palette.text)
                .background(isOwner ? Color.accentColor : Surface.secondary, in: RoundedRectangle(cornerRadius: 16))
                .contextMenu {
                    Button("复制", systemImage: "doc.on.doc") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(MessageText.plainText(blocks), forType: .string)
                    }
                }
                .accessibilityIdentifier(identifier)
            if !isOwner { Spacer(minLength: 64) }
        }
    }
}

/// A message the server has not stored yet: dimmed, and clickable to send again once its send failed.
private struct MacPendingRow: View {
    let model: AppModel
    let botId: String?
    let pending: PendingMessage

    private var failed: Bool { model.failedClientIds.contains(pending.clientId) }

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !pending.text.isEmpty {
                MacBubble(text: pending.text, isOwner: true, identifier: "message.pending")
                    .opacity(0.5)
            }
            ForEach(model.outgoingAttachments[pending.clientId] ?? []) { attachment in
                MacAttachmentChip(attachment: attachment)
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
    }
}

/// Alfred is writing: three dots, and the step the run is on under them.
private struct MacTypingRow: View {
    let step: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
                let time = context.date.timeIntervalSinceReferenceDate
                HStack(spacing: 5) {
                    ForEach(0..<3, id: \.self) { dot in
                        let phase = (time / 1.2 - Double(dot) / 3).truncatingRemainder(dividingBy: 1)
                        let level = reduceMotion ? 0.5 : max(0, sin(phase * 2 * .pi))
                        Circle()
                            .frame(width: 8, height: 8)
                            .opacity(0.35 + 0.65 * level)
                            .offset(y: -2 * level)
                    }
                }
            }
            .foregroundStyle(.secondary)
            .padding(.horizontal, 14)
            .padding(.vertical, 13)
            .background(Surface.secondary, in: RoundedRectangle(cornerRadius: 16))
            .accessibilityElement()
            .accessibilityLabel("Alfred 正在输入")
            if !step.isEmpty {
                Text(step)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
