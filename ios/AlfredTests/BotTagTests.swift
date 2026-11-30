import AlfredKit
import XCTest

@testable import Alfred

/// The tag an item of a bot carries: the bot's name, nil for Alfred's items and for a bot the app has not loaded.
final class BotTagTests: XCTestCase {
    private func bot(_ id: String, name: String) throws -> Bot {
        let json = #"{"id":"\#(id)","name":"\#(name)","description":"d","instructions":"i","model":"haiku","runBudgetUsd":0.5,"tools":[],"createdAt":"2026-11-28T02:00:00.000Z","updatedAt":"2026-11-28T02:00:00.000Z"}"#
        return try JSONDecoder().decode(Bot.self, from: Data(json.utf8))
    }

    func testAnItemWithNoBotIsAlfredsAndHasNoTag() throws {
        let bots = [try bot("helper", name: "助手")]
        XCTAssertNil(BotTag.name(of: nil, in: bots))
    }

    func testAlfredsIdHasNoTagEvenWhenNoBotIsListed() {
        XCTAssertNil(BotTag.name(of: Bot.alfredId, in: []))
    }

    func testAnIdInTheListShowsTheBotsName() throws {
        let bots = [try bot("helper", name: "助手")]
        XCTAssertEqual(BotTag.name(of: "helper", in: bots), "助手")
    }

    func testAnIdNotInTheListShowsNoTagRatherThanTheId() throws {
        let bots = [try bot("helper", name: "助手")]
        XCTAssertNil(BotTag.name(of: "writer", in: bots))
        XCTAssertNil(BotTag.name(of: "writer", in: []))
    }

    func testTwoBotsEachShowTheirOwnName() throws {
        let bots = [try bot("helper", name: "助手"), try bot("writer", name: "写手")]
        XCTAssertEqual(BotTag.name(of: "helper", in: bots), "助手")
        XCTAssertEqual(BotTag.name(of: "writer", in: bots), "写手")
    }
}
