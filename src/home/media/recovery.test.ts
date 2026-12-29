import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { Budget, type BudgetAttempt } from "../budget/index.ts";
import { account, batch, clip, failed, offline, primary, refused, reply, setup, uncertain } from "./fixtures.ts";
import type { ImageDispatch, MediaHost } from "./index.ts";

test("competing connections share task counts and output names, including while generation is still pending", async (t) => {
  const { open, workspace, calls } = setup(t);
  const first = open();
  const second = open(first.budget);
  const started = Promise.withResolvers<ImageDispatch>();
  const pending = Promise.withResolvers<ReturnType<typeof reply>>();
  const original = batch("batch", 4);
  const request = first.media(original, { generate: async (request) => {
    calls.push(request);
    started.resolve(request);
    return pending.promise;
  } }).execute();
  const sent = await started.promise;
  assert.equal(second.budget.inspect(account, "batch")?.status, "dispatched");
  assert.equal(second.budget.report(account, primary.runId).runMicros, 40n);
  assert.deepEqual(await second.media({ ...original, operationId: "same" }).execute(), refused);
  assert.deepEqual(await second.media(original).execute(), refused);
  assert.equal(fs.existsSync(join(workspace, "images", "batch")), false);
  assert.equal((await second.media(batch("next", 4)).execute()).count, 4);
  assert.deepEqual(await second.media(batch("over")).execute(), refused);
  assert.deepEqual(calls.map(({ operationId }) => operationId), ["batch", "next"]);
  pending.resolve(reply(sent));
  assert.equal((await request).count, 4);
  assert.equal(first.budget.report(account, primary.runId).runMicros, 64n);
  assert.deepEqual(await open().media(batch("extra")).execute(), refused);
  assert.equal(calls.length, 2);
});

test("provider and non-model reservations share their respective limits and cannot fund one another", async (t) => {
  const { open, calls, facts } = setup(t);
  const { media, budget } = open();
  const model = {
    ownerId: "owner", runId: primary.runId, attemptId: "model", model: "synthetic", purpose: "owner",
    runCapMicros: 30, maxMicros: 30,
  };
  assert.ok(budget.reserve(model) && budget.dispatch(model));
  assert.equal(budget.settle(model, 30), "settled");
  assert.equal(budget.reserve({ ...model, attemptId: "second" }), false);
  const tool = { ...model, ownerId: account, attemptId: "tool", model: "external", runCapMicros: 100, maxMicros: 90 };
  assert.ok(budget.reserve(tool) && budget.dispatch(tool));
  assert.equal(budget.settle(tool, 90), "settled");
  assert.deepEqual(await media(batch("two", 2)).execute(), refused);
  assert.equal((await media(batch("one")).execute()).count, 1);
  assert.equal(budget.report("owner", primary.runId).monthMicros, 30n);
  assert.equal(budget.report(account, primary.runId).monthMicros, 98n);
  facts.run.runId = "next";
  const next = batch("three", 3);
  next.assignment.turn = facts.run.runId;
  assert.deepEqual(await media(next).execute(), refused);
  assert.equal(calls.length, 1);
});

test("existing files, protected links and failures during publication never replace or partially deliver a batch", async (t) => {
  const { open, calls, workspace } = setup(t);
  const { db, media, budget } = open();
  const base = join(workspace, "images");
  fs.mkdirSync(join(base, "old"), { recursive: true });
  const old = join(base, "old", "image.jpg");
  fs.writeFileSync(old, "old");
  fs.mkdirSync(join(workspace, "memory"));
  fs.symlinkSync(join(workspace, "memory"), join(base, "alias"));
  assert.deepEqual(await media(batch("old")).execute(), refused);
  assert.deepEqual(await media(batch("alias")).execute(), refused);
  assert.equal(fs.readFileSync(old, "utf8"), "old");
  assert.deepEqual(fs.readdirSync(join(workspace, "memory")), []);
  assert.equal(calls.length, 0);
  db.exec("CREATE TEMP TRIGGER fail_write BEFORE INSERT ON media_files WHEN new.position = 1 BEGIN SELECT RAISE(ABORT, 'write failed'); END");
  const { execute, bridge } = media(batch("broken", 3));
  assert.deepEqual(await execute(), failed);
  assert.deepEqual(bridge.inspect(), failed);
  assert.equal(fs.existsSync(join(base, "broken")), false);
  assert.equal(db.prepare("SELECT count(*) AS total FROM media_files").get()?.total, 0);
  assert.equal(budget.inspect(account, "broken")?.actualMicros, 24);
  assert.deepEqual(await execute(), refused);
  assert.equal(calls.length, 1);
});

test("stopped or revoked generation cannot deliver a late result and an uncertain hold survives a fresh session", async (t) => {
  for (const mode of ["stop", "revoke", "reopen", "replace", "expire"]) {
    const { open, workspace, facts, calls } = setup(t);
    const { media, db } = open();
    const stop = new AbortController();
    const started = Promise.withResolvers<ImageDispatch>();
    const pending = Promise.withResolvers<ReturnType<typeof reply>>();
    const admitted = batch("late", 2);
    const active = media(admitted, { generate: async (request) => {
      calls.push(request);
      started.resolve(request);
      return pending.promise;
    } });
    const result = active.execute(stop.signal);
    const sent = await started.promise;
    if (mode === "stop") {
      stop.abort();
      assert.deepEqual(await result, uncertain);
    }
    if (mode === "revoke") facts.run = { ...primary, tools: [] };
    if (mode === "reopen") db.close();
    if (mode === "expire") facts.now = new Date(facts.now.getTime() + 600000);
    if (mode === "replace") {
      fs.renameSync(workspace, workspace + "-original");
      fs.mkdirSync(workspace, { mode: 0o700 });
    }
    pending.resolve(reply(sent));
    assert.deepEqual(await result, uncertain);
    facts.run = primary;
    const fresh = open();
    const restored = fresh.media(admitted, offline);
    assert.deepEqual(restored.bridge.inspect(), uncertain);
    assert.equal(restored.bridge.reconcile(), false);
    assert.equal(fresh.budget.inspect(account, "late")?.status, "unresolved");
    assert.equal(fresh.budget.report(account, primary.runId).runMicros, 20n);
    assert.equal(fs.existsSync(join(workspace, "images", "late")), false);
    assert.deepEqual(await fresh.media(admitted).execute(), refused);
    assert.deepEqual(await fresh.media(batch("again")).execute(), refused);
    assert.equal(calls.length, 1);
  }
});

test("an interrupted pre-send marker is the only restart that proves a free unsent request", async (t) => {
  const { open, calls } = setup(t);
  const { db, media } = open();
  const admitted = batch("before");
  const { execute } = media(admitted);
  db.exec("CREATE TEMP TRIGGER stop_marker BEFORE UPDATE OF dispatched ON media_operations BEGIN SELECT RAISE(IGNORE); END");
  assert.deepEqual(await execute(), uncertain);
  assert.equal(calls.length, 0);
  db.close();
  const fresh = open();
  const { bridge } = fresh.media(admitted, offline);
  assert.deepEqual(bridge.inspect(), uncertain);
  assert.equal(fresh.budget.inspect(account, "before")?.reason, "dispatched at restart");
  assert.equal(bridge.reconcile(), true);
  assert.equal(bridge.reconcile(), false);
  assert.equal(fresh.budget.inspect(account, "before")?.actualMicros, 0);
  assert.deepEqual(await fresh.media(admitted).execute(), refused);
  assert.equal(calls.length, 0);
});

test("a durable receipt survives an interrupted settlement and is reconciled once without engines or a second delivery", async (t) => {
  const { open, calls, workspace } = setup(t);
  const { db, media } = open();
  db.exec("CREATE TEMP TRIGGER stop_settle BEFORE UPDATE ON budget_attempts WHEN new.status = 'settled' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const admitted = batch("after");
  assert.deepEqual(await media(admitted).execute(), uncertain);
  db.close();
  const fresh = open();
  const file = join(workspace, "images", "after", "image.jpg");
  const stat = fs.statSync(file);
  const { bridge } = fresh.media(admitted, offline);
  assert.deepEqual(bridge.inspect(), uncertain);
  assert.equal(fresh.media({ ...admitted, revision: 2 }, offline).bridge.reconcile(), false);
  assert.equal(bridge.reconcile(), true);
  assert.equal(bridge.reconcile(), false);
  assert.equal(fresh.budget.report(account, primary.runId).runMicros, 8n);
  const result = bridge.inspect()!;
  assert.equal(result.status, "settled");
  assert.equal(result.count, 1);
  assert.deepEqual(bridge.read(result.refs[0]!)?.content, Buffer.from([255, 216, 0, 255, 217]));
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.deepEqual(await fresh.media(admitted).execute(), refused);
  assert.equal(calls.length, 1);
});

test("a failure to persist attributable usage keeps the hold even if an adapter returned a complete batch", async (t) => {
  const { open, workspace, calls } = setup(t);
  const { db, media, budget } = open();
  const generate: MediaHost["generate"] = async request => reply(request);
  const admitted = batch("lost");
  const { execute } = media(admitted, { generate });
  db.exec("CREATE TEMP TRIGGER lose_usage BEFORE UPDATE OF micros ON media_operations BEGIN SELECT RAISE(IGNORE); END");
  assert.deepEqual(await execute(), uncertain);
  assert.equal(budget.inspect(account, "lost")?.status, "unresolved");
  assert.deepEqual(await media(batch("another")).execute(), refused);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(join(workspace, "images", "lost")), false);
  db.close();
  const fresh = open();
  assert.equal(fresh.media(admitted, offline).bridge.reconcile(), false);
  assert.equal(fresh.budget.report(account, primary.runId).runMicros, 10n);
});

test("a publication error rolls back only an uncommitted directory and preserves the verified charge", async (t) => {
  for (const committed of [false, true]) {
    const { open, workspace, calls } = setup(t);
    const { db, media, budget } = open();
    const directory = join(workspace, "images", "commit");
    const original = db.exec.bind(db);
    let interrupted = false;
    t.mock.method(db, "exec", (sql: string) => {
      if (!interrupted && sql === "COMMIT" && fs.existsSync(directory)) {
        interrupted = true;
        if (committed) original(sql);
        throw new Error("publication interrupted");
      }
      original(sql);
    });
    const { execute, bridge } = media(batch("commit", 2));
    const result = await execute();
    assert.ok(interrupted);
    assert.equal(fs.existsSync(directory), committed);
    assert.equal(result.status, committed ? "settled" : "failed");
    assert.equal(result.count, committed ? 2 : 0);
    assert.deepEqual(bridge.inspect(), result);
    assert.equal(budget.inspect(account, "commit")?.actualMicros, 16);
    assert.deepEqual(await execute(), refused);
    assert.equal(calls.length, 1);
  }
});

test("a fresh session can reclaim a pre-reservation interruption but a live peer cannot release it", async (t) => {
  const { open, calls, cards, facts } = setup(t);
  const first = open();
  const peer = open(first.budget);
  const admitted = batch("orphan", 4);
  const live = peer.media(admitted, offline).bridge;
  const reserve = Budget.prototype.reserve;
  let recovered: boolean | undefined;
  t.mock.method(Budget.prototype, "reserve", function (this: Budget, attempt: BudgetAttempt) {
    if (attempt.attemptId !== "orphan") return reserve.call(this, attempt);
    recovered = live.reconcile();
    first.db.close();
    throw new Error("interrupted before reserve");
  });
  assert.deepEqual(await first.media(admitted).execute(), refused);
  assert.equal(recovered, false);
  assert.equal(peer.budget.inspect(account, "orphan"), undefined);
  assert.deepEqual(live.inspect(), uncertain);
  assert.equal(live.reconcile(), false);
  const next = open();
  const restored = next.media(admitted, offline).bridge;
  assert.deepEqual(restored.inspect(), uncertain);
  assert.equal(live.reconcile(), false);
  assert.equal(next.media({ ...admitted, maxMicros: 41 }, offline).bridge.reconcile(), false);
  facts.run = { ...primary, actor: "child" };
  assert.equal(restored.reconcile(), false);
  facts.run = primary;
  assert.equal(restored.reconcile(), true);
  assert.equal(restored.reconcile(), false);
  assert.deepEqual(restored.inspect(), refused);
  assert.equal(next.budget.inspect(account, "orphan"), undefined);
  assert.deepEqual(await next.media(admitted).execute(), refused);
  assert.equal(cards.length, 1);
  assert.equal((await next.media({ ...admitted, operationId: "reuse" }).execute()).count, 4);
  assert.equal((await next.media(batch("other", 4)).execute()).count, 4);
  assert.deepEqual(calls.map(call => call.operationId), ["reuse", "other"]);
});

test("an interrupted return of a held budget does not strand the reserved folder or image count", async (t) => {
  const { open, calls } = setup(t);
  const first = open();
  const admitted = batch("returned", 4);
  const release = Budget.prototype.release;
  t.mock.method(Budget.prototype, "dispatch", () => false, { times: 1 });
  t.mock.method(Budget.prototype, "release", function (this: Budget, attempt: BudgetAttempt) {
    const released = release.call(this, attempt);
    first.db.close();
    return released;
  }, { times: 1 });
  assert.deepEqual(await first.media(admitted).execute(), refused);
  assert.equal(first.db.isOpen, false);
  const fresh = open();
  const { bridge } = fresh.media(admitted, offline);
  assert.equal(fresh.budget.inspect(account, "returned")?.status, "released");
  assert.deepEqual(bridge.inspect(), uncertain);
  assert.equal(bridge.reconcile(), true);
  assert.equal(bridge.reconcile(), false);
  assert.deepEqual(bridge.inspect(), refused);
  assert.deepEqual(await fresh.media(admitted).execute(), refused);
  assert.equal((await fresh.media({ ...admitted, operationId: "reuse" }).execute()).count, 4);
  assert.equal((await fresh.media(batch("other", 4)).execute()).count, 4);
  assert.deepEqual(calls.map(call => call.operationId), ["reuse", "other"]);
});

test("zero settlement and slot cleanup can themselves be interrupted without replaying an unsent request", async (t) => {
  const { open, calls } = setup(t);
  const first = open();
  const admitted = batch("marker", 4);
  const { execute } = first.media(admitted);
  first.db.exec("CREATE TEMP TRIGGER no_send BEFORE UPDATE OF dispatched ON media_operations BEGIN SELECT RAISE(IGNORE); END");
  assert.deepEqual(await execute(), uncertain);
  first.db.close();
  const second = open();
  const restored = second.media(admitted, offline).bridge;
  second.db.exec("CREATE TEMP TRIGGER no_release BEFORE UPDATE OF folder ON media_operations BEGIN SELECT RAISE(IGNORE); END");
  assert.equal(restored.reconcile(), false);
  assert.equal(second.budget.inspect(account, "marker")?.actualMicros, 0);
  assert.deepEqual(restored.inspect(), uncertain);
  second.db.close();
  const third = open();
  const fresh = third.media(admitted, offline).bridge;
  assert.equal(fresh.reconcile(), true);
  assert.equal(fresh.reconcile(), false);
  assert.deepEqual(fresh.inspect(), refused);
  assert.equal((await third.media({ ...admitted, operationId: "reuse" }).execute()).count, 4);
  assert.equal((await third.media(batch("other", 4)).execute()).count, 4);
  assert.deepEqual(calls.map(call => call.operationId), ["reuse", "other"]);
});

test("a directory moved just before a lost commit stays uncertain and never becomes a source of unverified bytes", async (t) => {
  const { open, calls, workspace } = setup(t);
  const first = open();
  const admitted = batch("moved", 4);
  const destination = join(workspace, "images", "moved");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] === destination) first.db.close();
  });
  assert.deepEqual(await first.media(admitted).execute(), uncertain);
  assert.equal(first.db.isOpen, false);
  assert.equal(fs.readdirSync(destination).length, 4);
  const fresh = open();
  const { bridge } = fresh.media(admitted, offline);
  assert.equal(bridge.reconcile(), true);
  assert.equal(bridge.reconcile(), false);
  assert.equal(fresh.budget.inspect(account, "moved")?.actualMicros, 32);
  assert.deepEqual(bridge.inspect(), uncertain);
  const foreign = join(destination, "other");
  fs.writeFileSync(foreign, "unrelated");
  assert.deepEqual(await fresh.media(admitted).execute(), refused);
  assert.deepEqual(bridge.inspect(), uncertain);
  assert.equal(fs.readFileSync(foreign, "utf8"), "unrelated");
  assert.equal(calls.length, 1);
});

test("a known excess interrupted before settlement remains unresolved at its full amount after restart", async (t) => {
  const { open, workspace } = setup(t);
  const first = open();
  const admitted = batch("overage", 4);
  first.db.exec("CREATE TEMP TRIGGER lose_excess BEFORE UPDATE OF status ON budget_attempts WHEN new.reason = 'excess' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const { execute } = first.media(admitted, { generate: async request => ({ ...reply(request), micros: 41 }) });
  assert.deepEqual(await execute(), uncertain);
  first.db.close();
  const fresh = open();
  const { bridge } = fresh.media(admitted, offline);
  assert.equal(bridge.reconcile(), true);
  assert.equal(bridge.reconcile(), false);
  const charge = fresh.budget.inspect(account, "overage")!;
  assert.deepEqual([charge.status, charge.reason, charge.actualMicros], ["unresolved", "excess", 41]);
  assert.equal(fresh.budget.report(account, primary.runId).runMicros, 41n);
  assert.deepEqual(bridge.inspect(), uncertain);
  assert.deepEqual(await fresh.media(batch("again")).execute(), refused);
  assert.equal(fs.existsSync(join(workspace, "images", "overage")), false);
});

test("an interrupted settlement cannot prevent recovery of an independent verified sibling on the same ledger", async (t) => {
  const { open } = setup(t);
  const first = open();
  const a = batch("left");
  const b = batch("right");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const left = first.media(a, { generate: async request => {
    await started.promise;
    return reply(request);
  } });
  const right = first.media(b, { generate: async request => {
    started.resolve();
    await release.promise;
    return reply(request);
  } });
  first.db.exec("CREATE TEMP TRIGGER lose_first BEFORE UPDATE ON budget_attempts WHEN new.attemptId = 'left' AND new.status = 'settled' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const firstResult = left.execute();
  const secondResult = right.execute();
  assert.deepEqual(await firstResult, uncertain);
  release.resolve();
  assert.deepEqual(await secondResult, uncertain);
  const charge = first.budget.inspect(account, "right")!;
  assert.deepEqual([charge.reason, charge.actualMicros], ["receipt interrupted", 8]);
  assert.equal(right.bridge.reconcile(), false);
  first.db.close();
  const fresh = open();
  const one = fresh.media(a, offline).bridge;
  const two = fresh.media(b, offline).bridge;
  assert.equal(one.reconcile(), true);
  assert.equal(two.reconcile(), true);
  assert.equal(two.reconcile(), false);
  assert.equal(two.inspect()?.status, "settled");
  assert.equal(fresh.budget.report(account, primary.runId).pending.length, 0);
  assert.equal(fresh.budget.report(account, primary.runId).runMicros, 16n);
});

test("publication rollback never takes a changed or newly populated directory with it", async (t) => {
  for (const name of ["unrelated", "image_001.jpg"]) {
    const { open, workspace } = setup(t);
    const { db, media, budget } = open();
    const directory = join(workspace, "images", "changed");
    const foreign = join(directory, name);
    const original = db.exec.bind(db);
    let interrupted = false;
    t.mock.method(db, "exec", (sql: string) => {
      if (!interrupted && sql === "COMMIT" && fs.existsSync(directory)) {
        interrupted = true;
        fs.writeFileSync(foreign, "other");
        throw new Error("publication interrupted");
      }
      original(sql);
    });
    const selected = media(batch("changed", 2));
    assert.deepEqual(await selected.execute(), uncertain);
    assert.ok(interrupted);
    assert.equal(fs.readFileSync(foreign, "utf8"), "other");
    assert.deepEqual(selected.bridge.inspect(), uncertain);
    assert.equal(budget.inspect(account, "changed")?.actualMicros, 16);
  }
});

for (const defect of ["invalid JPEG", "excess image count", "unreadable image", "missing audio file"]) {
  test("a matched overage survives " + defect + " and two cold reopens without accessing the output", async (t) => {
    for (const interrupted of [false, true]) {
      const { open, workspace } = setup(t);
      const first = open();
      const source = defect === "missing audio file" ? clip("proof", "audio") : batch("proof");
      const admitted = { ...source, maxMicros: 32 };
      const audio = "audio/2026-12-20/proof.mp3";
      const lookups = t.mock.method(fs, "lstatSync");
      let contacts = 0;
      let reads = 0;
      const { execute } = first.media(admitted, {
        generate: async request => {
          contacts++;
          const receipt = reply(request, defect === "excess image count" ? 2 : 1);
          if (defect === "invalid JPEG") receipt.images[0] = Uint8Array.of(0, 1, 2, 3);
          if (defect === "unreadable image") {
            Object.defineProperty(receipt.images[0]!, "buffer", { get() {
              reads++;
              throw new Error("unexpected image read");
            } });
          }
          return { ...receipt, micros: 41 };
        },
        save: async ({ operationId, intentId }) => {
          contacts++;
          return { operationId, intentId, micros: 41, file: audio, contentType: "audio/mpeg", bytes: 3 };
        },
      });
      if (interrupted) {
        first.db.exec("CREATE TEMP TRIGGER stop_usage BEFORE UPDATE ON budget_attempts WHEN new.status = 'unresolved' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
      }
      assert.deepEqual(await execute(), uncertain);
      assert.equal(contacts, 1);
      assert.equal(reads, 0);
      assert.equal(lookups.mock.calls.some(call => String(call.arguments[0]).endsWith(audio)), false);
      lookups.mock.restore();
      assert.equal(first.db.prepare("SELECT micros FROM media_operations WHERE operationId = 'proof'").get()?.micros, 41);
      assert.equal(first.db.prepare("SELECT count(*) AS total FROM media_files").get()?.total, 0);
      assert.equal(first.budget.inspect(account, "proof")?.actualMicros, interrupted ? null : 41);
      first.db.close();
      for (let session = 0; session < 2; session++) {
        const fresh = open();
        const { bridge } = fresh.media(admitted, offline);
        assert.equal(bridge.reconcile(), interrupted && session === 0);
        assert.deepEqual(bridge.inspect(), uncertain);
        const charge = fresh.budget.inspect(account, "proof")!;
        assert.deepEqual([charge.status, charge.reason, charge.actualMicros], ["unresolved", "excess", 41]);
        assert.equal(fresh.budget.report(account, primary.runId).runMicros, 41n);
        assert.deepEqual(await fresh.media(admitted).execute(), refused);
        assert.deepEqual(await fresh.media(batch("another")).execute(), refused);
        fresh.db.close();
      }
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
  });
}
