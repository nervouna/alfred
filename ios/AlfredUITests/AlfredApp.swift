import XCTest

/// The Alfred app, set to English first with the `en_CN` locale whatever the simulator's own language is, so that
/// the parts of a combined accessibility label are joined with the same separator on every simulator. Every test
/// builds Alfred with this and launches it; a test that needs other arguments appends them before `launch()`.
func alfredApp() -> XCUIApplication {
    let app = XCUIApplication()
    app.launchArguments += ["-AppleLanguages", "(en-CN,zh-Hans-CN)", "-AppleLocale", "en_CN"]
    return app
}
