import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { looksLikeSecret } from "../../agent/memory.ts";
import { FakeRunner } from "../../computers/fake-runner.ts";
import { ContinuityStore } from "../continuity/store.ts";
import { beta, command, content, fixture, followUp, initial, messages, parkedChild, references, totals } from "./fixtures.ts";
import { scope } from "./history.ts";
import { TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";

function localMarker(f: Awaited<ReturnType<typeof fixture>>) {
  for (let attempt = 0; attempt < 16; attempt++) {
    const device = f.devices.createDevice("scratch");
    const text = "memo_" + device.token + "_end";
    if (!looksLikeSecret(text)) return { text, device };
  }
  throw new Error("No suitable synthetic marker");
}

function latestVerification(directory: string) {
  const db = new DatabaseSync(join(directory, "core.sqlite"));
  try {
    return new ContinuityStore(db).context(scope("owner")).lastVerified;
  } finally {
    db.close();
  }
}

test("a stopped write with committed progress repairs verification in original order across process exit", async (t) => {
  const f = await fixture(t);
  const home = f.open();
  const earlier = initial(home, { ...command, clientId: "earlier" });
  await home.drive(earlier);
  home.answer(earlier, f.operation(earlier), f.tap(home.inspect(earlier).card!));
  const first = home.drive(earlier);
  await f.runner.post([FakeRunner.exit(await f.runner.nextJob())]);
  assert.equal(await first, "done");
  totals(home, earlier, 2, 1, 1, f, t);
  const id = initial(home);
  await home.drive(id);
  home.answer(id, f.operation(id), f.tap(home.inspect(id).card!));
  const second = home.drive(id);
  await f.runner.nextJob(2);
  f.hub.close();
  assert.equal(await second, "waiting");
  await home.close();
  const options = f.options();
  const recovery = new TurnHome({
    ...options,
    computer: {
      ...options.computer,
      lookup: async (key) => ({ ...key, outcome: "written", bytes: Buffer.byteLength(content) }),
    },
  });
  try {
    assert.equal((await recovery.reconcile(id)).outcome, "written");
  } finally {
    await recovery.close();
  }
  const writer = await parkedChild(t, f, "verification");
  assert.equal(writer.message.runId, id);
  assert.equal(writer.message.calls, 0);
  await writer.kill();
  assert.equal(latestVerification(f.root)?.source.id, "verified." + earlier);
  const reopened = f.open();
  const progress = reopened.events(0).at(-1);
  assert.ok(progress?.kind === "progress" && progress.key === "tool" && progress.runId === id);
  assert.equal(await reopened.stop(id), true);
  totals(reopened, id, 1, 1, 0, f, t);
  const follow = initial(reopened, followUp, beta);
  assert.equal(await reopened.drive(follow), "done");
  const verified = references(f.calls.at(-1)!).filter((fact) => fact.ref.startsWith("verified."));
  assert.deepEqual(verified.map((fact) => fact.ref), ["verified." + id]);
  const results = messages(f.calls.at(-1)!).filter((item) => item.role === "toolResult");
  assert.deepEqual(results.map((result) => result.toolCallId), [f.operation(earlier), f.operation(id)]);
  totals(reopened, follow, 1, 0, 1, f, t);
  await reopened.close();
  assert.equal(latestVerification(f.root)?.source.at, progress.at);
});

test("authority outages cannot invent a tap or hide an uncertain effect", async (t) => {
  const f = await fixture(t);
  const options = f.options();
  let available = true;
  const home = new TurnHome({
    ...options,
    computer: {
      ...options.computer,
      unlocked() {
        if (!available) throw new Error("Unavailable");
        return true;
      },
    },
  });
  try {
    const id = initial(home);
    await home.drive(id);
    const card = home.inspect(id).card!;
    available = false;
    assert.equal(home.answer(id, f.operation(id), f.tap(card)), false);
    assert.equal(home.inspect(id).devices.answer, undefined);
    assert.deepEqual(home.inspect(id).card, card);
    available = true;
    assert.equal(home.answer(id, f.operation(id), f.tap(card)), true);
    const running = home.drive(id);
    await f.runner.nextJob();
    f.hub.close();
    assert.equal(await running, "waiting");
    assert.equal(await home.stop(id), true);
    available = false;
    assert.equal(home.inspect(id).operation?.outcome, "uncertain");
    assert.equal(home.submit(followUp).status, "conflict");
    assert.equal(home.submit(command).status, "duplicate");
    totals(home, id, 1, 1, 0, f, t);
  } finally {
    await home.close();
  }
});

test("a private answer stays local until its exact omission is acknowledged for the next turn", async (t) => {
  const f = await fixture(t);
  const original = "Bearer PRIVATE-completed";
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: original };
  }));
  const id = initial(home);
  assert.equal(await home.drive(id), "done");
  totals(home, id, 1, 0, 1, f, t);
  await home.close();
  const next = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "I need the missing detail." };
  }));
  const follow = initial(next, followUp, beta);
  assert.equal(await next.drive(follow), "waiting");
  const gap = next.inspect(follow).pending!;
  assert.ok(gap.text.includes("answer." + id));
  assert.doesNotMatch(gap.text, /PRIVATE|Bearer/);
  assert.equal(await next.drive(follow), "waiting");
  assert.equal(f.calls.length, 1);
  assert.equal(next.exclude(follow, "another"), false);
  assert.equal(next.exclude(follow, gap.decisionId), true);
  assert.equal(next.exclude(follow, gap.decisionId), false);
  assert.equal(await next.drive(follow), "done");
  const transmitted = JSON.stringify(f.calls.at(-1));
  assert.doesNotMatch(transmitted, /PRIVATE|Bearer/);
  assert.ok(transmitted.includes("answer." + id) && transmitted.includes("withheld"));
  const prior = next.events(0).find((event) => event.runId === id && event.kind === "done");
  assert.ok(prior?.kind === "done" && prior.text === original);
  totals(next, follow, 1, 0, 1, f, t);
});

test("local-only replies require explicit omission at an approved handoff", async (t) => {
  const f = await fixture(t);
  const { text, device } = localMarker(f);
  const prior = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text };
  }));
  const id = initial(prior);
  assert.equal(await prior.drive(id), "done");
  totals(prior, id, 1, 0, 1, f, t);
  await prior.close();
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "Missing the previous response." };
  }));
  const next = initial(home, followUp, beta);
  assert.equal(await home.drive(next), "waiting");
  const { pending, attempts, spend } = home.inspect(next);
  assert.ok(pending);
  assert.ok(pending.text.includes("answer." + id));
  assert.equal(pending.text.includes(device.token), false);
  assert.equal(attempts.length, 0);
  assert.equal(spend.runMicros, 0n);
  assert.equal(f.calls.length, 1);
  assert.equal(home.exclude(next, pending.decisionId), true);
  assert.equal(await home.drive(next), "done");
  const request = JSON.stringify(f.calls.at(-1));
  assert.equal(request.includes(device.token), false);
  assert.ok(request.includes("withheld") && request.includes(followUp.text));
  totals(home, next, 1, 0, 1, f, t);
});

test("a local-only project fact blocks a turn before any dispatch or reservation", async (t) => {
  const f = await fixture(t);
  const { text, device } = localMarker(f);
  const db = new DatabaseSync(join(f.root, "core.sqlite"));
  try {
    new ContinuityStore(db).record(scope("owner"), {
      id: "local", actor: "owner", actorId: "owner", via: "message", portable: true, at: "2026-01-02T00:00:00Z",
    }, { kind: "decision", text });
  } finally {
    db.close();
  }
  f.devices.revokeDevice(device.id);
  const home = f.open(piRuntime((request) => {
    f.calls.push(request);
    return { kind: "answer", text: "No work required." };
  }));
  const id = initial(home, followUp, beta);
  assert.equal(await home.drive(id), "waiting");
  const { pending, attempts } = home.inspect(id);
  assert.ok(pending);
  assert.equal(pending.text.includes(device.token), false);
  assert.equal(home.exclude(id, pending.decisionId), false);
  assert.equal(attempts.length, 0);
  assert.equal(home.containsCredential(text), true);
  assert.equal(home.containsCredential(followUp.text), false);
  totals(home, id, 0, 0, 0, f, t);
});
