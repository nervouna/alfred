/// What the app sends to register its APNs device token with Alfred.
public struct PushRegistration: Encodable, Hashable, Sendable {
    /// The device token as lowercase hex.
    public let token: String
    public let environment: PushEnvironment
    /// Which app the token is for; nil is left out of the body, and Alfred reads that as the iPhone app.
    public let app: PushApp?

    public init(token: String, environment: PushEnvironment, app: PushApp? = nil) {
        self.token = token
        self.environment = environment
        self.app = app
    }
}
