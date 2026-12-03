import AlfredKit
import XCTest

@testable import Alfred

/// What the intent's sending does, up to the requests it makes. The intent itself is thin over `MessageSender`, and
/// Siri, Shortcuts and the Action button are tried on the phone.
final class SendToAlfredTests: XCTestCase {
    /// A sender on a fake Alfred whose command endpoint answers with `commands` in turn.
    private func makeBed(
        paired: Bool = true,
        commands: [StubReply] = [StubReply(status: 202)]
    ) throws -> (sender: MessageSender, server: StubServer, ids: Ids) {
        let script = ReplyScript(commands)
        let server = StubServer { request in
            request.url?.path == "/api/commands" ? script.next() : StubReply(status: 404)
        }
        let ids = Ids()
        let sender = MessageSender(
            store: InMemoryCredentialStore(paired ? try server.credentials() : nil),
            session: server.session,
            makeClientId: { ids.next() }
        )
        addTeardownBlock { withExtendedLifetime(server) {} }
        return (sender, server, ids)
    }

    final class Ids: @unchecked Sendable {
        private(set) var made = 0
        func next() -> String {
            made += 1
            return "c-intent-\(made)"
        }
    }

    private func commands(_ server: StubServer) -> [LoggedRequest] {
        server.requests(to: "/api/commands")
    }

    private func failure(of sender: MessageSender, _ text: String) async -> MessageSender.Failure? {
        do {
            try await sender.send(text)
            return nil
        } catch {
            return error
        }
    }

    // MARK: The command

    func testTheMessageIsAnOrdinaryMessageSendToAlfred() async throws {
        let (sender, server, _) = try makeBed()
        try await sender.send("明天提醒我带伞")
        XCTAssertEqual(commands(server).count, 1)
        let sent = try XCTUnwrap(commands(server).first?.chatCommand)
        XCTAssertEqual(sent["type"] as? String, "message.send")
        XCTAssertEqual(sent["clientId"] as? String, "c-intent-1")
        XCTAssertEqual(sent["text"] as? String, "明天提醒我带伞")
        XCTAssertNil(sent["files"])
        XCTAssertNil(sent["botId"])
    }

    func testTheCredentialsGoWithTheRequest() async throws {
        let (sender, server, _) = try makeBed()
        try await sender.send("你好")
        let request = try XCTUnwrap(commands(server).first).request
        XCTAssertEqual(request.httpMethod, "POST")
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer EXAMPLE-DEVICE-TOKEN-NOT-REAL-0123456789abc")
        XCTAssertEqual(request.value(forHTTPHeaderField: "CF-Access-Client-Id"), "example-service-token.access")
    }

    // MARK: The text

    func testTheTextIsTrimmed() async throws {
        let (sender, server, _) = try makeBed()
        try await sender.send("  \n 你好 Alfred \t\n")
        XCTAssertEqual(commands(server).first?.chatCommand?["text"] as? String, "你好 Alfred")
    }

    func testAnEmptyOrBlankTextAsksAgainAndSendsNothing() async throws {
        let (sender, server, ids) = try makeBed()
        for text in ["", "   ", " \n\t "] {
            let reason = await failure(of: sender, text)
            XCTAssertEqual(reason, .empty)
        }
        XCTAssertTrue(server.log.isEmpty)
        XCTAssertEqual(ids.made, 0)
    }

    func testATextAtTheLimitIsSentAndOneOverIsRefusedBeforeAnything() async throws {
        let (sender, server, _) = try makeBed()
        try await sender.send(String(repeating: "字", count: 20_000))
        XCTAssertEqual(commands(server).count, 1)

        let reason = await failure(of: sender, String(repeating: "字", count: 20_001))
        XCTAssertEqual(reason, .tooLong(20_001))
        XCTAssertTrue(reason?.message.contains("20,000") == true)
        XCTAssertEqual(commands(server).count, 1, "the refused one is not sent")
    }

    func testTheLimitCountsCodePointsNotCharacters() async throws {
        let (sender, server, _) = try makeBed()
        // 10,001 flags are 10,001 characters but 20,002 code points.
        let flags = String(repeating: "🇨🇳", count: 10_001)
        XCTAssertEqual(flags.count, 10_001)
        let reason = await failure(of: sender, flags)
        XCTAssertEqual(reason, .tooLong(20_002))
        XCTAssertTrue(server.log.isEmpty)

        try await sender.send(String(repeating: "🇨🇳", count: 10_000))
        XCTAssertEqual(commands(server).count, 1)
    }

    // MARK: A lost answer

    func testALostAnswerIsTriedOnceMoreWithTheSameClientId() async throws {
        let (sender, server, ids) = try makeBed(commands: [StubReply(failure: .networkConnectionLost), StubReply(status: 202)])
        try await sender.send("你好")
        let sent = commands(server)
        XCTAssertEqual(sent.count, 2)
        XCTAssertEqual(sent.map { $0.chatCommand?["clientId"] as? String }, ["c-intent-1", "c-intent-1"])
        XCTAssertEqual(sent[0].chatCommand as NSDictionary?, sent[1].chatCommand as NSDictionary?, "the same message both times")
        XCTAssertEqual(ids.made, 1, "one id for the whole attempt")
    }

    func testATimeoutIsTriedOnceMoreToo() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(failure: .timedOut), StubReply(status: 200)])
        try await sender.send("你好")
        XCTAssertEqual(commands(server).count, 2)
    }

    func testASecondLostAnswerIsAnErrorAndThereIsNoThirdRequest() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(failure: .timedOut), StubReply(failure: .networkConnectionLost)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 2)
        let message = try XCTUnwrap(reason?.message)
        XCTAssertTrue(message.hasPrefix("无法连接服务器"), message)
    }

    func testEachRequestEndsAfterTenSecondsAtMost() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(failure: .timedOut), StubReply(status: 202)])
        try await sender.send("你好")
        let limits = commands(server).map(\.request.timeoutInterval)
        XCTAssertEqual(limits, [10, 10])
    }

    func testAConnectionThatCannotBeMadeIsNotTriedAgain() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(failure: .notConnectedToInternet), StubReply(status: 202)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 1)
        XCTAssertTrue(reason?.message.hasPrefix("无法连接服务器") == true)
    }

    // MARK: Refusals

    func testARefusalIsNotTriedAgainAndSaysWhatTheServerSaid() async throws {
        let body = Data(#"{"error":"Alfred 今天的预算用完了"}"#.utf8)
        let (sender, server, _) = try makeBed(commands: [StubReply(status: 429, chunks: [body]), StubReply(status: 202)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 1)
        XCTAssertEqual(reason?.message, "Alfred 今天的预算用完了")
    }

    func test401IsARevokedDeviceAndNotTriedAgain() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(status: 401), StubReply(status: 202)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 1)
        XCTAssertEqual(reason?.message, "这台设备已被撤销，请在 Alfred 里重新配对")
    }

    func test403IsAccessAndNotTriedAgain() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(status: 403), StubReply(status: 202)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 1)
        XCTAssertEqual(reason?.message, "Cloudflare Access 拒绝了请求")
    }

    func testAServerErrorWithoutATextNamesTheStatus() async throws {
        let (sender, server, _) = try makeBed(commands: [StubReply(status: 500, chunks: [Data("oops".utf8)]), StubReply(status: 202)])
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(commands(server).count, 1)
        XCTAssertEqual(reason?.message, "服务器返回了意外的状态 500")
    }

    @MainActor
    func testTheShareSheetKeepsItsWords() {
        let errors: [any Error] = [AlfredError.unauthorized, AlfredError.forbidden, AlfredError.http(status: 500, message: nil), AlfredError.http(status: 400, message: "太长")]
        for error in errors {
            XCTAssertEqual(SendFailureWords.message(for: error), ShareModel.message(for: error))
        }
        XCTAssertEqual(ShareModel.message(for: ShareError.unsupported), "只能分享网页、PDF 或图片")
        XCTAssertEqual(ShareModel.message(for: ShareError.tooLarge(name: "a.pdf")), "「a.pdf」超过 50 MB，无法发送")
        XCTAssertEqual(ShareModel.message(for: AlfredError.http(status: 400, message: "太长")), "太长")
    }

    // MARK: No credentials

    func testWithoutCredentialsItAsksForPairingAndSendsNothing() async throws {
        let (sender, server, ids) = try makeBed(paired: false)
        let reason = await failure(of: sender, "你好")
        XCTAssertEqual(reason, .notPaired)
        XCTAssertEqual(reason?.message, "请先在 Alfred 里完成配对")
        XCTAssertTrue(server.log.isEmpty)
        XCTAssertEqual(ids.made, 0)
    }

    // MARK: The intent

    func testTheIntentRunsInTheBackgroundAndNeedsAnUnlockedDevice() {
        XCTAssertFalse(SendToAlfredIntent.openAppWhenRun)
        XCTAssertEqual(SendToAlfredIntent.authenticationPolicy, .requiresAuthentication)
    }
}
