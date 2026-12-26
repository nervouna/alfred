import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { RunSchema, type Event, type Task } from "../../api/schema.ts";
import type { RunFile, RunRecord } from "../../runs.ts";
import { querySpend, type ExternalSpend } from "../../spend.ts";
import { createSnapshot, readArchive, restoreArchive } from "../archive/index.ts";
import { reconcileLegacy } from "./index.ts";

const secret = "sensitive-private-text";
const start = "2026-10-30T15:59:00.000Z";
const end = "2026-10-30T16:02:00.000Z";

function run(id: string, costUsd: number, more: Partial<RunRecord> = {}): RunRecord {
  return {
    id, kind: "task", title: secret, startedAt: start, endedAt: start, status: "done",
    costUsd, toolCalls: 1, files: [], ...more,
  };
}

function file(record: RunRecord, runId = record.id) {
  const file: RunFile = {
    ...record, updatedAt: record.endedAt ?? end, steps: [{ at: start, tool: secret, detail: secret }],
  };
  return { runId, file };
}

function imported(records: RunRecord[], tasks: Task[] = [], events: Event[] = [], timeZone = "Asia/Taipei") {
  const updates = records.map(data => ({
    type: "run.updated", at: data.endedAt ?? data.startedAt, data: RunSchema.parse(data),
  }));
  const log = [...events, ...updates].map((event, i) => JSON.stringify({ ...event, id: i + 1 }) + "\n");
  const bots = ["reader", "writer"].map(id => ({
    id, name: id, description: secret, instructions: secret, tools: [], model: "opus",
    runBudgetUsd: 1, createdAt: start, updatedAt: start,
  }));
  const snapshot = createSnapshot({
    snapshotId: "recovery", highWaterMark: log.length,
    files: {
      "events/events.jsonl": Buffer.from(log.join("")),
      "workbench/tasks.json": Buffer.from(JSON.stringify({ tasks, timeZone })),
      "workbench/bots.json": Buffer.from(JSON.stringify({ bots })),
    },
  });
  const db = new DatabaseSync(":memory:");
  try {
    assert.equal(restoreArchive(db, snapshot), "imported");
    const { runs, executions, bots, tasks, timeZone } = readArchive(db, "recovery");
    return { runs, executions, bots, tasks, timeZone };
  } finally {
    db.close();
  }
}

const chat = run("k7m2qa", 1.25, {
  botId: "reader", endedAt: end, sessionId: secret, modelCostUsd: { main: 1, secondary: 0.25 },
  classifier: { modelCostUsd: { secondary: 0.25 } },
});
const helper = run("g2sd3w", 0.5, {
  kind: "subagent", parentRunId: chat.id, botId: "reader", agentId: secret, costEstimated: true,
});
const ask = run("q7sy2v", 0.5, { kind: "ask", parentRunId: chat.id, botId: "writer", askedBy: "reader" });
const task: Task = {
  id: "t5w2hf", botId: "writer", title: secret, brief: secret, status: "paused", model: "opus",
  budgetUsd: 1, schedule: { kind: "interval", hours: 6 }, origin: "manual", skips: [],
  createdAt: start, updatedAt: start, lastRunId: "e7v5mk",
};
const quiet = run("e7v5mk", 0.125, { taskId: task.id, botId: task.botId, quietNote: secret });
const revision = run("f4s9hd", 0.25, {
  kind: "revision", documentId: "n2c7bq", botId: "writer", startedAt: end, endedAt: end,
});
const stopped = run("j2fd3w", 0.125, { status: "stopped", costEstimated: true, error: secret });
const external: ExternalSpend = {
  runId: chat.id, server: secret, tool: secret, usd: 0.125, at: start, estimated: true, units: 1,
};
const job: Event = {
  id: 1, type: "computer.exec", at: start,
  data: {
    botId: "reader", computerId: "machine", computerName: secret, runId: chat.id,
    tool: "job", started: true, jobId: "job", profile: "observe", cut: false,
    argv: [secret], exitCode: null, signal: null, error: null, stoppedBy: null,
    durationMs: 0, stdoutBytes: 0, stderrBytes: 0,
  },
};
const owner = {
  totalCostUsd: 2.25, spendDay: "2026-10-31", spendDayUsd: 0.25, spendMonth: "2026-10", spendMonthUsd: 2.25,
};
const pending = { runId: revision.id, documentId: "n2c7bq", outcome: "done" as const, summary: secret };
const facts = {
  records: [helper, ask, quiet, stopped, chat, revision],
  files: [file(chat), file(stopped)],
  accounts: {
    owner, "bot:reader": { totalCostUsd: 41, sessionCostUsd: 34, sessionBooked: { usd: 1 } },
    "bot:writer": { totalCostUsd: 42, revisionDeliveries: [pending] },
  },
  external: [external, external, { ...external, reserveUsd: 0.125 }],
};

test("a fresh archive explains recorded and estimated work without replay, disclosure or mutation", () => {
  const archive = imported(facts.records, [task], [job]);
  const before = structuredClone({ archive, facts });
  const report = reconcileLegacy(archive, facts);
  assert.deepEqual(reconcileLegacy(archive, facts), report);
  assert.deepEqual(reconcileLegacy(imported(facts.records, [task], [job]), facts), report);
  assert.deepEqual({ archive, facts }, before);
  assert.deepEqual(Object.keys(report).sort(), ["deliveries", "external", "issues", "model", "owner", "runs", "unverifiedExecutions"]);
  assert.doesNotMatch(JSON.stringify(report), /sensitive|session|profile|credentials|signature|authorize|command|steps/);
  assert.deepEqual(report.unverifiedExecutions, [{ botId: "reader", runId: chat.id, eventIds: [1] }]);
  assert.deepEqual(report.deliveries, [
    { botId: "writer", runId: revision.id, documentId: revision.documentId, outcome: "done", position: 1 },
  ]);
  assert.deepEqual(report.runs.map(r => [r.runId, r.status, r.outcome, r.eventIds, r.records, r.files]), [
    [chat.id, "done", "matched", [6], [5], [1]],
    [helper.id, "done", "matched", [2], [1], []],
    [ask.id, "done", "matched", [3], [2], []],
    [quiet.id, "done", "matched", [4], [3], []],
    [stopped.id, "stopped", "matched", [5], [4], [2]],
    [revision.id, "done", "matched", [7], [6], []],
  ]);
  assert.equal(report.runs.find(r => r.runId === quiet.id)?.quiet, true);
  assert.equal(report.runs.find(r => r.runId === stopped.id)?.estimated, true);
  assert.deepEqual(report.model.byStartDay, { "2026-10-30": "2", "2026-10-31": "0.25" });
  assert.deepEqual(report.model.byBot, { alfred: "0.125", reader: "1.25", writer: "0.875" });
  assert.equal(report.model.estimatedUsd, "0.125");
  assert.equal(report.owner.day.period, "2026-10-31");
  assert.equal(report.owner.day.reportedUsd, "0.25");
  assert.equal(report.owner.day.status, "unverified");
  assert.equal(report.owner.month.status, "match");
  assert.equal(report.owner.total.status, "match");
  assert.deepEqual(report.external.entries.map(e => [e.position, e.botId, e.status, e.usd]), [
    [1, "reader", "estimated", "0.125"], [2, "reader", "estimated", "0.125"], [3, "reader", "reserved", "0.125"],
  ]);
  const legacy = querySpend({ from: "2026-10-01", to: "2026-11-02", groupBy: "bot" }, facts.records, facts.external);
  assert.equal(report.model.totalUsd, String(legacy.runRecords.totalUsd));
  assert.equal(report.external.totalUsd, String(legacy.external.totalUsd));
  assert.deepEqual(report.model.byBot, Object.fromEntries(legacy.runRecords.rows.map(r => [r.key, String(r.usd)])));
});

function inspect(records: RunRecord[], events = records, files: ReturnType<typeof file>[] = []) {
  return reconcileLegacy(imported(events), { records, files, accounts: { owner }, external: [] });
}

test("a fresh, balanced recovery has no issues and retains only the pending task reference", () => {
  const done = run(quiet.id, 0.75, { taskId: task.id, botId: task.botId });
  const note = { runId: done.id, taskId: task.id, summary: secret };
  const accounts = {
    owner: { ...owner, spendDay: "2026-10-30", spendDayUsd: 0.75, spendMonthUsd: 0.75, totalCostUsd: 0.75 },
    "bot:writer": { totalCostUsd: 8, taskDeliveries: [note] },
  };
  const report = reconcileLegacy(imported([done], [task]), { accounts, records: [done], external: [] });
  assert.deepEqual(report.issues, []);
  assert.deepEqual(report.unverifiedExecutions, []);
  assert.deepEqual(report.deliveries, [{ botId: "writer", runId: done.id, taskId: task.id, position: 1 }]);
  for (const amount of Object.values(report.owner)) {
    assert.equal(amount.status, "match");
    assert.equal(amount.attributableUsd, "0.75");
  }
});

test("one identity keeps its highest observation, even if the ledger, scope or surviving file disagrees", () => {
  const first = run("f9c4dq", 2);
  const repeated = inspect([first, first], [first]);
  assert.equal(repeated.model.knownUsd, "2");
  assert.deepEqual(repeated.runs[0]?.records, [1, 2]);
  assert.ok(repeated.issues.some(i => i.code === "duplicate-record"));
  for (const patch of [
    { costUsd: 1 }, { kind: "subagent" }, { status: "lost" }, { botId: "reader" },
    { startedAt: end }, { endedAt: end }, { costEstimated: true }, { costUsd: -1 }, { costUsd: NaN },
  ] satisfies Partial<RunRecord>[]) {
    const other = { ...first, ...patch };
    for (const records of [[first, other], [other, first]]) {
      const report = inspect(records, [first]);
      assert.equal(report.model.knownUsd, "2");
      assert.equal(report.model.totalUsd, null);
      assert.equal(report.runs[0]?.outcome, "mismatch");
      assert.equal(report.owner.total.status, "unverified");
    }
  }
  const fork = inspect([first], [first, { ...first, botId: "writer", costUsd: 4 }]);
  assert.equal(fork.runs[0]?.observedUsd, "4");
  assert.equal(fork.runs[0]?.outcome, "mismatch");
  assert.equal(fork.model.byBot, null);
  for (const rival of [file({ ...first, status: "failed" }), file({ ...first, costUsd: 3 }), file(first, "n2c7bq")]) {
    assert.equal(inspect([first], [first], [rival]).runs[0]?.outcome, "mismatch");
  }
  assert.equal(inspect([first], [first, { ...first, status: "failed" }]).runs[0]?.outcome, "mismatch");
});

test("interrupted writes, orphaned helpers and wrong associations cannot settle a balance", () => {
  for (const report of [inspect([], [chat]), inspect([chat], []), inspect([], [], [file(chat)])]) {
    assert.equal(report.runs[0]?.observedUsd, "1.25");
    assert.equal(report.runs[0]?.outcome, "unverified");
    assert.equal(report.model.totalUsd, null);
  }
  for (const status of ["queued", "running", "lost"] as const) {
    const record = run("s6c9dp", 0, { status, endedAt: status === "lost" ? end : undefined });
    const result = inspect([], [record], [file(record)]);
    assert.equal(result.runs[0]?.status, status);
    assert.equal(result.model.totalUsd, null);
  }
  const orphan = inspect([helper]);
  assert.equal(orphan.runs[0]?.observedUsd, "0.5");
  assert.equal(orphan.model.totalUsd, null);
  assert.ok(orphan.issues.some(i => i.code === "parent"));
  const excessive = inspect([chat, helper, { ...helper, id: "p5s7hf", costUsd: 1 }]);
  assert.equal(excessive.model.knownUsd, "1.25");
  assert.equal(excessive.model.totalUsd, null);
  assert.ok(excessive.issues.some(i => i.code === "parent" && i.runId === chat.id));
  assert.equal(inspect([chat, { ...ask, askedBy: "alfred" }]).model.totalUsd, null);
  const wrong = reconcileLegacy(imported(facts.records, [{ ...task, botId: "reader" }]), {
    ...facts, accounts: { owner: { ...owner, revisionDeliveries: [pending] } },
  });
  assert.ok(wrong.issues.some(i => i.code === "task"));
  assert.ok(wrong.issues.some(i => i.code === "delivery"));
});

test("damaged facts leave unknowns and safe source positions without erasing good rows", () => {
  const malformed = { ...chat, id: secret, costUsd: NaN };
  const rows = [{ ...external, usd: NaN }, { ...external, reserveUsd: 0.25 }, { ...external, runId: secret }];
  const report = reconcileLegacy(imported([chat]), {
    accounts: { owner: { ...owner, spendDay: secret, spendMonthUsd: -1 } },
    records: [chat, malformed], external: [external, ...rows],
  });
  assert.equal(report.model.knownUsd, "1.25");
  assert.equal(report.model.totalUsd, null);
  assert.equal(report.external.totalUsd, null);
  assert.equal(report.external.entries[0]?.usd, "0.125");
  assert.equal(report.external.entries[1]?.usd, null);
  assert.equal(report.external.entries[2]?.reserveUsd, "0.25");
  assert.deepEqual(report.external.entries.map(e => e.position), [1, 2, 3, 4]);
  assert.equal(report.owner.month.reportedUsd, null);
  assert.equal(report.owner.day.period, null);
  assert.doesNotMatch(JSON.stringify(report), /sensitive|NaN/);
});

test("independent observations and pending references survive damage to other fields", () => {
  const record = { ...chat, costUsd: 81 };
  Reflect.set(record, "status", secret);
  const report = reconcileLegacy(imported([chat, revision]), {
    accounts: { owner, "bot:writer": { totalCostUsd: NaN, revisionDeliveries: [pending] } },
    records: [record, chat, revision], external: [external],
  });
  assert.equal(report.runs[0]?.observedUsd, "81");
  assert.equal(report.runs[0]?.outcome, "mismatch");
  assert.equal(report.model.knownUsd, "1.5");
  assert.equal(report.model.totalUsd, null);
  assert.equal(report.deliveries[0]?.runId, revision.id);
  assert.ok(report.issues.some(i => i.code === "account"));
  assert.doesNotMatch(JSON.stringify(report), /sensitive/);
});

test("periods compare exact decimals only where the local settlement window is provable", () => {
  const records = [run("r2abcy", 0.1), run("r3abcy", 0.2), run("r4abcy", 1e-9)];
  const input = {
    records, external: [], accounts: { owner: { ...owner, spendDay: "2026-10-30", spendDayUsd: 0.300000001 } },
  };
  const clean = reconcileLegacy(imported(records), input);
  assert.equal(clean.model.totalUsd, "0.300000001");
  assert.equal(clean.owner.day.status, "match");
  assert.equal(clean.owner.month.status, "mismatch");
  assert.equal(clean.owner.month.differenceUsd, "1.949999999");
  const unknown = reconcileLegacy(imported(records, [], [], "not-a-zone"), input);
  assert.equal(unknown.owner.day.status, "unverified");
  assert.equal(unknown.owner.month.status, "unverified");
  assert.equal(unknown.owner.total.status, "mismatch");
  const across = inspect([{ ...chat, endedAt: "2026-10-31T16:00:00Z" }]);
  assert.equal(across.owner.month.status, "unverified");
});

function comparisons(records: RunRecord[], reported: number, events = records) {
  const counters = {
    totalCostUsd: reported, spendDay: "2026-10-30", spendDayUsd: reported,
    spendMonth: "2026-10", spendMonthUsd: reported,
  };
  const report = reconcileLegacy(imported(events), { records, accounts: { owner: counters }, external: [] });
  return Object.values(report.owner);
}

test("all three counters recognize legacy addition while preserving the exact decimal difference", () => {
  const records = [run("r2abcy", 0.1), run("r3abcy", 0.2)];
  for (const counter of comparisons(records, 0.1 + 0.2)) {
    assert.equal(counter.status, "match");
    assert.equal(counter.reportedUsd, "0.30000000000000004");
    assert.equal(counter.attributableUsd, "0.3");
    assert.equal(counter.differenceUsd, "0.00000000000000004");
  }
  for (const counter of comparisons([run("r2abcy", 0.3), run("r3abcy", 0.6)], 0.3 + 0.6)) {
    assert.equal(counter.status, "match");
    assert.equal(counter.differenceUsd, "-0.0000000000000001");
  }
});

test("the applicable records are added in ledger order even when their first events occurred in reverse", () => {
  const records = [run("r2abcy", 0.1), run("r3abcy", 0.2), run("r4abcy", 0.3)];
  const starts = records.toReversed().map(r => run(r.id, 0, { status: "running", endedAt: undefined }));
  for (const counter of comparisons(records, 0.1 + 0.2 + 0.3, [...starts, ...records])) {
    assert.equal(counter.status, "match");
    assert.equal(counter.differenceUsd, "0.0000000000000001");
  }
});

test("each legacy counter accumulates only charges inside its own local period", () => {
  const old = "2026-09-10T07:00:00Z";
  const prior = "2026-10-29T07:00:00Z";
  const records = [
    run("r2abcy", 0.25, { startedAt: old, endedAt: old }),
    run("r3abcy", 0.125, { startedAt: prior, endedAt: prior }),
    run("r4abcy", 0.1), run("r5abcy", 0.2),
  ];
  const counters = {
    spendDay: "2026-10-30", spendDayUsd: 0.1 + 0.2,
    spendMonth: "2026-10", spendMonthUsd: 0.125 + 0.1 + 0.2,
    totalCostUsd: 0.25 + 0.125 + 0.1 + 0.2,
  };
  const report = reconcileLegacy(imported(records), { records, accounts: { owner: counters }, external: [] });
  assert.equal(report.owner.day.status, "match");
  assert.equal(report.owner.month.status, "match");
  assert.equal(report.owner.total.status, "match");
  assert.equal(report.owner.day.attributableUsd, "0.3");
  assert.equal(report.owner.month.attributableUsd, "0.425");
  assert.equal(report.owner.total.attributableUsd, "0.675");
});

test("only reproducible rounding can explain a difference and missing receipts still prevent a match", () => {
  const first = run("r2abcy", 0.1);
  const pair = [first, run("r3abcy", 0.2)];
  for (const counter of comparisons([run("r2abcy", 0.3)], 0.1 + 0.2)) {
    assert.equal(counter.status, "mismatch");
    assert.equal(counter.differenceUsd, "0.00000000000000004");
  }
  for (const counter of comparisons(pair, 0.31)) {
    assert.equal(counter.status, "mismatch");
    assert.equal(counter.differenceUsd, "0.01");
  }
  for (const counter of comparisons(pair, 0.1 + 0.2, [first])) {
    assert.equal(counter.status, "unverified");
    assert.equal(counter.differenceUsd, null);
  }
});
