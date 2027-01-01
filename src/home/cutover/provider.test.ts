import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { prepareReply, type ReplyOptions } from "./provider.ts";

const model = "gpt-6.3-astra";
const key = "provider-test-token";
const answer = "你好，今天有太阳。";
const usage = {
  input_tokens: 100, output_tokens: 5, total_tokens: 105,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens_details: { reasoning_tokens: 1 },
};
const final = {
  type: "message", id: "msg_final", role: "assistant", phase: "final_answer", status: "completed",
  content: [{ type: "output_text", text: answer }],
};

function options(t: TestContext) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "pi-reply-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return {
    model, directory, requestId: randomUUID(), apiKey: key, signal: new AbortController().signal,
    instructions: "Answer in the same language.", maxOutputTokens: 1024,
    messages: [
      { role: "user", text: "今天几号？" },
      { role: "assistant", text: "周四。" },
      { role: "user", text: "早上好" },
    ],
  } satisfies ReplyOptions;
}

function events(...items: object[]) {
  const stream = items.map(item => "data: " + JSON.stringify(item) + "\n\n").join("");
  return new Response(stream + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function item(value: object, index = 0) {
  return { type: "response.output_item.done", item: value, output_index: index };
}

function terminal(changes: object = {}, status = "completed") {
  return {
    type: "response." + status,
    response: { id: "resp_private", model, status, service_tier: "default", output: [final], usage, ...changes },
  };
}

function verifyFiles(directory: string) {
  const files = readdirSync(directory);
  assert.ok(files.some(file => file.endsWith(".sqlite")));
  for (const file of files) {
    const path = join(directory, file);
    assert.equal(statSync(path).mode & 0o077, 0);
    assert.doesNotMatch(readFileSync(path, "utf8"), /provider-test-token|resp_private|private-content/);
  }
}

test("a single durable submission uses the reviewed request and records only its final answer", async t => {
  const input = options(t);
  const previous = structuredClone(input.messages);
  const calls: Request[] = [];
  const progress = {
    ...final, id: "msg_progress", phase: "commentary",
    content: [{ type: "output_text", text: "private-content" }],
  };
  const plan = prepareReply(input, async request => {
    calls.push(request);
    return events(item(progress), item(final, 1), terminal({ output: [progress, final] }));
  });
  input.messages[0]!.text = "changed";
  input.maxOutputTokens = 5000;
  assert.equal(calls.length, 0);
  assert.deepEqual(readdirSync(input.directory), []);
  const running = plan.invoke();
  await assert.rejects(plan.invoke(), /already invoked/);
  assert.deepEqual(await running, { text: answer, micros: 1000 });
  assert.equal(calls.length, 1);
  const request = calls[0]!;
  assert.equal(request.url, "https://api.openai.com/v1/responses");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.deepEqual([...request.headers.keys()], ["authorization", "content-type"]);
  assert.equal(request.headers.get("authorization"), "Bearer " + key);
  const body = await request.text();
  assert.deepEqual(JSON.parse(body), {
    model, store: false, stream: true, service_tier: "default", max_output_tokens: 1024,
    prompt_cache_options: { mode: "explicit", ttl: "30m" },
    input: [
      { role: "developer", content: input.instructions },
      ...previous.map(message => ({ role: message.role, content: message.text })),
    ],
  });
  assert.equal(plan.maxMicros, (Buffer.byteLength(body) + 4096 + 4 * 64) * 10 + 1024 * 40);
  const duplicate = prepareReply(input, async request => {
    calls.push(request);
    return events(item(final), terminal());
  });
  assert.deepEqual(await duplicate.invoke(), { micros: 0 });
  assert.equal(calls.length, 1);
  verifyFiles(input.directory);
});

test("cache accounting uses separate token prices and rounds fractional micros up once", async t => {
  const split = {
    ...usage, input_tokens: 111, output_tokens: 21, total_tokens: 132,
    input_tokens_details: {
      cached_tokens: 10, cache_write_tokens: 20,
      cache_write_tokens_details: { ttl_30m_tokens: 14, ttl_12h_tokens: 6 },
    },
  };
  const astra = prepareReply(options(t), async () => events(item(final), terminal({ usage: split })));
  assert.deepEqual(await astra.invoke(), { text: answer, micros: 1752 });
  const luna = { ...options(t), model: "gpt-6-luna" };
  const plan = prepareReply(luna, async () => events(item(final), terminal({ model: luna.model })));
  assert.deepEqual(await plan.invoke(), { text: answer, micros: 13 });
  assert.ok(plan.maxMicros < astra.maxMicros);
});

test("rejected, incomplete and failed results keep the attributable charge without a reply", async t => {
  const refused = { ...final, content: [{ type: "refusal", refusal: "private-content" }] };
  const echo = { ...final, content: [{ type: "output_text", text: key }] };
  for (const sequence of [
    [item(refused), terminal({ output: [refused] })],
    [item(echo), terminal({ output: [echo] })],
    [item(final), terminal({ output: [] })],
    [item(final), terminal({ incomplete_details: { reason: "max_output_tokens" } }, "incomplete")],
    [terminal({ output: [], error: { code: "bad_request", message: "private-content" } }, "failed")],
  ]) {
    const input = options(t);
    const plan = prepareReply(input, async () => events(...sequence));
    assert.deepEqual(await plan.invoke(), { micros: 1000 });
    verifyFiles(input.directory);
  }
});

test("conflicting terminal evidence and unknown prices leave the dispatched amount unresolved", async t => {
  for (const sequence of [
    [item(final)],
    [item(final), terminal(), terminal()],
    [item(final), terminal({ model: "other" })],
    [item(final), terminal({ service_tier: "priority" })],
    [item(final), terminal({ usage: null })],
    [item(final), terminal({ usage: { ...usage, total_tokens: 9 } })],
    [item(final), terminal({ usage: { ...usage, input_tokens_details: { cached_tokens: 101 } } })],
    [item(final), terminal({ usage: { ...usage, output_tokens_details: { reasoning_tokens: 6 } } })],
  ]) {
    const plan = prepareReply(options(t), async () => events(...sequence));
    assert.deepEqual(await plan.invoke(), { micros: null });
  }
});

test("an overage retains its full cost and never publishes the answer", async t => {
  const excessive = { ...usage, output_tokens: 5000, total_tokens: 5100 };
  const plan = prepareReply(options(t), async () => events(item(final), terminal({ usage: excessive })));
  assert.ok(plan.maxMicros < 200_800);
  assert.deepEqual(await plan.invoke(), { micros: 200_800 });
});

test("cancellation distinguishes an unsent call from a lost receipt, without any retries", async t => {
  const input = options(t);
  const controller = new AbortController();
  let calls = 0;
  async function interrupted(request: Request): Promise<Response> {
    calls++;
    controller.abort();
    request.signal.throwIfAborted();
    return events(item(final), terminal());
  }
  const stopped = prepareReply({ ...input, signal: AbortSignal.abort() }, interrupted);
  assert.deepEqual(await stopped.invoke(), { micros: 0 });
  const active = prepareReply({ ...input, signal: controller.signal }, interrupted);
  assert.deepEqual(await active.invoke(), { micros: null });
  assert.equal(calls, 1);
  const failed = prepareReply(options(t), async () => {
    calls++;
    return new Response("private-content", { status: 503 });
  });
  assert.deepEqual(await failed.invoke(), { micros: null });
  assert.equal(calls, 2);
});

test("inputs outside the reviewed profile are refused before starting a submission", t => {
  const input = options(t);
  const invalid: Partial<ReplyOptions>[] = [
    { model: "gpt-6-sol" }, { apiKey: "" }, { maxOutputTokens: 15 }, { maxOutputTokens: 128_001 },
    { requestId: "../another" }, { instructions: key }, { messages: [] }, { messages: [{ role: "assistant", text: answer }] },
    { messages: [{ role: "user", text: "💡".repeat(16_384) }] },
    { messages: Array.from({ length: 129 }, () => ({ role: "user", text: "?" })) },
  ];
  for (const change of invalid) assert.throws(() => prepareReply({ ...input, ...change }));
  assert.deepEqual(readdirSync(input.directory), []);
});

test("the serialized byte cap drops complete old exchanges before sacrificing current instructions", async t => {
  const optionsForRun = options(t);
  const instructions = "规".repeat(10_000);
  const messages = [
    { role: "user" as const, text: "Oldest" },
    { role: "assistant" as const, text: "久".repeat(12_000) },
    { role: "user" as const, text: "Recent" },
    { role: "assistant" as const, text: "Keep" },
    { role: "user" as const, text: "Continue" },
  ];
  let encoded = "";
  const plan = prepareReply({ ...optionsForRun, instructions, messages }, async request => {
    encoded = await request.text();
    return events(item(final), terminal());
  });
  assert.equal((await plan.invoke()).text, answer);
  assert.ok(Buffer.byteLength(encoded) <= 65_536);
  const expected = [{ role: "developer", content: instructions }];
  for (const { role, text } of messages.slice(2)) expected.push({ role, content: text });
  assert.deepEqual(JSON.parse(encoded).input, expected);
  assert.equal(messages.length, 5);
});

test("a refused destination or sensitive answer leaves no private text in the checkpoint", async t => {
  const input = options(t);
  const credential = "Bearer private-content";
  assert.throws(() => prepareReply({ ...input, instructions: credential }));
  const refused = prepareReply(input, async () => assert.fail("Unapproved request"));
  assert.deepEqual(await refused.invoke(() => false), { micros: 0 });
  const value = { ...final, content: [{ type: "output_text", text: credential }] };
  const next = prepareReply({ ...input, requestId: randomUUID() }, async () => events(item(value), terminal({ output: [value] })));
  assert.deepEqual(await next.invoke(), { micros: 1000 });
  verifyFiles(input.directory);
});
