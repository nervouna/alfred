import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import {
  AnnotationSchema,
  BotIdSchema,
  DEFAULT_BOT_ID,
  DocumentSchema,
  type DocumentVersion,
  DocumentVersionSchema,
  FileRefSchema,
  MessageSchema,
} from "../../api/schema.ts";

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Version = DocumentSchema.shape.version;
const Entry = z.strictObject({ document: DocumentSchema, versions: z.array(DocumentVersionSchema).min(1) });
const Revision = z.strictObject({ documentId: DocumentSchema.shape.id, version: Version, path: z.string() });
const File = z.strictObject({ id: Id, botId: BotIdSchema.optional(), path: z.string() });
const Attachment = z.strictObject({
  messageId: MessageSchema.shape.id,
  index: z.int().nonnegative(),
  botId: BotIdSchema.optional(),
  file: FileRefSchema,
});
const Selection = z.strictObject({
  snapshotId: Id,
  sourceId: Id,
  documents: z.array(Entry),
  annotations: z.array(AnnotationSchema),
  parents: z.array(z.strictObject({ version: Version, parent: Version.nullable() })),
  revisions: z.array(Revision),
  files: z.array(File),
  attachments: z.array(Attachment),
});

const Blob = z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/), size: z.int().nonnegative() });
export const Manifest = Selection.extend({
  format: z.literal(1),
  documents: z.array(Entry.extend({ current: Blob })),
  revisions: z.array(Revision.extend({ blob: Blob })),
  files: z.array(File.extend({ blob: Blob })),
});

export type ArtifactSelection = z.infer<typeof Selection>;
export type ArtifactManifest = z.infer<typeof Manifest>;
export type BlobRef = z.infer<typeof Blob>;
type HistoricalRevision = z.infer<typeof Revision> & { blob?: BlobRef };

interface HistoricalFile {
  owner: string;
  blob?: BlobRef;
  writer?: string;
}

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid artifact metadata");
}

function unique(seen: Set<string>, key: string) {
  requireValid(!seen.has(key));
  seen.add(key);
}

const dataFile = /\.(md|markdown|txt|csv|tsv|pdf|html?|svg|png|jpe?g|gif|webp|heic|heif|bmp|tiff?|mp3|m4a|wav|aac|ogg|opus|flac|mp4|mov|webm|bin|dat)$/;
const reserved = new Set([
  "alfred.md", "skill.md", "skills", "workbench", "workspace-plugin", "mcp-oauth", "versions.git",
  "devices", "claude", "openai", "pi", "node_modules",
]);

class Paths {
  files = new Set<string>();
  directories = new Set<string>();

  add(name: string, botId?: string) {
    requireValid(Buffer.byteLength(name) <= 4096);
    const parts = name.split("/");
    const keys: string[] = [];
    for (const [index, part] of parts.entries()) {
      const key = part.normalize("NFKC").toUpperCase().toLowerCase();
      requireValid(Buffer.byteLength(part) <= 255);
      requireValid(!/^(credentials?|secrets?|tokens?|passwords?|id_rsa|id_ed25519)([._-]|$)/.test(key));
      requireValid(key && key === key.trim() && !key.endsWith(".") && !reserved.has(key));
      requireValid(!/[\p{Cc}\p{Cf}\p{Cs}\\/:*?"<>|]/u.test(key));
      requireValid(!key.startsWith(".") || (index === 0 && part === ".trash"));
      keys.push(key);
    }
    requireValid(dataFile.test(keys.at(-1)!));
    if (keys[0] === "bots") requireValid(parts[1] === botId);
    const key = keys.join("/");
    requireValid(!this.directories.has(key));
    unique(this.files, key);
    for (let i = 1; i < keys.length; i++) {
      const directory = keys.slice(0, i).join("/");
      requireValid(!this.files.has(directory));
      this.directories.add(directory);
    }
  }
}

function checkParents(parents: ArtifactSelection["parents"]) {
  const order = new Map<string, number>();
  for (const [index, { version, parent }] of parents.entries()) {
    if (index > 0) requireValid(parents[index - 1]!.parent === version);
    order.set(version, index);
    requireValid(parent === null || !order.has(parent));
  }
  return order;
}

interface RevisionRun {
  revision: string;
  primary?: string;
  owner?: string;
  undo?: string;
}

function revisionRuns(selection: ArtifactSelection, order: Map<string, number>) {
  const runs = new Map<string, RevisionRun>();
  const commits = new Map<string, DocumentVersion>();
  for (const { document, versions } of selection.documents) {
    for (const item of versions) {
      if (item.reason === "delivered") continue;
      const commit = commits.get(item.version);
      if (commit) requireValid(commit.runId === item.runId && commit.undoes === item.undoes);
      else commits.set(item.version, item);
      if (!item.runId) continue;
      const run: RevisionRun = runs.get(item.runId) ?? { revision: item.version };
      requireValid(run.revision === item.version);
      if (item.reason === "revised") {
        requireValid(!run.primary);
        run.primary = document.id;
        run.owner = document.botId ?? DEFAULT_BOT_ID;
      }
      runs.set(item.runId, run);
    }
  }
  for (const { document, versions } of selection.documents) {
    const owner = document.botId ?? DEFAULT_BOT_ID;
    for (const item of versions) {
      if (!item.undoes) continue;
      const run = runs.get(item.undoes);
      requireValid(run && order.get(run.revision)! > order.get(item.version)!);
      run.undo ??= item.version;
      run.owner ??= owner;
      requireValid(run.undo === item.version && run.owner === owner);
    }
  }
  return runs;
}

function checkHistories(
  selection: ArtifactSelection, order: Map<string, number>,
  revisions: Map<string, HistoricalRevision>, files: Map<string, HistoricalFile>,
) {
  const runs = revisionRuns(selection, order);
  for (const { document, versions: history } of selection.documents) {
    const owner = document.botId ?? DEFAULT_BOT_ID;
    const initial = history.at(-1)!;
    requireValid(initial.reason === "delivered");
    const delivery = revisions.get(document.id + initial.version)!;
    if (owner !== DEFAULT_BOT_ID) requireValid(delivery.path.startsWith(`bots/${owner}/`));
    for (const [index, item] of history.entries()) {
      if (item.reason === "revised" && item.runId) {
        const undo = runs.get(item.runId)!.undo;
        if (!undo) continue;
        const next = history[index - 1];
        if (next) requireValid(order.get(next.version)! <= order.get(undo)!);
        const primary = revisions.get(document.id + item.version)!;
        const receipt = files.get(undo + primary.path);
        requireValid(receipt?.writer && receipt.owner === owner);
      }
      if (!item.undoes) continue;
      const run = runs.get(item.undoes)!;
      const undo = revisions.get(document.id + item.version)!;
      const revised = files.get(run.revision + undo.path);
      if (revised) requireValid(revised.owner === owner);
      if (revised?.writer !== document.id) {
        requireValid(run.primary);
        const late = order.get(initial.version)! <= order.get(run.revision)! && delivery.path === undo.path;
        if (late) requireValid(initial.runId && initial.runId !== item.undoes);
        else requireValid(revised?.writer);
        if (undo.blob) {
          const previous = revisions.get(document.id + history[index + 1]!.version)!;
          if (previous.path === undo.path) requireValid(!isDeepStrictEqual(previous.blob, undo.blob));
          if (revised) requireValid(!isDeepStrictEqual(revised.blob, undo.blob));
        }
      }
      const parent = selection.parents[order.get(run.revision)!]!.parent;
      requireValid(parent !== null);
      const original = files.get(parent + undo.path)?.blob;
      if (original) requireValid(isDeepStrictEqual(original, undo.blob));
    }
  }
  checkAnnotations(selection, order, revisions, runs);
}

function checkAnnotations(
  selection: ArtifactSelection, order: Map<string, number>,
  revisions: Map<string, HistoricalRevision>, runs: Map<string, RevisionRun>,
) {
  const annotations = new Set<string>();
  const batches = new Map<string, string>();
  for (const annotation of selection.annotations) {
    unique(annotations, annotation.id);
    const target = annotation.documentId + annotation.version;
    requireValid(revisions.has(target));
    requireValid(!batches.has(annotation.runId) || batches.get(annotation.runId) === target);
    batches.set(annotation.runId, target);
    const link = runs.get(annotation.runId);
    requireValid((annotation.returnReason === "undone") === (link?.undo !== undefined));
    if (!link || (!link.primary && !link.undo)) continue;
    requireValid(link.primary === annotation.documentId);
    requireValid(order.get(annotation.version)! > order.get(link.revision)!);
  }
}

function checkAttachments(selection: ArtifactSelection, revisions: Map<string, HistoricalRevision>, owners: Map<string, string>) {
  const files = new Map(selection.files.map((file) => [file.path, file.botId ?? DEFAULT_BOT_ID]));
  const seen = new Set<string>();
  const messages = new Map<string, string>();
  for (const { messageId, index, file, botId } of selection.attachments) {
    unique(seen, messageId + ":" + index);
    const owner = botId ?? DEFAULT_BOT_ID;
    requireValid(!messages.has(messageId) || messages.get(messageId) === owner);
    messages.set(messageId, owner);
    if (file.documentId === undefined) {
      requireValid(files.get(file.path) === owner);
    } else {
      requireValid(owners.get(file.documentId) === owner);
      requireValid(revisions.get(file.documentId + file.version)?.path === file.path);
    }
  }
}

function indexRevisions(selected: HistoricalRevision[], owners: Map<string, string>, versions: Map<string, DocumentVersion>) {
  const atVersion = new Map<string, Paths>();
  const revisions = new Map<string, HistoricalRevision>();
  const historical = new Map<string, HistoricalFile>();
  for (const revision of selected) {
    const { documentId, version, path } = revision;
    const key = documentId + version;
    const item = versions.get(key);
    requireValid(item);
    versions.delete(key);
    revisions.set(key, revision);
    const owner = owners.get(documentId)!;
    const location = version + path;
    let file = historical.get(location);
    if (file) {
      requireValid(file.owner === owner && isDeepStrictEqual(file.blob, revision.blob));
    } else {
      const names = atVersion.get(version) ?? new Paths();
      names.add(path, owner);
      atVersion.set(version, names);
      file = { owner, blob: revision.blob };
      historical.set(location, file);
    }
    if (item.reason !== "delivered") {
      requireValid(!file.writer);
      file.writer = documentId;
    }
  }
  requireValid(versions.size === 0);
  return { revisions, historical };
}

export function checkReferences(selection: ArtifactSelection) {
  const order = checkParents(selection.parents);
  const paths = new Paths();
  const owners = new Map<string, string>();
  const versions = new Map<string, DocumentVersion>();
  for (const { document, versions: history } of selection.documents) {
    requireValid(!owners.has(document.id));
    owners.set(document.id, document.botId ?? DEFAULT_BOT_ID);
    paths.add(document.path, document.botId);
    requireValid(history[0]!.version === document.version);
    let position = -1;
    for (const item of history) {
      const next = order.get(item.version);
      requireValid(next !== undefined && next > position);
      position = next;
      versions.set(document.id + item.version, item);
    }
  }
  const { revisions, historical } = indexRevisions(selection.revisions, owners, versions);
  checkHistories(selection, order, revisions, historical);

  const files = new Set<string>();
  for (const file of selection.files) {
    unique(files, file.id);
    paths.add(file.path, file.botId);
  }
  checkAttachments(selection, revisions, owners);
}

export function parseSelection(input: ArtifactSelection) {
  const selection = Selection.parse(input);
  requireValid(isDeepStrictEqual(JSON.parse(JSON.stringify(selection)), input));
  checkReferences(selection);
  return selection;
}
