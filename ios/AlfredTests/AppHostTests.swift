import AlfredKit
import XCTest

@testable import Alfred
@testable import AlfredAppCore

/// What a package test cannot reach: the app bundle's Info.plist and the app's own types.
@MainActor
final class AppHostTests: XCTestCase {
    func testMessageTextIsInlineMarkdownThatKeepsItsWhitespace() {
        let text = MessageText.attributed("**粗体** 和 `代码`\n\n  第二段")
        XCTAssertEqual(String(text.characters), "粗体 和 代码\n\n  第二段")
        XCTAssertTrue(text.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        // Block syntax stays as typed.
        XCTAssertEqual(String(MessageText.attributed("# 标题\n- 一").characters), "# 标题\n- 一")
        // Text that is not valid Markdown still shows.
        XCTAssertEqual(String(MessageText.attributed("**未闭合").characters), "**未闭合")
    }

    func testTheKeychainAccessGroupComesFromInfoPlistExceptInTheSimulator() {
        let group = "ABCDE12345.com.example.alfred"
        XCTAssertEqual(AppKeychain.accessGroup(infoValue: group, simulator: false), group)
        XCTAssertNil(AppKeychain.accessGroup(infoValue: group, simulator: true))
        XCTAssertNil(AppKeychain.accessGroup(infoValue: nil, simulator: false))
        XCTAssertNil(AppKeychain.accessGroup(infoValue: "", simulator: false))
        XCTAssertNil(AppKeychain.accessGroup(infoValue: "$(AppIdentifierPrefix)com.example.alfred", simulator: false))
    }

    func testTheBuiltAppCarriesTheKeychainAccessGroupKey() {
        let value = Bundle.main.object(forInfoDictionaryKey: "AlfredKeychainAccessGroup")
        XCTAssertTrue(value is String, "Info.plist has no AlfredKeychainAccessGroup string")
    }

    func testABotsMenuHasNoModels() {
        XCTAssertEqual(ChatCommand.menu(botId: "helper"), [[.new, .resume], [.status, .memory]])
        XCTAssertEqual(ChatCommand.menu(botId: nil), ChatCommand.menu)
        XCTAssertEqual(ChatCommand.menu(botId: "alfred"), ChatCommand.menu)
    }

    func testABotsMonogramColourIsStable() {
        XCTAssertEqual(BotMonogram.hue(of: "helper"), BotMonogram.hue(of: "helper"))
        XCTAssertNotEqual(BotMonogram.hue(of: "helper"), BotMonogram.hue(of: "writer"))
        XCTAssertEqual(BotMonogram.letter(of: "助手"), "助")
        XCTAssertEqual(BotMonogram.letter(of: ""), "?")
    }

    func testTheBuiltAppHasAVersionABuildAndACommit() {
        let text = SettingsPresentation.version(Bundle.main.infoDictionary)
        XCTAssertTrue(text.contains(" · "), "the bundle has no CFBundleVersion or AlfredCommit: \(text)")
        XCTAssertFalse(text.contains("$("), "a build setting was not substituted: \(text)")
    }

    func testTheWordsOfAStatus() throws {
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a"))), "每 60 分钟")
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a", status: "paused", pausedBy: "owner"))), "已暂停")
        XCTAssertEqual(WatcherPresentation.statusLine(try TestData.watcher(TestData.watcherObject("a", status: "paused", pausedBy: "failures"))), "连续失败，已暂停")
    }
}
