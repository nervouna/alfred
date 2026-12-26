import type { SQLOutputValue } from "node:sqlite";
import { z } from "zod";

import { BotIdSchema, DEFAULT_BOT_ID, MessageSendSchema, RunStopSchema } from "../../api/schema.ts";

export const RunId = RunStopSchema.shape.runId;
export const Identifier = z.string().refine((value) => value.trim() !== "" && !value.includes("\0") && value.isWellFormed());
const Text = z.string().min(1);
export const Delivery = z.discriminatedUnion("kind", [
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

export type MessageSend = z.infer<typeof MessageSendSchema>;
export type Body = z.infer<typeof Delivery>;
type Row = Record<string, SQLOutputValue>;
export type Receipt = z.infer<typeof Receipt>;
export type JournalEvent = z.infer<typeof Envelope> & Body;
export type Admission = { status: "accepted" | "duplicate"; receipt: Receipt } | { status: "conflict" };
export type Transition = { status: "applied" | "duplicate"; event: JournalEvent } | { status: "missing" | "conflict" };

export function normalize(input: unknown) {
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

export function eventKey(body: Body): string {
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

export function decodeEvent(row: Row): JournalEvent {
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

export function decodeRun(row: Row) {
  const intent = normalize(JSON.parse(Text.parse(row.intent)));
  const receipt = Receipt.parse(row);
  if (intent.clientId !== receipt.clientId || intent.botId !== receipt.conversationId || JSON.stringify(intent) !== row.intent) {
    throw new Error("Invalid journal command identity");
  }
  const latest = decodeEvent(row);
  const pending = latest.kind === "waiting" ? latest : undefined;
  return { receipt, intent, state: stateOf(latest), pending };
}

export function allowed(run: ReturnType<typeof decodeRun>, body: Body) {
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
