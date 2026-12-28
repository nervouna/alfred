import { isDeepStrictEqual } from "node:util";

import type { Budget, BudgetAttempt } from "../budget/index.ts";
import type { JournalEvent } from "../journal/index.ts";
import type { Assignment, Choice, ModelPolicy, PublicFact } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import type { SelectedAsk } from "./asked.ts";
import type { SelectedFind } from "./find.ts";
import { PrivateAnswer, type History } from "./history.ts";
import type { SelectedImage } from "./image.ts";
import type { SelectedPage } from "./page.ts";
import type { SelectedNote } from "./read.ts";
import type { SelectedSearch } from "./search.ts";
import { maxMicros, responsesDestination, type Destination, type ModelCall, type ModelResponse, type Steering } from "./runtime.ts";
import type { TextSession } from "./runtime.ts";

export interface Dispatch {
  history: History;
  note?: SelectedNote;
  selected?: SelectedPage | SelectedFind | SelectedAsk;
  brief?: string;
  reserved?(attempt: BudgetAttempt): void;
  search?: SelectedSearch;
  image?: SelectedImage;
  steering?: Steering;
  busy?: TextSession;
  dictated: boolean;
  direct?: Extract<PublicFact, { kind: "text" }>[];
  models: ModelPolicy;
  budget: Budget;
  assignment: Assignment;
  choice: Choice;
  requestId: string;
  runCapMicros: number;
  credentialCheck(): (value: string) => boolean;
  active(): boolean;
  events(): JournalEvent[];
  operation(runId: string): OperationResult | undefined;
  block(reason: string, decisionId?: string): void;
}

export async function dispatch(turn: Dispatch, target: Destination & { vision?: boolean }, call: ModelCall) {
  const { history, models, budget, assignment, choice, requestId, runCapMicros } = turn;
  const { principal: ownerId, turn: runId } = assignment;
  if (!turn.active()) return false;
  const events = turn.events();
  const source = turn.selected ?? turn.note;
  const read = source?.result();
  const hasTool = !!read || events.some((event) => event.runId === runId && event.kind === "progress" && event.key === "tool");
  const extra = events.find(event => event.runId === runId && event.kind === "steered");
  const follow = turn.busy?.follow;
  if (turn.busy && (hasTool || source || !!extra !== !!follow || (follow &&
      (extra?.kind !== "steered" || !extra.queue || extra.clientId !== follow.clientId ||
        extra.text !== follow.text || events.at(-1)?.kind !== "replied")))) {
    turn.block("Follow-up evidence unavailable");
    return false;
  }
  if (!turn.busy && extra && (!turn.steering || !hasTool || read || extra.kind !== "steered" || extra.text !== turn.steering.text)) {
    turn.block("Steering evidence unavailable");
    return false;
  }
  let phase = hasTool ? "result" : "initial";
  if (follow) phase = "followUp";
  const image = turn.image;
  if (image && (source || hasTool || turn.search || turn.steering || turn.dictated || history.attempts(runId).length)) {
    turn.block("Image unavailable");
    return false;
  }
  const media = image && { kind: "media" as const, ref: image.ref };
  let facts;
  try {
    facts = history.project(assignment, choice, events, turn.credentialCheck(), turn.operation,
      media ?? read, turn.brief ?? turn.direct ?? image?.text ?? turn.selected?.text);
  } catch (error) {
    if (!(error instanceof PrivateAnswer)) throw error;
    const ref = error.message;
    turn.block("Omit private response " + ref + " for this turn?", "exclude." + runId + "." + ref);
    return false;
  }
  const textOnly = !!turn.busy || !!turn.direct || !!turn.brief || choice.provider === responsesDestination.provider;
  let blocked: string | undefined;
  const state = await models.attempt(assignment, facts, {
    provider: target.provider, model: target.model,
    capabilities: textOnly ? ["text"] : ["text", "tool"],
    ...(image && target.vision && textOnly && { capabilities: ["text", "image"] as const }),
    image: image && { text: image.text, ref: image.ref },
    async invoke(request, attemptId) {
      if (!turn.active()) return { kind: "transport" };
      if (image && request.imageRef !== image.ref) return { kind: "transport" };
      if (turn.steering) {
        const owner = request.facts.at(-1);
        const result = request.facts.at(-2);
        const original = request.facts.at(-3);
        if (!extra || owner?.kind !== "text" || owner.speaker !== "owner" || owner.ref !== "steer." + runId ||
            owner.text !== turn.steering.text || result?.kind !== "tool" || result.ref !== "write." + runId ||
            result.input.text !== JSON.stringify(turn.steering.input) ||
            original?.kind !== "text" || original.speaker !== "owner" || original.ref !== "request." + runId) {
          blocked = "Steering evidence unavailable";
          return { kind: "transport" };
        }
      }
      if (turn.search && (hasTool || !turn.search.matches(request) || history.attempts(runId).length)) {
        return { kind: "transport" };
      }
      if (turn.selected && (hasTool !== !!read || history.attempts(runId).length !== Number(!!read))) {
        return { kind: "transport" };
      }
      const prepared = call(request, attemptId);
      if (turn.selected?.kind === "ask" && !isDeepStrictEqual(turn.selected.result(), read)) {
        return { kind: "transport" };
      }
      if ((turn.selected?.kind === "glob" || turn.selected?.kind === "grep") && !turn.selected.prepare(attemptId, read)) {
        return { kind: "transport" };
      }
      if ("blocked" in prepared) {
        blocked = prepared.blocked === "context" ? "Essential context exceeds the input byte limit" : "Invalid input window";
        return { kind: "transport" };
      }
      const bound = prepared.boundMicros;
      if (!Number.isSafeInteger(bound) || bound <= 0 || bound > maxMicros) {
        blocked = "Request exceeds the supported bound";
        return { kind: "transport" };
      }
      if (turn.selected?.kind === "ask" && !turn.selected.fits(bound)) {
        blocked = "budget denied";
        return { kind: "transport" };
      }
      if (!history.begin(attemptId, runId, requestId, phase)) {
        blocked = "interrupted attempt";
        return { kind: "transport" };
      }
      const attempt = { ownerId, runId, attemptId, model: request.model, purpose: phase, maxMicros: bound, runCapMicros };
      if (!budget.reserve(attempt)) {
        blocked = "budget denied";
        return { kind: "transport" };
      }
      try {
        turn.reserved?.(attempt);
      } catch (error) {
        budget.release(attempt);
        throw error;
      }
      if (!turn.active() || !budget.dispatch(attempt)) {
        budget.release(attempt);
        blocked = "budget denied";
        return { kind: "transport" };
      }
      let micros: number | null = 0;
      let response: ModelResponse;
      try {
        if (!turn.active()) return { kind: "transport" };
        micros = null;
        const receipt = await prepared.invoke();
        response = receipt.response;
        micros = receipt.micros;
      } finally {
        if (budget.settle(attempt, micros) !== "settled") blocked = "unknown charge";
      }
      if (response.kind === "refusal") return { kind: "refusal", text: "refusal" };
      if (response.kind === "timeout") return response;
      if (response.kind === "transport") {
        blocked ??= response.reason;
        return { kind: "transport" };
      }
      if (turn.busy && (response.kind !== "answer" || !response.text.trim() || response.text.includes("\0") ||
          !response.text.isWellFormed() || turn.credentialCheck()(response.text))) return { kind: "transport" };
      if (turn.search && (response.kind !== "answer" || blocked || turn.credentialCheck()(response.text) ||
          !turn.search.reviewed(response.text))) return { kind: "transport" };
      if (image && (response.kind !== "answer" || blocked || turn.credentialCheck()(response.text) ||
          !image.reviewed(response.text))) return { kind: "transport" };
      if (turn.selected?.kind === "ask" && read && response.kind === "answer" && !turn.selected.reviewed(response.text)) {
        return { kind: "transport" };
      }
      if (turn.selected && response.kind !== (read ? "answer" : turn.selected.kind)) blocked = "Unexpected tool response";
      if ((turn.selected?.kind === "glob" || turn.selected?.kind === "grep") && response.kind === "answer" &&
          (read?.kind !== "tool" || read.outcome.state !== "success" || response.text !== read.outcome.text)) {
        blocked = "Unexpected search result";
      }
      if (response.kind === "page" || response.kind === "glob" || response.kind === "grep" || response.kind === "ask") {
        if (hasTool || response.kind !== turn.selected?.kind || !turn.selected.matches(response.input)) blocked = "Tool unavailable";
      }
      if ((textOnly || turn.note || turn.dictated) && response.kind === "write") blocked = "write unavailable";
      if (response.kind === "read" && (textOnly || hasTool || !turn.note?.matches(response.input))) blocked = "read unavailable";
      if (hasTool && response.kind === "write") blocked = "second write refused";
      if (blocked) return { kind: "transport" };
      if (response.kind === "read") return { kind: "answer", text: JSON.stringify({ kind: "read", input: response.input }) };
      return { kind: "answer", text: JSON.stringify(response) };
    },
  });
  if (!turn.active()) return false;
  if (state.answer === undefined || blocked) {
    const reason = state.status === "blocked" ? state.reason : "interrupted attempt";
    turn.block(blocked ?? reason, state.status === "blocked" ? state.id : undefined);
    return false;
  }
  history.commit(state.attemptId, state.answer);
  return true;
}
