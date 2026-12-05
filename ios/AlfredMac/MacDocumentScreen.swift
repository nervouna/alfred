import AlfredAppCore
import AlfredKit
import AppKit
import PDFKit
import SwiftUI

/// One document, as its current version: the file in the viewer of its kind. A document that no catalog entry names
/// (opened from a run before the list loaded) is looked for when the screen appears.
struct MacDocumentScreen: View {
    let documentId: String
    @Environment(AppModel.self) private var model

    var body: some View {
        Group {
            if let document = model.documentCatalog.document(id: documentId) {
                // The version keys the download: a new version at the same path is fetched, not the old file kept.
                MacFileScreen(path: document.path, version: document.version, title: document.title, documentId: documentId)
            } else if let known = model.fileCache?.lastKnown(documentId: documentId) {
                // The catalog has not got the document yet: open on the file it was last known at.
                MacFileScreen(path: known.path, version: known.version, documentId: documentId)
            } else if model.documentCatalog.hasLoaded {
                ContentUnavailableView("找不到这个文档", systemImage: "doc.questionmark")
            } else if let failure = model.documentFailure {
                ContentUnavailableView {
                    Label("无法载入文档", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure)
                        .accessibilityIdentifier("document.failure")
                } actions: {
                    Button("重试") {
                        Task { await model.refreshDocuments() }
                    }
                    .accessibilityIdentifier("document.retry")
                }
            } else {
                ProgressView()
            }
        }
        .task { await model.refreshDocuments() }
    }
}

/// A screen that downloads a workspace file and shows it in the viewer its extension picks. A failed download shows its
/// reason and a retry.
struct MacFileScreen: View {
    let path: String
    /// The version to show; `nil` is the file as it is now.
    var version: String?
    var title: String?
    /// The document the file is the current version of, so the cache can open on it next time.
    var documentId: String?
    @Environment(AppModel.self) private var model
    @State private var download = FileDownload()

    var body: some View {
        content
            .task(id: FileDownload.Key(path: path, version: version)) {
                await download.ensureLoaded(path: path, version: version, using: model.client, cache: model.fileCache)
            }
            .task(id: download.shownVersion) {
                if let documentId, let version, download.shownVersion == version {
                    model.fileCache?.recordCurrent(documentId: documentId, path: path, version: version)
                }
            }
            .navigationTitle(title ?? DocumentPresentation.name(of: path))
    }

    @ViewBuilder
    private var content: some View {
        switch download.state {
        case .loading:
            ProgressView()
        case let .failed(reason):
            ContentUnavailableView {
                Label("无法打开文件", systemImage: "exclamationmark.triangle")
            } description: {
                Text(reason)
                    .accessibilityIdentifier("viewer.failure")
            } actions: {
                Button("重试") {
                    Task { await download.load(path: path, version: version, using: model.client, cache: model.fileCache) }
                }
                .accessibilityIdentifier("viewer.retry")
            }
        case let .loaded(url):
            MacFileContent(url: url, kind: FileViewerKind(path: path))
                // A reloaded file is a new screen: nothing of the one before it stays.
                .id(FileViewerKind(path: path) == .markdown ? AnyHashable(download.generation) : AnyHashable(url))
        }
    }
}

/// The viewer for a downloaded file: Markdown, PDF and images in place; text, and HTML and SVG reports, as plain text.
/// Nothing is handed to another app or to Launch Services: a file the agent wrote (a `.terminal`, an `.app`, a script)
/// would run outside every boundary Alfred keeps, so the rest is not opened at all.
private struct MacFileContent: View {
    let url: URL
    let kind: FileViewerKind

    var body: some View {
        switch kind {
        case .markdown:
            MacMarkdownFile(url: url)
        case .pdf:
            MacPDFView(url: url)
                .accessibilityIdentifier("viewer.pdf")
        case .image:
            MacImageFile(url: url)
        case .text, .report:
            MacTextFile(url: url)
        case .quickLook:
            MacUnshownFile(url: url)
        }
    }
}

/// How much of a Markdown file the viewer reads: the start of a larger one.
private let markdownLimit = 1024 * 1024

private struct MacMarkdownFile: View {
    let url: URL
    @State private var blocks: [MarkdownBlock]?
    @State private var failure: String?

    var body: some View {
        Group {
            if let blocks {
                ScrollView {
                    MessageMarkdown(blocks: blocks, palette: .alfred)
                        .textSelection(.enabled)
                        .frame(maxWidth: 760, alignment: .leading)
                        .padding(24)
                        .frame(maxWidth: .infinity)
                }
                .accessibilityIdentifier("viewer.markdown")
            } else if let failure {
                ContentUnavailableView("无法读取文件", systemImage: "exclamationmark.triangle", description: Text(failure))
            } else {
                ProgressView()
            }
        }
        .task(id: url) {
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                let data = try handle.read(upToCount: markdownLimit) ?? Data()
                blocks = MarkdownDocument.blocks(from: String(decoding: data, as: UTF8.self))
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}

/// A PDF, with its links made inert except web addresses and jumps within the document: a PDF the agent wrote could
/// otherwise name a `file:` URL or another file to open, which PDFKit hands to the system outside SwiftUI's `openURL`.
private struct MacPDFView: NSViewRepresentable {
    let url: URL

    func makeCoordinator() -> LinkGate { LinkGate() }

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.delegate = context.coordinator
        if let document = PDFDocument(url: url) {
            Self.disarm(document)
            view.document = document
        }
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {}

    /// Removes every annotation action but a jump within the document or a web link: form widgets go entirely, and no
    /// annotation keeps its additional actions (those fire on focus, hover and other events, not only a click).
    private static func disarm(_ document: PDFDocument) {
        for index in 0..<document.pageCount {
            guard let page = document.page(at: index) else { continue }
            for annotation in page.annotations {
                if annotation.type == PDFAnnotationSubtype.widget.rawValue.replacingOccurrences(of: "/", with: "") {
                    page.removeAnnotation(annotation)
                    continue
                }
                annotation.removeValue(forAnnotationKey: .additionalActions)
                if let action = annotation.action, !(action is PDFActionGoTo), !((action as? PDFActionURL)?.url.map(WebLink.opens) ?? false) {
                    annotation.action = nil
                }
                if let link = annotation.url, !WebLink.opens(link) {
                    annotation.url = nil
                }
            }
        }
    }

    /// Opens a clicked link only when it is a web address.
    final class LinkGate: NSObject, PDFViewDelegate {
        func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
            guard WebLink.opens(url) else { return }
            NSWorkspace.shared.open(url)
        }
    }
}

private struct MacImageFile: View {
    let url: URL

    var body: some View {
        if let image = NSImage(contentsOf: url) {
            ScrollView([.horizontal, .vertical]) {
                Image(nsImage: image)
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .accessibilityIdentifier("viewer.image")
        } else {
            ContentUnavailableView("无法读取图片", systemImage: "photo")
        }
    }
}

/// How much of a text file the viewer reads: the start of a larger one.
private let textLimit = 1024 * 1024

/// A text file, or a report's source, as inert monospaced text.
private struct MacTextFile: View {
    let url: URL
    @State private var text: String?
    @State private var failure: String?

    var body: some View {
        Group {
            if let text {
                ScrollView([.horizontal, .vertical]) {
                    Text(verbatim: text)
                        .font(.system(.body, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(24)
                }
                .accessibilityIdentifier("viewer.text")
            } else if let failure {
                ContentUnavailableView("无法读取文件", systemImage: "exclamationmark.triangle", description: Text(failure))
            } else {
                ProgressView()
            }
        }
        .task(id: url) {
            do {
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                let data = try handle.read(upToCount: textLimit) ?? Data()
                text = String(decoding: data, as: UTF8.self)
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}

/// A file the Mac app does not show, and never hands to another app.
private struct MacUnshownFile: View {
    let url: URL

    var body: some View {
        ContentUnavailableView {
            Label(url.lastPathComponent, systemImage: FileViewerKind(path: url.lastPathComponent).symbol)
        } description: {
            Text("Mac 应用不预览这种文件")
        }
        .accessibilityIdentifier("viewer.unshown")
    }
}
