import { z } from "zod";

import { confirmationTap } from "../../agent/confirmation.ts";
import { CARD_MAX_CHARS, checkCall, unsafeCharacter } from "../../agent/external-confirm.ts";
import { checkToolInput, resolveInside } from "../../agent/guard.ts";
import type { QuestionOutcome } from "../../agent/questions.ts";
import { checkSubagentTool, checkSubagentWrite, writeScope } from "../../agent/subagents.ts";
import { DEFAULT_BOT_ID, type Question } from "../../api/schema.ts";
import { Id, plain, writeSchemas } from "./records.ts";

export { Id, plain };

const Run = z.strictObject({
  principal: Id,
  conversationId: Id,
  runId: Id,
  botId: Id,
  actor: z.enum(["main", "child", "nested"]),
  authenticatedOwner: z.boolean(),
  attended: z.boolean(),
  active: z.boolean(),
  tools: z.array(z.string()).readonly(),
  pdfDocuments: z.boolean(),
  computer: z.strictObject({
    computerId: Id,
    botId: Id,
    profile: z.enum(["observe", "operate"]),
    grantRevision: z.int().positive(),
    registered: z.boolean(),
    unlocked: z.boolean(),
    scratch: z.boolean(),
  }).optional(),
});

export type OperationRun = z.infer<typeof Run>;

export function currentRun(current: () => OperationRun | undefined) {
  try {
    return Run.safeParse(current()).data;
  } catch {
    return undefined;
  }
}

function visible(text: string) {
  return !unsafeCharacter(text) && !/[\t\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800]/u.test(text);
}

const Text = z.string().min(1).max(2 * CARD_MAX_CHARS).refine(visible);
const { Write, Path, Intent } = writeSchemas(Text);

export { Intent };
export type Intent = z.infer<typeof Intent>;

export function writeCall(call: unknown) {
  if (!plain(call) || !plain(call.input)) return undefined;
  return Write.safeParse(call).data;
}

export function authorized(run: OperationRun | undefined, computer: string) {
  if (!run?.authenticatedOwner || !run.active || !run.attended || run.actor !== "main") return false;
  if (!run.tools.includes("computer_write")) return false;
  const grant = run.computer;
  return grant?.registered && grant.unlocked && grant.scratch && grant.computerId === computer && grant.botId === run.botId && grant.profile === "operate";
}

export function owns(run: OperationRun | undefined, intent: Intent) {
  if (!run?.authenticatedOwner || !run.attended || run.actor !== intent.actor) return false;
  return run.principal === intent.principal && run.conversationId === intent.conversationId && run.runId === intent.runId && run.botId === intent.botId;
}

export function cardFor(intent: Intent) {
  const args = {
    operationId: intent.operationId,
    botId: intent.botId,
    profile: intent.profile,
    grantRevision: intent.grantRevision,
    ...intent.call.input,
    append: false,
  };
  const keys = ["operationId", "botId", "profile", "grantRevision", "computer", "path", "append", "content"];
  const checked = checkCall("home", "computer_write", keys, args);
  if (checked.ok) return checked.card;
}

export function decision(card: Question, outcome: QuestionOutcome) {
  if (!plain(outcome) || "cancelled" in outcome || outcome.via !== "tap") return "other";
  if (Object.keys(outcome).length !== 2 || !plain(outcome.answers)) return "other";
  if (Object.keys(outcome.answers).length !== 1 || !Object.hasOwn(outcome.answers, card.question)) return "other";
  return confirmationTap(outcome, card);
}

const Read = z.strictObject({ name: z.literal("Read"), input: z.strictObject({ file_path: Path }) });

export function allowedRead(workspace: string, run: OperationRun | undefined, call: unknown) {
  if (!run?.active || !run.authenticatedOwner || !run.tools.includes("Read")) return false;
  if (!plain(call) || !plain(call.input)) return false;
  const read = Read.safeParse(call).data;
  if (!read) return false;
  const { name, input } = read;
  const botId = run.botId === DEFAULT_BOT_ID ? undefined : run.botId;
  const options = { ...writeScope({ botId, unattended: !run.attended }), pdfDocuments: run.pdfDocuments };
  try {
    if (run.actor !== "main" && (checkSubagentTool(name) || checkSubagentWrite(workspace, name, input))) return false;
    if (checkToolInput(workspace, name, input, options)) return false;
    const resolved = resolveInside(workspace, input.file_path);
    return !!resolved && !checkToolInput(workspace, name, { file_path: resolved }, options);
  } catch {
    return false;
  }
}
