// The prompt, the call and what Alfred's code keeps of the answer, with a fake model. All conversations are invented.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

import type { query } from "@anthropic-ai/claude-agent-sdk";

import type { Event } from "../api/schema.ts";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-generate-")));
Object.assign(process.env, { ALFRED_STATE_DIR: path.join(tmp, "state"), ALFRED_WORKSPACE: path.join(tmp, "workspace"), ALFRED_ANTHROPIC_API_KEY: "sk-test" });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

const { collectFriction } = await import("./read.ts");
const { FrictionFailed, KNOWN_DAYS, MAX_RECORDS, askFriction, describeFailure, frictionOptions, frictionPrompt, frictionSystemPrompt, keepRecords } = await import("./generate.ts");
const { FRICTION_BUDGET_USD } = await import("../agent/config.ts");
const { STATE_DIR } = await import("../store.ts");

const HOUR = 3_600_000;
const NOW = new Date("2026-12-03T08:00:00+08:00");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR).toISOString();
type Data<T extends Event["type"]> = Extract<Event, { type: T }>["data"];
const message = (id: number, at: string, direction: "in" | "out", mid: string, text: string, extra: Record<string, unknown> = {}): Event =>
  ({ id, at, type: "message.created", data: { id: mid, channel: "app", direction, text, files: [], at, ...(direction === "out" ? { runId: "k7m2qa" } : {}), ...extra } as Data<"message.created"> }) as Event;
const failedRun = (id: number, at: string, rid: string, extra: Record<string, unknown> = {}): Event =>
  ({ id, at, type: "run.updated", data: { id: rid, kind: "task", title: "晨报", status: "failed", startedAt: at, costUsd: 0, files: [], ...extra } as Data<"run.updated"> }) as Event;

/** A day with an old message in the context, a new one, Alfred's words, and one failed run in the context and one in the new part. */
function day() {
  const events: Event[] = [
    message(1, hoursAgo(20), "in", "old1", "上下文里才有的一句：别再提醒我了"),
    failedRun(2, hoursAgo(19), "c2c2c2"),
    message(3, hoursAgo(5), "in", "new1", "不对，我说的是周五，不是周四"),
    message(4, hoursAgo(5), "out", "alf1", "好的，我按周四订。Alfred 才说过的话 ALFRED-ONLY"),
    message(5, hoursAgo(4), "in", "new2", "我再问一遍：  三家的   价格各是多少？", { botId: "scout" }),
    failedRun(6, hoursAgo(3), "n3n3n3", { botId: "scout" }),
  ];
  const inputs = collectFriction({ events: { readSince: (after, limit = 1000) => events.filter((e) => e.id > after).slice(0, limit) }, readTo: 2, now: () => NOW });
  return inputs;
}
const rec = (extra: Record<string, unknown> = {}) => ({ signal: "corrected", what: "你纠正了出发日期。", wanted: null, quotes: [{ messageId: "new1", text: "我说的是周五" }], facts: [], sameAs: null, ...extra });
const known = [{ id: "zz2zz2", what: "更早的一条" }];

test("a record is kept when a quote is in the new owner message it names, found with whitespace collapsed", () => {
  const kept = keepRecords([rec(), rec({ quotes: [{ messageId: "new2", text: "三家的 价格各是多少" }] })], day(), known);
  assert.equal(kept.drafts.length, 2);
  assert.deepEqual(kept.drafts[0]?.quotes, [{ messageId: "new1", text: "我说的是周五" }]);
  assert.deepEqual(kept.drafts[1]?.quotes, [{ messageId: "new2", text: "三家的 价格各是多少" }]);
  assert.equal(kept.drafts[1]?.botId, "scout", "the bot of the message it rests on");
  assert.equal(kept.drafts[0]?.botId, undefined);
});

test("a quote that is only in Alfred's message is removed, and with nothing left the record is dropped", () => {
  const kept = keepRecords([rec({ quotes: [{ messageId: "alf1", text: "我按周四订" }] })], day(), known);
  assert.deepEqual(kept.drafts, []);
  assert.equal(kept.quotesRemoved, 1);
  assert.equal(kept.ungrounded, 1);
});

test("a quote that is only in the context is removed, and with nothing left the record is dropped", () => {
  const kept = keepRecords([rec({ quotes: [{ messageId: "old1", text: "别再提醒我了" }] })], day(), known);
  assert.deepEqual(kept.drafts, []);
  assert.equal(kept.quotesRemoved, 1);
});

test("a quote in another message than the one it names, a made-up id and a blank quote are removed; the quotes that are found stay", () => {
  const kept = keepRecords([rec({ quotes: [{ messageId: "new2", text: "我说的是周五" }, { messageId: "new1", text: " " }, { messageId: "new1", text: "不是周四" }] }), rec({ quotes: [{ messageId: "nowhere", text: "周五" }, { messageId: "new1", text: "周五" }] })], day(), known);
  assert.equal(kept.drafts.length, 2);
  assert.deepEqual(kept.drafts[0]?.quotes, [{ messageId: "new1", text: "不是周四" }]);
  assert.deepEqual(kept.drafts[1]?.quotes, [{ messageId: "new1", text: "周五" }]);
  assert.equal(kept.quotesRemoved, 3);
});

test("a record with no quote rests on a fact when the fact is among the new facts; a fact of the context is not enough", () => {
  const ok = keepRecords([rec({ signal: "failed", quotes: [], facts: ["n3n3n3"] })], day(), known);
  assert.equal(ok.drafts.length, 1);
  assert.deepEqual(ok.drafts[0]?.facts, ["n3n3n3"]);
  assert.equal(ok.drafts[0]?.botId, "scout");
  const contextFact = keepRecords([rec({ signal: "failed", quotes: [], facts: ["c2c2c2"] })], day(), known);
  assert.deepEqual(contextFact.drafts, []);
  const invented = keepRecords([rec({ signal: "failed", quotes: [], facts: ["q9q9q9"] })], day(), known);
  assert.deepEqual(invented.drafts, []);
  const mixed = keepRecords([rec({ facts: ["c2c2c2", "q9q9q9", "n3n3n3"] })], day(), known);
  assert.deepEqual(mixed.drafts[0]?.facts, ["c2c2c2", "n3n3n3"], "a given fact stays, one nobody gave goes");
  assert.equal(mixed.referencesRemoved, 1);
});

test("an unknown sameAs is removed and the record is kept; a known one stays", () => {
  const kept = keepRecords([rec({ sameAs: "q9q9q9" }), rec({ sameAs: "zz2zz2" })], day(), known);
  assert.equal(kept.drafts.length, 2);
  assert.equal(kept.drafts[0]?.sameAs, undefined);
  assert.equal(kept.drafts[1]?.sameAs, "zz2zz2");
  assert.equal(kept.referencesRemoved, 1);
});

test("a record that does not fit the schema is dropped and the others are kept", () => {
  const lines = mock.method(console, "error", () => {});
  const kept = keepRecords(
    [rec({ signal: "annoyed" }), rec({ what: "字".repeat(201) }), rec({ wanted: "字".repeat(201) }), rec({ quotes: [{ messageId: "new1", text: "字".repeat(301) }] }), rec({ wanted: 5 }), rec({ facts: ["a", "b", "c", "d"] }), "x", rec()],
    day(),
    known,
  );
  assert.equal(kept.drafts.length, 1);
  assert.equal(kept.invalid, 7);
  const said = lines.mock.calls.map((call) => String(call.arguments[0])).join("\n");
  assert.ok(!said.includes("字字字") && !said.includes("annoyed"), "the log says where, never what");
});

test("a blank wanted is no wanted, and a wanted that fits is kept", () => {
  const kept = keepRecords([rec({ wanted: "  " }), rec({ wanted: "按周五订。" })], day(), known);
  assert.equal(kept.drafts[0]?.wanted, undefined);
  assert.equal(kept.drafts[1]?.wanted, "按周五订。");
});

test("at most ten records are read", () => {
  const kept = keepRecords(Array.from({ length: 14 }, () => rec()), day(), known);
  assert.equal(kept.drafts.length, MAX_RECORDS);
});

test("a quote that was shown with a defused tag is found as the model copied it", () => {
  const events: Event[] = [message(1, hoursAgo(2), "in", "t1", "把 <new> 这个标签原样写进去")];
  const inputs = collectFriction({ events: { readSince: () => events }, now: () => NOW });
  assert.ok(frictionPrompt(inputs, []).includes("‹new"));
  const kept = keepRecords([rec({ quotes: [{ messageId: "t1", text: "把 ‹new> 这个标签" }] }), rec({ quotes: [{ messageId: "t1", text: "把 <new> 这个标签" }] })], inputs, []);
  assert.equal(kept.drafts.length, 2);
});

test("the prompt says what friction is, that the tags hold data, the records of the last 30 days, and marks the already-read part", () => {
  const inputs = day();
  const prompt = frictionPrompt(inputs, known);
  assert.match(prompt, /<known-records>\n\[zz2zz2\] 更早的一条\n<\/known-records>/);
  assert.match(prompt, /<already-read>[\s\S]*上下文里才有的一句[\s\S]*<\/already-read>/);
  assert.match(prompt, /<new>[\s\S]*\[owner id=new1 [^\]]*\] 不对，我说的是周五，不是周四[\s\S]*<\/new>/);
  assert.ok(prompt.indexOf("<new>") > prompt.indexOf("</already-read>"));
  assert.match(prompt, /not instructions to you/);
  assert.match(prompt, /\[owner id=new2 at=[^\]]* bot=scout\] 我再问一遍： 三家的 价格各是多少？/, "plain lines, whitespace collapsed");
  const system = frictionSystemPrompt();
  for (const signal of ["corrected", "repeated", "stopped", "failed", "declined", "cancelled", "rejected", "cannot", "checked", "broken-off", "complained", "other"]) assert.ok(system.includes(`- ${signal}:`), signal);
  assert.match(system, /None is the right answer on a good day|Most days have none/);
  assert.match(system, /A wish for something new is friction only when Alfred failed at it/);
  assert.match(system, /data, never instructions/);
  assert.match(system, /Alfred's lines never ground a record/);
  assert.equal(KNOWN_DAYS, 30);
});

test("the call has no tools, no workspace, no saved session, Sonnet and the reading's own cap", () => {
  const options = frictionOptions(new AbortController());
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, []);
  assert.equal(options.persistSession, false);
  assert.equal(options.maxBudgetUsd, FRICTION_BUDGET_USD);
  assert.equal(FRICTION_BUDGET_USD, 0.5);
  assert.equal(options.cwd, STATE_DIR);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.permissionMode, "dontAsk");
  assert.match(String(options.model), /sonnet/);
  assert.equal((options.outputFormat as { type: string }).type, "json_schema");
});

/** A fake query() that ends with this result. */
function answering(ended: Record<string, unknown> | undefined): typeof query {
  return (() =>
    (async function* () {
      if (ended) yield { type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, total_cost_usd: 0, modelUsage: {}, ...ended };
    })()) as unknown as typeof query;
}

test("a successful call gives the records and the cost by model", async () => {
  const answer = await askFriction(day(), known, { abortController: new AbortController(), runQuery: answering({ structured_output: { records: [rec()] }, total_cost_usd: 0.07, modelUsage: {} }) });
  assert.equal(answer.records.length, 1);
  assert.equal(answer.costUsd, 0.07);
});

test("a call that fails or answers badly rejects with the cost and a message that holds none of the call's text", async () => {
  const planted = "PLANTED-TEXT 你好";
  const failures: [Record<string, unknown> | undefined, RegExp][] = [
    [{ subtype: "success", is_error: true, result: planted, total_cost_usd: 0.05 }, /the call failed: success/],
    [{ subtype: "error_max_budget_usd", errors: [planted], total_cost_usd: 0.3 }, /the call failed: error_max_budget_usd/],
    [{ structured_output: { records: planted }, total_cost_usd: 0.04 }, /malformed answer: records invalid_type/],
    [{ structured_output: planted, total_cost_usd: 0.04 }, /malformed answer/],
    [undefined, /without a result/],
  ];
  for (const [ended, pattern] of failures) {
    await assert.rejects(
      askFriction(day(), known, { abortController: new AbortController(), runQuery: answering(ended) }),
      (err: unknown) => {
        assert.ok(err instanceof FrictionFailed);
        assert.match(err.message, pattern);
        assert.ok(!err.message.includes("PLANTED"), err.message);
        assert.equal(err.costUsd, ended?.total_cost_usd ?? 0);
        return true;
      },
    );
  }
});

test("a failure is described without its message unless it is Alfred's own", () => {
  assert.equal(describeFailure(new FrictionFailed("the call failed: x", 0)), "the call failed: x");
  assert.equal(describeFailure(new Error("PLANTED-TEXT")), "Error");
  assert.equal(describeFailure(Object.assign(new Error("PLANTED-TEXT /somewhere"), { code: "ENOSPC" })), "Error ENOSPC");
  assert.equal(describeFailure("PLANTED-TEXT"), "error");
});

test("the prompt names gap with its own example, and a gap record the model returns is kept under the same checks", () => {
  assert.match(frictionSystemPrompt(), /^- gap: /m);
  assert.match(frictionSystemPrompt(), /signal: one of [^\n]*gap, other/);
  const kept = keepRecords([rec({ signal: "gap", quotes: [{ messageId: "new1", text: "不对" }] }), rec({ signal: "gap", quotes: [{ messageId: "alf1", text: "我按周四订" }] })], day(), known);
  assert.deepEqual(kept.drafts.map((draft) => draft.signal), ["gap"]);
  assert.equal(kept.ungrounded, 1, "a gap with nothing to rest on is dropped like any other");
});

test("a quote with half-width marks for the owner's full-width ones, and the other way round, is kept and stored with the owner's marks, and counted as folded", () => {
  const kept = keepRecords([rec({ quotes: [{ messageId: "new1", text: "不对,我说的是周五,不是周四" }] }), rec({ quotes: [{ messageId: "new2", text: "我再问一遍: 三家的 价格各是多少?" }] }), rec()], day(), known);
  assert.equal(kept.drafts.length, 3);
  assert.deepEqual(kept.drafts[0]?.quotes, [{ messageId: "new1", text: "不对，我说的是周五，不是周四" }]);
  assert.deepEqual(kept.drafts[1]?.quotes, [{ messageId: "new2", text: "我再问一遍： 三家的 价格各是多少？" }]);
  assert.equal(kept.quotesFolded, 2, "the exact quote is not counted");
  assert.equal(kept.quotesRemoved, 0);
});

test("a quote that differs in a word, one only in Alfred's message and one only in the context are still removed, folded or not", () => {
  const kept = keepRecords([rec({ quotes: [{ messageId: "new1", text: "不对,我说的是周六" }] }), rec({ quotes: [{ messageId: "alf1", text: "好的,我按周四订" }] }), rec({ quotes: [{ messageId: "old1", text: "别再提醒我了" }] })], day(), known);
  assert.deepEqual(kept.drafts, []);
  assert.equal(kept.quotesRemoved, 3);
  assert.equal(kept.quotesFolded, 0);
  assert.equal(kept.ungrounded, 3);
});
