import AppIntents

/// Sends a message to Alfred from Siri, Shortcuts, Spotlight or the Action button, without opening the app. The answer
/// comes as a notification, as always. It runs in the app's process, which the system may start in the background.
struct SendToAlfredIntent: AppIntent {
    static let title: LocalizedStringResource = "发消息给 Alfred"
    static let openAppWhenRun = false
    /// A message starts a run that spends money, and it answers an open question.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "内容", requestValueDialog: "要对 Alfred 说什么？")
    var text: String

    static var parameterSummary: some ParameterSummary {
        Summary("发消息给 Alfred：\(\.$text)")
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        do {
            try await MessageSender(store: AppKeychain.store()).send(text)
        } catch .empty {
            throw $text.needsValueError("要对 Alfred 说什么？")
        } catch {
            throw SendToAlfredError(message: error.message)
        }
        return .result(dialog: "已发给 Alfred")
    }
}

/// An error whose text the system shows.
struct SendToAlfredError: Error, CustomLocalizedStringResourceConvertible {
    let message: String

    var localizedStringResource: LocalizedStringResource {
        LocalizedStringResource(stringLiteral: message)
    }
}

struct AlfredShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SendToAlfredIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Message \(.applicationName)",
            ],
            shortTitle: "Message Alfred",
            systemImageName: "paperplane"
        )
    }
}
