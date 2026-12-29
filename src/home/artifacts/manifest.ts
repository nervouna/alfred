import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import {
  AnnotationSchema,
  BotIdSchema,
  DEFAULT_BOT_ID,
  DocumentSchema,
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

interface UndoLink {
  undo: string;
  revision: string;
  owner: string;
  primary?: string;
  annotatedVersion?: string;
}

function primaryUndos(selection: ArtifactSelection) {
  const runs = new Map<string, UndoLink>();
  for (const { document, versions } of selection.documents) {
    for (const [index, item] of versions.entries()) {
      if (item.reason !== "undone") continue;
      const run = item.undoes!;
      const previous = versions[index + 1];
      if (previous?.reason !== "revised" || previous.runId !== run) continue;
      requireValid(!runs.has(run));
      runs.set(run, {
        undo: item.version,
        revision: previous.version,
        owner: document.botId ?? DEFAULT_BOT_ID,
        primary: document.id,
      });
    }
  }
  return runs;
}

function checkHistories(selection: ArtifactSelection, order: Map<string, number>, revisions: Map<string, HistoricalRevision>) {
  const runs = primaryUndos(selection);
  const commits = new Map<string, string>();
  const blobs = new Map<string, BlobRef>();
  for (const { version, path, blob } of revisions.values()) {
    if (blob) blobs.set(version + path, blob);
  }
  for (const { document, versions: history } of selection.documents) {
    const owner = document.botId ?? DEFAULT_BOT_ID;
    const initial = history.at(-1)!;
    requireValid(initial.reason === "delivered");
    if (owner !== DEFAULT_BOT_ID) {
      const delivery = revisions.get(document.id + initial.version)!;
      requireValid(delivery.path.startsWith(`bots/${owner}/`));
    }
    const targets = new Map<string, number>();
    for (const [index, item] of history.entries()) {
      if (!item.runId || (item.reason !== "changed" && item.reason !== "revised")) continue;
      targets.set(item.runId, targets.has(item.runId) ? -1 : index);
    }
    for (const [index, item] of history.entries()) {
      if (item.reason !== "undone") continue;
      const run = item.undoes!;
      const target = targets.get(run);
      let link = runs.get(run);
      if (target === undefined) {
        requireValid(link?.primary !== undefined);
        requireValid(initial.runId !== undefined && initial.runId !== run);
        requireValid(order.get(initial.version)! <= order.get(link.revision)!);
      } else {
        requireValid(target > index);
        const earlier = history[target]!;
        if (earlier.reason === "revised") requireValid(target === index + 1 && link?.primary === document.id);
        link ??= { undo: item.version, revision: earlier.version, owner };
        requireValid(link.revision === earlier.version);
      }
      requireValid(link.undo === item.version && link.owner === owner);
      runs.set(run, link);
      for (const version of [link.undo, link.revision]) {
        requireValid(!commits.has(version) || commits.get(version) === run);
        commits.set(version, run);
      }

      const undo = revisions.get(document.id + item.version)!;
      const anchor = target === undefined ? initial : history[target]!;
      requireValid(undo.path === revisions.get(document.id + anchor.version)!.path);
      if (target === undefined && undo.blob) {
        const previous = revisions.get(document.id + history[index + 1]!.version)!;
        if (previous.path === undo.path) requireValid(!isDeepStrictEqual(previous.blob, undo.blob));
        const revised = blobs.get(link.revision + undo.path);
        if (revised) requireValid(!isDeepStrictEqual(revised, undo.blob));
      }
      const parent = selection.parents[order.get(link.revision)!]!.parent;
      requireValid(parent !== null);
      const original = blobs.get(parent + undo.path);
      if (original) requireValid(isDeepStrictEqual(original, undo.blob));
    }
  }
  const annotations = new Set<string>();
  for (const annotation of selection.annotations) {
    unique(annotations, annotation.id);
    requireValid(revisions.has(annotation.documentId + annotation.version));
    const link = runs.get(annotation.runId);
    if (!link) {
      requireValid(annotation.returnReason !== "undone");
      continue;
    }
    requireValid(annotation.returnReason === "undone" && link.primary === annotation.documentId);
    requireValid(order.get(annotation.version)! > order.get(link.revision)!);
    link.annotatedVersion ??= annotation.version;
    requireValid(link.annotatedVersion === annotation.version);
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

export function checkReferences(selection: ArtifactSelection) {
  const order = checkParents(selection.parents);
  const paths = new Paths();
  const owners = new Map<string, string>();
  const versions = new Set<string>();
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
      versions.add(document.id + item.version);
    }
  }

  const atVersion = new Map<string, Paths>();
  const revisions = new Map<string, HistoricalRevision>();
  for (const revision of selection.revisions) {
    const { documentId, version, path } = revision;
    const key = documentId + version;
    requireValid(versions.delete(key));
    revisions.set(key, revision);
    const historical = atVersion.get(version) ?? new Paths();
    historical.add(path, owners.get(documentId));
    atVersion.set(version, historical);
  }
  requireValid(versions.size === 0);
  checkHistories(selection, order, revisions);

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
