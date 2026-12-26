import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import type { Question } from "../../api/schema.ts";
import { cardFor, Intent } from "./policy.ts";
import { decodeOperation, fingerprint, type Operation, type Phase, type WriteReceipt } from "./records.ts";

export { matchingReceipt, type Operation, type WriteReceipt } from "./records.ts";

function decode(row: Record<string, SQLOutputValue>) {
  return decodeOperation(row, Intent, cardFor);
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
