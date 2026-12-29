import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { BotIdSchema, RunSchema } from "../../api/schema.ts";
import { newRunId } from "../../runs.ts";
import type { Budget, BudgetCharge } from "../budget/index.ts";
import { AssignmentSchema } from "../models/history.ts";
import type { Assignment, Choice } from "../models/index.ts";
import { Id } from "../operations/records.ts";

export const Parent = AssignmentSchema.strict().extend({
  principal: z.literal("owner"), role: z.literal("primary"), bot: BotIdSchema, turn: RunSchema.shape.id,
}).refine(scope => scope.bot === scope.conversation);
export const Text = z.string().max(2000).refine(value => value.trim() && value.isWellFormed());
export const Approval = z.strictObject({
  parent: Parent, grantId: Id, role: z.literal("specialist"), brief: Text, provider: Id, model: Id,
  expiresAt: z.int().positive(), maxMicros: z.int().positive(),
});
export type Grant = z.infer<typeof Approval>;

const State = z.enum(["queued", "starting", "running", "done", "blocked", "unresolved", "uncertain", "stopped"]);
const Reason = z.enum(["cancelled", "withdrawn", "shutdown", "restart"]);
type Reason = z.infer<typeof Reason>;

export function openStore(db: DatabaseSync, budget: Budget, parent: Assignment, runCapMicros: number, primary: Choice) {
  const { turn, principal } = parent;
  db.exec(`CREATE TABLE IF NOT EXISTS background_parents (
    id TEXT PRIMARY KEY, binding TEXT NOT NULL, session TEXT, foreground INTEGER, attemptId TEXT UNIQUE
  ) STRICT;
  CREATE TABLE IF NOT EXISTS background_children (
    sequence INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, parent TEXT NOT NULL REFERENCES background_parents(id),
    grantId TEXT UNIQUE NOT NULL, approval TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, attemptId TEXT UNIQUE, report TEXT
  ) STRICT`);
  const binding = JSON.stringify({ parent, runCapMicros, primary });
  if (db.prepare("SELECT 1 FROM background_children WHERE id = ?").get(turn)) {
    throw new Error("A background child cannot delegate");
  }
  const session = z.uuid().parse(db.prepare("SELECT session FROM budget_meta WHERE id = 1").get()?.session);
  const claimed = db.prepare(`INSERT INTO background_parents(id, binding, session) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET session = excluded.session
    WHERE binding = excluded.binding AND session IS NOT excluded.session`).run(turn, binding, session);
  if (!claimed.changes) throw new Error("Conflicting background parent");

  function current() {
    return db.isOpen && !!db.prepare(`SELECT 1 FROM background_parents p, budget_meta b
      WHERE p.id = ? AND p.session = ? AND b.session = p.session`).get(turn, session);
  }

  function read(id: string) {
    const row = db.prepare("SELECT * FROM background_children WHERE id = ? AND parent = ?").get(id, turn);
    if (!row) throw new Error("Unknown background child");
    const grant = Approval.parse(JSON.parse(String(row.approval)));
    const status = State.parse(row.status);
    const reason = Reason.nullable().parse(row.reason);
    const report = Text.nullable().parse(row.report);
    const intent = z.uuid().nullable().parse(row.attemptId);
    const charge = intent ? budget.inspect(principal, intent) : undefined;
    if (!isDeepStrictEqual(grant.parent, parent) || grant.grantId !== row.grantId ||
      (!charge && (status === "running" || status === "done" || status === "unresolved")) ||
      (charge && (charge.runId !== turn || charge.purpose !== "background." + id ||
        charge.model !== grant.model || charge.maxMicros !== grant.maxMicros || charge.runCapMicros !== runCapMicros))) {
      throw new Error("Invalid background receipt");
    }
    const attemptId = charge?.attemptId ?? null;
    const actualMicros = charge?.status === "settled" ? charge.actualMicros : null;
    if ((status === "done") !== (report !== null) || (report !== null && actualMicros === null)) {
      throw new Error("Inconsistent background report");
    }
    return { id, parentRunId: turn, grant, status, reason, attemptId, actualMicros, report };
  }

  function unused(charge: BudgetCharge | undefined) {
    if (!charge || charge.status === "released") return true;
    if (charge.reason !== "held at restart") return false;
    if (charge.status === "settled") return charge.actualMicros === 0;
    if (charge.status !== "unresolved" || charge.actualMicros !== null) return false;
    return budget.reconcile(charge, 0) === "settled";
  }

  function recover() {
    const chat = db.prepare("SELECT foreground, attemptId FROM background_parents WHERE id = ?").get(turn);
    if (chat?.attemptId) {
      const charge = budget.inspect(principal, z.uuid().parse(chat.attemptId));
      if (charge && charge.purpose === "chat" && charge.runId === turn && charge.model === primary.model &&
        charge.maxMicros === chat.foreground && charge.runCapMicros === runCapMicros) unused(charge);
    }
    const rows = db.prepare(`SELECT id FROM background_children WHERE parent = ?
      AND status IN ('queued', 'starting', 'running', 'stopped')`).all(turn);
    for (const row of rows) {
      const { id, status, attemptId } = read(RunSchema.shape.id.parse(row.id));
      const charge = attemptId ? budget.inspect(principal, attemptId) : undefined;
      const notSent = status !== "running" && unused(charge);
      if (status === "stopped") continue;
      db.prepare(`UPDATE background_children SET reason = 'restart', status = ?
        WHERE parent = ? AND id = ? AND status = ?`).run(notSent ? "stopped" : "uncertain", turn, id, status);
    }
  }

  return {
    recover,
    current,
    read,
    list() {
      const rows = db.prepare("SELECT id FROM background_children WHERE parent = ? ORDER BY sequence").all(turn);
      return rows.map(row => read(RunSchema.shape.id.parse(row.id)));
    },
    previous(grant: Grant) {
      const row = db.prepare("SELECT id, approval FROM background_children WHERE grantId = ?").get(grant.grantId);
      if (!row) return;
      if (row.approval !== JSON.stringify(grant)) throw new Error("Conflicting background grant");
      return RunSchema.shape.id.parse(row.id);
    },
    add(grant: Grant) {
      const used = db.prepare("SELECT id FROM background_children WHERE id = ? UNION SELECT id FROM background_parents WHERE id = ?");
      const id = newRunId(candidate => !!used.get(candidate, candidate));
      db.prepare(`INSERT INTO background_children(id, parent, grantId, approval, status)
        VALUES (?, ?, ?, ?, 'queued')`).run(id, turn, grant.grantId, JSON.stringify(grant));
      return id;
    },
    start() {
      const row = db.prepare(`UPDATE background_children SET status = 'starting'
        WHERE sequence = (SELECT sequence FROM background_children WHERE parent = ? AND status = 'queued'
          ORDER BY sequence LIMIT 1) RETURNING id`).get(turn);
      if (row) return read(RunSchema.shape.id.parse(row.id));
    },
    admit(id: string, attemptId: string) {
      if (id === turn) {
        return db.prepare(`UPDATE background_parents SET attemptId = ?
          WHERE id = ? AND foreground IS NOT NULL AND attemptId IS NULL`).run(attemptId, turn).changes === 1;
      }
      return db.prepare(`UPDATE background_children SET attemptId = ?
        WHERE id = ? AND parent = ? AND status = 'starting' AND attemptId IS NULL`).run(attemptId, id, turn).changes === 1;
    },
    running(id: string, attemptId: string) {
      return db.prepare(`UPDATE background_children SET status = 'running'
        WHERE id = ? AND parent = ? AND status = 'starting' AND attemptId = ?`).run(id, turn, attemptId).changes === 1;
    },
    finish(id: string, status: "done" | "blocked" | "unresolved" | "uncertain", report: string | null = null) {
      db.prepare(`UPDATE background_children SET status = ?, report = ?
        WHERE id = ? AND parent = ? AND status IN ('starting', 'running')`).run(status, report, id, turn);
    },
    stop(id: string, reason: Reason) {
      return db.prepare(`UPDATE background_children SET status = 'stopped', reason = ?
        WHERE id = ? AND parent = ? AND status IN ('queued', 'starting', 'running', 'uncertain')`).run(reason, id, turn).changes === 1;
    },
    foreground(maxMicros: number) {
      return db.prepare("UPDATE background_parents SET foreground = ? WHERE id = ? AND foreground IS NULL")
        .run(maxMicros, turn).changes === 1;
    },
    shutdown() {
      db.prepare(`UPDATE background_children SET status = 'stopped', reason = 'shutdown'
        WHERE parent = ? AND status IN ('queued', 'starting', 'running')`).run(turn);
    },
    release() {
      db.prepare("UPDATE background_parents SET session = NULL WHERE id = ? AND session = ?").run(turn, session);
    },
  };
}
