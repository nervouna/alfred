import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { MAX_IMAGES_PER_CALL, MAX_IMAGES_PER_TASK } from "../../agent/image.ts";
import { MEDIA_MAX_BYTES } from "../../agent/media.ts";
import { digest, type Admitted } from "./policy.ts";
import { vacant } from "./staging.ts";

function reference(intentId: string, position: number, sha256: string) {
  return digest(JSON.stringify([intentId, position, sha256]));
}

type StagedFiles = Map<string, { stat: fs.Stats; content: Buffer }>;

function ownsBatch(directory: string, original: fs.Stats, files: StagedFiles) {
  const current = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!current?.isDirectory() || current.ino !== original.ino || current.dev !== original.dev) return false;
  if (fs.realpathSync(directory) !== directory) return false;
  const entries = fs.opendirSync(directory);
  try {
    for (let i = 0; i < files.size; i++) {
      const entry = entries.readSync();
      if (!entry?.isFile()) return false;
      const staged = files.get(entry.name);
      if (!staged) return false;
      const file = path.join(directory, entry.name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== staged.stat.ino || stat.dev !== staged.stat.dev ||
          stat.size !== staged.content.length || !fs.readFileSync(file).equals(staged.content)) return false;
    }
    return entries.readSync() === null;
  } finally {
    entries.closeSync();
  }
}

const pendingCharge = `EXISTS (
  SELECT 1 FROM budget_attempts
  WHERE attemptId = media_operations.operationId AND purpose = media_operations.intentId
    AND ownerId = ? AND status = 'dispatched' AND reason IS NULL AND actualMicros IS NULL
)`;

export class MediaStore {
  readonly #db: DatabaseSync;
  readonly #session: string;

  constructor(db: DatabaseSync) {
    if (db.isTransaction) throw new Error("Media store busy");
    const session = db.prepare("SELECT session FROM budget_meta WHERE id = 1").get()?.session;
    if (typeof session !== "string" || !session) throw new Error("Missing budget session");
    this.#session = session;
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS media_operations (
        operationId TEXT PRIMARY KEY, intentId TEXT UNIQUE NOT NULL, runId TEXT NOT NULL, claimSession TEXT NOT NULL,
        folder TEXT UNIQUE, n INTEGER NOT NULL CHECK (n BETWEEN 0 AND ${MAX_IMAGES_PER_CALL}),
        dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1)),
        micros INTEGER CHECK (micros >= 0)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS media_files (
        intentId TEXT NOT NULL REFERENCES media_operations(intentId),
        position INTEGER NOT NULL CHECK (position BETWEEN 0 AND ${MAX_IMAGES_PER_CALL - 1}),
        sha256 TEXT NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY (intentId, position)
      ) STRICT;
    `);
  }

  beginDecision({ grant, intentId }: Admitted) {
    const { operationId, assignment } = grant;
    if (this.#db.isTransaction) return false;
    const decision = this.#db.prepare(`
      INSERT INTO media_operations (operationId, intentId, runId, claimSession, n)
      SELECT ?, ?, ?, session, 0 FROM budget_meta
      WHERE id = 1 AND session = ? AND NOT EXISTS (SELECT 1 FROM budget_attempts WHERE attemptId = ?)
      ON CONFLICT DO NOTHING
    `).run(operationId, intentId, assignment.turn, this.#session, operationId);
    return decision.changes === 1;
  }

  claim({ grant, intentId, folder, n }: Admitted) {
    if (this.#db.isTransaction) return false;
    const claim = this.#db.prepare(`
      UPDATE media_operations SET folder = ?, n = ?
      WHERE operationId = ? AND intentId = ? AND claimSession = ? AND folder IS NULL AND n = 0
        AND dispatched = 0 AND micros IS NULL AND EXISTS (SELECT 1 FROM budget_meta WHERE id = 1 AND session = ?)
        AND NOT EXISTS (SELECT 1 FROM budget_attempts WHERE attemptId = media_operations.operationId)
        AND NOT EXISTS (SELECT 1 FROM media_operations WHERE folder = ?)
        AND ? + (SELECT coalesce(sum(n), 0) FROM media_operations WHERE runId = ?) <= ?
    `).run(folder, n, grant.operationId, intentId, this.#session, this.#session, folder, n, grant.assignment.turn, MAX_IMAGES_PER_TASK);
    return claim.changes === 1;
  }

  release({ attempt, intentId, folder, n }: Admitted, phase: "active" | "restart") {
    if (this.#db.isTransaction) return false;
    const released = this.#db.prepare(`
      UPDATE media_operations SET folder = NULL, n = 0
      WHERE operationId = ? AND intentId = ? AND runId = ? AND folder = ? AND n = ?
        AND dispatched = 0 AND micros IS NULL AND (claimSession != ?) = ?
        AND EXISTS (SELECT 1 FROM budget_meta WHERE id = 1 AND session = ?)
        AND NOT EXISTS (SELECT 1 FROM media_files WHERE intentId = media_operations.intentId)
        AND (
          NOT EXISTS (SELECT 1 FROM budget_attempts WHERE attemptId = media_operations.operationId)
          OR EXISTS (
            SELECT 1 FROM budget_attempts
            WHERE attemptId = media_operations.operationId AND purpose = media_operations.intentId
              AND ownerId = ? AND runId = media_operations.runId AND model = ? AND maxMicros = ? AND runCapMicros = ?
              AND (
                (status = 'released' AND actualMicros IS NULL AND reason IS NULL)
                OR (status = 'settled' AND actualMicros = 0 AND reason IN ('held at restart', 'dispatched at restart'))
              )
          )
        )
    `).run(attempt.attemptId, intentId, attempt.runId, folder, n, this.#session, Number(phase === "restart"),
      this.#session, attempt.ownerId, attempt.model, attempt.maxMicros, attempt.runCapMicros);
    return released.changes === 1;
  }

  dispatch({ grant, intentId, attempt }: Admitted) {
    if (this.#db.isTransaction) return false;
    const sent = this.#db.prepare(`
      UPDATE media_operations SET dispatched = 1
      WHERE operationId = ? AND intentId = ? AND claimSession = ? AND folder IS NOT NULL
        AND dispatched = 0 AND ${pendingCharge}
    `).run(grant.operationId, intentId, this.#session, attempt.ownerId);
    return sent.changes === 1;
  }

  record({ grant, intentId, attempt }: Admitted, micros: number) {
    if (this.#db.isTransaction) return false;
    const recorded = this.#db.prepare(`
      UPDATE media_operations SET micros = ?
      WHERE operationId = ? AND intentId = ? AND dispatched = 1 AND micros IS NULL AND ${pendingCharge}
    `).run(micros, grant.operationId, intentId, attempt.ownerId);
    return recorded.changes === 1;
  }

  evidence({ grant, intentId }: Admitted) {
    if (this.#db.isTransaction) return;
    return this.#db.prepare(`
      SELECT dispatched, micros, n, folder, claimSession != ? AS previous,
        EXISTS (SELECT 1 FROM media_files WHERE intentId = media_operations.intentId) AS hasFiles
      FROM media_operations WHERE operationId = ? AND intentId = ? AND runId = ?
    `).get(this.#session, grant.operationId, intentId, grant.assignment.turn);
  }

  publish(admitted: Admitted, contents: Buffer[], current: () => boolean) {
    const { paths, workspace, folder, intentId } = admitted;
    if (contents.length !== paths.length || !current() || !vacant(admitted)) return;
    const destination = path.join(workspace, folder);
    const parent = path.dirname(destination);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const stage = fs.mkdtempSync(path.join(parent, ".media-"));
    const original = fs.lstatSync(stage);
    const files: StagedFiles = new Map();
    let moved = false;
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      const insert = this.#db.prepare("INSERT INTO media_files VALUES (?, ?, ?, ?)");
      for (const [i, bytes] of contents.entries()) {
        if (insert.run(intentId, i, digest(bytes), bytes).changes !== 1) throw new Error();
        const name = path.basename(paths[i]!);
        const file = path.join(stage, name);
        fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        files.set(name, { stat: fs.lstatSync(file), content: bytes });
      }
      if (!ownsBatch(stage, original, files) || !current() || !vacant(admitted)) throw new Error();
      fs.renameSync(stage, destination);
      moved = true;
      this.#db.exec("COMMIT");
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      if (moved && !this.references(admitted).length && ownsBatch(destination, original, files)) {
        fs.renameSync(destination, stage);
      }
      throw error;
    } finally {
      if (ownsBatch(stage, original, files)) {
        for (const name of files.keys()) fs.unlinkSync(path.join(stage, name));
        fs.rmdirSync(stage);
      }
    }
  }

  references({ intentId, paths }: Admitted) {
    const rows = this.#db.prepare(`
      SELECT position, sha256 FROM media_files WHERE intentId = ? ORDER BY position LIMIT ?
    `).all(intentId, MAX_IMAGES_PER_CALL + 1);
    if (rows.length !== paths.length) return [];
    const refs: string[] = [];
    for (const [i, row] of rows.entries()) {
      if (row.position !== i || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)) return [];
      refs.push(reference(intentId, i, row.sha256));
    }
    return refs;
  }

  read({ intentId, paths, contentType }: Admitted, position: number, ref: string) {
    const row = this.#db.prepare(`
      SELECT content FROM media_files WHERE intentId = ? AND position = ? AND length(content) BETWEEN 1 AND ?
    `).get(intentId, position, MEDIA_MAX_BYTES);
    if (!(row?.content instanceof Uint8Array)) return;
    const content = Buffer.from(row.content);
    const sha256 = digest(content);
    if (reference(intentId, position, sha256) !== ref) return;
    return { path: paths[position]!, contentType, content, bytes: content.length, sha256 };
  }
}
