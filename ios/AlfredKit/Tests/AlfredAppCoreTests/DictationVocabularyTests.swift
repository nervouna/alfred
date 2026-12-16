import AlfredKit
import XCTest

@testable import AlfredAppCore

final class DictationVocabularyTests: XCTestCase {
    private let models = SettingsModels(
        chat: ProviderModels(provider: "deepseek", sonnet: "deepseek-flash", opus: "deepseek-pro", haiku: "deepseek-flash"),
        tasks: ProviderModels(provider: "anthropic", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5")
    )

    func testHoldsTheFixedNamesAndTheBotsNames() {
        let words = DictationVocabulary.words(botNames: ["助手", "Scout"], models: nil)
        XCTAssertTrue(Set(DictationVocabulary.fixed).isSubset(of: words))
        for name in ["Alfred", "Claude", "Opus", "Sonnet", "Haiku", "GPT", "DeepSeek", "MiniMax", "助手", "Scout"] {
            XCTAssertTrue(words.contains(name), name)
        }
    }

    func testHoldsTheModelsTheAppShows() {
        let words = DictationVocabulary.words(botNames: [], models: models)
        XCTAssertTrue(words.contains("DeepSeek Pro"))
        XCTAssertTrue(words.contains("Claude Sonnet 5.5"))
        XCTAssertTrue(words.contains("Anthropic"))
    }

    func testNoWordTwiceWhateverItsCaseOrSpacing() {
        let words = DictationVocabulary.words(botNames: ["alfred", " Scout ", "scout", "deepseek", "", "  "], models: models)
        XCTAssertEqual(Set(words.map { $0.lowercased() }).count, words.count)
        XCTAssertEqual(words.first, "Alfred", "the fixed spelling wins over a bot named alike")
        XCTAssertTrue(words.contains("Scout"))
        XCTAssertFalse(words.contains { $0.isEmpty })
    }

    func testAnEmptyBotListStillGivesTheFixedNames() {
        XCTAssertEqual(DictationVocabulary.words(botNames: [], models: nil), DictationVocabulary.fixed)
    }
}
