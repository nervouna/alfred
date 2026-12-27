import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { askCard } from "../../agent/ask-format.ts";
import { botToolOffer } from "../../agent/bot-tools.ts";
import { MAX_ASK_BRIEF_CHARS } from "../../agent/config.ts";
import { CARD_MAX_CHARS, unsafeCharacter } from "../../agent/external-confirm.ts";
import { BotIdSchema, DEFAULT_BOT_ID, QuestionAskedSchema } from "../../api/schema.ts";
import type { BotStore } from "../../bots/store.ts";
import { AssignmentSchema } from "../models/history.ts";
import { Id, plain } from "../operations/records.ts";

const Scope = z.strictObject({
  assignment: AssignmentSchema.strict(),
  runId: QuestionAskedSchema.shape.runId,
  deviceId: Id,
  revision: z.int().positive(),
});

const Authority = Scope.extend({
  actor: z.enum(["main", "child", "nested"]),
  kind: z.enum(["chat", "task", "revision", "ask"]),
  authenticatedOwner: z.boolean(),
  paired: z.boolean(),
  attended: z.boolean(),
  active: z.boolean(),
  allowed: z.boolean(),
  targetId: BotIdSchema,
});

export type AskAuthority = z.infer<typeof Authority>;

export interface AskHost {
  bots(): BotStore;
  current(): AskAuthority | undefined;
  now(): number;
}

function visible(text: string) {
  return !unsafeCharacter(text) && !/[\p{Co}\p{Cn}\u2800]/u.test(text);
}

const Request = Scope.extend({
  id: Id,
  botId: BotIdSchema,
  brief: z.string().refine(visible).trim().min(1).refine((value) => Array.from(value).length <= MAX_ASK_BRIEF_CHARS),
});
export type AskRequest = z.infer<typeof Request>;

export function parseRequest(value: unknown) {
  if (!plain(value) || !plain(value.assignment)) return;
  const request = Request.safeParse(value).data;
  if (!request || request.assignment.role !== "primary") return;
  if (request.botId === DEFAULT_BOT_ID || request.botId === request.assignment.bot) return;
  return request;
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function safeName(name: string) {
  return visible(name) && !/[\n\t]/.test(name);
}

export function prepare(host: AskHost, request: AskRequest, id: string) {
  try {
    const current = host.current();
    if (!plain(current) || !plain(current.assignment)) return;
    const grant = Authority.safeParse(current).data;
    if (!grant?.authenticatedOwner || !grant.paired || !grant.attended || !grant.active || !grant.allowed) return;
    if (grant.actor !== "main" || grant.kind !== "chat" || grant.targetId !== request.botId) return;
    if (grant.deviceId !== request.deviceId || grant.revision !== request.revision || grant.runId !== request.runId) return;
    if (!isDeepStrictEqual(grant.assignment, request.assignment)) return;
    const bots = host.bots();
    const botId = request.assignment.bot;
    const caller = bots.get(botId);
    if (botId !== DEFAULT_BOT_ID && (!caller || !safeName(caller.name) || !botToolOffer(caller, []).botAsk)) return;
    const target = bots.get(request.botId);
    if (!target || target.tools.length || !safeName(target.name)) return;
    const card = askCard(target, caller, request.brief);
    if (Array.from(card.question).length > CARD_MAX_CHARS) return;
    const question = QuestionAskedSchema.parse({
      id, runId: request.runId, ...(caller && { botId }), questions: [card],
    });
    const identity = digest({ request, question, caller, target });
    return { request, question, card, identity, botName: target.name };
  } catch {
    return;
  }
}

export type Prepared = NonNullable<ReturnType<typeof prepare>>;
