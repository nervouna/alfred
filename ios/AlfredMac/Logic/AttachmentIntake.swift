import AlfredAppCore
import Foundation

/// Turns the URLs the owner picked or dropped into the files to attach. What the Mac adds to the shared attachment path
/// (`AppModel.attach`, which copies each file and keeps to `AttachmentLimits`): a folder or a web address is not a file,
/// and a file already in the draft is not added twice. Everything else (the size, the count, an unreadable file) is the
/// shared path's, so the owner reads the same words as on the iPhone.
enum AttachmentIntake {
    /// What to attach, and what was left out and why, each as the sentence the owner reads.
    struct Plan: Equatable {
        var urls: [URL]
        var notices: [String]
    }

    /// A file counts as the same file as one in the draft when its name and size match: the draft holds the app's copies,
    /// not the places they came from.
    static func plan(for urls: [URL], alreadyAttached draft: [Attachment]) -> Plan {
        var plan = Plan(urls: [], notices: [])
        var seen = Set(draft.map { Identity(name: $0.name, size: $0.size) })
        var places = Set<String>()
        for url in urls {
            let name = displayName(of: url)
            guard url.isFileURL else {
                plan.notices.append(AttachmentRefusal.unreadable(name: name).message)
                continue
            }
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey, .fileSizeKey])
            if values?.isDirectory == true {
                plan.notices.append("「\(name)」是文件夹，没有添加")
                continue
            }
            let place = url.resolvingSymlinksInPath().standardizedFileURL.path
            let identity = values?.fileSize.map { Identity(name: url.lastPathComponent, size: Int64($0)) }
            if !places.insert(place).inserted || (identity.map { !seen.insert($0).inserted } ?? false) {
                plan.notices.append("「\(name)」已在附件中，没有重复添加")
                continue
            }
            plan.urls.append(url)
        }
        return plan
    }

    private struct Identity: Hashable {
        let name: String
        let size: Int64
    }

    private static func displayName(of url: URL) -> String {
        let last = url.lastPathComponent
        return last.isEmpty ? url.absoluteString : last
    }
}

extension AppModel {
    /// Attaches the files the owner picked or dropped. What the Mac leaves out and what the shared path refuses are
    /// said together in one `actionFailure`.
    func attachChosen(_ urls: [URL]) async {
        let plan = AttachmentIntake.plan(for: urls, alreadyAttached: draftAttachments)
        actionFailure = nil
        await attach(plan.urls.map(AttachmentInput.file))
        let said = plan.notices + (actionFailure.map { [$0] } ?? [])
        actionFailure = said.isEmpty ? nil : said.joined(separator: "\n")
    }
}
