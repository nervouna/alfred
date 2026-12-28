import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { looksLikeSecret } from "../../agent/secret.ts";
import { BotSchema, DEFAULT_BOT_ID, ModelSchema } from "../../api/schema.ts";
import { transaction } from "../journal/database.ts";
import { verifyJournalFiles } from "../journal/inspect.ts";
import { ChoiceSchema } from "../models/history.ts";
import {
  appendedUnits, digest, ordered, pairedSelection, piTextUnits, readPrimaryRoute, readRequest, readTextHistory, textRows,
} from "./paired.ts";
import { check, readDatabase } from "./selection.ts";

const schema = "666771c176ccd53b014122e280b4878d7784a4996978589b6d0315d0a6d810d4";
const selection = pairedSelection.extend({
  profile: z.literal("paired-two-chat-text"),
  primary: ChoiceSchema.strict(),
  direct: z.strictObject({
    bot: BotSchema.strict(), tier: ModelSchema, choice: ChoiceSchema.strict(),
    scope: z.string().regex(/^[a-f0-9]{64}$/), runCapMicros: z.int().positive().max(20_000),
  }),
});
type Selection = z.infer<typeof selection>;

function validateText(value: string, direct: boolean) {
  check(value.trim() && value.isWellFormed() && !value.includes("\0") && !looksLikeSecret(value) && !/\bBearer\s/i.test(value));
  if (direct) check(!unsafeCharacter(value));
}

function validateSelection({ principal, device, primary, direct }: Selection) {
  const { bot, tier, choice, scope, runCapMicros } = direct;
  check(isDeepStrictEqual(primary, { provider: "cedar", model: "cedar-1", disclose: ["text"] }));
  check(isDeepStrictEqual(choice, primary) || isDeepStrictEqual(choice, { provider: "maple", model: "maple-2", disclose: ["text"] }));
  check(bot.model === tier && !bot.tools.length && runCapMicros === Math.min(20_000, Math.floor(bot.runBudgetUsd * 1_000_000)));
  for (const value of [bot.name, bot.description, bot.instructions]) validateText(value, true);
  const approved = {
    principal, deviceId: device, actor: "main", attended: true, origin: "paired-app", scope: "direct-text",
    role: "primary", bot, choice, runCapMicros,
  };
  check(scope === digest(JSON.stringify([JSON.stringify(approved)])));
}

function history(db: DatabaseSync, { principal, device, direct }: Selection) {
  const { commands, events } = readTextHistory(db, principal);
  const primary = commands.filter(command => command.receipt.conversationId === DEFAULT_BOT_ID).length;
  check(primary > 0 && primary < commands.length);
  const routes = ordered(db, "gateway_routes", primary);
  const prior = new Map<string, number>();
  let previousClaim = 0;
  let index = 0;
  const records = commands.map(({ receipt, intent }) => {
    const { conversationId, runId } = receipt;
    const addressed = conversationId === direct.bot.id;
    check(addressed || conversationId === DEFAULT_BOT_ID);
    validateText(intent.text, addressed);
    const facts = events.filter(event => event.runId === runId);
    const [accepted, claimed, last] = facts;
    check(facts.length === 3 && accepted?.kind === "accepted" && claimed?.kind === "claimed" && last);
    check(accepted.id > (prior.get(conversationId) ?? 0) && claimed.id > previousClaim);
    previousClaim = claimed.id;
    prior.set(conversationId, last.id);
    check(last.kind === "done" || last.kind === "stopped" || last.kind === "waiting");
    if (last.kind === "done") validateText(last.text, addressed);
    if (last.kind === "stopped") check(addressed);
    if (last.kind === "waiting") {
      check(!addressed && last.decisionId === "review." + runId && last.text === "Unknown charge");
    }
    const route = addressed ? null : readPrimaryRoute(routes[index++]!, principal, device, intent);
    return { receipt, intent, claimed, last, route };
  });
  const deliveries = events.filter(event => event.kind === "done" || event.kind === "stopped");
  return { events, records, primary, deliveries };
}

type History = ReturnType<typeof history>;

function context(prompt?: string) {
  const { systemWithWriteTool, emptyUser, emptyAssistant } = piTextUnits;
  const emptyTool = JSON.stringify({ role: "system", content: "", toolsAdded: [], timestamp: 0 }).length;
  const system = prompt ? JSON.stringify({ role: "system", content: prompt, timestamp: 0 }).length : systemWithWriteTool;
  const systemText = prompt ? "system:".length + prompt.length : "system:\ntool+:".length + systemWithWriteTool - emptyTool;
  let priorUnits = 0;
  let priorText = 0;
  return function measure(input: string, output?: string) {
    const userUnits = appendedUnits(emptyUser, input);
    const userText = "\n\nuser:".length + input.length;
    const maxMicros = 1024 + Math.ceil((2 + system + priorUnits + userUnits) / 4);
    if (!output) return { maxMicros, actualMicros: null };
    const inputTokens = Math.ceil((systemText + priorText + userText) / 4);
    const reasoningUnits = 18;
    const outputTokens = Math.ceil((reasoningUnits + output.length) / 4);
    const exchangeUnits = userUnits + appendedUnits(emptyAssistant, output);
    const exchangeText = userText + "\n\nassistant:".length + output.length;
    priorUnits = prompt ? exchangeUnits : priorUnits + exchangeUnits;
    priorText = prompt ? exchangeText : priorText + exchangeText;
    return { maxMicros, actualMicros: inputTokens + outputTokens };
  };
}

function readCore(db: DatabaseSync, { principal, device, direct }: Selection, evidence: History) {
  const { bot, choice, tier, scope, runCapMicros } = direct;
  const { records, events, primary, deliveries } = evidence;
  const rows = textRows(db, schema, principal, records.length, primary, deliveries.length);
  const bindings = ordered(db, "direct_turns", records.length - primary);
  const primaryContext = context();
  const directContext = context([bot.name, bot.description, bot.instructions].join("\n"));
  let directIndex = 0;
  const turns = records.map((command, position) => {
    const { receipt, intent, route, last } = command;
    const run = receipt.runId;
    let request = null;
    let direct = null;
    if (route) {
      request = readRequest(rows.project, rows.requests[position - directIndex]!, rows.scope, command);
    } else {
      const binding = digest(JSON.stringify([run, scope, JSON.stringify(intent)]));
      direct = { run, scope, binding, tier };
      check(isDeepStrictEqual(direct, bindings[directIndex++]));
    }
    const facts = rows.attempt(position, device, receipt, route?.choice ?? choice, last);
    const { charge } = facts;
    const measure = route ? primaryContext : directContext;
    const expected = measure(intent.text, last.kind === "done" ? last.text : undefined);
    check(charge.maxMicros === expected.maxMicros && charge.actualMicros === expected.actualMicros);
    check(charge.runCapMicros === (route ? 20_000 : runCapMicros) && charge.maxMicros <= charge.runCapMicros);
    let terminalCharge = null;
    if (last.kind !== "waiting") {
      const index = deliveries.indexOf(last);
      const micros = charge.actualMicros ?? charge.maxMicros;
      terminalCharge = rows.delivery(index, last, charge.model, micros, last.kind === "stopped");
    }
    return { receipt, intent, state: last.kind, request, route, direct, ...facts, terminalCharge };
  });
  const charges = new Map(turns.map(turn => [turn.receipt.runId, turn.charge]));
  const chats = [DEFAULT_BOT_ID, bot.id].map(botId => ({
    botId, settledMicros: 0, outstandingMicros: 0, unresolved: false,
  }));
  const spend = { settledMicros: 0, outstandingMicros: 0, unresolved: false };
  for (const event of events) {
    const charge = charges.get(event.runId)!;
    const chat = chats.find(chat => chat.botId === event.conversationId)!;
    check(!spend.unresolved || event.kind === "waiting");
    for (const balance of [chat, spend]) {
      if (event.kind === "claimed") balance.outstandingMicros += charge.maxMicros;
      if (event.kind === "done") {
        balance.outstandingMicros -= charge.maxMicros;
        balance.settledMicros += charge.actualMicros!;
      }
      if (event.kind === "waiting" || event.kind === "stopped") balance.unresolved = true;
    }
    check(spend.settledMicros + spend.outstandingMicros <= 50_000);
  }
  return { principal, device, events, turns, chats, spend };
}

export function inspectDualHome(directory: string, manifest: unknown) {
  try {
    const selected = selection.parse(manifest);
    validateSelection(selected);
    const before = verifyJournalFiles(directory, selected.files);
    const evidence = readDatabase(directory, "commands.sqlite", db => transaction(db, "read", () => history(db, selected)));
    const result = readDatabase(directory, "core.sqlite", db => readCore(db, selected, evidence));
    check(isDeepStrictEqual(before, verifyJournalFiles(directory, selected.files)));
    check(isDeepStrictEqual(selected, manifest));
    return result;
  } catch {
    throw new Error("Invalid frozen two-chat home");
  }
}
