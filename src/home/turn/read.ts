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

const limit = 4096;
const selection = z.strictObject({
  workspace: z.string(),
  runId: z.string(),
  deviceId: z.string(),
  actor: z.literal("main"),
  provider: z.string(),
  model: z.string(),
  file_path: z.string().regex(/^notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/).refine(path => path !== "notes/alfred.md"),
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

function identity({ workspace, file_path }: Selection) {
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

function readFile(note: Selection, expected: string, authorized: () => boolean) {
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

function digest(...fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function recordSelection(db: DatabaseSync, note: Selection, binding: string, identity: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS turn_reads (
      run TEXT PRIMARY KEY, binding TEXT NOT NULL, identity TEXT NOT NULL,
      attempt TEXT UNIQUE, content TEXT, receipt TEXT
    ) STRICT`);
    const audit = db.prepare("INSERT INTO turn_devices VALUES (?, 'read', ?)").run(note.runId, note.deviceId);
    const saved = db.prepare("INSERT INTO turn_reads (run, binding, identity) VALUES (?, ?, ?)").run(note.runId, binding, identity);
    requireRead(audit.changes === 1 && saved.changes === 1);
    db.exec("COMMIT");
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

export class SelectedNote {
  readonly selector?: string;
  readonly #db: DatabaseSync;
  readonly #context: ReadContext;
  readonly #note: Selection;
  readonly #binding: string;
  readonly #identity: string;

  constructor(db: DatabaseSync, context: ReadContext) {
    this.#db = db;
    this.#context = context;
    const { runId, workspace, deviceId, choice, source, attachment } = context;
    let note: Selection | undefined;
    if (attachment) {
      requireRead(!source && attachment.authorized());
      this.selector = "attachments/" + runId + ".txt";
      note = {
        runId, workspace, deviceId, actor: "main", provider: choice.provider, model: choice.model,
        file_path: attachment.evidence.file.path,
      };
    } else {
      note = selection.safeParse(source?.current()).data;
    }
    requireRead(note && note.runId === runId && note.workspace === workspace && note.deviceId === deviceId);
    requireRead(note.provider === choice.provider && note.model === choice.model && choice.disclose.includes("tool"));
    this.#note = note;
    this.#binding = JSON.stringify({ ...note, selector: this.selector });
    requireRead(context.allowed(note.file_path) && this.#safe(note.file_path));
    const audit = db.prepare("SELECT device FROM turn_devices WHERE run = ? AND action = 'read'").get(runId);
    if (audit) {
      requireRead(audit.device === deviceId);
      const saved = db.prepare("SELECT binding, identity FROM turn_reads WHERE run = ?").get(runId);
      requireRead(saved?.binding === this.#binding && typeof saved.identity === "string");
      this.#identity = saved.identity;
      if (attachment) requireRead(this.#identity === JSON.stringify(attachment.evidence));
    } else {
      requireRead(!db.prepare("SELECT 1 FROM turn_calls WHERE run = ?").get(runId));
      this.#identity = JSON.stringify(attachment?.evidence ?? identity(note));
      recordSelection(db, note, this.#binding, this.#identity);
    }
    requireRead(this.authorized());
  }

  authorized() {
    const { source, attachment, allowed } = this.#context;
    const audit = this.#db.prepare("SELECT device FROM turn_devices WHERE run = ? AND action = 'read'").get(this.#note.runId);
    const current = attachment ? attachment.authorized() : isDeepStrictEqual(source?.current(), this.#note);
    return audit?.device === this.#note.deviceId && current && allowed(this.#note.file_path);
  }

  #input() {
    return { file_path: this.selector ?? this.#note.file_path };
  }

  matches(input: unknown) {
    return plain(input) && isDeepStrictEqual(input, this.#input());
  }

  #request() {
    const row = this.#db.prepare(`
      SELECT id, request, response FROM turn_calls WHERE run = ? AND phase = 'initial' AND response IS NOT NULL
    `).get(this.#note.runId);
    const input = this.#input();
    const response = JSON.stringify({ kind: "read", input });
    requireRead(row?.response === response && typeof row.id === "string" && typeof row.request === "string");
    return { id: row.id, ref: "read." + row.request, input, response };
  }

  #safe(text: string) {
    return !unsafeCharacter(text) && !looksLikeSecret(text) && !/\bBearer\s+\S+/i.test(text) && !this.#context.credential(text);
  }

  execute(input: unknown, ref: string) {
    if (!this.matches(input) || !this.authorized()) return false;
    try {
      const request = this.#request();
      if (request.ref !== ref) return false;
      if (this.result()) return true;
      const claim = this.#db.prepare(`
        UPDATE turn_reads SET attempt = ? WHERE run = ? AND attempt IS NULL AND binding = ? AND identity = ?
      `).run(request.id, this.#note.runId, this.#binding, this.#identity);
      requireRead(claim.changes === 1);
      const { attachment } = this.#context;
      const text = attachment ? attachment.lookup()?.toString("utf8") : readFile(this.#note, this.#identity, () => this.authorized());
      requireRead(text && this.#safe(text) && this.authorized());
      const receipt = digest(this.#binding, this.#identity, request.id, request.ref, request.response, text);
      const saved = this.#db.prepare(`
        UPDATE turn_reads SET content = ?, receipt = ?
        WHERE run = ? AND attempt = ? AND content IS NULL AND receipt IS NULL
      `).run(text, receipt, this.#note.runId, request.id);
      return saved.changes === 1;
    } catch {
      return false;
    }
  }

  result(): PublicFact | undefined {
    const row = this.#db.prepare("SELECT * FROM turn_reads WHERE run = ?").get(this.#note.runId);
    requireRead(row && row.binding === this.#binding && row.identity === this.#identity);
    if (row.attempt === null && row.content === null && row.receipt === null) {
      requireRead(!this.#db.prepare("SELECT 1 FROM turn_calls WHERE run = ? AND phase = 'result'").get(this.#note.runId));
      return;
    }
    const { id, ref, input, response } = this.#request();
    const text = row.content;
    requireRead(row.attempt === id && typeof text === "string" && this.authorized() && this.#safe(text));
    requireRead(row.receipt === digest(this.#binding, this.#identity, id, ref, response, text));
    return {
      kind: "tool", ref, name: "Read", input: { text: JSON.stringify(input) },
      outcome: { state: "success", text },
    };
  }

  reviewed(text: string) {
    const reviewer = this.#context.attachment ?? this.#context.source;
    return !!this.result() && this.#safe(text) && reviewer?.review(text) === true && this.authorized();
  }
}
