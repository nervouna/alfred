import AlfredKit
import Foundation

/// The words dictation is biased toward: proper nouns the recogniser would otherwise hear as homophones or break in
/// two. The list lives here so the words are reviewed in one place; the speech framework documents no limit on it.
public enum DictationVocabulary {
    /// Alfred's own name and the product and model names the app shows.
    public static let fixed = [
        "Alfred", "Claude", "Anthropic", "Opus", "Sonnet", "Haiku",
        "GPT", "OpenAI", "DeepSeek", "MiniMax",
    ]

    /// The fixed names, then the bots' names, then the models the tiers run on and their providers, each once (a word
    /// that differs only in case or surrounding spaces counts as the same).
    public static func words(botNames: [String], models: SettingsModels?) -> [String] {
        var modelWords: [String] = []
        for provider in [models?.chat, models?.tasks].compactMap({ $0 }) {
            modelWords.append(SettingsPresentation.readableModel(provider.provider))
            modelWords += [provider.sonnet, provider.opus, provider.haiku].map(SettingsPresentation.readableModel)
        }
        var seen = Set<String>()
        var result: [String] = []
        for word in fixed + botNames + modelWords {
            let trimmed = word.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed.lowercased()).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }
}
