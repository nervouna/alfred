import { createHash } from "node:crypto";
import { types } from "node:util";
import { z } from "zod";

import { checkExternalTool, needsConfirmation, type ExternalServer } from "../../agent/external.ts";
import { CARD_MAX_CHARS, checkCall, unsafeCharacter } from "../../agent/external-confirm.ts";
import { checkMaxArg } from "../../agent/external-price.ts";
import { DEFAULT_BOT_ID } from "../../api/schema.ts";
import { AssignmentSchema, type Assignment } from "../models/history.ts";
import { currentRun, Id, plain, type OperationRun } from "../operations/policy.ts";

const Name = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).refine((name) =>
  !name.includes("__") && !Object.hasOwn(Object.prototype, name));
const Dollars = z.number().positive().refine((value) => {
  const micros = value * 1_000_000;
  return Number.isSafeInteger(micros) && micros / 1_000_000 === value;
});
const maxPerRun = z.int().positive().optional();
const ReadPrice = z.strictObject({
  perResult: z.strictObject({ data: Dollars }),
  reserveUsd: Dollars,
  maxArg: z.strictObject({ max_results: z.int().min(1).max(1000) }),
  maxPerRun,
});
const ActionPrice = z.strictObject({ priceUsd: Dollars, maxPerRun });
const Offer = z.strictObject({
  name: Name,
  tools: z.tuple([Name, Name]),
  confirm: z.record(Name, z.tuple([z.literal("text")])),
  spend: z.record(Name, z.union([ReadPrice, ActionPrice])),
  maxUsdPerRun: Dollars,
  maxUsdPerMonth: Dollars,
});

export function validateOffer(value: unknown) {
  try {
    const offer = Offer.parse(value);
    if (offer.name.toLowerCase() === DEFAULT_BOT_ID || new Set(offer.tools).size !== 2) throw new Error();
    if (Object.keys(offer.spend).length !== 2 || Object.keys(offer.confirm).length !== 1) throw new Error();
    const server: ExternalServer = { ...offer, url: "", headers: {}, unattended: [], subagents: [], mediaOrigins: [] };
    for (const tool of offer.tools) {
      const price = offer.spend[tool];
      if (!price || needsConfirmation(server, tool) !== ("priceUsd" in price)) throw new Error();
      if ("perResult" in price) {
        const fullPage = price.perResult.data * 1_000_000 * price.maxArg.max_results;
        if (!Number.isSafeInteger(fullPage) || fullPage > price.reserveUsd * 1_000_000) throw new Error();
      }
    }
    if (!offer.tools.some((tool) => needsConfirmation(server, tool))) throw new Error();
    return { offer, server };
  } catch {
    throw new Error("Unsupported external offer");
  }
}

export type Policy = ReturnType<typeof validateOffer>;

export interface Authorization {
  run: OperationRun;
  revision: number;
}

export function authority(current: () => Authorization | undefined, assignment: Assignment, name: string) {
  const grant = current();
  if (!grant || !Number.isSafeInteger(grant.revision) || grant.revision < 1) return;
  const run = currentRun(() => grant.run);
  if (!run?.authenticatedOwner || !run.attended || !run.active || run.actor !== "main") return;
  if (run.botId !== assignment.bot || run.conversationId !== assignment.conversation) return;
  if (run.principal !== assignment.principal || run.runId !== assignment.turn || !run.tools.includes(name)) return;
  return grant.revision;
}

const Text = z.string().min(1).max(CARD_MAX_CHARS * 2).refine((text) =>
  text.trim().length > 0 && !unsafeCharacter(text) && !/[\t\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800]/u.test(text));
const PageSize = z.union([z.int(), z.string().regex(/^[0-9]{1,6}$/).transform(Number)]);
const Query = z.strictObject({ query: Text, max_results: PageSize });
const Action = z.strictObject({ text: Text });

const Operation = z.strictObject({
  operationId: Id,
  assignment: AssignmentSchema.strict(),
  signal: z.instanceof(AbortSignal),
});
export type ExternalOperation = z.infer<typeof Operation>;

export function parseOperation(value: unknown) {
  if (!plain(value) || !plain(value.assignment)) return;
  return Operation.safeParse(value).data;
}

export interface ExternalRequest {
  readonly method: "tools/call";
  readonly operationId: string;
  readonly intentId: string;
  readonly name: string;
  readonly arguments: Readonly<z.infer<typeof Query> | z.infer<typeof Action>>;
}

export function prepare(policy: Policy, operation: ExternalOperation, call: unknown, current: () => Authorization | undefined, canAsk: boolean) {
  const { assignment, operationId } = operation;
  if (assignment.role !== "primary" || assignment.bot !== DEFAULT_BOT_ID) return;
  if (!plain(call) || Object.keys(call).length !== 2 || !plain(call.input)) return;
  const { offer, server } = policy;
  const fullName = call.name;
  const tool = offer.tools.find((name) => fullName === `mcp__${offer.name}__${name}`);
  if (!tool || typeof fullName !== "string" || checkExternalTool([server], fullName, false, false, canAsk)) return;
  const price = offer.spend[tool]!;
  const input = "priceUsd" in price ? Action.safeParse(call.input).data : Query.safeParse(call.input).data;
  if (!input) return;
  if ("maxArg" in price && checkMaxArg(fullName, price.maxArg, input)) return;
  const args = offer.confirm[tool] ?? ["query", "max_results"];
  const checked = checkCall(offer.name, tool, args, input);
  if (!checked.ok) return;
  const revision = authority(current, assignment, fullName);
  if (!revision) return;
  const identity = JSON.stringify({ operationId, assignment, revision, offer, tool, input });
  const intentId = createHash("sha256").update(identity).digest("hex");
  const request: ExternalRequest = Object.freeze({
    method: "tools/call", operationId, intentId, name: tool, arguments: Object.freeze(input),
  });
  const maxMicros = ("priceUsd" in price ? price.priceUsd : price.reserveUsd) * 1_000_000;
  const attempt = {
    ownerId: "external:" + offer.name, runId: assignment.turn, attemptId: operationId, model: fullName,
    purpose: intentId, maxMicros, runCapMicros: offer.maxUsdPerRun * 1_000_000,
  };
  const card = needsConfirmation(server, tool) ? checked.card : undefined;
  return { assignment, revision, request, price, attempt, card };
}

export type Prepared = NonNullable<ReturnType<typeof prepare>>;

const Key = z.strictObject({ operationId: Id, intentId: z.string().regex(/^[0-9a-f]{64}$/), status: z.literal("ok") });
const Item = z.strictObject({ id: Id, text: z.string().max(CARD_MAX_CHARS).optional() });
const Page = Key.extend({ data: z.array(Item) });
const Created = Key.extend({ id: Id });
export type ExternalReceipt = z.infer<typeof Page> | z.infer<typeof Created>;

export function measure({ request, price, attempt }: Prepared, value: unknown) {
  if (!plain(value) || value.operationId !== request.operationId || value.intentId !== request.intentId) return;
  if (value.status !== "ok" || Object.keys(value).length !== 4) return;
  if ("priceUsd" in price) {
    if (Created.safeParse(value).success) return { count: 1, micros: attempt.maxMicros };
    return;
  }
  const data = value.data;
  if (types.isProxy(data) || !Array.isArray(data) || !("max_results" in request.arguments)) return;
  const count = data.length;
  const micros = count * (price.perResult.data * 1_000_000);
  if (micros > attempt.maxMicros) return { count: 0, micros };
  if (count > request.arguments.max_results || Reflect.ownKeys(data).length !== count + 1) return;
  for (let i = 0; i < count; i++) {
    const item = Object.getOwnPropertyDescriptor(data, i);
    if (!item?.enumerable || !plain(item.value)) return;
  }
  const page = Page.safeParse(value).data;
  if (!page || new Set(page.data.map((item) => item.id)).size !== count) return;
  return { count, micros };
}
