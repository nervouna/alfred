import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { ZodType } from "zod";

import { BotListSchema, DEFAULT_BOT_ID, EventSchema, TaskListSchema, type BotList, type Event, type TaskList } from "../../api/schema.ts";

const log = "events/events.jsonl";
const bots = "workbench/bots.json";
const tasks = "workbench/tasks.json";
export const names = [log, bots, tasks] as const;
type Name = (typeof names)[number];
type Files = Readonly<Record<Name, Uint8Array>>;

export interface ArchiveSource {
  readonly snapshotId: string;
  readonly highWaterMark: number;
  readonly files: Files;
}

interface Manifest {
  version: number;
  snapshotId: string;
  highWaterMark: number;
  files: Record<Name, { length: number; sha256: string; count: number }>;
}

export interface ArchiveSnapshot {
  readonly manifest: Manifest;
  readonly files: Files;
}

interface Diagnostic {
  file: Name | "manifest";
  position: number;
  reason: "unsupported" | "invalid" | "torn" | "duplicate" | "reordered" | "missing";
}

export class ArchiveError extends Error {
  highWaterMark = 0;
  readonly diagnostics: Diagnostic[] = [];
  readonly counts = { unsupported: 0, invalid: 0, torn: 0, duplicate: 0, reordered: 0, missing: 0 };

  report(file: Diagnostic["file"], position: number, reason: Diagnostic["reason"], count = 1) {
    this.counts[reason] += count;
    if (this.diagnostics.length < 20) this.diagnostics.push({ file, position, reason });
  }
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const types = new Set<string>(EventSchema.options.map(option => option.shape.type.value));

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function onlyFields(value: unknown, fields: readonly string[]) {
  return object(value) && Object.keys(value).every(key => fields.includes(key));
}

function parse(bytes: Uint8Array, file: Name, position: number, error: ArchiveError, torn = false): unknown {
  if (torn) error.report(file, position, "torn");
  try {
    const text = decoder.decode(bytes);
    const raw: unknown = JSON.parse(text);
    const serialized = JSON.stringify(raw);
    if (text !== serialized) {
      const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, token => token.startsWith('"') ? token : "");
      if (compact !== serialized) error.report(file, position, "invalid");
    }
    return raw;
  } catch {
    if (!torn) error.report(file, position, "invalid");
    return undefined;
  }
}

function readEvents(bytes: Uint8Array, expected: number, error: ArchiveError) {
  const events: Event[] = [];
  const seen = new Set<number>();
  const messages = new Set<string>();
  let position = 0;
  let start = 0;
  while (start < bytes.length) {
    position++;
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline;
    const raw = parse(bytes.subarray(start, end), log, position, error, newline < 0);
    start = end + 1;
    if (raw === undefined) continue;
    const id = object(raw) ? raw.id : undefined;
    let duplicate = false;
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
      duplicate = seen.has(id);
      if (duplicate) error.report(log, position, "duplicate");
      else if (id < error.highWaterMark) error.report(log, position, "reordered");
      seen.add(id);
      error.highWaterMark = Math.max(error.highWaterMark, id);
    }
    if (object(raw) && typeof raw.type === "string" && !types.has(raw.type)) {
      error.report(log, position, "unsupported");
      continue;
    }
    const parsed = EventSchema.safeParse(raw);
    if (!parsed.success) {
      error.report(log, position, "invalid");
      continue;
    }
    if (!isDeepStrictEqual(parsed.data, raw)) error.report(log, position, "unsupported");
    const event = parsed.data;
    if (!duplicate && event.type === "message.created") {
      const key = JSON.stringify([event.data.botId ?? DEFAULT_BOT_ID, event.data.id]);
      if (messages.has(key)) error.report(log, position, "duplicate");
      messages.add(key);
    }
    events.push(event);
  }

  if (expected < error.highWaterMark) error.report("manifest", 0, "invalid");
  const missing = Math.max(expected, error.highWaterMark) - seen.size;
  if (missing > 0) {
    let first = 1;
    while (seen.has(first)) first++;
    error.report(log, first, "missing", missing);
  }
  return events;
}

function readList<T extends BotList | TaskList>(
  bytes: Uint8Array,
  file: Name,
  schema: ZodType<T>,
  error: ArchiveError,
) {
  const raw = parse(bytes, file, 1, error);
  if (raw === undefined) return;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    error.report(file, 1, "invalid");
    return;
  }
  if (!isDeepStrictEqual(parsed.data, raw)) error.report(file, 1, "unsupported");
  const seen = new Set<string>();
  const records = "bots" in parsed.data ? parsed.data.bots : parsed.data.tasks;
  for (const [index, record] of records.entries()) {
    if (seen.has(record.id)) error.report(file, index + 1, "duplicate");
    seen.add(record.id);
  }
  return parsed.data;
}

function describe(bytes: Uint8Array, count: number) {
  return { length: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex"), count };
}

function decode(source: ArchiveSource) {
  const error = new ArchiveError("Invalid archive source");
  if (!onlyFields(source, ["snapshotId", "highWaterMark", "files"])) {
    error.report("manifest", 0, "unsupported");
    throw error;
  }
  const { snapshotId, highWaterMark, files: input } = source;
  if (typeof snapshotId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(snapshotId) ||
    !Number.isSafeInteger(highWaterMark) || highWaterMark < 0) error.report("manifest", 0, "invalid");
  if (!onlyFields(input, names)) {
    error.report("manifest", 0, "unsupported");
  }
  const files = {} as Record<Name, Uint8Array>;
  for (const name of names) {
    const bytes = input?.[name];
    if (!bytes || !Object.hasOwn(input, name)) error.report(name, 0, "missing");
    else if (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer) error.report(name, 0, "invalid");
    else files[name] = new Uint8Array(bytes);
  }
  if (error.diagnostics.length) throw error;

  const events = readEvents(files[log], highWaterMark, error);
  const botList = readList(files[bots], bots, BotListSchema, error);
  const taskList = readList(files[tasks], tasks, TaskListSchema, error);
  if (error.diagnostics.length || !botList || !taskList) throw error;

  const manifest: Manifest = {
    version: 1,
    snapshotId,
    highWaterMark,
    files: {
      [log]: describe(files[log], events.length),
      [bots]: describe(files[bots], botList.bots.length),
      [tasks]: describe(files[tasks], taskList.tasks.length),
    },
  };
  return { snapshot: { manifest, files }, events, ...botList, ...taskList };
}

export function createSnapshot(source: ArchiveSource): ArchiveSnapshot {
  return decode(source).snapshot;
}

export function verify(snapshot: ArchiveSnapshot) {
  if (!onlyFields(snapshot, ["manifest", "files"]) || !object(snapshot.manifest)) {
    throw new ArchiveError("Unsupported archive snapshot");
  }
  const { snapshotId, highWaterMark } = snapshot.manifest;
  const decoded = decode({ snapshotId, highWaterMark, files: snapshot.files });
  if (!isDeepStrictEqual(decoded.snapshot.manifest, snapshot.manifest)) {
    throw new ArchiveError("Archive manifest mismatch");
  }
  return decoded;
}
