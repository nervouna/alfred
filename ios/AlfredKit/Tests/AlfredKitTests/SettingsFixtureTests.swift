import AlfredKit
import Foundation
import XCTest

final class SettingsFixtureTests: XCTestCase {
    private func decodeEvent(_ name: String) throws -> Event {
        try JSONDecoder().decode(Event.self, from: Data(contentsOf: Fixtures.directory.appending(path: name)))
    }

    private func decodeCommand(_ name: String) throws -> Command {
        try JSONDecoder().decode(Command.self, from: Data(contentsOf: Fixtures.directory.appending(path: name)))
    }

    private func decodeFixture<T: Decodable>(_ type: T.Type, _ name: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(contentsOf: Fixtures.directory.appending(path: name)))
    }

    func testTheSettingsUpdatedEventCarriesTheWholeSettings() throws {
        let event = try decodeEvent("events/settings-updated.json")
        guard case let .settingsUpdated(settings) = event.payload else {
            return XCTFail("expected a settings.updated event, got \(event.payload)")
        }
        XCTAssertEqual(settings.model, .opus)
        XCTAssertEqual(settings.dailyBudgetUsd, 30)
        XCTAssertNil(settings.monthlyBudgetUsd)
        XCTAssertEqual(settings.runBudgetUsd, 10)
        XCTAssertEqual(settings.sessionIdleHours, 4)
        XCTAssertEqual(settings.compactTokens, 100_000)
        XCTAssertEqual(settings.memoryScanMinutes, 60)
        XCTAssertEqual(settings.memoryScanBudgetUsd, 0.1)
        XCTAssertEqual(settings.ideasAt, TimeOfDay(hour: 8, minute: 0))
        XCTAssertEqual(settings.overridden, [.model, .dailyBudgetUsd])
    }

    func testTheMonthlyBudgetEventCarriesTheMonthlyBudget() throws {
        let event = try decodeEvent("events/settings-updated-monthly-budget.json")
        guard case let .settingsUpdated(settings) = event.payload else {
            return XCTFail("expected a settings.updated event, got \(event.payload)")
        }
        XCTAssertEqual(settings.monthlyBudgetUsd, 300)
        XCTAssertEqual(settings.overridden, [.model, .dailyBudgetUsd, .monthlyBudgetUsd])
    }

    func testAnEventFromBeforeTheMonthlyBudgetDecodesWithoutIt() throws {
        let event = try decodeEvent("events/settings-updated.json")
        guard case let .settingsUpdated(settings) = event.payload else {
            return XCTFail("expected a settings.updated event, got \(event.payload)")
        }
        XCTAssertNil(settings.monthlyBudgetUsd)
        XCTAssertEqual(settings.dailyBudgetUsd, 30)
    }

    func testSettingsResultCarriesTheMonthlyBudgetWhenThereIsOne() throws {
        let result = try decodeFixture(SettingsResult.self, "responses/settings-result-monthly-budget.json")
        XCTAssertEqual(result.settings.monthlyBudgetUsd, 300)
        XCTAssertEqual(result.settings.overridden, [.model, .dailyBudgetUsd, .monthlyBudgetUsd, .ideasAt])
        let old = try decodeFixture(SettingsResult.self, "responses/settings-result.json")
        XCTAssertNil(old.settings.monthlyBudgetUsd)
    }

    func testSettingsDetailCarriesTheSpendThisMonthWhenThereIsOne() throws {
        let detail = try decodeFixture(SettingsDetail.self, "responses/settings-detail-monthly-budget.json")
        XCTAssertEqual(detail.spentTodayUsd, 4.82)
        XCTAssertEqual(detail.spentMonthUsd, 61.37)
        XCTAssertEqual(detail.settings.monthlyBudgetUsd, 300)
        let old = try decodeFixture(SettingsDetail.self, "responses/settings-detail.json")
        XCTAssertNil(old.spentMonthUsd)
    }

    func testSettingsDetailCarriesTheTiersModelsOfBothProvidersWhenThereAreSome() throws {
        let detail = try decodeFixture(SettingsDetail.self, "responses/settings-detail-models.json")
        XCTAssertEqual(detail.models?.chat, ProviderModels(provider: "openai", sonnet: "gpt-6.3-astra", opus: "gpt-6.3-astra", haiku: "gpt-6-luna"))
        XCTAssertEqual(detail.models?.tasks, ProviderModels(provider: "deepseek", sonnet: "deepseek-flash", opus: "deepseek-flash", haiku: "deepseek-flash"))
        XCTAssertEqual(detail.models?.chat.modelId(for: .haiku), "gpt-6-luna")
        XCTAssertNil(detail.models?.chat.modelId(for: TaskModel(rawValue: "mystery")))
        let old = try decodeFixture(SettingsDetail.self, "responses/settings-detail.json")
        XCTAssertNil(old.models, "a server that does not send them is older")
    }

    func testAModelsObjectMissingATierDoesNotDecode() throws {
        let data = try Data(contentsOf: Fixtures.directory.appending(path: "invalid/settings-detail-models-missing-tier.json"))
        XCTAssertThrowsError(try JSONDecoder().decode(SettingsDetail.self, from: data))
    }

    func testSettingsResultTurnsTheIdeasTimeOffToNil() throws {
        let result = try decodeFixture(SettingsResult.self, "responses/settings-result.json")
        XCTAssertNil(result.settings.ideasAt)
        XCTAssertEqual(result.settings.overridden, [.model, .dailyBudgetUsd, .ideasAt])
    }

    func testSettingsDetailCarriesTheSpendToday() throws {
        let detail = try decodeFixture(SettingsDetail.self, "responses/settings-detail.json")
        XCTAssertEqual(detail.spentTodayUsd, 4.82)
        XCTAssertEqual(detail.settings.model, .opus)
        XCTAssertNil(detail.settings.ideasAt)
    }

    func testAResponseKeepsAValueBeyondTheCommandsRange() throws {
        let result = try decodeFixture(SettingsResult.self, "responses/settings-result-beyond-ranges.json")
        XCTAssertEqual(result.settings.dailyBudgetUsd, 150)
        XCTAssertEqual(result.settings.overridden, [])
    }

    func testSettingsUpdateCommandsCarryTheirChanges() throws {
        XCTAssertEqual(
            try decodeCommand("commands/settings-update.json"),
            .settingsUpdate(SettingsChanges(model: .opus, dailyBudgetUsd: 30, reset: [.runBudgetUsd]))
        )
        XCTAssertEqual(
            try decodeCommand("commands/settings-update-ideas-off.json"),
            .settingsUpdate(SettingsChanges(ideasAt: .off))
        )
        XCTAssertEqual(
            try decodeCommand("commands/settings-update-reset-all.json"),
            .settingsUpdate(SettingsChanges(reset: [
                .model, .dailyBudgetUsd, .runBudgetUsd, .sessionIdleHours,
                .compactTokens, .memoryScanMinutes, .memoryScanBudgetUsd, .ideasAt, .speechVoice,
            ]))
        )
        XCTAssertEqual(
            try decodeCommand("commands/settings-update-speech-voice.json"),
            .settingsUpdate(SettingsChanges(speechVoice: "Chinese (Mandarin)_Gentleman"))
        )
    }

    func testTheSpeechVoiceIsInTheSettingsOfAnEventAndAResultAndAbsentFromOldOnes() throws {
        let event = try decodeEvent("events/settings-updated-speech-voice.json")
        guard case let .settingsUpdated(settings) = event.payload else {
            return XCTFail("expected a settings.updated event, got \(event.payload)")
        }
        XCTAssertEqual(settings.speechVoice, "Chinese (Mandarin)_Gentleman")
        XCTAssertEqual(settings.overridden, [.model, .dailyBudgetUsd, .monthlyBudgetUsd, .speechVoice])
        let result = try decodeFixture(SettingsResult.self, "responses/settings-result-speech-voice.json")
        XCTAssertEqual(result.settings.speechVoice, "Chinese (Mandarin)_Gentleman")
        // The events and responses of before the key existed still decode, without a voice.
        let old = try decodeEvent("events/settings-updated.json")
        guard case let .settingsUpdated(oldSettings) = old.payload else {
            return XCTFail("expected a settings.updated event, got \(old.payload)")
        }
        XCTAssertNil(oldSettings.speechVoice)
        XCTAssertNil(try decodeFixture(SettingsResult.self, "responses/settings-result.json").settings.speechVoice)
    }

    func testSettingsDetailCarriesTheVoicesTheServerOffersWhenThereAreSome() throws {
        let detail = try decodeFixture(SettingsDetail.self, "responses/settings-detail-speech-voices.json")
        XCTAssertEqual(detail.settings.speechVoice, "Chinese (Mandarin)_Gentleman")
        XCTAssertEqual(detail.speechVoices?.count, 10)
        XCTAssertEqual(detail.speechVoices?.first, ServerSpeechVoice(id: "Chinese (Mandarin)_Radio_Host", label: "电台主持"))
        XCTAssertEqual(detail.speechVoices?.last, ServerSpeechVoice(id: "Chinese (Mandarin)_News_Anchor", label: "新闻主播"))
        XCTAssertNil(try decodeFixture(SettingsDetail.self, "responses/settings-detail.json").speechVoices, "a server that does not send them is older")
    }

    func testAVoiceWithoutALabelDoesNotDecode() throws {
        let data = try Data(contentsOf: Fixtures.directory.appending(path: "invalid/settings-detail-speech-voices-missing-label.json"))
        XCTAssertThrowsError(try JSONDecoder().decode(SettingsDetail.self, from: data))
    }

    func testASpeechVoiceChangeIsEncodedUnderItsKey() throws {
        let set = try json(.settingsUpdate(SettingsChanges(speechVoice: "Chinese (Mandarin)_News_Anchor")))
        XCTAssertEqual(set["speechVoice"] as? String, "Chinese (Mandarin)_News_Anchor")
        XCTAssertNil(try json(.settingsUpdate(SettingsChanges(dailyBudgetUsd: 30)))["speechVoice"])
    }

    func testAMonthlyBudgetChangeIsEncodedUnderItsKey() throws {
        let set = try json(.settingsUpdate(SettingsChanges(monthlyBudgetUsd: 300)))
        XCTAssertEqual(set["monthlyBudgetUsd"] as? Double, 300)
        XCTAssertNil(set["dailyBudgetUsd"])
        let untouched = try json(.settingsUpdate(SettingsChanges(dailyBudgetUsd: 30)))
        XCTAssertNil(untouched["monthlyBudgetUsd"])
    }

    func testAnUntouchedIdeasTimeIsLeftOutAndOffIsNull() throws {
        let untouched = try json(.settingsUpdate(SettingsChanges(dailyBudgetUsd: 30)))
        XCTAssertNil(untouched["ideasAt"])
        XCTAssertEqual(untouched["dailyBudgetUsd"] as? Double, 30)

        let off = try json(.settingsUpdate(SettingsChanges(ideasAt: .off)))
        XCTAssertTrue(off["ideasAt"] is NSNull)

        let time = try json(.settingsUpdate(SettingsChanges(ideasAt: .at(TimeOfDay(hour: 9, minute: 5)))))
        XCTAssertEqual(time["ideasAt"] as? String, "09:05")
    }

    func testAnUnknownSettingKeyDecodesAsItself() throws {
        let text = """
        {"settings":{"model":"sonnet","dailyBudgetUsd":20,"runBudgetUsd":10,"sessionIdleHours":4,"compactTokens":0,"memoryScanMinutes":60,"memoryScanBudgetUsd":0.1,"ideasAt":"08:00","overridden":["temperature"]}}
        """
        let result = try JSONDecoder().decode(SettingsResult.self, from: Data(text.utf8))
        XCTAssertEqual(result.settings.overridden.map(\.rawValue), ["temperature"])
    }

    /// The JSON object a command encodes to.
    private func json(_ command: Command) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
    }
}
