import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";

import type { Question } from "../../api/schema.ts";
import { cardFor, Id, Intent, plain } from "./policy.ts";

const Phase = z.enum(["waiting", "approved", "refused", "declined", "expired", "stopped", "uncertain", "interrupted", "written", "failed"]);
type Phase = z.infer<typeof Phase>;
const Decision = z.enum(["confirm", "decline", "other"]).nullable();
type Decision = z.infer<typeof Decision>;

const Receipt = z.strictObject({
  operationId: Id,
  intentId: z.string(),
  computerId: Id,
  outcome: z.enum(["written", "failed"]),
  bytes: z.int().nonnegative(),
});
export type WriteReceipt = z.infer<typeof Receipt>;

export interface Operation {
  intent: Intent;
  intentId: string;
  card: Question;
  phase: Phase;
  decision: Decision;
  receipt?: WriteReceipt;
}

function fingerprint(intent: Intent) {
  return createHash("sha256").update(JSON.stringify(intent)).digest("hex");
}

export function matchingReceipt(operation: Operation, value: unknown) {
  if (!plain(value)) return;
  const receipt = Receipt.safeParse(value).data;
  const { intent, intentId } = operation;
  if (!receipt || receipt.intentId !== intentId || receipt.operationId !== intent.operationId) return;
  if (receipt.computerId !== intent.call.input.computer) return;
  const expected = receipt.outcome === "written" ? Buffer.byteLength(intent.call.input.content) : 0;
  if (receipt.bytes === expected) return receipt;
}

function validDecision(phase: Phase, decision: Decision) {
  if (phase === "waiting") return decision === null;
  if (phase === "declined") return decision === "decline";
  if (phase === "refused") return decision !== "decline";
  if (phase === "stopped" || phase === "expired") return decision === null || decision === "confirm";
  return decision === "confirm";
}

function decode(row: Record<string, SQLOutputValue>): Operation {
  const intent = Intent.parse(JSON.parse(String(row.intent)));
  const intentId = fingerprint(intent);
  const card = cardFor(intent);
  if (row.operation_id !== intent.operationId || row.intent_id !== intentId || row.intent !== JSON.stringify(intent)) throw new Error();
  if (!card || row.card !== JSON.stringify(card)) throw new Error();
  const phase = Phase.parse(row.phase);
  const decision = Decision.parse(row.decision);
  if (!validDecision(phase, decision)) throw new Error();
  const operation: Operation = { intent, intentId, card, phase, decision };
  if (phase === "written" || phase === "failed") {
    const receipt = matchingReceipt(operation, JSON.parse(String(row.receipt)));
    if (!receipt || receipt.outcome !== phase || row.receipt !== JSON.stringify(receipt)) throw new Error();
    operation.receipt = receipt;
  } else if (row.receipt !== null) {
    throw new Error();
  }
  return operation;
}

export class OperationStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.transaction(() => {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'operation_*'").all();
      if (!tables.length) {
        db.exec(`
          CREATE TABLE operation_schema(version INTEGER PRIMARY KEY) STRICT;
          INSERT INTO operation_schema VALUES (1);
          CREATE TABLE operation_writes (
            operation_id TEXT PRIMARY KEY,
            intent_id TEXT NOT NULL,
            intent TEXT NOT NULL,
            card TEXT NOT NULL,
            phase TEXT NOT NULL,
            decision TEXT,
            receipt TEXT
          ) STRICT;
        `);
      }
      const versions = db.prepare("SELECT version FROM operation_schema").all();
      if (versions.length !== 1 || versions[0]?.version !== 1) throw new Error();
      db.prepare("SELECT operation_id, intent_id, intent, card, phase, decision, receipt FROM operation_writes LIMIT 0").all();
    });
  }

  transaction<T>(action: () => T): T {
    const db = this.#db;
    if (!db.isOpen || db.isTransaction) throw new Error("Operation storage unavailable");
    try {
      db.exec("BEGIN IMMEDIATE");
      const result = action();
      db.exec("COMMIT");
      return result;
    } catch {
      if (db.isOpen && db.isTransaction) db.exec("ROLLBACK");
      throw new Error("Operation storage unavailable");
    }
  }

  get(id: string) {
    const row = this.#db.prepare("SELECT * FROM operation_writes WHERE operation_id = ?").get(id);
    if (row) return decode(row);
  }

  unresolved() {
    const rows = this.#db.prepare("SELECT * FROM operation_writes WHERE phase IN ('waiting', 'approved', 'uncertain', 'interrupted') ORDER BY rowid").all();
    return rows.map(decode);
  }

  insert(intent: Intent, card: Question): Operation {
    const intentId = fingerprint(intent);
    const inserted = this.#db.prepare(`
      INSERT INTO operation_writes (operation_id, intent_id, intent, card, phase)
      VALUES (?, ?, ?, ?, 'waiting')
    `).run(intent.operationId, intentId, JSON.stringify(intent), JSON.stringify(card));
    if (inserted.changes !== 1) throw new Error();
    return { intent, intentId, card, phase: "waiting", decision: null };
  }

  transition(operation: Operation, phase: Phase, decision = operation.decision): Operation {
    const changed = this.#db.prepare(`
      UPDATE operation_writes SET phase = ?, decision = ?
      WHERE operation_id = ? AND intent_id = ? AND phase = ?
    `).run(phase, decision, operation.intent.operationId, operation.intentId, operation.phase);
    if (changed.changes !== 1) throw new Error();
    return { ...operation, phase, decision };
  }

  settle(operation: Operation, receipt: WriteReceipt): Operation {
    const changed = this.#db.prepare(`
      UPDATE operation_writes SET phase = ?, receipt = ?
      WHERE operation_id = ? AND intent_id = ? AND phase = ?
    `).run(receipt.outcome, JSON.stringify(receipt), operation.intent.operationId, operation.intentId, operation.phase);
    if (changed.changes !== 1) throw new Error();
    return { ...operation, phase: receipt.outcome, receipt };
  }
}
