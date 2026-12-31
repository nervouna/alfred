import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { Budget } from "../budget/index.ts";
import { Journal } from "../journal/index.ts";
import { openCore, type CoreOptions } from "./core.ts";
import { openHistory } from "./history.ts";
import { reconcile } from "./reconcile.ts";

const snapshot = "a".repeat(64);
const model = "gpt-6.3-astra";
const device = "ab2345";
const message = { type: "message.send", clientId: "private-id", text: "Private question" } as const;
const refused = /Invalid stopped home comparison/;
const empty = {
  commands: 0, events: 0, answers: 0, pending: 0, charges: 0,
  settledMicros: 0, outstandingMicros: 0, unsettled: 0, unknown: 0, overages: 0, excessMicros: 0,
};

function hash(file: string) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function fixture(t: TestContext, outputTokens = 5) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "reconcile-")));
  const source = join(root, "core.sqlite");
  const log = join(root, "events");
  fs.writeFileSync(log, "", { mode: 0o600 });
  const directories: string[] = [];
  t.after(() => {
    for (const directory of directories) fs.chmodSync(directory, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  let calls = 0;
  const options: CoreOptions = {
    directory: root, snapshot, history: openHistory(log, hash(log)), apiKey: "test-only-key",
    profile: () => ({ model, instructions: "Test", runCapMicros: 1_000_000 }),
    bots: new Map(), authorize: id => id === device, reserved: () => false,
    policy: {
      now: () => new Date("2026-12-31T13:00:00Z"),
      limits: () => ({ timeZone: "UTC", dayMicros: 2_000_000, monthMicros: 4_000_000 }),
    },
    async transport() {
      if (++calls > 1) throw new Error("Lost receipt");
      const item = {
        type: "message", id: "msg_a", role: "assistant", status: "completed", phase: "final_answer",
        content: [{ type: "output_text", text: "Private response" }],
      };
      const response = {
        id: "resp_a", model, service_tier: "default", status: "completed", output: [item],
        usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens, total_tokens: 100 + outputTokens },
      };
      const entries = [{ type: "response.output_item.done", item, output_index: 0 }, { type: "response.completed", response }];
      const frames = entries.map(entry => "data: " + JSON.stringify(entry) + "\n\n").join("");
      return new Response(frames + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  };

  async function send(clientId?: string, text: string = message.text) {
    const core = openCore(options, !fs.existsSync(source));
    try {
      if (clientId) assert.equal(await core.admit({ ...message, clientId, text }, device), "accepted");
      for (let i = 0; i < 500; i++) {
        if (core.runs().every(({ run }) => run.status !== "queued" && run.status !== "running")) return;
        await setTimeout(10);
      }
      assert.fail("Request did not settle");
    } finally {
      await core.close();
    }
  }

  function copy(change?: (db: DatabaseSync) => void) {
    const directory = fs.mkdtempSync(join(root, "captured-"));
    directories.push(directory);
    const file = join(directory, "core.sqlite");
    fs.copyFileSync(source, file);
    if (change) {
      const db = new DatabaseSync(file);
      try { change(db); } finally { db.close(); }
    }
    fs.chmodSync(file, 0o400);
    fs.chmodSync(directory, 0o500);
    return { directory, file, sha256: hash(file) };
  }
  return { root, send, copy, policy: options.policy, calls: () => calls };
}

test("a sealed capture compares to an independent restore without authorizing rollback or exposing chat contents", async t => {
  const f = fixture(t);
  await f.send();
  const fresh = f.copy();
  await f.send();
  const reopened = f.copy();
  assert.deepEqual(reconcile(snapshot, fresh, reopened), { before: empty, after: empty, delta: empty });
  await f.send(message.clientId);
  const completed = f.copy();
  const one = { ...empty, commands: 1, events: 3, answers: 1, charges: 1, settledMicros: 1000 };
  const result = { before: empty, after: one, delta: one };
  assert.deepEqual(reconcile(snapshot, fresh, completed), result);
  const cli = fileURLToPath(new URL("reconcile.ts", import.meta.url));
  const args = [cli, snapshot, fresh.directory, fresh.sha256, completed.directory, completed.sha256];
  const child = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(child.stdout), result);
  const failure = spawnSync(process.execPath, [...args.slice(0, -1), "Private"], { encoding: "utf8" });
  assert.equal(failure.status, 1);
  assert.equal(failure.stdout, "");
  assert.doesNotMatch(failure.stderr, /Private|captured-/);
  assert.equal(hash(fresh.file), fresh.sha256);
  assert.equal(hash(completed.file), completed.sha256);
  assert.equal(f.calls(), 1);
});

test("a stop and a lost receipt keep zero-cost commands distinct from unsettled charges", async t => {
  const f = fixture(t);
  await f.send(message.clientId);
  const before = f.copy();
  await f.send("stop", "/stop");
  await f.send("later");
  const after = f.copy();
  const { delta } = reconcile(snapshot, before, after);
  assert.ok(delta.outstandingMicros > 0);
  assert.deepEqual(delta, {
    ...empty, commands: 2, events: 6, unsettled: 1, unknown: 1, outstandingMicros: delta.outstandingMicros,
  });
  assert.throws(() => reconcile(snapshot, after, before), refused);
  assert.equal(f.calls(), 2);
});

test("an overage keeps the full confirmed exposure and cannot turn into an authorized reply", async t => {
  const f = fixture(t, 20_000);
  await f.send();
  const before = f.copy();
  await f.send(message.clientId);
  const after = f.copy();
  const { delta } = reconcile(snapshot, before, after);
  assert.ok(delta.excessMicros > 0 && delta.excessMicros < 800_800);
  assert.deepEqual(delta, {
    ...empty, commands: 1, events: 3, unsettled: 1, outstandingMicros: 800_800, overages: 1, excessMicros: delta.excessMicros,
  });
  const clipped = f.copy(db => db.exec("UPDATE budget_attempts SET actualMicros=maxMicros"));
  assert.throws(() => reconcile(snapshot, before, clipped), refused);
  assert.equal(f.calls(), 1);
});

test("an accepted command interrupted before device registration stays pending without a bill", async t => {
  const f = fixture(t);
  await f.send();
  const before = f.copy();
  const after = f.copy(db => {
    const journal = new Journal(db);
    assert.equal(journal.admit("owner", message).status, "accepted");
  });
  assert.deepEqual(reconcile(snapshot, before, after).delta, { ...empty, commands: 1, events: 1, pending: 1 });
  assert.equal(f.calls(), 0);
});

for (const status of ["held", "dispatched"]) {
  test(`restarting a ${status} attempt preserves its exposure and accepts only its exact recovery reason`, async t => {
    const f = fixture(t);
    await f.send();
    const db = new DatabaseSync(join(f.root, "core.sqlite"));
    const maxMicros = 12_345;
    try {
      const journal = new Journal(db);
      const budget = new Budget(db, f.policy);
      const admission = journal.admit("owner", message);
      assert.equal(admission.status, "accepted");
      const { runId } = admission.receipt;
      const attemptId = randomUUID();
      db.prepare("INSERT INTO submissions VALUES (?, ?, ?)").run(runId, device, attemptId);
      assert.equal(journal.claim("owner", runId).status, "applied");
      const attempt = { ownerId: "owner", runId, attemptId, model, purpose: "chat", maxMicros, runCapMicros: 1_000_000 };
      assert.equal(budget.reserve(attempt), true);
      if (status === "dispatched") assert.equal(budget.dispatch(attempt), true);
    } finally {
      db.close();
    }
    const before = f.copy();
    const forged = f.copy(copy => {
      copy.prepare("UPDATE budget_attempts SET status='unresolved', reason=?").run(status + " at restart");
    });
    assert.throws(() => reconcile(snapshot, before, forged), refused);
    await f.send();
    const after = f.copy();
    const exposure = { ...empty, commands: 1, unsettled: 1, unknown: 1, outstandingMicros: maxMicros };
    assert.deepEqual(reconcile(snapshot, before, after), {
      before: { ...exposure, events: 2, pending: 1 },
      after: { ...exposure, events: 3 },
      delta: { ...empty, events: 1, pending: -1 },
    });
    const wrong = status === "held" ? "dispatched at restart" : "held at restart";
    for (const change of [
      "UPDATE budget_attempts SET reason='" + wrong + "'",
      "UPDATE budget_attempts SET reason='missing'",
      "UPDATE budget_attempts SET runCapMicros=runCapMicros+1",
      "UPDATE budget_attempts SET day='2026-12-30'",
      "UPDATE budget_attempts SET actualMicros=1",
    ]) {
      const invalid = f.copy(copy => copy.exec(change));
      assert.throws(() => reconcile(snapshot, before, invalid), refused, change);
    }
    await f.send();
    assert.deepEqual(reconcile(snapshot, after, f.copy()).delta, empty);
    assert.equal(f.calls(), 0);
  });
}

test("independently rehashed changes cannot replace earlier commands, devices, attempts, charges or journal entries", async t => {
  const f = fixture(t);
  await f.send(message.clientId);
  const before = f.copy();
  for (const change of [
    "UPDATE journal_commands SET intent=replace(intent, 'Private question', 'Other question')",
    "UPDATE journal_events SET at='2026-12-31T11:00:00.000Z' WHERE id=1",
    "UPDATE submissions SET device='ef5678'",
    "UPDATE budget_attempts SET maxMicros=maxMicros+1",
    "UPDATE budget_attempts SET actualMicros=actualMicros+1",
    "UPDATE budget_attempts SET actualMicros=1001; UPDATE gateway_charges SET charge=replace(charge, '1000', '1001')",
  ]) {
    const after = f.copy(db => db.exec(change));
    assert.throws(() => reconcile(snapshot, before, after), refused, change);
  }
});

test("even a new suffix must agree across admission, delivery and the budget", async t => {
  const f = fixture(t);
  await f.send();
  const before = f.copy();
  await f.send(message.clientId);
  for (const change of [
    "UPDATE origin SET snapshot=lower(hex(randomblob(32)))",
    "UPDATE origin SET writer='not-a-writer'",
    "UPDATE submissions SET device='phone'",
    "DELETE FROM submissions",
    "UPDATE budget_attempts SET purpose='task'",
    "UPDATE budget_attempts SET model='unapproved'",
    "UPDATE budget_attempts SET attemptId='b25e7a2f-6354-4cc8-9876-15615bdd41ae'",
    "UPDATE budget_attempts SET runCapMicros=1",
    "UPDATE budget_attempts SET month='2027-01'",
    "UPDATE budget_attempts SET actualMicros=10",
    "UPDATE gateway_charges SET identity='[]'",
    "UPDATE gateway_charges SET charge='{}'",
    "DELETE FROM gateway_charges",
    "DELETE FROM journal_events WHERE id=2",
    "UPDATE journal_events SET body=cast(x'ff' AS TEXT) WHERE id=2",
    "UPDATE sqlite_sequence SET seq=99",
    "CREATE TABLE extra(a TEXT) STRICT",
  ]) {
    const invalid = f.copy(db => db.exec(change));
    assert.throws(() => reconcile(snapshot, before, invalid), refused, change);
  }
});

test("snapshot identity, separate roots, permissions, digests, sidecars and aliases are checked before comparison", async t => {
  const f = fixture(t);
  await f.send();
  const a = f.copy();
  const b = f.copy();
  const another = fixture(t);
  await another.send();
  assert.throws(() => reconcile(snapshot, a, another.copy()), refused);
  assert.throws(() => reconcile(snapshot, a, a), refused);
  assert.throws(() => reconcile("b".repeat(64), a, b), refused);
  assert.throws(() => reconcile(snapshot, a, { ...b, sha256: "f".repeat(64) }), refused);
  fs.chmodSync(b.file, 0o600);
  assert.throws(() => reconcile(snapshot, a, b), refused);
  fs.chmodSync(b.file, 0o400);
  fs.chmodSync(b.directory, 0o700);
  assert.throws(() => reconcile(snapshot, a, b), refused);
  fs.writeFileSync(b.file + "-journal", "");
  fs.chmodSync(b.directory, 0o500);
  assert.throws(() => reconcile(snapshot, a, b), refused);
  const other = f.copy();
  fs.linkSync(other.file, join(f.root, "alias"));
  assert.throws(() => reconcile(snapshot, a, other), refused);
  fs.symlinkSync(a.directory, join(f.root, "redirect"));
  assert.throws(() => reconcile(snapshot, { ...a, directory: join(f.root, "redirect") }, f.copy()), refused);
});

test("a sealed path with an exclusive writer in another process cannot supply an offline receipt", async t => {
  const f = fixture(t);
  await f.send();
  const a = f.copy();
  const b = f.copy();
  fs.chmodSync(b.directory, 0o700);
  fs.chmodSync(b.file, 0o600);
  const db = new DatabaseSync(b.file);
  try {
    db.exec("BEGIN EXCLUSIVE");
    fs.chmodSync(b.file, 0o400);
    fs.chmodSync(b.directory, 0o500);
    const cli = fileURLToPath(new URL("reconcile.ts", import.meta.url));
    const args = [cli, snapshot, a.directory, a.sha256, b.directory, b.sha256];
    const child = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10_000 });
    assert.equal(child.status, 1);
    assert.match(child.stderr, refused);
    assert.equal(child.stdout, "");
  } finally {
    db.close();
  }
  assert.deepEqual(reconcile(snapshot, a, b).delta, empty);
});
