import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Outbound } from "./channels.ts";
import type { RunRecord } from "./runs.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-spend-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const spend = await import("./spend.ts");
const { RUNS_LOG } = await import("./runs.ts");
const { alfredToolDefinitions } = await import("./agent/tools.ts");

const at = (month: number, day: number): string => new Date(2026, month - 1, day, 12).toISOString();

function run(id: string, patch: Partial<RunRecord>): RunRecord {
  return { id, kind: "task", title: id, status: "done", startedAt: at(11, 25), costUsd: 0, toolCalls: 0, files: [], ...patch };
}

/** A fixture log: a chat run with a subagent of its own, a scheduled task's run, idea generation, and a run in the month before. */
const RUNS: RunRecord[] = [
  run("chat1", { costUsd: 1, modelCostUsd: { opus: 0.8, haiku: 0.2 }, model: "opus" }),
  run("sub1", { kind: "subagent", parentRunId: "chat1", role: "researcher", costUsd: 0.3 }),
  run("task1", { taskId: "t1", startedAt: at(11, 26), costUsd: 0.5, modelCostUsd: { sonnet: 0.5 } }),
  run("ideas1", { kind: "ideas", startedAt: at(11, 26), costUsd: 0.2, model: "sonnet" }),
  run("old1", { startedAt: at(10, 30), costUsd: 9 }),
];

const entry = (runId: string, server: string, tool: string, usd: number, when: string) => ({ at: when, runId, server, tool, units: 1, usd, estimated: true as const });
const EXTERNAL = [
  entry("chat1", "img", "generate", 0.04, at(11, 25)),
  entry("task1", "img", "generate", 0.04, at(11, 26)),
  entry("chat1", "xapi", "post", 0.01, at(11, 26)),
  entry("old1", "img", "generate", 5, at(10, 30)),
];

const NOVEMBER = { from: "2026-11-01", to: "2026-11-30" };
const rowsOf = (rows: { key: string; usd: number }[]) => Object.fromEntries(rows.map((r) => [r.key, Math.round(r.usd * 1e6) / 1e6]));

test("each grouping sums the run records, and the external spend stays a figure of its own", () => {
  const by = (groupBy: (typeof spend.SPEND_GROUPS)[number]) => spend.querySpend({ ...NOVEMBER, groupBy }, RUNS, EXTERNAL);

  const day = by("day");
  assert.deepEqual(rowsOf(day.runRecords.rows), { "2026-11-25": 1, "2026-11-26": 0.7 });
  assert.deepEqual(rowsOf(day.external.rows), { "2026-11-25": 0.04, "2026-11-26": 0.05 });
  // The subagent's cost is inside its parent's, so it is not added, and the month before is outside the period.
  assert.equal(Math.round(day.runRecords.totalUsd * 1e6) / 1e6, 1.7);
  assert.equal(day.runRecords.runs, 3);
  assert.equal(Math.round(day.external.totalUsd * 1e6) / 1e6, 0.09);
  assert.equal(day.external.calls, 3);

  assert.deepEqual(rowsOf(by("kind").runRecords.rows), { chat: 1, task: 0.5, ideas: 0.2 });
  assert.deepEqual(rowsOf(by("kind").external.rows), { chat: 0.05, task: 0.04 });
  assert.deepEqual(rowsOf(by("model").runRecords.rows), { opus: 0.8, sonnet: 0.7, haiku: 0.2 });
  assert.deepEqual(rowsOf(by("task").runRecords.rows), { "(none)": 1.2, t1: 0.5 });
  assert.deepEqual(rowsOf(by("task").external.rows), { "(none)": 0.05, t1: 0.04 });
  assert.deepEqual(rowsOf(by("role").runRecords.rows), { "(main thread)": 1.4, researcher: 0.3 });

  const server = by("server");
  assert.deepEqual(rowsOf(server.external.rows), { img: 0.08, xapi: 0.01 });
  assert.deepEqual(server.runRecords.rows, []);
  assert.equal(Math.round(server.runRecords.totalUsd * 1e6) / 1e6, 1.7, "the run records' total does not depend on the grouping");
});

const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";
const tok = (input: number, output: number, cacheRead: number, cacheWrite: number, webSearches = 0, thinking?: number) => ({ input, output, cacheRead, cacheWrite, webSearches, ...(thinking === undefined ? {} : { thinking }) });
const near = (a: number, b: number, what = "") => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} is not ${b}`);
const rowOf = (report: ReturnType<typeof spend.querySpend>, key: string) => {
  const row = report.runRecords.rows.find((r) => r.key === key);
  assert.ok(row, key);
  return row;
};

/** Alfred's chat with a subagent, two bots' runs, a task's run, a run that never recorded tokens, and external calls. */
const FLEET: RunRecord[] = [
  run("a-chat", { title: "Is my divorce lawyer overcharging me", costUsd: 1.01, model: OPUS, modelCostUsd: { [OPUS]: 1, [HAIKU]: 0.01 }, modelTokens: { [OPUS]: tok(1000, 200, 10000, 500, 2, 80), [HAIKU]: tok(2000, 100, 5000, 0) } }),
  run("a-sub", { kind: "subagent", parentRunId: "a-chat", role: "researcher", costUsd: 0.01, modelTokens: { [HAIKU]: tok(2000, 100, 5000, 0) } }),
  run("tax-chat", { botId: "tax", title: "my salary is 300k", costUsd: 0.2, model: HAIKU, modelCostUsd: { [HAIKU]: 0.2 }, modelTokens: { [HAIKU]: tok(100, 50, 1000, 100) } }),
  run("tax-task", { botId: "tax", taskId: "weekly", title: "Weekly tax report", startedAt: at(11, 26), costUsd: 0.3, model: HAIKU, modelCostUsd: { [HAIKU]: 0.3 }, modelTokens: { [HAIKU]: tok(200, 100, 2000, 0) } }),
  run("read-chat", { botId: "reader", title: "which books", startedAt: at(11, 26), costUsd: 0.4, model: HAIKU }),
  run("a-task", { taskId: "weekly", title: "Weekly tax report", startedAt: at(11, 27), costUsd: 0.5, model: OPUS, modelCostUsd: { [OPUS]: 0.5 }, modelTokens: { [OPUS]: tok(500, 100, 4000, 0) } }),
];
const FLEET_EXTERNAL = [entry("a-chat", "img", "generate", 0.04, at(11, 25)), entry("tax-task", "xapi", "post", 0.01, at(11, 26)), entry("gone", "img", "generate", 0.02, at(11, 26))];
const sumUsd = (rows: { usd: number }[]) => rows.reduce((a, r) => a + r.usd, 0);

test("bot and run rows add up to the total, with and without the external calls", () => {
  const bot = spend.querySpend({ ...NOVEMBER, groupBy: "bot" }, FLEET, FLEET_EXTERNAL);
  assert.deepEqual(rowsOf(bot.runRecords.rows), { alfred: 1.51, tax: 0.5, reader: 0.4 });
  near(sumUsd(bot.runRecords.rows), bot.runRecords.totalUsd, "bot rows");
  assert.deepEqual(rowsOf(bot.external.rows), { alfred: 0.04, tax: 0.01, "(unknown run)": 0.02 });
  near(sumUsd(bot.external.rows), bot.external.totalUsd, "external bot rows");

  const byRun = spend.querySpend({ ...NOVEMBER, groupBy: "run" }, FLEET, FLEET_EXTERNAL);
  assert.equal(byRun.runRecords.rows.length, 5, "five runs, none of them the subagent");
  near(sumUsd(byRun.runRecords.rows), byRun.runRecords.totalUsd, "run rows");
  assert.deepEqual(byRun.runRecords.rows[0]?.run, { id: "a-chat", day: "2026-11-25", kind: "chat", bot: "alfred", model: OPUS });
  assert.deepEqual(byRun.runRecords.rows.find((r) => r.key === "tax-task")?.run, { id: "tax-task", day: "2026-11-26", kind: "task", bot: "tax", model: HAIKU, taskId: "weekly" });
  assert.deepEqual(rowsOf(byRun.external.rows), { "a-chat": 0.04, gone: 0.02, "tax-task": 0.01 });
  near(sumUsd(byRun.external.rows), byRun.external.totalUsd, "external run rows");
});

test("25 runs give the 20 most expensive and one row that sums the other 5 and says so", () => {
  const many = Array.from({ length: 25 }, (_, i) => run(`r${String(i).padStart(2, "0")}`, { costUsd: (i + 1) / 100, modelTokens: { [HAIKU]: tok(10, 10, 10, 10) } }));
  const calls = Array.from({ length: 22 }, (_, i) => entry(`r${String(i).padStart(2, "0")}`, "img", "generate", (i + 1) / 1000, at(11, 25)));
  const report = spend.querySpend({ ...NOVEMBER, groupBy: "run" }, many, calls);
  const rows = report.runRecords.rows;
  assert.equal(rows.length, 21);
  assert.deepEqual(rows.slice(0, 20).map((r) => r.key), many.slice(5).reverse().map((r) => r.id));
  const rest = rows[20];
  assert.equal(rest?.other, 5);
  assert.match(rest?.key ?? "", /5 other runs/);
  near(rest?.usd ?? 0, (1 + 2 + 3 + 4 + 5) / 100, "the rest");
  assert.equal(rest?.count, 5);
  assert.equal(rest?.tokens?.known, 5);
  assert.equal(rest?.tokens?.input, 50);
  near(sumUsd(rows), report.runRecords.totalUsd, "rows add up to the total");
  assert.equal(report.external.rows.length, 21);
  assert.equal(report.external.rows[20]?.other, 2);
  near(sumUsd(report.external.rows), report.external.totalUsd, "external rows add up");
  assert.match(spend.formatSpendReport(report), /\(5 other runs\)/);
});

test("the title of a chat run is in no grouping's report, and a task is shown by its id and its latest title", () => {
  const secret = "Is my divorce lawyer overcharging me";
  for (const groupBy of spend.SPEND_GROUPS) {
    const text = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy }, FLEET, FLEET_EXTERNAL));
    for (const title of [secret, "my salary is 300k", "which books"]) assert.ok(!text.includes(title), `${groupBy} shows a chat title`);
  }
  const byTask = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "task" }, FLEET, FLEET_EXTERNAL));
  assert.match(byTask, /weekly "Weekly tax report": \$0\.800 \(2 runs\)/);
  const byRun = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "run" }, FLEET, FLEET_EXTERNAL));
  assert.match(byRun, /tax-task \(2026-11-26, task, bot tax, model claude-haiku-5-5, task weekly "Weekly tax report"\)/);

  // The title as the task's latest run in the period recorded it.
  const renamed = [run("old", { taskId: "t", title: "Old name", startedAt: at(11, 20) }), run("new", { taskId: "t", title: "New name", startedAt: at(11, 22) })];
  assert.equal(spend.querySpend({ ...NOVEMBER, groupBy: "task" }, renamed, []).runRecords.rows[0]?.title, '"New name"');
  assert.equal(spend.querySpend({ from: "2026-11-20", to: "2026-11-21", groupBy: "task" }, renamed, []).runRecords.rows[0]?.title, '"Old name"');
});

test("grouped by role, a subagent that cost something and has no tokens leaves the main thread's tokens unknown", () => {
  const parent = run("p", { costUsd: 1, modelCostUsd: { [OPUS]: 1 }, modelTokens: { [OPUS]: tok(1000, 100, 0, 0) } });
  const main = (sub: Partial<RunRecord>) =>
    spend.querySpend({ ...NOVEMBER, groupBy: "role" }, [parent, run("s", { kind: "subagent", parentRunId: "p", role: "researcher", ...sub })], []).runRecords.rows.find((r) => r.key === "(main thread)");
  const unknown = main({ costUsd: 0.4 });
  assert.equal(unknown?.usd, 0.6);
  assert.equal(unknown?.tokens?.known, 0);
  assert.equal(unknown?.tokens?.splitUsd, 0);
  assert.equal(main({ costUsd: 0 })?.tokens?.known, 1, "one that never ran takes nothing off");
});

test("a task is named by its own runs, not by a later revision of its document", () => {
  const runs = [
    run("r1", { taskId: "t1", title: "晨报", startedAt: at(11, 25), costUsd: 0.2 }),
    run("r2", { kind: "revision", taskId: "t1", documentId: "d1", title: "修订「十一月报告」", startedAt: at(11, 26), costUsd: 0.1 }),
    run("r3", { kind: "revision", taskId: "t2", documentId: "d2", title: "修订「旧报告」", startedAt: at(11, 26), costUsd: 0.1 }),
  ];
  const text = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "task" }, runs, []));
  assert.match(text, /t1 "晨报": \$0\.300 \(2 runs\)/);
  assert.match(text, /t2: \$0\.100/, "a task with no run of its own in the period has only its id");
  assert.ok(!text.includes("修订"));
});

test("a task title with line breaks, a right-to-left override and 200 characters is one quoted line of at most 60", () => {
  const title = `Report\n\r line two‮evil⁩ "quoted"\u0007\u0085${"x".repeat(200)}`;
  const quoted = spend.quotedTitle(title);
  assert.ok(Array.from(quoted).length <= 60);
  assert.ok(quoted.startsWith('"Report line two') && quoted.endsWith('…"'));
  assert.doesNotMatch(quoted, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  const report = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "run" }, [run("r1", { taskId: "t1", title })], []));
  const lines = report.split("\n").filter((l) => l.includes("t1"));
  assert.equal(lines.length, 1, "the title is on one line");
  assert.ok(lines[0]?.includes(quoted));
  assert.equal(spend.quotedTitle("Short"), '"Short"');
  assert.equal(spend.quotedTitle("‮\n"), '""');
});

test("a model's cost is split over its classes by weight, web searches first, and the amounts add up to the recorded cost", () => {
  const report = spend.querySpend({ ...NOVEMBER, groupBy: "model" }, [FLEET[0] as RunRecord], []);
  const opus = rowOf(report, OPUS).tokens;
  assert.ok(opus);
  // Opus 5.5: reads weigh 0.05, writes 2, output 5. 1000 + 1000 + 500 + 1000 = 3500, of the $0.98 after two web searches.
  near(opus.share.webSearch, 0.02, "web searches");
  near(opus.share.input, (0.98 * 1000) / 3500, "input");
  near(opus.share.output, (0.98 * 1000) / 3500, "output");
  near(opus.share.cacheRead, (0.98 * 500) / 3500, "cache read");
  near(opus.share.cacheWrite, (0.98 * 1000) / 3500, "cache write");
  near(opus.share.input + opus.share.output + opus.share.cacheRead + opus.share.cacheWrite + opus.share.webSearch, 1, "Opus adds up");
  assert.deepEqual([opus.input, opus.output, opus.cacheRead, opus.cacheWrite, opus.webSearches, opus.thinking], [1000, 200, 10000, 500, 2, 80]);
  // Haiku 5.5: reads weigh 0.1. 2000 + 500 + 500 = 3000 of $0.01.
  const haiku = rowOf(report, HAIKU).tokens;
  assert.ok(haiku);
  near(haiku.share.input, (0.01 * 2000) / 3000, "haiku input");
  near(haiku.share.output, (0.01 * 500) / 3000, "haiku output");
  near(haiku.share.cacheRead, (0.01 * 500) / 3000, "haiku cache read");
  assert.equal(haiku.share.cacheWrite, 0);
  assert.equal(haiku.thinking, undefined);

  // A row with several models adds the split per model: the whole run, not one model's share.
  const total = spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, [FLEET[0] as RunRecord], []).runRecords.tokens;
  near(total.share.input + total.share.output + total.share.cacheRead + total.share.cacheWrite + total.share.webSearch, 1.01, "the run adds up to its cost");
  near(total.splitUsd, 1.01);
  near(total.share.input, (0.98 * 1000) / 3500 + (0.01 * 2000) / 3000, "the two models' input");
  assert.equal(total.input, 3000);

  const text = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, [FLEET[0] as RunRecord], []));
  assert.match(text, /tokens: input 3\.0k, output 300 \(of it thinking 80, where reported\), cache read 15\.0k, cache write 500, web searches 2; cost of \$1\.01 split: input 28% \(\$0\.2\d+\)/);
  for (const word of ["input:", "output:", "cache read:", "cache write:"]) assert.ok(text.includes(`- ${word}`), word);
});

test("a cost with no tokens is not split, and a model with tokens and no cost counts its tokens", () => {
  const mixed = run("m", { costUsd: 1, modelCostUsd: { [OPUS]: 0.6, [HAIKU]: 0.4 }, modelTokens: { [OPUS]: tok(100, 10, 0, 0), "claude-sonnet-5-5": tok(10, 10, 0, 0) } });
  const report = spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, [mixed], []);
  const tokens = report.runRecords.tokens;
  near(tokens.splitUsd, 0.6, "only Opus has both");
  near(tokens.share.input + tokens.share.output, 0.6);
  assert.equal(tokens.input, 110, "the unpriced model's tokens count");
  const byModel = spend.querySpend({ ...NOVEMBER, groupBy: "model" }, [mixed], []);
  assert.deepEqual(rowsOf(byModel.runRecords.rows), { [OPUS]: 0.6, [HAIKU]: 0.4, "claude-sonnet-5-5": 0 });
  assert.equal(rowOf(byModel, "claude-sonnet-5-5").tokens?.input, 10);
  assert.equal(rowOf(byModel, "claude-sonnet-5-5").tokens?.splitUsd, 0);
  assert.equal(rowOf(byModel, HAIKU).tokens?.known, 0, "Haiku has a cost and no tokens in this record");
  assert.equal(rowOf(byModel, OPUS).tokens?.input, 100, "grouped by model, the tokens of that model only");
});

test("a run without tokens is unknown: the report says for how many runs they are known, and a row where none is says only that", () => {
  const report = spend.querySpend({ ...NOVEMBER, groupBy: "bot" }, FLEET, []);
  assert.equal(report.runRecords.tokens.known, 4, "the run of the reader bot has none");
  assert.equal(report.runRecords.runs, 5);
  const reader = rowOf(report, "reader").tokens;
  assert.deepEqual([reader?.known, reader?.input, reader?.splitUsd], [0, 0, 0]);
  const text = spend.formatSpendReport(report);
  assert.match(text, /\n {2}reader: \$0\.400 \(1 runs\)\n {4}tokens: not recorded\n/);
  assert.match(text, /known for 4 of 5 runs/);
  // The unknown run is in no share.
  const alfred = rowOf(spend.querySpend({ ...NOVEMBER, groupBy: "bot" }, [...FLEET, run("old", { costUsd: 5 })], []), "alfred").tokens;
  near(alfred?.splitUsd ?? 0, 1.51);
  assert.equal(alfred?.known, 2);
  // A record whose tokens are empty while its cost is above zero is unknown too; with no cost it is a known zero.
  const emptyRuns = [run("e1", { costUsd: 0.5, modelTokens: {} }), run("e2", { costUsd: 0, modelTokens: {} })];
  assert.equal(spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, emptyRuns, []).runRecords.tokens.known, 1);
});

test("grouped by role, a subagent's tokens come off its parent's per model and class and never below zero", () => {
  const report = spend.querySpend({ ...NOVEMBER, groupBy: "role" }, FLEET, []);
  const main = rowOf(report, "(main thread)").tokens;
  const researcher = rowOf(report, "researcher").tokens;
  assert.deepEqual([researcher?.input, researcher?.cacheRead], [2000, 5000]);
  assert.equal(main?.input, 1000 + 100 + 200 + 500, "the subagent's Haiku input is off the parent's");
  near(rowOf(report, "(main thread)").usd + rowOf(report, "researcher").usd, report.runRecords.totalUsd);

  // A subagent that reports more than its parent's record says.
  const greedy = [
    run("p", { costUsd: 0.1, modelCostUsd: { [HAIKU]: 0.1 }, modelTokens: { [HAIKU]: tok(100, 10, 100, 0, 0, 5) } }),
    run("s", { kind: "subagent", parentRunId: "p", role: "scout", costUsd: 0.3, modelTokens: { [HAIKU]: tok(900, 90, 900, 9, 3, 50) } }),
  ];
  const clipped = spend.querySpend({ ...NOVEMBER, groupBy: "role" }, greedy, []);
  const parent = rowOf(clipped, "(main thread)");
  assert.equal(parent.usd, 0);
  assert.deepEqual([parent.tokens?.input, parent.tokens?.output, parent.tokens?.cacheRead, parent.tokens?.cacheWrite, parent.tokens?.webSearches, parent.tokens?.thinking], [0, 0, 0, 0, 0, 0]);
  for (const r of clipped.runRecords.rows) for (const v of [r.usd, r.tokens?.input, r.tokens?.splitUsd, ...Object.values(r.tokens?.share ?? {})]) assert.ok((v ?? 0) >= 0, `${r.key} has a negative number`);
});

test("the dollar totals of the groupings that existed do not change when tokens are present", () => {
  const without = FLEET.map(({ modelTokens: _tokens, ...rest }) => rest as RunRecord);
  for (const groupBy of ["day", "kind", "model", "role", "task", "server"] as const) {
    const a = spend.querySpend({ ...NOVEMBER, groupBy }, FLEET, FLEET_EXTERNAL);
    const b = spend.querySpend({ ...NOVEMBER, groupBy }, without, FLEET_EXTERNAL);
    assert.deepEqual(rowsOf(a.runRecords.rows), rowsOf(b.runRecords.rows), groupBy);
    assert.deepEqual([a.runRecords.totalUsd, a.external.totalUsd], [b.runRecords.totalUsd, b.external.totalUsd], groupBy);
  }
});

test("short counts read 812, 34.1k and 1.2M", async () => {
  const { shortCount } = await import("./agent/cost.ts");
  assert.deepEqual([0, 812, 999, 1000, 34100, 999949, 999950, 1_200_000, 2_500_000_000].map(shortCount), ["0", "812", "999", "1.0k", "34.1k", "999.9k", "1.0M", "1.2M", "2.5B"]);
});

test("the tool's description and the report say what the classes of tokens mean, and the tool takes the new groupings", () => {
  const def = alfredToolDefinitions({} as Outbound, undefined, undefined, undefined, false, true).find((d) => d.name === "spend_query");
  assert.ok(def);
  for (const phrase of ["the same context read again on the next step", "new context stored", "not cached", "bot (alfred", "run (the 20 most expensive"]) assert.ok(def.description.includes(phrase), phrase);
  assert.ok(spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, RUNS, [])).includes("cache read: the same context read again on the next step"));
  assert.deepEqual([...spend.SPEND_GROUPS].slice(-2), ["bot", "run"]);
});

test("a priced call of a subagent is grouped under its role, and a line without a role under the main thread", () => {
  const external = [entry("chat1", "img", "generate", 0.04, at(11, 25)), { ...entry("sub1", "img", "generate", 0.07, at(11, 25)), role: "researcher" }];
  const byRole = spend.querySpend({ ...NOVEMBER, groupBy: "role" }, RUNS, external);
  assert.deepEqual(rowsOf(byRole.external.rows), { "(main thread)": 0.04, researcher: 0.07 });
  assert.equal(Math.round(byRole.external.totalUsd * 1e6) / 1e6, 0.11);
});

test("a line with a role reads back with it, and a line from before the field reads without it", () => {
  const file = path.join(tmp, "role", "external-spend.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = entry("r1", "img", "generate", 0.04, at(11, 25));
  fs.writeFileSync(file, `${JSON.stringify(old)}\n${JSON.stringify({ ...old, role: "researcher" })}\n`);
  const [before, after] = spend.readExternalSpend(file);
  assert.equal(before?.role, undefined);
  assert.equal(after?.role, "researcher");
});

test("a day is a local day, and a period with nothing in it is zero", () => {
  const one = spend.querySpend({ from: "2026-11-26", to: "2026-11-26", groupBy: "day" }, RUNS, EXTERNAL);
  assert.equal(Math.round(one.runRecords.totalUsd * 1e6) / 1e6, 0.7);
  assert.equal(Math.round(one.external.totalUsd * 1e6) / 1e6, 0.05);
  const none = spend.querySpend({ from: "2026-12-01", to: "2026-12-31", groupBy: "kind" }, RUNS, EXTERNAL);
  assert.deepEqual([none.runRecords.totalUsd, none.external.totalUsd, none.runRecords.rows, none.external.rows], [0, 0, [], []]);
});

test("the report names the two figures apart and says which is which", () => {
  const text = spend.formatSpendReport(spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, RUNS, EXTERNAL));
  assert.match(text, /Run records \(Anthropic usage, what the daily and monthly caps count[^)]*\): \$1\.70 over 3 runs/);
  assert.match(text, /External tools \(the owner's price estimates per call, not in the caps\): \$0\.090 over 3 calls/);
  assert.match(text, /\n {2}chat: \$1\.00 \(1 runs\)/);
});

test("a period is a day, a month or two dates, and a request that does not fit says so", () => {
  const now = new Date(2026, 10, 27, 9);
  assert.deepEqual(spend.spendPeriod({}, now), { from: "2026-11-27", to: "2026-11-27" });
  assert.deepEqual(spend.spendPeriod({ period: "day", date: "2026-11-03" }, now), { from: "2026-11-03", to: "2026-11-03" });
  assert.deepEqual(spend.spendPeriod({ period: "month" }, now), { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(spend.spendPeriod({ period: "month", date: "2028-02" }, now), { from: "2028-02-01", to: "2028-02-29" });
  assert.deepEqual(spend.spendPeriod({ from: "2026-11-01", to: "2026-11-10", period: "day" }, now), { from: "2026-11-01", to: "2026-11-10" });
  for (const bad of [{ from: "2026-11-01" }, { from: "2026-11-10", to: "2026-11-01" }, { from: "x", to: "y" }, { date: "2026-02-30" }, { period: "month" as const, date: "2026-13" }]) {
    assert.equal(typeof spend.spendPeriod(bad, now), "string", JSON.stringify(bad));
  }
});

test("an entry is appended as a line with the fixed fields, and one cut short is skipped on reading", () => {
  const file = path.join(tmp, "log", "external-spend.jsonl");
  assert.deepEqual(spend.readExternalSpend(file), [], "no file is no spend");
  spend.appendExternalSpend(entry("r1", "img", "generate", 0.04, at(11, 25)), file);
  fs.appendFileSync(file, '{"at":"2026-11-2\n');
  spend.appendExternalSpend(entry("r2", "img", "generate", 0.06, at(11, 26)), file);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.deepEqual(Object.keys(JSON.parse(lines[0] ?? "")), ["at", "runId", "server", "tool", "units", "usd", "estimated"]);
  assert.deepEqual(spend.readExternalSpend(file).map((e) => e.runId), ["r1", "r2"]);
  assert.ok(Math.abs(spend.externalSpendOfMonth("2026-11", file) - 0.1) < 1e-12);
  assert.equal(spend.externalSpendOfMonth("2026-12", file), 0);
});

test("a run's calls of a tool are limited by reserve, and a failed call is given back", () => {
  assert.equal(spend.reserveCall("limit-run", "ext__t", 2), true);
  assert.equal(spend.reserveCall("limit-run", "ext__t", 2), true);
  assert.equal(spend.reserveCall("limit-run", "ext__t", 2), false);
  assert.equal(spend.reserveCall("other-run", "ext__t", 2), true, "another run has its own count");
  assert.equal(spend.reserveCall("limit-run", "ext__u", 2), true, "and another tool its own");
  spend.releaseCall("limit-run", "ext__t");
  assert.equal(spend.reserveCall("limit-run", "ext__t", 2), true);
});

const out = {} as Outbound;
interface Result {
  content: { text: string }[];
  isError?: boolean;
}

function spendQuery() {
  const def = alfredToolDefinitions(out, undefined, undefined, undefined, false, true).find((d) => d.name === "spend_query");
  assert.ok(def, "a chat run has spend_query");
  return def.handler as unknown as (args: Record<string, unknown>, extra: unknown) => Promise<Result>;
}

test("spend_query reads the run log and the external log and answers with the two figures apart", async () => {
  fs.mkdirSync(path.dirname(RUNS_LOG), { recursive: true });
  fs.writeFileSync(RUNS_LOG, `${RUNS.map((r) => JSON.stringify(r)).join("\n")}\n`);
  fs.writeFileSync(spend.EXTERNAL_SPEND_LOG, `${EXTERNAL.map((e) => JSON.stringify(e)).join("\n")}\n`);

  const month = await spendQuery()({ period: "month", date: "2026-11", group_by: "server" }, {});
  assert.equal(month.isError, undefined);
  const text = month.content.map((c) => c.text).join("\n");
  assert.match(text, /Run records .*\$1\.70 over 3 runs/);
  assert.match(text, /External tools .*\$0\.090 over 3 calls/);
  assert.match(text, /img: \$0\.080 \(2 calls\)/);
  assert.match(text, /xapi: \$0\.010 \(1 calls\)/);

  const range = await spendQuery()({ from: "2026-11-26", to: "2026-11-26", group_by: "kind" }, {});
  assert.match(range.content.map((c) => c.text).join("\n"), /\$0\.700 over 2 runs/);
});

test("spend_query refuses a period that does not fit, and is only in the tools of a chat run", async () => {
  const bad = await spendQuery()({ from: "2026-11-30", to: "2026-11-01", group_by: "day" }, {});
  assert.equal(bad.isError, true);
  assert.match(bad.content[0]?.text ?? "", /from is after to/);
  assert.ok(!alfredToolDefinitions(out).some((d) => d.name === "spend_query"), "a run that is not a chat run does not get it");
  assert.ok(!alfredToolDefinitions(out, undefined, undefined, undefined, true).some((d) => d.name === "spend_query"), "nor does a revision run");
});

test("an ask run is a row of its own under the asked bot, and leaves its caller's cost as it is", () => {
  const caller = run("alfred-chat", { costUsd: 1, model: "claude-opus-5-5", startedAt: at(11, 26) });
  const ask = run("ask1", { kind: "ask", botId: "x", parentRunId: "alfred-chat", askedBy: "alfred", costUsd: 0.2, model: "claude-haiku-5-5", startedAt: at(11, 26) });
  // A chat run of its own that has a parent and no task is still a chat run.
  const lookalike = run("chat2", { parentRunId: "alfred-chat", costUsd: 0.1, startedAt: at(11, 26) });
  const runs = [caller, ask, lookalike];

  const byKind = spend.querySpend({ ...NOVEMBER, groupBy: "kind" }, runs, []);
  assert.deepEqual(rowsOf(byKind.runRecords.rows), { chat: 1.1, ask: 0.2 });
  const byBot = spend.querySpend({ ...NOVEMBER, groupBy: "bot" }, runs, []);
  assert.deepEqual(rowsOf(byBot.runRecords.rows), { alfred: 1.1, x: 0.2 });
  const byRun = spend.querySpend({ ...NOVEMBER, groupBy: "run" }, runs, []);
  assert.deepEqual(rowsOf(byRun.runRecords.rows), { "alfred-chat": 1, ask1: 0.2, chat2: 0.1 });
  assert.deepEqual(byRun.runRecords.rows.find((r) => r.key === "ask1")?.run, { id: "ask1", day: "2026-11-26", kind: "ask", bot: "x", model: "claude-haiku-5-5" });
  assert.equal(Math.round(byRun.runRecords.totalUsd * 1e6) / 1e6, 1.3, "the ask run is counted once, as its own run");
});
