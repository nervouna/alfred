import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { looksLikeSecret } from "../../agent/memory.ts";
import type { Choice, PublicFact } from "../models/index.ts";
import { plain } from "../operations/policy.ts";
import type { SelectedAttachment } from "./attachment.ts";
import type { FindCall } from "./find.ts";

const limit = 4096;
export const notePath = z.string().regex(/^notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/).refine(path => path !== "notes/alfred.md");
const selection = z.strictObject({
  workspace: z.string(),
  runId: z.string(),
  deviceId: z.string(),
  actor: z.literal("main"),
  provider: z.string(),
  model: z.string(),
  file_path: notePath,
});

type Selection = z.infer<typeof selection>;

export interface NoteHost {
  current(): Selection | undefined;
  review(text: string): boolean;
}

interface ReadContext {
  source?: NoteHost;
  attachment?: SelectedAttachment;
  workspace: string;
  runId: string;
  deviceId: string;
  choice: Choice;
  allowed(file: string): boolean;
  credential(value: string): boolean;
}

function requireRead(condition: unknown): asserts condition {
  if (!condition) throw new Error("Selected note unavailable");
}

function stamp(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

type File = Pick<Selection, "workspace" | "file_path">;

export function identity({ workspace, file_path }: File) {
  const notes = join(workspace, "notes");
  const file = join(workspace, file_path);
  requireRead(fs.realpathSync.native(file) === file);
  const root = fs.lstatSync(workspace, { bigint: true });
  const folder = fs.lstatSync(notes, { bigint: true });
  const leaf = fs.lstatSync(file, { bigint: true });
  requireRead(root.isDirectory() && folder.isDirectory() && !(folder.mode & 0o077n));
  requireRead(leaf.isFile() && leaf.nlink === 1n && leaf.size > 0n && leaf.size <= limit);
  return { root: stamp(root), folder: stamp(folder), leaf: stamp(leaf) };
}

export function readFile(note: File, expected: string, authorized: () => boolean) {
  const file = join(note.workspace, note.file_path);
  const current = identity(note);
  requireRead(JSON.stringify(current) === expected && authorized());
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    requireRead(stamp(opened) === current.leaf && isDeepStrictEqual(identity(note), current) && authorized());
    const buffer = Buffer.alloc(limit + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    requireRead(length === Number(opened.size) && length <= limit);
    requireRead(stamp(fs.fstatSync(fd, { bigint: true })) === current.leaf && isDeepStrictEqual(identity(note), current));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
  } finally {
    fs.closeSync(fd);
  }
}

export function digest(...fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

const names = { read: "Read", page: "WebFetch", glob: "Glob", grep: "Grep" };

interface Source {
  kind: keyof typeof names;
  runId: string;
  deviceId: string;
  binding: string;
  reference: string;
  input: { file_path: string } | { url: string; prompt: string } | FindCall["input"];
  identity: string | (() => string);
  authorized(): boolean;
  credential(value: string): boolean;
  review(text: string): boolean;
}

function recordSelection(db: DatabaseSync, source: Source, identity: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_reads (
      run TEXT PRIMARY KEY, binding TEXT NOT NULL, identity TEXT NOT NULL,
      attempt TEXT UNIQUE, content TEXT, receipt TEXT
    ) STRICT`);
    const audit = db.prepare("INSERT INTO turn_devices VALUES (?, 'read', ?)").run(source.runId, source.deviceId);
    const saved = db.prepare("INSERT INTO turn_reads (run, binding, identity) VALUES (?, ?, ?)").run(source.runId, source.binding, identity);
    requireRead(audit.changes === 1 && saved.changes === 1);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

interface ReadRequest {
  id: string;
  ref: string;
  response: string;
}

export class SelectedRead {
  readonly #db: DatabaseSync;
  readonly #source: Source;
  protected readonly identity: string;

  constructor(db: DatabaseSync, source: Source) {
    this.#db = db;
    this.#source = source;
    const { runId, deviceId, identity, binding } = source;
    requireRead(source.authorized() && this.#safe(source.reference));
    const audit = db.prepare("SELECT device FROM turn_devices WHERE run = ? AND action = 'read'").get(runId);
    const attempted = db.prepare("SELECT 1 FROM turn_calls WHERE run = ?").get(runId);
    if (audit) {
      requireRead(audit.device === deviceId);
      const saved = db.prepare("SELECT binding, identity, attempt FROM turn_reads WHERE run = ?").get(runId);
      requireRead(saved?.binding === binding && typeof saved.identity === "string");
      this.identity = saved.identity;
      if (typeof identity === "string") requireRead(this.identity === identity);
      if (source.kind !== "read" && attempted) requireRead(saved.attempt && this.result());
    } else {
      requireRead(!attempted);
      this.identity = typeof identity === "string" ? identity : identity();
      recordSelection(db, source, this.identity);
    }
    requireRead(this.authorized());
  }

  authorized() {
    const { runId, deviceId } = this.#source;
    const audit = this.#db.prepare("SELECT device FROM turn_devices WHERE run = ? AND action = 'read'").get(runId);
    return audit?.device === deviceId && this.#source.authorized();
  }

  matches(input: unknown) {
    return plain(input) && isDeepStrictEqual(input, this.#source.input);
  }

  #request(): ReadRequest {
    const { runId, kind, input } = this.#source;
    const rows = this.#db.prepare(`
      SELECT id, request, response FROM turn_calls WHERE run = ? AND phase = 'initial' AND response IS NOT NULL
    `).all(runId);
    const [row] = rows;
    const response = JSON.stringify({ kind, input });
    requireRead(rows.length === 1 && row?.response === response && typeof row.id === "string" && typeof row.request === "string");
    return { id: row.id, ref: "read." + row.request, response };
  }

  #safe(text: string) {
    return !unsafeCharacter(text) && !looksLikeSecret(text) && !/\bBearer\s+\S+/i.test(text) && !this.#source.credential(text);
  }

  protected claim(input: unknown, ref: string) {
    requireRead(this.matches(input) && this.authorized());
    const request = this.#request();
    requireRead(request.ref === ref);
    if (this.result()) return;
    const { runId, binding } = this.#source;
    const claim = this.#db.prepare(`
      UPDATE turn_reads SET attempt = ? WHERE run = ? AND attempt IS NULL AND binding = ? AND identity = ?
    `).run(request.id, runId, binding, this.identity);
    requireRead(claim.changes === 1 && this.authorized());
    return request;
  }

  protected commit({ id, ref, response }: ReadRequest, text: string | undefined) {
    requireRead(text && this.#safe(text) && this.authorized());
    const { runId, binding } = this.#source;
    const receipt = digest(binding, this.identity, id, ref, response, text);
    const saved = this.#db.prepare(`
      UPDATE turn_reads SET content = ?, receipt = ?
      WHERE run = ? AND attempt = ? AND binding = ? AND identity = ? AND content IS NULL AND receipt IS NULL
    `).run(text, receipt, runId, id, binding, this.identity);
    return saved.changes === 1;
  }

  protected read(input: unknown, ref: string, load: () => string | undefined) {
    try {
      const request = this.claim(input, ref);
      return !request || this.commit(request, load());
    } catch {
      return false;
    }
  }

  result(): PublicFact | undefined {
    const { runId, binding, kind, input } = this.#source;
    const row = this.#db.prepare("SELECT * FROM turn_reads WHERE run = ?").get(runId);
    requireRead(row && row.binding === binding && row.identity === this.identity);
    if (row.attempt === null && row.content === null && row.receipt === null) {
      requireRead(!this.#db.prepare("SELECT 1 FROM turn_calls WHERE run = ? AND phase = 'result'").get(runId));
      return;
    }
    const { id, ref, response } = this.#request();
    const text = row.content;
    requireRead(row.attempt === id && typeof text === "string" && this.authorized() && this.#safe(text));
    requireRead(row.receipt === digest(binding, this.identity, id, ref, response, text));
    return {
      kind: "tool", ref, name: names[kind], input: { text: JSON.stringify(input) },
      outcome: { state: "success", text },
    };
  }

  reviewed(text: string) {
    return !!this.result() && this.#safe(text) && this.#source.review(text) === true && this.authorized();
  }
}

export class SelectedNote extends SelectedRead {
  readonly selector?: string;
  readonly #load: () => string | undefined;

  constructor(db: DatabaseSync, context: ReadContext) {
    const { runId, workspace, deviceId, choice, source, attachment } = context;
    const selector = attachment && "attachments/" + runId + ".txt";
    let note: Selection | undefined;
    if (attachment) {
      requireRead(!source && attachment.authorized());
      note = {
        runId, workspace, deviceId, actor: "main", provider: choice.provider, model: choice.model,
        file_path: attachment.evidence.file.path,
      };
    } else {
      note = selection.safeParse(source?.current()).data;
    }
    requireRead(note && note.runId === runId && note.workspace === workspace && note.deviceId === deviceId);
    requireRead(note.provider === choice.provider && note.model === choice.model && choice.disclose.includes("tool"));
    const selected = note;
    super(db, {
      kind: "read", runId, deviceId, binding: JSON.stringify({ ...selected, selector }),
      reference: selected.file_path, input: { file_path: selector ?? selected.file_path },
      identity: attachment ? JSON.stringify(attachment.evidence) : () => JSON.stringify(identity(selected)),
      authorized() {
        const current = attachment ? attachment.authorized() : isDeepStrictEqual(source?.current(), selected);
        return current && context.allowed(selected.file_path);
      },
      credential: context.credential,
      review: text => (attachment ?? source)?.review(text) === true,
    });
    this.selector = selector;
    this.#load = () => attachment ? attachment.lookup()?.toString("utf8") : readFile(selected, this.identity, () => this.authorized());
  }

  execute(input: unknown, ref: string) {
    return this.read(input, ref, this.#load);
  }
}
