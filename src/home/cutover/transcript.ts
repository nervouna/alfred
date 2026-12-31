import type { DatabaseSync } from "node:sqlite";

import { splitReply } from "../../agent/reply.ts";
import { DEFAULT_BOT_ID, EventSchema, type Event, type Run, type RunDetail } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventListener } from "../../events.ts";
import type { Budget } from "../budget/index.ts";
import type { Journal, JournalEvent, Transition } from "../journal/index.ts";
import { deliveryCharge } from "../turn/charge.ts";

export class Transcript implements ApiEvents {
  readonly #db: DatabaseSync;
  readonly #journal: Journal;
  readonly #budget: Budget;
  readonly #events: Event[] = [];
  readonly #answers = new Map<string, string>();
  readonly #runs = new Map<string, Run>();
  readonly #listeners = new Set<EventListener>();
  #position = 0;

  constructor(db: DatabaseSync, journal: Journal, budget: Budget) {
    this.#db = db;
    this.#journal = journal;
    this.#budget = budget;
    const events: JournalEvent[] = [];
    const chats = db.prepare("SELECT DISTINCT principal, conversationId FROM journal_commands").all();
    for (const { principal, conversationId } of chats) {
      if (principal !== "owner" || typeof conversationId !== "string") throw new Error("Unknown chat");
      let after = 0;
      for (;;) {
        const page = journal.readAfter(principal, conversationId, after);
        events.push(...page);
        if (page.length < 1000) break;
        after = page.at(-1)!.id;
      }
    }
    for (const fact of events.sort((a, b) => a.id - b.id)) this.#apply(fact);
    if (db.prepare("SELECT count(*) AS total FROM journal_events").get()?.total !== this.#position) {
      throw new Error("Unaccounted chat events");
    }
  }

  lastId() {
    return this.#events.length;
  }

  readSince(after: number, limit = 1000) {
    return structuredClone(this.#events.slice(after, after + limit));
  }

  subscribe(listener: EventListener) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  runs(): RunDetail[] {
    return Array.from(this.#runs.values(), run => ({ run: structuredClone(run), steps: [] }));
  }

  recent(botId: string, idleHours: number) {
    const messages: { role: "user" | "assistant"; text: string }[] = [];
    let last = 0;
    let start: number | undefined;
    let rotated = false;
    for (const run of this.#runs.values()) {
      if ((run.botId ?? DEFAULT_BOT_ID) !== botId || run.title.trimStart().startsWith("/")) continue;
      const at = Date.parse(run.startedAt);
      if (!last) start = at;
      if (last && idleHours > 0 && at - last > idleHours * 3_600_000) {
        messages.length = 0;
        rotated = true;
      }
      if (!run.endedAt) continue;
      last = Date.parse(run.endedAt);
      if (run.status !== "done") continue;
      messages.push({ role: "user", text: run.title }, { role: "assistant", text: this.#answers.get(run.id)! });
    }
    return { start: rotated ? undefined : start, messages };
  }

  accept(bot: string) {
    const [fact] = this.#journal.readAfter("owner", bot, this.#position, 1);
    if (fact?.kind !== "accepted") throw new Error("Missing admission");
    this.#apply(fact);
  }

  commit(result: Transition) {
    if (result.status !== "applied") throw new Error("Lost chat transition");
    this.#apply(result.event);
  }

  #charge(fact: JournalEvent) {
    return deliveryCharge(this.#db, fact, () => {
      const report = this.#budget.report("owner", fact.runId);
      const unresolved = report.pending.some(row => row.runId === fact.runId);
      const attempt = this.#db.prepare("SELECT model FROM budget_attempts WHERE runId = ?").get(fact.runId);
      return { model: attempt ? String(attempt.model) : null, micros: Number(report.runMicros), unresolved };
    });
  }

  #apply(fact: JournalEvent) {
    const { id, at, runId, conversationId, kind } = fact;
    if (id !== this.#position + 1 || fact.principal !== "owner") throw new Error("Unexpected chat sequence");
    const speaker = conversationId === DEFAULT_BOT_ID ? {} : { botId: conversationId };
    const message = { ...speaker, runId, at, channel: "app", files: [] };
    const pending: Event[] = [];
    const emit = (type: Event["type"], data: unknown) => {
      pending.push(EventSchema.parse({ type, at, data, id: this.lastId() + pending.length + 1 }));
    };
    if (kind === "accepted") {
      const command = this.#journal.get("owner", conversationId, runId)?.intent;
      if (!command || command.files || this.#runs.has(runId)) throw new Error("Invalid admission");
      emit("message.created", {
        ...message, direction: "in", id: "in-" + runId, clientId: command.clientId, text: command.text,
        ...(command.input === "voice" && { input: "voice" }),
      });
      this.#runs.set(runId, {
        ...speaker, id: runId, kind: "task", title: command.text, status: "queued", startedAt: at, costUsd: 0, files: [],
      });
    } else {
      const prior = this.#runs.get(runId);
      if (!prior) throw new Error("Missing chat run");
      let run: Run;
      if (kind === "claimed") {
        run = { ...prior, status: "running" };
      } else if (kind === "done" || kind === "stopped" || kind === "failed") {
        const { model, micros, unresolved } = this.#charge(fact);
        run = { ...prior, status: kind, endedAt: at, costUsd: micros / 1_000_000 };
        if (model) run.model = model;
        if (kind === "failed") run.error = fact.text;
        if (unresolved) run.error = "请求费用尚未确认，已暂停后续调用。";
        if (kind === "done" || kind === "failed") {
          const parts = kind === "done" ? splitReply(fact.text) : [fact.text];
          if (!parts.length) throw new Error("Empty reply");
          if (kind === "done") this.#answers.set(runId, parts.join("\n\n"));
          for (const [index, text] of parts.entries()) {
            const id = index === 0 ? "out-" + runId : "out-" + runId + "-" + index;
            emit("message.created", {
              ...message, id, direction: "out", text, ...(kind === "failed" && { error: fact.text }),
            });
          }
        }
      } else {
        throw new Error("Unsupported chat transition");
      }
      this.#runs.set(runId, run);
      emit("run.updated", run);
    }
    this.#position = id;
    this.#events.push(...pending);
    for (const event of pending) {
      for (const listener of this.#listeners) {
        try {
          listener(structuredClone(event));
        } catch {
          this.#listeners.delete(listener);
        }
      }
    }
  }
}
