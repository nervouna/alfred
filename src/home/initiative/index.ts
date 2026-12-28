import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { looksLikeSecret } from "../../agent/secret.ts";
import {
  BotIdSchema, DEFAULT_BOT_ID, EventSchema, MAX_QUIET_NOTE_CHARS, MessageSchema, RunSchema, type Event, type Task,
} from "../../api/schema.ts";
import type { EventLog } from "../../events.ts";
import { newRunId } from "../../runs.ts";
import type { TaskStore } from "../../tasks/store.ts";
import type { Budget, BudgetCharge } from "../budget/index.ts";
import type { Assignment, AuthorizedFact, Choice, ModelPolicy, ModelRequest } from "../models/index.ts";

const ref = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,239}$/);
const text = z.string().refine((value) => value.trim().length > 0);
const ProjectFact = z.strictObject({ kind: z.literal("project"), ref, text });
const Helper = z.strictObject({
  role: z.literal("specialist"), principal: ref, bot: BotIdSchema, parentGrantId: ref,
  provider: ref, model: ref, expiresAt: z.int().nonnegative(),
  brief: text.max(2000), facts: z.array(ProjectFact),
});
const Trigger = z.strictObject({
  owner: ref, actor: z.enum(["main", "helper"]), bot: BotIdSchema,
  source: z.enum(["task", "wake"]), id: ref, grantId: ref,
  taskEventId: z.int().positive().optional(),
  scheduledAt: z.int().nonnegative(), expiresAt: z.int().nonnegative(),
  provider: ref, model: ref, maxMicros: z.int().positive(),
  instruction: text, continueFrom: ref.optional(), helper: Helper.optional(),
});
export type Occurrence = z.infer<typeof Trigger>;

const Report = z.strictObject({ kind: z.literal("report"), text: text.max(2000) });
const Result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("quiet"), note: text.refine((note) => [...note].length <= MAX_QUIET_NOTE_CHARS) }),
  z.strictObject({ kind: z.literal("checkpoint"), text }),
  z.strictObject({ kind: z.literal("message"), text }),
]);
const Status = z.enum(["queued", "uncertain", "blocked", "stopped", "unresolved", "quiet", "checkpoint", "message"]);
const Sequence = z.int().positive();
const Committed = z.object({ run: RunSchema, message: MessageSchema.optional(), checkpoint: text.optional() });

export interface Receipt {
  result: unknown;
  micros: number | null;
}

interface Endpoint {
  provider: string;
  model: string;
  boundMicros: number;
  invoke(request: ModelRequest, attemptId: string): Promise<Receipt>;
}

interface Options {
  owner: string;
  bot: string;
  db: DatabaseSync;
  tasks: TaskStore;
  taskEvents: EventLog;
  budget: Budget;
  models: ModelPolicy;
  now(): Date;
  grant(id: string): Occurrence | undefined;
  adapter: Endpoint;
  helper?: Endpoint & { capabilities: readonly "text"[] };
  home?: { current(): boolean; choice: InitiativeHost["choice"] };
}

export interface InitiativeHost extends Pick<Options, "tasks" | "taskEvents" | "grant" | "adapter" | "helper"> {
  choice(this: void, grantId: string, role: Assignment["role"]): Choice | undefined;
}

function projectChoice({ provider, model }: Pick<Choice, "provider" | "model">): Choice {
  return { provider, model, disclose: ["project"] };
}

function matches(destination: Pick<Endpoint, "provider" | "model">, endpoint: Pick<Endpoint, "provider" | "model">) {
  return endpoint.provider === destination.provider && endpoint.model === destination.model;
}

function recordedRunOrSkip(before: Task, after: Task) {
  return before.lastRunId !== after.lastRunId || before.lastRunAt !== after.lastRunAt ||
    !isDeepStrictEqual(before.skips, after.skips);
}

function taskCurrent(o: Occurrence, current: Task | undefined, events: EventLog) {
  if (!current || !o.taskEventId) return false;
  let cursor = o.taskEventId - 1;
  let previous: Task | undefined;
  for (const event of events.readSince(cursor, Number.MAX_SAFE_INTEGER)) {
    if (event.id !== cursor + 1) return false;
    cursor = event.id;
    if (event.type !== "task.updated" || event.data.id !== o.id) {
      if (!previous) return false;
      continue;
    }
    const task = event.data;
    if (task.status === "paused" || (task.botId ?? DEFAULT_BOT_ID) !== o.bot ||
      task.brief !== o.instruction || task.model !== o.model || task.budgetUsd * 1_000_000 < o.maxMicros) return false;
    if (!previous) {
      if (Date.parse(task.updatedAt) < o.scheduledAt) return false;
    } else {
      if (task.status !== previous.status) return false;
      if (task.status === "done" && !recordedRunOrSkip(previous, task)) return false;
    }
    previous = task;
  }
  return cursor === events.lastId() && isDeepStrictEqual(previous, current);
}

function completed(
  o: Occurrence, result: z.infer<typeof Result>, charge: BudgetCharge, startedAt: string, at: string, helper?: BudgetCharge,
) {
  if (charge.actualMicros === null) throw new Error("Missing initiative receipt");
  const id = charge.runId;
  const origin = {
    botId: o.bot === DEFAULT_BOT_ID ? undefined : o.bot,
    taskId: o.source === "task" ? o.id : undefined,
  };
  const run = RunSchema.parse({
    ...origin, id, kind: "task", title: o.source, status: "done", startedAt, endedAt: at,
    model: charge.model, costUsd: (charge.actualMicros + (helper?.actualMicros ?? 0)) / 1_000_000, files: [],
    quietNote: result.kind === "quiet" ? result.note : undefined,
  });
  const outcome: z.infer<typeof Committed> = { run };
  if (result.kind === "checkpoint") outcome.checkpoint = result.text;
  if (result.kind === "message") {
    outcome.message = MessageSchema.parse({
      ...origin, id: "out-" + id, channel: "app", direction: "out", runId: id, at, text: result.text, files: [],
    });
  }
  return outcome;
}

function appendEvents(events: Event[], offset: number, { run, message }: z.infer<typeof Committed>) {
  const at = run.endedAt;
  events.push(EventSchema.parse({ id: offset + events.length + 1, type: "run.updated", at, data: run }));
  if (message) events.push(EventSchema.parse({ id: offset + events.length + 1, type: "message.created", at, data: message }));
}

export class Initiative {
  readonly #options: Options;
  readonly #observers = new Set<() => void>();
  readonly #running = new Map<string, { interrupted: PromiseWithResolvers<void>; finished: PromiseWithResolvers<void> }>();
  #closed = false;
  readonly close: () => Promise<void>;

  constructor(options: Options) {
    this.#options = { ...options };
    const { db, tasks, owner, bot } = options;
    db.exec(`CREATE TABLE IF NOT EXISTS initiative (
      runId TEXT PRIMARY KEY, owner TEXT NOT NULL, bot TEXT NOT NULL,
      occurrenceKey TEXT UNIQUE NOT NULL, grantId TEXT UNIQUE NOT NULL, occurrence TEXT NOT NULL,
      status TEXT NOT NULL, attemptId TEXT UNIQUE, sequence INTEGER UNIQUE, outcome TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS initiative_helpers (
      parentRunId TEXT PRIMARY KEY REFERENCES initiative(runId), attemptId TEXT UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS initiative_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL
    ) STRICT`);
    db.prepare("INSERT OR IGNORE INTO initiative_meta VALUES (1, ?)").run(randomUUID());
    const detach = tasks.onStatusChange((task) => {
      if (task.status === "active") return;
      db.prepare(`UPDATE initiative SET status = 'stopped'
        WHERE owner = ? AND bot = ? AND status IN ('queued', 'uncertain')
          AND json_extract(occurrence, '$.source') = 'task' AND json_extract(occurrence, '$.id') = ?`)
        .run(owner, bot, task.id);
    });
    this.close = async () => {
      this.#closed = true;
      detach();
      this.#observers.clear();
      const running = [...this.#running.values()];
      for (const job of running) job.interrupted.resolve();
      await Promise.all(running.map(job => job.finished.promise));
    };
  }

  #current() {
    return !this.#closed && (this.#options.home?.current() ?? true);
  }

  #checkOpen() {
    if (!this.#current()) throw new Error("Initiative closed");
  }

  #granted(o: Occurrence) {
    const { tasks, taskEvents, grant, now } = this.#options;
    const time = now().getTime();
    if (!(o.scheduledAt <= time && time < o.expiresAt) || !this.#current() || !isDeepStrictEqual(grant(o.grantId), o)) return false;
    const helper = o.helper;
    if (helper && (helper.parentGrantId !== o.grantId || helper.principal !== o.owner || helper.bot !== o.bot ||
      helper.expiresAt > o.expiresAt || time >= helper.expiresAt)) return false;
    if (o.source === "wake") return o.taskEventId === undefined;
    return taskCurrent(o, tasks.get(o.id), taskEvents);
  }

  queue(input: Occurrence): string {
    this.#checkOpen();
    const o = Trigger.parse(input);
    const { db, owner, bot } = this.#options;
    if (o.owner !== owner || o.bot !== bot || o.actor !== "main") throw new Error("Initiative denied");
    const key = o.source === "wake" ? "wake." + o.id : "task." + o.id + "." + o.scheduledAt;
    const occurrence = JSON.stringify(o);
    const existing = db.prepare("SELECT runId, occurrence FROM initiative WHERE occurrenceKey = ? OR grantId = ?")
      .get(key, o.grantId);
    if (existing) {
      if (existing.occurrence !== occurrence) throw new Error("Initiative conflict");
      return z.string().parse(existing.runId);
    }
    if (!this.#granted(o)) throw new Error("Initiative denied");
    this.#checkOpen();
    if (o.continueFrom) this.#checkpoint(o);
    const id = newRunId((candidate) => !!db.prepare("SELECT 1 FROM initiative WHERE runId = ?").get(candidate));
    db.prepare(`INSERT INTO initiative(runId, owner, bot, occurrenceKey, grantId, occurrence, status)
      VALUES (?, ?, ?, ?, ?, ?, 'queued')`).run(id, owner, bot, key, o.grantId, occurrence);
    return id;
  }

  inspect(id: string) {
    this.#checkOpen();
    return this.#inspect(id);
  }

  #inspect(id: string) {
    const { db, owner, bot } = this.#options;
    const row = db.prepare(`SELECT i.*, h.attemptId AS helperAttemptId FROM initiative i
      LEFT JOIN initiative_helpers h ON h.parentRunId = i.runId
      WHERE i.runId = ? AND i.owner = ? AND i.bot = ?`).get(id, owner, bot);
    if (!row) throw new Error("Unknown initiative");
    return {
      status: Status.parse(row.status),
      occurrence: Trigger.parse(JSON.parse(String(row.occurrence))),
      attemptId: z.string().nullable().parse(row.attemptId),
      ...(row.helperAttemptId === null ? {} : { helperAttemptId: z.string().parse(row.helperAttemptId) }),
      outcome: row.outcome === null ? undefined : Committed.parse(JSON.parse(String(row.outcome))),
    };
  }

  #checkpoint(o: Occurrence) {
    const { db, owner, bot } = this.#options;
    const row = db.prepare(`SELECT outcome FROM initiative WHERE runId = ? AND owner = ? AND bot = ?
      AND status = 'checkpoint'`).get(o.continueFrom!, owner, bot);
    if (!row || o.source !== "wake") throw new Error("Unavailable checkpoint");
    return text.parse(Committed.parse(JSON.parse(String(row.outcome))).checkpoint);
  }

  stop(id: string) {
    this.#checkOpen();
    const { db, owner, bot } = this.#options;
    db.prepare(`UPDATE initiative SET status = 'stopped' WHERE runId = ? AND owner = ? AND bot = ?
      AND status IN ('queued', 'uncertain')`).run(id, owner, bot);
  }

  events(): Event[] {
    this.#checkOpen();
    const { db, owner, bot } = this.#options;
    const rows = db.prepare(`SELECT outcome FROM initiative WHERE owner = ? AND bot = ?
      AND outcome IS NOT NULL ORDER BY sequence`).all(owner, bot);
    const events: Event[] = [];
    for (const row of rows) {
      appendEvents(events, 0, Committed.parse(JSON.parse(String(row.outcome))));
    }
    return events;
  }

  #delivery(id: string) {
    const { owner, bot } = this.#options;
    const { occurrence: o, status, attemptId, helperAttemptId, outcome } = this.#inspect(id);
    const endedAt = outcome?.run.endedAt;
    if (!outcome || !endedAt || o.owner !== owner || o.bot !== bot || o.actor !== "main" ||
      !attemptId || !!helperAttemptId !== !!o.helper || (status === "checkpoint" && o.source !== "wake")) {
      throw new Error("Invalid initiative outcome");
    }
    const receipt = (attempt: string, purpose: string, model: string) => {
      const charge = this.#charge(owner, attempt);
      if (charge?.status !== "settled" || charge.runId !== id || charge.actualMicros === null ||
        charge.purpose !== purpose || charge.model !== model || charge.runCapMicros !== o.maxMicros) {
        throw new Error("Invalid initiative receipt");
      }
      return charge;
    };
    const charge = receipt(attemptId, o.source, o.model);
    const helper = o.helper && helperAttemptId ? receipt(helperAttemptId, "specialist", o.helper.model) : undefined;
    const { run, message, checkpoint } = outcome;
    const result = Result.parse(status === "quiet"
      ? { kind: status, note: run.quietNote }
      : { kind: status, text: message?.text ?? checkpoint });
    const visible = message?.text ?? run.quietNote;
    if (visible && (looksLikeSecret(visible) || /\bBearer\s+\S+/i.test(visible))) {
      throw new Error("Private initiative output");
    }
    const expected = completed(o, result, charge, run.startedAt, endedAt, helper);
    if (JSON.stringify(expected) !== JSON.stringify(outcome)) throw new Error("Contradictory initiative delivery");
    return outcome;
  }

  static deliveries(source: Initiative, owner: string, bot: string | undefined, store: EventLog) {
    source.#checkOpen();
    const options = source.#options;
    const { db } = options;
    if (options.owner !== ref.parse(owner) || options.bot !== BotIdSchema.parse(bot) || options.taskEvents !== store) {
      throw new Error("Unbound initiative");
    }
    const version = db.prepare(`SELECT generation, total_changes() AS local, data_version AS external
      FROM initiative_meta, pragma_data_version WHERE id = 1`);
    const generation = z.uuid().parse(version.get()?.generation);
    const history = db.prepare(`SELECT sequence, status, runId FROM initiative WHERE owner = ? AND bot = ?
      AND (outcome IS NOT NULL OR status IN ('quiet', 'checkpoint', 'message')) ORDER BY sequence`);
    function snapshot(revision: ReturnType<typeof version.get>) {
      const positions: { id: string; sequence: number }[] = [];
      for (const row of history.iterate(owner, options.bot)) {
        const entry = { id: String(row.runId), sequence: Sequence.parse(row.sequence) };
        positions.push(entry);
        if (row.status === "message") positions.push(entry);
      }
      return {
        length: positions.length,
        sequence: (id: number) => positions[id - 1]?.sequence,
        readSince(after: number, limit: number) {
          source.#checkOpen();
          if (db.isTransaction || !isDeepStrictEqual(revision, version.get())) throw new Error("Stale initiative view");
          const events: Event[] = [];
          let start = after;
          if (after > 0 && positions[after] === positions[after - 1]) start--;
          while (start + events.length < Math.min(positions.length, after + limit)) {
            const position = positions[start + events.length]!;
            appendEvents(events, start, source.#delivery(position.id));
          }
          return events.slice(after - start, after - start + limit);
        },
      };
    }
    let revision: ReturnType<typeof version.get>;
    let view: ReturnType<typeof snapshot> | undefined;
    return {
      generation,
      snapshot() {
        source.#checkOpen();
        if (db.isTransaction) throw new Error("Uncommitted initiative");
        const current = version.get();
        if (current?.generation !== generation) throw new Error("Changed initiative generation");
        if (!view || !isDeepStrictEqual(current, revision)) {
          view = snapshot(current);
          revision = current;
        }
        return view;
      },
      subscribe(listener: () => void) {
        source.#checkOpen();
        source.#observers.add(listener);
        return () => { source.#observers.delete(listener); };
      },
    };
  }

  #active(id: string, o: Occurrence) {
    return this.#granted(o) && this.#current() && this.#inspect(id).status === "uncertain";
  }

  #available(o: Occurrence) {
    const { home, adapter, helper } = this.#options;
    if (home) {
      const { choice } = home;
      if (!this.#current() || !matches(o, adapter) || !isDeepStrictEqual(choice(o.grantId, "primary"), projectChoice(o))) return false;
      if (o.helper && (!this.#current() || !isDeepStrictEqual(choice(o.grantId, "specialist"), projectChoice(o.helper)))) return false;
    }
    if (!o.helper) return true;
    return !!helper && matches(o, adapter) && matches(o.helper, helper) && helper.capabilities.includes("text");
  }

  #select(o: Occurrence, assignment: Assignment) {
    const { models } = this.#options;
    if (!this.#available(o) || !this.#active(assignment.turn, o)) return false;
    const primary = models.propose(assignment, projectChoice(o), o.expiresAt);
    if (!models.ownerDecision(primary, "accept")) return false;
    if (!o.helper) return true;
    const helper = { ...assignment, role: o.helper.role };
    const proposal = models.propose(helper, projectChoice(o.helper), o.helper.expiresAt);
    return models.ownerDecision(proposal, "accept");
  }

  #charge(owner: string, attemptId: string) {
    try {
      return this.#options.budget.inspect(owner, attemptId);
    } catch {
      return undefined;
    }
  }

  async #attempt<T>(
    o: Occurrence, assignment: Assignment, input: z.infer<typeof ProjectFact>[], schema: z.ZodType<T>, previous?: BudgetCharge,
  ): Promise<{ result: T; charge: BudgetCharge } | "stopped" | "blocked" | "uncertain" | "unresolved"> {
    const { db, models, budget, helper } = this.#options;
    const id = assignment.turn;
    const specialist = assignment.role === "specialist";
    const destination = specialist ? o.helper : o;
    const adapter = specialist ? helper : this.#options.adapter;
    const capabilities = specialist ? helper?.capabilities : ["text"] as const;
    if (!destination || !adapter || !capabilities) return "blocked";
    const { provider, model } = destination;
    const facts: AuthorizedFact[] = input.map((fact) => ({ provider, model, assignment, fact }));
    const active = () => this.#available(o) && this.#active(id, o);
    const interrupted = this.#running.get(id)!.interrupted.promise;
    const record = specialist
      ? db.prepare(`INSERT INTO initiative_helpers(attemptId, parentRunId)
          SELECT ?, runId FROM initiative WHERE runId = ? AND status = 'uncertain'`)
      : db.prepare(`UPDATE initiative SET attemptId = ?
          WHERE runId = ? AND status = 'uncertain' AND attemptId IS NULL`);
    let dispatched = false;
    let settled: "unresolved" | "settled" | undefined;
    const response = await models.attempt(assignment, facts, {
      provider: adapter.provider, model: adapter.model, capabilities,
      invoke: async (request, attemptId) => {
        const attempt = {
          ownerId: o.owner, runId: id, attemptId, model: request.model, purpose: specialist ? "specialist" : o.source,
          maxMicros: adapter.boundMicros, runCapMicros: o.maxMicros,
        };
        if (!active() || !budget.reserve(attempt)) return { kind: "transport" };
        let micros: number | null = null;
        try {
          if (previous && previous.day !== budget.inspect(o.owner, attemptId)?.day) return { kind: "transport" };
          if (!record.run(attemptId, id).changes || !active() || !budget.dispatch(attempt)) return { kind: "transport" };
          dispatched = true;
          if (!active()) {
            micros = 0;
            return { kind: "transport" };
          }
          const receipt = await Promise.race([adapter.invoke(request, attemptId), interrupted]);
          if (!receipt || this.#closed) return { kind: "transport" };
          micros = receipt.micros;
          const result = schema.parse(receipt.result);
          return { kind: "answer", text: JSON.stringify(result) };
        } finally {
          if (dispatched) settled = budget.settle(attempt, micros);
          else budget.release(attempt);
        }
      },
    });
    if (!active()) return "stopped";
    if (dispatched && !settled) return "uncertain";
    if (settled === "unresolved") return "unresolved";
    if (!response.answer || settled !== "settled") return "blocked";
    const charge = this.#charge(o.owner, response.attemptId);
    if (!charge) return "uncertain";
    if (charge.status !== "settled" || charge.runId !== id || charge.actualMicros === null) return "unresolved";
    return { result: schema.parse(JSON.parse(response.answer)), charge };
  }

  async run(id: string) {
    const { db } = this.#options;
    const { occurrence: o, status } = this.inspect(id);
    if (status !== "queued") return status;
    const claim = db.prepare("UPDATE initiative SET status = 'uncertain' WHERE runId = ? AND status = 'queued'").run(id);
    if (!claim.changes) return this.inspect(id).status;
    const job = { interrupted: Promise.withResolvers<void>(), finished: Promise.withResolvers<void>() };
    this.#running.set(id, job);
    try {
      return await this.#execute(id, o);
    } finally {
      this.#running.delete(id);
      job.finished.resolve();
    }
  }

  async #execute(id: string, o: Occurrence) {
    const { db, now, home } = this.#options;
    const finish = (state: z.infer<typeof Status>, outcome?: z.infer<typeof Committed>) => {
      if (state === "uncertain") return this.#inspect(id).status;
      db.prepare(`UPDATE initiative SET status = ?, outcome = ?,
        sequence = (SELECT COALESCE(MAX(sequence), 0) + 1 FROM initiative)
        WHERE runId = ? AND status = 'uncertain'`).run(state, outcome ? JSON.stringify(outcome) : null, id);
      return this.#inspect(id).status;
    };
    if (!this.#active(id, o)) return finish("stopped");
    const startedAt = now().toISOString();
    const assignment: Assignment = {
      principal: o.owner, bot: o.bot, conversation: "initiative", role: "primary", turn: id,
    };
    if (home && !this.#select(o, assignment)) return finish("blocked");
    const fact = (ref: string, text: string): z.infer<typeof ProjectFact> => ({ kind: "project", ref, text });
    const facts = [fact(o.source + "." + o.id, o.instruction)];
    if (o.continueFrom) facts.push(fact("checkpoint." + o.continueFrom, this.#checkpoint(o)));
    let helper: BudgetCharge | undefined;
    if (o.helper) {
      const parent = this.#options.models.pin(assignment);
      if (parent.status !== "ready" || !parent.choice || !matches(o, parent.choice) ||
        !parent.choice.disclose.includes("project") || !this.#available(o)) return finish("blocked");
      const specialist = { ...assignment, role: o.helper.role };
      const input = [fact("brief." + id, o.helper.brief), ...o.helper.facts];
      const review = await this.#attempt(o, specialist, input, Report);
      if (typeof review === "string") return finish(review);
      if (!this.#available(o) || !this.#active(id, o)) return finish("stopped");
      helper = review.charge;
      if (!isDeepStrictEqual(this.#charge(o.owner, helper.attemptId), helper)) return finish("uncertain");
      facts.push(fact("report." + helper.attemptId, review.result.text));
    }
    const answer = await this.#attempt(o, assignment, facts, Result, helper);
    if (typeof answer === "string") return finish(answer);
    const { result, charge } = answer;
    if (result.kind === "checkpoint" && o.source !== "wake") return finish("blocked");
    const outcome = completed(o, result, charge, startedAt, now().toISOString(), helper);
    if (!this.#available(o) || !this.#active(id, o)) return finish("stopped");
    db.exec("BEGIN IMMEDIATE");
    let committed;
    try {
      if (!isDeepStrictEqual(this.#charge(o.owner, charge.attemptId), charge)) return finish("uncertain");
      committed = finish(result.kind, outcome);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
    if (committed === result.kind) {
      for (const observer of [...this.#observers]) {
        if (!this.#current()) break;
        if (!this.#observers.has(observer)) continue;
        try {
          observer();
        } catch {
          this.#observers.delete(observer);
        }
      }
    }
    return committed;
  }
}
