import type { Budget } from "../budget/index.ts";
import type { JournalEvent } from "../journal/index.ts";
import type { Assignment, Choice, ModelPolicy } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import { PrivateAnswer, type History } from "./history.ts";
import { maxMicros, responsesDestination, type Destination, type ModelCall, type ModelResponse } from "./runtime.ts";

export interface Dispatch {
  history: History;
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

export async function dispatch(turn: Dispatch, target: Destination, call: ModelCall) {
  const { history, models, budget, assignment, choice, requestId, runCapMicros } = turn;
  const { principal: ownerId, turn: runId } = assignment;
  if (!turn.active()) return false;
  const events = turn.events();
  const hasTool = events.some((event) => event.runId === runId && event.kind === "progress" && event.key === "tool");
  const phase = hasTool ? "result" : "initial";
  let facts;
  try {
    facts = history.project(assignment, choice, events, turn.credentialCheck(), turn.operation);
  } catch (error) {
    if (!(error instanceof PrivateAnswer)) throw error;
    const ref = error.message;
    turn.block("Omit private response " + ref + " for this turn?", "exclude." + runId + "." + ref);
    return false;
  }
  const textOnly = choice.provider === responsesDestination.provider;
  let blocked: string | undefined;
  const state = await models.attempt(assignment, facts, {
    ...target,
    capabilities: textOnly ? ["text"] : ["text", "tool"],
    async invoke(request, attemptId) {
      const prepared = call(request);
      const bound = prepared.boundMicros;
      if (!Number.isSafeInteger(bound) || bound <= 0 || bound > maxMicros) {
        blocked = "Request exceeds the supported bound";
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
      if (!turn.active() || !budget.dispatch(attempt)) {
        budget.release(attempt);
        blocked = "budget denied";
        return { kind: "transport" };
      }
      let micros: number | null = null;
      let response: ModelResponse;
      try {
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
      if (textOnly && response.kind === "write") blocked = "write unavailable";
      if (hasTool && response.kind === "write") blocked = "second write refused";
      if (blocked) return { kind: "transport" };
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
