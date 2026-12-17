import AlfredKit
import XCTest

@testable import AlfredAppCore

final class SettingsPresentationTests: XCTestCase {
    // MARK: Words and units

    func testTheModelsAreNamedAndAnUnknownOneIsItsKey() {
        XCTAssertEqual(SettingsPresentation.modelName(.sonnet), "Sonnet")
        XCTAssertEqual(SettingsPresentation.modelName(.opus), "Opus")
        XCTAssertEqual(SettingsPresentation.modelName(.haiku), "Haiku")
        XCTAssertEqual(SettingsPresentation.modelName(TaskModel(rawValue: "mystery")), "mystery")
    }

    func testAModelIdReadsAsItsName() {
        XCTAssertEqual(SettingsPresentation.readableModel("claude-sonnet-5-5"), "Claude Sonnet 5.5")
        XCTAssertEqual(SettingsPresentation.readableModel("claude-haiku-5-5"), "Claude Haiku 5.5")
        XCTAssertEqual(SettingsPresentation.readableModel("deepseek-flash"), "DeepSeek Flash")
        XCTAssertEqual(SettingsPresentation.readableModel("gpt-6.3-astra"), "GPT-6.3 Astra")
        XCTAssertEqual(SettingsPresentation.readableModel("gpt-6-luna"), "GPT-6 Luna")
        XCTAssertEqual(SettingsPresentation.readableModel("mystery"), "Mystery")
    }

    func testTiersOnDifferentModelsAreLabelledByTheModelAndOnTheSameOneAlsoByTheTier() {
        let tiers: [TaskModel] = [.sonnet, .opus, .haiku]
        let anthropic = ProviderModels(provider: "anthropic", sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5", haiku: "claude-haiku-5-5")
        XCTAssertEqual(
            SettingsPresentation.modelLabels(for: tiers, in: anthropic, fallback: SettingsPresentation.modelName),
            [.sonnet: "Claude Sonnet 5.5", .opus: "Claude Opus 5.5", .haiku: "Claude Haiku 5.5"]
        )
        let openai = ProviderModels(provider: "openai", sonnet: "gpt-6.3-astra", opus: "gpt-6.3-astra", haiku: "gpt-6-luna")
        XCTAssertEqual(
            SettingsPresentation.modelLabels(for: tiers, in: openai, fallback: SettingsPresentation.modelName),
            [.sonnet: "GPT-6.3 Astra · Sonnet", .opus: "GPT-6.3 Astra · Opus", .haiku: "GPT-6 Luna"]
        )
        let deepseek = ProviderModels(provider: "deepseek", sonnet: "deepseek-flash", opus: "deepseek-flash", haiku: "deepseek-flash")
        XCTAssertEqual(
            SettingsPresentation.modelLabels(for: tiers, in: deepseek, fallback: SettingsPresentation.modelName),
            [.sonnet: "DeepSeek Flash · Sonnet", .opus: "DeepSeek Flash · Opus", .haiku: "DeepSeek Flash · Haiku"]
        )
    }

    func testWithoutModelsTheLabelsAreTheFallbacks() {
        let tiers: [TaskModel] = [.sonnet, .opus, .haiku]
        XCTAssertEqual(
            SettingsPresentation.modelLabels(for: tiers, in: nil, fallback: SettingsPresentation.modelName),
            [.sonnet: "Sonnet", .opus: "Opus", .haiku: "Haiku"]
        )
        XCTAssertEqual(SettingsPresentation.modelLabels(for: tiers, in: nil, fallback: \.rawValue)[.haiku], "haiku")
    }

    func testCapsHaveTwoDecimalsAndSpendHasMoreUnderADollar() {
        XCTAssertEqual(SettingsPresentation.cap(20), "$20.00")
        XCTAssertEqual(SettingsPresentation.cap(0.1), "$0.10")
        XCTAssertEqual(SettingsPresentation.spent(0), "$0.000")
        XCTAssertEqual(SettingsPresentation.spent(0.4237), "$0.424")
        XCTAssertEqual(SettingsPresentation.spent(12.5), "$12.50")
    }

    func testIdleHoursAreOffAtZero() {
        XCTAssertEqual(SettingsPresentation.idleHours(0), "关")
        XCTAssertEqual(SettingsPresentation.idleHours(4), "4 小时")
        XCTAssertEqual(SettingsPresentation.idleHours(1.5), "1.5 小时")
        XCTAssertEqual(SettingsPresentation.idleHours(168), "168 小时")
    }

    func testTheScanIntervalIsOffAtZeroAndInHoursWhenWhole() {
        XCTAssertEqual(SettingsPresentation.scanInterval(0), "关")
        XCTAssertEqual(SettingsPresentation.scanInterval(15), "15 分钟")
        XCTAssertEqual(SettingsPresentation.scanInterval(60), "1 小时")
        XCTAssertEqual(SettingsPresentation.scanInterval(90), "90 分钟")
        XCTAssertEqual(SettingsPresentation.scanInterval(1440), "24 小时")
    }

    func testTheCompactionSizeIsInThousandsOrAuto() {
        XCTAssertEqual(SettingsPresentation.compactTokens(100_000), "100k")
        XCTAssertEqual(SettingsPresentation.compactTokens(200_000), "200k")
        XCTAssertEqual(SettingsPresentation.compactTokens(150_000), "150k")
        XCTAssertEqual(SettingsPresentation.compactTokens(0), "自动")
        XCTAssertEqual(SettingsPresentation.compactTokens(123_456), "123456", "a size that is not a whole thousand is shown as it is")
    }

    // MARK: Tiers

    func testTheCompactionEntriesAreTheThreeTheAppSends() {
        XCTAssertEqual(SettingsPresentation.compactTokensChoices(current: 100_000), [100_000, 200_000, 0])
        XCTAssertEqual(SettingsPresentation.compactTokensChoices(current: nil), [100_000, 200_000, 0])
    }

    func testADeploymentsSizeIsPutAmongThem() {
        XCTAssertEqual(SettingsPresentation.compactTokensChoices(current: 150_000), [100_000, 150_000, 200_000, 0])
        XCTAssertEqual(SettingsPresentation.compactTokensChoices(current: 20_000).map(SettingsPresentation.compactTokens), ["20k", "100k", "200k", "自动"])
    }

    func testTheModelsOfferedAreTheThreeAndTheCurrentOneIfItIsAnother() {
        XCTAssertEqual(SettingsPresentation.modelChoices(current: nil), [.sonnet, .opus, .haiku])
        XCTAssertEqual(SettingsPresentation.modelChoices(current: .haiku), [.sonnet, .opus, .haiku])
        XCTAssertEqual(SettingsPresentation.modelChoices(current: TaskModel(rawValue: "x")), [.sonnet, .opus, .haiku, TaskModel(rawValue: "x")])
    }

    func testEverySettingIsAKeyOnceInTheContractsOrder() {
        XCTAssertEqual(
            SettingsPresentation.keys.map(\.rawValue),
            ["model", "dailyBudgetUsd", "monthlyBudgetUsd", "runBudgetUsd", "sessionIdleHours", "compactTokens", "memoryScanMinutes", "memoryScanBudgetUsd", "ideasAt", "speechVoice"]
        )
    }

    // MARK: Ranges

    func testTheStepperRangesAreTheContractsWriteRanges() {
        XCTAssertEqual(SettingsPresentation.dailyBudget.bounds, 1...100)
        XCTAssertEqual(SettingsPresentation.monthlyBudget.bounds, 1...1000, "MAX_MONTHLY_BUDGET_USD in src/api/schema.ts")
        XCTAssertEqual(SettingsPresentation.runBudget.bounds, 1...20)
        XCTAssertEqual(SettingsPresentation.sessionIdleHours.bounds, 0...168)
        XCTAssertEqual(SettingsPresentation.memoryScanMinutes.bounds, 0...1440)
        XCTAssertGreaterThan(SettingsPresentation.memoryScanBudget.bounds.lowerBound, 0, "the scan budget is above 0")
        XCTAssertEqual(SettingsPresentation.memoryScanBudget.bounds.upperBound, 1)
    }

    func testAValueIsBroughtIntoItsRange() {
        XCTAssertEqual(SettingsPresentation.dailyBudget.normalized(150), 100, "a deployment may set more than the app writes")
        XCTAssertEqual(SettingsPresentation.dailyBudget.normalized(-5), 1)
        XCTAssertEqual(SettingsPresentation.monthlyBudget.normalized(1500), 1000)
        XCTAssertEqual(SettingsPresentation.monthlyBudget.normalized(0), 1)
        XCTAssertEqual(SettingsPresentation.monthlyBudget.normalized(200 + SettingsPresentation.monthlyBudget.step), 250)
        XCTAssertEqual(SettingsPresentation.sessionIdleHours.normalized(-1), 0)
        XCTAssertEqual(SettingsPresentation.memoryScanBudget.normalized(0), 0.05)
        XCTAssertEqual(SettingsPresentation.memoryScanBudget.normalized(1.2), 1)
    }

    func testAddingAStepLeavesNoFloatingPointDust() {
        let range = SettingsPresentation.memoryScanBudget
        XCTAssertEqual(range.normalized(0.1 + range.step), 0.15)
        XCTAssertEqual(range.normalized(0.15 + range.step), 0.2)
        XCTAssertEqual(SettingsPresentation.dailyBudget.normalized(7.5 + 5), 12.5, "an odd value from the deployment keeps its fraction")
    }

    // MARK: Typed amounts

    private let dot = Locale(identifier: "en_US")
    private let comma = Locale(identifier: "de_DE")

    func testATypedAmountIsParsedAndRoundedToCents() {
        let daily = SettingsPresentation.dailyBudget
        XCTAssertEqual(daily.entry("3", locale: dot), .amount(3))
        XCTAssertEqual(daily.entry("3.5", locale: dot), .amount(3.5))
        XCTAssertEqual(daily.entry("  3.5 ", locale: dot), .amount(3.5), "the spaces around it are not part of it")
        XCTAssertEqual(daily.entry("3.456", locale: dot), .amount(3.46))
        XCTAssertEqual(daily.entry("3.", locale: dot), .amount(3))
        XCTAssertEqual(daily.entry(".5", locale: dot), .refused("须在 $1.00 到 $100.00 之间"), "0.5 is read as 0.5 and is below the range")
    }

    func testACommaIsTheDecimalMarkOnALocaleThatHasOne() {
        let daily = SettingsPresentation.dailyBudget
        XCTAssertEqual(daily.entry("3,5", locale: comma), .amount(3.5))
        XCTAssertEqual(daily.entry("3.5", locale: comma), .amount(3.5), "a hardware keyboard types a point")
        XCTAssertEqual(daily.entry("3,5", locale: dot), .amount(3.5), "the other mark is taken when the locale's own is not there")
        let notANumber = AmountEntry.refused("请输入 $1.00 到 $100.00 之间的数字")
        XCTAssertEqual(daily.entry("3,5.5", locale: dot), notANumber, "two marks are no amount")
        XCTAssertEqual(daily.entry("1,000", locale: dot), notANumber, "a grouped thousand is not read as 1")
    }

    func testWhatIsNotAnAmountIsRefusedWithTheRange() {
        let daily = SettingsPresentation.dailyBudget
        for text in ["", "  ", "abc", "3a", "-3", "+3", "1e2", "inf", "nan", "3.5.5", ",", "$3", "٣"] {
            XCTAssertEqual(daily.entry(text, locale: dot), .refused("请输入 $1.00 到 $100.00 之间的数字"), "\(text)")
        }
    }

    func testTheRangeIsCheckedAfterRoundingAndIsInclusive() {
        let daily = SettingsPresentation.dailyBudget
        let refused = AmountEntry.refused("须在 $1.00 到 $100.00 之间")
        XCTAssertEqual(daily.entry("0.99", locale: dot), refused)
        XCTAssertEqual(daily.entry("101", locale: dot), refused)
        XCTAssertEqual(daily.entry("0", locale: dot), refused)
        XCTAssertEqual(daily.entry("1", locale: dot), .amount(1))
        XCTAssertEqual(daily.entry("100", locale: dot), .amount(100))
        XCTAssertEqual(daily.entry("100.004", locale: dot), .amount(100), "it rounds to the cent first")
        XCTAssertEqual(daily.entry("0.996", locale: dot), .amount(1))
        XCTAssertEqual(daily.entry("100.01", locale: dot), refused)
        let monthly = SettingsPresentation.monthlyBudget
        XCTAssertEqual(monthly.entry("40", locale: dot), .amount(40))
        XCTAssertEqual(monthly.entry("1000", locale: dot), .amount(1000))
        XCTAssertEqual(monthly.entry("1001", locale: dot), .refused("须在 $1.00 到 $1000.00 之间"))
    }

    func testTheTextAnEditStartsFromIsThePlainNumberInTheLocale() {
        XCTAssertEqual(SettingsPresentation.dailyBudget.editText(3, locale: dot), "3")
        XCTAssertEqual(SettingsPresentation.dailyBudget.editText(3.5, locale: dot), "3.5")
        XCTAssertEqual(SettingsPresentation.dailyBudget.editText(3.5, locale: comma), "3,5")
        XCTAssertEqual(SettingsPresentation.dailyBudget.editText(1000, locale: dot), "1000", "no grouping")
        XCTAssertEqual(SettingsPresentation.dailyBudget.entry(SettingsPresentation.dailyBudget.editText(12.34, locale: comma), locale: comma), .amount(12.34))
        let arabic = Locale(identifier: "ar_EG")
        XCTAssertEqual(SettingsPresentation.dailyBudget.entry(SettingsPresentation.dailyBudget.editText(3.5, locale: arabic), locale: arabic), .amount(3.5), "a locale whose mark is neither . nor , reads back its own edit text")
        XCTAssertEqual(SettingsPresentation.dailyBudget.entry("3.5", locale: arabic), .amount(3.5))
    }

    func testEveryStepStaysInsideItsRange() {
        for range in [
            SettingsPresentation.dailyBudget, SettingsPresentation.monthlyBudget, SettingsPresentation.runBudget, SettingsPresentation.sessionIdleHours,
            SettingsPresentation.memoryScanMinutes, SettingsPresentation.memoryScanBudget,
        ] {
            XCTAssertGreaterThan(range.step, 0)
            XCTAssertLessThan(range.step, range.bounds.upperBound - range.bounds.lowerBound)
        }
    }

    // MARK: Notifications

    func testTheNotificationStateReadsAsTheOwnerWouldSayIt() {
        XCTAssertEqual(SettingsPresentation.authorizationLabel(.allowed), "已开启")
        XCTAssertEqual(SettingsPresentation.authorizationLabel(.denied), "已关闭")
        XCTAssertEqual(SettingsPresentation.authorizationLabel(.notDetermined), "未询问")
        XCTAssertEqual(SettingsPresentation.authorizationLabel(nil), "—", "the system has not answered yet")
    }

    // MARK: Time of day

    func testATimeOfDayRoundTripsThroughThePicker() {
        for (hour, minute) in [(0, 0), (8, 0), (9, 5), (12, 30), (23, 59)] {
            let time = TimeOfDay(hour: hour, minute: minute)
            XCTAssertEqual(SettingsPresentation.time(of: SettingsPresentation.date(for: time)), time)
        }
    }

    func testATimeOfDayDoesNotDependOnThePhonesZone() {
        let saved = NSTimeZone.default
        defer { NSTimeZone.default = saved }
        for name in ["Asia/Taipei", "America/New_York", "Pacific/Auckland"] {
            NSTimeZone.default = TimeZone(identifier: name) ?? .gmt
            let time = TimeOfDay(hour: 2, minute: 30)
            XCTAssertEqual(SettingsPresentation.time(of: SettingsPresentation.date(for: time)), time, name)
        }
    }

    func testATimeIsWrittenAsTheContractHasIt() {
        XCTAssertEqual(SettingsPresentation.timeText(TimeOfDay(hour: 8, minute: 0)), "08:00")
        XCTAssertEqual(SettingsPresentation.timeText(TimeOfDay(hour: 21, minute: 5)), "21:05")
        XCTAssertEqual(SettingsPresentation.defaultIdeasAt, TimeOfDay(hour: 8, minute: 0))
    }

    // MARK: The device and the app

    func testTheServerIsShownAsItsHost() throws {
        XCTAssertEqual(SettingsPresentation.serverHost(try XCTUnwrap(URL(string: "https://alfred.example.com"))), "alfred.example.com")
        XCTAssertEqual(SettingsPresentation.serverHost(try XCTUnwrap(URL(string: "http://127.0.0.1:8787"))), "127.0.0.1")
        XCTAssertEqual(SettingsPresentation.serverHost(try XCTUnwrap(URL(string: "https://alfred.example.com/base/path"))), "alfred.example.com")
    }

    func testTheVersionLineHasTheVersionTheBuildAndTheCommit() {
        let info = ["CFBundleShortVersionString": "1.2", "CFBundleVersion": "412", "AlfredCommit": "c86573c"]
        XCTAssertEqual(SettingsPresentation.version(info), "版本 1.2 (412 · c86573c)")
        XCTAssertEqual(SettingsPresentation.version(info.merging(["AlfredCommit": "dev"]) { $1 }), "版本 1.2 (412 · dev)")
        XCTAssertEqual(SettingsPresentation.version(["CFBundleShortVersionString": "1.2", "CFBundleVersion": "34"]), "版本 1.2 (34)")
        XCTAssertEqual(SettingsPresentation.version(["CFBundleShortVersionString": "1.2", "AlfredCommit": "c86573c"]), "版本 1.2 (c86573c)")
        XCTAssertEqual(SettingsPresentation.version(["CFBundleShortVersionString": "1.2"]), "版本 1.2")
        XCTAssertEqual(SettingsPresentation.version(["CFBundleVersion": "34", "AlfredCommit": "c86573c"]), "版本 (34 · c86573c)")
        XCTAssertEqual(SettingsPresentation.version([:]), "版本 —")
        XCTAssertEqual(SettingsPresentation.version(nil), "版本 —")
    }

    // MARK: Failures

    func testASaveFailureSaysWhyWithTheServersWords() {
        XCTAssertEqual(
            SettingsPresentation.saveFailure(AlfredError.http(status: 400, message: "dailyBudgetUsd 超出范围")),
            "设置没有保存：dailyBudgetUsd 超出范围"
        )
        XCTAssertEqual(SettingsPresentation.saveFailure(AlfredError.http(status: 503, message: nil)), "设置没有保存：服务器返回 503")
        XCTAssertEqual(SettingsPresentation.saveFailure(AlfredError.unauthorized), "设置没有保存：这台设备已被撤销，请重新配对")
    }
}
