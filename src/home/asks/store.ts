import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { ASK_TIMEOUT_MS, MAX_ASKS_PER_RUN } from "../../agent/config.ts";
import { digest, type Prepared } from "./policy.ts";

const Row = z.object({
  id: z.string(),
  request: z.string(),
  runId: z.string(),
  questionId: z.uuid(),
  question: z.string(),
  identity: z.string(),
  status: z.enum(["queued", "waiting", "approved", "declined", "cancelled", "refused", "expired", "uncertain", "done"]),
  ticket: z.int().positive().nullable(),
  tapped: z.int().nonnegative().nullable(),
  claim: z.string().nullable(),
  result: z.string().nullable(),
  receipt: z.string().nullable(),
});

export type Row = z.infer<typeof Row>;

function receipt(row: Row, result: string) {
  return digest([row.identity, row.ticket, row.tapped, row.claim, result]);
}

const triggers = ["INSERT", "UPDATE", "DELETE"].map((event) =>
  `CREATE TRIGGER home_asks_${event.toLowerCase()} AFTER ${event} ON home_asks_v1
   BEGIN UPDATE home_asks_meta SET changed = 1; END`);

export class AskStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#atomic(() => {
      const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'home_asks_*'").get();
      if (existing) return;
      db.exec(`
        CREATE TABLE home_asks_meta (version INTEGER PRIMARY KEY CHECK(version = 1), changed INTEGER NOT NULL) STRICT;
        INSERT INTO home_asks_meta VALUES (1, 0);
        CREATE TABLE home_asks_v1 (
          sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, request TEXT NOT NULL, runId TEXT NOT NULL,
          questionId TEXT NOT NULL UNIQUE, question TEXT NOT NULL, identity TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL, shown INTEGER NOT NULL DEFAULT 0 CHECK(shown IN (0, 1)),
          ticket INTEGER UNIQUE, tapped INTEGER, claim TEXT UNIQUE, result TEXT, receipt TEXT,
          CHECK ((ticket IS NULL) = (tapped IS NULL)),
          CHECK (status = 'refused' OR (ticket IS NOT NULL) = (status IN ('approved', 'expired', 'uncertain', 'done'))),
          CHECK (status = 'refused' OR shown = (status != 'queued')),
          CHECK ((claim IS NOT NULL) = (status IN ('uncertain', 'done'))),
          CHECK ((result IS NOT NULL) = (status = 'done'))
        ) STRICT;
        CREATE UNIQUE INDEX home_asks_card ON home_asks_v1(runId) WHERE status = 'waiting';
        CREATE UNIQUE INDEX home_asks_slot ON home_asks_v1(status) WHERE status = 'uncertain';
        CREATE INDEX home_asks_tickets ON home_asks_v1(status, ticket);
        CREATE INDEX home_asks_run ON home_asks_v1(runId, sequence);
      `);
      for (const sql of triggers) db.exec(sql);
    });
  }

  #atomic<T>(action: () => T): T {
    const db = this.#db;
    if (!db.isOpen || db.isTransaction) throw new Error("Ask storage unavailable");
    try {
      db.exec("BEGIN IMMEDIATE");
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch {
      if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
      throw new Error("Ask storage unavailable");
    }
  }

  transaction<T>(action: () => T) {
    return this.#atomic(() => {
      const db = this.#db;
      const checks = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'home_asks_v1'").all();
      const installed = new Set(checks.map((check) => check.sql));
      if (checks.length !== triggers.length || !triggers.every((sql) => installed.has(sql))) return;
      const marker = db.prepare("SELECT changed FROM home_asks_meta WHERE version = 1").get();
      if (marker?.changed !== 0) return;
      const result = action();
      db.exec("UPDATE home_asks_meta SET changed = 0 WHERE changed = 1");
      return result;
    });
  }

  get(id: string) {
    const stored = this.#db.prepare("SELECT * FROM home_asks_v1 WHERE id = ?").get(id);
    if (!stored) return;
    const row = Row.parse(stored);
    const expected = row.result === null ? null : receipt(row, row.result);
    if (row.receipt !== expected) throw new Error();
    return row;
  }

  question(runId: string, questionId: string) {
    const row = this.#db.prepare("SELECT id FROM home_asks_v1 WHERE runId = ? AND questionId = ? AND shown")
      .get(runId, questionId);
    if (typeof row?.id === "string") return this.get(row.id);
  }

  interrupt(runId: string, now: number) {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid interruption time");
    this.expire(now);
    this.#db.prepare(`
      UPDATE home_asks_v1 SET status = CASE WHEN status = 'waiting' THEN 'cancelled' ELSE 'refused' END
      WHERE runId = ? AND status IN ('queued', 'waiting', 'approved')
    `).run(runId);
    return true;
  }

  reserve({ request, question, identity }: Prepared) {
    const inserted = this.#db.prepare(`
      INSERT INTO home_asks_v1 (id, request, runId, questionId, question, identity, status)
      SELECT ?, ?, ?, ?, ?, ?, 'queued'
      WHERE (SELECT COUNT(*) FROM home_asks_v1 WHERE runId = ? AND (shown OR status = 'queued')) < ?
    `).run(request.id, JSON.stringify(request), request.runId, question.id, JSON.stringify(question), identity, request.runId, MAX_ASKS_PER_RUN);
    if (inserted.changes === 1) return this.get(request.id);
  }

  show(row: Row) {
    const shown = this.#db.prepare(`
      UPDATE home_asks_v1 SET shown = 1, status = 'waiting'
      WHERE identity = ? AND status = 'queued' AND sequence = (
        SELECT MIN(sequence) FROM home_asks_v1 WHERE runId = ? AND status IN ('waiting', 'queued')
      )
    `).run(row.identity, row.runId);
    return shown.changes === 1;
  }

  close(row: Row, status: "declined" | "cancelled" | "refused") {
    const changed = this.#db.prepare(`
      UPDATE home_asks_v1 SET status = ? WHERE identity = ? AND status = ?
    `).run(status, row.identity, row.status);
    if (changed.changes !== 1) throw new Error();
    return { status };
  }

  approve(row: Row, now: number) {
    const changed = this.#db.prepare(`
      UPDATE home_asks_v1 SET status = 'approved', tapped = ?,
        ticket = (SELECT COALESCE(MAX(ticket), 0) + 1 FROM home_asks_v1)
      WHERE identity = ? AND status = 'waiting'
    `).run(now, row.identity);
    if (changed.changes !== 1) throw new Error();
  }

  expire(now: number) {
    this.#db.prepare(`
      UPDATE home_asks_v1 SET status = 'expired' WHERE status = 'approved' AND tapped <= ?
    `).run(now - ASK_TIMEOUT_MS);
  }

  claim(row: Row, claimId: string) {
    const claimed = this.#db.prepare(`
      UPDATE home_asks_v1 SET status = 'uncertain', claim = ?
      WHERE identity = ? AND status = 'approved'
        AND ticket = (SELECT MIN(ticket) FROM home_asks_v1 WHERE status = 'approved')
        AND NOT EXISTS (SELECT 1 FROM home_asks_v1 WHERE status = 'uncertain')
    `).run(digest(claimId), row.identity);
    return claimed.changes === 1;
  }

  reject(row: Row, claimId: string) {
    const changed = this.#db.prepare(`
      UPDATE home_asks_v1 SET status = 'refused', claim = NULL
      WHERE identity = ? AND claim = ? AND status = 'uncertain'
    `).run(row.identity, digest(claimId));
    return changed.changes === 1;
  }

  complete(row: Row, result: string) {
    const text = JSON.stringify(result);
    const changed = this.#db.prepare(`
      UPDATE home_asks_v1 SET status = 'done', result = ?, receipt = ?
      WHERE identity = ? AND status = 'uncertain' AND claim = ?
    `).run(text, receipt(row, text), row.identity, row.claim);
    if (changed.changes !== 1) throw new Error();
  }
}
