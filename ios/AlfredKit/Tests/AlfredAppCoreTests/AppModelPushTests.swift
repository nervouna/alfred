import AlfredKit
import XCTest

@testable import AlfredAppCore

/// Which app the registered token is for.
@MainActor
final class AppModelPushTests: XCTestCase {
    private let token = Data([0x00, 0xAB, 0xFF, 0x0A])

    private func register(app: PushApp?) async throws -> [String: String]? {
        let server = StubServer { request in
            switch request.url?.path ?? "" {
            case "/api/push": return StubReply(status: 204)
            case "/api/events": return .stream([])
            default: return StubReply(status: 204)
            }
        }
        let model = AppModel(
            store: InMemoryCredentialStore(try server.credentials()),
            session: server.session,
            push: FakePushSystem(),
            pushEnvironment: .development,
            pushApp: app
        )
        defer {
            model.background()
            withExtendedLifetime(server) {}
        }
        await model.registerPushToken(token)
        return server.requests(to: "/api/push").first?.command
    }

    func testAMacModelRegistersItsTokenForTheMacApp() async throws {
        let body = try await register(app: .mac)
        XCTAssertEqual(body, ["token": "00abff0a", "environment": "development", "app": "mac"])
    }

    func testAModelWithoutAnAppSendsNoAppKey() async throws {
        let body = try await register(app: nil)
        XCTAssertEqual(body, ["token": "00abff0a", "environment": "development"])
    }
}
