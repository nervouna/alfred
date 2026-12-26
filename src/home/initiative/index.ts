import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import {
  BotIdSchema, DEFAULT_BOT_ID, EventSchema, MAX_QUIET_NOTE_CHARS, MessageSchema, RunSchema, type Event, type Task,
} from "../../api/schema.ts";
import type { EventLog } from "../../events.ts";
import { newRunId } from "../../runs.ts";
import type { TaskStore } from "../../tasks/store.ts";
import type { Budget, BudgetCharge } from "../budget/index.ts";
import type { Assignment, AuthorizedFact, ModelPolicy, ModelRequest } from "../models/index.ts";

const ref = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,239}$/);
const text = z.string().refine((value) => value.trim().length > 0);
const Trigger = z.strictObject({
  owner: ref, actor: z.enum(["main", "helper"]), bot: BotIdSchema,
  source: z.enum(["task", "wake"]), id: ref, grantId: ref,
  taskEventId: z.int().positive().optional(),
  scheduledAt: z.int().nonnegative(), expiresAt: z.int().nonnegative(),
  provider: ref, model: ref, maxMicros: z.int().positive(),
  instruction: text, continueFrom: ref.optional(),
});
export type Occurrence = z.infer<typeof Trigger>;

const Result = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("quiet"), note: text.refine((note) => [...note].length <= MAX_QUIET_NOTE_CHARS) }),
  z.strictObject({ kind: z.literal("checkpoint"), text }),
  z.strictObject({ kind: z.literal("message"), text }),
]);
const Status = z.enum(["queued", "uncertain", "blocked", "stopped", "unresolved", "quiet", "checkpoint", "message"]);
const Committed = z.object({ run: RunSchema, message: MessageSchema.optional(), checkpoint: text.optional() });

export interface Receipt {
  result: unknown;
  micros: number | null;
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
  adapter: {
    provider: string;
    model: string;
    boundMicros: number;
    invoke(request: ModelRequest, attemptId: string): Promise<Receipt>;
  };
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

function completed(o: Occurrence, result: z.infer<typeof Result>, charge: BudgetCharge, startedAt: string, at: string) {
  if (charge.actualMicros === null) throw new Error("Missing initiative receipt");
  const id = charge.runId;
  const origin = {
    botId: o.bot === DEFAULT_BOT_ID ? undefined : o.bot,
    taskId: o.source === "task" ? o.id : undefined,
  };
  const run = RunSchema.parse({
    ...origin, id, kind: "task", title: o.source, status: "done", startedAt, endedAt: at,
    model: charge.model, costUsd: charge.actualMicros / 1_000_000, files: [],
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

export class Initiative {
  readonly #options: Options;
  readonly close: () => void;

  constructor(options: Options) {
    this.#options = { ...options };
    const { db, tasks, owner, bot } = options;
    db.exec(`CREATE TABLE IF NOT EXISTS initiative (
      runId TEXT PRIMARY KEY, owner TEXT NOT NULL, bot TEXT NOT NULL,
      occurrenceKey TEXT UNIQUE NOT NULL, grantId TEXT UNIQUE NOT NULL, occurrence TEXT NOT NULL,
      status TEXT NOT NULL, attemptId TEXT UNIQUE, sequence INTEGER UNIQUE, outcome TEXT
    ) STRICT`);
    this.close = tasks.onStatusChange((task) => {
      if (task.status === "active") return;
      db.prepare(`UPDATE initiative SET status = 'stopped'
        WHERE owner = ? AND bot = ? AND status IN ('queued', 'uncertain')
          AND json_extract(occurrence, '$.source') = 'task' AND json_extract(occurrence, '$.id') = ?`)
        .run(owner, bot, task.id);
    });
  }

  #granted(o: Occurrence) {
    const { tasks, taskEvents, grant, now } = this.#options;
    const time = now().getTime();
    if (!(o.scheduledAt <= time && time < o.expiresAt) || !isDeepStrictEqual(grant(o.grantId), o)) return false;
    if (o.source === "wake") return o.taskEventId === undefined;
    return taskCurrent(o, tasks.get(o.id), taskEvents);
  }

  queue(input: Occurrence): string {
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
    if (o.continueFrom) this.#checkpoint(o);
    const id = newRunId((candidate) => !!db.prepare("SELECT 1 FROM initiative WHERE runId = ?").get(candidate));
    db.prepare(`INSERT INTO initiative(runId, owner, bot, occurrenceKey, grantId, occurrence, status)
      VALUES (?, ?, ?, ?, ?, ?, 'queued')`).run(id, owner, bot, key, o.grantId, occurrence);
    return id;
  }

  inspect(id: string) {
    const { db, owner, bot } = this.#options;
    const row = db.prepare("SELECT * FROM initiative WHERE runId = ? AND owner = ? AND bot = ?").get(id, owner, bot);
    if (!row) throw new Error("Unknown initiative");
    return {
      status: Status.parse(row.status),
      occurrence: Trigger.parse(JSON.parse(String(row.occurrence))),
      attemptId: z.string().nullable().parse(row.attemptId),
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
    const { db, owner, bot } = this.#options;
    db.prepare(`UPDATE initiative SET status = 'stopped' WHERE runId = ? AND owner = ? AND bot = ?
      AND status IN ('queued', 'uncertain')`).run(id, owner, bot);
  }

  events(): Event[] {
    const { db, owner, bot } = this.#options;
    const rows = db.prepare(`SELECT outcome FROM initiative WHERE owner = ? AND bot = ?
      AND outcome IS NOT NULL ORDER BY sequence`).all(owner, bot);
    const events: Event[] = [];
    for (const row of rows) {
      const { run, message } = Committed.parse(JSON.parse(String(row.outcome)));
      const at = run.endedAt;
      events.push(EventSchema.parse({ id: events.length + 1, type: "run.updated", at, data: run }));
      if (message) events.push(EventSchema.parse({ id: events.length + 1, type: "message.created", at, data: message }));
    }
    return events;
  }

  async run(id: string) {
    const { db, models, adapter, budget, now } = this.#options;
    const { occurrence: o, status } = this.inspect(id);
    if (status !== "queued") return status;
    const claim = db.prepare("UPDATE initiative SET status = 'uncertain' WHERE runId = ? AND status = 'queued'").run(id);
    if (!claim.changes) return this.inspect(id).status;
    const active = () => this.#granted(o) && this.inspect(id).status === "uncertain";
    const finish = (state: z.infer<typeof Status>, outcome?: z.infer<typeof Committed>) => {
      db.prepare(`UPDATE initiative SET status = ?, outcome = ?,
        sequence = (SELECT COALESCE(MAX(sequence), 0) + 1 FROM initiative)
        WHERE runId = ? AND status = 'uncertain'`).run(state, outcome ? JSON.stringify(outcome) : null, id);
      return this.inspect(id).status;
    };
    if (!active()) return finish("stopped");
    const startedAt = now().toISOString();
    const assignment: Assignment = {
      principal: o.owner, bot: o.bot, conversation: "initiative", role: "primary", turn: id,
    };
    const fact = (ref: string, text: string): AuthorizedFact => ({
      provider: o.provider, model: o.model, assignment, fact: { kind: "project", ref, text },
    });
    const facts = [fact(o.source + "." + o.id, o.instruction)];
    if (o.continueFrom) facts.push(fact("checkpoint." + o.continueFrom, this.#checkpoint(o)));
    let dispatched = false;
    let settled: "unresolved" | "settled" | undefined;
    const response = await models.attempt(assignment, facts, {
      provider: adapter.provider, model: adapter.model, capabilities: ["text"],
      async invoke(request, attemptId) {
        const attempt = {
          ownerId: o.owner, runId: id, attemptId, model: request.model, purpose: o.source,
          maxMicros: adapter.boundMicros, runCapMicros: o.maxMicros,
        };
        const record = db.prepare(`UPDATE initiative SET attemptId = ?
          WHERE runId = ? AND status = 'uncertain' AND attemptId IS NULL`).run(attemptId, id);
        if (!record.changes || !active() || !budget.reserve(attempt)) return { kind: "transport" };
        if (!active() || !budget.dispatch(attempt)) {
          budget.release(attempt);
          return { kind: "transport" };
        }
        dispatched = true;
        let micros: number | null = null;
        try {
          if (!active()) {
            micros = 0;
            return { kind: "transport" };
          }
          const receipt = await adapter.invoke(request, attemptId);
          micros = receipt.micros;
          const result = Result.parse(receipt.result);
          return { kind: "answer", text: JSON.stringify(result) };
        } finally {
          settled = budget.settle(attempt, micros);
        }
      },
    });
    if (!active()) return finish("stopped");
    if (dispatched && !settled) return this.inspect(id).status;
    if (settled === "unresolved") return finish("unresolved");
    if (!response.answer || settled !== "settled") return finish("blocked");
    const charge = budget.inspect(o.owner, response.attemptId);
    if (charge?.status !== "settled" || charge.runId !== id) return finish("unresolved");
    const result = Result.parse(JSON.parse(response.answer));
    if (result.kind === "checkpoint" && o.source !== "wake") return finish("blocked");
    const outcome = completed(o, result, charge, startedAt, now().toISOString());
    if (!active()) return finish("stopped");
    return finish(result.kind, outcome);
  }
}
