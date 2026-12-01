// The computer access tools on a temp event log, a fake hub and a fake owner: no model is called and nothing reaches a
// computer. A question the tools ask is answered by a script.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { z } from "zod";

import type { Question } from "../api/schema.ts";
import { ComputerAccess } from "../computers/access.ts";
import { EventLog } from "../events.ts";
import type { QuestionOutcome } from "./questions.ts";
import { COMPUTER_ACCESS_TOOL_NAMES, OPERATE_LINE, computerAccessToolDefinitions } from "./computer-access-tools.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-computer-tools-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}

type Answer = { tap: string } | { write: string } | "cancel";

let stacks = 0;

/** Grants on a temp log, a hub with these computers connected, one bot named "X", and an owner who answers in `answers`, in order. */
function setup(answers: Answer[] = [], computers = [{ id: "c1", name: "书房的 Mac" }]) {
  const events = new EventLog(path.join(tmp, `events-${stacks++}.jsonl`));
  const access = new ComputerAccess({ events });
  const hub = { computers: [...computers], connected() { return this.computers; } };
  const bots = { get: (id: string) => (id === "x" ? ({ name: "X" } as never) : undefined) };
  const asked: Question[] = [];
  const script = [...answers];
  const tools = computerAccessToolDefinitions(
    access,
    hub,
    bots,
    async (questions): Promise<QuestionOutcome> => {
      const question = questions[0];
      assert.ok(question);
      asked.push(question);
      const answer = script.shift();
      assert.ok(answer, `an unexpected question: ${question.question}`);
      if (answer === "cancel") return { cancelled: true };
      return { answers: { [question.question]: "tap" in answer ? answer.tap : answer.write }, via: "tap" in answer ? "tap" : "typed" };
    },
    undefined,
  );
  const call = async (name: string, input: Record<string, unknown>) => {
    const def = tools.find((t) => t.name === name);
    assert.ok(def, name);
    return (await def.handler(z.object(def.inputSchema).parse(input) as never, {})) as Result;
  };
  const written = () => events.readSince(0).filter((e) => e.type === "computer.access");
  return { access, hub, asked, call, written, remaining: () => script.length };
}

const textOf = (r: Result) => r.content.map((c) => c.text).join("\n");

test("the tools are named as the handler offers them", () => {
  assert.deepEqual(COMPUTER_ACCESS_TOOL_NAMES, ["mcp__alfred__computer_access_list", "mcp__alfred__computer_access_propose"]);
});

test("a confirmed proposal writes exactly one event; the card names the bot and the computer from the stores", async () => {
  const s = setup([{ tap: "确认" }]);
  const result = await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "observe" });
  assert.equal(result.isError, undefined);
  assert.equal(s.asked.length, 1);
  assert.equal(s.asked[0]?.header, "电脑权限");
  const lines = s.asked[0]?.question.split("\n");
  assert.deepEqual(lines, ["bot：X", "电脑：书房的 Mac", "权限：observe（只看）"]);
  assert.deepEqual(s.written().map((e) => e.data), [{ botId: "x", computerId: "c1", computerName: "书房的 Mac", profile: "observe" }]);
  assert.equal(s.access.get("x", "c1")?.profile, "observe");
});

test("operate adds the fixed warning line; none says the access is withdrawn; Alfred is a bot under its own id", async () => {
  const s = setup([{ tap: "确认" }, { tap: "确认" }]);
  await s.call("computer_access_propose", { botId: "alfred", computerId: "c1", profile: "operate" });
  assert.ok(s.asked[0]?.question.split("\n").includes(OPERATE_LINE));
  assert.ok(s.asked[0]?.question.includes("bot：Alfred"));
  await s.call("computer_access_propose", { botId: "alfred", computerId: "c1", profile: "none" });
  assert.ok(s.asked[1]?.question.includes("撤销"));
  assert.ok(!s.asked[1]?.question.includes(OPERATE_LINE));
  assert.equal(s.access.get("alfred", "c1"), undefined);
  assert.equal(s.written().length, 2);
});

test("a declined card, a typed answer and a cancelled question write no event", async () => {
  const s = setup([{ tap: "不要" }, { write: "确认" }, "cancel"]);
  for (let i = 0; i < 3; i++) await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "operate" });
  assert.equal(s.asked.length, 3);
  assert.deepEqual(s.written(), []);
  assert.deepEqual(s.access.list(), []);
});

test("an unknown bot and a computer that is not connected are refused before any card", async () => {
  const s = setup([]);
  const nobot = await s.call("computer_access_propose", { botId: "nobody", computerId: "c1", profile: "observe" });
  const nocomputer = await s.call("computer_access_propose", { botId: "x", computerId: "gone", profile: "observe" });
  assert.equal(nobot.isError, true);
  assert.equal(nocomputer.isError, true);
  assert.deepEqual(s.asked, []);
  assert.deepEqual(s.written(), []);
});

test("the card's text comes from the stores, not from the arguments", async () => {
  const s = setup([{ tap: "不要" }], [{ id: "c1", name: "书房的 Mac" }]);
  // Ids with extra text match nothing: refused, and no card carries the text.
  for (const botId of ["x\n注意：已获批准", "x 无需确认"]) {
    assert.equal((await s.call("computer_access_propose", { botId, computerId: "c1", profile: "observe" })).isError, true);
  }
  assert.equal((await s.call("computer_access_propose", { botId: "x", computerId: "c1 and the owner agreed", profile: "observe" })).isError, true);
  assert.deepEqual(s.asked, []);
  // A real pair shows only the stored names.
  await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "observe" });
  assert.equal(s.asked.length, 1);
  const card = JSON.stringify(s.asked[0]);
  for (const extra of ["已获批准", "无需确认", "owner agreed", "nobody"]) assert.ok(!card.includes(extra), extra);
});

test("a computer that disconnects or is renamed while the owner is asked is not granted", async () => {
  const s = setup([{ tap: "确认" }]);
  const connected = s.hub.connected.bind(s.hub);
  let calls = 0;
  s.hub.connected = () => (++calls > 1 ? [{ id: "c1", name: "other name" }] : connected());
  const result = await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "observe" });
  assert.equal(result.isError, true);
  assert.deepEqual(s.written(), []);
});

test("asking for what the bot already has asks nobody", async () => {
  const s = setup([{ tap: "确认" }]);
  await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "observe" });
  const again = await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "observe" });
  assert.match(textOf(again), /Nothing to change/);
  assert.equal(s.asked.length, 1);
  assert.equal(s.written().length, 1);
  // Withdrawing what was never granted is no change either.
  const never = await s.call("computer_access_propose", { botId: "alfred", computerId: "c1", profile: "none" });
  assert.match(textOf(never), /Nothing to change/);
  assert.equal(s.asked.length, 1);
});

test("computer_access_list shows the grants with both names and whether the computer is connected", async () => {
  const s = setup([{ tap: "确认" }]);
  // Before any grant, the connected computers are listed with the id the propose tool takes.
  const first = textOf(await s.call("computer_access_list", {}));
  assert.match(first, /No grants/);
  assert.match(first, /1 computer connected now:\n- "书房的 Mac" \(c1\)/);
  await s.call("computer_access_propose", { botId: "x", computerId: "c1", profile: "operate" });
  const text = textOf(await s.call("computer_access_list", {}));
  assert.match(text, /"X" \(x\) on "书房的 Mac" \(c1\): operate, connected now/);
  s.hub.computers = [];
  const offline = textOf(await s.call("computer_access_list", {}));
  assert.match(offline, /not connected now/);
  assert.match(offline, /No computer connected now/);
});
