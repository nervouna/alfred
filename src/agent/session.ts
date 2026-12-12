// Session lifecycle: idle rotation, /resume and spend accounting. The state
// transitions are pure functions of the stored state so they can be unit-tested;
// the handler applies the patches they return.

import type { ModelTokens } from "../runs.ts";
import { addTokens } from "./cost.ts";
import type { AgentUserState, SessionBooked } from "./state.ts";

const HOUR_MS = 3_600_000;

/** Why a session stopped being the user's active session. */
export type RetireReason =
  /** The next task came after the idle threshold. */
  | "idle"
  /** The user sent /new. */
  | "new"
  /** The user sent /resume, which swapped it out for the previous session. */
  | "resume"
  /** Claude Code could not resume it; it is dropped, not kept for /resume. */
  | "resume-failed"
  /** It was started on another provider than the one Alfred runs on now. */
  | "provider";

/** When an idle session will rotate (epoch ms), or undefined if it will not. */
export function rotationDueAt(state: AgentUserState, idleHours: number): number | undefined {
  if (!state.sessionId || !state.lastRunAt || !(idleHours > 0)) return undefined;
  const last = Date.parse(state.lastRunAt);
  return Number.isNaN(last) ? undefined : last + idleHours * HOUR_MS;
}

/** True when a task starting at `now` should open a new session instead of resuming the current one. */
export function shouldRotate(state: AgentUserState, now: number, idleHours: number): boolean {
  const due = rotationDueAt(state, idleHours);
  return due !== undefined && now > due;
}

/** True when the stored session was started on another provider than `provider`; a session with no recorded provider was started on anthropic. */
export function providerChanged(state: AgentUserState, provider: string): boolean {
  return Boolean(state.sessionId) && (state.sessionProvider ?? "anthropic") !== provider;
}

/** Fields that clear the active session; the next task starts a new one. */
export const NO_SESSION = {
  sessionId: undefined,
  sessionCostUsd: 0,
  sessionModelCostUsd: undefined,
  sessionModelTokens: undefined,
  sessionBooked: undefined,
  sessionStartedAt: undefined,
  sessionProvider: undefined,
} as const;

/** Patch that retires the active session and keeps it as the one /resume returns to. */
export function retire(state: AgentUserState): Partial<AgentUserState> {
  if (!state.sessionId) return {};
  const { sessionId, sessionCostUsd, sessionModelCostUsd, sessionModelTokens, sessionBooked, sessionStartedAt, sessionProvider } = state;
  return { ...NO_SESSION, previousSession: { sessionId, sessionCostUsd, sessionModelCostUsd, sessionModelTokens, sessionBooked, sessionStartedAt, sessionProvider } };
}

/**
 * Patch that swaps the active and previous sessions, so a second /resume undoes
 * the first; undefined when there is nothing to resume. It also restarts the idle
 * clock, otherwise the next task would rotate the resumed session straight away.
 */
export function resumePrevious(state: AgentUserState, now: number): Partial<AgentUserState> | undefined {
  const prev = state.previousSession;
  if (!prev) return undefined;
  const { sessionId, sessionCostUsd, sessionModelCostUsd, sessionModelTokens, sessionBooked, sessionStartedAt, sessionProvider } = state;
  return {
    sessionId: prev.sessionId,
    sessionCostUsd: prev.sessionCostUsd,
    sessionModelCostUsd: prev.sessionModelCostUsd,
    sessionModelTokens: prev.sessionModelTokens,
    sessionBooked: prev.sessionBooked,
    sessionStartedAt: prev.sessionStartedAt,
    sessionProvider: prev.sessionProvider,
    previousSession: sessionId ? { sessionId, sessionCostUsd, sessionModelCostUsd, sessionModelTokens, sessionBooked, sessionStartedAt, sessionProvider } : undefined,
    lastRunAt: new Date(now).toISOString(),
  };
}

/** `add` onto what a session already has booked, model by model. */
export function addBooked(had: SessionBooked | undefined, add: SessionBooked): SessionBooked {
  const modelUsd = { ...had?.modelUsd };
  for (const [model, spent] of Object.entries(add.modelUsd)) modelUsd[model] = (modelUsd[model] ?? 0) + spent;
  const tokens = new Map(Object.entries(had?.modelTokens ?? {}));
  addTokens(tokens, add.modelTokens);
  return { usd: (had?.usd ?? 0) + add.usd, modelUsd, modelTokens: Object.fromEntries(tokens) };
}

/**
 * Spend after a result that reported `reportedUsd`. The SDK reports a running
 * total for the session: it grows across the turns of a streaming query, a resumed
 * session continues from the total its transcript saved, and it starts again from
 * zero when the transcript saved none. What a run cut short booked for responses the total holds (`sessionBooked`) is not
 * booked again: it comes off the increment, never to below zero, unless the total started again.
 */
export function accountRun(
  state: AgentUserState,
  reportedUsd: number,
): { sessionCostUsd: number; totalCostUsd: number; deltaUsd: number } {
  const deltaUsd = reportedUsd >= state.sessionCostUsd ? Math.max(0, reportedUsd - state.sessionCostUsd - (state.sessionBooked?.usd ?? 0)) : reportedUsd;
  return { sessionCostUsd: reportedUsd, totalCostUsd: state.totalCostUsd + deltaUsd, deltaUsd };
}

/**
 * Per-model spend after a result whose modelUsage reported `reportedUsd` (model
 * id to running total), accounted like accountRun: the totals cover the whole
 * session, subagents included, so each model's increment since the last result
 * is what this result added.
 *
 * The tokens (`reportedTokens`, from the same modelUsage) are accounted with the cost, so that the two cannot disagree.
 * Whether a model's running total started again is decided once, from its cost going down, and then all its counters are
 * new whole; a model whose cost did not change but whose tokens did still gets its tokens; no increment is negative.
 *
 * `tokensKnown` is false when the result cannot say which tokens are new: the session has a cost baseline and no token
 * baseline (it was live before tokens were recorded) and a model's total did not start again. The new baseline is stored
 * all the same, so the next result is known. Without `reportedTokens` the token baseline stays as it is.
 */
export function accountModels(
  state: AgentUserState,
  reportedUsd: Record<string, number>,
  reportedTokens?: Record<string, ModelTokens>,
): {
  sessionModelCostUsd: Record<string, number>;
  sessionModelTokens: Record<string, ModelTokens> | undefined;
  deltaUsd: Record<string, number>;
  deltaTokens: Record<string, ModelTokens>;
  tokensKnown: boolean;
} {
  const before = state.sessionModelCostUsd ?? {};
  const tokensBefore = state.sessionModelTokens;
  const unbased = tokensBefore === undefined && (state.sessionModelCostUsd !== undefined || state.sessionCostUsd > 0);
  const deltaUsd: Record<string, number> = {};
  const deltaTokens: Record<string, ModelTokens> = {};
  let tokensKnown = true;
  for (const model of new Set([...Object.keys(reportedUsd), ...Object.keys(reportedTokens ?? {})])) {
    const usd = reportedUsd[model] ?? 0;
    const prev = before[model] ?? 0;
    const restarted = usd < prev;
    // What a run cut short booked for this model is in the total, unless the total started again.
    const booked = restarted ? undefined : state.sessionBooked;
    const delta = restarted ? usd : Math.max(0, usd - prev - (booked?.modelUsd[model] ?? 0));
    if (delta > 0) deltaUsd[model] = delta;
    const reported = reportedTokens?.[model];
    if (!reported) continue;
    // A model the cost baseline does not list is new to the session, so all of it is new; any other model's earlier tokens are unknown.
    if (unbased && !restarted && (model in before || state.sessionModelCostUsd === undefined)) {
      tokensKnown = false;
      continue;
    }
    const was = restarted ? undefined : tokensBefore?.[model];
    const taken = booked?.modelTokens[model];
    const grew = (now: number, then = 0, held = 0) => Math.max(0, now - then - held);
    const d: ModelTokens = {
      input: grew(reported.input, was?.input, taken?.input),
      output: grew(reported.output, was?.output, taken?.output),
      cacheRead: grew(reported.cacheRead, was?.cacheRead, taken?.cacheRead),
      cacheWrite: grew(reported.cacheWrite, was?.cacheWrite, taken?.cacheWrite),
      webSearches: grew(reported.webSearches, was?.webSearches, taken?.webSearches),
      ...(reported.thinking === undefined ? {} : { thinking: grew(reported.thinking, was?.thinking, taken?.thinking) }),
    };
    if (d.input || d.output || d.cacheRead || d.cacheWrite || d.webSearches || d.thinking) deltaTokens[model] = d;
  }
  return {
    sessionModelCostUsd: { ...reportedUsd },
    sessionModelTokens: reportedTokens ? { ...reportedTokens } : tokensBefore,
    deltaUsd,
    deltaTokens,
    tokensKnown,
  };
}
