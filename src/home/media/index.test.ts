import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CARD_MAX_CHARS } from "../../agent/external-confirm.ts";
import { unescapeMarkdown } from "../../agent/literal-text.ts";
import { MEDIA_MAX_BYTES } from "../../agent/media.ts";
import { log } from "../../log.ts";
import { operation, tap } from "../external/fixtures.ts";
import {
  account, batch, clip, failed, image, offline, primary, refused, reply, save, setup, uncertain,
} from "./fixtures.ts";
import type { ImageDispatch, MediaGrant, MediaHost } from "./index.ts";

test("an owner tap binds one complete batch, exact billed usage and fresh, private output reads across restart", async (t) => {
  const { open, cards, calls, workspace, file, facts } = setup(t);
  const { media, db, budget } = open();
  const admitted = batch("lake", 3);
  const { execute, bridge } = media(admitted);
  const logs: string[] = [];
  t.mock.method(log, "info", (text: string) => logs.push(text));
  const result = await execute();
  assert.equal(calls.length, 1);
  assert.equal(cards.length, 1);
  const card = unescapeMarkdown(cards[0]!.question);
  for (const part of ["Private [lake]", "景色", "synthetic-image", "3:2", "n：3", "maxMicros：30", "images/lake/image.jpg"]) {
    assert.ok(card.includes(part), card);
  }
  const request = calls[0]!;
  assert.deepEqual(request.input, admitted.call.input);
  assert.equal(request.operationId, "lake");
  assert.match(request.intentId, /^[a-f0-9]{64}$/);
  const charge = budget.inspect(account, "lake")!;
  assert.deepEqual([charge.status, charge.purpose, charge.maxMicros, charge.actualMicros], ["settled", request.intentId, 30, 24]);
  assert.deepEqual(result, { status: "settled", count: 3, refs: result.refs });
  assert.equal(new Set(result.refs).size, 3);
  for (const [i, ref] of result.refs.entries()) {
    assert.match(ref, /^[a-f0-9]{64}$/);
    const path = "images/lake/image_00" + (i + 1) + ".jpg";
    const content = Buffer.from([255, 216, i, 255, 217]);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const read = bridge.read(ref)!;
    assert.deepEqual(read, { path, content, bytes: 5, contentType: "image/jpeg", sha256 });
    assert.deepEqual(fs.readFileSync(join(workspace, path)), content);
    read.content.fill(0);
    assert.deepEqual(bridge.read(ref)?.content, content);
  }
  assert.equal(bridge.read("foreign"), undefined);
  fs.writeFileSync(join(workspace, "images/lake/image_002.jpg"), "replacement");
  assert.deepEqual(bridge.read(result.refs[1]!)?.content, Buffer.from([255, 216, 1, 255, 217]));
  assert.deepEqual(await execute(), refused);
  assert.equal(cards.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /lake|Private|景色|\.jpg/);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^generate_image n=3 ratio=3:2 out=image_001\.jpg \(3\/8 this task\): 3 written, 0 failed in \d+s$/);
  db.close();
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /Private|景色/);
  const fresh = open();
  const local = fresh.media(admitted, offline);
  assert.deepEqual(local.bridge.inspect(), result);
  assert.deepEqual(local.bridge.read(result.refs[1]!)?.content, Buffer.from([255, 216, 1, 255, 217]));
  const foreign = fresh.media({ ...admitted, revision: 2 }, offline);
  assert.equal(foreign.bridge.inspect(), undefined);
  assert.equal(foreign.bridge.read(result.refs[1]!), undefined);
  facts.run = { ...primary, tools: [save] };
  assert.equal(local.bridge.read(result.refs[1]!), undefined);
  assert.equal(local.bridge.inspect(), undefined);
  facts.run = primary;
  assert.deepEqual(await local.execute(), refused);
  assert.deepEqual(await fresh.media(admitted).execute(), refused);
  assert.equal(calls.length, 1);
});

test("separately selected audio and video traverse saveMedia only after approval, without exposing a signed URL", async (t) => {
  const { open, urls, facts, file, workspace, cards, calls } = setup(t);
  const { db, media, budget } = open();
  for (const kind of ["audio", "video"] as const) {
    const grant = clip(kind, kind);
    const contentType = kind === "audio" ? "audio/mpeg" : "video/mp4";
    const content = Buffer.from([7, 8, 9]);
    if (kind === "video") facts.response = () => new Response(content, { headers: { "Content-Type": contentType } });
    const { execute, bridge } = media(grant);
    const before = urls.length;
    const pending = execute();
    assert.equal(urls.length, before);
    const result = await pending;
    assert.deepEqual(result, { status: "settled", count: 1, refs: [result.refs[0]] });
    assert.equal(urls.at(-1), grant.url);
    const path = grant.call.input.output;
    const sha256 = createHash("sha256").update(content).digest("hex");
    assert.deepEqual(bridge.read(result.refs[0]!), { path, content, contentType, bytes: 3, sha256 });
    assert.deepEqual(fs.readFileSync(join(workspace, path)), content);
    assert.equal(budget.inspect(account, kind)?.actualMicros, 0);
    assert.doesNotMatch(JSON.stringify([result, cards]), /invalid|ticket|private/);
  }
  assert.equal(urls.length, 2);
  assert.equal(calls.length, 0);
  db.close();
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /media\.invalid|ticket|private/);
});

test("unselected sources, protected paths and invisible, oversized or unrepresentable prompts never reach a card or adapter", async (t) => {
  const { open, calls, cards, urls, workspace } = setup(t);
  const { media, budget } = open();
  const original = batch("bad");
  const invalid = [
    ...["", " ", "\t", "x\u200b", "x\u2800", "x\u202e", "\ud800", "*".repeat(CARD_MAX_CHARS / 2)].map((prompt) => ({ prompt })),
    ...[0, -1, 1.5, 5, Number.MAX_SAFE_INTEGER].map((n) => ({ n })),
    ...["ALFRED.md", "memory/a.jpg", "bots/other/x.jpg", "images/../x.jpg", "images/x/image.png", "/tmp/image.jpg"].map((output) => ({ output })),
    { aspect_ratio: "99:1" }, { endpoint: "private" },
  ];
  for (const change of invalid) {
    const call = { name: image, input: { ...original.call.input, ...change } };
    const bad = { ...original, call } as MediaGrant;
    assert.deepEqual(await media(bad).execute(), refused);
  }
  for (const url of [
    "http://media.invalid/fixtures/bad", "https://media.invalid/fixtures/other", "https://media.invalid/fixturesX/bad",
    "https://other.invalid/fixtures/bad", "https://user@media.invalid/fixtures/bad", "https://media.invalid/fixtures/%2e%2e/bad",
  ]) {
    assert.deepEqual(await media({ ...clip("bad", "audio"), url }).execute(), refused);
  }
  for (const maxMicros of [0, -1, 0.5, Infinity, Number.MAX_VALUE]) {
    assert.deepEqual(await media({ ...original, maxMicros }).execute(), refused);
  }
  assert.deepEqual(await media(original, { generate: undefined }).execute(), refused);
  assert.deepEqual(await media(clip("bad", "video"), { save: undefined }).execute(), refused);
  assert.deepEqual(await media(original, { ask: undefined }).execute(), refused);
  assert.equal(calls.length + cards.length + urls.length, 0);
  assert.equal(budget.inspect(account, "bad"), undefined);
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test("the original admission, caller, current primary and exact tool must all agree at use and on read", async (t) => {
  const { open, cards, urls, calls, facts } = setup(t);
  const { media } = open();
  const admission = batch("one");
  const { bridge, execute } = media(admission);
  for (const change of [
    { authenticatedOwner: false }, { attended: false }, { active: false }, { actor: "child" }, { actor: "nested" },
    { principal: "other" }, { runId: "another" }, { conversationId: "different" }, { botId: "another" }, { tools: [save] },
  ] as const) {
    facts.run = { ...primary, ...change };
    assert.deepEqual(await execute(), refused);
  }
  facts.run = primary;
  for (const change of [{ principal: "other" }, { role: "specialist" }, { bot: "other" }, { turn: "other" }] as const) {
    const assignment = { ...admission.assignment, ...change };
    assert.deepEqual(await bridge.execute({ ...operation("one"), assignment }, admission.call), refused);
  }
  const different = batch("one", 2);
  assert.deepEqual(await bridge.execute(operation("one"), different.call), refused);
  assert.deepEqual(await bridge.execute(operation("two"), admission.call), refused);
  for (const change of [
    { revision: 2 }, { destination: "synthetic-video" }, { call: different.call }, { maxMicros: 11 }, { runCapMicros: 105 },
    { operationId: "other" }, { assignment: { ...admission.assignment, turn: "other" } },
  ] as const) {
    const selected = media(admission);
    Object.assign(selected.grant, change);
    assert.deepEqual(await selected.execute(), refused);
  }
  assert.equal(cards.length + calls.length + urls.length, 0);
  const result = await execute();
  assert.equal(result.count, 1);
  const ref = result.refs[0]!;
  const other = media(batch("other"));
  assert.equal(other.bridge.read(ref), undefined);
  facts.run = { ...primary, actor: "nested" };
  assert.equal(bridge.read(ref), undefined);
  assert.equal(bridge.inspect(), undefined);
  assert.equal(calls.length, 1);
});

test("declined, substituted, revoked and stopped approvals leave no hold, workspace write, origin check or generation", async (t) => {
  const { open, facts, calls, urls, workspace } = setup(t);
  const { budget, media } = open();
  const answers: NonNullable<MediaHost["ask"]>[] = [
    async (id, card) => tap(id, card, "不要"),
    async (id, card) => ({ operationId: id, outcome: { ...tap(id, card).outcome, via: "typed" } }),
    async (id, card) => tap(id, { ...card, question: "other" }),
    async (_, card) => tap("other", card),
    async (id, card) => {
      facts.run = { ...primary, active: false };
      return tap(id, card);
    },
    async (id, card) => {
      facts.now = new Date(facts.now.getTime() + 600000);
      return tap(id, card);
    },
  ];
  for (const [index, ask] of answers.entries()) {
    facts.run = primary;
    const id = "card" + index;
    assert.deepEqual(await media(clip(id, "audio"), { ask }).execute(), refused);
    assert.equal(budget.inspect(account, id), undefined);
  }
  const pending = Promise.withResolvers<ReturnType<typeof tap>>();
  const stop = new AbortController();
  const selected = media(batch("stopped"), { ask: async () => pending.promise });
  const waiting = selected.execute(stop.signal);
  stop.abort();
  assert.deepEqual(await waiting, refused);
  assert.deepEqual(await selected.execute(AbortSignal.abort()), refused);
  assert.equal(budget.report(account, primary.runId).runMicros, 0n);
  assert.equal(urls.length + calls.length, 0);
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test("a partial or empty batch costs verified usage, publishes nothing and still counts toward eight", async (t) => {
  const { open, workspace } = setup(t);
  const { media, budget } = open();
  const sent: string[] = [];
  for (const n of [2, 0]) {
    const id = "partial" + n;
    const { execute, bridge } = media(batch(id, 4), { generate: async (request) => {
      sent.push(request.operationId);
      return reply(request, n);
    } });
    assert.deepEqual(await execute(), failed);
    assert.deepEqual(bridge.inspect(), failed);
    assert.equal(budget.inspect(account, id)?.actualMicros, 32);
    assert.equal(fs.existsSync(join(workspace, "images", id)), false);
  }
  assert.deepEqual(await media(batch("extra")).execute(), refused);
  assert.deepEqual(sent, ["partial2", "partial0"]);
  assert.equal(budget.report(account, primary.runId).runMicros, 64n);
});

test("an incomplete, oversized or mismatched receipt never settles another operation or publishes unverified media", async (t) => {
  const invalid = [
    () => undefined,
    () => { throw new Error("private diagnostics"); },
    (r: ImageDispatch) => ({ ...reply(r), operationId: "another" }),
    (r: ImageDispatch) => ({ ...reply(r), intentId: "f".repeat(64) }),
    (r: ImageDispatch) => ({ ...reply(r), micros: -1 }),
    (r: ImageDispatch) => ({ ...reply(r), micros: 11 }),
    (r: ImageDispatch) => ({ ...reply(r), images: new Array(1_000_000) }),
    (r: ImageDispatch) => ({ ...reply(r), images: [Uint8Array.of()] }),
    (r: ImageDispatch) => ({ ...reply(r), images: ["private"] }),
    (r: ImageDispatch) => ({ ...reply(r), extra: "private" }),
  ];
  for (const [i, malformed] of invalid.entries()) {
    const { open, workspace } = setup(t);
    const { media, budget } = open();
    const generate = async (request: ImageDispatch) => malformed(request) as ReturnType<typeof reply>;
    const id = "invalid" + i;
    const { execute, bridge } = media(batch(id), { generate });
    assert.deepEqual(await execute(), uncertain);
    assert.deepEqual(bridge.inspect(), uncertain);
    assert.equal(budget.inspect(account, id)?.status, "unresolved");
    assert.ok(budget.report(account, primary.runId).runMicros >= 10n);
    assert.equal(fs.existsSync(join(workspace, "images", id)), false);
  }
});

test("legacy origin, size and content checks refuse bad responses without requesting any unselected hop", async (t) => {
  for (const response of [
    () => new Response(null, { status: 302, headers: { Location: "https://other.invalid/fixtures/foreign" } }),
    () => new Response(null, { status: 302, headers: { Location: "/fixtures/foreign" } }),
    () => new Response("text", { headers: { "Content-Type": "text/plain" } }),
    () => new Response("video", { headers: { "Content-Type": "video/mp4" } }),
    () => new Response("large", { headers: { "Content-Type": "audio/mpeg", "Content-Length": String(MEDIA_MAX_BYTES + 1) } }),
  ]) {
    const { open, urls, workspace, facts } = setup(t);
    const { media } = open();
    const admitted = clip("sound", "audio");
    facts.response = response;
    const result = await media(admitted).execute();
    assert.deepEqual(urls, [admitted.url]);
    assert.equal(result.count, 0);
    assert.deepEqual(result.refs, []);
    assert.equal(fs.existsSync(join(workspace, "audio", "sound")), false);
  }
});

test("the selected source, amount, adapter and original request remain fixed across approval", async (t) => {
  const { open, urls, calls, workspace } = setup(t);
  const { media } = open();
  for (const change of [
    ({ grant }: ReturnType<typeof media>) => { grant.url += "-different"; },
    ({ grant }: ReturnType<typeof media>) => { grant.maxMicros++; },
    ({ host }: ReturnType<typeof media>) => { host.save = undefined; },
    ({ host }: ReturnType<typeof media>) => { host.admitted.call.input.output = "audio/wrong/clip.mp3"; },
  ]) {
    const admitted = clip("private", "audio");
    const selected = media(admitted);
    const pending = selected.execute();
    change(selected);
    assert.deepEqual(await pending, refused);
  }
  assert.equal(urls.length + calls.length, 0);
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test("concurrent presentations of one operation get one decision, with no second chance after a decline", async (t) => {
  const { open, cards, calls, workspace } = setup(t);
  const first = open();
  const peer = open(first.budget);
  const admitted = batch("identical", 4);
  const decision = Promise.withResolvers<ReturnType<typeof tap>>();
  const late = Promise.withResolvers<ReturnType<typeof tap>>();
  const ask: MediaHost["ask"] = async (_, card) => {
    cards.push(card);
    return cards.length === 1 ? decision.promise : late.promise;
  };
  const left = first.media(admitted, { ask }).execute();
  const right = peer.media(admitted, { ask }).execute();
  assert.equal(first.budget.inspect(account, admitted.operationId), undefined);
  decision.resolve(tap(admitted.operationId, cards[0]!, "不要"));
  assert.deepEqual(await left, refused);
  late.resolve(tap(admitted.operationId, cards.at(-1)!));
  assert.deepEqual(await right, refused);
  assert.equal(peer.budget.inspect(account, admitted.operationId), undefined);
  assert.deepEqual(await open().media(admitted).execute(), refused);
  assert.equal(cards.length, 1);
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(workspace), []);
});

test("saveMedia normalizes the temporary stem while the exact source and approved output remain distinct", async (t) => {
  const { open, urls } = setup(t);
  const { media } = open();
  for (const id of ["my--audio", "my-audio", "a".repeat(45), "a".repeat(44) + "b"]) {
    const admitted = clip(id, "audio");
    const { execute, bridge } = media(admitted);
    const result = await execute();
    assert.equal(result.status, "settled");
    assert.equal(result.count, 1);
    assert.equal(bridge.read(result.refs[0]!)?.path, admitted.call.input.output);
    assert.equal(urls.at(-1), admitted.url);
  }
  assert.equal(urls.length, 4);
});

test("a different budget account taking an ID during approval cannot strand a media reservation", async (t) => {
  const { open, calls } = setup(t);
  const { media, budget } = open();
  const admitted = batch("shared", 4);
  const request = media(admitted).execute();
  const other = {
    attemptId: "shared", ownerId: "owner", runId: primary.runId,
    maxMicros: 20, runCapMicros: 30, model: "synthetic", purpose: "model",
  };
  assert.ok(budget.reserve(other));
  assert.deepEqual(await request, refused);
  assert.equal(budget.inspect("owner", "shared")?.status, "held");
  assert.equal(budget.inspect(account, "shared"), undefined);
  assert.equal((await media({ ...admitted, operationId: "replacement" }).execute()).count, 4);
  assert.deepEqual(calls.map(call => call.operationId), ["replacement"]);
});

test("a malformed envelope, mismatched identity or invalid amount never establishes an overage", async (t) => {
  const invalid = [
    (r: ImageDispatch) => ({ ...reply(r), micros: 41, operationId: "foreign" }),
    (r: ImageDispatch) => ({ ...reply(r), micros: 41, intentId: "0".repeat(64) }),
    (r: ImageDispatch) => ({ ...reply(r), micros: 41, extra: [] }),
    ({ operationId, intentId }: ImageDispatch) => ({ operationId, intentId, micros: 41, other: [] }),
    (r: ImageDispatch) => ({ ...reply(r), micros: 41.5 }),
    (r: ImageDispatch) => ({ ...reply(r), micros: Number.MAX_SAFE_INTEGER + 1 }),
    (r: ImageDispatch) => ({ ...reply(r), micros: 32, images: [Uint8Array.of(0, 1, 2, 3)] }),
  ];
  for (const malformed of invalid) {
    const { open, workspace } = setup(t);
    const { media, budget, db } = open();
    const admitted = { ...batch("proof"), maxMicros: 32 };
    const generate = async (request: ImageDispatch) => malformed(request) as ReturnType<typeof reply>;
    const { execute } = media(admitted, { generate });
    assert.deepEqual(await execute(), uncertain);
    const charge = budget.inspect(account, "proof")!;
    assert.deepEqual([charge.status, charge.reason, charge.actualMicros], ["unresolved", "missing", null]);
    assert.equal(db.prepare("SELECT micros FROM media_operations WHERE operationId = 'proof'").get()?.micros, null);
    assert.equal(budget.report(account, primary.runId).runMicros, 32n);
    assert.deepEqual(fs.readdirSync(workspace), []);
  }
});

test("a substituted audio field or revoked or stopped response leaves only the original hold", async (t) => {
  for (const mode of ["substitute", "revoke", "stop"]) {
    const { open, facts, workspace } = setup(t);
    const { media, budget, db } = open();
    const controller = new AbortController();
    const admitted = { ...clip("proof", "audio"), maxMicros: 32 };
    const { execute } = media(admitted, {
      save: async ({ operationId, intentId }) => {
        if (mode === "revoke") facts.run = { ...primary, actor: "child" };
        if (mode === "stop") controller.abort();
        const result = { operationId, intentId, micros: 41, contentType: "audio/mpeg", bytes: 3, file: "audio/2026-12-20/proof.mp3" };
        if (mode === "substitute") {
          Reflect.deleteProperty(result, "file");
          Object.assign(result, { other: "private" });
        }
        return result;
      },
    });
    assert.deepEqual(await execute(controller.signal), uncertain);
    assert.equal(budget.inspect(account, "proof")?.actualMicros, null);
    assert.equal(db.prepare("SELECT micros FROM media_operations WHERE operationId = 'proof'").get()?.micros, null);
    assert.equal(budget.report(account, primary.runId).runMicros, 32n);
    assert.deepEqual(fs.readdirSync(workspace), []);
  }
});
