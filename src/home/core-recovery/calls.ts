import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { AssignmentSchema, ChoiceSchema } from "../models/history.ts";
import type { Operation } from "../operations/records.ts";
import type { Command } from "./history.ts";
import { check, single } from "./selection.ts";

const Proposal = z.strictObject({
  id: z.uuid(), assignment: AssignmentSchema, choice: ChoiceSchema, expiresAt: z.int().positive(),
});
const Status = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({ status: z.literal("running"), id: z.uuid() }),
  z.strictObject({ status: z.literal("blocked"), id: z.uuid(), reason: z.enum(["transport", "timeout", "refusal"]) }),
]);

type Row = Record<string, SQLOutputValue>;

export function readSelection(proposal: Row, turn: Row, assignment: Command["assignment"]) {
  const card = Proposal.parse(JSON.parse(String(proposal.card)));
  const scope = JSON.stringify([assignment.principal, assignment.bot, assignment.conversation, assignment.role]);
  check(proposal.scope === scope && turn.scope === scope && turn.turn === assignment.turn);
  check(proposal.id === card.id && turn.proposal === card.id && proposal.decision === "accept" && proposal.trial === "untried");
  check(isDeepStrictEqual(assignment, card.assignment) && JSON.stringify(card) === proposal.card);
  const state = Status.parse(JSON.parse(String(turn.state)));
  return { card, decision: proposal.decision, state };
}

function selection(db: DatabaseSync, { assignment }: Command) {
  const proposal = single(db, "SELECT * FROM model_proposals");
  const turn = single(db, "SELECT * FROM model_turns");
  const { card, decision, state } = readSelection(proposal, turn, assignment);
  return { id: card.id, choice: card.choice, decision, state };
}

export const Charge = z.strictObject({
  attemptId: z.uuid(), ownerId: z.string(), runId: z.string(), model: z.string(),
  purpose: z.enum(["initial", "result"]), maxMicros: z.int().positive().max(4096), runCapMicros: z.int().positive(),
  day: z.iso.date(), month: z.string(), actualMicros: z.int().nonnegative().nullable(),
  status: z.enum(["held", "dispatched", "settled", "unresolved"]),
  reason: z.enum(["missing", "excess", "receipt interrupted", "held at restart", "dispatched at restart"]).nullable(),
});

function spendFor(charges: z.infer<typeof Charge>[]) {
  let settledMicros = 0;
  let outstandingMicros = 0;
  for (const charge of charges) {
    const { status, actualMicros, reason, runCapMicros, maxMicros } = charge;
    check(runCapMicros === charges[0]?.runCapMicros && charge.day.slice(0, 7) === charge.month);
    check(settledMicros + maxMicros <= runCapMicros && outstandingMicros === 0);
    if (status === "settled") {
      check(reason === null && actualMicros !== null && actualMicros <= maxMicros);
      settledMicros += actualMicros;
      continue;
    }
    if (status === "unresolved") {
      check(reason !== null && (reason !== "excess" || (actualMicros !== null && actualMicros > maxMicros)));
    } else {
      check(actualMicros === null && reason === null);
    }
    outstandingMicros = Math.max(maxMicros, actualMicros ?? 0);
  }
  check(Number.isSafeInteger(settledMicros + outstandingMicros));
  return { settledMicros, outstandingMicros, unresolved: outstandingMicros > 0 };
}

export const Answer = z.strictObject({ kind: z.literal("answer"), text: z.string().min(1) });

export function readCalls(db: DatabaseSync, command: Command, operation?: Operation) {
  const model = selection(db, command);
  const { assignment, events } = command;
  const attempts = db.prepare("SELECT * FROM turn_calls ORDER BY rowid LIMIT 3").all();
  const charges = db.prepare("SELECT * FROM budget_attempts ORDER BY rowid LIMIT 3").all().map(row => Charge.parse(row));
  check(attempts.length > 0 && attempts.length <= 2 && attempts.length === charges.length);
  const calls = attempts.map((attempt, index) => {
    const charge = charges[index]!;
    const phase = index === 0 ? "initial" : "result";
    check(attempt.run === assignment.turn && attempt.request === assignment.turn + ".0" && attempt.phase === phase);
    check(charge.ownerId === assignment.principal && charge.runId === assignment.turn && charge.model === model.choice.model);
    check(charge.attemptId === attempt.id && charge.purpose === phase);
    if (index === 0 && operation) {
      check(attempt.response === JSON.stringify({ kind: "write", input: operation.intent.call.input }));
    } else if (attempt.response !== null) {
      const answer = Answer.parse(JSON.parse(String(attempt.response)));
      check(JSON.stringify(answer) === attempt.response && charge.status === "settled");
    }
    return { id: attempt.id, phase, request: attempt.request, charge, responseRecorded: attempt.response !== null };
  });
  const last = attempts.at(-1)!;
  const progress = events.find(event => event.kind === "progress" && event.key === "tool");
  check(attempts.length === 1 || (operation && progress));
  if (model.state.status !== "ready") {
    check(model.state.id === last.id && last.response === null);
  }
  const terminal = events.at(-1);
  if (terminal?.kind === "done") {
    check(!operation || attempts.length === 2);
    check(last.response === JSON.stringify({ kind: "answer", text: terminal.text }));
  }
  return { model, calls, spend: spendFor(charges) };
}
