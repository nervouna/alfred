import AlfredKit
import Synchronization
import XCTest

@testable import AlfredAppCore

/// The list of chats and a bot's own chat: what a send from a bot's chat carries, where its pending message shows, and
/// how seen and unread are kept per chat.
@MainActor
final class AppModelChatListTests: XCTestCase {
    private let at = "2026-11-28T03:00:00.000Z"

    private final class Streams: Sendable {
        private let items = Mutex<[AsyncStream<EventStreamUpdate>.Continuation]>([])

        var opened: [AsyncStream<EventStreamUpdate>.Continuation] { items.withLock { $0 } }

        func open(_: AlfredClient, after _: Int64) -> AsyncStream<EventStreamUpdate> {
            AsyncStream { continuation in items.withLock { $0.append(continuation) } }
        }
    }

    private struct Bed {
        let model: AppModel
        let streams: Streams
        let server: StubServer

        var commands: [[String: Any]] { server.requests(to: "/api/commands").compactMap(\.chatCommand) }
    }

    private let helperJSON =
        #"{"id":"helper","name":"助手","description":"d","instructions":"i","model":"haiku","runBudgetUsd":0.5,"tools":[],"createdAt":"2026-11-28T02:00:00.000Z","updatedAt":"2026-11-28T02:00:00.000Z"}"#

    private let writerJSON =
        #"{"id":"writer","name":"写手","description":"d","instructions":"i","model":"haiku","runBudgetUsd":0.5,"tools":[],"createdAt":"2026-11-28T02:30:00.000Z","updatedAt":"2026-11-28T02:30:00.000Z"}"#

    private func makeBed(withBot: Bool = true, secondBot: Bool = false, seen: SeenChats = SeenChats()) throws -> Bed {
        let bots = [withBot ? helperJSON : nil, secondBot ? writerJSON : nil].compactMap { $0 }.joined(separator: ",")
        let list = StubReply(chunks: [Data(#"{"bots":[\#(bots)]}"#.utf8)])
        let streams = Streams()
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/bots": return list
            case "/api/commands": return StubReply(status: 202)
            case "/api/ping": return StubReply(status: 204)
            default: return StubReply(status: 404)
            }
        }
        var counter = 0
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            seenChats: seen,
            makeClientId: {
                counter += 1
                return "c-\(counter)"
            },
            openStream: streams.open
        )
        addTeardownBlock { @MainActor in
            model.background()
            withExtendedLifetime(server) {}
        }
        return Bed(model: model, streams: streams, server: server)
    }

    private func start(_ bed: Bed) async -> AsyncStream<EventStreamUpdate>.Continuation {
        bed.model.foreground()
        await eventually { bed.streams.opened.count == 1 }
        return bed.streams.opened[0]
    }

    private func message(_ id: Int, bot: String?, direction: String = "out", text: String = "回复", clientId: String? = nil) throws -> StreamEvent {
        var event = TestData.messageEvent(id, id: "m\(id)", direction: direction, text: text, at: at)
        var data = event["data"] as? [String: Any] ?? [:]
        if let bot { data["botId"] = bot }
        if let clientId { data["clientId"] = clientId }
        event["data"] = data
        return try TestData.streamEvent(event)
    }

    // MARK: Sending

    func testASendFromABotsChatCarriesItsBotIdAndItsPendingMessageIsInThatChatOnly() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        stream.yield(.backlog([]))
        await bed.model.refreshBots()

        await bed.model.send("你好", botId: "helper")

        XCTAssertEqual(bed.commands.count, 1)
        XCTAssertEqual(bed.commands.first?["type"] as? String, "message.send")
        XCTAssertEqual(bed.commands.first?["botId"] as? String, "helper")
        XCTAssertEqual(bed.model.timeline(botId: "helper").pending.map(\.text), ["你好"])
        XCTAssertEqual(bed.model.timeline(botId: nil).pending, [])

        // Its echo in that chat clears it there.
        stream.yield(.received(try message(1, bot: "helper", direction: "in", text: "你好", clientId: "c-1")))
        await eventually { bed.model.timeline(botId: "helper").pending.isEmpty }
        XCTAssertEqual(bed.model.timeline(botId: "helper").messages.map(\.id), ["m1"])
    }

    func testASendFromAlfredsChatCarriesNoBotId() async throws {
        let bed = try makeBed()
        await bed.model.send("你好")

        XCTAssertNil(bed.commands.first?["botId"])
        XCTAssertEqual(bed.model.timeline(botId: nil).pending.map(\.text), ["你好"])
        XCTAssertEqual(bed.model.timeline(botId: "helper").pending, [])
    }

    // MARK: Seen and unread

    func testAChatFirstListedAfterAReplayHasNoUnreadAndLaterRepliesCount() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        stream.yield(.backlog([try message(1, bot: "helper"), try message(2, bot: nil)]))
        await bed.model.refreshBots()
        await eventually { !bed.model.bots.isEmpty && bed.model.seenChats.eventId(of: "helper") != nil }

        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 0)
        XCTAssertEqual(bed.model.unreadCount(botId: nil), 0)

        // Nothing is on screen: new replies are unread, the owner's own messages are not.
        stream.yield(.received(try message(3, bot: "helper")))
        stream.yield(.received(try message(4, bot: "helper", direction: "in")))
        stream.yield(.received(try message(5, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 5 }
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 1)
        XCTAssertEqual(bed.model.unreadCount(botId: nil), 1)
    }

    func testAChatOnScreenInTheForegroundIsSeenUpToItsLastEvent() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        stream.yield(.backlog([try message(1, bot: "helper")]))
        await bed.model.refreshBots()
        await eventually { bed.model.seenChats.eventId(of: "helper") != nil }

        stream.yield(.received(try message(2, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 2 }
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 1)

        bed.model.chatAppeared("helper")
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 0, "opening the chat sees what was there")

        stream.yield(.received(try message(3, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 3 }
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 0, "a reply that arrives while it is open is seen")

        bed.model.chatDisappeared("helper")
        stream.yield(.received(try message(4, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 4 }
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 1)

        // Another tab, or the background: the chat is not on screen even though no one left it.
        bed.model.chatAppeared("helper")
        bed.model.selectedTab = .tasks
        stream.yield(.received(try message(5, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 5 }
        XCTAssertEqual(bed.model.unreadCount(botId: "helper"), 1)
    }

    func testUnpairingClearsTheSeenIds() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        stream.yield(.backlog([try message(1, bot: nil)]))
        await bed.model.refreshBots()
        await eventually { bed.model.seenChats.eventId(of: "helper") != nil }
        XCTAssertNotNil(bed.model.seenChats.eventId(of: "alfred"))

        bed.model.unpair()

        XCTAssertNil(bed.model.seenChats.eventId(of: "alfred"))
        XCTAssertNil(bed.model.seenChats.eventId(of: "helper"))
    }

    func testSeenChatsAreKeptInTheDefaultsAndNeverGoBack() throws {
        let suite = "SeenChatsTests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let seen = SeenChats(defaults: defaults)
        seen.start("alfred", at: 5)
        seen.start("alfred", at: 9)
        seen.advance("helper", to: 4)
        seen.advance("helper", to: 2)
        XCTAssertEqual(seen.eventId(of: "alfred"), 5)
        XCTAssertEqual(seen.eventId(of: "helper"), 4)

        let reloaded = SeenChats(defaults: defaults)
        XCTAssertEqual(reloaded.eventId(of: "alfred"), 5)
        XCTAssertEqual(reloaded.eventId(of: "helper"), 4)

        reloaded.clear()
        XCTAssertNil(SeenChats(defaults: defaults).eventId(of: "alfred"))
    }

    // MARK: Navigation

    func testTheFirstBotArrivingLeavesThePathAsItIsWhateverIsOnScreen() async throws {
        // On the list.
        let onList = try makeBed()
        onList.model.selectedTab = .chat
        await onList.model.refreshBots()
        XCTAssertEqual(onList.model.chatPath, [])

        // With Alfred's chat pushed and on screen.
        let inChat = try makeBed()
        inChat.model.selectedTab = .chat
        inChat.model.chatPath = [.alfred]
        inChat.model.chatAppeared(nil)
        await inChat.model.refreshBots()
        XCTAssertEqual(inChat.model.chatPath, [.alfred])
        XCTAssertEqual(inChat.model.visibleChat, Bot.alfredId)

        // With Alfred's chat reporting itself while the path is empty: nothing pushes it.
        let stray = try makeBed()
        stray.model.chatAppeared(nil)
        await stray.model.refreshBots()
        XCTAssertEqual(stray.model.chatPath, [])
    }

    func testWithBotsAnAlfredNotificationIsShownUnlessAlfredsChatIsOnScreen() async throws {
        let bed = try makeBed()
        _ = await start(bed)
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "the list is on screen")

        bed.model.chatAppeared("helper")
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "a bot's chat is on screen")

        bed.model.chatDisappeared("helper")
        bed.model.chatAppeared(nil)
        XCTAssertTrue(bed.model.isChatVisible(botId: nil), "Alfred's chat is on screen")
    }

    func testANotificationIsHiddenOnlyForTheChatOnScreen() async throws {
        let bed = try makeBed()
        _ = await start(bed)
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat
        XCTAssertFalse(bed.model.isChatVisible(botId: "helper"), "the list is on screen")

        bed.model.chatAppeared("helper")
        XCTAssertTrue(bed.model.isChatVisible(botId: "helper"), "the bot's own chat is on screen")
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "Alfred's chat is not")
        XCTAssertFalse(bed.model.isChatVisible(botId: "writer"), "another bot's chat is not")

        bed.model.chatDisappeared("helper")
        bed.model.chatAppeared(nil)
        XCTAssertTrue(bed.model.isChatVisible(botId: nil))
        XCTAssertFalse(bed.model.isChatVisible(botId: "helper"))
    }

    func testWithNoBotsAnAlfredNotificationIsHiddenOnlyWhileAlfredsChatIsOnScreen() async throws {
        let bed = try makeBed(withBot: false)
        bed.model.foreground()
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "the list is on screen")

        bed.model.chatPath = [.alfred]
        bed.model.chatAppeared(nil)
        XCTAssertTrue(bed.model.isChatVisible(botId: nil), "Alfred's chat is on screen")

        bed.model.selectedTab = .tasks
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "another tab is")

        bed.model.selectedTab = .chat
        bed.model.chatDisappeared(nil)
        XCTAssertFalse(bed.model.isChatVisible(botId: nil), "the list is on screen again")
    }

    func testATapOnABotsNotificationOpensItsChatAtTheMessage() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        stream.yield(.received(try message(1, bot: "helper", text: "助手说")))
        stream.yield(.received(try message(2, bot: nil, text: "Alfred 说")))
        await eventually { bed.model.chats.lastEventId == 2 }
        bed.model.selectedTab = .tasks

        bed.model.openChat(for: NotificationTarget(eventId: 1, runId: nil, botId: "helper"))

        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [ChatRoute(chatId: "helper")])
        let request = try XCTUnwrap(bed.model.revealRequest)
        XCTAssertEqual(request.chatId, "helper")
        XCTAssertEqual(request.itemId, "m-m1")
    }

    func testATapOnAnAlfredNotificationRevealsInAlfredsChatNotInTheBots() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        stream.yield(.received(try message(1, bot: "helper")))
        stream.yield(.received(try message(2, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 2 }

        bed.model.openChat(for: NotificationTarget(eventId: 2, runId: nil))
        XCTAssertEqual(bed.model.chatPath, [.alfred])
        XCTAssertEqual(bed.model.revealRequest?.chatId, Bot.alfredId)
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m2")

        // A target that names Alfred's chat with a bot's event reveals nothing.
        bed.model.revealHandled(try XCTUnwrap(bed.model.revealRequest))
        bed.model.openChat(for: NotificationTarget(eventId: 1, runId: nil, botId: nil))
        XCTAssertNil(bed.model.revealRequest)
    }

    func testASearchResultOpensItsChatAtItsItemThroughTheSameRequest() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        stream.yield(.received(try message(1, bot: "helper", text: "蓝色的杯子")))
        stream.yield(.received(try message(2, bot: nil, text: "红色的杯子")))
        await eventually { bed.model.chats.lastEventId == 2 }
        bed.model.selectedTab = .tasks

        let results = bed.model.searchChats("杯子")
        XCTAssertEqual(Set(results.map(\.chatId)), [Bot.alfredId, "helper"])
        let helperResult = try XCTUnwrap(results.first { $0.chatId == "helper" })
        let alfredResult = try XCTUnwrap(results.first { $0.chatId == Bot.alfredId })

        bed.model.openChat(for: helperResult)
        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [ChatRoute(chatId: "helper")])
        XCTAssertEqual(bed.model.revealRequest?.chatId, "helper")
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m1")

        bed.model.openChat(for: alfredResult)
        XCTAssertEqual(bed.model.chatPath, [.alfred])
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m2")

        // A message that arrives afterwards is found by the next search.
        stream.yield(.received(try message(3, bot: "helper", text: "又一个杯子")))
        await eventually { bed.model.chats.lastEventId == 3 }
        XCTAssertEqual(bed.model.searchChats("杯子").count, 3)
    }

    func testWithNoBotsATapOnAnAlfredNotificationOpensAlfredsChatOnTheList() async throws {
        let bed = try makeBed(withBot: false)
        _ = await start(bed)
        await bed.model.refreshBots()
        XCTAssertTrue(bed.model.bots.isEmpty)
        bed.model.selectedTab = .tasks

        bed.model.openChat(for: NotificationTarget(eventId: nil, runId: nil))

        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testATapOnAnUnknownBotsNotificationOpensAlfredsChat() async throws {
        let bed = try makeBed()
        _ = await start(bed)
        await bed.model.refreshBots()
        bed.model.selectedTab = .tasks
        bed.model.chatPath = [ChatRoute(chatId: "helper")]

        bed.model.openChat(for: NotificationTarget(eventId: nil, runId: nil, botId: "ghost"))

        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testABotsNotificationIsShownWhileTheAppKnowsNoBots() async throws {
        let bed = try makeBed(withBot: false)
        bed.model.foreground()
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat
        bed.model.chatAppeared(nil)
        XCTAssertTrue(bed.model.isChatVisible(botId: nil), "Alfred's chat is on screen")
        XCTAssertFalse(bed.model.isChatVisible(botId: "helper"), "a bot's notification needs its own chat on screen")
    }

    func testATapBeforeTheBotListArrivesOpensTheBotsChatOnceItIsListed() async throws {
        let bed = try makeBed()
        XCTAssertTrue(bed.model.bots.isEmpty)
        bed.model.selectedTab = .tasks

        bed.model.openChat(for: NotificationTarget(eventId: nil, runId: nil, botId: "helper"))
        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [.alfred], "Alfred's chat for now")

        await bed.model.refreshBots()
        XCTAssertEqual(bed.model.chatPath, [ChatRoute(chatId: "helper")], "the bot's chat once it is listed")

        // Opened once: a later change to the chats does not push it again.
        bed.model.chatPath = [.alfred]
        await bed.model.refreshBots()
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testATapOnAnEventNotReplayedYetRevealsItOnceItArrives() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        stream.yield(.received(try message(1, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 1 }

        bed.model.openChat(for: NotificationTarget(eventId: 2, runId: nil))
        XCTAssertEqual(bed.model.chatPath, [.alfred])
        XCTAssertNil(bed.model.revealRequest, "event 2 is not in the timeline yet")

        stream.yield(.received(try message(2, bot: nil)))
        await eventually { bed.model.revealRequest != nil }
        XCTAssertEqual(bed.model.revealRequest?.chatId, Bot.alfredId)
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m2")

        // Revealed once: a later event does not scroll again.
        let issued = bed.model.revealRequest
        stream.yield(.received(try message(3, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 3 }
        XCTAssertEqual(bed.model.revealRequest, issued)
    }

    func testATapOnABotsEventNotReplayedYetRevealsItInThatBotsChatOnceItArrives() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()

        bed.model.openChat(for: NotificationTarget(eventId: 4, runId: nil, botId: "helper"))
        XCTAssertEqual(bed.model.chatPath, [ChatRoute(chatId: "helper")])
        XCTAssertNil(bed.model.revealRequest)

        stream.yield(.received(try message(3, bot: nil)))
        stream.yield(.received(try message(4, bot: "helper")))
        await eventually { bed.model.revealRequest != nil }
        XCTAssertEqual(bed.model.revealRequest?.chatId, "helper")
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m4")
    }

    func testALaterTapReplacesAPendingReveal() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        stream.yield(.received(try message(1, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 1 }

        bed.model.openChat(for: NotificationTarget(eventId: 5, runId: nil))
        bed.model.openChat(for: NotificationTarget(eventId: 1, runId: nil))
        XCTAssertEqual(bed.model.revealRequest?.itemId, "m-m1")
        bed.model.revealHandled(try XCTUnwrap(bed.model.revealRequest))

        stream.yield(.received(try message(5, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 5 }
        XCTAssertNil(bed.model.revealRequest, "the tap that event 5 answered was replaced")
    }

    func testAPendingRevealIsDroppedWhenItsChatIsNoLongerPushedWhenItArrives() async throws {
        let bed = try makeBed()
        let stream = await start(bed)
        await bed.model.refreshBots()
        bed.model.openChat(for: NotificationTarget(eventId: 6, runId: nil, botId: "helper"))
        bed.model.chatPath = []

        stream.yield(.received(try message(6, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 6 }
        XCTAssertNil(bed.model.revealRequest)
    }

    func testUnpairingDropsAPendingReveal() async throws {
        let bed = try makeBed()
        _ = await start(bed)
        await bed.model.refreshBots()
        bed.model.openChat(for: NotificationTarget(eventId: 7, runId: nil))

        bed.model.unpair()
        await bed.model.pair(with: bed.server.pairingJSON)
        await eventually { bed.streams.opened.count == 2 }
        bed.streams.opened[1].yield(.received(try message(7, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 7 }
        XCTAssertNil(bed.model.revealRequest)
    }

    func testDiscussingAnIdeaWithBotsShowsAlfredsChatWhateverWasPushed() async throws {
        let bed = try makeBed()
        await bed.model.refreshBots()
        bed.model.chatPath = [ChatRoute(chatId: "helper")]
        bed.model.selectedTab = .ideas

        bed.model.discuss(try TestData.idea("aaaaaa", title: "追踪价格", brief: "每周看一次定价页。"))

        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testDiscussingAnIdeaWithNoBotShowsAlfredsChatOnTheList() async throws {
        let bed = try makeBed(withBot: false)
        await bed.model.refreshBots()
        bed.model.selectedTab = .ideas

        bed.model.discuss(try TestData.idea("aaaaaa", title: "追踪价格", brief: "每周看一次定价页。"))

        XCTAssertEqual(bed.model.selectedTab, .chat)
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testAnEventRevealedInAlfredsChatWithNoBotsWaitsForTheChatToBePushed() async throws {
        let bed = try makeBed(withBot: false)
        let stream = await start(bed)
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat

        // The owner is on the list: a reveal that arrives is dropped, Alfred's chat is not what they are in.
        bed.model.openChat(for: NotificationTarget(eventId: 1, runId: nil))
        bed.model.chatPath = []
        stream.yield(.received(try message(1, bot: nil)))
        await eventually { bed.model.chats.lastEventId == 1 }
        XCTAssertNil(bed.model.revealRequest)

        // Pushed, it is revealed.
        bed.model.openChat(for: NotificationTarget(eventId: 2, runId: nil))
        stream.yield(.received(try message(2, bot: nil)))
        await eventually { bed.model.revealRequest != nil }
        XCTAssertEqual(bed.model.revealRequest?.chatId, Bot.alfredId)
    }

    // MARK: The Bots row

    func testTheBotsRowCountsEveryBotsUnreadAndNotAlfreds() async throws {
        let bed = try makeBed(secondBot: true)
        let stream = await start(bed)
        stream.yield(.backlog([try message(1, bot: "helper"), try message(2, bot: nil)]))
        await bed.model.refreshBots()
        await eventually { bed.model.bots.count == 2 && bed.model.seenChats.eventId(of: "writer") != nil }
        XCTAssertEqual(bed.model.botsUnreadCount, 0)

        stream.yield(.received(try message(3, bot: "helper")))
        stream.yield(.received(try message(4, bot: "writer")))
        stream.yield(.received(try message(5, bot: "writer")))
        stream.yield(.received(try message(6, bot: "writer", direction: "in")))
        await eventually { bed.model.chats.lastEventId == 6 }
        XCTAssertEqual(bed.model.unreadCount(botId: nil), 0, "nothing arrived in Alfred's chat")
        XCTAssertEqual(bed.model.botsUnreadCount, 3)
        XCTAssertEqual(
            bed.model.botsUnreadCount, bed.model.bots.map { bed.model.unreadCount(botId: $0.id) }.reduce(0, +))

        // A chat read from the bots' list leaves the sum of the others.
        bed.model.selectedTab = .chat
        bed.model.chatAppeared("writer")
        XCTAssertEqual(bed.model.botsUnreadCount, 1)
        stream.yield(.received(try message(7, bot: "writer")))
        stream.yield(.received(try message(8, bot: "helper")))
        await eventually { bed.model.chats.lastEventId == 8 }
        XCTAssertEqual(bed.model.botsUnreadCount, 2, "writer's reply is seen as it arrives, helper's is not")
        bed.model.chatDisappeared("writer")
        stream.yield(.received(try message(9, bot: "writer")))
        await eventually { bed.model.chats.lastEventId == 9 }
        XCTAssertEqual(bed.model.botsUnreadCount, 3)
    }

    func testTheSumOfBotCountsAndTheEmptyList() {
        XCTAssertEqual(ChatRoute.botsUnread([]), 0)
        XCTAssertEqual(ChatRoute.botsUnread([2, 0, 5]), 7)
    }

    func testTheBotsListIsCutOffFromThePathWhenNoBotIsListed() {
        let helper = ChatRoute(chatId: "helper")
        XCTAssertEqual(ChatRoute.withoutAnEmptyBotsList([.bots, helper], botCount: 0), [])
        XCTAssertEqual(ChatRoute.withoutAnEmptyBotsList([.bots], botCount: 0), [])
        XCTAssertEqual(ChatRoute.withoutAnEmptyBotsList([.alfred], botCount: 0), [.alfred])
        XCTAssertEqual(ChatRoute.withoutAnEmptyBotsList([.bots, helper], botCount: 1), [.bots, helper])
        XCTAssertNotEqual(ChatRoute.bots, ChatRoute(chatId: ""))
        XCTAssertFalse(ChatRoute(chatId: "helper").isBotsList)
    }

    func testTheBotsListOnThePathIsNotAChatOnScreen() async throws {
        let bed = try makeBed()
        _ = await start(bed)
        await bed.model.refreshBots()
        bed.model.selectedTab = .chat
        bed.model.chatPath = [.bots]
        XCTAssertFalse(bed.model.isChatVisible(botId: nil))
        XCTAssertFalse(bed.model.isChatVisible(botId: "helper"))

        // A notification or a search result for a bot's chat replaces the bots' list on the stack: back goes to 对话.
        bed.model.openChat(for: NotificationTarget(eventId: nil, runId: nil, botId: "helper"))
        XCTAssertEqual(bed.model.chatPath, [ChatRoute(chatId: "helper")])
        bed.model.chatPath = [.bots, ChatRoute(chatId: "helper")]
        bed.model.discuss(try TestData.idea("aaaaaa", title: "追踪价格", brief: "每周看一次定价页。"))
        XCTAssertEqual(bed.model.chatPath, [.alfred])
    }

    func testAnEmptiedBotListTakesTheBotsListOffTheStack() async throws {
        // The bots are read after the path was set (a path restored before the list arrives): the list is valid once a bot is there.
        let bed = try makeBed()
        _ = await start(bed)
        bed.model.chatPath = [.bots]
        await bed.model.refreshBots()
        XCTAssertEqual(bed.model.chatPath, [.bots])

        // With no bot listed, any change to the chats drops it.
        let none = try makeBed(withBot: false)
        _ = await start(none)
        none.model.chatPath = [.bots, ChatRoute(chatId: "helper")]
        await none.model.refreshBots()
        XCTAssertEqual(none.model.chatPath, [])
    }
}
