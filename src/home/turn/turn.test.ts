import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { writeArgv } from "../../agent/computer-exec-tools.ts";
import { FakeRunner } from "../../computers/fake-runner.ts";
import { TurnHome } from "./index.ts";
import type { TurnHost } from "./runtime.ts";
import { piRuntime } from "./pi.ts";
import { fakeRuntime } from "./fake.ts";
import {
  alpha, beta, command, content, fixture, followUp, initial, messages, model, parkedChild, path, references, totals,
} from "./fixtures.ts";

test("the dead writer leaves one Pi card, the approved job and the replacement see only the right facts", async (t) => {
  const f = await fixture(t);
  const child = await parkedChild(t, f);
  const { runId, card, calls } = child.message;
  assert.equal(calls, 1);
  assert.equal(f.lookups(), 0);
  assert.deepEqual(f.runner.of("exec"), []);
  assert.throws(() => f.open(), /in use/);
  child.process.kill("SIGSTOP");
  assert.throws(() => f.open(), /in use/);
  await child.kill();

  const home = f.open();
  const duplicate = home.submit(command);
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.receipt.runId, runId);
  assert.equal(home.submit({ ...command, text: "Something else" }).status, "conflict");
  assert.equal(home.readAllowed(runId, "notes/day.md"), true);
  assert.equal(home.readAllowed(runId, "../outside"), false);
  assert.deepEqual(home.inspect(runId).card, card);
  assert.equal(card.question.includes(f.computer.id), true);
  assert.match(card.question, /operate/);
  assert.match(card.question, /正文/);
  assert.match(card.question, /第二行/);
  assert.equal(await home.drive(runId), "waiting");
  assert.equal(f.lookups(), 0);
  assert.equal(home.answer(runId, "stale", f.tap(card)), false);
  assert.equal(home.answer(runId, f.operation(runId), f.tap(card)), true);
  assert.equal(home.answer(runId, f.operation(runId), f.tap(card)), false);
  const original = home.inspect(runId).model;
  assert.deepEqual(original?.choice, alpha);
  assert.throws(() => home.offer(runId, beta), /pinned/);
  const first = home.drive(runId);
  const jobId = await f.runner.nextJob();
  const [job] = f.runner.of("exec");
  assert.ok(job);
  assert.equal(job.profile, "operate");
  assert.deepEqual(job.argv, writeArgv(path, false));
  assert.deepEqual(Buffer.from(job.stdin!, "base64"), Buffer.from(content));
  assert.deepEqual(f.hub.connected().map((item) => item.id), [f.computer.id]);
  assert.notEqual(jobId, runId);
  assert.equal(home.inspect(runId).operation?.outcome, "uncertain");
  assert.equal(f.calls.length, 0);
  const reply = await f.runner.post([FakeRunner.exit(jobId)]);
  assert.equal(reply.status, 200);
  assert.equal(await first, "done");
  assert.deepEqual(home.inspect(runId).operation, {
    operationId: f.operation(runId), outcome: "written", bytes: Buffer.byteLength(content),
  });
  const answer = home.events(0).find((event) => event.kind === "done");
  assert.ok(answer && answer.kind === "done");
  assert.equal(answer.text, "Recorded " + Buffer.byteLength(content) + " bytes.");
  assert.equal(await home.drive(runId), "done");
  assert.equal(home.submit(command).status, "duplicate");
  const transcript = home.events(0);
  assert.equal(transcript.filter((event) => event.kind === "waiting").length, 1);
  assert.equal(transcript.filter((event) => event.kind === "resumed").length, 1);
  assert.equal(transcript.filter((event) => event.kind === "done").length, 1);
  assert.deepEqual(home.events(answer.id), []);
  assert.equal(f.calls[0]?.model, alpha.model);
  assert.equal(f.calls[0]?.provider, alpha.provider);
  totals(home, runId, 2, 1, 1, f, t, calls);

  await home.close();
  rmSync(join(f.root, "engines"), { recursive: true });
  const next = f.open();
  const second = initial(next, followUp, beta);
  assert.equal(await next.drive(second), "done");
  assert.deepEqual(next.inspect(runId).model?.choice, alpha);
  assert.deepEqual(next.inspect(second).model?.choice, beta);
  const actual = f.calls.at(-1)!;
  assert.equal(actual.provider, beta.provider);
  assert.equal(actual.model, beta.model);
  const facts = references(actual);
  const received = messages(actual);
  assert.deepEqual(received.map((item) => item.role), ["system", "assistant", "user", "assistant", "toolResult", "assistant", "user"]);
  const call = received[3]?.content;
  assert.ok(Array.isArray(call));
  assert.deepEqual(call[0], {
    type: "toolCall", name: "computer_write", id: f.operation(runId),
    arguments: { computer: f.computer.id, path, content },
  });
  const returned = received[4];
  assert.equal(returned?.toolCallId, f.operation(runId));
  assert.deepEqual(returned?.content, [{ type: "text", text: JSON.stringify(next.inspect(runId).operation) }]);
  assert.equal(received[2]?.content, command.text);
  assert.equal(received[6]?.content, followUp.text);
  assert.deepEqual(received[5]?.content, [{ type: "text", text: answer.text }]);
  assert.ok(facts.some((fact) => fact.kind === "agreement" && fact.text === "Preserve line breaks."
    && fact.citations.join(",") === "terms,owner-yes,assistant-yes"));
  assert.ok(facts.some((fact) => fact.kind === "project" && fact.ref === "verified." + runId && fact.text.includes(path)));
  assert.ok(facts.some((fact) => fact.kind === "project" && fact.ref === "open" && fact.text.includes("Which edition?")));
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE|Bearer|sessionId|thinking|signature|apiKey|providerToken/i);
  assert.ok(!JSON.stringify(actual).includes(f.owner.token));
  assert.equal(next.events(answer.id).filter((event) => event.kind === "done").length, 1);
  const last = next.events(answer.id).at(-1);
  assert.ok(last?.kind === "done" && last.text.includes("Which edition?") && last.text.includes(path));
  totals(next, second, 1, 0, 1, f, t);
});

test("one live viewer can detach without cancelling the other or changing replay", async (t) => {
  const f = await fixture(t);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "A longer answer that streams one piece at a time." };
  }));
  const id = initial(home);
  const first: string[] = [];
  const second: string[] = [];
  const detach = home.subscribe((runId, piece) => {
    assert.equal(runId, id);
    first.push(piece);
    detach();
  });
  home.subscribe((_, piece) => second.push(piece));
  assert.equal(await home.drive(id), "done");
  assert.equal(first.length, 1);
  assert.ok(second.length > 1);
  const events = home.events(0);
  const answer = events.find((event) => event.kind === "done");
  assert.ok(answer && answer.kind === "done");
  assert.equal(second.join(""), answer.text);
  assert.deepEqual(home.events(events[0]!.id), events.slice(1));
  assert.equal(await home.drive(id), "done");
  assert.equal(first.length, 1);
  assert.equal(home.events(0).filter((event) => event.kind === "done").length, 1);
  totals(home, id, 1, 0, 1, f, t);
});

for (const scenario of ["decline", "typed", "revoked", "replaced grant", "locked", "stop"] as const) {
  test("a parked write cannot proceed after " + scenario, async (t) => {
    const f = await fixture(t);
    const first = f.open();
    const id = initial(first);
    assert.equal(await first.drive(id), "waiting");
    const card = first.inspect(id).card!;
    const operation = f.operation(id);
    await first.close();
    const home = f.open();
    if (scenario === "revoked") f.devices.revokeDevice(f.computer.id);
    if (scenario === "locked") f.lock();
    if (scenario === "replaced grant") {
      f.grant("none");
      f.grant("operate");
    }
    if (scenario === "stop") {
      assert.equal(await home.stop("zzzzzz"), false);
      assert.equal(await home.stop(id), true);
      assert.equal(home.inspect(id).operation?.outcome, "stopped");
      assert.equal(home.answer(id, operation, f.tap(card)), false);
      assert.equal(await home.drive(id), "stopped");
      totals(home, id, 1, 0, 0, f, t);
    } else {
      const reply = f.tap(card, scenario === "decline" ? "不要" : "确认");
      if (scenario === "typed") reply.via = "typed";
      assert.equal(home.answer(id, operation, reply), true);
      assert.equal(home.answer(id, operation, f.tap(card)), false);
      assert.equal(home.inspect(id).operation?.outcome, scenario === "decline" ? "declined" : "refused");
      assert.equal(await home.drive(id), "done");
      const last = home.events(0).at(-1);
      assert.ok(last && last.kind === "done");
      assert.equal(last.text, "No change.");
      totals(home, id, 2, 0, 1, f, t);
    }
    assert.equal(f.lookups(), 0);
    assert.equal(home.inspect(id).card, undefined);
  });
}

test("an accepted tap does not outlive the grant at execution or authorize anyone else", async (t) => {
  const f = await fixture(t);
  assert.throws(() => new TurnHome({ ...f.options(), token: f.computer.token }), /owner/);
  const home = f.open();
  const id = initial(home);
  assert.equal(await home.drive(id), "waiting");
  const card = home.inspect(id).card!;
  home.answer(id, f.operation(id), f.tap(card));
  await home.close();
  f.grant("observe");
  const resumed = f.open();
  assert.equal(await resumed.drive(id), "done");
  assert.equal(resumed.inspect(id).operation?.outcome, "refused");
  totals(resumed, id, 2, 0, 1, f, t);
  assert.equal(f.lookups(), 0);
});

test("an unconfirmed runner exit remains uncertain after reopen and explicit reconciliation", async (t) => {
  const f = await fixture(t);
  const home = f.open();
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const running = home.drive(id);
  await f.runner.nextJob();
  f.hub.close();
  assert.equal(await running, "waiting");
  assert.equal(home.inspect(id).operation?.outcome, "uncertain");
  await home.close();
  const again = f.open();
  assert.equal(await again.drive(id), "waiting");
  assert.equal(again.submit(command).status, "duplicate");
  assert.equal((await again.reconcile(id)).outcome, "uncertain");
  assert.match(again.inspect(id).pending!.text, /uncertain/);
  totals(again, id, 1, 1, 0, f, t);
});

test("a refused model is retried only by explicit decision on the pinned destination", async (t) => {
  const f = await fixture(t);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    if (f.calls.length === 1) return { kind: "refusal" };
    return { kind: "answer", text: "Now ready." };
  }));
  const id = initial(home);
  assert.equal(await home.drive(id), "waiting");
  const pending = home.inspect(id).pending!;
  assert.match(pending.text, /refusal/);
  assert.equal(await home.drive(id), "waiting");
  assert.equal(f.calls.length, 1);
  assert.equal(home.retry(id, "stale"), false);
  assert.equal(home.retry(id, pending.decisionId), true);
  assert.equal(await home.drive(id), "done");
  assert.deepEqual(f.calls.map((call) => call.model), [alpha.model, alpha.model]);
  totals(home, id, 2, 0, 1, f, t);
});

test("unapproved selections, disclosure gaps and budget denials never dispatch", async (t) => {
  const f = await fixture(t);
  const home = f.open(undefined, 0);
  const admission = home.submit(command);
  assert.equal(admission.status, "accepted");
  const id = admission.receipt.runId;
  assert.equal(await home.drive(id), "waiting");
  assert.match(home.inspect(id).pending!.text, /missing-selection/);
  assert.equal(home.approve(home.offer(id, alpha)), true);
  assert.equal(await home.drive(id), "waiting");
  assert.match(home.inspect(id).pending!.text, /budget/);
  totals(home, id, 0, 0, 0, f, t);
  await home.stop(id);
  const restricted = initial(home, followUp, { ...beta, disclose: ["text"] });
  assert.equal(await home.drive(restricted), "waiting");
  assert.match(home.inspect(restricted).pending!.text, /unauthorized/);
  totals(home, restricted, 0, 0, 0, f, t);
});

test("a missing usage receipt holds the full cap and blocks restart", async (t) => {
  const f = await fixture(t);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    throw new Error("model interrupted");
  }));
  const id = initial(home);
  assert.equal(await home.drive(id), "waiting");
  assert.equal(home.inspect(id).spend.pending[0]?.status, "unresolved");
  await home.close();
  const next = f.open();
  assert.equal(await next.drive(id), "waiting");
  assert.match(next.inspect(id).pending!.text, /charge/);
  totals(next, id, 1, 0, 0, f, t);
});

test("stop cancels an in-flight provider and teardown holds the writer until it returns", { timeout: 12_000 }, async (t) => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const home = f.open(piRuntime(async (request, signal) => {
    f.calls.push(request);
    started.resolve();
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    await release.promise;
    return { kind: "answer", text: "Too late." };
  }));
  const id = initial(home);
  const drive = home.drive(id);
  await started.promise;
  const stop = home.stop(id);
  await aborted.promise;
  const closing = home.close();
  assert.throws(() => f.open(), /in use/);
  release.resolve();
  assert.equal(await stop, true);
  assert.equal(await drive, "stopped");
  await closing;
  const resumed = f.open();
  assert.equal(await resumed.drive(id), "stopped");
  totals(resumed, id, 1, 0, 0, f, t);
});

test("the same Core path accepts an independent deterministic runtime", async (t) => {
  const f = await fixture(t);
  const home = f.open(fakeRuntime((request) => {
    f.calls.push(request);
    if (JSON.stringify(request.messages).includes("declined")) return { kind: "answer", text: "Declined." };
    return { kind: "write", input: { computer: f.computer.id, path, content } };
  }));
  const id = initial(home);
  assert.equal(await home.drive(id), "waiting");
  assert.equal(home.answer(id, f.operation(id), f.tap(home.inspect(id).card!, "不要")), true);
  assert.equal(await home.drive(id), "done");
  assert.equal(home.events(0).at(-1)?.kind, "done");
  totals(home, id, 2, 0, 1, f, t);
});

test("authority is checked before a card and again for every caller and every byte", async (t) => {
  const f = await fixture(t);
  let intercept: TurnHost | undefined;
  let staleHost: TurnHost | undefined;
  let oldCalls = 0;
  let oldDeltas = 0;
  const base = f.options().runtime;
  const home = f.open({
    drive: async (host) => {
      if (host.wake) {
        intercept = host;
        const input = { computer: f.computer.id, path, content };
        assert.ok(staleHost);
        staleHost.stream("Stale");
        const invoked = await staleHost.dispatch(alpha, () => {
          oldCalls++;
          throw new Error("Prior runtime dispatched");
        });
        assert.equal(invoked, false);
        assert.equal((await staleHost.write(input, "main")).outcome, "refused");
        for (const actor of ["child", "nested"] as const) {
          assert.equal((await host.write(input, actor)).outcome, "refused");
        }
        const changed = { ...input, content: content + "!" };
        assert.equal((await host.write(changed, "main")).outcome, "refused");
        assert.equal(f.lookups(), 0);
      }
      staleHost = host;
      return base.drive(host);
    },
    abort: base.abort,
  });
  const id = initial(home);
  home.subscribe((_, piece) => { if (piece === "Stale") oldDeltas++; });
  assert.equal(await home.drive(id), "waiting");
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const result = home.drive(id);
  const jobId = await f.runner.nextJob();
  await f.runner.post([FakeRunner.exit(jobId)]);
  assert.equal(await result, "done");
  assert.ok(intercept);
  assert.equal(oldDeltas, 0);
  assert.equal(oldCalls, 0);
  const stale = await intercept.write({ computer: f.computer.id, path, content }, "main");
  assert.equal(stale.outcome, "refused");
  totals(home, id, 2, 1, 1, f, t);

  f.lock();
  const second = initial(home, { ...command, clientId: "second" });
  const before = f.lookups();
  assert.equal(await home.drive(second), "waiting");
  assert.equal(home.inspect(second).card, undefined);
  assert.match(home.inspect(second).pending!.text, /refused/);
  assert.equal(f.lookups(), before);
  totals(home, second, 1, 0, 0, f, t);
});

test("only the exact reconciled receipt wakes the original tool, without resubmitting it", async (t) => {
  const f = await fixture(t);
  const home = f.open();
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const running = home.drive(id);
  await f.runner.nextJob();
  f.hub.close();
  assert.equal(await running, "waiting");
  await home.close();
  const options = f.options();
  let wrong = true;
  const resumed = new TurnHome({
    ...options,
    computer: {
      ...options.computer,
      async lookup(key) {
        assert.equal(key.operationId, f.operation(id));
        assert.equal(key.computerId, f.computer.id);
        assert.match(key.intentId, /^[a-f0-9]{64}$/);
        const receipt = { ...key, outcome: "written" as const, bytes: Buffer.byteLength(content) };
        if (wrong) return { ...receipt, intentId: "different" };
        return receipt;
      },
    },
  });
  try {
    assert.equal((await resumed.reconcile(id)).outcome, "uncertain");
    assert.equal(await resumed.drive(id), "waiting");
    wrong = false;
    assert.equal((await resumed.reconcile(id)).outcome, "written");
    assert.equal(await resumed.drive(id), "done");
    totals(resumed, id, 2, 1, 1, f, t);
  } finally {
    await resumed.close();
  }
});

test("a missing checkpoint with prior charges requests review instead of calling the model again", async (t) => {
  const f = await fixture(t);
  const home = f.open();
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  await home.close();
  rmSync(join(f.root, "engines"), { recursive: true });
  const again = f.open();
  assert.equal(await again.drive(id), "waiting");
  assert.match(again.inspect(id).pending!.text, /interrupted/i);
  assert.equal(await again.drive(id), "waiting");
  totals(again, id, 1, 0, 0, f, t);
});

test("two paired phones share the owner, command receipt, grant card and spend, while a revoked phone cannot act", async (t) => {
  const f = await fixture(t);
  const second = f.devices.createDevice("backup");
  const trigger = f.devices.createDevice("event", "trigger");
  assert.throws(() => new TurnHome({ ...f.options(), token: trigger.token }), /owner/);
  const first = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "Ready." };
  }));
  const prior = { clientId: "first", text: "Ready?" };
  const old = initial(first, prior);
  assert.equal(await first.drive(old), "done");
  totals(first, old, 1, 0, 1, f, t);
  await first.close();
  const a = f.open();
  const id = initial(a);
  assert.equal(await a.drive(id), "waiting");
  const card = a.inspect(id).card!;
  const spend = a.inspect(id).spend.dayMicros;
  f.devices.revokeDevice(f.owner.id);
  assert.throws(() => a.submit(command), /closed/);
  assert.throws(() => a.answer(id, f.operation(id), f.tap(card)), /closed/);
  await a.close();
  assert.throws(() => f.open(), /owner/);
  const b = new TurnHome({ ...f.options(), token: second.token });
  try {
    assert.equal(b.inspect(id).spend.dayMicros, spend);
    assert.deepEqual(b.inspect(id).card, card);
    const stale = b.submit(prior);
    assert.equal(stale.status, "duplicate");
    assert.equal(stale.receipt.runId, old);
    assert.equal(b.submit({ ...prior, text: "Different" }).status, "conflict");
    const active = b.submit(command);
    assert.equal(active.status, "duplicate");
    assert.equal(active.receipt.runId, id);
    assert.equal(b.answer(id, f.operation(id), f.tap(card)), true);
    assert.equal(b.answer(id, f.operation(id), f.tap(card)), false);
    const done = b.drive(id);
    const job = await f.runner.nextJob();
    await f.runner.post([FakeRunner.exit(job)]);
    assert.equal(await done, "done");
    assert.deepEqual(b.inspect(id).devices, { submit: f.owner.id, answer: second.id });
    totals(b, id, 2, 1, 1, f, t);
  } finally {
    await b.close();
  }
});

for (const at of ["dispatch", "answer"] as const) {
  test("reopening after process exit at " + at + " charges once and never manufactures a delivery", async (t) => {
    const f = await fixture(t);
    const child = await parkedChild(t, f, at);
    const { calls, runId } = child.message;
    assert.equal(calls, 1);
    assert.throws(() => f.open(), /in use/);
    await child.kill();
    const resumed = f.open();
    assert.equal(resumed.submit(command).status, "duplicate");
    assert.equal(resumed.events(0).filter((event) => event.kind === "done").length, 0);
    const first = resumed.drive(runId);
    const duplicate = resumed.drive(runId);
    assert.equal(first, duplicate);
    await first;
    if (at === "answer") {
      const event = resumed.events(0).at(-1);
      assert.ok(event?.kind === "done");
      assert.equal(event.text, "Committed by Pi.");
      assert.equal(await resumed.drive(runId), "done");
      totals(resumed, runId, 1, 0, 1, f, t, calls);
    } else {
      const { pending, spend } = resumed.inspect(runId);
      assert.match(pending!.text, /charge/);
      assert.equal(spend.pending[0]?.reason, "dispatched at restart");
      assert.equal(await resumed.drive(runId), "waiting");
      totals(resumed, runId, 1, 0, 0, f, t, calls);
    }
  });
}

test("stop in flight cancels the job, rejects late success and prevents a new write until reconciliation", async (t) => {
  const f = await fixture(t);
  const home = f.open();
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const drive = home.drive(id);
  const jobId = await f.runner.nextJob();
  const stopping = home.stop(id);
  await f.runner.waitFor((event) => event.type === "cancel" && event.jobId === jobId, "cancel");
  await f.runner.post([FakeRunner.exit(jobId)]);
  assert.equal(await stopping, true);
  assert.equal(await drive, "stopped");
  assert.equal(home.inspect(id).operation?.outcome, "uncertain");
  assert.equal(home.submit({ ...command, clientId: "another" }).status, "conflict");
  totals(home, id, 1, 1, 0, f, t);
  await home.close();
  const options = f.options();
  const after = new TurnHome({
    ...options,
    computer: {
      ...options.computer,
      lookup: async (key) => ({ ...key, outcome: "written", bytes: Buffer.byteLength(content) }),
    },
  });
  try {
    assert.equal(after.submit(followUp).status, "conflict");
    assert.equal((await after.reconcile(id)).outcome, "written");
    const next = initial(after, followUp, beta);
    assert.equal(await after.drive(next), "done");
    const request = f.calls.at(-1)!;
    assert.equal(request.provider, beta.provider);
    const result = messages(request).find((item) => item.role === "toolResult");
    assert.equal(result?.toolCallId, f.operation(id));
    assert.ok(JSON.stringify(messages(request)).includes(path));
    assert.equal(after.inspect(id).state, "stopped");
    assert.equal(after.events(0).filter((event) => event.runId === id && event.kind === "done").length, 0);
    totals(after, next, 1, 0, 1, f, t);
  } finally {
    await after.close();
  }
});

test("a stopped nonportable command cannot poison the next request", async (t) => {
  const f = await fixture(t);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "Clear." };
  }));
  const rejected = initial(home, { clientId: "private", text: "Bearer PRIVATE-fixture" });
  assert.equal(await home.drive(rejected), "waiting");
  assert.equal(await home.stop(rejected), true);
  totals(home, rejected, 0, 0, 0, f, t);
  const next = initial(home, followUp, beta);
  assert.equal(await home.drive(next), "done");
  assert.doesNotMatch(JSON.stringify(f.calls), /PRIVATE|Bearer/);
  totals(home, next, 1, 0, 1, f, t);
});

test("large prompts fail preflight and excessive final usage is charged in full", async (t) => {
  const f = await fixture(t);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "a".repeat(17_000) };
  }));
  const large = initial(home, { clientId: "large", text: "b".repeat(19_000) });
  assert.equal(await home.drive(large), "waiting");
  assert.match(home.inspect(large).pending!.text, /bound/);
  totals(home, large, 0, 0, 0, f, t);
  await home.stop(large);
  const id = initial(home);
  assert.equal(await home.drive(id), "waiting");
  const receipt = home.inspect(id).spend.pending[0];
  assert.equal(receipt?.reason, "excess");
  assert.ok(receipt.actualMicros! > 4250);
  assert.equal(home.inspect(id).spend.runMicros, BigInt(receipt.actualMicros!));
  totals(home, id, 1, 0, 0, f, t);
});

test("revoking the approving phone before a second phone resumes refuses without an uncertain effect", async (t) => {
  const f = await fixture(t);
  const second = f.devices.createDevice("backup");
  const a = f.open();
  const id = initial(a);
  await a.drive(id);
  a.answer(id, f.operation(id), f.tap(a.inspect(id).card!));
  await a.close();
  f.devices.revokeDevice(f.owner.id);
  const b = new TurnHome({ ...f.options(), token: second.token });
  try {
    assert.equal(await b.drive(id), "done");
    assert.equal(b.inspect(id).operation?.outcome, "refused");
    assert.equal(f.lookups(), 0);
    totals(b, id, 2, 0, 1, f, t);
  } finally {
    await b.close();
  }
});

test("stop while a parked restart is queued still drains Pi before returning", async (t) => {
  const f = await fixture(t);
  const first = f.open();
  const id = initial(first);
  await first.drive(id);
  await first.close();
  const base = f.options().runtime;
  let aborted = 0;
  const home = f.open({
    drive: base.drive,
    async abort(host) {
      await base.abort(host);
      aborted++;
    },
  });
  const pending = home.drive(id);
  assert.equal(await home.stop(id), true);
  assert.equal(await pending, "stopped");
  assert.equal(aborted, 1);
  assert.equal(home.inspect(id).operation?.outcome, "stopped");
  totals(home, id, 1, 0, 0, f, t);
});

test("a refusal after a verified write can only retry the final answer", async (t) => {
  const f = await fixture(t);
  const script = model(f.computer.id, f.calls);
  const home = f.open(piRuntime((request, signal) => {
    if (messages(request).at(-1)?.role !== "toolResult") return script(request, signal);
    f.calls.push(request);
    return { kind: "refusal" };
  }));
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const drive = home.drive(id);
  const job = await f.runner.nextJob();
  await f.runner.post([FakeRunner.exit(job)]);
  assert.equal(await drive, "waiting");
  const pending = home.inspect(id).pending!;
  assert.match(pending.text, /refusal/);
  await home.close();
  const after = f.open();
  assert.equal(await after.drive(id), "waiting");
  assert.equal(after.retry(id, pending.decisionId), true);
  assert.equal(await after.drive(id), "done");
  assert.equal(after.events(0).filter((event) => event.kind === "progress" && event.key === "tool").length, 1);
  assert.equal(messages(f.calls.at(-1)!).at(-1)?.role, "toolResult");
  totals(after, id, 3, 1, 1, f, t);
});
