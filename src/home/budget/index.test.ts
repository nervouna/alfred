import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { Budget, type BudgetAttempt } from "./index.ts";

const parent: BudgetAttempt = {
  ownerId: "owner", runId: "root", attemptId: "a", model: "local/first", purpose: "parent", maxMicros: 60, runCapMicros: 100,
};
const helper = { ...parent, attemptId: "b", model: "local/second", purpose: "helper", maxMicros: 40 };
const wake = { ...parent, runId: "timer", attemptId: "c", purpose: "wake", maxMicros: 40 };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "budget-"));
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) {
      if (db.isOpen) db.close();
    }
    rmSync(dir, { recursive: true });
  });
  function connect() {
    const db = new DatabaseSync(join(dir, "core.db"));
    connections.push(db);
    return db;
  }
  const limits = { timeZone: "Asia/Taipei", dayMicros: 200, monthMicros: 300 };
  const policy = { now: () => new Date("2026-12-31T15:59:59Z"), limits: () => limits };
  const db = connect();
  const budget = new Budget(db, policy);
  return { db, budget, limits, policy, connect };
}

function start(budget: Budget, attempt: BudgetAttempt) {
  assert.equal(budget.reserve(attempt), true);
  assert.equal(budget.dispatch(attempt), true);
}

test("independent connections race a parent, helper and wake for the last daily allowance", (t) => {
  const { budget, limits, policy, connect } = setup(t);
  limits.dayMicros = 40;
  const worker = new Budget(connect(), budget);
  const scheduler = new Budget(connect(), budget);
  const last = { ...parent, maxMicros: 40 };
  let races = 0;
  policy.limits = () => {
    if (races++ === 0) {
      assert.throws(() => worker.reserve(helper), /database is locked/);
      assert.throws(() => scheduler.reserve(wake), /database is locked/);
    }
    return limits;
  };
  assert.equal(budget.reserve(last), true);
  assert.equal(races, 1);
  assert.equal(worker.reserve(helper), false);
  assert.equal(scheduler.reserve(wake), false);
  assert.equal(budget.dispatch(last), true);
  assert.equal(worker.dispatch(last), false);
  assert.equal(worker.inspect("owner", "b"), undefined);
  assert.equal(scheduler.inspect("owner", "c"), undefined);
  assert.deepEqual(worker.report("owner", "root").pending.map((row) => row.attemptId), ["a"]);
});

test("helpers share their parent's pinned cap while wakes share only the calendar caps", (t) => {
  const { budget, connect, limits } = setup(t);
  start(budget, parent);
  const peer = new Budget(connect(), budget);
  assert.equal(peer.inspect("owner", "a")?.status, "dispatched");
  assert.equal(peer.reserve({ ...helper, runCapMicros: 101 }), false);
  assert.equal(peer.reserve({ ...helper, runCapMicros: 99 }), false);
  assert.equal(peer.reserve({ ...helper, maxMicros: 41 }), false);
  start(peer, helper);
  assert.equal(budget.reserve({ ...parent, attemptId: "retry", maxMicros: 1 }), false);
  limits.monthMicros = 139;
  assert.equal(peer.reserve(wake), false);
  limits.monthMicros = 140;
  start(peer, wake);
  assert.equal(peer.settle(helper, 12), "settled");
  assert.equal(budget.settle(parent, 35), "settled");
  const report = budget.report("owner", "root");
  assert.deepEqual([report.runMicros, report.dayMicros, report.monthMicros], [47n, 87n, 87n]);
  assert.equal(report.pending[0]?.purpose, "wake");
  assert.equal(budget.inspect("owner", "b")?.model, helper.model);
  assert.equal(budget.reserve({ ...parent, attemptId: "retry", maxMicros: 54 }), false);
  start(peer, { ...parent, purpose: "retry", attemptId: "retry", maxMicros: 53 });
});

test("scope conflicts, release and replay never let another operation spend or settle a hold", (t) => {
  const { budget, connect } = setup(t);
  const peer = new Budget(connect(), budget);
  const input = { ...parent, prompt: "private" };
  assert.equal(budget.reserve(input), true);
  assert.equal(peer.reserve(parent), false);
  assert.equal(peer.inspect("other", "a"), undefined);
  assert.equal(peer.report("other", "root").pending.length, 0);
  assert.equal(JSON.stringify(peer.inspect("owner", "a")).includes("private"), false);
  const conflicts = [
    { ownerId: "other" }, { runId: "other" }, { model: "different" }, { purpose: "different" }, { maxMicros: 9 }, { runCapMicros: 200 },
  ];
  for (const change of conflicts) {
    const wrong = { ...parent, ...change };
    assert.equal(peer.reserve(wrong), false);
    assert.throws(() => peer.release(wrong), /attempt/);
    assert.throws(() => peer.dispatch(wrong), /attempt/);
  }
  assert.equal(budget.inspect("owner", "a")?.status, "held");
  assert.equal(budget.release(parent), true);
  assert.equal(peer.release(parent), false);
  assert.equal(peer.dispatch(parent), false);
  assert.equal(peer.reserve(parent), false);
  assert.equal(peer.report("owner", "root").runMicros, 0n);
  start(peer, helper);
  assert.throws(() => budget.settle(parent, 0), /released/);
  assert.equal(budget.release(helper), false);
  assert.equal(peer.dispatch(helper), false);
  for (const change of conflicts) {
    assert.throws(() => budget.settle({ ...helper, ...change }, 0), /attempt/);
  }
  assert.equal(budget.settle(helper, 23), "settled");
  assert.equal(peer.settle(helper, 23), "settled");
  assert.throws(() => peer.settle(helper, 0), /conflict/);
  assert.equal(peer.reserve(helper), false);
  assert.equal(peer.report("owner", "root").runMicros, 23n);
});

test("missing usage blocks even a pending dispatch and only trusted reconciliation restores credit", (t) => {
  const { budget, connect } = setup(t);
  const peer = new Budget(connect(), budget);
  start(budget, parent);
  assert.equal(peer.reserve(helper), true);
  assert.equal(budget.settle(parent, null), "unresolved");
  assert.equal(peer.release(parent), false);
  assert.equal(peer.dispatch(helper), false);
  assert.equal(peer.reserve(wake), false);
  assert.equal(peer.report("owner", "root").runMicros, 100n);
  assert.equal(peer.inspect("owner", "a")?.actualMicros, null);
  assert.equal(budget.settle(parent, 18), "unresolved");
  assert.equal(peer.reserve(wake), false);
  assert.throws(() => peer.reconcile({ ...parent, ownerId: "other" }, 18), /attempt/);
  assert.equal(peer.reconcile(parent, 18), "settled");
  assert.equal(budget.reconcile(parent, 18), "settled");
  assert.throws(() => budget.reconcile(parent, 0), /conflict/);
  assert.equal(peer.dispatch(helper), true);
  start(peer, wake);
});

test("reopening fences old connections and preserves held, dispatched and excessive charges", (t) => {
  const { db, budget, policy, connect } = setup(t);
  const old = new Budget(connect(), budget);
  start(budget, parent);
  start(old, wake);
  assert.equal(budget.reserve(helper), true);
  assert.equal(budget.settle(parent, 120), "unresolved");
  assert.equal(old.report("owner", "root").runMicros, 160n);
  assert.equal(old.reserve({ ...wake, attemptId: "later" }), false);
  db.close();
  const fresh = new Budget(connect(), policy);
  assert.throws(() => old.reserve({ ...wake, attemptId: "later" }), /session/);
  assert.throws(() => old.dispatch(helper), /session/);
  assert.throws(() => new Budget(connect(), old), /session/);
  const pending = fresh.report("owner", "root").pending;
  assert.deepEqual(pending.map((row) => [row.attemptId, row.status, row.actualMicros]), [
    ["a", "unresolved", 120], ["b", "unresolved", null], ["c", "unresolved", null],
  ]);
  assert.equal(fresh.dispatch(helper), false);
  assert.equal(fresh.release(wake), false);
  assert.throws(() => fresh.reconcile(parent, 60), /conflict/);
  assert.equal(fresh.reconcile(parent, 120), "settled");
  assert.equal(fresh.reconcile(helper, 0), "settled");
  assert.equal(fresh.reserve({ ...wake, attemptId: "later" }), false);
  assert.equal(fresh.reconcile(wake, 10), "settled");
  assert.equal(fresh.report("owner", "root").dayMicros, 130n);
  assert.equal(fresh.reserve({ ...parent, attemptId: "retry", maxMicros: 1 }), false);
  start(fresh, { ...wake, attemptId: "later" });
});

test("a lost response survives all connections closing and blocks the owner across periods", (t) => {
  const { db, budget, policy, connect } = setup(t);
  start(budget, parent);
  db.close();
  policy.now = () => new Date("2026-12-31T16:00:00Z");
  const fresh = new Budget(connect(), policy);
  assert.equal(fresh.inspect("owner", "a")?.status, "unresolved");
  assert.equal(fresh.reserve(wake), false);
  assert.equal(fresh.release(parent), false);
  start(fresh, { ...wake, ownerId: "other", runId: "other", attemptId: "other" });
  fresh.reconcile(parent, 31);
  assert.equal(fresh.report("owner", "root").monthMicros, 0n);
  assert.equal(fresh.report("owner", "root").runMicros, 31n);
  start(fresh, wake);
});

test("late receipts keep admission dates in the owner's zone and lowered caps conserve past spend", (t) => {
  const { budget, policy, limits, connect } = setup(t);
  const peer = new Budget(connect(), budget);
  policy.now = () => new Date("2026-12-30T15:59:59Z");
  start(budget, parent);
  policy.now = () => new Date("2026-12-30T16:00:00Z");
  start(peer, helper);
  assert.equal(peer.report("owner", "root").dayMicros, 40n);
  assert.equal(peer.report("owner", "root").monthMicros, 100n);
  peer.settle(helper, 30);
  limits.monthMicros = 100;
  assert.equal(budget.reserve(wake), false);
  policy.now = () => new Date("2026-12-31T16:00:00Z");
  start(peer, wake);
  peer.settle(wake, 35);
  budget.settle(parent, 55);
  const report = peer.report("owner", "root");
  assert.deepEqual([report.day, report.month, report.runMicros, report.dayMicros, report.monthMicros], ["2027-01-01", "2027-01", 85n, 35n, 35n]);
  assert.equal(peer.inspect("owner", "a")?.day, "2026-12-30");
  assert.equal(peer.inspect("owner", "b")?.day, "2026-12-31");
  const retry = { ...wake, attemptId: "retry" };
  assert.equal(budget.reserve(retry), true);
  limits.dayMicros = 34;
  assert.equal(peer.dispatch(retry), false);
  assert.equal(peer.release(retry), true);
  assert.equal(peer.reserve(retry), false);
  assert.equal(peer.reserve({ ...retry, attemptId: "next", maxMicros: 1 }), false);
  assert.equal(peer.report("owner", "timer").dayMicros, 35n);
});

test("invalid amounts cannot grant credit and unreliable final usage freezes admission", (t) => {
  const { budget, limits } = setup(t);
  const invalid = [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  assert.throws(() => budget.reserve({ ...parent, maxMicros: 0 }), /amount/);
  for (const [index, value] of invalid.entries()) {
    assert.throws(() => budget.reserve({ ...parent, maxMicros: value }), /amount/);
    assert.throws(() => budget.reserve({ ...parent, runCapMicros: value }), /amount/);
    limits.dayMicros = value;
    assert.throws(() => budget.reserve(parent), /amount/);
    limits.dayMicros = 200;
    limits.monthMicros = value;
    assert.throws(() => budget.reserve(parent), /amount/);
    limits.monthMicros = 300;
    const attempt = { ...parent, attemptId: String(index) };
    start(budget, attempt);
    assert.equal(budget.settle(attempt, value), "unresolved");
    assert.throws(() => budget.reconcile(attempt, value), /amount/);
    assert.equal(budget.reserve(wake), false);
    budget.reconcile(attempt, 0);
  }
  assert.equal(budget.report("owner", "root").runMicros, 0n);
});

test("known excess stays exact even when the sum exceeds a safe integer", (t) => {
  const { budget, limits } = setup(t);
  const maximum = Number.MAX_SAFE_INTEGER;
  limits.dayMicros = maximum;
  limits.monthMicros = maximum;
  start(budget, parent);
  start(budget, helper);
  assert.equal(budget.settle(parent, null), "unresolved");
  assert.equal(budget.settle(parent, maximum), "unresolved");
  assert.equal(budget.settle(helper, maximum), "unresolved");
  assert.equal(budget.report("owner", "root").runMicros, BigInt(maximum) * 2n);
  budget.reconcile(parent, maximum);
  budget.reconcile(helper, maximum);
  assert.equal(budget.reserve(wake), false);
});

test("failed writes roll back, preserve unrelated Core tables and reject unsupported versions", (t) => {
  const { db, budget, policy, connect } = setup(t);
  db.exec(`
    CREATE TABLE other(id INTEGER PRIMARY KEY);
    INSERT INTO other VALUES (7);
    CREATE TEMP TRIGGER fail AFTER INSERT ON budget_attempts BEGIN SELECT RAISE(ABORT, 'failed hold'); END;
  `);
  assert.throws(() => budget.reserve(parent), /failed hold/);
  assert.equal(db.isTransaction, false);
  assert.equal(budget.inspect("owner", "a"), undefined);
  db.exec("DROP TRIGGER fail");
  start(budget, parent);
  db.exec("UPDATE budget_meta SET version = 2");
  assert.throws(() => new Budget(connect(), policy), /version/);
  assert.throws(() => budget.reserve(helper), /version/);
  assert.equal(db.prepare("SELECT status FROM budget_attempts").get()?.status, "dispatched");
  assert.equal(db.prepare("SELECT id FROM other").get()?.id, 7);
});

test("a failed receipt write freezes authorizations on every connection until recovery", (t) => {
  const { db, budget, policy, connect } = setup(t);
  const peer = new Budget(connect(), budget);
  start(peer, parent);
  assert.equal(budget.reserve(wake), true);
  db.exec(`
    CREATE TEMP TRIGGER fail_receipt AFTER UPDATE ON budget_attempts
    BEGIN SELECT RAISE(ABORT, 'failed receipt'); END;
  `);
  assert.throws(() => budget.settle(parent, 110), /failed receipt/);
  assert.equal(db.isTransaction, false);
  assert.equal(peer.inspect("owner", "a")?.status, "dispatched");
  assert.equal(peer.report("owner", "root").needsRecovery, true);
  assert.equal(peer.dispatch(wake), false);
  assert.equal(peer.reserve(helper), false);
  const fresh = new Budget(connect(), policy);
  assert.equal(fresh.reserve(helper), false);
  fresh.reconcile(parent, 110);
  fresh.reconcile(wake, 0);
  start(fresh, { ...wake, attemptId: "retry" });
});

test("a hold cannot be dispatched in a different period or under an invalid identity or clock", (t) => {
  const { budget, limits, policy } = setup(t);
  for (const value of ["", "   ", "bad\0id", "\uD800"]) {
    assert.throws(() => budget.reserve({ ...parent, attemptId: value }), /identity/);
  }
  assert.equal(budget.reserve(parent), true);
  limits.timeZone = "bad zone";
  assert.throws(() => budget.dispatch(parent), RangeError);
  limits.timeZone = "Asia/Taipei";
  policy.now = () => new Date(NaN);
  assert.throws(() => budget.dispatch(parent), RangeError);
  policy.now = () => new Date("2026-12-31T16:00:00Z");
  assert.equal(budget.dispatch(parent), false);
  assert.equal(budget.release(parent), true);
  start(budget, { ...parent, attemptId: "retry" });
});

test("a locked missing receipt stays unresolved after a live peer's late completion and a restart", (t) => {
  const { budget, db, connect, limits, policy } = setup(t);
  const other = connect();
  const peer = new Budget(other, budget);
  limits.dayMicros = 60;
  limits.monthMicros = 60;
  const retry = { ...wake, maxMicros: 42 };
  start(budget, parent);
  other.exec("BEGIN IMMEDIATE");
  assert.throws(() => budget.settle(parent, null), /database is locked/);
  other.exec("ROLLBACK");
  assert.equal(peer.report("owner", "root").needsRecovery, true);
  assert.equal(peer.settle(parent, 18), "unresolved");
  assert.throws(() => budget.reconcile(parent, 18), /recovery/);
  assert.equal(budget.report("owner", "root").runMicros, 60n);
  assert.equal(peer.reserve(retry), false);
  db.close();
  other.close();
  const fresh = new Budget(connect(), policy);
  assert.equal(fresh.inspect("owner", "a")?.status, "unresolved");
  assert.equal(fresh.settle(parent, 18), "unresolved");
  assert.equal(fresh.reserve(retry), false);
  assert.equal(fresh.reconcile(parent, 18), "settled");
  start(fresh, retry);
});

test("after a rolled-back overrun, a late smaller receipt cannot prevent full reconciliation", (t) => {
  const { budget, db, connect, policy } = setup(t);
  const peer = new Budget(connect(), budget);
  start(budget, parent);
  db.exec(`
    CREATE TEMP TRIGGER fail_receipt AFTER UPDATE ON budget_attempts
    BEGIN SELECT RAISE(ABORT, 'failed receipt'); END;
  `);
  assert.throws(() => budget.settle(parent, 110), /failed receipt/);
  assert.equal(peer.settle(parent, 18), "unresolved");
  const fresh = new Budget(connect(), policy);
  assert.equal(fresh.reserve(wake), false);
  assert.equal(fresh.reconcile(parent, 110), "settled");
  assert.equal(fresh.report("owner", "root").runMicros, 110n);
  assert.throws(() => fresh.reconcile(parent, 18), /conflict/);
});

test("an ignored write grants no dispatch, release or final receipt", (t) => {
  const { budget, db, connect, policy } = setup(t);
  const peer = new Budget(connect(), budget);
  assert.equal(budget.reserve(parent), true);
  db.exec(`
    CREATE TEMP TRIGGER ignore_transition BEFORE UPDATE ON budget_attempts
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.throws(() => budget.dispatch(parent), /transition/);
  assert.throws(() => budget.release(parent), /transition/);
  assert.equal(peer.inspect("owner", "a")?.status, "held");
  assert.equal(peer.dispatch(parent), true);
  assert.throws(() => budget.settle(parent, 12), /transition/);
  assert.equal(peer.report("owner", "root").needsRecovery, true);
  assert.equal(peer.settle(parent, 12), "unresolved");
  const fresh = new Budget(connect(), policy);
  const blocked = new Budget(db, fresh);
  assert.throws(() => blocked.reconcile(parent, 12), /transition/);
  assert.equal(fresh.inspect("owner", "a")?.status, "unresolved");
  assert.equal(fresh.reserve(wake), false);
});

test("an ignored takeover or recovery cannot create a second active session", (t) => {
  const { budget, connect, policy } = setup(t);
  start(budget, parent);
  const other = connect();
  other.exec(`
    CREATE TEMP TRIGGER ignore_takeover BEFORE UPDATE ON budget_meta
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.throws(() => new Budget(other, policy), /transition/);
  assert.equal(budget.inspect("owner", "a")?.status, "dispatched");
  other.exec(`
    DROP TRIGGER ignore_takeover;
    CREATE TEMP TRIGGER ignore_recovery BEFORE UPDATE ON budget_attempts
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.throws(() => new Budget(other, policy), /recovery/);
  assert.equal(budget.inspect("owner", "a")?.status, "dispatched");
});

test("a failed peer receipt during the policy read blocks the pending admission", (t) => {
  const { budget, policy, limits, connect } = setup(t);
  const peer = new Budget(connect(), budget);
  start(budget, parent);
  policy.limits = () => {
    assert.throws(() => peer.settle(parent, null), /database is locked/);
    return limits;
  };
  assert.equal(budget.reserve(wake), false);
  assert.equal(peer.inspect("owner", "c"), undefined);
});
