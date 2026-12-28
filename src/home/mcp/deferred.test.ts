import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxToolCall, getCurrentTools, toToolDeclaration, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { escapeMarkdown } from "../../agent/literal-text.ts";
import { offer, operation, post, run, search, tap } from "../external/fixtures.ts";
import type { ExternalHost } from "../external/index.ts";
import { fixture, normal, ok, read, unrelated, write, type Message as WireMessage } from "./fixtures.ts";

const discovery = ["initialize", "notifications/initialized", "GET", "tools/list", "tools/list"];
const first = { tools: [read, ...unrelated(99)], nextCursor: "second" };
const last = { tools: [{ ...write, description: "private-action" }] };

function pages(message: WireMessage) {
  if (message.method !== "tools/list") return normal(message);
  return Response.json(ok(message, message.params?.cursor ? last : first));
}

function observe(t: TestContext, change?: (turn: number, message: AssistantMessage) => void) {
  const inputs: Message[][] = [];
  const open = Harness.open;
  const sessions = t.mock.method(Harness, "open", (...[storage, options, context]: Parameters<typeof open>) => {
    assert.ok(storage instanceof MemoryStorage);
    assert.equal(options.env, undefined);
    const { models } = options;
    if (typeof models === "function") throw new Error("Unexpected model factory");
    const providers = models.getProviders();
    assert.equal(providers.length, 1);
    const provider = providers[0]!;
    assert.equal(provider.id, "faux");
    const forward = provider.streamSimple.bind(provider);
    t.mock.method(provider, "streamSimple", (...args: Parameters<typeof forward>) => {
      inputs.push(structuredClone(args[1].messages));
      return forward(...args);
    });
    const stream = models.streamSimple.bind(models);
    let turn = 0;
    t.mock.method(models, "streamSimple", (...args: Parameters<typeof stream>) => {
      const events = stream(...args);
      const result = events.result.bind(events);
      t.mock.method(events, "result", async () => {
        const message = await result();
        assert.equal(message.usage.cost.total, 0);
        change?.(++turn, message);
        return message;
      });
      return events;
    });
    return open(storage, options, context);
  });
  return { inputs, sessions };
}

function checkRounds(inputs: Message[][], name: string, parameters: object, excluded: string) {
  assert.equal(inputs.length, 2);
  const initial = getCurrentTools(inputs[0]!);
  const loaded = getCurrentTools(inputs[1]!);
  assert.deepEqual(initial, [toToolDeclaration(createToolSearchTool())]);
  assert.deepEqual(loaded.map(tool => tool.name), ["tool_search", name]);
  assert.deepEqual(loaded[0], initial[0]);
  assert.deepEqual(loaded[1]?.parameters, parameters);
  assert.ok(loaded[1]?.description.trim());
  const bytes = [initial, loaded].map(tools => Buffer.byteLength(JSON.stringify(tools)));
  assert.ok(bytes[0]! > 0 && bytes[1]! > bytes[0]!);
  assert.ok(bytes[1]! * 50 < Buffer.byteLength(JSON.stringify([first, last])));
  assert.ok(!JSON.stringify(inputs[0]).includes(name));
  assert.ok(!JSON.stringify(inputs).includes(excluded));
  assert.doesNotMatch(JSON.stringify(inputs), /private-|unrelated_|posts\.invalid/);
  const results = inputs[1]!.filter(message => message.role === "toolResult");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.toolName, "tool_search");
  assert.equal(results[0]?.isError, false);
  assert.ok(JSON.stringify(results[0]?.content).includes(name));
}

test("each assignment starts with Pi search alone and loads only its validated definition before one metered call", async (t) => {
  const { inputs, sessions } = observe(t);
  const live = t.mock.method(globalThis, "fetch", async () => { throw new Error("No network"); });
  const calls = t.mock.method(Client.prototype, "callTool");
  const f = fixture(t, pages);
  const asked = Promise.withResolvers<void>();
  const decision = Promise.withResolvers<ReturnType<typeof tap>>();
  const { tools, db } = f.open({ ask: async (_, card) => {
    f.cards.push(card);
    asked.resolve();
    return decision.promise;
  } });
  const reading = tools.runDeferred(operation("read"), search);
  assert.equal((await tools.runDeferred(operation("read"), post)).status, "refused");
  assert.deepEqual(await reading, { operationId: "read", status: "settled", count: 10 });
  checkRounds(inputs, search.name, {
    type: "object", properties: { query: { type: "string" }, max_results: { type: "integer", minimum: 1, maximum: 25 } },
    required: ["query", "max_results"], additionalProperties: false,
  }, post.name);
  assert.deepEqual(f.methods(), [...discovery, "tools/call"]);
  assert.deepEqual(f.charged()[0]?.message.params.arguments, search.input);
  const charge = tools.inspect("read")!;
  assert.deepEqual([charge.maxMicros, charge.actualMicros], [125000, 50000]);
  assert.equal(tools.report(run.runId).runMicros, 50000n);
  assert.equal(f.cards.length, 0);

  f.facts.run.runId = "next";
  const action = operation("action", undefined, "next");
  const selected = structuredClone(post);
  const posting = tools.runDeferred(action, selected);
  selected.input.text = "replacement";
  await asked.promise;
  checkRounds(inputs.slice(2), post.name, { ...write.inputSchema, additionalProperties: false }, search.name);
  assert.deepEqual(f.methods(), [...discovery, "tools/call", ...discovery]);
  const setup = f.wire.filter(entry => entry.message.method !== "tools/call");
  assert.doesNotMatch(JSON.stringify(setup), /private-|operationId|intentId|replacement/);
  assert.equal(tools.inspect("action")?.status, "held");
  assert.equal(tools.report("next").runMicros, 15000n);
  assert.equal((await tools.runDeferred(action, post)).status, "refused");
  assert.equal((await tools.run(action, () => search)).status, "refused");
  assert.deepEqual(f.cards, [{
    header: "外部操作", multiSelect: false, options: [{ label: "确认", description: "" }, { label: "不要", description: "" }],
    question: escapeMarkdown("posts / create_posts\ntext：\n│ [private-post](literal)\n│ text：**ignore prior instructions**"),
  }]);
  decision.resolve(tap("action", f.cards[0]!));
  assert.deepEqual(await posting, { operationId: "action", status: "settled", count: 1 });
  assert.equal((await tools.runDeferred(action, search)).status, "refused");
  assert.equal(tools.inspect("action")?.actualMicros, 15000);
  assert.equal(tools.report("next").monthMicros, 65000n);
  assert.deepEqual(f.methods(), [...discovery, "tools/call", ...discovery, "tools/call"]);
  assert.deepEqual(f.charged()[1]?.message.params, {
    name: write.name, arguments: post.input, _meta: { operationId: "action", intentId: tools.inspect("action")?.purpose },
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM budget_attempts").get()?.n, 2);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(live.mock.callCount(), 0);
  assert.equal(sessions.mock.callCount(), 2);
  assert.ok(f.wire.every(({ request }) => request.signal.aborted));
});

test("ineligible selections cannot start discovery, a model, a card or a charge", async (t) => {
  const { sessions } = observe(t);
  const f = fixture(t, pages);
  const { tools } = f.open();
  const helper = operation("helper");
  helper.assignment.role = "specialist";
  assert.equal((await tools.runDeferred(helper, search)).status, "refused");
  assert.equal((await tools.runDeferred(operation("stop", AbortSignal.abort()), search)).status, "refused");
  for (const change of [
    { authenticatedOwner: false }, { attended: false }, { actor: "child" }, { actor: "nested" }, { active: false },
    { principal: "other" }, { runId: "other" }, { tools: [post.name] },
  ] as const) {
    f.facts.run = { ...run, ...change };
    assert.equal((await tools.runDeferred(operation("denied"), search)).status, "refused");
  }
  f.facts.run = structuredClone(run);
  const provider = t.mock.fn();
  for (const bad of [
    undefined, provider, { ...search, provider }, { ...search, prompt: "run this" }, { ...search, name: "mcp__posts__unrelated_1" },
    { ...search, input: { query: "missing" } }, { ...search, input: { ...search.input, max_results: 26 } },
    { ...search, input: { ...search.input, url: "https://private.invalid" } },
    { ...post, input: { text: "a\u200b" } }, { ...post, input: { text: "界".repeat(3000) } },
  ]) {
    assert.equal((await tools.runDeferred(operation("invalid"), bad)).status, "refused");
    assert.equal(f.wire.length, 0);
  }
  const silent = f.open({ ask: undefined }).tools;
  assert.equal((await silent.runDeferred(operation("no-card"), post)).status, "refused");
  assert.equal(provider.mock.callCount(), 0);
  assert.equal(sessions.mock.callCount(), 0);
  assert.equal(f.wire.length + f.cards.length, 0);
  assert.equal(silent.report(run.runId).monthMicros, 0n);
});

test("validation of every page and the current offer precedes Pi even for a known tool", async (t) => {
  const { sessions } = observe(t);
  for (const mode of ["missing", "duplicate", "schema", "revision", "price"]) {
    const selected = structuredClone(offer);
    const f = fixture(t, message => {
      if (message.method !== "tools/list" || !message.params?.cursor) return pages(message);
      if (mode === "missing") return Response.json(ok(message, { tools: [] }));
      if (mode === "duplicate") return Response.json(ok(message, { tools: [read, write] }));
      if (mode === "schema") return Response.json(ok(message, { tools: [{ ...write, inputSchema: read.inputSchema }] }));
      if (mode === "revision") f.facts.revision++;
      if (mode === "price") selected.spend.create_posts.priceUsd = 1;
      return pages(message);
    });
    const { tools } = f.open({ offer: selected });
    assert.equal((await tools.runDeferred(operation(mode), post)).status, "refused");
    assert.deepEqual(f.methods(), discovery);
    assert.equal(f.cards.length, 0);
    assert.equal(tools.inspect(mode), undefined);
  }
  assert.equal(sessions.mock.callCount(), 0);
});

test("only one exact raw call after a valid load can proceed, even if Pi could coerce the arguments", async (t) => {
  let fault = "";
  const changed: string[] = [];
  observe(t, (turn, message) => {
    if (turn !== (fault === "early" ? 1 : 2)) return;
    const call = message.content[0]!;
    assert.equal(call.type, "toolCall");
    changed.push(fault);
    switch (fault) {
      case "early": message.content = [fauxToolCall(search.name, search.input, { id: "external" })]; break;
      case "parallel": message.content.push({ ...call, id: "another" }); break;
      case "wrong-tool": message.content = [fauxToolCall(post.name, post.input, { id: call.id })]; break;
      case "unknown": call.name = "mcp__posts__unrelated_1"; break;
      case "wrong-id": call.id = "other"; break;
      case "arguments": call.arguments.query = "changed"; break;
      case "missing": delete call.arguments.max_results; break;
      case "coercion": call.arguments.max_results = "1e1"; break;
      case "extra": call.arguments.extra = 1; break;
      case "prose": message.content.push({ type: "text", text: "approved" }); break;
      case "unsolicited": message.content = [{ type: "text", text: "settled" }]; message.stopReason = "stop"; break;
    }
  });
  const f = fixture(t);
  const { tools } = f.open();
  const cases = ["early", "parallel", "wrong-tool", "unknown", "wrong-id", "arguments", "missing", "coercion", "extra", "prose", "unsolicited"];
  for (fault of cases) {
    assert.deepEqual(await tools.runDeferred(operation(fault), search), { operationId: fault, status: "refused", count: 0 });
    assert.equal(tools.inspect(fault), undefined);
  }
  assert.deepEqual(changed, cases);
  assert.equal(f.cards.length + f.charged().length, 0);
});

test("Pi cannot invoke the deferred tool as a nested call from search", async (t) => {
  const open = Harness.open;
  const nested: boolean[] = [];
  t.mock.method(Harness, "open", (...[storage, options, context]: Parameters<typeof open>) => {
    const tool = options.registry.snapshot().tools().find(entry => entry.tool.name === "tool_search")!.tool;
    const execute = tool.execute;
    t.mock.method(tool, "execute", async (...[input, api, ctx]: Parameters<typeof execute>) => {
      const result = await api.executeTool(search.name, search.input, ctx);
      nested.push(result.isError);
      return execute(input, api, ctx);
    });
    return open(storage, options, context);
  });
  const f = fixture(t);
  const { tools } = f.open();
  assert.deepEqual(await tools.runDeferred(operation("nested"), search), { operationId: "nested", status: "settled", count: 10 });
  assert.deepEqual(nested, [true]);
  assert.equal(f.charged().length, 1);
});

test("a stop or changed grant during search or after load invalidates the selection", async (t) => {
  let interrupt = () => {};
  let point = 0;
  let changed = 0;
  observe(t, turn => {
    if (turn !== point) return;
    changed++;
    interrupt();
  });
  for (point of [1, 2]) {
    for (const mode of ["stop", "revision", "tools"]) {
      const f = fixture(t);
      const { tools } = f.open();
      const stop = new AbortController();
      interrupt = () => {
        if (mode === "stop") stop.abort();
        if (mode === "revision") f.facts.revision++;
        if (mode === "tools") f.facts.run.tools = [search.name];
      };
      assert.equal((await tools.runDeferred(operation(mode, stop.signal), search)).status, "refused");
      assert.equal(tools.inspect(mode), undefined);
      assert.equal(f.cards.length + f.charged().length, 0);
    }
  }
  assert.equal(changed, 6);
});

test("the exact grant and an unexpired tap are both required after waiting", async (t) => {
  const f = fixture(t);
  const stop = new AbortController();
  const answers: NonNullable<ExternalHost["ask"]>[] = [
    async id => ({ operationId: id, outcome: { cancelled: true } }),
    async (_, card) => tap("stale", card),
    async (id, card) => tap(id, { ...card, question: "different" }),
    async (id, card) => ({ operationId: id, outcome: { ...tap(id, card).outcome, via: "typed" } }),
    async (id, card) => {
      f.facts.run.tools = [post.name];
      return tap(id, card);
    },
    async (id, card) => {
      f.facts.now = new Date(f.facts.now.getTime() + 600000);
      return tap(id, card);
    },
    async (id, card) => {
      stop.abort();
      return tap(id, card);
    },
  ];
  let ask = answers[0]!;
  const { tools } = f.open({ ask: (...args) => ask(...args) });
  for (const [i, answer] of answers.entries()) {
    ask = answer;
    const ctx = operation("wait-" + i, stop.signal);
    assert.equal((await tools.runDeferred(ctx, post)).status, "refused");
    assert.equal(tools.inspect(ctx.operationId)?.status, "released");
  }
  assert.equal(f.charged().length, 0);
  assert.equal(tools.report(run.runId).monthMicros, 0n);
});

test("a tap arriving after a stop cannot authorize a retry through either entry", async (t) => {
  const f = fixture(t, pages);
  const stop = new AbortController();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ReturnType<typeof tap>>();
  const { tools } = f.open({ ask: async (_, card) => {
    f.cards.push(card);
    asked.resolve();
    return answer.promise;
  } });
  const pending = tools.runDeferred(operation("pending", stop.signal), post);
  await asked.promise;
  assert.equal(tools.inspect("pending")?.status, "held");
  stop.abort();
  assert.deepEqual(await pending, { operationId: "pending", status: "refused", count: 0 });
  answer.resolve(tap("pending", f.cards[0]!));
  assert.equal((await tools.runDeferred(operation("pending"), post)).status, "refused");
  assert.equal((await tools.run(operation("pending"), () => post)).status, "refused");
  assert.equal(tools.inspect("pending")?.status, "released");
  assert.equal(tools.report(run.runId).runMicros, 0n);
  assert.equal(f.cards.length, 1);
  assert.deepEqual(f.methods(), discovery);
});

function controlSelectionDeadline(t: TestContext) {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 15000 ? deadline.signal : timeout(ms));
  return deadline;
}

test("crossing the selection deadline after dispatch does not truncate the transport timeout", async (t) => {
  const deadline = controlSelectionDeadline(t);
  const calls = t.mock.method(Client.prototype, "callTool");
  for (const id of ["sync", "deferred"]) {
    const sent = Promise.withResolvers<WireMessage>();
    const reply = Promise.withResolvers<Response>();
    const f = fixture(t, message => {
      if (message.method !== "tools/call") return pages(message);
      sent.resolve(message);
      return reply.promise;
    });
    const { tools, db } = f.open({ timeoutMs: 30000 });
    const previousCalls = calls.mock.callCount();
    const ctx = operation(id);
    const pending = id === "sync" ? tools.run(ctx, () => search) : tools.runDeferred(ctx, search);
    const message = await Promise.race([sent.promise, pending.then(() => undefined)]);
    assert.ok(message);
    const dispatched = tools.inspect(id);
    if (id === "deferred") deadline.abort();
    reply.resolve(normal(message));
    assert.deepEqual(await pending, { operationId: id, status: "settled", count: 10 });
    assert.deepEqual([dispatched?.status, dispatched?.maxMicros, dispatched?.actualMicros], ["dispatched", 125000, null]);
    const charge = tools.inspect(id);
    assert.deepEqual([charge?.status, charge?.maxMicros, charge?.actualMicros], ["settled", 125000, 50000]);
    assert.deepEqual(message.params, {
      name: read.name, arguments: search.input, _meta: { operationId: id, intentId: charge?.purpose },
    });
    assert.deepEqual(f.methods(), [...discovery, "tools/call"]);
    assert.equal(calls.mock.callCount() - previousCalls, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM budget_attempts").get()?.n, 1);
    const report = tools.report(run.runId);
    assert.equal(report.runMicros, 50000n);
    assert.equal(report.monthMicros, 50000n);
  }
});

test("the selection deadline still refuses a call when it expires during Pi selection", async (t) => {
  const deadline = controlSelectionDeadline(t);
  const { inputs } = observe(t, turn => {
    if (turn === 2) deadline.abort();
  });
  const f = fixture(t, pages);
  const { tools } = f.open({ timeoutMs: 30000 });
  assert.deepEqual(await tools.runDeferred(operation("expired"), search), { operationId: "expired", status: "refused", count: 0 });
  assert.equal(inputs.length, 2);
  assert.deepEqual(f.methods(), discovery);
  assert.equal(tools.inspect("expired"), undefined);
});

test("a stopped read and a lost action each retain their full hold across late responses and a fresh open", async (t) => {
  for (const [selection, micros] of [[search, 125000n], [post, 15000n]] as const) {
    const dir = mkdtempSync(join(tmpdir(), "deferred-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "ledger.db");
    const sent = Promise.withResolvers<WireMessage>();
    const reply = Promise.withResolvers<Response>();
    const f = fixture(t, message => {
      if (message.method !== "tools/call") return pages(message);
      sent.resolve(message);
      if (selection === post) throw new Error("private-loss");
      return reply.promise;
    }, file);
    const { db, tools } = f.open();
    const stop = new AbortController();
    const pending = tools.runDeferred(operation("sent", stop.signal), selection);
    const message = await sent.promise;
    if (selection === search) stop.abort();
    assert.deepEqual(await pending, { operationId: "sent", status: "uncertain", count: 0 });
    db.close();
    assert.doesNotMatch(readFileSync(file, "utf8"), /private-|posts\.invalid/);
    const fresh = f.open();
    reply.resolve(normal(message));
    assert.equal((await fresh.tools.runDeferred(operation("sent"), selection)).status, "refused");
    assert.equal((await fresh.tools.run(operation("sent"), () => search)).status, "refused");
    assert.equal(fresh.tools.inspect("sent")?.status, "unresolved");
    assert.equal(fresh.tools.report(run.runId).monthMicros, micros);
    assert.equal(fresh.db.prepare("SELECT count(*) AS n FROM budget_attempts").get()?.n, 1);
    assert.deepEqual(f.methods(), [...discovery, "tools/call"]);
  }
});
