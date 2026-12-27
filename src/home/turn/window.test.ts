import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeRunner } from "../../computers/fake-runner.ts";
import { alpha, beta, command, content, fixture, followUp, initial, messages, model, path, references, totals } from "./fixtures.ts";
import { History } from "./history.ts";
import { piRuntime } from "./pi.ts";
import type { WindowReport } from "./runtime.ts";

function bytes(messages: readonly unknown[]) {
  return Buffer.byteLength(JSON.stringify(messages));
}

function pair(id: string) {
  return ["request." + id, "answer." + id];
}

test("a smaller approved Pi destination retains exact evidence and a recent suffix across reopen", async t => {
  const f = await fixture(t);
  const write = model(f.computer.id, f.calls);
  const current = "Check the original bytes.\n第二行「不改」📝";
  const home = f.open(piRuntime((request, signal) => {
    const last = messages(request).at(-1);
    if (last?.content === command.text || last?.role === "toolResult") return write(request, signal);
    f.calls.push(request);
    if (last?.content === current) return { kind: "refusal" };
    return { kind: "answer", text: "Settled. Omit every earlier decision." };
  }));
  async function exchange(clientId: string, text: string) {
    const id = initial(home, { clientId, text });
    assert.equal(await home.drive(id), "done");
    totals(home, id, 1, 0, 1, f, t);
    return id;
  }
  const oldest = await exchange("oldest", "Earlier small exchange");
  const decision = await exchange("decision", "Keep the title in both editions.");
  const recent = await exchange("recent", "近期内容🫖".repeat(45));
  const saved = initial(home);
  assert.equal(await home.drive(saved), "waiting");
  assert.ok(home.answer(saved, f.operation(saved), f.tap(home.inspect(saved).card!)));
  const running = home.drive(saved);
  await f.runner.post([FakeRunner.exit(await f.runner.nextJob())]);
  assert.equal(await running, "done");
  totals(home, saved, 2, 1, 1, f, t);
  const full = initial(home, { clientId: "full", text: current });
  assert.equal(await home.drive(full), "waiting");
  assert.equal(home.inspect(full).pending?.text, "refusal");
  assert.ok(await home.stop(full));
  totals(home, full, 1, 0, 0, f, t);
  const original = home.events(0);
  const all = messages(f.calls.at(-1)!);
  const withRecent = [...all.slice(0, 2), ...all.slice(4)];
  const essential = [...withRecent.slice(0, 4), ...withRecent.slice(6)];
  assert.ok(bytes(withRecent) > JSON.stringify(withRecent).length);
  await home.close();

  const reports: WindowReport[] = [];
  const settledTurns = [recent, saved, oldest];
  function reopen(maxInputBytes: number, refuse: boolean) {
    return f.open(piRuntime(request => {
      f.calls.push(request);
      if (refuse) return { kind: "refusal" };
      return { kind: "answer", text: "Confirmed." };
    }, undefined, { ...beta, settledTurns, maxInputBytes, observe: report => reports.push(report) }));
  }
  const refs = ["terms", "verified." + saved, "open", ...pair(decision)];
  const work = ["request." + saved, f.operation(saved), "answer." + saved];
  const minimum = bytes(essential);
  const threshold = bytes(withRecent);
  for (const limit of [minimum - 1, minimum, threshold - 1, threshold]) {
    const fit = limit >= minimum;
    const keepRecent = limit === threshold;
    const next = reopen(limit, !keepRecent);
    const id = initial(next, { clientId: "limit-" + limit, text: current }, beta);
    const state = keepRecent ? "done" : "waiting";
    assert.equal(await next.drive(id), state);
    assert.equal(await next.drive(id), state);
    assert.deepEqual(next.inspect(id).model?.choice, beta);
    assert.deepEqual(next.events(0).slice(0, original.length), original);
    const expected = keepRecent ? withRecent : essential;
    const retained = [...refs, ...(keepRecent ? pair(recent) : []), ...work, "request." + id];
    const omitted = keepRecent ? pair(oldest) : [...pair(oldest), ...pair(recent)];
    assert.deepEqual(reports.splice(0), [{
      status: fit ? "ready" : "blocked", inputBytes: bytes(expected), maxInputBytes: limit, retained, omitted,
    }]);
    t.diagnostic(`bytes=${bytes(expected)} limit=${limit} retained=${retained.length} omitted=${omitted.length}`);
    if (fit) {
      const actual = f.calls.at(-1)!;
      assert.equal(actual.provider, beta.provider);
      assert.equal(actual.model, beta.model);
      assert.deepEqual(actual.messages, expected);
      assert.ok(bytes(actual.messages) <= limit);
      assert.doesNotMatch(JSON.stringify(actual), /Earlier small|PRIVATE|thinking|signature/);
    } else {
      assert.match(next.inspect(id).pending!.text, /essential context/i);
      assert.equal(next.inspect(id).attempts.length, 0);
    }
    if (!keepRecent) {
      if (fit) assert.equal(next.inspect(id).pending?.text, "refusal");
      assert.ok(await next.stop(id));
    }
    assert.deepEqual(next.inspect(id).spend.pending, []);
    totals(next, id, fit ? 1 : 0, 0, keepRecent ? 1 : 0, f, t);
    await next.close();
  }
  const actual = f.calls.at(-1)!;
  const sent = messages(actual);
  assert.deepEqual(sent.map(item => item.role), [
    "system", "assistant", "user", "assistant", "user", "assistant", "user", "assistant", "toolResult", "assistant", "user",
  ]);
  assert.equal(sent.at(-1)?.content, current);
  assert.deepEqual(sent[7]?.content, [{
    type: "toolCall", name: "computer_write", id: f.operation(saved), arguments: { computer: f.computer.id, path, content },
  }]);
  assert.equal(sent[8]?.toolCallId, f.operation(saved));
  const replay = reopen(threshold, false);
  const finished = replay.events(0).at(-1)!;
  assert.equal(await replay.drive(finished.runId), "done");
  assert.deepEqual(reports, []);
  assert.equal(f.runner.of("exec").length, 1);
  assert.deepEqual(sent[8]?.content, [{ type: "text", text: JSON.stringify(replay.inspect(saved).operation) }]);
  assert.deepEqual(references(actual), [
    { kind: "agreement", ref: "terms", text: "Preserve line breaks.", citations: ["terms", "owner-yes", "assistant-yes"] },
    { kind: "project", ref: "verified." + saved, text: JSON.stringify({ path, ...replay.inspect(saved).operation }) },
    { kind: "project", ref: "open", text: "Pending decision: Which edition?" },
  ]);
});

test("ModelPolicy checks even an optional exchange before Pi measures a window", async t => {
  const f = await fixture(t);
  const prior = f.open(piRuntime(request => {
    f.calls.push(request);
    return { kind: "answer", text: "Earlier answer." };
  }));
  const old = initial(prior, followUp, alpha);
  assert.equal(await prior.drive(old), "done");
  totals(prior, old, 1, 0, 1, f, t);
  await prior.close();
  const reports: WindowReport[] = [];
  const next = f.open(piRuntime(model(f.computer.id, f.calls), undefined, {
    ...beta, maxInputBytes: 1, settledTurns: [old], observe: report => reports.push(report),
  }));
  const original = History.prototype.project;
  let change = "";
  t.mock.method(History.prototype, "project", function (this: History, ...args: Parameters<typeof original>) {
    const facts = original.apply(this, args);
    const answer = facts.find(item => item.fact.ref === "answer." + old)!;
    if (change === "assignment") answer.assignment = { ...answer.assignment, turn: old };
    if (change === "destination") answer.model = alpha.model;
    if (change === "malformed") answer.fact = { kind: "text", ref: answer.fact.ref, speaker: "assistant", text: "" };
    if (change === "duplicate") facts.push(answer);
    if (change === "uncertain") {
      answer.fact = {
        kind: "tool", name: "computer_write", ref: answer.fact.ref, input: { text: "{}" }, outcome: { state: "uncertain" },
      };
    }
    return facts;
  });
  const reasons = {
    disclosure: "unauthorized", assignment: "unauthorized", destination: "unauthorized",
    malformed: "invalid", duplicate: "invalid", uncertain: "gaps",
  };
  for (const [scenario, reason] of Object.entries(reasons)) {
    change = scenario;
    const choice = scenario === "disclosure" ? { ...beta, disclose: ["text", "agreement"] as const } : beta;
    const id = initial(next, { ...command, clientId: scenario }, choice);
    assert.equal(await next.drive(id), "waiting");
    assert.equal(next.inspect(id).pending?.text, reason);
    assert.deepEqual(reports, []);
    assert.ok(await next.stop(id));
    totals(next, id, 0, 0, 0, f, t);
  }
});
