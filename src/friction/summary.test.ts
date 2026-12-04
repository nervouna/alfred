// `node src/cli.ts friction` prints counts and nothing of the records' text.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-summary-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { summarize, weekOf } = await import("./summary.ts");
const { FrictionStore } = await import("./store.ts");

type Rec = Parameters<typeof summarize>[0][number];
const rec = (over: Partial<Rec> & Pick<Rec, "foundAt">): Rec => ({ source: "reading", signal: "other", quotes: [], facts: [], ...over });
const run = (id: string, startedAt: string, over: Record<string, unknown> = {}) => ({ id, kind: "task" as const, startedAt, ...over });
const TODAY = "2026-12-03";

const PLANT = "PLANTED-记录原话-9f3";

test("a week is the Monday (local) it falls in", () => {
  assert.equal(weekOf("2026-12-03T01:00:00.000Z"), "2026-11-30");
  assert.equal(weekOf("2026-11-29T20:00:00.000Z"), "2026-11-30", "Sunday night UTC is Monday morning in Taipei");
  assert.equal(weekOf("2026-11-29T01:00:00.000Z"), "2026-11-23");
});

test("the summary counts records by signal, verdict (unmarked too), week, and those that name an earlier one", () => {
  const records = [
    { source: "reading", signal: "corrected", foundAt: "2026-11-24T02:00:00.000Z" },
    { source: "owner", signal: "corrected", foundAt: "2026-12-01T02:00:00.000Z", sameAs: "k7m2qa", verdict: { value: "right", at: "2026-12-02T02:00:00.000Z" } },
    { source: "reading", signal: "failed", foundAt: "2026-12-02T02:00:00.000Z", verdict: { value: "wrong", at: "2026-12-02T03:00:00.000Z" } },
    { source: "reading", signal: "other", foundAt: "2026-12-03T02:00:00.000Z", sameAs: "k7m2qa" },
  ] as const;
  const lines = summarize([...records]);
  assert.equal(lines[0], "records: 4");
  assert.match(lines[1] ?? "", /corrected 2, repeated 0, stopped 0, failed 1, declined 0, cancelled 0, rejected 0, cannot 0, checked 0, broken-off 0, complained 0, gap 0, other 1/);
  assert.equal(lines[2], "by verdict: right 1, wrong 1, unmarked 2");
  assert.equal(lines[3], "by week (from Monday): 2026-11-23 1, 2026-11-30 3");
  assert.equal(lines[4], "naming an earlier one: 2");
  assert.equal(lines[5], "by source: reading 3, owner 1");
  assert.equal(lines.length, 8, "the by-day lines say what they lack without the second argument");
  assert.match(lines[6] ?? "", /^by day: not available/);
  assert.match(lines[7] ?? "", /^by week, Alfred's chat: not available/);
  assert.deepEqual(summarize([]).slice(0, 1), ["records: 0"]);
  assert.match(summarize([])[3] ?? "", /none/);
});

test("a record is counted on the day of the message it quotes, else of the run it rests on, else the day it was stored", () => {
  const records = [
    // Stored at 05:30 on 12-03 (Taipei), about the evening of 12-02.
    rec({ foundAt: "2026-12-02T21:30:00.000Z", signal: "corrected", quotes: [{ messageId: "m1", text: "x" }] }),
    // Its message is not in the map: the day it was stored, and counted as a fallback.
    rec({ foundAt: "2026-12-02T21:30:00.000Z", signal: "complained", quotes: [{ messageId: "m-gone", text: "x" }] }),
    // No quote, a fact that is a run: the day the run started (12-01 11:00 Taipei).
    rec({ foundAt: "2026-12-02T21:30:00.000Z", facts: ["run-a"], source: "owner" }),
  ];
  const runs = [run("run-a", "2026-12-01T03:00:00.000Z", { kind: "scan" })];
  const lines = summarize(records, { runs, messageTimes: new Map([["m1", "2026-12-02T12:00:00.000Z"]]), today: TODAY });
  assert.equal(lines[5], "by source: reading 2, owner 1");
  assert.equal(lines[6], "by day (of the conversation; 1 by the day stored):");
  assert.equal(lines[7], "2026-12-01: records 1 (corrected 0, complained 0), chat runs 0, per 100 runs -");
  assert.equal(lines[8], "2026-12-02: records 1 (corrected 1, complained 0), chat runs 0, per 100 runs -");
  assert.equal(lines[9], "2026-12-03: records 1 (corrected 0, complained 1), chat runs 0, per 100 runs -");
  assert.equal(lines.length, 11);
});

test("a day with runs and no records prints records 0; the denominator is Alfred's chat runs only, and a bot's record is not in the rate", () => {
  const records = [
    rec({ foundAt: "2026-12-01T02:00:00.000Z", signal: "corrected" }),
    rec({ foundAt: "2026-12-01T03:00:00.000Z", signal: "complained", botId: "somebot" }),
    rec({ foundAt: "2026-12-03T02:00:00.000Z" }),
  ];
  const runs = [
    run("r1", "2026-12-01T01:00:00.000Z", { status: "failed" }),
    run("r2", "2026-12-01T02:00:00.000Z"),
    run("r3", "2026-12-01T03:00:00.000Z", { taskId: "t1" }),
    run("r4", "2026-12-01T04:00:00.000Z", { botId: "somebot" }),
    run("r5", "2026-12-01T05:00:00.000Z", { kind: "scan" }),
    run("r6", "2026-12-02T05:00:00.000Z"),
    run("r7", "2026-12-02T06:00:00.000Z"),
    run("r8", "2026-12-02T07:00:00.000Z"),
  ];
  const lines = summarize(records, { runs, messageTimes: new Map(), today: TODAY });
  assert.equal(lines[6], "by day (of the conversation; 3 by the day stored):");
  assert.equal(lines[7], "2026-12-01: records 2 (corrected 1, complained 1), chat runs 2, per 100 runs 50.0");
  assert.equal(lines[8], "2026-12-02: records 0 (corrected 0, complained 0), chat runs 3, per 100 runs 0.0");
  assert.equal(lines[9], "2026-12-03: records 1 (corrected 0, complained 0), chat runs 0, per 100 runs -");
});

test("the week line counts no run before the earliest record's day, and leaves out a bot's records", () => {
  const records = [
    rec({ foundAt: "2026-12-02T02:00:00.000Z" }), // Wed 12-02
    rec({ foundAt: "2026-12-02T03:00:00.000Z", botId: "somebot" }),
    rec({ foundAt: "2026-12-03T02:00:00.000Z" }), // Thu 12-03
  ];
  const runs = [
    run("old", "2026-12-01T05:00:00.000Z"), // Tue, in the same week but before the first record's day
    run("a", "2026-12-02T05:00:00.000Z"),
    run("b", "2026-12-03T05:00:00.000Z"),
    run("c", "2026-12-03T06:00:00.000Z"),
    run("d", "2026-12-03T07:00:00.000Z"),
  ];
  const lines = summarize(records, { runs, messageTimes: new Map(), today: "2026-12-08" });
  assert.equal(lines.at(-1), "by week, Alfred's chat (runs from 2026-12-02): 2026-11-30 records 2, chat runs 4, per 100 runs 50.0, 2026-12-07 records 0, chat runs 0, per 100 runs -");
  assert.equal(lines[7], "2026-12-02: records 2 (corrected 0, complained 0), chat runs 1, per 100 runs 100.0");
});

test("no records: by day says none", () => {
  const lines = summarize([], { runs: [], messageTimes: new Map(), today: TODAY });
  assert.equal(lines[6], "by day: none");
});

test("the command prints counts only, from the files, with no Alfred running; the text of the records is nowhere in its output", () => {
  const file = path.join(tmp, "state", "friction.json");
  const store = new FrictionStore({ file });
  store.commit(
    [
      { signal: "corrected", what: `${PLANT} what`, wanted: `${PLANT} wanted`, quotes: [{ messageId: "m-plant", text: `${PLANT} quote` }], facts: ["k7m2qa"], botId: "plantbot" },
      { signal: "failed", what: `${PLANT} 第二条`, quotes: [], facts: ["n4p6rs"] },
    ],
    7,
  );
  const before = fs.readFileSync(file, "utf8");
  const env: Record<string, string | undefined> = { ...process.env, ALFRED_STATE_DIR: path.join(tmp, "state"), ALFRED_WORKSPACE: path.join(tmp, "workspace") };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const friction = () => spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "friction"], { env, encoding: "utf8" });
  const noSecrets = (result: ReturnType<typeof friction>) => {
    const output = `${result.stdout}\n${result.stderr}`;
    for (const secret of [PLANT, "m-plant", "plantbot", "k7m2qa", "n4p6rs"]) assert.ok(!output.includes(secret), `${secret} is in the output`);
  };

  // No run log and no event log: the five old lines, and the new ones say what is missing or count what there is.
  const bare = friction();
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stdout, /^records: 2$/m);
  assert.match(bare.stdout, /^by verdict: right 0, wrong 0, unmarked 2$/m);
  assert.match(bare.stdout, /^by source: reading 2, owner 0$/m);
  noSecrets(bare);

  // With both logs: the quoted message was sent two days ago, one chat run started on each of the three days.
  const day = (back: number) => new Date(Date.now() - back * 24 * 3600 * 1000);
  const message = { id: "m-plant", channel: "app", direction: "in", text: `${PLANT} message`, files: [], at: day(2).toISOString() };
  fs.mkdirSync(path.join(tmp, "state", "events"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "state", "events", "events.jsonl"), `${JSON.stringify({ id: 1, at: day(2).toISOString(), type: "message.created", data: message })}\n`);
  fs.mkdirSync(path.join(tmp, "state", "workbench"), { recursive: true });
  const runLine = (id: string, back: number) => JSON.stringify({ id, kind: "task", title: PLANT, status: "done", startedAt: day(back).toISOString(), costUsd: 0, toolCalls: 0, files: [] });
  fs.writeFileSync(path.join(tmp, "state", "workbench", "runs.jsonl"), [runLine("r-a", 2), runLine("r-b", 1), runLine("r-c", 0)].join("\n") + "\n");
  const eventsBefore = fs.readFileSync(path.join(tmp, "state", "events", "events.jsonl"), "utf8");
  const full = friction();
  assert.equal(full.status, 0, full.stderr);
  const lines = full.stdout.split("\n");
  const header = lines.findIndex((line) => line.startsWith("by day (of the conversation; 1 by the day stored):"));
  assert.ok(header > 0, full.stdout);
  assert.match(lines[header + 1] ?? "", /^\d{4}-\d\d-\d\d: records 1 \(corrected 1, complained 0\), chat runs 1, per 100 runs 0\.0$/, "the quoted message's day; the bot's record is in the count, not in the rate");
  assert.match(lines[header + 2] ?? "", /: records 0 \(corrected 0, complained 0\), chat runs 1, per 100 runs 0\.0$/);
  assert.match(lines[header + 3] ?? "", /: records 1 \(corrected 0, complained 0\), chat runs 1, per 100 runs 100\.0$/);
  assert.match(full.stdout, /^by week, Alfred's chat \(runs from \d{4}-\d\d-\d\d\): /m);
  noSecrets(full);
  assert.equal(fs.readFileSync(file, "utf8"), before, "and it wrote nothing");
  assert.equal(fs.readFileSync(path.join(tmp, "state", "events", "events.jsonl"), "utf8"), eventsBefore, "not even to the event log");
});
