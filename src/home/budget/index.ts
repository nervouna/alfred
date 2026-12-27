import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export interface OwnerSpend {
  settledTodayMicros: bigint;
  settledMonthMicros: bigint;
}

export interface BudgetPolicy {
  now(): Date;
  limits(ownerId: string): { timeZone: string; dayMicros: number; monthMicros: number };
  bindOwnerSpend?(read: () => OwnerSpend): void;
}

export interface BudgetAttempt {
  ownerId: string;
  runId: string;
  attemptId: string;
  model: string;
  purpose: string;
  maxMicros: number;
  runCapMicros: number;
}

export interface BudgetCharge extends BudgetAttempt {
  day: string;
  month: string;
  status: "held" | "dispatched" | "released" | "settled" | "unresolved";
  reason: "missing" | "excess" | "receipt interrupted" | "held at restart" | "dispatched at restart" | null;
  actualMicros: number | null;
}

function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function transition(db: DatabaseSync, sql: string, ...values: SQLInputValue[]) {
  if (db.prepare(sql).run(...values).changes !== 1) throw new Error("Budget transition was not recorded");
}

function metadata(db: DatabaseSync) {
  const row = db.prepare("SELECT version, session FROM budget_meta WHERE id = 1").get();
  if (row?.version !== 1) throw new Error("Unsupported budget version");
  return row;
}

function beginSession(db: DatabaseSync) {
  const id = randomUUID();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'budget_meta'").get()) {
    db.exec(`
      CREATE TABLE budget_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL, session TEXT NOT NULL) STRICT;
      CREATE TABLE budget_attempts (
        attemptId TEXT PRIMARY KEY,
        ownerId TEXT NOT NULL,
        runId TEXT NOT NULL,
        model TEXT NOT NULL,
        purpose TEXT NOT NULL,
        maxMicros INTEGER NOT NULL CHECK (maxMicros BETWEEN 1 AND 9007199254740991),
        runCapMicros INTEGER NOT NULL CHECK (runCapMicros BETWEEN 0 AND 9007199254740991),
        day TEXT NOT NULL,
        month TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('held', 'dispatched', 'released', 'settled', 'unresolved')),
        reason TEXT,
        actualMicros INTEGER CHECK (actualMicros BETWEEN 0 AND 9007199254740991),
        CHECK (status != 'settled' OR actualMicros IS NOT NULL)
      ) STRICT;
      CREATE INDEX budget_run ON budget_attempts(ownerId, runId);
      CREATE INDEX budget_month ON budget_attempts(ownerId, month);
      CREATE INDEX budget_status ON budget_attempts(ownerId, status);
    `);
    transition(db, "INSERT INTO budget_meta VALUES (1, 1, ?)", id);
  } else {
    metadata(db);
    transition(db, "UPDATE budget_meta SET session = ?", id);
    db.exec(`
      UPDATE budget_attempts SET reason = status || ' at restart', status = 'unresolved'
      WHERE status IN ('held', 'dispatched')
    `);
    if (db.prepare("SELECT 1 FROM budget_attempts WHERE status IN ('held', 'dispatched')").get()) {
      throw new Error("Incomplete budget recovery");
    }
  }
  return id;
}

function amount(value: number, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError("Invalid budget amount");
  return value;
}

function identity(value: string) {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || value.includes("\0")) {
    throw new TypeError("Invalid budget identity");
  }
  return value;
}

function checked({ ownerId, runId, attemptId, model, purpose, maxMicros, runCapMicros }: BudgetAttempt): BudgetAttempt {
  return {
    ownerId: identity(ownerId),
    runId: identity(runId),
    attemptId: identity(attemptId),
    model: identity(model),
    purpose: identity(purpose),
    maxMicros: amount(maxMicros, 1),
    runCapMicros: amount(runCapMicros),
  };
}

function cost(row: BudgetCharge): bigint {
  if (row.status === "released") return 0n;
  if (row.status === "settled" && row.actualMicros !== null) return BigInt(row.actualMicros);
  if (row.actualMicros !== null && row.actualMicros > row.maxMicros) return BigInt(row.actualMicros);
  return BigInt(row.maxMicros);
}

class AttemptConflict extends Error {}

export class Budget {
  readonly #db: DatabaseSync;
  readonly #session: { id: string; policy: BudgetPolicy; needsRecovery: boolean };

  constructor(db: DatabaseSync, source: BudgetPolicy | Budget) {
    this.#db = db;
    if (source instanceof Budget) {
      this.#session = source.#session;
      this.#current();
    } else {
      const id = transaction(db, () => beginSession(db));
      this.#session = { id, policy: source, needsRecovery: false };
      source.bindOwnerSpend?.(() => this.#ownerSpend());
    }
  }

  #current() {
    if (metadata(this.#db).session !== this.#session.id) throw new Error("Stale budget session");
  }

  #write<T>(action: () => T): T {
    return transaction(this.#db, () => {
      this.#current();
      return action();
    });
  }

  inspect(ownerId: string, attemptId: string): BudgetCharge | undefined {
    this.#current();
    const row = this.#db.prepare("SELECT * FROM budget_attempts WHERE ownerId = ? AND attemptId = ?")
      .get(identity(ownerId), identity(attemptId));
    if (row) return { ...row } as unknown as BudgetCharge;
  }

  #match(attempt: BudgetAttempt) {
    const request = checked(attempt);
    const row = this.inspect(request.ownerId, request.attemptId);
    if (!row || row.runId !== request.runId || row.model !== request.model || row.purpose !== request.purpose ||
      row.maxMicros !== request.maxMicros || row.runCapMicros !== request.runCapMicros) {
      throw new AttemptConflict("Unknown or conflicting budget attempt");
    }
    return row;
  }

  report(ownerId: string, runId: string) {
    return this.#report(ownerId, identity(runId));
  }

  #ownerSpend(): OwnerSpend {
    if (this.#db.isTransaction) throw new Error("Budget busy");
    const report = this.#report("owner", null);
    this.#current();
    if (this.#db.isTransaction || this.#session.needsRecovery) throw new Error("Budget unavailable");
    let { dayMicros, monthMicros } = report;
    for (const charge of report.pending) {
      if (charge.day !== report.day && charge.month !== report.month) continue;
      if (charge.status === "unresolved" || charge.reason !== null || charge.actualMicros !== null) {
        throw new Error("Unresolved spend");
      }
      const held = cost(charge);
      if (charge.day === report.day) dayMicros -= held;
      if (charge.month === report.month) monthMicros -= held;
    }
    return { settledTodayMicros: dayMicros, settledMonthMicros: monthMicros };
  }

  #report(ownerId: string, runId: string | null) {
    this.#current();
    const { policy } = this.#session;
    const { timeZone, dayMicros, monthMicros } = policy.limits(identity(ownerId));
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: identity(timeZone) }).format(policy.now().getTime());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new RangeError("Invalid budget date");
    const month = day.slice(0, 7);
    const report = {
      day, month, needsRecovery: this.#session.needsRecovery, dayCapMicros: amount(dayMicros), monthCapMicros: amount(monthMicros),
      runCapMicros: null as number | null,
      runMicros: 0n, dayMicros: 0n, monthMicros: 0n, pending: [] as BudgetCharge[],
    };
    const rows = this.#db.prepare(`
      SELECT * FROM budget_attempts
      WHERE (ownerId = ? AND runId = ?) OR (ownerId = ? AND month = ?)
        OR (ownerId = ? AND status IN ('held', 'dispatched', 'unresolved'))
      ORDER BY attemptId
    `).iterate(ownerId, runId, ownerId, month, ownerId);
    for (const row of rows) {
      const charge = row as unknown as BudgetCharge;
      const used = cost(charge);
      if (charge.runId === runId) {
        report.runCapMicros = charge.runCapMicros;
        report.runMicros += used;
      }
      if (charge.day === day) report.dayMicros += used;
      if (charge.month === month) report.monthMicros += used;
      if (charge.status !== "settled" && charge.status !== "released") report.pending.push({ ...charge });
    }
    return report;
  }

  #fits(attempt: BudgetAttempt, heldDay?: string) {
    const totals = this.report(attempt.ownerId, attempt.runId);
    if (totals.needsRecovery) return false;
    if (heldDay && totals.day !== heldDay) return false;
    if (totals.runCapMicros !== null && attempt.runCapMicros !== totals.runCapMicros) return false;
    if (totals.pending.some((row) => row.status === "unresolved")) return false;
    const extra = heldDay ? 0n : BigInt(attempt.maxMicros);
    if (totals.runMicros + extra > BigInt(attempt.runCapMicros)) return false;
    if (totals.dayMicros + extra > BigInt(totals.dayCapMicros)) return false;
    if (totals.monthMicros + extra > BigInt(totals.monthCapMicros)) return false;
    return totals;
  }

  reserve(attempt: BudgetAttempt): boolean {
    const request = checked(attempt);
    return this.#write(() => {
      const totals = this.#fits(request);
      if (!totals) return false;
      const result = this.#db.prepare(`
        INSERT INTO budget_attempts (ownerId, runId, attemptId, model, purpose, maxMicros, runCapMicros, day, month, status)
        VALUES ($ownerId, $runId, $attemptId, $model, $purpose, $maxMicros, $runCapMicros, $day, $month, 'held')
        ON CONFLICT(attemptId) DO NOTHING
      `).run({ ...request, day: totals.day, month: totals.month });
      return result.changes === 1;
    });
  }

  dispatch(attempt: BudgetAttempt): boolean {
    return this.#write(() => {
      const row = this.#match(attempt);
      if (row.status !== "held" || !this.#fits(row, row.day)) return false;
      transition(this.#db, "UPDATE budget_attempts SET status = 'dispatched' WHERE attemptId = ?", row.attemptId);
      return true;
    });
  }

  release(attempt: BudgetAttempt): boolean {
    return this.#write(() => {
      const row = this.#match(attempt);
      if (row.status !== "held") return false;
      transition(this.#db, "UPDATE budget_attempts SET status = 'released' WHERE attemptId = ?", row.attemptId);
      return true;
    });
  }

  settle(attempt: BudgetAttempt, actualMicros: number | null) {
    const reliable = actualMicros !== null && Number.isSafeInteger(actualMicros) && actualMicros >= 0;
    return this.#record(attempt, reliable ? actualMicros : null, false);
  }

  reconcile(attempt: BudgetAttempt, actualMicros: number) {
    return this.#record(attempt, amount(actualMicros), true);
  }

  #record(attempt: BudgetAttempt, actual: number | null, reconciliation: boolean): "settled" | "unresolved" {
    try {
      return this.#write(() => {
        const row = this.#match(attempt);
        if (row.actualMicros !== null && row.actualMicros !== actual) {
          const confirmingMore = reconciliation && row.status === "unresolved" && actual !== null && actual > row.actualMicros;
          if (!confirmingMore) throw new AttemptConflict("Budget receipt conflict");
        }
        if (row.status === "settled") return "settled";
        if (row.status === "held" || row.status === "released") throw new AttemptConflict(`Attempt is ${row.status}`);
        if (reconciliation && row.status !== "unresolved") throw new AttemptConflict("No unresolved charge");
        if (reconciliation && this.#session.needsRecovery) throw new AttemptConflict("Budget recovery required");
        let reason = row.reason;
        if (actual === null) reason ??= "missing";
        else if (actual > row.maxMicros) reason = "excess";
        if (this.#session.needsRecovery) reason ??= "receipt interrupted";
        const status = reason && !reconciliation ? "unresolved" : "settled";
        transition(this.#db, "UPDATE budget_attempts SET status = ?, reason = ?, actualMicros = ? WHERE attemptId = ?",
          status, reason, actual, row.attemptId);
        return status;
      });
    } catch (error) {
      if (!(error instanceof AttemptConflict)) this.#session.needsRecovery = true;
      throw error;
    }
  }
}
