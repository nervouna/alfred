// `node src/cli.ts replies` prints counts of the replies and nothing of their text.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-replies-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { backgroundFooter } = await import("./agent/handler.ts");
const { replyLines, sinceOf, withoutFooter } = await import("./replies.ts");
type ReplyMessage = Parameters<typeof replyLines>[0]["messages"][number];
type ReplyRun = Parameters<typeof replyLines>[0]["runs"][number];
type RunRecorderLike = Parameters<typeof backgroundFooter>[0][number];

const NOW = new Date("2026-12-06T04:00:00Z");
const SINCE = "2026-11-23";
const chat = (id: string, startedAt: string): ReplyRun => ({ id, kind: "task", startedAt });
const task = (id: string, startedAt: string): ReplyRun => ({ id, kind: "task", taskId: "t-1", startedAt });
const msg = (runId: string, text: string, over: Partial<ReplyMessage> = {}): ReplyMessage => ({ direction: "out", text, runId, ...over });
const outs = (runId: string, ...texts: string[]): ReplyMessage[] => texts.map((text) => msg(runId, text));
const lineStarting = (lines: string[], start: string): string => lines.find((line) => line.startsWith(start)) ?? "";
const totalOf = (lines: string[]): string => lineStarting(lines, "total, Alfred's chat: ");
const chars = (text: string): number => [...text].length;
const DAY = "2026-12-05T02:00:00Z";

test("a reply of three messages is one reply of three messages", () => {
  const lines = replyLines({ messages: outs("r1", "一句。", "二句。", "三句。"), runs: [chat("r1", DAY)], since: SINCE });
  assert.match(totalOf(lines), /^total, Alfred's chat: replies 1; characters a reply median 9, p90 9, max 9; messages a reply median 3, max 3;/);
});

test("a run's footer is taken off its last message, in both forms and with the background lines; a footer-like text in the middle is kept", () => {
  const body = "报告好了，结论见下。";
  // The run footer of replies sent before #475 (kept in the ledger), and the background footer that is still appended.
  const footers = ["\n\n（运行 abc123）", backgroundFooter([{ id: "bg1", record: { role: "researcher", title: "调研" } } as unknown as RunRecorderLike], [{ id: "bg2" } as unknown as RunRecorderLike])];
  assert.ok(footers[1]?.includes("后台运行 bg1") && footers[1]?.includes("来自运行 bg2"), "the background footer is the real one");
  const runs = [chat("f1", DAY), chat("f2", DAY), chat("f3", DAY)];
  const messages = [...outs("f1", body + footers[0]), ...outs("f2", body + footers[1]), ...outs("f3", body + footers[0] + footers[1])];
  assert.match(totalOf(replyLines({ messages, runs, since: SINCE })), /characters a reply median 10, p90 10, max 10;/, "the footers add no characters");
  assert.equal(withoutFooter(body + footers[0] + footers[1]), body);

  const middle = "工作台：https://example.com/x\n\n这一段在中间，不是页脚。";
  assert.equal(withoutFooter(middle), middle, "a footer-like paragraph that is not last stays");
  const kept = replyLines({ messages: outs("m1", middle), runs: [chat("m1", DAY)], since: SINCE });
  assert.match(totalOf(kept), new RegExp(`characters a reply median ${chars(middle)}, p90 ${chars(middle)}, max ${chars(middle)};`));
});

test("a message with an error, an inbound message, a bot's run, a scan run and a run that is not in the run log are left out", () => {
  const runs = [chat("ok", DAY), chat("err", DAY), { id: "scan", kind: "scan", startedAt: DAY } as ReplyRun, { id: "sub", kind: "subagent", startedAt: DAY } as ReplyRun, { id: "bot", kind: "task", botId: "tax", startedAt: DAY } as ReplyRun];
  const messages: ReplyMessage[] = [
    msg("ok", "好的。"),
    msg("ok", "出错了。", { error: "boom" }),
    msg("err", "只有错误", { error: "boom" }),
    msg("bot", "机器人的话"),
    msg("scan", "扫描的话"),
    msg("sub", "子运行的话"),
    msg("missing", "没有运行记录"),
    { direction: "in", text: "用户的话", runId: "ok" },
    { direction: "in", text: "用户的话", runId: "bot" },
  ];
  const lines = replyLines({ messages, runs, since: SINCE });
  assert.match(totalOf(lines), /^total, Alfred's chat: replies 1; characters a reply median 3, p90 3, max 3; messages a reply median 1, max 1;/);
  assert.equal(lineStarting(lines, "scheduled tasks: "), "scheduled tasks: replies 0; characters a reply median -, p90 -, max -; messages a reply median -, max -; characters a message median -, p90 -, max -; replies over 300 characters 0; replies of more than 3 messages 0; messages over 100 characters 0; messages with a line break 0; messages with a list 0");
});

test("a scheduled task's reply is on the task line and not in the chat lines", () => {
  const lines = replyLines({ messages: [...outs("c1", "聊天。"), ...outs("t1", "任务结论。", "第二条。")], runs: [chat("c1", DAY), task("t1", DAY)], since: SINCE });
  assert.match(totalOf(lines), /^total, Alfred's chat: replies 1;/);
  assert.match(lineStarting(lines, "scheduled tasks: "), /^scheduled tasks: replies 1; .*messages a reply median 2, max 2;/);
});

test("the day is the local day the run started", () => {
  // 2026-12-02 17:00 UTC is 2026-12-03 01:00 in Asia/Taipei; 15:00 UTC is still 12-02 there.
  const lines = replyLines({ messages: [...outs("late", "晚。"), ...outs("early", "早。")], runs: [chat("late", "2026-12-02T17:00:00Z"), chat("early", "2026-12-02T15:00:00Z")], since: SINCE });
  assert.equal(lineStarting(lines, "2026-12-03: "), "2026-12-03: replies 1; characters a reply median 2, p90 2, max 2; messages a reply median 1, max 1; characters a message median 2, p90 2, max 2; replies over 300 characters 0; replies of more than 3 messages 0; messages over 100 characters 0; messages with a line break 0; messages with a list 0");
  assert.match(lineStarting(lines, "2026-12-02: "), /^2026-12-02: replies 1;/);
});

test("--since keeps the runs that started on or after that local day; without it, the last 14 days", () => {
  assert.equal(sinceOf([], NOW), "2026-11-23", "today and the 13 days before it");
  assert.equal(sinceOf(["--since", "2026-12-01"], NOW), "2026-12-01");
  for (const bad of [["--since", "2026-02-30"], ["--since", "12/01"], ["--since"], ["extra"]]) assert.throws(() => sinceOf(bad, NOW), /usage: replies/, bad.join(" "));
  const runs = [chat("old", "2026-11-30T02:00:00Z"), chat("new", "2026-12-01T02:00:00Z")];
  const messages = [...outs("old", "旧的。"), ...outs("new", "新的。")];
  assert.match(totalOf(replyLines({ messages, runs, since: "2026-12-01" })), /^total, Alfred's chat: replies 1;/);
  assert.deepEqual(replyLines({ messages, runs, since: "2026-12-02" }), ["no replies since 2026-12-02"]);
});

test("the median and p90 are of the sorted values at round(p x (n - 1)), and an over-300 reply counts", () => {
  // Ten replies of 1 to 10 characters: the median is sorted[5] = 6, the p90 sorted[8] = 9.
  const runs = Array.from({ length: 10 }, (_, i) => chat(`n${i + 1}`, DAY));
  const messages = Array.from({ length: 10 }, (_, i) => msg(`n${i + 1}`, "字".repeat(i + 1)));
  const lines = replyLines({ messages, runs, since: SINCE });
  assert.match(totalOf(lines), /^total, Alfred's chat: replies 10; characters a reply median 6, p90 9, max 10; messages a reply median 1, max 1; characters a message median 6, p90 9, max 10; replies over 300 characters 0;/);

  const long = replyLines({ messages: outs("long", "长".repeat(301)), runs: [chat("long", DAY)], since: SINCE });
  assert.match(totalOf(long), /replies over 300 characters 1; replies of more than 3 messages 0; messages over 100 characters 1;/);
});

test("characters are code points, and lines and lists in a message are counted", () => {
  const astral = "😀".repeat(3);
  assert.equal(chars(astral), 3);
  const messages = outs("shape", "- 第一\n- 第二", "1. 步骤", "正常一句。", "a\n b", "• x", "2、三", "3) z", "中间有 - 不算列表", astral);
  const lines = replyLines({ messages, runs: [chat("shape", DAY)], since: SINCE });
  const total = totalOf(lines);
  assert.match(total, /replies of more than 3 messages 1;/);
  assert.match(total, /messages with a line break 2;/, "two of them hold a line break");
  assert.match(total, /messages with a list 5$/, "a dash, a numbered step, a bullet, a 、 and a ) line");
  assert.match(total, /characters a message median 4, p90 9, max 10;/);
});

test("the output holds no text of any message, no run id and no title", () => {
  const PLANT = "PLANTED-回复原话-7c1";
  const lines = replyLines({
    messages: [...outs("plant-run", PLANT), ...outs("task-run", PLANT + "任务")],
    runs: [chat("plant-run", DAY), task("task-run", DAY)],
    since: SINCE,
  });
  const text = lines.join("\n");
  assert.ok(!text.includes("PLANTED"), text);
  assert.ok(!text.includes("plant-run") && !text.includes("task-run"), text);
});

test("with no replies, a line says so", () => {
  assert.deepEqual(replyLines({ messages: [msg("gone", "没有运行记录")], runs: [], since: SINCE }), ["no replies since 2026-11-23"]);
});
