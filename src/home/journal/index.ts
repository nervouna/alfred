import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { BotIdSchema } from "../../api/schema.ts";
import { newRunId } from "../../runs.ts";
import { messageOwner, transaction } from "./database.ts";
import {
  allowed, decodeEvent, decodeRun, Delivery, eventKey, Identifier, normalize, RunId, Steering,
  type Admission, type AnswerEvidence, type Body, type JournalEvent, type Lookup, type MessageSend,
  type Receipt, type SteeringMessage, type Transition,
} from "./records.ts";

export type { Admission, JournalEvent, Lookup, Receipt, SteeringMessage, Transition } from "./records.ts";

type Intent = ReturnType<typeof normalize>;

interface Selection {
  runId?: string;
  clientId?: string;
  page?: { conversationId: string; after: number; limit: number };
}

function history(db: DatabaseSync, principal: string, { runId, clientId, page }: Selection) {
  const bounds = db.prepare(`
    SELECT (SELECT count(*) FROM main.journal_events) AS entries,
           (SELECT min(id) FROM main.journal_events) AS firstId,
           (SELECT max(id) FROM main.journal_events) AS lastId,
           (SELECT seq FROM main.sqlite_sequence WHERE name = 'journal_events') AS sequence
  `).get()!;
  if ((bounds.firstId ?? 1) !== 1 || (bounds.lastId ?? 0) !== bounds.entries || (bounds.sequence ?? 0) !== bounds.entries) {
    throw new Error("Incomplete journal");
  }
  const owner = messageOwner(db, principal);
  const priorRun = clientId && owner(clientId);
  const rows = db.prepare(`
    WITH page AS (
      SELECT e.runId FROM main.journal_events e LEFT JOIN main.journal_commands c ON c.runId = e.runId
      WHERE ((c.principal = ? AND c.conversationId = ?) OR c.runId IS NULL) AND e.id > ?
      ORDER BY e.id LIMIT ?
    ), selected(runId) AS (
      SELECT ? UNION SELECT ? UNION SELECT runId FROM page
    )
    SELECT c.*, e.id, e.eventKey, e.at, e.body FROM selected s
    LEFT JOIN main.journal_commands c ON c.runId = s.runId
    LEFT JOIN main.journal_events e ON e.runId = s.runId
    WHERE c.principal = ? OR (c.runId IS NULL AND e.id IS NOT NULL)
    ORDER BY e.id
  `).iterate(principal, page?.conversationId ?? null, page?.after ?? 0, page?.limit ?? 0, runId ?? null, priorRun ?? null, principal);
  const runs = new Map<string, ReturnType<typeof decodeRun>>();
  const messages = new Map<string, { kind: "accepted" | "steered"; receipt: Receipt; intent: Intent }>();
  const events: JournalEvent[] = [];
  for (const row of rows) {
    const event = decodeEvent(row);
    const { runId, clientId, conversationId, kind } = event;
    const prior = runs.get(runId);
    if (prior ? !allowed(prior, event) : kind !== "accepted") throw new Error("Invalid journal transition");
    const run = decodeRun(row, event, prior);
    runs.set(runId, run);
    if (page && conversationId === page.conversationId && event.id > page.after && events.length < page.limit) {
      events.push(event);
    }
    if (kind !== "accepted" && kind !== "steered") continue;
    if (owner(clientId) !== runId) throw new Error("Invalid journal message");
    const intent = kind === "accepted" ? run.intent : normalize({
      type: "message.send", clientId, botId: conversationId, text: event.text,
    });
    messages.set(clientId, { kind, receipt: { clientId, conversationId, runId }, intent });
  }
  if (clientId && priorRun !== undefined && !messages.has(clientId)) throw new Error("Incomplete journal message");
  function lookup(intent: Intent, target?: string): Lookup {
    const prior = messages.get(intent.clientId);
    if (!prior) return;
    const { kind, receipt } = prior;
    if (target !== undefined && (kind !== "steered" || receipt.runId !== target)) return { status: "conflict" };
    if (JSON.stringify(intent) !== JSON.stringify(prior.intent)) return { status: "conflict" };
    return { status: "duplicate", kind, receipt };
  }
  return { runs, events, lookup };
}

export class Journal {
  private readonly db: DatabaseSync;
  private readonly avoidRunId: (id: string) => boolean;

  constructor(db: DatabaseSync, avoidRunId: (id: string) => boolean = () => false) {
    this.db = transaction(db, "initialize", () => db);
    this.avoidRunId = avoidRunId;
  }

  lookup(principal: string, message: MessageSend, runId?: string): Lookup {
    Identifier.parse(principal);
    if (runId !== undefined) RunId.parse(runId);
    const intent = normalize(message);
    return transaction(this.db, "read", () => {
      const { lookup } = history(this.db, principal, { clientId: intent.clientId });
      return lookup(intent, runId);
    });
  }

  admit(principal: string, message: MessageSend): Admission {
    Identifier.parse(principal);
    const intent = normalize(message);
    const { clientId, botId: conversationId } = intent;
    const encoded = JSON.stringify(intent);
    return transaction(this.db, "write", () => {
      const prior = history(this.db, principal, { clientId }).lookup(intent);
      if (prior) {
        if (prior.status === "conflict" || prior.kind !== "accepted") return { status: "conflict" };
        return { status: "duplicate", receipt: prior.receipt };
      }
      const exists = this.db.prepare("SELECT 1 FROM main.journal_commands WHERE runId = ?");
      const runId = newRunId(id => this.avoidRunId(id) || exists.get(id) !== undefined);
      const receipt = { clientId, conversationId, runId };
      const inserted = this.db.prepare(`
        INSERT INTO main.journal_commands (principal, clientId, conversationId, runId, intent)
        VALUES (?, ?, ?, ?, ?)
      `).run(principal, clientId, conversationId, runId, encoded);
      if (inserted.changes !== 1) throw new Error("Command not persisted");
      this.record(principal, receipt, { kind: "accepted" });
      return { status: "accepted", receipt };
    });
  }

  steer(principal: string, runId: string, expectedPosition: number, message: SteeringMessage, queue?: AnswerEvidence): Admission {
    Identifier.parse(principal);
    RunId.parse(runId);
    const intent = normalize(message);
    const { botId: conversationId, clientId, text } = intent;
    if (intent.input !== "text" || intent.files) throw new Error("Plain text required");
    const body = Steering.parse({ kind: "steered", after: expectedPosition, clientId, text, ...(queue && { queue }) });
    return transaction(this.db, "write", () => {
      const { runs, lookup } = history(this.db, principal, { runId, clientId });
      const prior = lookup(intent, runId);
      if (prior?.status === "conflict") return prior;
      const run = runs.get(runId);
      const saved = run?.steering;
      if (prior && (queue || saved?.queue) && (saved?.after !== expectedPosition ||
          saved.queue?.client !== queue?.client || saved.queue?.attemptId !== queue?.attemptId)) return { status: "conflict" };
      if (prior) return { status: "duplicate", receipt: prior.receipt };
      if (!run || run.receipt.conversationId !== conversationId || !allowed(run, body)) return { status: "conflict" };
      const receipt = { clientId, conversationId, runId };
      this.record(principal, receipt, body);
      return { status: "accepted", receipt };
    });
  }

  get(principal: string, conversationId: string, runId: string) {
    Identifier.parse(principal);
    BotIdSchema.parse(conversationId);
    RunId.parse(runId);
    return transaction(this.db, "read", () => {
      const run = history(this.db, principal, { runId }).runs.get(runId);
      if (run?.receipt.conversationId === conversationId) return run;
    });
  }

  readAfter(principal: string, conversationId: string, after: number, limit = 1000): JournalEvent[] {
    Identifier.parse(principal);
    BotIdSchema.parse(conversationId);
    z.int().nonnegative().parse(after);
    z.int().positive().parse(limit);
    return transaction(this.db, "read", () => {
      return history(this.db, principal, { page: { conversationId, after, limit } }).events;
    });
  }

  claim(principal: string, runId: string) {
    return this.transition(principal, runId, { kind: "claimed" });
  }

  append(principal: string, runId: string, key: string, text: string) {
    return this.transition(principal, runId, { kind: "progress", key, text });
  }

  wait(principal: string, runId: string, decisionId: string, text: string) {
    return this.transition(principal, runId, { kind: "waiting", decisionId, text });
  }

  resume(principal: string, runId: string, decisionId: string) {
    return this.transition(principal, runId, { kind: "resumed", decisionId });
  }

  stop(principal: string, runId: string) {
    return this.transition(principal, runId, { kind: "stopped" });
  }

  reply(principal: string, runId: string, text: string, answer: AnswerEvidence) {
    return this.transition(principal, runId, { kind: "replied", text, answer });
  }

  settle(principal: string, runId: string, kind: "done" | "failed", text: string, answer?: AnswerEvidence) {
    return this.transition(principal, runId, { kind, text, ...(answer && { answer }) });
  }

  private transition(principal: string, runId: string, input: Body): Transition {
    Identifier.parse(principal);
    RunId.parse(runId);
    const body = Delivery.parse(input);
    return transaction(this.db, "write", () => {
      const run = history(this.db, principal, { runId }).runs.get(runId);
      if (!run) return { status: "missing" };
      const existing = this.db.prepare(`
        SELECT * FROM main.journal_events WHERE runId = ? AND eventKey = ?
      `).get(runId, eventKey(body));
      if (existing) {
        const event = decodeEvent({ principal, ...run.receipt, ...existing });
        if (existing.body !== JSON.stringify(body)) return { status: "conflict" };
        return { status: "duplicate", event };
      }
      if (!allowed(run, body)) return { status: "conflict" };
      return { status: "applied", event: this.record(principal, run.receipt, body) };
    });
  }

  private record(principal: string, receipt: Receipt, body: Body): JournalEvent {
    const at = new Date().toISOString();
    const row = this.db.prepare(`
      INSERT INTO main.journal_events (runId, eventKey, at, body) VALUES (?, ?, ?, ?) RETURNING id
    `).get(receipt.runId, eventKey(body), at, JSON.stringify(body));
    const id = z.int().positive().parse(row?.id);
    return { ...receipt, principal, id, at, ...body };
  }
}
