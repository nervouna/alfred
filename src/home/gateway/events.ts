import {
  DEFAULT_BOT_ID, EventSchema, LiveEventSchema, QuestionSchema,
  type Event, type LiveEvent, type Question, type Run,
} from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import type { EventListener } from "../../events.ts";
import type { JournalEvent } from "../journal/index.ts";
import { TurnHome } from "../turn/index.ts";

interface OpenQuestion {
  id: string;
  runId: string;
  decisionId: string;
  card: Question;
}

export class Deliveries implements ApiEvents {
  readonly #home: TurnHome;
  readonly #profile?: ReturnType<typeof TurnHome.askProfile>;
  readonly #direct?: TurnHome["direct"];
  readonly #stopping: (runId: string) => boolean;
  readonly #listeners = new Set<EventListener>();
  readonly #stored: Event[] = [];
  #cursor = 0;
  #publishing = false;
  readonly #runs = new Map<string, Run>();
  #open?: OpenQuestion;

  constructor(home: TurnHome, stopping: (runId: string) => boolean, paired = false, askHistory = false) {
    this.#home = home;
    if (askHistory) {
      this.#profile = TurnHome.askProfile(home);
      if (paired || !this.#profile || new.target !== Deliveries) throw new Error("Missing paired ask history");
      Object.freeze(this);
    }
    this.#direct = paired ? home.direct : undefined;
    if (paired && !this.#direct) throw new Error("Direct chat unavailable");
    this.#stopping = stopping;
    this.refresh();
    this.#direct?.subscribe(() => this.refresh());
    home.subscribe((runId, text) => {
      this.refresh();
      if (this.#runs.get(DEFAULT_BOT_ID)?.id !== runId || !text) return;
      const data = { runId, streamId: "reply-" + runId, text };
      this.#notify(LiveEventSchema.parse({ at: new Date().toISOString(), type: "message.delta", data }));
    });
  }

  static askProfile(events: Deliveries) {
    return events.#profile;
  }

  lastId() {
    this.refresh();
    return this.#stored.length;
  }

  readSince(after: number, limit = 1000) {
    this.refresh();
    const events = this.#stored.slice(after, after + limit);
    return this.#profile ? structuredClone(events) : events;
  }

  subscribe(listener: EventListener) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  question(id: string) {
    this.refresh();
    if (this.#open?.id === id) return this.#profile ? structuredClone(this.#open) : this.#open;
  }

  #notify(event: Event | LiveEvent) {
    for (const listener of this.#listeners) {
      try { listener(this.#profile ? structuredClone(event) : event); } catch { this.#listeners.delete(listener); }
    }
  }

  refresh() {
    if (this.#profile && this.#profile !== TurnHome.askProfile(this.#home)) throw new Error("Changed paired ask history");
    const from = this.#stored.length;
    try {
      const facts = this.#direct ? this.#home.pairedEvents(this.#cursor) : this.#home.events(this.#cursor);
      for (const fact of facts) {
        if (fact.kind === "stopped" && this.#stopping(fact.runId)) break;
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
    const { at, runId, conversationId } = fact;
    const direct = conversationId === DEFAULT_BOT_ID ? undefined : this.#direct;
    if (conversationId !== DEFAULT_BOT_ID && direct?.botId !== conversationId) throw new Error("Unknown conversation");
    if (direct && !["accepted", "claimed", "waiting", "done", "stopped"].includes(fact.kind)) {
      throw new Error("Unexpected direct event");
    }
    const speaker = direct ? { botId: conversationId } : {};
    const batch: Event[] = [];
    const add = <T extends Event["type"]>(type: T, data: Extract<Event, { type: T }>["data"]) => {
      const id = this.#stored.length + batch.length + 1;
      batch.push(EventSchema.parse({ id, at, type, data }));
    };
    const message = { ...speaker, at, runId, channel: "app" } as const;
    const run = this.#runs.get(conversationId);
    if (fact.kind === "accepted") {
      if (run) throw new Error("Overlapping chat turns");
      const request = direct ? { files: [], ...direct.request(runId) } : this.#home.request(runId);
      const { text, files = [], input } = request;
      add("message.created", {
        ...message, files, id: "in-" + runId, direction: "in", text, clientId: fact.clientId,
        ...(input === "voice" && { input }),
      });
      this.#runs.set(conversationId, {
        ...speaker, id: runId, kind: "task", title: text, status: "running", startedAt: at, costUsd: 0, files: [],
      });
      return batch;
    }
    if (!run || run.id !== runId) throw new Error("Missing request");
    switch (fact.kind) {
      case "steered":
        add("message.created", {
          ...message, files: [], id: "steer-" + runId, direction: "in", text: fact.text, clientId: fact.clientId,
        });
        break;
      case "replied":
        add("message.created", { ...message, files: [], id: "first-" + runId, direction: "out", text: fact.text });
        break;
      case "claimed":
        add("run.updated", run);
        break;
      case "waiting":
        if (direct) {
          if (fact.decisionId === "write." + runId) throw new Error("Unexpected direct question");
          add("run.updated", { ...run, title: "Pending: Review required" });
        } else if (fact.decisionId === "write." + runId) {
          const card = QuestionSchema.parse(JSON.parse(fact.text));
          this.#home.decision(runId, card);
          const id = "write-" + runId;
          add("question.asked", { id, runId, questions: [card] });
          this.#open = { id, runId, decisionId: fact.decisionId, card };
        } else if (fact.decisionId.startsWith("ask.")) {
          const id = fact.decisionId.slice(4);
          const { question } = this.#home.askRecord(runId, id);
          add("question.asked", question);
          this.#open = { id, runId, decisionId: fact.decisionId, card: question.questions[0]! };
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
        if (!direct && this.#open) {
          const { id, card, decisionId } = this.#open;
          if (this.#open.runId !== runId || (fact.kind === "resumed" && fact.decisionId !== decisionId)) {
            throw new Error("Question identity changed");
          }
          const decision = decisionId === "ask." + id
            ? this.#home.askRecord(runId, id).decision
            : this.#home.decision(runId, card);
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
        if (this.#profile) {
          const asked = this.#home.terminalAsk(runId);
          if (asked) add("run.updated", asked);
        }
        if (fact.kind === "done") {
          add("message.created", { ...message, files: [], id: "out-" + runId, direction: "out", text: fact.text });
        }
        const charge = direct ? direct.inspect(runId).charge : this.#home.terminalCharge(fact);
        if (!charge) throw new Error("Missing terminal charge");
        const { model, micros, unresolved } = charge;
        const terminal: Run = { ...run, status: fact.kind, endedAt: at, costUsd: micros / 1_000_000 };
        if (model) terminal.model = model;
        if (fact.kind === "failed") terminal.error = fact.text;
        if (unresolved) {
          terminal.error = [terminal.error, "Unresolved model charge"].filter(Boolean).join(". ");
        }
        add("run.updated", terminal);
        if (!direct) this.#open = undefined;
        this.#runs.delete(conversationId);
        break;
      }
    }
    return batch;
  }
}
