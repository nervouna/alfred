import AlfredKit
import Foundation

/// What the owner reads when sending a message to Alfred fails, for everything that sends one from outside the app's
/// scenes: the Share Extension's sheet and the app's intents. The app and the extension both compile this folder.
enum SendFailureWords {
    static func message(for error: any Error) -> String {
        switch error {
        case let error as ShareError: error.message
        case AlfredError.unauthorized: "这台设备已被撤销，请在 Alfred 里重新配对"
        case AlfredError.forbidden: "Cloudflare Access 拒绝了请求"
        case let AlfredError.http(status, message): message ?? "服务器返回了意外的状态 \(status)"
        case let error as URLError: "无法连接服务器：\(error.localizedDescription)"
        default: "发送失败：\(error.localizedDescription)"
        }
    }
}
