import assert from "node:assert/strict";
import { test } from "node:test";

import { fixture, initialVoice, otherVoice, type App } from "./fixture.ts";

const first = { type: "message.send", clientId: "first", text: "Which lantern is ready?" };
const second = { type: "message.send", clientId: "second", text: "Which one is next?" };
const markdown = "The [blue lantern](https://example.invalid/source) is **ready**. 🌱\n\n```\nprivate code\n```";
const spoken = "The blue lantern is ready.\ncode skipped";
const next = "The red one.";
const injected = "?text=client&voice=client&provider=client&command=settings.update&id=unknown";
const missing = "There is no such reply.";

async function playback(request: Promise<Response>, attempt: number) {
  const response = await request;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/mpeg");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([0, attempt, 255]));
}

async function denied(request: Promise<Response>, status: number, error: string) {
  const response = await request;
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error });
}

function ledger(app: App, ...runs: string[]) {
  return runs.map(id => {
    const { attempts, spend } = app.home.inspect(id);
    assert.equal(attempts.length, 1);
    const charge = attempts[0];
    assert.ok(charge && charge.status === "settled" && charge.actualMicros);
    assert.equal(spend.runMicros, BigInt(charge.actualMicros));
    assert.deepEqual(spend.pending, []);
    return { attempts, spend };
  });
}

test("overlapping playback shares one call, a voice change selects a new file and a failed write needs an explicit retry", async t => {
  const f = fixture(t, [markdown, next]);
  const app = await f.open("create");
  const one = await app.chat(first, 0);
  const two = await app.chat(second, 4);
  const turns = [...one.events, ...two.events];
  const charges = ledger(app, one.runId, two.runId);
  assert.equal(charges[1]!.spend.dayMicros, charges[0]!.spend.runMicros + charges[1]!.spend.runMicros);
  await denied(app.api("speech/" + one.inbound + injected), 404, missing);
  await denied(app.api("speech/unknown?id=" + one.id), 404, missing);
  await denied(app.api("speech/" + one.id + "%2Fcommands"), 404, missing);
  await denied(app.api("speech/" + one.id, { text: "client" }), 405, "Only GET is allowed here.");
  f.recorder.check([]);

  const hold = f.recorder.holdPair();
  try {
    await Promise.all([playback(app.play(one.id + injected), 1), playback(app.play(one.id + injected), 1)]);
  } finally {
    hold.release();
  }
  assert.deepEqual(hold.arrivals, [
    { id: one.id, started: 1, completed: 0 },
    { id: one.id, started: 1, completed: 0 },
  ]);
  const original = { id: one.id, text: spoken, voice: initialVoice };
  const changed = { ...original, voice: otherVoice };
  const failed = { id: two.id, text: next, voice: otherVoice, failed: true };
  f.recorder.check([original]);
  await playback(app.play(one.id), 1);
  const change = await app.voice(otherVoice, 8);
  await app.duplicate(first);
  assert.deepEqual(await app.replay(4), [...two.events, change]);
  f.recorder.check([original]);
  await playback(app.play(one.id), 2);
  await playback(app.play(one.id), 2);
  f.recorder.check([original, changed]);
  f.recorder.failNext();
  await denied(app.play(two.id), 503, "Speech synthesis failed (exit 7).");
  f.recorder.check([original, changed, failed]);
  assert.deepEqual(await app.replay(), [...turns, change]);
  assert.deepEqual(ledger(app, one.runId, two.runId), charges);
  await app.close();

  const resumed = await f.open("resume");
  await resumed.settings(otherVoice);
  await resumed.duplicate(first);
  assert.deepEqual(await resumed.replay(8), [change]);
  assert.deepEqual(await resumed.replay(9), []);
  await playback(resumed.play(one.id), 2);
  f.recorder.check([original, changed, failed]);
  await playback(resumed.play(two.id), 4);
  await playback(resumed.play(two.id), 4);
  const reset = await resumed.voice(initialVoice, 9);
  await playback(resumed.play(one.id), 1);
  assert.deepEqual(await resumed.replay(), [...turns, change, reset]);
  assert.deepEqual(await resumed.replay(9), [reset]);
  assert.deepEqual(ledger(resumed, one.runId, two.runId), charges);
  assert.deepEqual(f.calls, [first.text, second.text]);
  f.recorder.check([original, changed, failed, { id: two.id, text: next, voice: otherVoice }]);
});

test("an unreadable reply and live text stopped before delivery remain ineligible after reconnect and restart", { timeout: 30_000 }, async t => {
  const draft = "An unfinished sentence.";
  const f = fixture(t, ["🌱", draft], draft);
  const app = await f.open("create");
  const unreadable = await app.chat(first, 0);
  const partial = await app.chat(second, 4, draft);
  const before = [...unreadable.events, ...partial.events];
  assert.deepEqual(await app.replay(), before);
  const charges = ledger(app, unreadable.runId, partial.runId);
  async function refused(client: App) {
    await denied(client.play(unreadable.id), 422, "There is nothing to read in this reply.");
    await denied(client.play(partial.streamId), 404, missing);
    await denied(client.play(partial.id), 404, missing);
    f.recorder.check([]);
    assert.deepEqual(ledger(client, unreadable.runId, partial.runId), charges);
  }
  await refused(app);
  await app.command({ type: "run.stop", runId: partial.runId }, 202, { stopped: true });
  const tail = await app.replay(6);
  assert.equal(tail.length, 1);
  const [stop] = tail;
  assert.ok(stop?.type === "run.updated" && stop.data.id === partial.runId && stop.data.status === "stopped");
  await refused(app);
  await app.close();
  const reopened = await f.open("resume");
  assert.deepEqual(await reopened.replay(), [...before, stop]);
  await refused(reopened);
  assert.deepEqual(f.calls, [first.text, second.text]);
});

test("swapping the requesting device cannot read a cold or cached reply, even with the owner's id", async t => {
  const f = fixture(t, [markdown]);
  const app = await f.open("create");
  const reply = await app.chat(first, 0);
  const charges = ledger(app, reply.runId);
  async function swap(client: App) {
    const before = f.recorder.requests.length;
    const spoof = { "Alfred-Device-Id": f.owner.id };
    const request = (token: string) => client.api("speech/" + reply.id, undefined, token, spoof);
    await denied(request(f.other.token), 403, "This app device is not authorized.");
    await denied(request(f.trigger.token), 403, "This device may only run webhook tasks.");
    await denied(request(f.computer.token), 403, "This device may only use the runner routes.");
    assert.equal(f.recorder.requests.length, before);
    assert.deepEqual(ledger(client, reply.runId), charges);
  }
  await swap(app);
  f.recorder.check([]);
  await playback(app.play(reply.id), 1);
  await swap(app);
  await app.close();
  const resumed = await f.open("resume");
  await swap(resumed);
  await playback(resumed.play(reply.id), 1);
  assert.deepEqual(await resumed.replay(), reply.events);
  assert.deepEqual(ledger(resumed, reply.runId), charges);
  f.devices.revokeDevice(f.owner.id);
  await denied(resumed.play(reply.id), 401, "A paired device's token is required.");
  assert.deepEqual(f.recorder.requests, [reply.id, reply.id]);
  f.recorder.check([{ id: reply.id, text: spoken, voice: initialVoice }]);
  assert.deepEqual(f.calls, [first.text]);
});
