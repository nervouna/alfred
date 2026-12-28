import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

import { Budget } from "../budget/index.ts";
import { Deliveries } from "../gateway/events.ts";
import { Journal } from "../journal/index.ts";
import { alpha, initial, policy } from "./fixtures.ts";
import { bound, choice, digest, exercise, page, reply, setup, stream, usage } from "./image-fixtures.ts";
import { piResponsesRuntime, piRuntime } from "./pi.ts";
import { responsesDestination } from "./runtime.ts";

function chunk(type: string, body: Buffer) {
  const bytes = Buffer.alloc(body.length + 12);
  bytes.writeUInt32BE(body.length);
  bytes.write(type, 4);
  body.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function rgb(row: number[], extra = Buffer.alloc(0), tail = Buffer.alloc(0)) {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const compressed = Buffer.concat([deflateSync(Buffer.from(row)), tail]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), extra,
    chunk("IDAT", compressed), chunk("IEND", Buffer.alloc(0)),
  ]);
}

function picture(png = rgb([0, 255, 0, 0])) {
  const file = { path: "inbox/2026-01-02/red.png", kind: "image" } as const;
  const sha256 = digest(png);
  const approved = {
    clientId: "red", text: "What color is this?", expiresAt: policy.now().getTime() + 60_000,
    source: { file, sha256 }, raster: { bytes: png.length, width: 1, height: 1, sha256 },
  };
  return { png, approved, answer: "It is red." };
}

function second() {
  return page(rgb([0, 0, 0, 255]), digest(Buffer.from("synthetic two-page document")), 2, 2, 1, 1);
}

test("only the selected PNG and question reach one metered Responses request", t => exercise(t, picture()));
test("a Unicode page question preserves the original reference and replays one reviewed answer", t => exercise(t, second()));

test("no destination inherits the right to use an image or downgrade it to text", async t => {
  const f = setup(t, picture());
  const { home } = f.open();
  for (const destination of [
    undefined, alpha, { ...choice, model: "unknown" }, { ...choice, provider: "other" },
    { ...choice, disclose: ["text"] as const }, { ...choice, disclose: ["text", "media", "tool"] as const },
  ]) {
    assert.equal(home.submit(f.intent, destination).status, "unsupported");
  }
  const file = f.intent.files[0]!;
  for (const changed of [
    { text: "Substitute" }, { text: "" }, { clientId: "other" }, { botId: "other" }, { input: "voice" },
    { files: undefined }, { files: [file, file] }, { files: [{ ...file, path: "inbox/other.png" }] },
    { files: [{ ...file, page: 1 }] }, { files: [{ ...file, kind: "file" as const }] },
  ]) assert.equal(home.submit({ ...f.intent, ...changed }, choice).status, "unsupported");
  const targets = new Map([[f.intent.clientId, { runId: "abcdef", position: 1 }]]);
  assert.equal(home.submit(f.intent, choice, targets).status, "unsupported");
  assert.deepEqual(home.events(0), []);
  await home.close();
  for (const options of [
    { image: undefined },
    { runtime: piRuntime(() => ({ kind: "answer", text: "Wrong provider" })) },
    { search: { approved: { ...f.intent, query: f.intent.text, domains: [], sources: [] }, current: () => undefined, review: () => true } },
  ]) {
    const next = f.open(options).home;
    assert.equal(next.submit(f.intent, choice).status, "unsupported");
    await next.close();
  }
  assert.equal(f.calls.length, 0);
});

test("the live decision must bind this run, actor, paired app, question, source, raster and lifetime", async t => {
  const { source, raster } = second().approved;
  for (const change of [
    undefined, { actor: "child" }, { attended: false }, { role: "specialist" }, { scope: "other" },
    { conversation: "other" }, { bot: "other" }, { principal: "other" }, { clientId: "other" },
    { deviceId: "other" }, { runId: "other" }, { text: "other" }, { model: "other" }, { provider: "other" },
    { disclose: ["text"] }, { expiresAt: policy.now().getTime() }, { url: "https://other.invalid" },
    { source: { ...source, page: 1 } }, { source: { ...source, sha256: "0".repeat(64) } },
    { raster: { ...raster, width: 2 } }, { raster: { ...raster, bytes: 1 } }, { raster: { ...raster, sha256: source.sha256 } },
  ]) {
    const f = setup(t, second());
    const { home } = f.open();
    const id = f.start(home);
    f.select(change && Object.assign(structuredClone(f.grant), change));
    assert.equal(await home.drive(id), "waiting");
    f.check(home, 0, 0, 0, 0);
    await home.close();
  }
});

test("a reopened admission cannot change devices, substitute another render, or fall back without a host", async t => {
  for (const changed of ["device", "host", "selection", "receipt", "raster", "expired"]) {
    const sample = second();
    const f = setup(t, sample);
    const first = f.open().home;
    const id = f.start(first);
    await first.close();
    const owner = f.devices.createDevice("other");
    if (changed === "device") f.grant.deviceId = owner.id;
    if (changed === "selection") {
      Object.assign(f.host.approved.source, { page: 1 });
      Object.assign(f.grant.source, { page: 1 });
      Object.assign(sample.approved.source, { page: 1 });
    }
    if (changed === "receipt") Object.assign(sample.approved.source, { page: 1 });
    if (changed === "raster") sample.png.fill(0);
    const next = f.open({
      ...(changed === "device" && { token: owner.token }),
      ...(changed === "host" && { image: undefined }),
      ...(changed === "expired" && { policy: { ...policy, now: () => new Date(f.grant.expiresAt) } }),
    }).home;
    assert.equal(await next.drive(id), "waiting");
    if (changed === "device") {
      assert.equal(next.submit(f.intent, choice).status, "conflict");
      assert.throws(() => new Deliveries(next, () => false), /Image destination changed/);
      assert.throws(() => next.bindDestination(id, choice), /Image destination changed/);
    }
    await next.close();
    const original = f.open({ image: undefined }).home;
    f.check(original, 0, 0, 0, 0);
  }
});

test("an interrupted route can only finish admission for the same question and render on the same app", async t => {
  const sample = picture();
  const f = setup(t, sample);
  const first = f.open().home;
  const admission = t.mock.method(Journal.prototype, "admit", () => { throw new Error("Interrupted admission"); });
  assert.throws(() => first.submit(f.intent, choice), /Interrupted admission/);
  admission.mock.restore();
  await first.close();
  const different = f.open({ image: undefined }).home;
  assert.equal(different.submit({ clientId: f.intent.clientId, text: "Different" }).status, "conflict");
  assert.deepEqual(different.events(0), []);
  await different.close();
  const other = f.open({ token: f.devices.createDevice("other").token }).home;
  assert.equal(other.submit(f.intent, choice).status, "conflict");
  await other.close();
  const retry = f.open().home;
  const id = f.start(retry);
  assert.equal(retry.submit({ ...f.intent, files: undefined }, choice).status, "conflict");
  assert.equal(retry.submit({ ...f.intent, text: "Different" }, choice).status, "conflict");
  assert.equal(retry.submit(f.intent, alpha).status, "conflict");
  assert.equal(retry.submit(f.intent, { ...choice, disclose: ["text"] }).status, "conflict");
  assert.equal(await retry.drive(id), "done");
  f.check(retry, 1, usage.total_tokens, 0, 1);
});

test("a changed render receipt or approval after budget dispatch cannot authorize the wire request", async t => {
  for (const change of ["approval", "receipt", "content"]) {
    const sample = second();
    const f = setup(t, sample);
    const { home } = f.open();
    const id = f.start(home);
    const dispatch = Budget.prototype.dispatch;
    const mock = t.mock.method(Budget.prototype, "dispatch", function (this: Budget, ...args: Parameters<typeof dispatch>) {
      const sent = dispatch.apply(this, args);
      if (sent) queueMicrotask(() => {
        if (change === "approval") f.host.approved.text = "Different question";
        if (change === "receipt") sample.approved.raster.width = 2;
        if (change === "content") sample.png.fill(0);
      });
      return sent;
    });
    assert.equal(await home.drive(id), "waiting");
    mock.mock.restore();
    f.check(home, 0, 0, 0, 0);
    assert.equal(home.inspect(id).attempts.length, 1);
  }
});

test("even newly attested malformed, oversized, mixed or hidden PNG data never reaches a receiver", async t => {
  const png = picture().png;
  const corrupt = Buffer.from(png);
  corrupt[30] = corrupt[30]! ^ 1;
  for (const input of [
    corrupt, png.subarray(0, -1), Buffer.concat([png, png]), Buffer.from("%PDF-1.7"), Buffer.alloc(65_537),
    rgb([0, 0, 1]), rgb([6, 1, 2, 3]), rgb(Array(8192).fill(0)), rgb([0, 1, 2, 3], chunk("tEXt", Buffer.from("PRIVATE"))),
  ]) {
    const f = setup(t, picture(input));
    const { home } = f.open();
    const result = home.submit(f.intent, choice);
    if (result.status === "accepted") {
      const id = result.receipt.runId;
      f.grant.runId = id;
      home.bindDestination(id, choice);
      assert.equal(await home.drive(id), "waiting");
    } else assert.equal(result.status, "unsupported");
    assert.equal(f.calls.length, 0);
    await home.close();
  }
});

test("a CRC-valid PNG with an additional compressed stream inside IDAT is rejected before contact", async t => {
  const tail = deflateSync(Buffer.from([0, 0, 0, 255]));
  const png = rgb([0, 255, 0, 0], Buffer.alloc(0), tail);
  const f = setup(t, picture(png));
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  f.check(home, 0, 0, 0, 0);
  assert.equal(home.inspect(id).attempts.length, 0);
});

test("loss of assent during asynchronous request preparation prevents even fixture contact", async t => {
  const f = setup(t, picture());
  const { home } = f.open();
  const id = f.start(home);
  const dispatch = Budget.prototype.dispatch;
  t.mock.method(Budget.prototype, "dispatch", function (this: Budget, ...args: Parameters<typeof dispatch>) {
    const sent = dispatch.apply(this, args);
    if (sent) queueMicrotask(() => f.select());
    return sent;
  });
  assert.equal(await home.drive(id), "waiting");
  f.check(home, 0, 0, 0, 0);
});

test("a stopped request cannot deliver its late reply or run again after reopening", { timeout: 15_000 }, async t => {
  const started = Promise.withResolvers<Request>();
  const finish = Promise.withResolvers<void>();
  const sample = picture();
  const f = setup(t, sample, async (operation, request) => {
    started.resolve(request);
    await finish.promise;
    return stream(reply(operation, sample.answer));
  });
  const { home } = f.open();
  const id = f.start(home);
  const work = home.drive(id);
  const request = await started.promise;
  const stop = home.stop(id);
  finish.resolve();
  assert.ok(request.signal.aborted);
  assert.ok(await stop);
  assert.equal(await work, "stopped");
  await home.close();
  const again = f.open().home;
  assert.equal(again.submit(f.intent, choice).status, "duplicate");
  assert.equal(await again.drive(id), "stopped");
  f.check(again, 1, bound, 1, 0);
});

test("device revocation while awaiting the fixture leaves the charge unresolved and no reply", async t => {
  const sample = picture();
  const f = setup(t, sample, operation => {
    f.devices.revokeDevice(f.grant.deviceId);
    return stream(reply(operation, sample.answer));
  });
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  assert.throws(() => home.events(0), /Owner session closed/);
  await home.close();
  f.checkStorage();
  const replacement = f.open({ token: f.devices.createDevice("other").token }).home;
  assert.equal(await replacement.drive(id), "waiting");
  assert.equal(replacement.submit(f.intent, choice).status, "conflict");
  assert.equal(replacement.inspect(id).spend.runMicros, BigInt(bound));
  assert.equal(replacement.inspect(id).spend.pending.length, 1);
  assert.equal(replacement.events(0).filter(event => event.kind === "done").length, 0);
  assert.equal(f.calls.length, 1);
});

test("refused, unreviewed and revoked replies have no delivery or retry", async t => {
  for (const state of ["refusal", "review", "late", "echo", "incomplete"]) {
    const sample = picture();
    const f = setup(t, sample, operation => {
      const frames = reply(operation, state === "echo" ? sample.png.toString("base64") : sample.answer);
      if (state === "refusal") Object.assign(frames[1]!.item!, { content: [{ type: "refusal", refusal: "PRIVATE" }] });
      if (state === "incomplete") frames.pop();
      return stream(frames);
    });
    f.host.review = () => state !== "review";
    const { home, runtime } = f.open();
    const id = f.start(home);
    const drive = runtime.drive;
    t.mock.method(runtime, "drive", async (...args: Parameters<typeof drive>) => {
      const result = await drive(...args);
      if (state === "late") f.select();
      return result;
    });
    assert.equal(await home.drive(id), "waiting");
    const pending = home.inspect(id).pending!;
    assert.equal(home.retry(id, pending.decisionId), false);
    const unknown = state === "incomplete";
    f.check(home, 1, unknown ? bound : usage.total_tokens, Number(unknown), 0);
    await home.close();
    f.checkStorage();
    const reopened = f.open().home;
    assert.equal(await reopened.drive(id), "waiting");
    assert.equal(f.calls.length, 1);
  }
});

test("the complete synthetic reservation must fit each cap", async t => {
  for (const cap of ["run", "day", "month"]) {
    const f = setup(t, picture());
    const { home } = f.open({
      runCapMicros: cap === "run" ? bound - 1 : bound,
      policy: {
        ...policy,
        limits: () => ({ timeZone: "UTC", dayMicros: cap === "day" ? bound - 1 : bound, monthMicros: cap === "month" ? bound - 1 : bound }),
      },
    });
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    f.check(home, 0, 0, 0, 0);
  }
});

test("missing, excessive, contradictory and duplicate usage stays unresolved across restart", async t => {
  for (const bill of [
    null, { ...usage, total_tokens: 1 }, { input_tokens: 3073, output_tokens: 12, total_tokens: 3085 },
    { input_tokens: 20, output_tokens: 1025, total_tokens: 1045 }, { input_tokens: 5100, output_tokens: 1, total_tokens: 5101 },
    { ...usage, input_tokens: 0, total_tokens: 12 }, "duplicate",
  ] as const) {
    const sample = second();
    const f = setup(t, sample, operation => {
      const frames = reply(operation, sample.answer, bill === "duplicate" ? usage : bill);
      if (bill === "duplicate") frames.push(frames.at(-1)!);
      return stream(frames);
    });
    const { home } = f.open();
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    await home.close();
    const reopened = f.open().home;
    assert.equal(await reopened.drive(id), "waiting");
    const charged = typeof bill === "object" && bill && bill.total_tokens > bound ? bill.total_tokens : bound;
    f.check(reopened, 1, charged, 1, 0);
  }
});

test("an earlier exchange cannot accompany a raster and the next model sees neither side of the private exchange", async t => {
  const sample = picture();
  const f = setup(t, sample);
  const ordinary = { ...responsesDestination, disclose: ["text"] } as const;
  const bodies: string[] = [];
  const runtime = piResponsesRuntime(async request => {
    bodies.push(await request.text());
    return stream(reply("ordinary", "Ordinary answer."));
  });
  const first = f.open({ runtime, image: undefined }).home;
  const earlier = initial(first, { clientId: "earlier", text: "Earlier private words" }, ordinary);
  assert.equal(await first.drive(earlier), "done");
  await first.close();
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "done");
  await home.close();
  const later = f.open({ runtime, image: undefined }).home;
  const next = initial(later, { clientId: "later", text: "Continue" }, ordinary);
  assert.equal(await later.drive(next), "done");
  assert.equal(bodies.length, 2);
  const last = bodies[1]!;
  assert.match(last, /Earlier private words/);
  assert.doesNotMatch(last, /input_image|data:image|red.png/);
  assert.ok(!last.includes(sample.answer) && !last.includes(f.intent.text));
  assert.equal(f.calls.length, 1);
});
