import AlfredKit
import Foundation

/// The owner's documents as the app knows them: the list `GET /api/documents` returned, and every `document.updated`
/// event since. Each document takes its latest version by `updatedAt`, so a list that was read before a change cannot
/// undo it, and a replayed event cannot either. A `document.removed` event, which Alfred sends when the agent deletes a
/// document, removes it with its annotations, and a later `document.updated` (a restore) adds it back. A document at a
/// path under `.trash/` is removed the same way, since Alfred announced a deletion as `document.updated` before
/// `document.removed` existed. A replay from the start still ends right: the removal follows the update that delivered
/// the document. The annotations `annotation.updated` events told of are kept per document, for the screens that come
/// to show them.
public struct DocumentCatalog: Hashable {
    /// Whether a list has been read.
    public private(set) var hasLoaded = false
    private var byId: [String: AlfredDocument] = [:]
    /// Each document's annotations by id, each in its latest version.
    private var annotationsByDocument: [String: [String: Annotation]] = [:]

    /// Merges a list the server returned.
    public mutating func load(_ list: DocumentList) {
        hasLoaded = true
        for document in list.documents {
            apply(document)
        }
    }

    /// A stored `document.updated` event changes its document, a `document.removed` event removes it, and an
    /// `annotation.updated` event changes its annotation; any other event changes nothing.
    public mutating func apply(_ event: StreamEvent) {
        guard case let .event(stored) = event else { return }
        switch stored.payload {
        case let .documentUpdated(document): apply(document)
        case let .documentRemoved(id): remove(id)
        case let .annotationUpdated(annotation): apply(annotation)
        default: break
        }
    }

    /// Drops a document and its annotations.
    public mutating func remove(_ id: String) {
        byId[id] = nil
        annotationsByDocument[id] = nil
    }

    /// Takes a document unless the catalog already holds a newer version of it. A document under `.trash/` is removed
    /// instead.
    public mutating func apply(_ document: AlfredDocument) {
        if document.isTrashed {
            remove(document.id)
            return
        }
        if let known = byId[document.id], known.updatedAt > document.updatedAt { return }
        byId[document.id] = document
    }

    /// Takes an annotation unless the catalog already holds a newer version of it.
    public mutating func apply(_ annotation: Annotation) {
        if let known = annotationsByDocument[annotation.documentId]?[annotation.id], known.updatedAt > annotation.updatedAt { return }
        annotationsByDocument[annotation.documentId, default: [:]][annotation.id] = annotation
    }

    public func document(id: String) -> AlfredDocument? {
        byId[id]
    }

    /// The documents, most recently updated first.
    public var documents: [AlfredDocument] {
        ordered(byId.values)
    }

    /// The documents a task's runs delivered, most recently updated first.
    public func documents(taskId: String) -> [AlfredDocument] {
        ordered(byId.values.filter { $0.taskId == taskId })
    }

    /// The annotations of a document the stream has told of, newest created first.
    public func annotations(of documentId: String) -> [Annotation] {
        (annotationsByDocument[documentId] ?? [:]).values.sorted { first, second in
            first.createdAt != second.createdAt ? first.createdAt > second.createdAt : first.id < second.id
        }
    }

    private func ordered(_ documents: some Sequence<AlfredDocument>) -> [AlfredDocument] {
        documents.sorted { first, second in
            first.updatedAt != second.updatedAt ? first.updatedAt > second.updatedAt : first.id < second.id
        }
    }
}
