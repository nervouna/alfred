import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { resolveInside } from "../../agent/guard.ts";
import { looksLikeSecret } from "../../agent/memory.ts";
import type { FileRef, UploadResult } from "../../api/schema.ts";
import { localDate, sanitizeFileName } from "../../files.ts";
import { plain } from "../operations/policy.ts";
import type { TurnHome } from "../turn/index.ts";

type Owner = Pick<TurnHome, "authorizeApp" | "containsCredential">;
type Reply = { status: 201; body: UploadResult } | { status: 400 | 403 | 500; body: { error: string } };

const table = `CREATE TABLE upload_receipts (
  path TEXT PRIMARY KEY,
  receipt TEXT NOT NULL,
  content BLOB NOT NULL
) STRICT`;

function privateDirectory(directory: string) {
  if (!path.isAbsolute(directory) || fs.realpathSync(directory) !== directory) throw new Error("Private directory required");
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error("Private directory required");
  return stat;
}

function sameFile(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function openStore(file: string) {
  const flags = fs.constants.O_RDONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const fd = fs.openSync(file, flags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error("Private receipt store required");
    const db = new DatabaseSync(file);
    try {
      const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'upload_receipts'").get();
      if (!schema) db.exec(table);
      else if (schema.sql !== table) throw new Error("Unsupported receipt store");
      return { db, stat, file };
    } catch (error) {
      db.close();
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function metadata(deviceId: string, relative: string, content: Buffer) {
  const file = { path: relative, kind: "file" } as const;
  const sha256 = createHash("sha256").update(content).digest("hex");
  return { version: 1, principal: "owner", deviceId, file, bytes: content.length, sha256 } as const;
}

export type UploadReceipt = ReturnType<typeof metadata> & { content: Buffer };

function safe(text: string, home: Owner) {
  if (!text.trim() || unsafeCharacter(text) || /[\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800\ufffd]/u.test(text)) return false;
  return !looksLikeSecret(text) && !/\bBearer\s+\S+/i.test(text) && !home.containsCredential(text);
}

export class HomeUploads {
  readonly maxBytes = 4096;
  readonly #home: Owner;
  readonly #directory: string;
  readonly #workspace: string;
  readonly #root: fs.Stats;
  readonly #store: ReturnType<typeof openStore>;

  constructor({ directory, workspace, home }: { directory: string; workspace: string; home: Owner }) {
    privateDirectory(directory);
    this.#root = privateDirectory(workspace);
    if (directory === workspace || directory.startsWith(workspace + path.sep)) throw new Error("Separate receipt store required");
    this.#directory = directory;
    this.#workspace = workspace;
    this.#home = home;
    this.#store = openStore(path.join(directory, "uploads.sqlite"));
  }

  close() {
    this.#store.db.close();
  }

  #authorized(deviceId: string) {
    const { db, file, stat } = this.#store;
    if (!db.isOpen || !this.#home.authorizeApp(deviceId)) return false;
    privateDirectory(this.#directory);
    const current = fs.lstatSync(file);
    return sameFile(current, stat) && current.nlink === 1 && !(current.mode & 0o077);
  }

  lookup(principal: string, deviceId: string, file: FileRef): UploadReceipt | undefined {
    try {
      if (principal !== "owner" || this.#store.db.isTransaction || !this.#authorized(deviceId)) return;
      if (!plain(file) || Object.keys(file).length !== 2 || file.kind !== "file" || typeof file.path !== "string") return;
      const receipt = this.#read(deviceId, file.path);
      if (!receipt || !this.#valid(file.path, receipt.content)) return;
      if (this.#authorized(deviceId)) return receipt;
    } catch {
      return;
    }
  }

  #read(deviceId: string, relative: string): UploadReceipt | undefined {
    const row = this.#store.db.prepare(`
      SELECT receipt, content FROM upload_receipts WHERE path = ? AND length(content) BETWEEN 1 AND ?
    `).get(relative, this.maxBytes);
    if (!row || !(row.content instanceof Uint8Array)) return;
    const content = Buffer.from(row.content);
    const receipt = metadata(deviceId, relative, content);
    if (row.receipt === JSON.stringify(receipt)) return { ...receipt, content };
  }

  #valid(relative: string, content: Buffer) {
    if (!/^inbox\/\d{4}-\d{2}-\d{2}\/[^/\\]+\.txt$/iu.test(relative)) return false;
    if (!content.length || content.length > this.maxBytes || !isUtf8(content)) return false;
    return safe(path.basename(relative), this.#home) && safe(content.toString("utf8"), this.#home);
  }

  #available(name: string) {
    const dir = path.join(this.#workspace, "inbox", localDate());
    if (!sameFile(this.#root, privateDirectory(this.#workspace)) || resolveInside(this.#workspace, dir) !== dir) {
      throw new Error("Invalid inbox");
    }
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const reserved = this.#store.db.prepare("SELECT 1 FROM upload_receipts WHERE path = ?");
    const { name: stem, ext } = path.parse(name);
    for (let i = 0; ; i++) {
      const file = path.join(dir, i ? stem + "-" + i + ext : name);
      const relative = path.relative(this.#workspace, file);
      if (!reserved.get(relative) && !fs.lstatSync(file, { throwIfNoEntry: false })) return relative;
    }
  }

  publish(deviceId: string, name: string, content: Buffer): Reply {
    const denied = { status: 403, body: { error: "an authorized app device is required" } } as const;
    const invalid = { status: 400, body: { error: "unsupported upload" } } as const;
    const { db } = this.#store;
    try {
      if (!this.#authorized(deviceId)) return denied;
      if (path.extname(name).toLowerCase() !== ".txt" || !safe(name, this.#home)) return invalid;
      db.exec("BEGIN IMMEDIATE");
      try {
        const relative = this.#available(sanitizeFileName(name, ""));
        if (!this.#valid(relative, content)) return invalid;
        const receipt = metadata(deviceId, relative, content);
        const insert = db.prepare("INSERT INTO upload_receipts VALUES (?, ?, ?)");
        if (insert.run(relative, JSON.stringify(receipt), content).changes !== 1) throw new Error();
        const saved = this.#read(deviceId, relative);
        if (!saved || !saved.content.equals(content)) throw new Error();
        this.#publishFile(relative, content, deviceId);
        return { status: 201, body: { file: receipt.file } };
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    } catch {
      return { status: 500, body: { error: "upload unavailable" } };
    }
  }

  #publishFile(relative: string, content: Buffer, deviceId: string) {
    const file = path.join(this.#workspace, relative);
    const temp = path.join(this.#directory, ".upload-" + randomUUID() + ".part");
    let published: fs.Stats | undefined;
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd);
        if (!sameFile(this.#root, privateDirectory(this.#workspace)) || resolveInside(this.#workspace, relative) !== file) throw new Error();
        fs.linkSync(temp, file);
        published = stat;
      } finally {
        fs.closeSync(fd);
        fs.unlinkSync(temp);
      }
      if (!sameFile(fs.lstatSync(file), published) || !this.#authorized(deviceId)) throw new Error();
      this.#store.db.exec("COMMIT");
    } catch (error) {
      if (published && sameFile(fs.lstatSync(file), published)) fs.unlinkSync(file);
      throw error;
    }
  }
}
