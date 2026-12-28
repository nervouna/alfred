import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { looksLikeSecret } from "../../agent/secret.ts";
import { DEFAULT_BOT_ID as bot } from "../../api/schema.ts";
import { Project, RecordSchema } from "../continuity/records.ts";
import { transaction } from "../journal/database.ts";
import { frozenMember, readJournalHistory, text, verifyJournalFiles } from "../journal/inspect.ts";
import { RunId, type JournalEvent, type Receipt } from "../journal/records.ts";
import { Charge, readSelection } from "./calls.ts";
import { check, checkVersions, coreColumns, readDatabase, single } from "./selection.ts";

export const pairedSelection = z.strictObject({
  version: z.literal(1), profile: z.literal("paired-text"), principal: z.literal("owner"), device: RunId,
  files: z.strictObject({ "commands.sqlite": frozenMember, "core.sqlite": frozenMember }),
});

export const pairedSchema = Object.freeze({
  commands: "6b464bca6de0eee88692e8d27c92251a8b45f7633538c741cd987f4d2438e8fe",
  core: "f4d2704ec1e604200e6f58f5cad64bd3364d0aa22a140815084cc2513afdcb3d",
  beforeFirstDelivery: "1d2068b0da310e02ad237f123c131e9ea4fbacdcca340f0c04e259be0a3cbe2b",
});
const day = "2026-01-02";
export const piTextUnits = Object.freeze({ systemWithWriteTool: 442, emptyUser: 42, emptyAssistant: 285 });
const outputLimit = 1024;
const unitsPerToken = 4;
const columns = {
  ...coreColumns,
  journal_commands: "runId",
  gateway_routes: "clientId version route",
  direct_turns: "run scope binding tier",
  gateway_charges: "runId version identity charge",
};
const integers = new Set(["version", "position", "sequence", "entries", "maxMicros", "runCapMicros", "actualMicros"]);
type Row = Record<string, SQLOutputValue>;

export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function appendedUnits(envelope: number, content: string) {
  const escaped = JSON.stringify(content).length - 2;
  return 1 + envelope + escaped;
}

export function checkSchema(db: DatabaseSync, expected: string) {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name LIMIT 40").all();
  check(digest(JSON.stringify(objects)) === expected);
  check(db.prepare("PRAGMA application_id").get()?.application_id === 0);
}

export function ordered(db: DatabaseSync, table: keyof typeof columns, count: number) {
  const fields = columns[table].split(" ").map(field => integers.has(field) ? field : `CAST(${field} AS BLOB) AS ${field}`);
  const query = db.prepare(`SELECT rowid AS ordinal, ${fields.join(", ")} FROM ${table} ORDER BY rowid LIMIT ?`);
  const rows: Row[] = [];
  for (const { ordinal, ...row } of query.iterate(count + 1)) {
    check(ordinal === rows.length + 1 && rows.length < count);
    for (const [key, value] of Object.entries(row)) {
      if (value instanceof Uint8Array) row[key] = text(value);
    }
    rows.push(row);
  }
  check(rows.length === count);
  return rows;
}

export function readTextHistory(db: DatabaseSync, principal: string) {
  checkSchema(db, pairedSchema.commands);
  const { commands, events } = readJournalHistory(db, principal);
  check(events.length === 3 * commands.length);
  const admissions = ordered(db, "journal_commands", commands.length);
  for (const [index, { receipt, intent }] of commands.entries()) {
    check(admissions[index]?.runId === receipt.runId);
    check(intent.input === "text" && !intent.files && !intent.text.trimStart().startsWith("/") && !looksLikeSecret(receipt.clientId));
  }
  return { commands, events };
}

type Input = ReturnType<typeof readTextHistory>["commands"][number];

export function readPrimaryRoute(saved: Row, principal: string, device: string, { clientId, text }: Input["intent"]) {
  const choice = { provider: "cedar", model: "cedar-1", disclose: ["text"] } as const;
  const route = { principal, bot, device, computer: "locked", choice, digest: digest(text) };
  check(saved.clientId === clientId && saved.version === 1 && saved.route === JSON.stringify(route));
  return route;
}

function readPairedCommands(db: DatabaseSync, principal: string, device: string) {
  const { commands, events } = readTextHistory(db, principal);
  const routes = ordered(db, "gateway_routes", commands.length);
  const records = commands.map(({ receipt, intent }, index) => {
    const { runId } = receipt;
    check(receipt.conversationId === bot);
    const accepted = events[index * 3]!;
    const claimed = events[index * 3 + 1]!;
    const last = events[index * 3 + 2]!;
    check(accepted.kind === "accepted" && claimed.kind === "claimed");
    check(accepted.runId === runId && claimed.runId === runId && last.runId === runId);
    check(last.kind === "done" || last.kind === "waiting");
    if (last.kind === "waiting") {
      check(index === commands.length - 1 && last.decisionId === "review." + runId && last.text === "Unknown charge");
    } else {
      check(last.text.trim() && !last.text.includes("\0") && !looksLikeSecret(last.text) && !/\bBearer\s+\S+/i.test(last.text));
    }
    const route = readPrimaryRoute(routes[index]!, principal, device, intent);
    return { receipt, intent, route, claimed, last };
  });
  return { principal, device, events, records };
}

type History = ReturnType<typeof readPairedCommands>;

export function readRequest(
  project: Project, row: Row, scope: string, command: Pick<History["records"][number], "intent" | "receipt" | "claimed">,
) {
  const record = RecordSchema.parse(JSON.parse(String(row.record)));
  check(row.record === JSON.stringify(record) && row.scope === scope && JSON.stringify(record.scope) === scope);
  check(row.position === project.records.size + 1 && row.id === record.source.id);
  check(row.id === "request." + command.receipt.runId && record.source.at === command.claimed.at);
  check(record.entry.kind === "request" && record.entry.text === command.intent.text);
  project.append(record);
  return record;
}

export function textEvidence(db: DatabaseSync, expected: string, principal: string, count: number, primary: number, completed: number) {
  checkSchema(db, expected);
  check(db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
  checkVersions(db);
  const meta = single(db, "SELECT id, CAST(session AS BLOB) AS session FROM budget_meta");
  check(meta.id === 1 && z.uuid().safeParse(text(meta.session)).success);
  check(!db.prepare("SELECT 1 FROM operation_writes").get());
  const project = new Project();
  const scope = JSON.stringify({ principalId: principal, conversationId: bot, projectId: "scratch", botId: bot });
  const index = ordered(db, "continuity_projects", 1)[0]!;
  check(index.entries === primary && index.scope === scope);
  const requests = ordered(db, "continuity_events", primary);
  const devices = ordered(db, "turn_devices", count);
  const proposals = ordered(db, "model_proposals", count);
  const models = ordered(db, "model_turns", count);
  const deliveries = completed ? ordered(db, "gateway_charges", completed) : [];

  function selection(position: number, device: string, receipt: Receipt, choice: { model: string }, expiresAt: number) {
    const { conversationId: bot, runId } = receipt;
    const audit = devices[position]!;
    check(audit.run === runId && audit.action === "submit" && audit.device === device);
    const assignment = { principal, bot, conversation: bot, role: "primary" as const, turn: runId };
    const model = models[position]!;
    const { card: proposal, decision, state: modelState } = readSelection(proposals[position]!, model, assignment);
    check(isDeepStrictEqual(proposal.choice, choice) && proposal.expiresAt === expiresAt);
    check(JSON.stringify(modelState) === model.state);
    return { proposal, decision, modelState };
  }

  function delivery(position: number, last: JournalEvent, model: string, micros: number, unresolved: boolean) {
    const frozen = deliveries[position]!;
    const terminalCharge = { model, micros, unresolved };
    const { conversationId, runId, id, at, kind } = last;
    check(frozen.version === 1 && frozen.runId === runId && frozen.charge === JSON.stringify(terminalCharge));
    check(frozen.identity === JSON.stringify([principal, conversationId, runId, id, at, kind]));
    return terminalCharge;
  }

  return { project, requests, scope, selection, delivery };
}

export function textRows(db: DatabaseSync, expected: string, principal: string, count: number, primary: number, completed: number) {
  const rows = textEvidence(db, expected, principal, count, primary, completed);
  const calls = ordered(db, "turn_calls", count);
  const charges = ordered(db, "budget_attempts", count);

  function attempt(position: number, device: string, receipt: Receipt, choice: { model: string }, last: JournalEvent) {
    const { runId } = receipt;
    const expiresAt = Date.parse(day + "T12:10:00Z");
    const { proposal, decision, modelState } = rows.selection(position, device, receipt, choice, expiresAt);
    const charge = Charge.parse(charges[position]);
    check(charge.ownerId === principal && charge.runId === runId && charge.model === choice.model);
    check(charge.purpose === "initial" && charge.day === day && charge.month === day.slice(0, 7));
    const id = charge.attemptId;
    const attempt = calls[position]!;
    check(attempt.id === id && attempt.run === runId && attempt.request === runId + ".0" && attempt.phase === charge.purpose);
    const response = last.kind === "done" ? { kind: "answer", text: last.text } : null;
    const call = { id, run: runId, request: attempt.request, phase: attempt.phase, response };
    if (last.kind === "done") {
      check(modelState.status === "ready" && attempt.response === JSON.stringify(response));
      const micros = charge.actualMicros;
      check(charge.status === "settled" && charge.reason === null && micros !== null && micros > 0 && micros <= charge.maxMicros);
    } else {
      check(modelState.status === "running" && modelState.id === id && attempt.response === null);
      check(charge.status === "unresolved" && charge.reason === "dispatched at restart" && charge.actualMicros === null);
    }
    return { proposal, decision, modelState, call, charge };
  }

  return { ...rows, attempt };
}

function readCore(db: DatabaseSync, history: History) {
  const { principal, device, events, records } = history;
  const count = records.length;
  const completed = records.at(-1)?.last.kind === "waiting" ? count - 1 : count;
  const expected = completed ? pairedSchema.core : pairedSchema.beforeFirstDelivery;
  const rows = textRows(db, expected, principal, count, count, completed);
  let settledMicros = 0;
  let outstandingMicros = 0;
  let inputUnits = 2 + piTextUnits.systemWithWriteTool;
  const turns = records.map((command, position) => {
    const { receipt, intent, route, last } = command;
    const request = readRequest(rows.project, rows.requests[position]!, rows.scope, command);
    const facts = rows.attempt(position, device, receipt, route.choice, last);
    const { charge } = facts;
    inputUnits += appendedUnits(piTextUnits.emptyUser, intent.text);
    check(charge.maxMicros === outputLimit + Math.ceil(inputUnits / unitsPerToken));
    check(charge.runCapMicros === 20_000 && settledMicros + charge.maxMicros <= 50_000);
    let terminalCharge = null;
    if (last.kind === "done") {
      const micros = charge.actualMicros!;
      terminalCharge = rows.delivery(position, last, route.choice.model, micros, false);
      settledMicros += micros;
      inputUnits += appendedUnits(piTextUnits.emptyAssistant, last.text);
    } else {
      outstandingMicros = charge.maxMicros;
    }
    return { receipt, intent, state: last.kind, request, route, ...facts, terminalCharge };
  });
  const spend = { settledMicros, outstandingMicros, unresolved: outstandingMicros > 0 };
  return { principal, device, events, turns, spend };
}

export function inspectPairedHome(directory: string, manifest: unknown) {
  try {
    const { files, principal, device } = pairedSelection.parse(manifest);
    const before = verifyJournalFiles(directory, files);
    const history = readDatabase(directory, "commands.sqlite", db =>
      transaction(db, "read", () => readPairedCommands(db, principal, device)));
    const result = readDatabase(directory, "core.sqlite", db => readCore(db, history));
    check(isDeepStrictEqual(before, verifyJournalFiles(directory, files)));
    return result;
  } catch {
    throw new Error("Invalid frozen paired home");
  }
}
