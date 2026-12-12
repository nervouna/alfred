import assert from "node:assert/strict";
import { test } from "node:test";

import { accountModels, accountRun, addBooked, providerChanged, resumePrevious, retire, rotationDueAt, shouldRotate } from "./session.ts";
import type { ModelTokens } from "../runs.ts";
import type { AgentUserState } from "./state.ts";

const HOUR = 3_600_000;
const lastRun = Date.parse("2026-10-10T08:00:00.000Z");

function state(patch: Partial<AgentUserState> = {}): AgentUserState {
  return {
    sessionId: "session-a",
    model: "sonnet",
    sessionCostUsd: 0,
    totalCostUsd: 0,
    lastRunAt: new Date(lastRun).toISOString(),
    ...patch,
  };
}

/** Applies a patch the way AgentStateStore.update does. */
function apply(s: AgentUserState, patch: Partial<AgentUserState>): AgentUserState {
  return { ...s, ...patch };
}

test("shouldRotate rotates only when idle time exceeds the threshold", () => {
  assert.equal(shouldRotate(state(), lastRun + 4 * HOUR - 1, 4), false, "below");
  assert.equal(shouldRotate(state(), lastRun + 4 * HOUR, 4), false, "at");
  assert.equal(shouldRotate(state(), lastRun + 4 * HOUR + 1, 4), true, "above");
  assert.equal(shouldRotate(state(), lastRun + 0.5 * HOUR + 1, 0.5), true, "fractional hours");
});

test("shouldRotate never rotates with threshold 0, without a previous run or without a session", () => {
  assert.equal(shouldRotate(state(), lastRun + 1000 * HOUR, 0), false, "threshold 0");
  assert.equal(shouldRotate(state({ lastRunAt: undefined }), lastRun + 1000 * HOUR, 4), false, "no previous run");
  assert.equal(shouldRotate(state({ lastRunAt: "garbage" }), lastRun + 1000 * HOUR, 4), false, "unparsable lastRunAt");
  assert.equal(shouldRotate(state({ sessionId: undefined }), lastRun + 1000 * HOUR, 4), false, "no session");
});

test("rotationDueAt is lastRunAt plus the threshold, or undefined when rotation is off", () => {
  assert.equal(rotationDueAt(state(), 4), lastRun + 4 * HOUR);
  assert.equal(rotationDueAt(state(), 0), undefined);
  assert.equal(rotationDueAt(state({ sessionId: undefined }), 4), undefined);
});

test("retire keeps the session for /resume and resets session spend only", () => {
  const sessionModelCostUsd = { "claude-sonnet-5-5": 1.2, "claude-haiku-5-5": 0.3 };
  const before = state({ sessionCostUsd: 1.5, sessionModelCostUsd, totalCostUsd: 7, sessionStartedAt: "2026-10-10T07:00:00.000Z" });
  const after = apply(before, retire(before));
  assert.equal(after.sessionId, undefined);
  assert.equal(after.sessionStartedAt, undefined);
  assert.equal(after.sessionCostUsd, 0);
  assert.equal(after.sessionModelCostUsd, undefined);
  assert.equal(after.totalCostUsd, 7);
  assert.deepEqual(after.previousSession, {
    sessionId: "session-a",
    sessionCostUsd: 1.5,
    sessionModelCostUsd,
    sessionModelTokens: undefined,
    sessionBooked: undefined,
    sessionStartedAt: "2026-10-10T07:00:00.000Z",
    sessionProvider: undefined,
  });
  assert.deepEqual(retire(state({ sessionId: undefined })), {});
});

test("resumePrevious swaps sessions, so a second /resume undoes the first, and restarts the idle clock", () => {
  const now = lastRun + 10 * HOUR;
  const first = state({ sessionCostUsd: 1.5, sessionModelCostUsd: { "claude-sonnet-5-5": 1.5 } });
  const retired = apply(first, retire(first));
  const current = apply(retired, { sessionId: "session-b", sessionCostUsd: 0.25, sessionModelCostUsd: { "claude-opus-5-5": 0.25 } });

  const resumed = apply(current, resumePrevious(current, now) ?? {});
  assert.equal(resumed.sessionId, "session-a");
  assert.equal(resumed.sessionCostUsd, 1.5);
  assert.deepEqual(resumed.sessionModelCostUsd, { "claude-sonnet-5-5": 1.5 });
  assert.equal(resumed.previousSession?.sessionId, "session-b");
  assert.equal(resumed.previousSession?.sessionCostUsd, 0.25);
  assert.deepEqual(resumed.previousSession?.sessionModelCostUsd, { "claude-opus-5-5": 0.25 });
  assert.equal(resumed.lastRunAt, new Date(now).toISOString());
  assert.equal(shouldRotate(resumed, now + HOUR, 4), false);

  const back = apply(resumed, resumePrevious(resumed, now) ?? {});
  assert.equal(back.sessionId, "session-b");
  assert.equal(back.previousSession?.sessionId, "session-a");
});

test("resumePrevious after /new with no new session yet leaves nothing to swap back", () => {
  const retired = apply(state(), retire(state()));
  const resumed = apply(retired, resumePrevious(retired, lastRun) ?? {});
  assert.equal(resumed.sessionId, "session-a");
  assert.equal(resumed.previousSession, undefined);
  assert.equal(resumePrevious(state(), lastRun), undefined);
});

test("spend: sessionCostUsd resets across a rotation and totalCostUsd keeps accumulating", () => {
  let s = state({ sessionCostUsd: 1, totalCostUsd: 5 });
  // The SDK reports the session's running total: 1 earlier + 0.5 this run.
  let run = accountRun(s, 1.5);
  assert.deepEqual(run, { sessionCostUsd: 1.5, totalCostUsd: 5.5, deltaUsd: 0.5 });
  s = apply(s, { sessionCostUsd: run.sessionCostUsd, totalCostUsd: run.totalCostUsd });

  s = apply(s, retire(s));
  assert.equal(s.sessionCostUsd, 0);
  assert.equal(s.totalCostUsd, 5.5);

  s = apply(s, { sessionId: "session-b" });
  run = accountRun(s, 0.25);
  assert.deepEqual(run, { sessionCostUsd: 0.25, totalCostUsd: 5.75, deltaUsd: 0.25 });
  s = apply(s, { sessionCostUsd: run.sessionCostUsd, totalCostUsd: run.totalCostUsd });

  // /resume restores session A's running total, so its next run is charged only the increment.
  s = apply(s, resumePrevious(s, lastRun) ?? {});
  assert.equal(s.sessionCostUsd, 1.5);
  run = accountRun(s, 2);
  assert.deepEqual(run, { sessionCostUsd: 2, totalCostUsd: 6.25, deltaUsd: 0.5 });
});

test("spend: a resumed session whose transcript saved no total is charged the whole reported cost", () => {
  assert.deepEqual(accountRun(state({ sessionCostUsd: 1.5, totalCostUsd: 3 }), 0.25), {
    sessionCostUsd: 0.25,
    totalCostUsd: 3.25,
    deltaUsd: 0.25,
  });
});

test("accountModels charges each model its increment since the last result", () => {
  const first = accountModels(state(), { "claude-sonnet-5-5": 0.4, "claude-haiku-5-5": 0.05 });
  assert.deepEqual(first.deltaUsd, { "claude-sonnet-5-5": 0.4, "claude-haiku-5-5": 0.05 });

  const s1 = state({ sessionModelCostUsd: first.sessionModelCostUsd });
  const second = accountModels(s1, { "claude-sonnet-5-5": 0.5, "claude-haiku-5-5": 0.05, "claude-opus-5-5": 1 });
  assert.deepEqual(second.deltaUsd, { "claude-sonnet-5-5": 0.5 - 0.4, "claude-opus-5-5": 1 }, "unchanged models are left out");
  assert.deepEqual(second.sessionModelCostUsd, { "claude-sonnet-5-5": 0.5, "claude-haiku-5-5": 0.05, "claude-opus-5-5": 1 });
});

test("accountModels charges the whole reported total when a model's total went down", () => {
  const s = state({ sessionModelCostUsd: { "claude-sonnet-5-5": 2 } });
  assert.deepEqual(accountModels(s, { "claude-sonnet-5-5": 0.3 }).deltaUsd, { "claude-sonnet-5-5": 0.3 });
});

// Tokens: booked with the cost, by the same function.

const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const tokens = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, webSearches = 0, thinking?: number): ModelTokens => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  webSearches,
  ...(thinking === undefined ? {} : { thinking }),
});

/** What the handler stores after a result. */
function booked(s: AgentUserState, usd: Record<string, number>, reported: Record<string, ModelTokens>) {
  const models = accountModels(s, usd, reported);
  return { models, next: apply(s, { sessionModelCostUsd: models.sessionModelCostUsd, sessionModelTokens: models.sessionModelTokens }) };
}

test("accountModels books each model's tokens as the increment since the last result, also for a model whose cost did not change", () => {
  const first = booked(state(), { [SONNET]: 0.4, [HAIKU]: 0.05 }, { [SONNET]: tokens(1000, 200, 5000, 300, 1), [HAIKU]: tokens(50, 10) });
  assert.equal(first.models.tokensKnown, true);
  assert.deepEqual(first.models.deltaTokens, { [SONNET]: tokens(1000, 200, 5000, 300, 1), [HAIKU]: tokens(50, 10) }, "a fresh session: all of it is new");

  // Haiku's cost is the same, its tokens grew (a cost too small to show); opus is new; sonnet grew in some counters only.
  const second = booked(first.next, { [SONNET]: 0.5, [HAIKU]: 0.05, "claude-opus-5-5": 1 }, { [SONNET]: tokens(1500, 200, 5000, 300, 1), [HAIKU]: tokens(60, 10), "claude-opus-5-5": tokens(7) });
  assert.deepEqual(second.models.deltaTokens, { [SONNET]: tokens(500), [HAIKU]: tokens(10), "claude-opus-5-5": tokens(7) });
  assert.deepEqual(second.models.deltaUsd, { [SONNET]: 0.5 - 0.4, "claude-opus-5-5": 1 }, "the cost is as before");

  const third = booked(second.next, { [SONNET]: 0.5, [HAIKU]: 0.05, "claude-opus-5-5": 1 }, { [SONNET]: tokens(1500, 200, 5000, 300, 1), [HAIKU]: tokens(60, 10), "claude-opus-5-5": tokens(7) });
  assert.deepEqual(third.models.deltaTokens, {}, "nothing new, nothing booked");
  assert.equal(third.models.tokensKnown, true);
});

test("accountModels reads the thinking tokens only when the SDK reported them, and books their increment", () => {
  const first = booked(state(), { [SONNET]: 0.1 }, { [SONNET]: tokens(10, 100, 0, 0, 0, 40) });
  assert.deepEqual(first.models.deltaTokens, { [SONNET]: tokens(10, 100, 0, 0, 0, 40) });
  const second = booked(first.next, { [SONNET]: 0.2 }, { [SONNET]: tokens(10, 150, 0, 0, 0, 60) });
  assert.deepEqual(second.models.deltaTokens, { [SONNET]: tokens(0, 50, 0, 0, 0, 20) });
  const without = booked(state(), { [SONNET]: 0.1 }, { [SONNET]: tokens(10, 100) });
  assert.equal("thinking" in (without.models.deltaTokens[SONNET] ?? {}), false);
});

test("accountModels takes the whole reported usage when a model's running total started again, also when a token counter is higher than before", () => {
  const s = state({ sessionCostUsd: 2, sessionModelCostUsd: { [SONNET]: 2 }, sessionModelTokens: { [SONNET]: tokens(100, 9000, 0, 50) } });
  // The cost went down, so the total started again: output 300 is below the old 9000, input 400 above the old 100, and both are new.
  const { deltaTokens, deltaUsd, tokensKnown } = accountModels(s, { [SONNET]: 0.3 }, { [SONNET]: tokens(400, 300) });
  assert.deepEqual(deltaTokens, { [SONNET]: tokens(400, 300) });
  assert.deepEqual(deltaUsd, { [SONNET]: 0.3 });
  assert.equal(tokensKnown, true);
});

test("accountModels never books a negative increment: a counter that went down while the cost grew counts nothing", () => {
  const s = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 }, sessionModelTokens: { [SONNET]: tokens(100, 500, 20, 0, 2) } });
  const { deltaTokens } = accountModels(s, { [SONNET]: 1.1 }, { [SONNET]: tokens(150, 400, 20, 0, 1) });
  assert.deepEqual(deltaTokens, { [SONNET]: tokens(50) });
});

test("a session with a cost baseline and no token baseline cannot say which tokens are new: it stores the baseline, and the next result is known", () => {
  const live = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 } });
  const first = booked(live, { [SONNET]: 1.2 }, { [SONNET]: tokens(5000, 800) });
  assert.equal(first.models.tokensKnown, false);
  assert.deepEqual(first.models.deltaTokens, {});
  assert.deepEqual(first.next.sessionModelTokens, { [SONNET]: tokens(5000, 800) }, "the baseline is stored all the same");
  // Even a second result of the same run is known to the function (the run drops its tokens, see the handler tests).
  const second = booked(first.next, { [SONNET]: 1.3 }, { [SONNET]: tokens(5100, 900) });
  assert.equal(second.models.tokensKnown, true);
  assert.deepEqual(second.models.deltaTokens, { [SONNET]: tokens(100, 100) });

  // A cost baseline known only as a total is the same.
  assert.equal(accountModels(state({ sessionCostUsd: 3 }), { [SONNET]: 3.1 }, { [SONNET]: tokens(1) }).tokensKnown, false);
});

test("without a token baseline, a total that started again is known and whole, and a model new to the session is too", () => {
  const live = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 } });
  const restarted = accountModels(live, { [SONNET]: 0.2 }, { [SONNET]: tokens(300, 20) });
  assert.equal(restarted.tokensKnown, true);
  assert.deepEqual(restarted.deltaTokens, { [SONNET]: tokens(300, 20) });

  const added = accountModels(live, { [HAIKU]: 0.05 }, { [HAIKU]: tokens(40, 4) });
  assert.equal(added.tokensKnown, true, "the cost baseline does not list haiku, so none of its usage is old");
  assert.deepEqual(added.deltaTokens, { [HAIKU]: tokens(40, 4) });
});

test("a fresh session, with no baseline at all, has every token new; no token argument leaves the token baseline alone", () => {
  assert.equal(accountModels(state(), { [SONNET]: 0.1 }, { [SONNET]: tokens(9) }).tokensKnown, true);
  const s = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 }, sessionModelTokens: { [SONNET]: tokens(5) } });
  const out = accountModels(s, { [SONNET]: 1.5 });
  assert.deepEqual(out.sessionModelTokens, { [SONNET]: tokens(5) });
  assert.deepEqual(out.deltaTokens, {});
});

test("the token baseline travels with its session: retire, /resume there and back", () => {
  const baseline = { [SONNET]: tokens(1000, 200, 5000, 300, 1, 40) };
  const first = state({ sessionCostUsd: 1.5, sessionModelCostUsd: { [SONNET]: 1.5 }, sessionModelTokens: baseline });
  const retired = apply(first, retire(first));
  assert.equal(retired.sessionModelTokens, undefined, "a new session starts with none");
  assert.deepEqual(retired.previousSession?.sessionModelTokens, baseline);

  const current = apply(retired, { sessionId: "session-b", sessionCostUsd: 0.25, sessionModelCostUsd: { [SONNET]: 0.25 }, sessionModelTokens: { [SONNET]: tokens(7) } });
  const resumed = apply(current, resumePrevious(current, lastRun) ?? {});
  assert.deepEqual(resumed.sessionModelTokens, baseline);
  assert.deepEqual(resumed.previousSession?.sessionModelTokens, { [SONNET]: tokens(7) });

  const back = apply(resumed, resumePrevious(resumed, lastRun) ?? {});
  assert.deepEqual(back.sessionModelTokens, { [SONNET]: tokens(7) });
  assert.deepEqual(back.previousSession?.sessionModelTokens, baseline);
});

const booking = (usd: number, input: number) => ({ usd, modelUsd: { [SONNET]: usd }, modelTokens: { [SONNET]: tokens(input) } });

test("what a run cut short booked comes off the next increment, in the total, per model and per counter, and never below zero", () => {
  const s = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 }, sessionModelTokens: { [SONNET]: tokens(1000, 100) }, sessionBooked: booking(0.25, 300) });
  assert.ok(Math.abs(accountRun(s, 1.75).deltaUsd - 0.5) < 1e-12);
  assert.equal(accountRun(s, 1.1).deltaUsd, 0, "less than what was booked: nothing, not whole and not negative");
  const out = accountModels(s, { [SONNET]: 1.75 }, { [SONNET]: tokens(1500, 90) });
  assert.ok(Math.abs((out.deltaUsd[SONNET] ?? 0) - 0.5) < 1e-12);
  assert.deepEqual(out.deltaTokens, { [SONNET]: tokens(200) }, "output went down in the total: nothing, and the counters are separate");
  assert.equal(accountModels(s, { [SONNET]: 1.1 }, { [SONNET]: tokens(1100, 100) }).deltaTokens[SONNET], undefined);
  assert.deepEqual(out.sessionModelTokens, { [SONNET]: tokens(1500, 90) }, "the baseline is the total as reported");
});

test("a total that started again has nothing taken off, and a model without a booking is booked in full", () => {
  const s = state({ sessionCostUsd: 2, sessionModelCostUsd: { [SONNET]: 2 }, sessionModelTokens: { [SONNET]: tokens(1000) }, sessionBooked: booking(0.25, 300) });
  assert.equal(accountRun(s, 0.3).deltaUsd, 0.3);
  assert.deepEqual(accountModels(s, { [SONNET]: 0.3 }, { [SONNET]: tokens(400) }).deltaTokens, { [SONNET]: tokens(400) });
  const other = accountModels(s, { [SONNET]: 2.5, opus: 0.4 }, { [SONNET]: tokens(1500), opus: tokens(70) });
  assert.deepEqual(other.deltaTokens.opus, tokens(70));
  assert.deepEqual(other.deltaTokens[SONNET], tokens(200));
});

test("a state without a kept booking accounts as before", () => {
  const s = state({ sessionCostUsd: 1, sessionModelCostUsd: { [SONNET]: 1 }, sessionModelTokens: { [SONNET]: tokens(1000) } });
  assert.equal(accountRun(s, 1.5).deltaUsd, 0.5);
  assert.deepEqual(accountModels(s, { [SONNET]: 1.5 }, { [SONNET]: tokens(1200) }).deltaTokens, { [SONNET]: tokens(200) });
});

test("addBooked adds a booking to what a session has kept, model by model, and starts from none", () => {
  const two = addBooked(booking(0.25, 300), { usd: 0.5, modelUsd: { [SONNET]: 0.25, opus: 0.25 }, modelTokens: { [SONNET]: tokens(50), opus: tokens(9) } });
  assert.deepEqual(two, { usd: 0.75, modelUsd: { [SONNET]: 0.5, opus: 0.25 }, modelTokens: { [SONNET]: tokens(350), opus: tokens(9) } });
  assert.deepEqual(addBooked(undefined, booking(0.1, 5)), booking(0.1, 5));
});

test("what a cut run kept travels with its session: retire, /resume there and back, and a new session starts with none", () => {
  const first = state({ sessionCostUsd: 1.5, sessionBooked: booking(0.25, 300) });
  const retired = apply(first, retire(first));
  assert.equal(retired.sessionBooked, undefined);
  assert.deepEqual(retired.previousSession?.sessionBooked, booking(0.25, 300));

  const current = apply(retired, { sessionId: "session-b", sessionCostUsd: 0.25, sessionBooked: booking(0.5, 9) });
  const resumed = apply(current, resumePrevious(current, lastRun) ?? {});
  assert.deepEqual(resumed.sessionBooked, booking(0.25, 300));
  assert.deepEqual(resumed.previousSession?.sessionBooked, booking(0.5, 9));
  const back = apply(resumed, resumePrevious(resumed, lastRun) ?? {});
  assert.deepEqual(back.sessionBooked, booking(0.5, 9));
  assert.deepEqual(back.previousSession?.sessionBooked, booking(0.25, 300));

  const older = apply(state({ sessionId: undefined }), { previousSession: { sessionId: "p", sessionCostUsd: 0 } });
  assert.equal(resumePrevious(older, lastRun)?.sessionBooked, undefined, "an older snapshot has none");
});

test("providerChanged: a stored session of another provider changed, one with no provider recorded is anthropic's, and no session never did", () => {
  assert.equal(providerChanged(state({ sessionProvider: "anthropic" }), "deepseek"), true);
  assert.equal(providerChanged(state({ sessionProvider: "deepseek" }), "deepseek"), false);
  assert.equal(providerChanged(state(), "anthropic"), false, "no provider recorded: anthropic");
  assert.equal(providerChanged(state(), "deepseek"), true);
  assert.equal(providerChanged(state({ sessionId: undefined, sessionProvider: "anthropic" }), "deepseek"), false, "no session");
});

test("the provider travels with the session: retire keeps it with the snapshot, /resume swaps it back, and a new session has none", () => {
  const retired = apply(state({ sessionProvider: "anthropic" }), retire(state({ sessionProvider: "anthropic" })));
  assert.equal(retired.sessionProvider, undefined);
  assert.equal(retired.previousSession?.sessionProvider, "anthropic");
  const live = apply(retired, { sessionId: "session-b", sessionProvider: "deepseek" });
  const resumed = apply(live, resumePrevious(live, lastRun) ?? {});
  assert.deepEqual([resumed.sessionId, resumed.sessionProvider], ["session-a", "anthropic"]);
  assert.deepEqual([resumed.previousSession?.sessionId, resumed.previousSession?.sessionProvider], ["session-b", "deepseek"]);
});
