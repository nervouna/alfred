// Pricing external tools by what they return, the ceiling of an argument, and the caps on what a server may spend: the guard and the
// spend hooks on a fake owner and a fake query, with no model and no network.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import type { Options, SDKUserMessage, query } from "@anthropic-ai/claude-agent-sdk";

import type { Outbound } from "../channels.ts";
import { appOutbound } from "../channels.ts";
import type { AskOwner, QuestionOutcome } from "./questions.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-external-price-")));
Object.assign(process.env, {
  ALFRED_WORKSPACE: path.join(tmp, "workspace"),
  ALFRED_STATE_DIR: path.join(tmp, "state"),
  ALFRED_ANTHROPIC_API_KEY: "sk-test",
  ALFRED_MEMORY_SCAN_MINUTES: "0",
  ALFRED_WORKBENCH: "",
  ALFRED_WORKBENCH_URL: "",
});

const { EXTERNAL_SERVERS_FILE, InvalidExternalServers, externalSpendHooks, externalToolGuard, loadExternalServers, parseExternalServers } = await import("./external.ts");
const { EXTERNAL_SPEND_LOG, heldUsd, readExternalSpend, settleRun } = await import("../spend.ts");
const { RunRecorder } = await import("../runs.ts");
const { createAgentHandler } = await import("./handler.ts");
const { EventLog } = await import("../events.ts");
const { alfredToolDefinitions } = await import("./tools.ts");

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});
// Each test has a server of its own: the reservations of one never count in another.
let name = "x";
let servers_made = 0;
beforeEach(() => {
  name = `s${servers_made++}`;
});
afterEach(() => {
  mock.restoreAll();
  fs.rmSync(EXTERNAL_SPEND_LOG, { force: true, recursive: true });
  fs.rmSync(EXTERNAL_SERVERS_FILE, { force: true });
});

const base = { type: "http", url: "https://mcp.example.com/mcp", tools: ["search", "lookup", "post"] };
const PRICES = { data: 0.005, "includes.users": 0.01 };
const spendOf = (extra: object = {}) => ({
  search: { priceUsd: 0.01, perResult: PRICES, reserveUsd: 1, maxArg: { max_results: 25 } },
  lookup: { priceUsd: 0 },
  post: { perResult: { data: 0.1 }, reserveUsd: 0.5 },
  ...extra,
});
const servers = (entry: object = {}, spend: object = spendOf()) => parseExternalServers({ [name]: { ...base, spend, ...entry } });

const signal = new AbortController().signal;
let counter = 0;
const id = () => `call-${counter++}`;
const runName = () => `run-${counter++}`;

interface Decision {
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}
const denied = (d: unknown) => (d as Decision).hookSpecificOutput?.permissionDecision === "deny";
const reasonOf = (d: unknown) => (d as Decision).hookSpecificOutput?.permissionDecisionReason ?? "";

function pre(guard: ReturnType<typeof externalToolGuard>, tool: string, input: unknown, toolUseId: string, extra: object = {}): Promise<unknown> {
  const event = { hook_event_name: "PreToolUse", tool_name: `mcp__${name}__${tool}`, tool_input: input, tool_use_id: toolUseId, session_id: "s", transcript_path: "", cwd: "", ...extra };
  return Promise.resolve(guard.hooks[0]!(event as never, toolUseId, { signal }));
}

function answer(hooks: ReturnType<typeof externalSpendHooks>, tool: string, response: unknown, toolUseId: string, extra: object = {}) {
  const event = { hook_event_name: "PostToolUse", tool_name: `mcp__${name}__${tool}`, tool_input: {}, tool_response: response, tool_use_id: toolUseId, session_id: "s", transcript_path: "", cwd: "", ...extra };
  return hooks.postToolUse.hooks[0]!(event as never, toolUseId, { signal });
}

function failed(hooks: ReturnType<typeof externalSpendHooks>, tool: string, toolUseId: string, error = "boom", is_interrupt = false) {
  const event = { hook_event_name: "PostToolUseFailure", tool_name: `mcp__${name}__${tool}`, tool_input: {}, error, is_interrupt, tool_use_id: toolUseId, session_id: "s", transcript_path: "", cwd: "" };
  return hooks.postToolUseFailure.hooks[0]!(event as never, toolUseId, { signal });
}

const json = (value: unknown) => JSON.stringify(value);
const asContent = (text: string) => [{ type: "text", text }];
const near = (actual: number | undefined, expected: number) => assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

/** One call's whole life in a run: the guard lets it through, the answer settles it; returns the entries it left. */
async function priced(response: unknown, run = runName()) {
  const guard = externalToolGuard(servers(), { unattended: false, runId: run });
  const hooks = externalSpendHooks(servers(), run);
  const call = id();
  assert.ok(!denied(await pre(guard, "search", { max_results: 10 }, call)));
  await answer(hooks, "search", response, call);
  return readExternalSpend().filter((e) => e.runId === run);
}

test("an answer with data and includes.users is priced by both paths, on top of priceUsd", async () => {
  const [entry, ...rest] = await priced(asContent(json({ data: [{}, {}, {}], includes: { users: [{}, {}] }, meta: { result_count: 3 } })));
  assert.equal(rest.length, 0);
  assert.equal(entry?.units, 5);
  near(entry?.usd, 0.01 + 3 * 0.005 + 2 * 0.01);
  assert.equal(entry?.reserveUsd, undefined, "a measured answer is not at its reserve");
  assert.equal(heldUsd(name), 0);
});

test("an object counts one, an empty page counts none, and a path with nothing there counts zero", async () => {
  const [single] = await priced(asContent(json({ data: { id: "1" } })));
  assert.equal(single?.units, 1);
  near(single?.usd, 0.01 + 0.005);
  const [empty] = await priced(asContent(json({ data: [], includes: {}, meta: { result_count: 0 } })));
  assert.equal(empty?.units, 0);
  near(empty?.usd, 0.01);
  const [scalar] = await priced(asContent(json({ data: "text", includes: { users: null } })));
  assert.equal(scalar?.units, 0);
});

test("the answer as a content array, as a plain string, and as an object with a content array are all read", async () => {
  const text = json({ data: [{}, {}] });
  for (const response of [asContent(text), text, { content: asContent(text) }]) {
    const [entry] = await priced(response);
    assert.equal(entry?.units, 2);
    near(entry?.usd, 0.01 + 2 * 0.005);
  }
});

test("an answer that cannot be read as a JSON object is recorded at reserveUsd, never free", async () => {
  const unreadable: unknown[] = [
    asContent('{"data":[{"id":"1"},{"id"'),
    '{"data":[{"id":"1"},{"id"',
    "Error: result (191,100 characters across 1 line) exceeds maximum allowed tokens. Output has been saved to /tmp/x.txt",
    asContent(json([1, 2, 3])),
    asContent("42"),
    asContent("null"),
    [{ type: "image", data: "x" }],
    undefined,
  ];
  for (const response of unreadable) {
    const [entry, ...rest] = await priced(response);
    assert.equal(rest.length, 0);
    assert.equal(entry?.usd, 1, JSON.stringify(response));
    assert.equal(entry?.reserveUsd, 1);
  }
  assert.equal(heldUsd(name), 0, "every reservation is given back after the append");
});

test("a call without perResult is recorded at priceUsd as before, whatever the answer", async () => {
  const run = runName();
  const hooks = externalSpendHooks(servers(), run);
  const guard = externalToolGuard(servers(), { unattended: false, runId: run });
  const call = id();
  await pre(guard, "lookup", {}, call);
  await answer(hooks, "lookup", "not json at all", call);
  const [entry] = readExternalSpend();
  assert.deepEqual({ ...entry, at: "" }, { at: "", runId: run, server: name, tool: "lookup", units: 1, usd: 0, estimated: true });
});

test("maxArg lets through 25, a digit string of 25, 1 and a list of 25, and refuses the rest naming the ceiling", async () => {
  const guard = externalToolGuard(servers(), { unattended: false, runId: runName() });
  const ok: unknown[] = [25, "25", 1, Array.from({ length: 25 }, (_, i) => i), "007", ["a"]];
  for (const value of ok) {
    const out = await pre(guard, "search", { max_results: value }, id());
    assert.ok(!denied(out), `${JSON.stringify(value)} fits`);
  }
  const refused: unknown[] = [undefined, 26, "100", 1e9, 0, -1, 2.5, "1e1", "1,2", [], Array.from({ length: 26 }, (_, i) => i), "", "-1", " 5", null, true, {}, "0"];
  for (const value of refused) {
    const out = await pre(guard, "search", value === undefined ? {} : { max_results: value }, id());
    assert.ok(denied(out), `${JSON.stringify(value)} is refused`);
    assert.match(reasonOf(out), /1 to 25/);
  }
  assert.ok(denied(await pre(guard, "search", "not an object", id())));
  assert.ok(denied(await pre(guard, "search", { constructor: 5 }, id())), "an inherited name is not an argument");
});

test("a call refused for its argument leaves no reservation, no count and no entry", async () => {
  const limited = servers({ maxUsdPerRun: 2 }, spendOf({ search: { priceUsd: 0.01, perResult: PRICES, reserveUsd: 1, maxArg: { max_results: 25 }, maxPerRun: 1 } }));
  const run = runName();
  const guard = externalToolGuard(limited, { unattended: false, runId: run });
  assert.ok(denied(await pre(guard, "search", { max_results: 99 }, id())));
  assert.equal(heldUsd(name), 0);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, id())), "the refused call took none of the run's one call");
  assert.deepEqual(readExternalSpend(), []);
});

test("a run that ends with a call in flight: one entry at its reserve, the reservation gone, and a late answer adds nothing", async () => {
  const capped = servers({ maxUsdPerMonth: 2.5 });
  const recorder = new RunRecorder({ kind: "task", title: "in flight" });
  const hooks = externalSpendHooks(capped, recorder.id);
  const guard = externalToolGuard(capped, { unattended: false, runId: recorder.id });
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "flight-1")));
  assert.equal(heldUsd(name), 1);
  assert.ok(!denied(await pre(externalToolGuard(capped, { unattended: false, runId: runName() }), "search", { max_results: 5 }, id())), "another run's call fits beside it, and its reserve makes 2 of 2.5");
  recorder.finish("stopped", "stopped");
  const [entry, ...rest] = readExternalSpend();
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...entry, at: "" }, { at: "", runId: recorder.id, server: name, tool: "search", units: 1, usd: 1, estimated: true, reserveUsd: 1 });
  assert.equal(heldUsd(name), 1, "only the other run's call is held now: the ended call's reserve is not counted twice");
  await answer(hooks, "search", asContent(json({ data: [{}] })), "flight-1");
  await failed(hooks, "search", "flight-1");
  assert.equal(readExternalSpend().length, 1, "a late answer adds no second entry");
});

test("a run that ends while a card is open leaves no entry and no reservation", async () => {
  const confirm = servers({ confirm: { post: ["text"] }, maxUsdPerMonth: 5 });
  const recorder = new RunRecorder({ kind: "task", title: "card" });
  const ask: AskOwner = () => new Promise<QuestionOutcome>(() => {});
  const guard = externalToolGuard(confirm, { unattended: false, runId: recorder.id, ask });
  void pre(guard, "post", { text: "hi" }, "card-1");
  assert.equal(heldUsd(name), 0.5, "the card holds its reserve while it is open");
  recorder.finish("stopped", "stopped");
  assert.deepEqual(readExternalSpend(), []);
  assert.equal(heldUsd(name), 0);
});

test("a tap lets the call through as a reservation that a run's end records; 不要 gives it all back", async () => {
  const confirm = servers({ confirm: { post: ["text"] }, maxUsdPerRun: 0.6 });
  const run = runName();
  const answering = (label: string): AskOwner => async (questions) => ({ answers: { [questions[0]!.question]: label }, via: "tap" });
  assert.ok(denied(await pre(externalToolGuard(confirm, { unattended: false, runId: run, ask: answering("不要") }), "post", { text: "hi" }, id())), "declined");
  assert.equal(heldUsd(name), 0);
  assert.deepEqual(readExternalSpend(), []);
  const allowed = await pre(externalToolGuard(confirm, { unattended: false, runId: run, ask: answering("确认") }), "post", { text: "hi" }, "tap-1");
  assert.equal((allowed as Decision).hookSpecificOutput?.permissionDecision, "allow");
  assert.equal(heldUsd(name), 0.5);
  assert.ok(denied(await pre(externalToolGuard(confirm, { unattended: false, runId: run, ask: answering("确认") }), "post", { text: "again" }, id())), "0.5 and 0.5 pass the run's 0.6");
  settleRun(run);
  assert.deepEqual(readExternalSpend().map((e) => e.usd), [0.5], "confirmed and never answered: recorded at its reserve");
  assert.equal(heldUsd(name), 0);
});

test("the end of a run is where every kind of run settles: a RunRecorder of each kind calls it", async () => {
  for (const kind of ["task", "ideas", "scan", "revision"] as const) {
    const recorder = new RunRecorder({ kind, title: kind });
    await pre(externalToolGuard(servers(), { unattended: false, runId: recorder.id }), "search", { max_results: 5 }, `end-${kind}`);
    recorder.finish("done");
  }
  assert.equal(readExternalSpend().length, 4);
  assert.equal(heldUsd(name), 0);
});

test("a chat run that ends through the handler with a call in flight is recorded at its reserve, and a late answer adds nothing", async () => {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, json({ [name]: { ...base, spend: spendOf(), maxUsdPerMonth: 1.5 } }));
  const dir = path.join(tmp, "handler");
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const out: Outbound = { channel: "app", async text() {}, async file() { return "file"; } };
  let seen: Options | undefined;
  const hookDecisions: unknown[] = [];
  const fire = async (event: "PreToolUse" | "PostToolUse", options: Options, input: object) => {
    const results: unknown[] = [];
    for (const matcher of options.hooks?.[event] ?? []) {
      for (const hook of matcher.hooks) results.push(await hook({ hook_event_name: event, session_id: "s", transcript_path: "", cwd: "", ...input } as never, "late", { signal }));
    }
    return results;
  };
  const call = { tool_name: `mcp__${name}__search`, tool_input: { max_results: 5 }, tool_use_id: "flight-h" };
  const runQuery = ((params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const options = params.options ?? {};
    seen = options;
    const outbox: object[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    void (async () => {
      for await (const message of params.prompt) {
        outbox.push({ type: "system", subtype: "init", session_id: "sess-h" });
        // The model calls the tool; the guard lets it through; the turn ends and the answer never comes.
        hookDecisions.push(...(await fire("PreToolUse", options, call)));
        outbox.push({ type: "result", subtype: "success", is_error: false, result: "done", num_turns: 1, total_cost_usd: 0, modelUsage: {}, session_id: "sess-h", user_message_uuid: message.uuid });
        wake?.();
      }
    })().finally(() => {
      ended = true;
      wake?.();
    });
    async function* messages() {
      for (;;) {
        const next = outbox.shift();
        if (next) yield next;
        else if (ended) break;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    }
    return Object.assign(messages(), { stopTask: async () => {}, setModel: async () => {}, interrupt: async () => ({ still_queued: [] }) });
  }) as unknown as typeof query;
  const handler = createAgentHandler({ out, events, stateFile: path.join(dir, "agent-state.json"), runQuery });
  cleanups.push(() => handler.shutdown());
  await handler.submit({ text: "hello", files: [], });
  const deadline = Date.now() + 20_000;
  const runs = () => events.readSince(0).flatMap((e) => (e.type === "run.updated" ? [e.data] : []));
  while (!runs().some((r) => r.status === "done")) {
    if (Date.now() > deadline) assert.fail("the run did not end");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(seen);
  assert.ok(!hookDecisions.some(denied), "the call was let through");
  const run = runs().find((r) => r.status === "done");
  const [entry, ...rest] = readExternalSpend();
  assert.equal(rest.length, 0);
  assert.deepEqual({ ...entry, at: "" }, { at: "", runId: run?.id, server: name, tool: "search", units: 1, usd: 1, estimated: true, reserveUsd: 1 });
  assert.equal(heldUsd(name), 0);
  await fire("PostToolUse", seen, { ...call, tool_response: asContent(json({ data: [{}] })) });
  assert.equal(readExternalSpend().length, 1, "a late answer adds nothing");
});

test("two calls at once under a cap that fits one: one is let through, and the next fits after it ends for less than it reserved", async () => {
  const capped = servers({ maxUsdPerMonth: 1.2 });
  const [runA, runB] = [runName(), runName()];
  const [a, b] = [externalToolGuard(capped, { unattended: false, runId: runA }), externalToolGuard(capped, { unattended: false, runId: runB })];
  const [first, second] = await Promise.all([pre(a, "search", { max_results: 5 }, "c-a"), pre(b, "search", { max_results: 5 }, "c-b")]);
  assert.deepEqual([denied(first), denied(second)], [false, true]);
  assert.match(reasonOf(second), /cap of \$1\.20 for this month/);
  assert.match(reasonOf(second), /Do not retry/);
  assert.match(reasonOf(second), /month ends on \d{4}-\d{2}-01/);
  await answer(externalSpendHooks(capped, runA), "search", asContent(json({ data: [] })), "c-a");
  assert.ok(!denied(await pre(b, "search", { max_results: 5 }, "c-b2")), "the first call ended for $0.01 of the $1 it reserved");
});

test("the reserve of a call that ends for less is released, and what it cost counts instead", async () => {
  const capped = servers({ maxUsdPerMonth: 1.2 });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  const hooks = externalSpendHooks(capped, run);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "one")));
  assert.ok(denied(await pre(guard, "search", { max_results: 5 }, "two")), "a second reserve of 1 does not fit beside the first");
  await answer(hooks, "search", asContent(json({ data: [] })), "one");
  near(readExternalSpend()[0]?.usd, 0.01);
  assert.equal(heldUsd(name), 0);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "two")), "now it fits");
});

test("a call that failed, a result that reports an error and a refused card each give the reservation back", async () => {
  const capped = servers({ maxUsdPerMonth: 1.2 });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  const hooks = externalSpendHooks(capped, run);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "f1")));
  await failed(hooks, "search", "f1");
  assert.equal(heldUsd(name), 0);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "f2")));
  await answer(hooks, "search", { isError: true, content: [] }, "f2");
  assert.equal(heldUsd(name), 0);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "f3")), "the next call fits");
  assert.deepEqual(readExternalSpend(), []);
});

test("an answer settles its own call and no other", async () => {
  const capped = servers({ maxUsdPerMonth: 5 });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  const hooks = externalSpendHooks(capped, run);
  await pre(guard, "search", { max_results: 5 }, "own-1");
  await pre(guard, "search", { max_results: 5 }, "own-2");
  assert.equal(heldUsd(name), 2);
  await answer(hooks, "search", asContent(json({ data: [] })), "own-2");
  assert.equal(heldUsd(name), 1, "own-1 is still held");
  await failed(hooks, "search", "own-1");
  assert.equal(heldUsd(name), 0);
});

test("the run's cap counts a subagent's calls, and a run's end leaves the other runs' caps alone", async () => {
  const capped = servers({ maxUsdPerRun: 1.5, subagents: ["search"] });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "s1")));
  const subagent = await pre(guard, "search", { max_results: 5 }, "s2", { agent_id: "a1", agent_type: "researcher" });
  assert.ok(denied(subagent), "the subagent's call counts in the run that started it");
  assert.match(reasonOf(subagent), /cap of \$1\.50 for one run/);
  assert.ok(!denied(await pre(externalToolGuard(capped, { unattended: false, runId: runName() }), "search", { max_results: 5 }, "s3")), "another run has its own");
});

test("what a run has spent on the server counts toward its cap, from the log", async () => {
  const capped = servers({ maxUsdPerRun: 1.05 });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  const hooks = externalSpendHooks(capped, run);
  await pre(guard, "search", { max_results: 5 }, "k1");
  await answer(hooks, "search", asContent(json({ data: [{}, {}] })), "k1");
  near(readExternalSpend()[0]?.usd, 0.02);
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "k2")), "0.02 spent and 1 reserved is 1.02");
  assert.ok(denied(await pre(guard, "search", { max_results: 5 }, "k3")), "1.02 and another 1 is not");
});

test("the month's cap survives a restart: a fresh process state with an existing log, and it starts again at the turn of the month", async () => {
  const capped = servers({ maxUsdPerMonth: 1.5 });
  const lateJanuary = new Date(2026, 0, 31, 23, 30);
  const early = new Date(2026, 0, 31, 23, 50);
  fs.mkdirSync(path.dirname(EXTERNAL_SPEND_LOG), { recursive: true });
  fs.writeFileSync(EXTERNAL_SPEND_LOG, `${json({ at: lateJanuary.toISOString(), runId: "before-restart", server: name, tool: "search", units: 1, usd: 1, estimated: true })}\n`);
  const guardAt = (now: Date) => externalToolGuard(capped, { unattended: false, runId: runName(), now: () => now });
  const january = await pre(guardAt(early), "search", { max_results: 5 }, id());
  assert.ok(denied(january), "1 spent and 1 to reserve pass 1.5");
  assert.match(reasonOf(january), /month ends on 2026-02-01/);
  assert.ok(!denied(await pre(guardAt(new Date(2026, 1, 1, 0, 10)), "search", { max_results: 5 }, id())), "February starts with nothing spent");
});

test("a log that cannot be read refuses a call to a capped server and not one to an uncapped server", async () => {
  fs.mkdirSync(EXTERNAL_SPEND_LOG, { recursive: true });
  const capped = servers({ maxUsdPerMonth: 100 });
  const refused = await pre(externalToolGuard(capped, { unattended: false, runId: runName() }), "search", { max_results: 5 }, id());
  assert.ok(denied(refused));
  assert.match(reasonOf(refused), /could not be read/);
  assert.equal(heldUsd(name), 0);
  assert.ok(!denied(await pre(externalToolGuard(servers(), { unattended: false, runId: runName() }), "search", { max_results: 5 }, id())));
});

test("an entry that cannot be appended keeps its reservation, and the run's end appends it", async () => {
  const capped = servers({ maxUsdPerMonth: 1.2 });
  const recorder = new RunRecorder({ kind: "task", title: "append" });
  const guard = externalToolGuard(capped, { unattended: false, runId: recorder.id });
  const hooks = externalSpendHooks(capped, recorder.id);
  await pre(guard, "search", { max_results: 5 }, "a1");
  const appending = mock.method(fs, "appendFileSync", () => {
    throw new Error("disk full");
  });
  await answer(hooks, "search", asContent(json({ data: [{}] })), "a1");
  assert.equal(appending.mock.callCount(), 1);
  assert.equal(heldUsd(name), 1, "the reservation stays");
  assert.ok(denied(await pre(externalToolGuard(capped, { unattended: false, runId: runName() }), "search", { max_results: 5 }, id())));
  mock.restoreAll();
  recorder.finish("done");
  const [entry, ...rest] = readExternalSpend();
  assert.equal(rest.length, 0);
  near(entry?.usd, 0.015);
  assert.equal(heldUsd(name), 0);
});

// The texts as the CLI of SDK 0.3.332 gave them against a local server (#390).
const LOST = [
  'MCP server "fake" tool "search" timed out after 3s',
  "ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
  'Error POSTing to endpoint: {"error":"oops"}',
];
const REFUSED = ["SERVER-CHOSEN refused", "rpc boom", '{"errors":[{"title":"Too Many Requests","status":429}]}', "", "ECONNREFUSED: Unable to connect", "ENOTFOUND: no such host"];

test("a call whose answer was lost is recorded at its reserve and stays counted; a refused one is free", async () => {
  const limited = servers({ maxUsdPerRun: 10 }, spendOf({ search: { priceUsd: 0.01, perResult: PRICES, reserveUsd: 1, maxArg: { max_results: 25 }, maxPerRun: 1 } }));
  for (const [error, interrupted, lost] of [...LOST.map((e) => [e, false, true] as const), ["anything", true, true] as const, ...REFUSED.map((e) => [e, false, false] as const)]) {
    const run = runName();
    const guard = externalToolGuard(limited, { unattended: false, runId: run });
    const hooks = externalSpendHooks(limited, run);
    const call = id();
    assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, call)));
    await failed(hooks, "search", call, error, interrupted);
    assert.equal(heldUsd(name), 0, error);
    assert.deepEqual(readExternalSpend().filter((e) => e.runId === run).map((e) => [e.usd, e.reserveUsd]), lost ? [[1, 1]] : [], error);
    assert.equal(denied(await pre(guard, "search", { max_results: 5 }, id())), lost, `${error}: the call ${lost ? "counts" : "was given back"}`);
    settleRun(run);
  }
});

test("an agent that retries calls whose answers are lost runs into the cap", async () => {
  const capped = servers({ maxUsdPerRun: 2.5 });
  const run = runName();
  const guard = externalToolGuard(capped, { unattended: false, runId: run });
  const hooks = externalSpendHooks(capped, run);
  for (const call of ["l1", "l2"]) {
    assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, call)));
    await failed(hooks, "search", call, LOST[0]);
  }
  const refused = reasonOf(await pre(guard, "search", { max_results: 5 }, "l3"));
  assert.match(refused, /cap of \$2\.50/);
  assert.match(refused, /next message starts a new run/, "the agent must not take the refusal for a lasting one");
});

test("a run that ends while its entries cannot be written keeps what they cost under the month's cap", async () => {
  const capped = servers({ maxUsdPerMonth: 1.2 });
  const recorder = new RunRecorder({ kind: "task", title: "no disk" });
  const hooks = externalSpendHooks(capped, recorder.id);
  await pre(externalToolGuard(capped, { unattended: false, runId: recorder.id }), "search", { max_results: 5 }, "n1");
  const real = fs.appendFileSync;
  mock.method(fs, "appendFileSync", (...args: Parameters<typeof fs.appendFileSync>) => {
    if (args[0] === EXTERNAL_SPEND_LOG) throw new Error("disk full");
    real(...args);
  });
  recorder.finish("stopped");
  mock.restoreAll();
  assert.equal(heldUsd(name), 1, "what could not be written stays held");
  assert.ok(denied(await pre(externalToolGuard(capped, { unattended: false, runId: runName() }), "search", { max_results: 5 }, id())));
  await answer(hooks, "search", asContent(json({ data: [{}] })), "n1");
  await failed(hooks, "search", "n1");
  assert.equal(heldUsd(name), 1, "a late answer changes nothing");
  assert.deepEqual(readExternalSpend(), []);
  settleRun(recorder.id);
  assert.equal(heldUsd(name), 0);
  assert.deepEqual(readExternalSpend().map((e) => e.usd), [1]);
});

test("the checks run in one order, and a call refused at a later step gives back what an earlier one took", async () => {
  const both = servers({ maxUsdPerRun: 1.5 }, spendOf({ search: { priceUsd: 0.01, perResult: PRICES, reserveUsd: 1, maxArg: { max_results: 25 }, maxPerRun: 2 } }));
  const run = runName();
  const guard = externalToolGuard(both, { unattended: false, runId: run });
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "o1")));
  const capRefused = await pre(guard, "search", { max_results: 5 }, "o2");
  assert.match(reasonOf(capRefused), /cap of \$1\.50/, "the call limit of 2 still has room, the cap does not");
  assert.match(reasonOf(await pre(guard, "search", { max_results: 5 }, "o2b")), /cap of \$1\.50/, "and the call the cap refused was not counted against the limit");
  const hooks = externalSpendHooks(both, run);
  await failed(hooks, "search", "o1");
  assert.ok(!denied(await pre(guard, "search", { max_results: 5 }, "o3")), "the refused call gave its count back, so the two calls left fit the limit");
  assert.ok(denied(await pre(guard, "search", { max_results: 99 }, "o4")), "the argument is checked before any other");
});

test("the file is refused for perResult without reserveUsd, a negative price, a bad path, caps that are not positive and an unpriced tool under a cap", () => {
  const bad = (entry: object, spend: object, message: RegExp) => assert.throws(() => servers(entry, spend), (err) => err instanceof InvalidExternalServers && message.test(err.message));
  bad({}, { search: { perResult: { data: 0.1 } } }, /spend perResult for search needs reserveUsd/);
  bad({}, { search: { perResult: { data: 0.1 }, reserveUsd: 0 } }, /needs reserveUsd above 0/);
  bad({}, { search: { priceUsd: 0.01, perResult: { data: 0.01 }, reserveUsd: 0.25, maxArg: { max_results: 25 } } }, /reserveUsd for search must be at least 0\.26/);
  bad({}, { search: { perResult: { data: 0.01, "includes.users": 0.01 }, reserveUsd: 0.25, maxArg: { max_results: 25 } } }, /reserveUsd for search must be at least 0\.5/);
  servers({}, { search: { priceUsd: 0.01, perResult: { data: 0.01, "includes.users": 0.002 }, reserveUsd: 0.31, maxArg: { max_results: 25 } } });
  bad({}, { search: { priceUsd: 10, reserveUsd: 1 } }, /reserveUsd for search must be at least its priceUsd/);
  bad({}, { search: { perResult: { data: -0.1 }, reserveUsd: 1 } }, /perResult for search must price data at a number of at least 0/);
  bad({}, { search: { priceUsd: -1 } }, /priceUsd for search/);
  bad({}, { search: { reserveUsd: -1 } }, /reserveUsd for search/);
  for (const path of ["", "data.", ".data", "data..x", "data[0]", "a b", "data.0 "]) {
    bad({}, { search: { perResult: { [path]: 0.1 }, reserveUsd: 1 } }, /is not names joined by dots/);
  }
  bad({}, { search: { perResult: {}, reserveUsd: 1 } }, /perResult for search must be an object/);
  bad({}, { search: { perResult: [0.1], reserveUsd: 1 } }, /perResult for search/);
  for (const cap of [0, -1, "5", null, Number.NaN]) {
    bad({ maxUsdPerRun: cap }, spendOf(), /maxUsdPerRun must be a number above 0/);
    bad({ maxUsdPerMonth: cap }, spendOf(), /maxUsdPerMonth must be a number above 0/);
  }
  bad({ maxUsdPerMonth: 5 }, { search: { priceUsd: 0 }, lookup: { priceUsd: 0 } }, /a cap needs a price for every tool, and post has none/);
  bad({ maxUsdPerRun: 5 }, { search: { priceUsd: 0 }, lookup: { maxPerRun: 1 }, post: { priceUsd: 0 } }, /and lookup has none/);
  for (const ceiling of [0, -1, 2.5, "25", null]) bad({}, { search: { priceUsd: 0, maxArg: { max_results: ceiling } } }, /maxArg for search must give max_results a whole number of at least 1/);
  bad({}, { search: { priceUsd: 0, maxArg: {} } }, /maxArg for search must be an object/);
  const fine = servers({ maxUsdPerRun: 1, maxUsdPerMonth: 10 }, { search: { priceUsd: 0 }, lookup: { perResult: { a: 1 }, reserveUsd: 1 }, post: { priceUsd: 0.5 } });
  assert.deepEqual([fine[0]?.maxUsdPerRun, fine[0]?.maxUsdPerMonth], [1, 10]);
  assert.deepEqual(fine[0]?.spend.lookup, { perResult: { a: 1 }, reserveUsd: 1 });
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, json({ x: { ...base, maxUsdPerMonth: 5, spend: { search: { priceUsd: 0 } } } }));
  assert.throws(() => loadExternalServers(), /lookup has none/);
});

test("spend_query shows each server that has a monthly cap with what this month has used of it", async () => {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, json({ x: { ...base, maxUsdPerMonth: 10, spend: { search: { priceUsd: 0 }, lookup: { priceUsd: 0 }, post: { priceUsd: 0 } } }, y: { ...base, spend: { search: { priceUsd: 1 } } } }));
  const now = new Date();
  const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 15, 12);
  const entry = (server: string, usd: number, at: Date) => json({ at: at.toISOString(), runId: "r", server, tool: "search", units: 1, usd, estimated: true });
  fs.mkdirSync(path.dirname(EXTERNAL_SPEND_LOG), { recursive: true });
  fs.writeFileSync(EXTERNAL_SPEND_LOG, [entry("x", 2.5, now), entry("x", 4, lastMonth), entry("y", 1, now)].join("\n") + "\n");
  const def = alfredToolDefinitions(appOutbound(), undefined, undefined, undefined, false, true).find((d) => d.name === "spend_query");
  assert.ok(def);
  const handler = def.handler as unknown as (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  const result = await handler({ period: "month", group_by: "server" }, {});
  assert.equal(result.isError, undefined);
  const text = result.content.map((c) => c.text).join("\n");
  assert.match(text, /monthly cap of x: \$2\.50 of \$10\.00 used this month/);
  assert.doesNotMatch(text, /monthly cap of y/);
  assert.match(text, /x: \$2\.50 \(1 calls\)/);
});
