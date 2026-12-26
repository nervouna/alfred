import { createHash } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { types } from "node:util";
import { z } from "zod";

import type { Question } from "../../api/schema.ts";

export const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_:@.-]{0,127}$/);

export function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && key !== "__proto__" && field?.enumerable && "value" in field;
  });
}

export function writeSchemas(Text: z.ZodString) {
  const Path = Text.refine((text) => {
    if (/[\\\n:]/.test(text)) return false;
    return text.split("/").every((part) => part && part.trim() === part && ![".", "..", "~"].includes(part));
  });

  const Write = z.strictObject({
    name: z.literal("computer_write"),
    input: z.strictObject({
      computer: Id,
      path: Path.refine((text) => !text.split("/").some((part) => part.toLowerCase() === ".git")),
      content: Text.refine((text) => text.trim().length > 0),
    }),
  });

  const Intent = z.strictObject({
    operationId: Id,
    principal: Id,
    conversationId: Id,
    runId: Id,
    botId: Id,
    actor: z.literal("main"),
    profile: z.literal("operate"),
    grantRevision: z.int().positive(),
    expiresAt: z.int().positive(),
    call: Write,
  });
  return { Path, Write, Intent };
}

type Intent = z.infer<ReturnType<typeof writeSchemas>["Intent"]>;

const Phase = z.enum(["waiting", "approved", "refused", "declined", "expired", "stopped", "uncertain", "interrupted", "written", "failed"]);
export type Phase = z.infer<typeof Phase>;
const Decision = z.enum(["confirm", "decline", "other"]).nullable();
type Decision = z.infer<typeof Decision>;

const Receipt = z.strictObject({
  operationId: Id,
  intentId: z.string(),
  computerId: Id,
  outcome: z.enum(["written", "failed"]),
  bytes: z.int().nonnegative(),
});
export type WriteReceipt = z.infer<typeof Receipt>;

export interface Operation {
  intent: Intent;
  intentId: string;
  card: Question;
  phase: Phase;
  decision: Decision;
  receipt?: WriteReceipt;
}

export function fingerprint(intent: Intent) {
  return createHash("sha256").update(JSON.stringify(intent)).digest("hex");
}

export function matchingReceipt(operation: Operation, value: unknown) {
  if (!plain(value)) return;
  const receipt = Receipt.safeParse(value).data;
  const { intent, intentId } = operation;
  if (!receipt || receipt.intentId !== intentId || receipt.operationId !== intent.operationId) return;
  if (receipt.computerId !== intent.call.input.computer) return;
  const expected = receipt.outcome === "written" ? Buffer.byteLength(intent.call.input.content) : 0;
  if (receipt.bytes === expected) return receipt;
}

function validDecision(phase: Phase, decision: Decision) {
  if (phase === "waiting") return decision === null;
  if (phase === "declined") return decision === "decline";
  if (phase === "refused") return decision !== "decline";
  if (phase === "stopped" || phase === "expired") return decision === null || decision === "confirm";
  return decision === "confirm";
}

export function decodeOperation(
  row: Record<string, SQLOutputValue>,
  Intent: z.ZodType<Intent>,
  cardFor: (intent: Intent) => Question | undefined,
): Operation {
  const intent = Intent.parse(JSON.parse(String(row.intent)));
  const intentId = fingerprint(intent);
  const card = cardFor(intent);
  if (row.operation_id !== intent.operationId || row.intent_id !== intentId || row.intent !== JSON.stringify(intent)) throw new Error();
  if (!card || row.card !== JSON.stringify(card)) throw new Error();
  const phase = Phase.parse(row.phase);
  const decision = Decision.parse(row.decision);
  if (!validDecision(phase, decision)) throw new Error();
  const operation: Operation = { intent, intentId, card, phase, decision };
  if (phase === "written" || phase === "failed") {
    const receipt = matchingReceipt(operation, JSON.parse(String(row.receipt)));
    if (!receipt || receipt.outcome !== phase || row.receipt !== JSON.stringify(receipt)) throw new Error();
    operation.receipt = receipt;
  } else if (row.receipt !== null) {
    throw new Error();
  }
  return operation;
}
