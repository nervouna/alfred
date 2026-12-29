import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";

import { BotSchema, DEFAULT_BOT_ID, type Bot, type Document } from "../../api/schema.ts";
import { readArchive } from "../archive/index.ts";
import { openArtifacts, type ArtifactManifest } from "../artifacts/index.ts";
import { checkReferences } from "../artifacts/manifest.ts";
import { plain } from "../operations/records.ts";
import { check, id, portable, readRecollections } from "../recollections/index.ts";
import { checkRecovery, type RecoverySelection } from "../recovery/index.ts";

export interface WorkspaceSelection {
  version: 1;
  project: RecoverySelection;
  workspaceSha256: string;
}

const botId = BotSchema.shape.id.refine(portable);
const home = z.strictObject({ botId, name: BotSchema.shape.name.refine(portable), rules: z.unknown() });
const workspace = z.strictObject({
  version: z.literal(1), workspaceId: id, project: z.unknown(),
  shared: z.unknown(), homes: z.array(home).min(2), files: z.array(z.unknown()).min(1),
});
const groups = z.strictObject({
  shared: z.array(z.unknown()), homes: z.array(z.strictObject({ botId, files: z.array(z.unknown()).length(1) })),
});

function checkBytes(bytes: Uint8Array) {
  check(types.isUint8Array(bytes));
  const prototype = Object.getPrototypeOf(bytes);
  check(prototype === Uint8Array.prototype || prototype === Buffer.prototype);
  check(!Object.hasOwn(bytes, "buffer") && !Object.hasOwn(bytes, "byteLength"));
  check(!types.isSharedArrayBuffer(bytes.buffer));
}

function checkData(value: unknown, depth = 0) {
  if (value === null || typeof value !== "object") return;
  check(depth <= 6 && !types.isProxy(value));
  if (types.isUint8Array(value)) return checkBytes(value);
  if (Array.isArray(value)) {
    check(Object.getPrototypeOf(value) === Array.prototype && Reflect.ownKeys(value).length === value.length + 1);
    for (let index = 0; index < value.length; index++) {
      const field = Object.getOwnPropertyDescriptor(value, index);
      check(field?.enumerable && "value" in field);
      checkData(field.value, depth + 1);
    }
    return;
  }
  check(plain(value));
  for (const field of Object.values(value)) checkData(field, depth + 1);
}

function readSelection(pinned: WorkspaceSelection, input: Uint8Array) {
  checkData(pinned);
  checkBytes(input);
  const bytes = Buffer.from(new Uint8Array(input));
  const workspaceSha256 = createHash("sha256").update(bytes).digest("hex");
  const { history, sourceId, artifactsSha256, receiptsSha256 } = pinned.project;
  const project = { history, sourceId, artifactsSha256, receiptsSha256 };
  check(isDeepStrictEqual(pinned, { version: 1, project, workspaceSha256 }));
  const raw = JSON.parse(bytes.toString("utf8"));
  check(Buffer.from(JSON.stringify(raw)).equals(bytes));
  const manifest = workspace.parse(raw);
  check(isDeepStrictEqual(manifest.project, project));
  return { manifest, project: structuredClone(project) };
}

function frozenProject(directory: string) {
  check(typeof directory === "string" && fs.realpathSync(directory) === directory);
  const target = fs.lstatSync(directory, { bigint: true });
  check(target.isDirectory() && Number(target.uid) === process.getuid?.() && (target.mode & 0o077n) === 0n);
  const names = ["artifacts", "history.sqlite"];
  const stores = names.map(name => {
    const file = fs.lstatSync(join(directory, name), { bigint: true });
    check(file.isFile() && file.uid === target.uid && file.nlink === 1n);
    return file;
  });
  check(isDeepStrictEqual(fs.readdirSync(directory).sort(), names));
  return [target, ...stores].map(({ dev, ino, ctimeNs, mtimeNs, size }) => ({ dev, ino, ctimeNs, mtimeNs, size }));
}

function fold(name: string) {
  return name.normalize("NFKC").toUpperCase().toLowerCase().trim();
}

function documentMoves(project: RecoverySelection) {
  const current = new Map<string, { version: string; path?: string }>();
  const visible = new Set<string>();
  const rootChanges = new Map<string, string>();

  function remove(id: string) {
    const previous = current.get(id);
    if (!previous?.path) return;
    visible.delete(fold(previous.path));
    current.set(id, { version: previous.version });
  }

  function update({ id, botId, path, version }: Document) {
    checkReferences({
      sourceId: project.sourceId, snapshotId: project.history.snapshotId, files: [{ id, botId, path }],
      parents: [], documents: [], revisions: [], attachments: [], annotations: [],
    });
    const location = checkPath(path, botId ?? DEFAULT_BOT_ID);
    const previous = current.get(id);
    remove(id);
    if (location === "trash") {
      current.set(id, { version });
      return;
    }
    if (location === "root") {
      check(previous);
      if (previous.path === undefined) {
        check(previous.version === version);
      } else {
        check(previous.path === path);
        if (previous.version !== version) rootChanges.set(id + version, path);
      }
    }
    const key = fold(path);
    check(!visible.has(key));
    visible.add(key);
    current.set(id, { version, path });
  }

  return { current, rootChanges, remove, update };
}

function checkHistory(directory: string, project: RecoverySelection, homes: z.infer<typeof home>[]) {
  const expected = project.history;
  const db = new DatabaseSync(join(directory, "history.sqlite"), { readOnly: true });
  try {
    const archive = readArchive(db, expected.snapshotId);
    check(isDeepStrictEqual(archive.snapshot.manifest, expected));
    const bots = new Map(archive.bots.map(bot => [bot.id, bot]));
    check(homes.length === bots.size);
    const names = new Set([DEFAULT_BOT_ID]);
    for (const { botId, name } of homes) {
      const key = fold(name);
      check(bots.get(botId)?.name === name && !names.has(key));
      check(!bots.has(key) || key === botId);
      names.add(key);
    }
    const latest = new Map<string, Bot>();
    const uploads = new Map<string, string>();
    const moves = documentMoves(project);
    for (const event of archive.history(0, expected.highWaterMark || 1)) {
      const { type, data } = event;
      if ("botId" in data && data.botId && data.botId !== DEFAULT_BOT_ID) check(bots.has(data.botId));
      if (type === "document.updated") moves.update(data);
      if (type === "document.removed") moves.remove(data.id);
      if (type === "message.created" && data.botId && data.botId !== DEFAULT_BOT_ID) {
        for (const file of data.files) {
          if (file.documentId || !file.path.startsWith("inbox/")) continue;
          check(data.channel === "app" && data.direction === "in");
          uploads.set(file.path, data.botId);
        }
      }
      if (type === "bot.updated") {
        check(bots.get(data.id)?.createdAt === data.createdAt);
        latest.set(data.id, data);
      }
    }
    for (const [id, bot] of latest) check(isDeepStrictEqual(bots.get(id), bot));
    return { uploads, current: moves.current, rootChanges: moves.rootChanges };
  } finally {
    db.close();
  }
}

const reserved = new Set([
  "memory", "access", "devices", "device-trust", "grants", "cache", "provider-cache",
  "agent-state", "engine-state", "pi-durable", "mcp-servers", "settings",
]);

function checkPath(path: string, owner: string) {
  check(portable(path));
  const parts = path.split("/");
  const trashed = parts[0] === ".trash";
  if (trashed) parts.shift();
  const home = fold(parts[0]!) === "bots";
  if (home) {
    check(parts[0] === "bots" && owner !== DEFAULT_BOT_ID && parts[1] === owner && parts.length >= 3);
    parts.splice(0, 2);
  }
  for (const part of parts) check(!reserved.has(fold(part).split(".")[0]!));
  if (trashed) return "trash";
  if (home || owner === DEFAULT_BOT_ID) return "home";
  return "root";
}

function work(artifacts: ArtifactManifest, ids: Set<string>, history: ReturnType<typeof checkHistory>) {
  const paths = new Map(artifacts.revisions.map(item => [item.documentId + item.version, item.path]));
  const documents = artifacts.documents.map(({ document, current, versions }) => {
    const { id, botId = DEFAULT_BOT_ID, version, path } = document;
    check(!ids.has(id));
    ids.add(id);
    if (checkPath(path, botId) === "root") check(history.current.get(id)?.path === path);
    for (const item of versions) {
      const key = id + item.version;
      const original = paths.get(key)!;
      const location = checkPath(original, botId);
      if (botId !== DEFAULT_BOT_ID && item.reason === "delivered") check(location === "home");
      if (location !== "root") continue;
      check(item.reason === "changed" && history.rootChanges.get(key) === original);
      history.rootChanges.delete(key);
    }
    return { id, botId, version, path, current };
  });
  check(history.rootChanges.size === 0);
  for (const { id, botId = DEFAULT_BOT_ID, path } of artifacts.files) {
    check(portable(id) && !ids.has(id));
    ids.add(id);
    const location = checkPath(path, botId);
    if (location === "root") check(history.uploads.get(path) === botId);
    if (location === "trash" && botId !== DEFAULT_BOT_ID) check(path.startsWith(`.trash/bots/${botId}/`));
  }
  return { documents, revisions: artifacts.revisions, files: artifacts.files };
}

function recollections(manifest: z.infer<typeof workspace>, project: RecoverySelection, sources: unknown, ids: Set<string>) {
  checkData(sources);
  const input = groups.parse(sources);
  const selected = new Map(input.homes.map(group => [group.botId, group.files]));
  check(selected.size === input.homes.length && selected.size === manifest.homes.length);
  const paths = new Set<string>();

  function read(files: unknown, selection: unknown) {
    const result = readRecollections(files, selection);
    const group = result.manifest;
    check(group.workspaceId === manifest.workspaceId && group.snapshotId === project.history.snapshotId);
    for (const { sourceId, path } of group.files) {
      check(!ids.has(sourceId) && !paths.has(path));
      ids.add(sourceId);
      paths.add(path);
    }
    return result;
  }

  const { manifest: shared, lines, capped } = read(input.shared, manifest.shared);
  for (const file of shared.files) check(file.role === "memory" || file.role === "root-rules");
  const homes = manifest.homes.map(({ botId, name, rules }) => {
    const group = read(selected.get(botId), rules).manifest;
    const [file] = group.files;
    check(group.locale === shared.locale && file?.role === "bot-rules" && file.botId === botId);
    selected.delete(botId);
    return { botId, name, rules: file };
  });
  return { shared: shared.files, homes, index: { lines, capped } };
}

export function checkWorkspaceRecovery(
  directory: string, pinned: WorkspaceSelection, receipts: Uint8Array, manifestBytes: Uint8Array, sources: unknown,
) {
  try {
    const { manifest, project } = readSelection(pinned, manifestBytes);
    checkBytes(receipts);
    const facts = new Uint8Array(receipts);
    const { workspaceId } = manifest;
    const { sourceId, history: { snapshotId } } = project;
    check(portable(sourceId));
    const ids = new Set([sourceId]);
    const memories = recollections(manifest, project, sources, ids);
    const before = frozenProject(directory);
    const { manifest: artifacts } = openArtifacts(join(directory, "artifacts"), project.artifactsSha256);
    check(artifacts.sourceId === sourceId && artifacts.snapshotId === snapshotId);
    check(isDeepStrictEqual(artifacts.files, manifest.files));
    const history = checkHistory(directory, project, manifest.homes);
    const files = work(artifacts, ids, history);
    checkRecovery(directory, project, facts);
    check(isDeepStrictEqual(frozenProject(directory), before));
    return { workspaceId, snapshotId, sourceId, ...memories, ...files };
  } catch {
    throw new Error("Invalid workspace recovery inputs");
  }
}
