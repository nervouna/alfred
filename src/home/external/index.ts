import { addAbortListener } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { QuestionOutcome } from "../../agent/questions.ts";
import type { Question } from "../../api/schema.ts";
import { Budget } from "../budget/index.ts";
import { decision, plain } from "../operations/policy.ts";
import {
  authority, measure, parseOperation, prepare, validateOffer,
  type Authorization, type ExternalOperation, type ExternalReceipt, type ExternalRequest, type Policy, type Prepared,
} from "./policy.ts";

export type { ExternalOperation, ExternalReceipt, ExternalRequest };

export interface ExternalHost {
  offer: unknown;
  timeZone: string;
  now(): Date;
  current(): Authorization | undefined;
  ask?(operationId: string, card: Question, signal: AbortSignal): Promise<{ operationId: string; outcome: QuestionOutcome }>;
  call(request: ExternalRequest, signal: AbortSignal): Promise<ExternalReceipt | undefined>;
  verify?(operationId: string, intentId: string): ExternalReceipt | undefined;
}

export interface ExternalResult {
  operationId: string;
  status: "settled" | "refused" | "uncertain";
  count: number;
}

async function interruptible<T>(signal: AbortSignal, start: () => Promise<T>) {
  if (signal.aborted) return;
  const cancelled = Promise.withResolvers<undefined>();
  const listener = addAbortListener(signal, () => cancelled.resolve(undefined));
  try {
    return await Promise.race([start(), cancelled.promise]);
  } catch {
    return undefined;
  } finally {
    listener[Symbol.dispose]();
  }
}

export class MeteredExternal {
  readonly #db: DatabaseSync;
  readonly #budget: Budget;
  readonly #policy: Policy;
  readonly #host: ExternalHost;
  readonly #account: string;

  constructor(db: DatabaseSync, host: ExternalHost, peer?: MeteredExternal) {
    this.#policy = validateOffer(host.offer);
    const { offer } = this.#policy;
    this.#db = db;
    this.#host = { ...host };
    this.#account = "external:" + offer.name;
    if (peer && (!isDeepStrictEqual(peer.#policy.offer, offer) || peer.#host.timeZone !== host.timeZone)) {
      throw new Error("Incompatible external session");
    }
    if (db.isTransaction) throw new Error("External ledger busy");
    const hasLedger = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'budget_meta'").get();
    if (hasLedger && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'external_operations'").get()) {
      throw new Error("A dedicated external ledger is required");
    }
    db.exec(`CREATE TABLE IF NOT EXISTS external_operations (
      operationId TEXT PRIMARY KEY, intentId TEXT NOT NULL, account TEXT NOT NULL,
      dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1))
    ) STRICT`);
    const account = db.prepare("SELECT account FROM external_operations LIMIT 1").get();
    if (account && account.account !== this.#account) throw new Error("Incompatible external account");
    const monthMicros = offer.maxUsdPerMonth * 1_000_000;
    this.#budget = new Budget(db, peer ? peer.#budget : {
      now: host.now,
      limits: () => ({ timeZone: host.timeZone, dayMicros: monthMicros, monthMicros }),
    });
  }

  inspect(operationId: string) {
    return this.#budget.inspect(this.#account, operationId);
  }

  report(runId: string) {
    return this.#budget.report(this.#account, runId);
  }

  #current(prepared: Prepared, signal: AbortSignal, expiresAt: number) {
    try {
      const { assignment, attempt, revision } = prepared;
      if (authority(this.#host.current, assignment, attempt.model) !== revision) return false;
      if (!isDeepStrictEqual(this.#host.offer, this.#policy.offer)) return false;
      return this.#host.now().getTime() < expiresAt && !signal.aborted;
    } catch {
      return false;
    }
  }

  #claim({ attempt }: Prepared) {
    if (this.#db.isTransaction || this.inspect(attempt.attemptId)) return false;
    const claim = this.#db.prepare(`
      INSERT INTO external_operations (operationId, intentId, account) VALUES (?, ?, ?)
      ON CONFLICT(operationId) DO NOTHING
    `).run(attempt.attemptId, attempt.purpose, this.#account);
    return claim.changes === 1 && this.#budget.reserve(attempt);
  }

  #withinLimit({ attempt, price }: Prepared) {
    if (price.maxPerRun === undefined) return true;
    const row = this.#db.prepare(`
      SELECT count(*) AS calls FROM budget_attempts AS charge
      WHERE ownerId = ? AND runId = ? AND model = ? AND status != 'released'
        AND NOT EXISTS (
          SELECT 1 FROM external_operations AS op
          WHERE op.operationId = charge.attemptId AND op.intentId = charge.purpose AND op.account = charge.ownerId
            AND op.dispatched = 0 AND charge.status = 'settled' AND charge.actualMicros = 0
            AND charge.reason IN ('held at restart', 'dispatched at restart')
        )
    `).get(this.#account, attempt.runId, attempt.model);
    return typeof row?.calls === "number" && row.calls <= price.maxPerRun;
  }

  #markDispatch({ operationId, intentId }: ExternalRequest) {
    if (this.#db.isTransaction) return false;
    const marked = this.#db.prepare(`
      UPDATE external_operations SET dispatched = 1
      WHERE operationId = ? AND intentId = ? AND account = ? AND dispatched = 0
        AND EXISTS (
          SELECT 1 FROM budget_attempts AS charge
          WHERE charge.attemptId = external_operations.operationId AND charge.purpose = external_operations.intentId
            AND charge.ownerId = external_operations.account AND charge.status = 'dispatched'
            AND charge.reason IS NULL AND charge.actualMicros IS NULL
        )
    `).run(operationId, intentId, this.#account);
    return marked.changes === 1;
  }

  async execute(operation: ExternalOperation, call: unknown): Promise<ExternalResult> {
    const parsed = parseOperation(operation);
    const operationId = parsed?.operationId ?? "";
    const refused = { operationId, status: "refused", count: 0 } as const;
    if (!parsed) return refused;
    const { signal } = parsed;
    const { ask, current } = this.#host;
    let prepared: Prepared | undefined;
    let held = false;
    let dispatched = false;
    let expiresAt: number;
    try {
      prepared = prepare(this.#policy, parsed, call, current, Boolean(ask));
      if (!prepared || !this.#claim(prepared)) return refused;
      held = true;
      expiresAt = this.#host.now().getTime() + 600000;
      if (!this.#withinLimit(prepared) || !this.#current(prepared, signal, expiresAt)) return refused;
      const { card, attempt } = prepared;
      if (card) {
        if (!ask) return refused;
        const reply = await interruptible(signal, () => ask(operationId, structuredClone(card), signal));
        if (!plain(reply) || Object.keys(reply).length !== 2 || reply.operationId !== operationId) return refused;
        if (decision(card, reply.outcome) !== "confirm") return refused;
      }
      if (!this.#current(prepared, signal, expiresAt)) return refused;
      dispatched = this.#budget.dispatch(attempt);
      if (!dispatched) return refused;
    } catch {
      return refused;
    } finally {
      if (prepared && held && !dispatched) {
        try {
          this.#budget.release(prepared.attempt);
        } catch {
          return refused;
        }
      }
    }
    return this.#send(prepared, signal, expiresAt);
  }

  async #send(prepared: Prepared, signal: AbortSignal, expiresAt: number): Promise<ExternalResult> {
    const { request, attempt } = prepared;
    const { operationId } = request;
    const uncertain = { operationId, status: "uncertain", count: 0 } as const;
    try {
      if (!this.#markDispatch(request)) return uncertain;
    } catch {
      return uncertain;
    }
    let usage;
    try {
      if (this.#current(prepared, signal, expiresAt) && this.inspect(operationId)?.status === "dispatched") {
        const receipt = await interruptible(signal, () => this.#host.call(request, signal));
        if (this.#current(prepared, signal, expiresAt)) usage = measure(prepared, receipt);
      }
    } catch {
      usage = undefined;
    }
    try {
      const status = this.#budget.settle(attempt, usage?.micros ?? null);
      if (status !== "settled" || !usage || signal.aborted) return uncertain;
      return { operationId, status, count: usage.count };
    } catch {
      return uncertain;
    }
  }

  reconcile(operation: ExternalOperation, call: unknown): boolean {
    try {
      const { current, verify } = this.#host;
      const parsed = parseOperation(operation);
      if (!parsed || !isDeepStrictEqual(this.#host.offer, this.#policy.offer)) return false;
      const prepared = prepare(this.#policy, parsed, call, current, Boolean(this.#host.ask));
      if (!prepared) return false;
      const { operationId, intentId } = prepared.request;
      const charge = this.inspect(operationId);
      if (charge?.status !== "unresolved" || charge.purpose !== intentId) return false;
      const evidence = this.#db.prepare(`
        SELECT dispatched FROM external_operations WHERE operationId = ? AND intentId = ? AND account = ?
      `).get(operationId, intentId, this.#account);
      if (evidence?.dispatched === 0) {
        if (charge.actualMicros !== null) return false;
        if (charge.reason !== "held at restart" && charge.reason !== "dispatched at restart") return false;
        return this.#budget.reconcile(prepared.attempt, 0) === "settled";
      }
      if (evidence?.dispatched !== 1 || charge.reason === "held at restart" || !verify) return false;
      const usage = measure(prepared, verify(operationId, intentId));
      if (!usage || usage.micros > charge.maxMicros) return false;
      return this.#budget.reconcile(prepared.attempt, usage.micros) === "settled";
    } catch {
      return false;
    }
  }
}
