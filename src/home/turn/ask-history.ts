import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { askCard, wrappedAnswer } from "../../agent/ask-format.ts";
import { ASK_TIMEOUT_MS } from "../../agent/config.ts";
import { BotSchema, DEFAULT_BOT_ID, RunStopSchema, type Bot, type QuestionAsked, type Run } from "../../api/schema.ts";
import { BotStore } from "../../bots/store.ts";
import { digest, type AskRequest } from "../asks/policy.ts";
import type { Budget, BudgetAttempt } from "../budget/index.ts";
import type { JournalEvent } from "../journal/index.ts";
import type { Assignment, Choice, ModelPolicy } from "../models/index.ts";
import { askEvidence, type PairedAskHost } from "./asked.ts";
import type { History } from "./history.ts";
import { destinations } from "./runtime.ts";

interface Source {
  history: History;
  commands: DatabaseSync;
  models: ModelPolicy;
  budget: Budget;
  host: PairedAskHost;
  parent: Choice;
  deviceId: string;
  principal: string;
  facts(runId: string): JournalEvent[];
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Inconsistent paired ask history");
}

function binding(db: DatabaseSync, commands: DatabaseSync, identity: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'ask_profile'").get()) {
    if (commands.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'gateway_routes'").get()) {
      check(!commands.prepare("SELECT 1 FROM gateway_routes WHERE json_extract(route, '$.pairedAsk') = 1").get());
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`CREATE TABLE ask_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL, identity TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ask_cards (
        parent TEXT PRIMARY KEY, child TEXT NOT NULL UNIQUE, name TEXT NOT NULL, card TEXT NOT NULL,
        reservation TEXT UNIQUE, terminal TEXT
      ) STRICT`);
      db.prepare("INSERT INTO ask_profile VALUES (1, ?, ?)").run(randomUUID(), identity);
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
    }
  }
  const row = db.prepare("SELECT generation, identity FROM ask_profile WHERE id = 1").get();
  check(row?.identity === identity);
  return digest([z.uuid().parse(row.generation), identity]);
}

function version(db: DatabaseSync) {
  return db.prepare("PRAGMA data_version").get()!.data_version;
}

function interruption(card: string, events: JournalEvent[]) {
  return "interrupt." + digest([card, events.slice(0, 2)]);
}

export class AskHistory {
  readonly profile: Readonly<{ owner: string; botId: string; generation: string }>;
  readonly #source: Source;
  readonly #unchanged: () => boolean;

  constructor(source: Source) {
    const { principal, deviceId, history: { db }, commands, parent, host } = source;
    const { botId, tier, choice, store, clientId, text } = host;
    check(store instanceof BotStore && BotSchema.shape.id.safeParse(botId).success);
    check(parent.disclose.includes("text") && parent.disclose.includes("tool"));
    check(destinations.slice(0, 2).some(item => isDeepStrictEqual(choice, { ...item, disclose: ["text"] })));
    const identity = digest([principal, deviceId, parent, botId, tier, choice, clientId, text]);
    check(!commands.prepare("SELECT 1 FROM journal_commands WHERE principal != ? OR conversationId != ?").get(principal, DEFAULT_BOT_ID));
    this.profile = Object.freeze({ owner: principal, botId, generation: binding(db, commands, identity) });
    this.#source = source;
    const core = version(db);
    const journal = version(commands);
    this.#unchanged = () => core === version(db) && journal === version(commands);
    this.verify();
  }

  verify() {
    const { commands, history: { db } } = this.#source;
    check(this.#unchanged());
    const collision = commands.prepare("SELECT 1 FROM journal_commands WHERE runId = ?");
    const cards = db.prepare("SELECT parent, child FROM ask_cards").all();
    for (const row of cards) {
      check(typeof row.child === "string" && typeof row.parent === "string" && !collision.get(row.child) && collision.get(row.parent));
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_writes'").get()) {
      check(!db.prepare("SELECT 1 FROM ask_cards JOIN operation_writes ON operation_id IN ('write.' || parent, 'write.' || child)").get());
    }
  }

  #card(assignment: Assignment, id: string, name: string) {
    const { history, models, principal, parent, deviceId, host } = this.#source;
    const runId = assignment.turn;
    const evidence = askEvidence(history, assignment, deviceId, id);
    const { row, request, question } = evidence;
    check(request.botId === host.botId && request.id !== runId && RunStopSchema.shape.runId.safeParse(request.id).success);
    check(isDeepStrictEqual(question.questions, [askCard({ id: request.botId, name }, undefined, request.brief)]));
    const calls = history.db.prepare("SELECT id, request, response FROM turn_calls WHERE run = ? AND phase = 'initial'").all(runId);
    const call = calls[0];
    check(calls.length === 1 && call?.request === runId + ".0" && typeof call.id === "string" && typeof call.response === "string");
    check(isDeepStrictEqual(JSON.parse(call.response), { kind: "ask", input: { botId: request.botId, brief: request.brief } }));
    check(isDeepStrictEqual(models.inspect(assignment)?.choice, parent));
    const initial = this.#source.budget.inspect(principal, call.id);
    check(initial?.runId === runId && initial.purpose === "initial" && initial.model === parent.model && initial.status === "settled");
    const card = digest([this.profile, row.identity, row.request, row.question, name, call, initial]);
    return { ...evidence, card };
  }

  show(request: AskRequest, question: QuestionAsked, bot: Bot) {
    const { card, row } = this.#card(request.assignment, question.id, bot.name);
    check(row.id === request.id && row.status === "waiting" && row.question === JSON.stringify(question));
    this.#source.history.db.prepare("INSERT INTO ask_cards(parent, child, name, card) VALUES (?, ?, ?, ?)")
      .run(request.runId, request.id, bot.name, card);
  }

  #evidence(assignment: Assignment, id: string, phase?: "interrupt" | "terminal") {
    const { history: { db }, facts, host } = this.#source;
    const saved = db.prepare("SELECT * FROM ask_cards WHERE parent = ?").get(assignment.turn);
    check(saved && typeof saved.name === "string");
    const evidence = this.#card(assignment, id, saved.name);
    check(saved.card === evidence.card && saved.child === evidence.row.id);
    const events = facts(assignment.turn);
    const [start, claim, pending, resume] = events;
    const key = "ask." + id;
    check(start?.kind === "accepted" && start.clientId === host.clientId && claim?.kind === "claimed");
    if (phase === "interrupt" || (phase === "terminal" && pending?.kind === "stopped")) {
      const { row } = evidence;
      check(phase === "interrupt"
        ? events.length === 2 && ((row.status === "waiting" && saved.terminal === null) ||
          (row.status === "cancelled" && saved.terminal === interruption(evidence.card, events)))
        : events.length === 3 && row.status === "cancelled");
      check(saved.reservation === null && row.ticket === null && row.tapped === null && row.claim === null &&
        row.result === null && row.receipt === null && !this.#source.history.devices(assignment.turn).answer);
      check(db.prepare("SELECT count(*) AS n FROM turn_calls WHERE run IN (?, ?) OR request = ?")
        .get(assignment.turn, row.id, "ask." + row.id)?.n === 1);
      check(db.prepare("SELECT count(*) AS n FROM budget_attempts WHERE runId IN (?, ?)").get(assignment.turn, row.id)?.n === 1);
      check(!db.prepare(`
        SELECT 1 FROM model_turns WHERE turn = ?
        UNION ALL SELECT 1 FROM model_proposals WHERE json_extract(card, '$.assignment.turn') = ?
        UNION ALL SELECT 1 FROM home_asks_v1 WHERE runId = ?
      `).get(row.id, row.id, row.id));
    } else check(pending?.kind === "waiting" && pending.decisionId === key && pending.text === "Waiting for owner confirmation");
    let at = Date.parse(start.at);
    for (const event of events) {
      check(event.runId === assignment.turn && Date.parse(event.at) >= at);
      at = Date.parse(event.at);
    }
    if (resume?.kind === "resumed") {
      check(resume.decisionId === key && evidence.decision === "confirm");
      const follow = events[4];
      if (follow?.kind === "waiting") {
        check(!follow.decisionId.startsWith("ask.") && follow.decisionId !== "write." + assignment.turn);
        check(events.length === 5 || (events.length === 6 && events[5]?.kind === "stopped"));
      } else if (follow) check(events.length === 5 && ["done", "failed", "stopped"].includes(follow.kind));
    } else if (resume) check(events.length === 4 && resume.kind === "stopped");
    return { ...evidence, saved, events, resume };
  }

  question(assignment: Assignment, id: string) {
    const { question, decision } = this.#evidence(assignment, id);
    return { question, decision };
  }

  #attempt(child: string) {
    const { history: { db }, models, principal, host, budget } = this.#source;
    const conversation = "ask." + child;
    const target: Assignment = { principal, bot: host.botId, role: "specialist", conversation, turn: child };
    const calls = db.prepare("SELECT * FROM turn_calls WHERE run = ? OR request = ?").all(child, conversation);
    const call = calls[0];
    check(calls.length === 1 && call?.request === conversation && call.phase === "initial" && call.run === child);
    check(typeof call.id === "string");
    const charge = budget.inspect(principal, call.id);
    check(charge?.runId === child && charge.model === host.choice.model && charge.purpose === "initial");
    check(db.prepare("SELECT count(*) AS n FROM budget_attempts WHERE runId = ?").get(child)?.n === 1);
    const turns = db.prepare("SELECT proposal FROM model_turns WHERE turn = ?").all(child);
    const proposal = turns[0]?.proposal;
    check(turns.length === 1 && typeof proposal === "string");
    const accepted = models.proposal(target, proposal);
    check(accepted?.decision === "accept" && accepted.proposal.id === proposal);
    check(isDeepStrictEqual(accepted.proposal.assignment, target) && isDeepStrictEqual(accepted.proposal.choice, host.choice));
    const state = models.inspect(target);
    check(state && isDeepStrictEqual(state.choice, host.choice) && (state.status === "ready" || state.id === call.id));
    const { actualMicros, status, reason, ...reservation } = charge;
    const fingerprint = digest([reservation, accepted.proposal]);
    return { fingerprint, charge, call, state, expiresAt: accepted.proposal.expiresAt };
  }

  readonly reserved = (attempt: BudgetAttempt) => {
    this.verify();
    const { fingerprint, charge } = this.#attempt(attempt.runId);
    check(charge.attemptId === attempt.attemptId && charge.status === "held");
    const written = this.#source.history.db.prepare(
      "UPDATE ask_cards SET reservation = ? WHERE child = ? AND reservation IS NULL AND terminal IS NULL",
    ).run(fingerprint, attempt.runId);
    check(written.changes === 1);
  };

  parentCharge(runId: string, charge: { model: string | null; micros: number; unresolved: boolean }) {
    const { history: { db }, principal, budget, parent } = this.#source;
    if (!db.prepare("SELECT 1 FROM ask_cards WHERE parent = ?").get(runId)) return charge;
    const report = budget.report(principal, runId);
    check(charge.model === parent.model && report.runMicros === BigInt(charge.micros));
    check(charge.unresolved === report.pending.some(item => item.runId === runId));
    const settled = db.prepare(`SELECT sum(actualMicros) AS micros FROM budget_attempts
      WHERE runId = ? AND ownerId = ? AND status = 'settled'`).get(runId, principal);
    check(typeof settled?.micros === "number");
    return { ...charge, micros: settled.micros };
  }

  #selected(assignment: Assignment, phase: "interrupt" | "terminal") {
    const { db } = this.#source.history;
    const saved = db.prepare("SELECT child FROM ask_cards WHERE parent = ?").get(assignment.turn);
    if (!saved) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'home_asks_v1'").get()) {
        check(!db.prepare("SELECT 1 FROM home_asks_v1 WHERE runId = ? AND shown = 1").get(assignment.turn));
      }
      return;
    }
    const id = db.prepare("SELECT questionId FROM home_asks_v1 WHERE runId = ?").all(assignment.turn);
    check(id.length === 1 && typeof id[0]?.questionId === "string");
    return this.#evidence(assignment, id[0].questionId, phase);
  }

  #record(child: string, card: string, previous: string | null, next: string) {
    const recorded = this.#source.history.db.prepare(
      "UPDATE ask_cards SET terminal = ? WHERE child = ? AND card = ? AND terminal IS ?",
    ).run(next, child, card, previous);
    check(recorded.changes === 1);
  }

  beforeWait(assignment: Assignment) {
    const evidence = this.#selected(assignment, "interrupt");
    if (!evidence) return;
    if (evidence.row.status === "cancelled") return "cancelled" as const;
    const intent = interruption(evidence.card, evidence.events);
    return () => this.#record(evidence.row.id, evidence.card, null, intent);
  }

  terminal(assignment: Assignment, fact: JournalEvent): Run | undefined {
    const { history, host, budget, principal } = this.#source;
    const { db } = history;
    const evidence = this.#selected(assignment, "terminal");
    if (!evidence) return;
    const { row, events, resume } = evidence;
    check(isDeepStrictEqual(events.at(-1), fact));
    const child = row.id;
    const charges = db.prepare("SELECT * FROM budget_attempts WHERE runId IN (?, ?) ORDER BY rowid").all(assignment.turn, child);
    const calls = db.prepare("SELECT * FROM turn_calls WHERE run IN (?, ?) ORDER BY rowid").all(assignment.turn, child);
    const caller = calls.filter(call => call.run === assignment.turn);
    check(caller.length === 1 || (caller.length === 2 && caller[1]?.phase === "result" && row.status === "done"));
    for (const charge of charges) {
      if (charge.runId === child) continue;
      check(charge.ownerId === principal && charge.model === this.#source.parent.model);
      check(caller.some(call => call.id === charge.attemptId && call.phase === charge.purpose));
    }
    const terminal = digest([evidence.card, events, row, calls, charges, evidence.saved.reservation]);
    let run: Run | undefined;
    const reservation = evidence.saved.reservation;
    const attempt = reservation === null ? undefined : this.#attempt(child);
    if (attempt) check(attempt.fingerprint === reservation);
    if (!attempt || attempt.charge.status === "released" || attempt.charge.reason === "held at restart") {
      check(fact.kind !== "done" && row.status !== "done");
      check(!charges.some(charge => charge.runId === child && charge.status !== "released" && charge.reason !== "held at restart"));
    } else {
      check(resume?.kind === "resumed" && row.tapped !== null);
      const { charge, call, state, expiresAt } = attempt;
      check(expiresAt === row.tapped + ASK_TIMEOUT_MS);
      check(charge.status === "settled" || charge.status === "unresolved");
      const unresolved = charge.status === "unresolved";
      let status: Run["status"] = "stopped";
      if (row.status === "done") {
        const reply = history.result("ask." + child);
        check(!unresolved && state.status === "ready" && reply && typeof call.response === "string");
        check(typeof evidence.saved.name === "string");
        const result = wrappedAnswer({
          kind: "done", botId: host.botId, botName: evidence.saved.name, runId: child, answer: reply.text,
        });
        check(row.result === JSON.stringify(result));
        status = "done";
      } else {
        check(fact.kind !== "done" && (row.status === "refused" || row.status === "uncertain"));
        if (row.status === "refused") {
          check(!unresolved);
          status = "failed";
        }
      }
      run = {
        id: child, botId: host.botId, askedBy: DEFAULT_BOT_ID, parentRunId: assignment.turn, kind: "ask", title: "ask",
        status, model: charge.model, startedAt: resume.at, endedAt: fact.at, files: [],
        costUsd: unresolved ? 0 : charge.actualMicros! / 1_000_000,
      };
      if (unresolved) run.error = "Unresolved model charge";
    }
    if (fact.kind === "done") {
      check(run?.status === "done" && fact.text === history.result(assignment.turn + ".0")?.text);
      const result = calls.find(call => call.run === assignment.turn && call.phase === "result");
      check(typeof result?.id === "string" && budget.inspect(principal, result.id)?.status === "settled");
    }
    const previous = events[2]?.kind === "stopped" ? interruption(evidence.card, events) : null;
    if (evidence.saved.terminal === previous) this.#record(child, evidence.card, previous, terminal);
    else check(evidence.saved.terminal === terminal);
    return run;
  }
}
