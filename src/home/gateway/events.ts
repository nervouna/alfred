import {
  EventSchema, LiveEventSchema, QuestionSchema,
  type Event, type LiveEvent, type Question, type Run,
} from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventListener } from "../../events.ts";
import type { JournalEvent } from "../journal/index.ts";
import type { TurnHome } from "../turn/index.ts";

interface OpenQuestion {
  id: string;
  runId: string;
  decisionId: string;
  card: Question;
}

export class Deliveries implements ApiEvents {
  readonly #home: TurnHome;
  readonly #stopping: () => boolean;
  readonly #listeners = new Set<EventListener>();
  readonly #stored: Event[] = [];
  #cursor = 0;
  #publishing = false;
  #run?: Run;
  #open?: OpenQuestion;

  constructor(home: TurnHome, stopping: () => boolean) {
    this.#home = home;
    this.#stopping = stopping;
    this.refresh();
    home.subscribe((runId, text) => {
      this.refresh();
      if (this.#run?.id !== runId || !text) return;
      const data = { runId, streamId: "reply-" + runId, text };
      this.#notify(LiveEventSchema.parse({ at: new Date().toISOString(), type: "message.delta", data }));
    });
  }

  lastId() {
    this.refresh();
    return this.#stored.length;
  }

  readSince(after: number, limit = 1000) {
    this.refresh();
    return this.#stored.slice(after, after + limit);
  }

  subscribe(listener: EventListener) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  question(id: string) {
    this.refresh();
    if (this.#open?.id === id) return this.#open;
  }

  #notify(event: Event | LiveEvent) {
    for (const listener of this.#listeners) {
      try { listener(event); } catch { this.#listeners.delete(listener); }
    }
  }

  refresh() {
    const from = this.#stored.length;
    try {
      for (const fact of this.#home.events(this.#cursor)) {
        if (fact.kind === "stopped" && this.#stopping()) break;
        const batch = this.#project(fact);
        this.#cursor = fact.id;
        this.#stored.push(...batch);
      }
    } finally {
      this.#publish(from);
    }
  }

  #publish(from: number) {
    if (this.#publishing) return;
    this.#publishing = true;
    try {
      for (let index = from; index < this.#stored.length; index++) {
        this.#notify(this.#stored[index]!);
      }
    } finally {
      this.#publishing = false;
    }
  }

  #project(fact: JournalEvent) {
    const { at, runId } = fact;
    const batch: Event[] = [];
    const add = <T extends Event["type"]>(type: T, data: Extract<Event, { type: T }>["data"]) => {
      const id = this.#stored.length + batch.length + 1;
      batch.push(EventSchema.parse({ id, at, type, data }));
    };
    const message = { at, runId, channel: "app" } as const;
    if (fact.kind === "accepted") {
      const { text, files = [], input } = this.#home.request(runId);
      add("message.created", {
        ...message, files, id: "in-" + runId, direction: "in", text, clientId: fact.clientId,
        ...(input === "voice" && { input }),
      });
      this.#run = { id: runId, kind: "task", title: text, status: "running", startedAt: at, costUsd: 0, files: [] };
      return batch;
    }
    const run = this.#run;
    if (!run || run.id !== runId) throw new Error("Missing request");
    switch (fact.kind) {
      case "steered":
        add("message.created", {
          ...message, files: [], id: "steer-" + runId, direction: "in", text: fact.text, clientId: fact.clientId,
        });
        break;
      case "claimed":
        add("run.updated", run);
        break;
      case "waiting":
        if (fact.decisionId === "write." + runId) {
          const card = QuestionSchema.parse(JSON.parse(fact.text));
          this.#home.decision(runId, card);
          const id = "write-" + runId;
          add("question.asked", { id, runId, questions: [card] });
          this.#open = { id, runId, decisionId: fact.decisionId, card };
        } else {
          add("run.updated", { ...run, title: "Pending: " + fact.text });
        }
        break;
      case "progress":
        if (fact.key === "runner") add("run.updated", { ...run, title: fact.text });
        break;
      case "resumed":
      case "stopped":
      case "done":
      case "failed": {
        if (this.#open) {
          const { id, card } = this.#open;
          const decision = this.#home.decision(runId, card);
          if (decision === "confirm" || decision === "decline") {
            const label = card.options[decision === "confirm" ? 0 : 1]!.label;
            add("question.answered", { id, runId, answers: { [card.question]: label } });
          } else {
            add("question.answered", { id, runId, answers: {}, cancelled: true });
          }
        }
        if (fact.kind === "resumed") {
          this.#open = undefined;
          break;
        }
        if (fact.kind === "done") {
          add("message.created", { ...message, files: [], id: "out-" + runId, direction: "out", text: fact.text });
        }
        const { model, micros, unresolved } = this.#home.terminalCharge(fact);
        const terminal: Run = { ...run, status: fact.kind, endedAt: at, costUsd: micros / 1_000_000 };
        if (model) terminal.model = model;
        if (fact.kind === "failed") terminal.error = fact.text;
        if (unresolved) {
          terminal.error = [terminal.error, "Unresolved model charge"].filter(Boolean).join(". ");
        }
        add("run.updated", terminal);
        this.#open = undefined;
        this.#run = undefined;
        break;
      }
    }
    return batch;
  }
}
