// The confirmation of an external tool's call: the card, what is refused before it, how the answer is read, and who is offered
// such a tool. A fake owner answers the cards; no model is called.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

import type { Question } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";
import type { AskOwner, QuestionOutcome } from "./questions.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-external-confirm-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EXTERNAL_SERVERS_FILE, InvalidExternalServers, externalOffer, externalToolGuard, parseExternalServers, subagentExternalTools } = await import("./external.ts");
const { CARD_MAX_CHARS } = await import("./external-confirm.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { QUESTION_HOOK_TIMEOUT_SECONDS } = await import("./questions.ts");
const { escapeMarkdown, unescapeMarkdown } = await import("./literal-text.ts");
const { botToolOffer } = await import("./bot-tools.ts");

const entry = {
  type: "http",
  url: "https://mcp.example.com/mcp",
  tools: ["create_posts", "search"],
  confirm: { create_posts: ["text", "options"] },
};
const TOOL = "mcp__x__create_posts";

afterEach(() => fs.rmSync(EXTERNAL_SERVERS_FILE, { force: true }));

const servers = (extra: object = {}) => parseExternalServers({ x: { ...entry, ...extra } });
const char = (code: number) => String.fromCodePoint(code);

/** A fake owner that records the cards and answers each with the next script step; a step may also wait for a signal. */
type Step = { tap: string } | { write: string } | "cancel" | "hold";
function fakeOwner(steps: Step[] = []) {
  const asked: Question[] = [];
  const pending: { question: Question; settle: (outcome: QuestionOutcome) => void }[] = [];
  const ask: AskOwner = (questions, signal) => {
    const question = questions[0];
    assert.ok(question && questions.length === 1);
    asked.push(question);
    const step = steps.shift() ?? "hold";
    if (step === "cancel") return Promise.resolve({ cancelled: true });
    if (step === "hold") {
      return new Promise<QuestionOutcome>((resolve) => {
        const settle = (outcome: QuestionOutcome) => resolve(outcome);
        pending.push({ question, settle });
        signal.addEventListener("abort", () => settle({ cancelled: true }), { once: true });
      });
    }
    return Promise.resolve({ answers: { [question.question]: "tap" in step ? step.tap : step.write }, via: "tap" in step ? "tap" : "typed" });
  };
  return { ask, asked, pending };
}

interface Decision {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown> };
}

function call(guard: ReturnType<typeof externalToolGuard>, toolName: string, toolInput: unknown, extra: object = {}, signal: AbortSignal = new AbortController().signal): Promise<Decision> {
  const input = { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: toolInput, tool_use_id: "t", session_id: "s", transcript_path: "", cwd: "", ...extra };
  return guard.hooks[0]!(input as never, "t", { signal }) as Promise<Decision>;
}

const decision = (d: Decision) => d.hookSpecificOutput?.permissionDecision;
const reason = (d: Decision) => d.hookSpecificOutput?.permissionDecisionReason ?? "";

let runs = 0;
const runId = () => `confirm-run-${runs++}`;

test("a tap lets the call through once, with exactly the input that was shown, even when the object given to the hook changes meanwhile", async () => {
  const owner = fakeOwner(["hold"]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  const input: Record<string, unknown> = { text: "你好", options: { poll: ["a", "b"] } };
  const pending = call(guard, TOOL, input);
  assert.equal(owner.asked.length, 1);
  // The agent's object is changed while the card is open.
  input.text = "something else";
  input.extra = true;
  (input.options as { poll: string[] }).poll.push("c");
  owner.pending[0]!.settle({ answers: { [owner.asked[0]!.question]: "确认" }, via: "tap" });
  const result = await pending;
  assert.equal(decision(result), "allow");
  assert.deepEqual(result.hookSpecificOutput?.updatedInput, { text: "你好", options: { poll: ["a", "b"] } });
  const card = owner.asked[0]!;
  assert.equal(card.header, "外部操作");
  assert.deepEqual(card.options.map((o) => o.label), ["确认", "不要"]);
  assert.equal(card.question, escapeMarkdown('x / create_posts\ntext：你好\noptions：{"poll":["a","b"]}'));
  assert.equal(card.question, 'x / create\\_posts\ntext：你好\noptions：{"poll"\\:\\["a","b"\\]}');
});

test("the card lists the server and the tool, then each argument the call carries in the order of the list, with its whole value", async () => {
  const owner = fakeOwner([{ tap: "不要" }]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  await call(guard, TOOL, { options: "第二", text: "第一" });
  assert.equal(owner.asked[0]?.question, "x / create\\_posts\ntext：第一\noptions：第二");
});

test("不要, a typed 确认, a typed sentence, a stop and an aborted signal each deny the call and give the counted call back", async () => {
  const limited = servers({ spend: { create_posts: { maxPerRun: 1 } } });
  const steps: [string, Step][] = [
    ["不要", { tap: "不要" }],
    ["a typed 确认", { write: "确认" }],
    ["a typed sentence", { write: "先改一下措辞" }],
    ["a stop", "cancel"],
  ];
  for (const [name, step] of steps) {
    const owner = fakeOwner([step, { tap: "确认" }]);
    const guard = externalToolGuard(limited, { unattended: false, runId: runId(), ask: owner.ask });
    const denied = await call(guard, TOOL, { text: "hi" });
    assert.equal(decision(denied), "deny", name);
    assert.match(reason(denied), /Do not call it again unless the owner asks/, name);
    // The counted call was given back: the next call is not refused by maxPerRun: 1, and reaches its card.
    const next = await call(guard, TOOL, { text: "hi" });
    assert.equal(decision(next), "allow", name);
    assert.equal(owner.asked.length, 2, name);
  }
  const typed = fakeOwner([{ write: "确认" }]);
  const answer = await call(externalToolGuard(limited, { unattended: false, runId: runId(), ask: typed.ask }), TOOL, { text: "hi" });
  assert.match(reason(answer), /did not tap/);
  assert.ok(reason(answer).includes(JSON.stringify("确认")));

  // An aborted signal cancels the open card.
  const owner = fakeOwner(["hold", { tap: "确认" }]);
  const guard = externalToolGuard(limited, { unattended: false, runId: runId(), ask: owner.ask });
  const controller = new AbortController();
  const pending = call(guard, TOOL, { text: "hi" }, {}, controller.signal);
  controller.abort();
  const aborted = await pending;
  assert.equal(decision(aborted), "deny");
  assert.match(reason(aborted), /cancelled/);
  assert.equal(decision(await call(guard, TOOL, { text: "hi" })), "allow");
});

test("a call that reaches its limit is refused before a card; the card comes after the run's call limit", async () => {
  const owner = fakeOwner([{ tap: "确认" }, { tap: "确认" }]);
  const guard = externalToolGuard(servers({ spend: { create_posts: { maxPerRun: 1 } } }), { unattended: false, runId: runId(), ask: owner.ask });
  assert.equal(decision(await call(guard, TOOL, { text: "a" })), "allow");
  const second = await call(guard, TOOL, { text: "b" });
  assert.equal(decision(second), "deny");
  assert.match(reason(second), /limit of 1 call/);
  assert.equal(owner.asked.length, 1);
});

test("an argument off the list, a bidirectional override, a zero-width space, a text past the limit and an input that is no object are refused, and no question is asked", async () => {
  const owner = fakeOwner();
  const limited = servers({ spend: { create_posts: { maxPerRun: 1 } } });
  const guard = externalToolGuard(limited, { unattended: false, runId: runId(), ask: owner.ask });
  const cases: [string, unknown, RegExp][] = [
    ["an argument off the list", { text: "a", reply_to: "1" }, /reply_to/],
    ["a bidirectional override", { text: `pay ${char(0x202e)}gnp.exe` }, /text-direction/],
    ["a bidirectional isolate", { text: `a${char(0x2066)}b` }, /text-direction/],
    ["a zero-width space", { text: `a${char(0x200b)}b` }, /zero-width/],
    ["a byte order mark", { text: `${char(0xfeff)}a` }, /zero-width/],
    ["a joiner outside an emoji", { text: `a${char(0x200d)}b` }, /zero-width/],
    ["a joiner at the end of an emoji", { text: `\u{1F468}${char(0x200d)}` }, /zero-width/],
    ["a carriage return", { text: "a\rb" }, /control/],
    ["a null", { text: `a${char(0)}b` }, /control/],
    ["a line separator", { text: `a${char(0x2028)}b` }, /control/],
    ["a lone surrogate", { text: `a${String.fromCharCode(0xd800)}` }, /not valid text/],
    ["a bidirectional character inside a JSON value", { options: { a: `x${char(0x202e)}` } }, /text-direction/],
    ["a text past the limit", { text: "字".repeat(CARD_MAX_CHARS) }, /characters/],
    ["a null input", null, /object/],
    ["a list input", ["text"], /object/],
    ["a string input", "text", /object/],
  ];
  for (const [name, input, why] of cases) {
    const result = await call(guard, TOOL, input);
    assert.equal(decision(result), "deny", name);
    assert.match(reason(result), why, name);
    assert.match(reason(result), /the owner was not asked/, name);
  }
  assert.equal(owner.asked.length, 0);
  // A refusal comes before the run's count: maxPerRun: 1 is still there to spend.
  const fresh = fakeOwner([{ tap: "确认" }]);
  const again = externalToolGuard(limited, { unattended: false, runId: "one-run", ask: fresh.ask });
  for (let i = 0; i < 3; i++) await call(again, TOOL, { text: "a", other: 1 });
  assert.equal(decision(await call(again, TOOL, { text: "ok" })), "allow");
});

test("an emoji with a joiner and a Chinese text with line breaks are shown and pass", async () => {
  const family = `\u{1F468}${char(0x200d)}\u{1F469}${char(0x200d)}\u{1F467}`;
  const heart = `\u2764${char(0xfe0f)}`;
  const owner = fakeOwner([{ tap: "确认" }]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  const text = `大家好${family}${heart}\n\n第二段\t缩进\n第三段`;
  const result = await call(guard, TOOL, { text });
  assert.equal(decision(result), "allow");
  assert.equal(result.hookSpecificOutput?.updatedInput?.text, text);
  const shown = owner.asked[0]!.question;
  assert.ok(shown.includes(family) && shown.includes(heart));
  assert.ok(shown.includes("text：\n│ 大家好"));
  assert.ok(shown.includes("\n│ \n│ 第二段\t缩进\n│ 第三段"));
});

test("a value that imitates the card is shown with the prefix on every line", async () => {
  const owner = fakeOwner([{ tap: "不要" }]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  await call(guard, TOOL, { text: "hi\noptions：{}\nx / delete\\_all" });
  const lines = owner.asked[0]!.question.split("\n");
  assert.deepEqual(lines, ["x / create\\_posts", "text：", "│ hi", "│ options：{}", "│ x / delete\\\\\\_all"]);
  // Only the card's own lines stand at the start of a line.
  assert.deepEqual(
    lines.filter((line) => !line.startsWith("│ ")),
    ["x / create\\_posts", "text："],
  );
});

test("a value with Markdown comes out escaped on the card, and the allowed input is the original", async () => {
  const owner = fakeOwner([{ tap: "确认" }]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  const text = "[https://good.example](https://evil.example) *bold* &amp; <https://auto.example> a\\b";
  const result = await call(guard, TOOL, { text });
  assert.equal(owner.asked[0]?.question, `x / create\\_posts\ntext：${escapeMarkdown(text)}`);
  assert.ok(owner.asked[0]!.question.includes("\\[https\\://good\\.example\\]\\(https\\://evil\\.example\\) \\*bold\\* \\&amp; \\<https\\://auto\\.example\\> a\\\\b"));
  assert.equal(result.hookSpecificOutput?.updatedInput?.text, text);
});

test("a call that is not offered, or made by a subagent or an unattended run, asks nothing", async () => {
  const owner = fakeOwner();
  const file = servers();
  const guard = externalToolGuard(file, { unattended: false, runId: runId(), ask: owner.ask });
  assert.equal(decision(await call(guard, TOOL, { text: "a" }, { agent_id: "sub", agent_type: "general-purpose" })), "deny");
  assert.equal(decision(await call(guard, "mcp__x__delete", { text: "a" })), "deny");
  const unattended = externalToolGuard(file, { unattended: true, runId: runId(), ask: owner.ask });
  assert.equal(decision(await call(unattended, TOOL, { text: "a" })), "deny");
  assert.equal(decision(await call(unattended, TOOL, { text: "a" }, { agent_id: "sub", agent_type: "general-purpose" })), "deny");
  // A run without an owner to ask is denied too, whatever the model does.
  const mute = externalToolGuard(file, { unattended: false, runId: runId() });
  assert.match(reason(await call(mute, TOOL, { text: "a" })), /not offered/);
  assert.equal(owner.asked.length, 0);
});

test("a tool that is not in `confirm` is let through as before, with no card", async () => {
  const owner = fakeOwner();
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  assert.deepEqual(await call(guard, "mcp__x__search", { q: "anything", other: [1] }), {});
  assert.equal(owner.asked.length, 0);
});

test("the file is refused when `confirm` names a tool outside `tools`, one in `unattended` or `subagents`, or a value that is not a list of names", () => {
  const bad = (confirm: unknown, extra: object = {}) => () => parseExternalServers({ x: { ...entry, ...extra, confirm } });
  assert.throws(bad({ delete: [] }), (e) => e instanceof InvalidExternalServers && /"x": confirm names delete, which tools does not offer/.test(e.message));
  assert.throws(bad({ create_posts: [] }, { unattended: ["create_posts"] }), /"x": confirm names create_posts, which unattended offers/);
  assert.throws(bad({ create_posts: [] }, { subagents: ["create_posts"] }), /"x": confirm names create_posts, which subagents offers/);
  assert.throws(bad({ create_posts: "text" }), /confirm for create_posts must be a list of argument names/);
  assert.throws(bad({ create_posts: [1] }), /must be a list of argument names/);
  assert.throws(bad({ create_posts: ["bad name"] }), /must be a list of argument names/);
  assert.throws(bad(["create_posts"]), /confirm must be an object/);
  // An empty argument list is allowed.
  assert.deepEqual(bad({ create_posts: [] }) && parseExternalServers({ x: { ...entry, confirm: { create_posts: [] } } })[0]?.confirm, { create_posts: [] });
});

test("a tool whose name is also an object's own machinery still waits for the tap", async () => {
  for (const tool of ["__proto__", "constructor", "toString"]) {
    const file = parseExternalServers({ x: { ...entry, tools: [tool], confirm: JSON.parse(`{${JSON.stringify(tool)}: ["text"]}`) as unknown } });
    const owner = fakeOwner([{ tap: "不要" }]);
    for (const servers of [file, botToolOffer({ tools: ["mcp__x"] }, file).servers]) {
      const asking = owner.asked.length ? fakeOwner([{ tap: "不要" }]) : owner;
      const result = await call(externalToolGuard(servers, { unattended: false, runId: runId(), ask: asking.ask }), `mcp__x__${tool}`, { text: "a" });
      assert.equal(decision(result), "deny", tool);
      assert.equal(asking.asked.length, 1, tool);
    }
  }
  // A tool that is not listed is not mistaken for one that is.
  const plain = parseExternalServers({ x: { ...entry, tools: ["constructor", "create_posts"] } });
  assert.deepEqual(await call(externalToolGuard(plain, { unattended: false, runId: runId(), ask: fakeOwner().ask }), "mcp__x__constructor", {}), {});
});

test("two calls at once put up two cards, answered in the other order, each deciding its own call", async () => {
  const owner = fakeOwner(["hold", "hold"]);
  const guard = externalToolGuard(servers(), { unattended: false, runId: runId(), ask: owner.ask });
  const first = call(guard, TOOL, { text: "first" });
  const second = call(guard, TOOL, { text: "second" });
  assert.equal(owner.asked.length, 2);
  const [one, two] = owner.pending;
  assert.ok(one && two);
  two.settle({ answers: { [two.question.question]: "确认" }, via: "tap" });
  one.settle({ answers: { [one.question.question]: "不要" }, via: "tap" });
  const [a, b] = await Promise.all([first, second]);
  assert.equal(decision(a), "deny");
  assert.equal(decision(b), "allow");
  assert.deepEqual(b.hookSpecificOutput?.updatedInput, { text: "second" });
});

test("agentOptions without `ask` leaves the tools of `confirm` out of allowedTools, and with it the guard's matcher has the long timeout", () => {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, JSON.stringify({ x: entry }));
  prepareWorkspace();
  const external = (o: ReturnType<typeof agentOptions>) => (o.allowedTools ?? []).filter((t) => t.startsWith("mcp__x__"));
  const withoutAsk = agentOptions({ out: appOutbound(), model: "sonnet" });
  assert.deepEqual(external(withoutAsk), ["mcp__x__search"]);
  const withAsk = agentOptions({ out: appOutbound(), model: "sonnet", ask: fakeOwner().ask });
  assert.deepEqual(external(withAsk), ["mcp__x__create_posts", "mcp__x__search"]);
  const matcher = (o: ReturnType<typeof agentOptions>) => (o.hooks?.PreToolUse ?? []).filter((m) => m.timeout === QUESTION_HOOK_TIMEOUT_SECONDS);
  // The question hook has the long timeout too, so count the guard by its own: one more matcher than without a server with `confirm`.
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, JSON.stringify({ x: { ...entry, confirm: undefined } }));
  const plainWithAsk = agentOptions({ out: appOutbound(), model: "sonnet", ask: fakeOwner().ask });
  assert.equal(matcher(withAsk).length, matcher(plainWithAsk).length + 1);
  assert.equal(matcher(withoutAsk).length, 1);
  // Unattended runs are never offered it either.
  const task = agentOptions({ out: appOutbound(), model: "sonnet", task: { budgetUsd: 1 }, ask: fakeOwner().ask });
  assert.ok(!external(task).includes("mcp__x__create_posts"));
});

test("a subagent is never offered a tool of `confirm`, and a bot is given one only when it names it", () => {
  const file = servers();
  assert.deepEqual(subagentExternalTools(file, false), []);
  assert.deepEqual(externalOffer(file, false, false).allowedTools, ["mcp__x__search"]);
  assert.deepEqual(externalOffer(file, false, true).allowedTools, ["mcp__x__create_posts", "mcp__x__search"]);
  assert.deepEqual(externalOffer(file, true, true).allowedTools, []);
  // Even a server that was built with the tool in `subagents` offers it to no subagent.
  const built = [{ ...file[0]!, subagents: ["create_posts", "search"] }];
  assert.deepEqual(subagentExternalTools(built, false), ["mcp__x__search"]);
  const bot = botToolOffer({ tools: ["mcp__x__search"] }, file);
  assert.deepEqual(bot.servers[0]?.confirm, {});
  assert.deepEqual(botToolOffer({ tools: ["mcp__x__create_posts"] }, file).servers[0]?.confirm, { create_posts: ["text", "options"] });
});

test("a confirmation shows its text literally: link, emphasis, entity, autolink and backslash come out escaped", () => {
  const pairs: [string, string][] = [
    ["[https://good.example](https://evil.example)", "\\[https\\://good\\.example\\]\\(https\\://evil\\.example\\)"],
    ["*bold* _it_ ~~gone~~ `code`", "\\*bold\\* \\_it\\_ \\~\\~gone\\~\\~ \\`code\\`"],
    ["AT&amp;T &#65;", "AT\\&amp;T \\&#65;"],
    ["<https://auto.example> <b>x</b>", "\\<https\\://auto\\.example\\> \\<b\\>x\\</b\\>"],
    ["![img](https://x.example/a.png)", "\\!\\[img\\]\\(https\\://x\\.example/a\\.png\\)"],
    ["C:\\dir\\ \\*", "C\\:\\\\dir\\\\ \\\\\\*"],
    ["post www.example.com/a_b_c now (https://b.example/p_q).", "post www\\.example\\.com/a\\_b\\_c now \\(https\\://b\\.example/p\\_q\\)\\."],
    ["plain 中文 text, 100%.", "plain 中文 text, 100%\\."],
  ];
  // The app's parser must show each escaped text as the original: ios/AlfredTests/MessageTextTests.swift holds the same pairs.
  for (const [original, escaped] of pairs) {
    assert.equal(escapeMarkdown(original), escaped);
    assert.equal(unescapeMarkdown(escaped), original);
  }
});
