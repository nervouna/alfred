import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { createModels, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

import { ModelPolicy, type Adapter, type Assignment, type Choice, type ModelRequest, type PublicFact } from "../models/index.ts";
import { readProviderResult, type ProviderResult } from "./index.ts";

const models = createModels();
models.setProvider(deepseekProvider());
models.setProvider(openaiProvider());
const openai: Choice = { provider: "openai", model: "gpt-6-luna", disclose: ["text", "tool"] };
const deepseek: Choice = { provider: "deepseek", model: "deepseek-flash", disclose: ["text", "tool"] };
const turn: Assignment = { principal: "owner", bot: "one", conversation: "chat", role: "primary", turn: "first" };
const question = { kind: "text", ref: "ask", speaker: "owner", text: "Find the title" } satisfies PublicFact;
const hidden = "private-sentinel";
const text = "I can't help with that.";
const refusal = { type: "refusal", refusal: hidden };
const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 4 }, output_tokens: 3, total_tokens: 15 };
const baseUrl = "http://127.0.0.1:1";

function message(part = { type: "output_text", text }) {
  return { type: "message", role: "assistant", status: "completed", id: hidden, content: [part] };
}

const output = { type: "response.output_item.done", output_index: 0, item: message() };
const completed = { type: "response.completed", response: { status: "completed", id: hidden, output: [message()], usage } };

function events(...items: object[]) {
  return new Response(items.map(item => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function chat(reason: string, delta: object) {
  return events(
    { id: hidden, choices: [{ index: 0, delta, finish_reason: null }], usage: null },
    {
      id: hidden, choices: [{ index: 0, delta: {}, finish_reason: reason }],
      usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
    },
  );
}

function context(request: ModelRequest): Context {
  const messages: Context["messages"] = [];
  const assistant = {
    role: "assistant", provider: "history", model: "history", api: "openai-completions", timestamp: 0,
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } as const;
  for (const fact of request.facts) {
    if (fact.kind === "text") {
      if (fact.speaker === "owner") messages.push({ role: "user", content: fact.text, timestamp: 0 });
      else messages.push({ ...assistant, stopReason: "stop", content: [{ type: "text", text: fact.text }] });
    } else if (fact.kind === "tool" && fact.outcome.state !== "uncertain") {
      messages.push({
        ...assistant, stopReason: "toolUse",
        content: [{ type: "toolCall", id: fact.ref, name: fact.name, arguments: { text: fact.input.text } }],
      });
      messages.push({
        role: "toolResult", toolCallId: fact.ref, toolName: fact.name, isError: fact.outcome.state === "error",
        content: [{ type: "text", text: fact.outcome.text }], timestamp: 0,
      });
    } else {
      throw new Error("Unsupported fixture fact");
    }
  }
  return { messages };
}

function fixture(choice: Choice, respond: () => Response, afterEvent?: () => Promise<void>) {
  const { provider, model } = choice;
  const selected = models.getModel(provider, model);
  assert.ok(selected);
  const target = { ...selected, baseUrl };
  const path = provider === "openai" ? "/responses" : "/chat/completions";
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const attempts: string[] = [];
  const signals: AbortSignal[] = [];
  const results: ProviderResult[] = [];
  const replies: AssistantMessage[] = [];
  const controller = new AbortController();
  const adapter: Adapter = {
    provider, model, capabilities: ["text", "tool"],
    async invoke(request, id) {
      attempts.push(id);
      const result = await readProviderResult(controller.signal, async options => {
        signals.push(options.signal);
        const reply = await models.complete(target, context(request), {
          ...options, apiKey: "synthetic-key", maxTokens: request.maxOutputTokens,
          async onProviderStreamEvent(value, target) {
            await options.onProviderStreamEvent?.(value, target);
            await afterEvent?.();
          },
          async fetch(input, init) {
            const outgoing = new Request(input, init);
            const body = await outgoing.json() as Record<string, unknown>;
            requests.push({ url: outgoing.url, body });
            assert.equal(outgoing.url, baseUrl + path);
            return respond();
          },
        });
        replies.push(reply);
        return reply;
      });
      results.push(result);
      return result.outcome;
    },
  };
  async function run() {
    const db = new DatabaseSync(":memory:");
    try {
      const policy = new ModelPolicy(db, () => 1);
      assert.ok(policy.ownerDecision(policy.propose(turn, choice, 10), "accept"));
      const facts = [{ assignment: turn, provider, model, fact: question }];
      const attempt = await policy.attempt(turn, facts, adapter);
      const result = results[0]!;
      if (result.outcome.kind === "answer") {
        assert.equal(attempt.answer, result.outcome.text);
      } else {
        assert.equal(attempt.status, "blocked");
        assert.equal(attempt.reason, result.outcome.kind);
        assert.deepEqual(await policy.attempt(turn, facts, adapter), attempt);
      }
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.url, baseUrl + path);
      assert.doesNotMatch(JSON.stringify([attempt, result]), /private-sentinel|synthetic-key/);
      return result;
    } finally {
      db.close();
    }
  }
  return { adapter, requests, attempts, signals, results, replies, controller, run };
}

test("a refusal at any Responses stage overrides provisional text and Pi's normal stop", async () => {
  const refused = { ...message(), content: [refusal] };
  const stream = fixture(openai, () => events(
    { type: "response.output_item.added", output_index: 0, item: { ...message(), status: "in_progress", content: [] } },
    { type: "response.refusal.delta", output_index: 0, content_index: 0, delta: hidden },
    { ...output, item: refused },
    { ...completed, response: { ...completed.response, output: [refused] } },
  ));
  assert.equal((await stream.run()).outcome.kind, "refusal");
  assert.equal(stream.replies[0]?.stopReason, "stop");
  const normalized = stream.replies[0]?.content[0];
  assert.ok(normalized?.type === "text" && normalized.text === hidden);

  for (const frames of [
    [output, { type: "response.refusal.delta", delta: hidden }, completed],
    [output, { type: "response.refusal.done", refusal: hidden }, completed],
    [output, { type: "response.content_part.done", part: refusal }, completed],
    [{ ...output, item: refused }, completed],
    [output, { ...completed, response: { ...completed.response, output: [refused] } }],
  ]) {
    const fake = fixture(openai, () => events(...frames));
    const result = await fake.run();
    assert.equal(fake.replies[0]?.stopReason, "stop");
    assert.equal(fake.replies[0]?.content[0]?.type, "text");
    assert.equal(result.outcome.kind, "refusal");
    assert.equal(result.usage?.totalTokens, 15);
    assert.equal(result.usage?.cacheRead, 4);
    assert.ok(result.usage?.costUsd);
  }
});

test("filtered, failed, incomplete and interrupted responses never publish partial answers", async () => {
  const failed = { status: "failed", error: { message: hidden }, usage };
  const incomplete = (reason: string) => ({
    type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason }, usage },
  });
  const blocked = await fixture(openai, () => events(output, incomplete("content_filter"))).run();
  assert.equal(blocked.outcome.kind, "refusal");
  const short = await fixture(openai, () => events(output, incomplete("max_output_tokens"))).run();
  assert.deepEqual(short.outcome, { kind: "transport", reason: "incomplete" });
  assert.equal(short.usage?.totalTokens, 15);
  const failure = await fixture(openai, () => events(output, { type: "response.failed", response: failed })).run();
  assert.equal(failure.outcome.kind, "transport");
  assert.equal(failure.usage?.totalTokens, 15);
  assert.equal(failure.usage?.costUsd, null);
  for (const respond of [
    () => events(output),
    () => events(output, { ...completed, response: { ...completed.response, output: [], usage: null } }),
    () => events(output, {
      ...completed, response: { ...completed.response, output: [{ ...message(), status: "failed" }], usage: null },
    }),
    () => events(output, {
      ...completed, response: { ...completed.response, output: [message({ type: "output_text", text: "different" })], usage: null },
    }),
    () => events(output, { type: "response.completed", response: { status: "in_progress" } }),
    () => new Response(hidden, { status: 403 }),
    () => new Response(hidden, { status: 503 }),
    () => new Response(null, { status: 307, headers: { location: baseUrl + "/elsewhere" } }),
  ]) {
    const result = await fixture(openai, respond).run();
    assert.equal(result.outcome.kind, "transport");
    assert.equal(result.usage, null);
  }
  const timeout = await fixture(openai, () => new Response(hidden, { status: 408 })).run();
  assert.deepEqual(timeout.outcome, { kind: "timeout" });
  const filtered = await fixture(deepseek, () => chat("content_filter", { content: hidden })).run();
  assert.equal(filtered.outcome.kind, "refusal");
  assert.equal(filtered.usage?.totalTokens, 8);
  const denied = await fixture(deepseek, () => chat("stop", { content: hidden, refusal: hidden })).run();
  assert.equal(denied.outcome.kind, "refusal");
  const truncated = await fixture(deepseek, () => chat("length", { content: hidden })).run();
  assert.deepEqual(truncated.outcome, { kind: "transport", reason: "incomplete" });
});

const commentary = { ...message({ type: "output_text", text: "Checking the title." }), id: "progress", phase: "commentary" };
const final = { ...message(), phase: "final_answer" };

function finish(...items: object[]) {
  return { ...completed, response: { ...completed.response, output: items } };
}

test("a completed commentary message alone cannot finish the assignment", async () => {
  const result = await fixture(openai, () => events({ ...output, item: commentary }, finish(commentary))).run();
  assert.equal(result.outcome.kind, "transport");
  assert.equal(result.usage?.totalTokens, 15);
});

test("only the final answer is portable when Responses includes commentary", async () => {
  const result = await fixture(openai, () => events(
    { ...output, item: commentary },
    { ...output, output_index: 1, item: final },
    finish(commentary, final),
  )).run();
  assert.deepEqual(result.outcome, { kind: "answer", text });
  assert.equal(result.usage?.totalTokens, 15);
});

test("conflicting or unknown phases and output after completion fail closed", async () => {
  const provisional = { ...final, phase: "commentary" };
  const unknown = { ...final, phase: "draft" };
  const added = { type: "response.output_item.added", output_index: 0, item: { ...provisional, status: "in_progress", content: [] } };
  for (const frames of [
    [added, { ...output, item: final }, finish(final)],
    [{ ...output, item: provisional }, finish(final)],
    [{ ...output, item: unknown }, finish(unknown)],
    [output, completed, { type: "response.output_text.delta", output_index: 0, delta: hidden }],
    [output, completed, completed],
  ]) {
    const result = await fixture(openai, () => events(...frames)).run();
    assert.equal(result.outcome.kind, "transport");
  }
});

test("Chat Completions cannot append content after a finish or its usage-only tail", async () => {
  const content = { id: hidden, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] };
  const stop = { id: hidden, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  const usageOnly = { id: hidden, choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } };
  for (const tail of [[content], [usageOnly, content], [stop]]) {
    const result = await fixture(deepseek, () => events(content, stop, ...tail)).run();
    assert.equal(result.outcome.kind, "transport");
  }
  const unknown = await fixture(deepseek, () => chat("unknown", { content: text })).run();
  assert.equal(unknown.outcome.kind, "transport");
});

test("Responses never treats provisional counters as the terminal receipt", async () => {
  const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  const created = { type: "response.created", response: { id: hidden, status: "in_progress", usage: zero } };
  for (const missing of [undefined, null]) {
    const response = { ...completed.response, usage: missing };
    const result = await fixture(openai, () => events(created, output, { ...completed, response })).run();
    assert.deepEqual(result, { outcome: { kind: "answer", text }, usage: null });
  }
  const interrupted = await fixture(openai, () => events(created, output)).run();
  assert.equal(interrupted.usage, null);
  const actual = await fixture(openai, () => events(created, output, completed)).run();
  assert.equal(actual.usage?.totalTokens, 15);
});

test("Chat Completions requires a final receipt and counts it once", async () => {
  const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const content = { id: hidden, choices: [{ index: 0, delta: { content: text }, finish_reason: null }], usage: zero };
  const stop = { id: hidden, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
  for (const missing of [undefined, null]) {
    const result = await fixture(deepseek, () => events(content, { ...stop, usage: missing })).run();
    assert.deepEqual(result, { outcome: { kind: "answer", text }, usage: null });
  }
  const interrupted = await fixture(deepseek, () => events(content)).run();
  assert.equal(interrupted.usage, null);
  const final = await fixture(deepseek, () => events({ ...content, usage: null }, { ...stop, usage: zero })).run();
  assert.equal(final.usage?.costUsd, 0);
  const tail = { id: hidden, choices: [], usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 } };
  const separate = await fixture(deepseek, () => events({ ...content, usage: null }, stop, tail)).run();
  assert.deepEqual(separate.outcome, { kind: "answer", text });
  assert.equal(separate.usage?.totalTokens, 8);
});

test("only consistent usage can support a cost, including a genuine reported zero", async () => {
  const plain = await fixture(deepseek, () => chat("stop", { content: text, reasoning_content: hidden })).run();
  assert.deepEqual(plain.outcome, { kind: "answer", text });
  assert.equal(plain.usage?.totalTokens, 8);
  assert.ok(plain.usage?.costUsd);
  assert.equal(plain.usage.costFromProvider, false);
  const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
  for (const invalid of [
    { ...zero, total_tokens: 1 }, { ...zero, total_tokens: undefined }, { ...zero, output_tokens: -1 },
    { ...zero, input_tokens_details: { cached_tokens: -1 } },
    { ...zero, output_tokens_details: { reasoning_tokens: -1 } },
    { ...usage, total_tokens: 16 }, { ...usage, input_tokens_details: { cached_tokens: 13 } },
    { ...usage, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 5 } },
  ]) {
    const response = { ...completed.response, usage: invalid };
    const result = await fixture(openai, () => events(output, { ...completed, response })).run();
    assert.equal(result.usage?.costUsd, null);
    assert.equal(result.usage?.consistent, false);
  }
});

test("overlapping attempts isolate refusals, reported zero, unknown usage, timeouts and cancellation", async t => {
  const started = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  t.after(() => waiting.resolve());
  const pending = fixture(openai, () => events({ type: "response.refusal.delta", delta: hidden }, output, completed), () => {
    started.resolve();
    return waiting.promise;
  });
  const first = pending.run();
  await started.promise;
  const noUsage = { ...completed.response, usage: undefined };
  const success = await fixture(openai, () => events(output, { type: "response.completed", response: noUsage })).run();
  assert.deepEqual(success, { outcome: { kind: "answer", text }, usage: null });
  const zero = { ...noUsage, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } };
  const reported = await fixture(openai, () => events(output, { type: "response.completed", response: zero })).run();
  assert.equal(reported.usage?.totalTokens, 0);
  assert.equal(reported.usage?.costUsd, 0);
  assert.equal(reported.usage?.consistent, true);
  for (const name of ["TimeoutError", "AbortError"]) {
    const aborted = fixture(openai, () => {
      aborted.controller.abort(new DOMException(hidden, name));
      return events(output, completed);
    });
    const result = await aborted.run();
    if (name === "TimeoutError") assert.deepEqual(result.outcome, { kind: "timeout" });
    else assert.deepEqual(result.outcome, { kind: "transport", reason: "cancelled" });
    assert.equal(aborted.signals[0]?.aborted, true);
  }
  waiting.resolve();
  assert.equal((await first).outcome.kind, "refusal");
  assert.equal(pending.signals[0]?.aborted, false);
});

test("a confirmed switch carries only approved roles and the paired call, then blocks until explicit resume", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const policy = new ModelPolicy(db, () => 1);
  const next = { ...turn, turn: "second" };
  const source = fixture(deepseek, () => chat("tool_calls", {
    reasoning_content: hidden,
    tool_calls: [{
      index: 0, id: "call_title", type: "function",
      function: { name: "lookup", arguments: JSON.stringify({ text: "title", signature: hidden }) },
    }],
  }));
  let respond = () => events(output, { type: "response.refusal.done", refusal: hidden }, completed);
  const destination = fixture(openai, () => respond());
  assert.ok(policy.ownerDecision(policy.propose(turn, deepseek, 10), "accept"));
  const original = policy.attempt(turn, [{ assignment: turn, ...deepseek, fact: question }], source.adapter);
  assert.ok(policy.ownerDecision(policy.propose(next, openai, 10), "accept"));
  assert.equal((await original).status, "blocked");
  assert.deepEqual(policy.inspect(turn)?.choice, deepseek);
  assert.equal(source.requests.length, 1);
  assert.deepEqual(source.requests[0]?.body.messages, [{ role: "user", content: question.text }]);
  assert.ok(source.replies[0]?.content.some(item => item.type === "thinking" && item.thinking === hidden));
  const tool = source.replies[0]?.content.find(item => item.type === "toolCall");
  assert.ok(tool && typeof tool.arguments.text === "string");
  const exchange = {
    kind: "tool", ref: tool.id, name: tool.name, input: { text: tool.arguments.text, signature: hidden },
    outcome: { state: "success", text: "Sample title", credential: hidden },
  } as const;
  const facts: PublicFact[] = [question, { kind: "text", speaker: "assistant", ref: "prior", text: "Looking up" }, exchange];
  const approved = facts.map(fact => ({ assignment: next, ...openai, fact, session: hidden }));
  const refusalResult = await policy.attempt(next, approved, destination.adapter);
  assert.equal(refusalResult.status, "blocked");
  assert.equal(refusalResult.reason, "refusal");
  assert.equal(policy.resume(next, "stale"), false);
  assert.deepEqual(await policy.attempt(next, approved, source.adapter), refusalResult);
  assert.equal(source.requests.length, 1);
  assert.deepEqual(await policy.attempt(next, approved, destination.adapter), refusalResult);
  assert.equal(destination.requests.length, 1);
  assert.ok(policy.resume(next, refusalResult.id));
  respond = () => events(output, completed);
  assert.equal((await policy.attempt(next, approved, destination.adapter)).answer, text);
  assert.equal(destination.requests.length, 2);
  assert.notEqual(destination.attempts[1], destination.attempts[0]);
  assert.notEqual(destination.signals[1], destination.signals[0]);
  assert.doesNotMatch(JSON.stringify([source.results, destination.results, destination.requests]), /private-sentinel|synthetic-key/);
  assert.equal(destination.requests[0]?.url, baseUrl + "/responses");
  assert.deepEqual(destination.requests[0], destination.requests[1]);
  const input = destination.requests[0]?.body.input;
  assert.ok(Array.isArray(input));
  assert.deepEqual(input[0], { role: "user", content: [{ type: "input_text", text: question.text }] });
  assert.equal(input[1].role, "assistant");
  assert.equal(input[1].content[0].text, "Looking up");
  assert.deepEqual(input.slice(2), [
    { type: "function_call", call_id: tool.id, name: tool.name, arguments: '{"text":"title"}', status: "completed" },
    { type: "function_call_output", call_id: tool.id, output: "Sample title" },
  ]);
});
