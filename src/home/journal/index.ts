import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";

import { BotIdSchema, DEFAULT_BOT_ID, MessageSendSchema, RunStopSchema } from "../../api/schema.ts";
import { newRunId } from "../../runs.ts";
import { transaction } from "./database.ts";

const RunId = RunStopSchema.shape.runId;
const Identifier = z.string().refine((value) => value.trim() !== "" && !value.includes("\0") && value.isWellFormed());
const Text = z.string().min(1);
const Delivery = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("accepted") }),
  z.strictObject({ kind: z.literal("claimed") }),
  z.strictObject({ kind: z.literal("progress"), key: Identifier, text: Text }),
  z.strictObject({ kind: z.literal("waiting"), decisionId: Identifier, text: Text }),
  z.strictObject({ kind: z.literal("resumed"), decisionId: Identifier }),
  z.strictObject({ kind: z.literal("stopped") }),
  z.strictObject({ kind: z.enum(["done", "failed"]), text: Text }),
]);
const Receipt = z.object({
  clientId: MessageSendSchema.shape.clientId,
  conversationId: BotIdSchema,
  runId: RunId,
});
const Envelope = Receipt.extend({
  principal: Identifier,
  id: z.int().positive(),
  at: z.iso.datetime(),
});

type MessageSend = z.infer<typeof MessageSendSchema>;
type Body = z.infer<typeof Delivery>;
type Row = Record<string, SQLOutputValue>;
export type Receipt = z.infer<typeof Receipt>;
export type JournalEvent = z.infer<typeof Envelope> & Body;
export type Admission = { status: "accepted" | "duplicate"; receipt: Receipt } | { status: "conflict" };
export type Transition = { status: "applied" | "duplicate"; event: JournalEvent } | { status: "missing" | "conflict" };

function normalize(input: unknown) {
  const message = MessageSendSchema.parse(input);
  return {
    type: message.type,
    clientId: message.clientId,
    botId: message.botId ?? DEFAULT_BOT_ID,
    input: message.input ?? "text",
    text: message.text,
    ...(message.files && { files: message.files }),
  };
}

function eventKey(body: Body): string {
  switch (body.kind) {
    case "progress":
      return `progress:${body.key}`;
    case "waiting":
    case "resumed":
      return `${body.kind}:${body.decisionId}`;
    case "done":
    case "failed":
    case "stopped":
      return "terminal";
    default:
      return body.kind;
  }
}

function decodeEvent(row: Row): JournalEvent {
  const body = Delivery.parse(JSON.parse(Text.parse(row.body)));
  if (eventKey(body) !== row.eventKey || JSON.stringify(body) !== row.body) throw new Error("Invalid journal event");
  return { ...Envelope.parse(row), ...body };
}

function stateOf(event: JournalEvent) {
  switch (event.kind) {
    case "claimed":
    case "progress":
    case "resumed":
      return "running";
    default:
      return event.kind;
  }
}

function decodeRun(row: Row) {
  const intent = normalize(JSON.parse(Text.parse(row.intent)));
  const receipt = Receipt.parse(row);
  if (intent.clientId !== receipt.clientId || intent.botId !== receipt.conversationId || JSON.stringify(intent) !== row.intent) {
    throw new Error("Invalid journal command identity");
  }
  const latest = decodeEvent(row);
  const pending = latest.kind === "waiting" ? latest : undefined;
  return { receipt, intent, state: stateOf(latest), pending };
}

function allowed(run: ReturnType<typeof decodeRun>, body: Body) {
  switch (body.kind) {
    case "accepted":
      return false;
    case "claimed":
      return run.state === "accepted";
    case "resumed":
      return run.pending?.decisionId === body.decisionId;
    case "stopped":
      return run.state === "accepted" || run.state === "running" || run.state === "waiting";
    default:
      return run.state === "running";
  }
}

const currentRun = `
  SELECT c.*, e.id, e.eventKey, e.at, e.body FROM main.journal_commands c
  LEFT JOIN main.journal_events e ON e.id = (
    SELECT max(id) FROM main.journal_events WHERE runId = c.runId
  )
`;

export class Journal {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = transaction(db, "initialize", () => db);
  }

  admit(principal: string, message: MessageSend): Admission {
    Identifier.parse(principal);
    const intent = normalize(message);
    const { clientId, botId: conversationId } = intent;
    const encoded = JSON.stringify(intent);
    return transaction(this.db, "write", () => {
      const prior = this.db.prepare(`${currentRun} WHERE c.principal = ? AND c.clientId = ?`).get(principal, clientId);
      if (prior) {
        const run = decodeRun(prior);
        if (prior.intent !== encoded) return { status: "conflict" };
        return { status: "duplicate", receipt: run.receipt };
      }
      const exists = this.db.prepare("SELECT 1 FROM main.journal_commands WHERE runId = ?");
      const runId = newRunId((id) => exists.get(id) !== undefined);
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

  get(principal: string, conversationId: string, runId: string) {
    Identifier.parse(principal);
    BotIdSchema.parse(conversationId);
    RunId.parse(runId);
    return transaction(this.db, "read", () => {
      const row = this.db.prepare(`
        ${currentRun} WHERE c.principal = ? AND c.conversationId = ? AND c.runId = ?
      `).get(principal, conversationId, runId);
      return row && decodeRun(row);
    });
  }

  readAfter(principal: string, conversationId: string, after: number, limit = 1000): JournalEvent[] {
    Identifier.parse(principal);
    BotIdSchema.parse(conversationId);
    z.int().nonnegative().parse(after);
    z.int().positive().parse(limit);
    return transaction(this.db, "read", () => {
      const rows = this.db.prepare(`
        SELECT c.principal, c.clientId, c.conversationId, e.*
        FROM main.journal_events e JOIN main.journal_commands c ON c.runId = e.runId
        WHERE c.principal = ? AND c.conversationId = ? AND e.id > ?
        ORDER BY e.id LIMIT ?
      `).all(principal, conversationId, after, limit);
      return rows.map(decodeEvent);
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

  settle(principal: string, runId: string, kind: "done" | "failed", text: string) {
    return this.transition(principal, runId, { kind, text });
  }

  private transition(principal: string, runId: string, input: Body): Transition {
    Identifier.parse(principal);
    RunId.parse(runId);
    const body = Delivery.parse(input);
    return transaction(this.db, "write", () => {
      const row = this.db.prepare(`${currentRun} WHERE c.principal = ? AND c.runId = ?`).get(principal, runId);
      if (!row) return { status: "missing" };
      const run = decodeRun(row);
      const existing = this.db.prepare(`
        SELECT * FROM main.journal_events WHERE runId = ? AND eventKey = ?
      `).get(runId, eventKey(body));
      if (existing) {
        const event = decodeEvent({ ...row, ...existing });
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
