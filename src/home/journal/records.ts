import type { SQLOutputValue } from "node:sqlite";
import { z } from "zod";

import { BotIdSchema, DEFAULT_BOT_ID, MessageSendSchema, RunStopSchema } from "../../api/schema.ts";

export const RunId = RunStopSchema.shape.runId;
export const Identifier = z.string().refine((value) => value.trim() !== "" && !value.includes("\0") && value.isWellFormed());
const Text = z.string().min(1);
const Answer = z.strictObject({
  client: MessageSendSchema.shape.clientId, attemptId: z.uuid(),
});
export type AnswerEvidence = z.infer<typeof Answer>;
export const Steering = z.strictObject({
  kind: z.literal("steered"),
  clientId: MessageSendSchema.shape.clientId,
  after: z.int().positive(),
  text: MessageSendSchema.shape.text.and(Identifier).refine(text => !text.trimStart().startsWith("/")),
  queue: Answer.optional(),
});
export const Delivery = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("accepted") }),
  z.strictObject({ kind: z.literal("claimed") }),
  Steering,
  z.strictObject({ kind: z.literal("progress"), key: Identifier, text: Text }),
  z.strictObject({ kind: z.literal("waiting"), decisionId: Identifier, text: Text }),
  z.strictObject({ kind: z.literal("resumed"), decisionId: Identifier }),
  z.strictObject({ kind: z.literal("stopped") }),
  z.strictObject({ kind: z.literal("replied"), text: Identifier, answer: Answer }),
  z.strictObject({ kind: z.literal("done"), text: Text, answer: Answer.optional() }),
  z.strictObject({ kind: z.literal("failed"), text: Text }),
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
export type SteeringMessage = Omit<MessageSend, "input" | "files"> & { input?: "text"; files?: never };
export type Body = z.infer<typeof Delivery>;
type Row = Record<string, SQLOutputValue>;
export type Receipt = z.infer<typeof Receipt>;
export type JournalEvent = z.infer<typeof Envelope> & Body;
export type Admission = { status: "accepted" | "duplicate"; receipt: Receipt } | { status: "conflict" };
export type Lookup = { status: "duplicate"; kind: "accepted" | "steered"; receipt: Receipt } | { status: "conflict" } | undefined;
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
    case "steered":
      return `steered:${body.clientId}`;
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
  const envelope = Envelope.parse(row);
  if (body.kind === "steered" && (body.clientId === envelope.clientId || body.after >= envelope.id)) {
    throw new Error("Invalid steering identity");
  }
  return { ...envelope, ...body };
}

function stateOf(event: JournalEvent) {
  switch (event.kind) {
    case "claimed":
    case "steered":
    case "replied":
    case "progress":
    case "resumed":
      return "running";
    default:
      return event.kind;
  }
}

function decodeCommand(row: Row) {
  const intent = normalize(JSON.parse(Text.parse(row.intent)));
  const receipt = Receipt.parse(row);
  if (intent.clientId !== receipt.clientId || intent.botId !== receipt.conversationId || JSON.stringify(intent) !== row.intent) {
    throw new Error("Invalid journal command identity");
  }
  return { receipt, intent };
}

type Run = ReturnType<typeof decodeCommand> & {
  state: ReturnType<typeof stateOf>;
  position: number;
  pending?: Extract<JournalEvent, { kind: "waiting" }>;
  steering?: Extract<JournalEvent, { kind: "steered" }>;
  replied?: Extract<JournalEvent, { kind: "replied" }>;
};

export function decodeRun(row: Row, latest = decodeEvent(row), previous?: Run): Run {
  const { receipt, intent } = previous ?? decodeCommand(row);
  const pending = latest.kind === "waiting" ? latest : undefined;
  const steering = latest.kind === "steered" ? latest : previous?.steering;
  const replied = latest.kind === "replied" ? latest : previous?.replied;
  return { receipt, intent, state: stateOf(latest), pending, position: latest.id, steering, ...(replied && { replied }) };
}

export function allowed(run: Run, body: Body) {
  const { steering, replied, receipt } = run;
  const queue = steering?.queue;
  switch (body.kind) {
    case "accepted":
      return false;
    case "claimed":
      return run.state === "accepted";
    case "steered":
      if (body.queue && (body.queue.client !== receipt.clientId || run.intent.files || run.intent.input !== "text" ||
          receipt.conversationId !== DEFAULT_BOT_ID)) return false;
      return run.state === "running" && !run.steering && body.after === run.position;
    case "replied":
      return !!queue && !replied && steering?.id === run.position && body.answer.client === receipt.clientId &&
        body.answer.attemptId === queue.attemptId;
    case "done":
      if (!queue) return run.state === "running" && !body.answer;
      return !!body.answer && !!replied && replied.id === run.position && body.answer.client === steering?.clientId &&
        body.answer.attemptId !== queue.attemptId;
    case "resumed":
      return !queue && run.pending?.decisionId === body.decisionId;
    case "progress":
      return !queue && run.state === "running";
    case "stopped":
      return run.state === "accepted" || run.state === "running" || run.state === "waiting";
    default:
      return run.state === "running";
  }
}
