import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { looksLikeSecret } from "../../agent/secret.ts";
import { DEFAULT_BOT_ID as bot, MessageSendSchema } from "../../api/schema.ts";
import { transaction } from "../journal/database.ts";
import { readJournalHistory, text, verifyJournalFiles } from "../journal/inspect.ts";
import { RunId } from "../journal/records.ts";
import { checkSchema, digest, ordered, pairedSchema, pairedSelection } from "./paired.ts";
import { check, readDatabase, single } from "./selection.ts";

const beforeAudit = "715b042be6ebd229172ae17938ab126b7b6efc878b5379fa436bceddbd9dbe40";
const timestamp = z.iso.datetime({ precision: 3 });
const selection = pairedSelection.extend({
  profile: z.literal("paired-early-admission"),
  stage: z.enum(["before-audit", "after-audit", "before-approval", "dictation", "busy-text"]),
  primary: z.strictObject({ provider: z.literal("cedar"), model: z.literal("cedar-1"), disclose: z.tuple([z.literal("text")]) }),
  clock: z.literal("2026-01-02T12:00:00.000Z"),
  limits: z.strictObject({
    timeZone: z.literal("UTC"), dayMicros: z.literal(50_000), monthMicros: z.literal(100_000), runCapMicros: z.literal(20_000),
  }),
  runId: RunId, clientId: MessageSendSchema.shape.clientId, textSha256: z.string().regex(/^[a-f0-9]{64}$/),
  acceptedAt: timestamp, stoppedAt: timestamp.nullable(), budgetSession: z.uuidv4(), proposalId: z.uuidv4().nullable(),
});
type Selection = z.infer<typeof selection>;

function readAdmission(db: DatabaseSync, selected: Selection) {
  checkSchema(db, pairedSchema.commands);
  const { principal, runId, clientId, device, primary, stage, acceptedAt, stoppedAt } = selected;
  const { commands, events } = readJournalHistory(db, principal);
  check(commands.length === 1 && ordered(db, "journal_commands", 1)[0]?.runId === runId);
  const { receipt, intent, state } = commands[0]!;
  check(receipt.runId === runId && receipt.clientId === clientId && receipt.conversationId === bot);
  check(intent.input === (stage === "dictation" ? "voice" : "text") && !intent.files);
  check(!looksLikeSecret(clientId) && !looksLikeSecret(intent.text) && !/\bBearer\s+\S+/i.test(intent.text));
  check(!intent.text.trimStart().startsWith("/") && !intent.text.includes("\0") && digest(intent.text) === selected.textSha256);

  const [accepted, stopped] = events;
  check(accepted?.kind === "accepted" && accepted.at === acceptedAt);
  if (stoppedAt === null) {
    check(events.length === 1 && state === "accepted");
  } else {
    check(events.length === 2 && state === "stopped" && stopped?.kind === "stopped");
    check(stopped.at === stoppedAt && stoppedAt >= acceptedAt);
  }

  const computer = "locked";
  const prefix = intent.input === "voice" ? JSON.stringify(["voice", clientId, primary, device, computer]) + "\0" : "";
  const route = {
    principal, bot, device, computer, choice: primary, digest: digest(prefix + intent.text),
    ...(stage === "busy-text" && { busyText: true }),
  };
  const saved = ordered(db, "gateway_routes", 1)[0]!;
  check(saved.clientId === clientId && saved.version === 1 && saved.route === JSON.stringify(route));
  return { principal, receipt, intent, route, events, state };
}

function readProposal(db: DatabaseSync, { stage, proposalId, principal, runId, primary, clock }: Selection) {
  if (stage !== "before-approval") {
    check(proposalId === null);
    ordered(db, "model_proposals", 0);
    return null;
  }
  check(proposalId !== null);
  const proposal = ordered(db, "model_proposals", 1)[0]!;
  const scope = JSON.stringify([principal, bot, bot, "primary"]);
  const assignment = { principal, bot, conversation: bot, role: "primary", turn: runId };
  const card = { id: proposalId, assignment, choice: primary, expiresAt: Date.parse(clock) + 600_000 };
  check(proposal.sequence === 1 && proposal.id === proposalId && proposal.scope === scope && proposal.card === JSON.stringify(card));
  check(proposal.decision === "pending" && proposal.trial === "untried");
  return { card, decision: proposal.decision, trial: proposal.trial };
}

function readCore(db: DatabaseSync, selected: Selection) {
  const { stage, runId, device, principal, stoppedAt, budgetSession } = selected;
  const unaudited = stage === "before-audit";
  const initial = unaudited && stoppedAt === null;
  const schema = stoppedAt === null ? pairedSchema.beforeFirstDelivery : pairedSchema.core;
  checkSchema(db, initial ? beforeAudit : schema);
  check(db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check === "ok");
  check(ordered(db, "model_version", 1)[0]?.version === 1);
  check(ordered(db, "continuity_schema", 1)[0]?.version === 1);
  const meta = single(db, "SELECT id, version, CAST(session AS BLOB) AS session FROM budget_meta");
  check(meta.id === 1 && meta.version === 1 && text(meta.session) === budgetSession);
  ordered(db, "continuity_projects", 0);
  ordered(db, "continuity_events", 0);
  ordered(db, "model_turns", 0);
  const calls = ordered(db, "turn_calls", 0);
  const attempts = ordered(db, "budget_attempts", 0);
  if (!initial) check(ordered(db, "operation_schema", 1)[0]?.version === 1);
  const effects = initial ? [] : ordered(db, "operation_writes", 0);
  const [audit] = ordered(db, "turn_devices", unaudited ? 0 : 1);
  let submitter: string | null = null;
  if (audit) {
    check(audit.run === runId && audit.action === "submit" && audit.device === device);
    submitter = audit.device;
  }
  const proposal = readProposal(db, selected);

  let terminalCharge = null;
  if (stoppedAt !== null) {
    const delivery = ordered(db, "gateway_charges", 1)[0]!;
    const identity = JSON.stringify([principal, bot, runId, 2, stoppedAt, "stopped"]);
    terminalCharge = { model: null, micros: 0, unresolved: false };
    check(delivery.version === 1 && delivery.runId === runId && delivery.identity === identity);
    check(delivery.charge === JSON.stringify(terminalCharge));
  }
  return { submitter, proposal, model: null, calls, attempts, effects, terminalCharge };
}

export function inspectEarlyAdmission(directory: string, manifest: unknown) {
  try {
    const selected = selection.parse(manifest);
    check(isDeepStrictEqual(selected, manifest));
    const before = verifyJournalFiles(directory, selected.files);
    function verify() {
      check(isDeepStrictEqual(before, verifyJournalFiles(directory, selected.files)));
      check(isDeepStrictEqual(selected, manifest));
    }
    const admission = readDatabase(directory, "commands.sqlite", db =>
      transaction(db, "read", () => readAdmission(db, selected)));
    verify();
    const evidence = readDatabase(directory, "core.sqlite", db => readCore(db, selected));
    verify();
    return { ...admission, ...evidence };
  } catch {
    throw new Error("Invalid frozen early admission");
  }
}
