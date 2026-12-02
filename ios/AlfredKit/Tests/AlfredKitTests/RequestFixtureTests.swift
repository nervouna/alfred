import AlfredKit
import Foundation
import XCTest

final class RequestFixtureTests: XCTestCase {
    func testPushRegistrationEncodesToItsFixture() throws {
        let file = Fixtures.directory.appending(path: "requests/push-registration.json")
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: String])
        let registration = PushRegistration(token: try XCTUnwrap(fixture["token"]), environment: .development)
        let encoded = try JSONEncoder().encode(registration)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: String])
        XCTAssertEqual(json, fixture)
    }

    func testPushRegistrationsForEachAppEncodeToTheirFixtures() throws {
        for (name, app) in [("mac", PushApp.mac), ("ios", PushApp.ios)] {
            let file = Fixtures.directory.appending(path: "requests/push-registration-\(name).json")
            let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: String])
            XCTAssertEqual(fixture["app"], app.rawValue)
            let registration = PushRegistration(token: try XCTUnwrap(fixture["token"]), environment: .development, app: app)
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(registration)) as? [String: String])
            XCTAssertEqual(json, fixture)
        }
    }
}
