import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { homeGateway } from "../gateway/index.ts";
import { alpha, command, fixture, followUp, initial, parkedChild } from "./fixtures.ts";
import type { TurnHome } from "./index.ts";
import { piResponsesRuntime } from "./pi.ts";

const choice = {
  provider: "synthetic-responses", model: "gpt-6-luna", disclose: ["text", "agreement", "project"],
} as const;
const send = { type: "message.send", clientId: "request", text: "  Give me the title.\n标题  " } as const;
const bound = 4096;
const usage = { input_tokens: 12, input_tokens_details: { cached_tokens: 4 }, output_tokens: 3, total_tokens: 15 };
const zero = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
const text = "I can't help with that.";
const final = {
  type: "message", role: "assistant", status: "completed", phase: "final_answer",
  id: "PRIVATE-final", content: [{ type: "output_text", text }],
};
const progress = {
  ...final, id: "PRIVATE-progress", phase: "commentary", content: [{ type: "output_text", text: "PRIVATE-checking" }],
};
const thinking = {
  type: "reasoning", id: "PRIVATE-thinking", summary: [{ type: "summary_text", text: "PRIVATE-notes" }],
  encrypted_content: "PRIVATE-signature",
};
const refusal = { ...final, content: [{ type: "refusal", refusal: "PRIVATE-refused" }] };
const write = { type: "function_call", name: "computer_write", call_id: "PRIVATE-call", id: "PRIVATE-tool", arguments: "{}" };

function output(item: object, index = 0) {
  return { type: "response.output_item.done", output_index: index, item };
}

function completed(items: object[], receipt: object | null = usage) {
  return { type: "response.completed", response: { status: "completed", id: "PRIVATE-response", output: items, usage: receipt } };
}

function events(...items: object[]) {
  const data = items.map(item => "data: " + JSON.stringify(item) + "\n\n").join("");
  return new Response(data + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function answer() {
  return events(output(final), completed([final]));
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Input = { role: string; content: { text: string }[] };
type Body = { model: string; input: Input[]; max_output_tokens: number; stream: boolean; store: boolean };

function capture(f: Fixture, respond: (request: Request, index: number) => Response | Promise<Response>) {
  const calls: { request: Request; body: Body; charge: ReturnType<TurnHome["inspect"]>["attempts"][number] }[] = [];
  const pieces: string[] = [];
  function open(cap?: number) {
    const home: TurnHome = f.open(piResponsesRuntime(async request => {
      const runId = home.events(0).at(-1)!.runId;
      const charge = home.inspect(runId).attempts.at(-1);
      const body = await request.json() as Body;
      calls.push({ request, body, charge });
      return respond(request, calls.length);
    }), cap);
    home.subscribe((_, piece) => pieces.push(piece));
    return home;
  }
  function check(t: TestContext, home: TurnHome, id: string, receipts: (number | null)[], answers: number) {
    const { spend, attempts, operation } = home.inspect(id);
    assert.equal(operation, undefined);
    assert.equal(f.runner.of("exec").length, 0);
    const actual = calls.filter(call => call.charge?.runId === id);
    assert.equal(actual.length, receipts.length);
    for (const { request, body, charge } of actual) {
      assert.ok(charge?.status === "dispatched");
      assert.equal(charge.maxMicros, bound);
      assert.equal(charge.model, choice.model);
      assert.equal(request.url, "https://responses.invalid/responses");
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      assert.deepEqual([...request.headers.keys()], ["content-type"]);
      assert.equal(body.model, choice.model);
      assert.equal(body.max_output_tokens, 1024);
      assert.equal(body.stream, true);
      assert.equal(body.store, false);
      assert.doesNotMatch(JSON.stringify(body), /PRIVATE|previous_response_id|prompt_cache_key|tools|tool_choice|session_id/);
      assert.equal(JSON.stringify(body).includes(f.owner.token), false);
    }
    const charges = attempts.filter(item => item !== undefined);
    assert.deepEqual(charges.map(item => item.actualMicros), receipts);
    assert.deepEqual(charges.map(item => item.attemptId), actual.map(item => item.charge?.attemptId));
    const held = receipts.filter(value => value === null).length;
    assert.equal(spend.pending.filter(item => item.runId === id).length, held);
    const total = receipts.reduce<number>((sum, value) => sum + (value ?? bound), 0);
    assert.equal(spend.runMicros, BigInt(total));
    assert.equal(home.events(0).filter(event => event.runId === id && event.kind === "done").length, answers);
    assert.doesNotMatch(JSON.stringify([pieces, home.events(0)]), /PRIVATE/);
    t.diagnostic(`calls=${actual.length} reserves=${actual.map(call => call.charge?.maxMicros)} charges=${JSON.stringify(receipts)} held=${held} answers=${answers}`);
  }
  return { calls, pieces, open, check };
}

test("Responses commits only final text and replays the gateway receipt after acknowledgement and viewer loss", async t => {
  const f = await fixture(t);
  const http = capture(f, () => events(output(thinking), output(progress, 1), output(final, 2), completed([thinking, progress, final])));
  const home = http.open(bound);
  const gateway = homeGateway(home, choice);
  const detach = gateway.events.subscribe(() => detach());
  gateway.admit(send);
  const id = home.events(0)[0]!.runId;
  assert.equal(gateway.admit(send), "duplicate");
  assert.equal(gateway.admit({ ...send, text: "Changed" }), "conflict");
  assert.equal(await home.drive(id), "done");
  http.check(t, home, id, [15], 1);
  assert.equal(http.calls.length, 1);
  const { input } = http.calls[0]!.body;
  assert.deepEqual(input.map(item => item.role), ["developer", "assistant", "user"]);
  assert.deepEqual(input.at(-1), { role: "user", content: [{ type: "input_text", text: send.text }] });
  assert.match(JSON.stringify(input[1]), /Preserve line breaks/);
  assert.match(JSON.stringify(input[1]), /Which edition/);
  const delivered = gateway.events.readSince(0);
  assert.deepEqual(delivered.map(item => item.type), ["message.created", "run.updated", "message.created", "run.updated"]);
  const outgoing = delivered[2];
  const terminal = delivered[3];
  assert.ok(outgoing?.type === "message.created" && outgoing.data.direction === "out");
  assert.equal(outgoing.data.text, text);
  assert.ok(terminal?.type === "run.updated" && terminal.data.status === "done");
  assert.equal(terminal.data.costUsd, 15 / 1_000_000);
  await home.close();

  const reopened = http.open();
  const next = homeGateway(reopened, choice);
  assert.equal(next.admit(send), "duplicate");
  assert.equal(await reopened.drive(id), "done");
  assert.deepEqual(next.events.readSince(0), delivered);
  assert.deepEqual(next.events.readSince(2), delivered.slice(2));
  assert.equal(http.calls.length, 1);
  assert.equal(next.admit({ type: "message.send", ...followUp }), "accepted");
  const second = reopened.events(0).at(-1)!.runId;
  assert.equal(await reopened.drive(second), "done");
  const history = http.calls[1]!.body.input;
  assert.deepEqual(history.map(item => item.role), ["developer", "assistant", "user", "assistant", "user"]);
  assert.equal(history[3]!.content[0]!.text, text);
  assert.equal(history[4]!.content[0]!.text, followUp.text);
  http.check(t, reopened, second, [15], 1);
  assert.equal(http.calls.length, 2);
});

test("a configured provider environment rejects the synthetic entry before any HTTP request", async t => {
  const f = await fixture(t);
  const child = await parkedChild(t, f, "configured");
  assert.equal(child.message.calls, 0);
  await child.kill();
});

test("a process lost after Pi commits its Responses answer reopens the same submission and charge", async t => {
  const f = await fixture(t);
  const child = await parkedChild(t, f, "responses");
  const { runId, calls } = child.message;
  assert.equal(calls, 1);
  await child.kill();
  const wrong = f.open();
  const before = wrong.events(0);
  assert.equal(wrong.inspect(runId).state, "running");
  assert.throws(() => wrong.bindDestination(runId, choice), /unsupported destination/i);
  await assert.rejects(async () => wrong.drive(runId), /unsupported destination/i);
  assert.deepEqual(wrong.events(0), before);
  assert.equal(wrong.inspect(runId).state, "running");
  assert.equal(f.calls.length, 0);
  await wrong.close();

  const http = capture(f, answer);
  const home = http.open();
  const recovered = homeGateway(home, choice);
  assert.equal(recovered.admit({ type: "message.send", ...command }), "duplicate");
  assert.equal(await home.drive(runId), "done");
  assert.equal(http.calls.length, 0);
  const last = home.events(0).at(-1);
  assert.ok(last?.kind === "done");
  assert.equal(last.text, "Committed by Pi.");
  assert.deepEqual(home.terminalCharge(last), { model: choice.model, micros: 15, unresolved: false });
  assert.equal(home.inspect(runId).attempts.length, 1);
});

test("a Responses request requires the exact grant, a supported projection and room for the entire maximum", async t => {
  const f = await fixture(t);
  const http = capture(f, answer);
  const home = http.open(bound - 1);
  assert.equal(homeGateway(home, alpha).admit(send), "conflict");
  assert.deepEqual(home.events(0), []);
  const admission = home.submit(send);
  assert.equal(admission.status, "accepted");
  const id = admission.receipt.runId;
  assert.equal(await home.drive(id), "waiting");
  assert.equal(home.inspect(id).pending?.text, "missing-selection");
  assert.throws(() => home.offer(id, alpha), /destination/i);
  assert.throws(() => home.offer(id, { ...choice, model: alpha.model }), /destination/i);
  assert.ok(home.approve(home.offer(id, choice)));
  assert.equal(await home.drive(id), "waiting");
  assert.match(home.inspect(id).pending!.text, /budget/i);
  http.check(t, home, id, [], 0);
  await home.stop(id);
  await home.close();
  const again = http.open();
  const large = initial(again, { clientId: "large", text: "字".repeat(1024) }, choice);
  assert.equal(await again.drive(large), "waiting");
  assert.match(again.inspect(large).pending!.text, /bound/i);
  await again.stop(large);
  const restricted = initial(again, followUp, { ...choice, disclose: ["text"] });
  assert.equal(await again.drive(restricted), "waiting");
  assert.equal(again.inspect(restricted).pending?.text, "unauthorized");
  await again.stop(restricted);
  const privateRun = initial(again, { clientId: "private", text: "Bearer PRIVATE-input" }, choice);
  assert.equal(await again.drive(privateRun), "waiting");
  await again.stop(privateRun);
  assert.equal(http.calls.length, 0);
  await again.close();
  const local = f.open();
  const inherited = local.submit(command);
  assert.equal(inherited.status, "accepted");
  assert.throws(() => local.offer(inherited.receipt.runId, choice), /destination/i);
  assert.equal(await local.drive(inherited.receipt.runId), "waiting");
  assert.equal(f.calls.length, 0);
});

test("a real tool result cannot enter the text-only adapter even with disclosure permission", async t => {
  const f = await fixture(t);
  const original = f.open();
  const first = initial(original);
  assert.equal(await original.drive(first), "waiting");
  assert.ok(original.answer(first, f.operation(first), f.tap(original.inspect(first).card!, "不要")));
  assert.equal(await original.drive(first), "done");
  await original.close();
  const http = capture(f, answer);
  const home = http.open();
  const second = initial(home, followUp, { ...choice, disclose: [...choice.disclose, "tool"] });
  assert.equal(await home.drive(second), "waiting");
  assert.equal(home.inspect(second).pending?.text, "gaps");
  assert.equal(http.calls.length, 0);
  http.check(t, home, second, [], 0);
});

test("only an explicit refusal retry makes one new metered request and preserves its original facts", async t => {
  const f = await fixture(t);
  const http = capture(f, (_, index) => {
    if (index === 1) return events(output(final), completed([refusal]));
    return events(output(final), completed([final], zero));
  });
  const home = http.open(bound + 15);
  const id = initial(home, send, choice);
  assert.equal(await home.drive(id), "waiting");
  const decision = home.inspect(id).pending!;
  assert.equal(decision.text, "refusal");
  assert.equal(http.pieces.length, 0);
  http.check(t, home, id, [15], 0);
  await home.close();
  const reopened = http.open(bound + 15);
  assert.equal(await reopened.drive(id), "waiting");
  assert.equal(reopened.retry(id, "stale"), false);
  assert.equal(reopened.retry(id, decision.decisionId), true);
  assert.equal(reopened.retry(id, decision.decisionId), false);
  const pending = reopened.drive(id);
  assert.equal(reopened.drive(id), pending);
  assert.equal(await pending, "done");
  assert.equal(http.calls.length, 2);
  assert.deepEqual(http.calls[0]!.body, http.calls[1]!.body);
  http.check(t, reopened, id, [15, 0], 1);
});

const incomplete = {
  type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage },
};
const after = { type: "response.output_text.delta", output_index: 0, delta: "PRIVATE-late" };
for (const [name, respond, charge] of [
  ["commentary", () => events(output(progress), completed([progress])), 15],
  ["thinking", () => events(output(thinking), completed([thinking])), 15],
  ["tool", () => events(output(write), completed([write])), 15],
  ["incomplete", () => events(output(final), incomplete), 15],
  ["post-terminal", () => events(output(final), completed([final]), after), 15],
  ["failed", () => events(output(final), { type: "response.failed", response: { status: "failed", error: { message: "PRIVATE-error" } } }), null],
  ["partial", () => events(output(final)), null],
  ["403", () => new Response("PRIVATE-error", { status: 403 }), null],
  ["timeout", () => new Response("PRIVATE-error", { status: 408 }), null],
  ["redirect", () => new Response(null, { status: 307, headers: { location: "https://elsewhere.invalid" } }), null],
] as const) {
  test("Responses rejects " + name + " without publishing or retrying", async t => {
    const f = await fixture(t);
    const http = capture(f, respond);
    const home = http.open();
    const id = initial(home, send, choice);
    assert.equal(await home.drive(id), "waiting");
    const { model, pending } = home.inspect(id);
    assert.ok(model?.status === "blocked");
    assert.equal(model.reason, name === "timeout" ? "timeout" : "transport");
    if (name === "incomplete") assert.match(pending!.text, /incomplete/i);
    assert.equal(home.retry(id, pending!.decisionId), false);
    assert.equal(await home.drive(id), "waiting");
    assert.equal(http.calls.length, 1);
    assert.deepEqual(http.pieces, []);
    http.check(t, home, id, [charge], 0);
  });
}

for (const [name, respond] of [
  ["missing", () => events({ type: "response.created", response: { usage: zero } }, output(final), completed([final], null))],
  ["inconsistent", () => events(output(final), completed([final], { ...usage, total_tokens: 14 }))],
  ["contradictory", () => events(output(final), completed([final]), completed([final], zero))],
  ["large input", () => events(output(final), completed([final], { ...usage, input_tokens: 3073, total_tokens: 3076 }))],
  ["large output", () => events(output(final), completed([final], { ...usage, output_tokens: 1025, total_tokens: 1037 }))],
] as const) {
  test("a " + name + " receipt keeps the reservation across reopen and blocks another assignment", async t => {
    const f = await fixture(t);
    const http = capture(f, respond);
    const home = http.open();
    const id = initial(home, send, choice);
    assert.equal(await home.drive(id), "waiting");
    http.check(t, home, id, [null], 0);
    await home.close();
    const again = http.open();
    assert.equal(await again.drive(id), "waiting");
    assert.ok(await again.stop(id));
    const next = initial(again, followUp, choice);
    assert.equal(await again.drive(next), "waiting");
    assert.match(again.inspect(next).pending!.text, /charge/i);
    assert.equal(http.calls.length, 1);
    assert.equal(again.inspect(next).spend.pending[0]?.status, "unresolved");
    http.check(t, again, id, [null], 0);
    assert.deepEqual(http.pieces, []);
  });
}

test("an excess total remains fully charged even though the synthetic contract was violated", async t => {
  const f = await fixture(t);
  const receipt = { input_tokens: 3073, output_tokens: 1024, total_tokens: bound + 1 };
  const http = capture(f, () => events(output(final), completed([final], receipt)));
  const home = http.open();
  const id = initial(home, send, choice);
  assert.equal(await home.drive(id), "waiting");
  const { spend } = home.inspect(id);
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0]!.charge?.maxMicros, bound);
  assert.equal(spend.pending[0]?.reason, "excess");
  assert.equal(spend.pending[0]?.actualMicros, bound + 1);
  assert.equal(spend.runMicros, BigInt(bound + 1));
  assert.equal(home.events(0).some(item => item.kind === "done"), false);
  assert.deepEqual(http.pieces, []);
});

test("stop reaches the fixture and a late Responses completion cannot deliver or restart", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers<Request>();
  const release = Promise.withResolvers<void>();
  const http = capture(f, async request => {
    started.resolve(request);
    await release.promise;
    return answer();
  });
  const home = http.open();
  const id = initial(home, send, choice);
  const work = home.drive(id);
  const request = await started.promise;
  const stopping = home.stop(id);
  try {
    assert.equal(request.signal.aborted, true);
    assert.equal(home.inspect(id).attempts[0]?.status, "dispatched");
  } finally {
    release.resolve();
  }
  assert.ok(await stopping);
  assert.equal(request.signal.aborted, true);
  assert.equal(await work, "stopped");
  await home.close();
  const reopened = http.open();
  assert.equal(await reopened.drive(id), "stopped");
  assert.equal(reopened.submit(send).status, "duplicate");
  assert.equal(reopened.retry(id, "late"), false);
  assert.deepEqual(http.pieces, []);
  assert.equal(http.calls.length, 1);
  http.check(t, reopened, id, [null], 0);
});
