import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { JournalEvent } from "../journal/index.ts";

const Charge = z.strictObject({
  model: z.string().min(1).nullable(),
  micros: z.int().nonnegative().refine((micros) => Math.round(micros / 1_000_000 * 1_000_000) === micros),
  unresolved: z.boolean(),
});

export function deliveryCharge(db: DatabaseSync, fact: JournalEvent, read: () => z.infer<typeof Charge>) {
  if (db.isTransaction) throw new Error("Delivery storage busy");
  db.exec(`CREATE TABLE IF NOT EXISTS gateway_charges (
    runId TEXT PRIMARY KEY, version INTEGER NOT NULL, identity TEXT NOT NULL, charge TEXT NOT NULL
  ) STRICT`);
  const { principal, conversationId, runId, id, at, kind } = fact;
  const identity = JSON.stringify([principal, conversationId, runId, id, at, kind]);
  const row = db.prepare("SELECT * FROM gateway_charges WHERE runId = ?").get(runId);
  if (row) {
    if (row.version !== 1 || row.identity !== identity || typeof row.charge !== "string") {
      throw new Error("Incompatible delivery record");
    }
    return Charge.parse(JSON.parse(row.charge));
  }
  const charge = Charge.parse(read());
  const inserted = db.prepare("INSERT INTO gateway_charges (runId, version, identity, charge) VALUES (?, 1, ?, ?)")
    .run(runId, identity, JSON.stringify(charge));
  if (inserted.changes !== 1) throw new Error("Delivery not persisted");
  return charge;
}
