import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { FakeRunner } from "../../computers/fake-runner.ts";
import { ContinuityStore, type ContinuityRecord } from "../continuity/store.ts";
import { Journal } from "../journal/index.ts";
import { alpha, command, content, fixture, initial, model, path } from "../turn/fixtures.ts";
import { piRuntime } from "../turn/pi.ts";
import { inspectHome } from "./index.ts";

const names = ["commands.sqlite", "core.sqlite", "grants.jsonl"];

function manifest(root: string) {
  const files = Object.fromEntries(names.map(name => {
    const bytes = readFileSync(join(root, name));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return [name, { length: bytes.length, sha256 }];
  }));
  return { version: 1, files };
}

function snapshot(t: TestContext, source: string, change?: (directory: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "inspection-"));
  const directory = join(root, "selection");
  mkdirSync(directory);
  for (const name of names) copyFileSync(join(source, name), join(directory, name));
  change?.(directory);
  const files = readdirSync(directory);
  for (const name of files) chmodSync(join(directory, name), 0o400);
  chmodSync(directory, 0o500);
  function bytes() {
    return readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name))]);
  }
  const before = bytes();
  t.after(() => {
    try {
      assert.deepEqual(bytes(), before);
    } finally {
      chmodSync(directory, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, directory };
}

function modify(directory: string, file: string, sql: string) {
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function assignment(t: TestContext, state: "done" | "pending" | "stopped" | "unsettled") {
  const f = await fixture(t);
  const respond = model(f.computer.id, f.calls);
  const home = f.open(piRuntime((request, signal) => {
    if (state === "unsettled" && f.calls.length) {
      f.calls.push(request);
      throw new Error("Model interrupted");
    }
    return respond(request, signal);
  }));
  const runId = initial(home);
  assert.equal(await home.drive(runId), "waiting");
  assert.equal(home.submit(command).status, "duplicate");
  const card = home.inspect(runId).card!;
  if (state !== "pending") {
    assert.ok(home.answer(runId, f.operation(runId), f.tap(card)));
    const drive = home.drive(runId);
    const job = await f.runner.nextJob();
    if (state === "stopped") {
      const stop = home.stop(runId);
      await f.runner.waitFor(event => event.type === "cancel" && event.jobId === job, "cancel");
      await f.runner.post([FakeRunner.exit(job)]);
      assert.ok(await stop);
    } else {
      assert.equal((await f.runner.post([FakeRunner.exit(job)])).status, 200);
    }
    assert.equal(await drive, state === "unsettled" ? "waiting" : state);
  }
  const events = home.events(0);
  const { attempts, spend } = home.inspect(runId);
  await home.close();
  const expected = manifest(f.root);
  const observed = () => [f.lookups(), f.calls.length, f.runner.of("exec").length];
  const before = observed();
  t.after(() => assert.deepEqual(observed(), before));
  return { f, runId, card, events, expected, attempts, spend };
}

test("a closed H1 write retains its terms, two assents, approval, receipt and ordered deliveries", async t => {
  const { f, runId, card, events, expected, attempts, spend } = await assignment(t, "done");
  const { root, directory } = snapshot(t, f.root);
  const result = inspectHome(directory, expected);
  assert.deepEqual(inspectHome(directory, expected), result);
  assert.deepEqual(result.events, events);
  assert.deepEqual(result.events.map(event => event.kind), ["accepted", "claimed", "waiting", "resumed", "progress", "done"]);
  assert.deepEqual(result.assignment, { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary", turn: runId });
  assert.equal(result.intent.clientId, command.clientId);
  assert.equal(result.intent.text, command.text);
  assert.equal(result.request.source.id, "request." + runId);
  assert.equal(result.request.text, command.text);
  assert.deepEqual(result.devices, { submit: f.owner.id, answer: f.owner.id });
  const [agreement] = result.agreements;
  assert.ok(agreement);
  assert.equal(agreement.text, "Preserve line breaks.");
  assert.equal(agreement.source.id, "terms");
  assert.equal(agreement.source.actorId, "alfred");
  for (const actor of ["owner", "assistant"] as const) {
    const assent: ContinuityRecord = agreement[actor];
    assert.equal(assent.source.id, actor + "-yes");
    assert.equal(assent.source.actor, actor);
    assert.equal(assent.source.via, "assent");
    assert.deepEqual(assent.entry, { kind: "assent", text: "Yes", proposalId: "terms", terms: agreement.text });
  }
  assert.equal(result.pending[0]?.source.id, "open");
  assert.equal(result.pending[0]?.text, "Which edition?");
  assert.equal(result.lastVerified?.source.id, "verified." + runId);
  assert.equal(result.model.choice.model, alpha.model);
  assert.deepEqual(result.model.choice, alpha);
  assert.equal(result.model.decision, "accept");
  assert.deepEqual(result.calls.map(call => call.phase), ["initial", "result"]);
  assert.deepEqual(result.calls.map(call => call.charge), attempts);
  assert.equal(result.spend.settledMicros, Number(spend.runMicros));
  assert.ok(result.spend.settledMicros > 0);
  assert.equal(result.spend.unresolved, false);
  assert.equal(f.calls.length, 2);
  assert.equal(f.runner.of("exec").length, 1);
  assert.equal(result.operation?.outcome, "written");
  assert.equal(result.operation.decision, "confirm");
  assert.deepEqual(result.operation.card, card);
  assert.deepEqual(result.operation.intent.call.input, { computer: f.computer.id, path, content });
  assert.deepEqual(result.operation.receipt, {
    operationId: f.operation(runId), intentId: result.operation.intentId, computerId: f.computer.id,
    outcome: "written", bytes: Buffer.byteLength(content),
  });
  const [grant] = result.grants;
  assert.equal(grant?.id, result.operation.intent.grantRevision);
  assert.equal(grant?.data.profile, "operate");
  assert.equal(result.execution?.exitCode, 0);
  assert.equal(result.execution?.stdinBytes, Buffer.byteLength(content));
  assert.equal(result.execution?.contentsVerified, false);
  const output = JSON.stringify(result);
  assert.doesNotMatch(output, /PRIVATE|session|thinking|signature|apiKey|argv|engine/i);
  assert.ok(!output.includes(f.owner.token) && !output.includes(f.computer.token));

  independentReader(root, expected, output);
});

function independentReader(root: string, expected: ReturnType<typeof manifest>, output?: string) {
  for (const file of [
    "src/api/schema.ts", "src/agent/literal-text.ts", "src/agent/secret.ts",
    "src/home/core-recovery", "src/home/journal/database.ts",
    "src/home/journal/records.ts", "src/home/continuity/records.ts", "src/home/operations/records.ts",
    "src/home/models/history.ts", "node_modules/zod",
  ]) {
    cpSync(new URL("../../../" + file, import.meta.url), join(root, file), {
      recursive: true, filter: name => !name.endsWith(".test.ts"),
    });
  }
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { inspectHome } from "./src/home/core-recovery/index.ts";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const { manifest, output } = JSON.parse(readFileSync(0, "utf8"));
    const directory = process.cwd() + "/selection";
    assert.equal(process.permission.has("fs.write", directory), false);
    for (let i = 0; i < 2; i++) {
      if (output === undefined) {
        assert.throws(() => inspectHome(directory, manifest), { message: "Invalid frozen assignment" });
      } else {
        assert.equal(JSON.stringify(inspectHome(directory, manifest)), output);
      }
    }
  `], { cwd: root, input: JSON.stringify({ manifest: expected, output }), encoding: "utf8", env: { HOME: root }, timeout: 30_000 });
  assert.equal(child.status, 0, child.stderr);
}

test("the independent H1 reader refuses an additional inbound message even after settlement", async t => {
  const f = await fixture(t);
  const home = f.open(piRuntime(() => {
    const db = new DatabaseSync(join(f.root, "commands.sqlite"));
    try {
      const journal = new Journal(db);
      const input = { type: "message.send", clientId: "follow", text: "More detail" } as const;
      assert.equal(journal.steer("owner", runId, 2, input).status, "accepted");
    } finally {
      db.close();
    }
    return { kind: "answer", text: "Done" };
  }));
  const runId = initial(home);
  assert.equal(await home.drive(runId), "done");
  assert.deepEqual(home.events(0).map(event => event.kind), ["accepted", "claimed", "steered", "done"]);
  await home.close();
  const { root, directory } = snapshot(t, f.root);
  const expected = manifest(directory);
  assert.throws(() => inspectHome(directory, expected), invalid);
  independentReader(root, expected);
});

test("the independent reader rejects the same private continuity entry as the writer", async t => {
  const { f } = await assignment(t, "pending");
  const text = "Synthetic8".repeat(4);
  const db = new DatabaseSync(":memory:");
  try {
    const store = new ContinuityStore(db);
    const scope = { principalId: "owner", conversationId: "alfred", projectId: "scratch", botId: "alfred" };
    const source = {
      id: "open", actor: "assistant", actorId: "alfred", via: "message", at: "2026-01-02T00:00:00.000Z", portable: true,
    } as const;
    assert.throws(() => store.record(scope, source, { kind: "decision", text }), /Invalid continuity record/);
  } finally {
    db.close();
  }
  const { root, directory } = snapshot(t, f.root, dir => {
    const copy = new DatabaseSync(join(dir, "core.sqlite"));
    try {
      const change = copy.prepare("UPDATE continuity_events SET record=replace(record, 'Which edition?', ?) WHERE id='open'");
      assert.equal(change.run(text).changes, 1);
    } finally {
      copy.close();
    }
  });
  const expected = manifest(directory);
  independentReader(root, expected);
  assert.throws(() => inspectHome(directory, expected), invalid);
});

test("a card, repeated submission and an operate grant do not imply approval", async t => {
  const { f, runId, card, expected } = await assignment(t, "pending");
  const result = inspectHome(snapshot(t, f.root).directory, expected);
  assert.equal(result.state, "waiting");
  assert.equal(result.waiting?.decisionId, f.operation(runId));
  assert.equal(result.operation?.outcome, "waiting");
  assert.equal(result.operation.decision, null);
  assert.deepEqual(result.operation.card, card);
  assert.equal(result.devices.answer, undefined);
  assert.equal(result.calls.length, 1);
  assert.equal(result.execution, undefined);
  assert.equal(result.lastVerified, undefined);
});

test("stop during dispatch and a late exit leave the effect unknown, even with a missing charge receipt", async t => {
  const { f, expected } = await assignment(t, "stopped");
  const result = inspectHome(snapshot(t, f.root).directory, expected);
  assert.equal(result.state, "stopped");
  assert.equal(result.operation?.outcome, "uncertain");
  assert.equal(result.operation.receipt, undefined);
  assert.equal(result.lastVerified, undefined);
  assert.equal(result.execution?.contentsVerified, false);
  const { directory } = snapshot(t, f.root, dir =>
    modify(dir, "core.sqlite", "UPDATE budget_attempts SET status='dispatched', actualMicros=NULL"));
  const interrupted = inspectHome(directory, manifest(directory));
  assert.equal(interrupted.operation?.outcome, "uncertain");
  assert.equal(interrupted.spend.unresolved, true);
  assert.ok(interrupted.spend.outstandingMicros > 0);
});

test("a lost final call receipt holds its reservation without repeating a confirmed write", async t => {
  const { f, expected, attempts, spend } = await assignment(t, "unsettled");
  const result = inspectHome(snapshot(t, f.root).directory, expected);
  assert.equal(result.state, "waiting");
  assert.equal(result.operation?.outcome, "written");
  assert.deepEqual(result.calls.map(call => call.charge), attempts);
  assert.equal(result.calls.at(-1)?.charge.status, "unresolved");
  assert.equal(result.spend.unresolved, true);
  assert.equal(result.spend.outstandingMicros, attempts[1]!.maxMicros);
  assert.equal(result.spend.settledMicros + result.spend.outstandingMicros, Number(spend.runMicros));
});

const invalid = { name: "Error", message: "Invalid frozen assignment" };

test("independent manifest rejects mixed, missing, changing or journaled sources without side effects", async t => {
  const { f, expected } = await assignment(t, "pending");
  const other = await assignment(t, "pending");
  const { directory } = snapshot(t, f.root);
  assert.throws(() => inspectHome(directory, { ...expected, version: 2 }), invalid);
  assert.throws(() => inspectHome(directory, { ...expected, files: {} }), invalid);
  const wrong = structuredClone(expected);
  const core = wrong.files["core.sqlite"];
  assert.ok(core);
  core.length++;
  assert.throws(() => inspectHome(directory, wrong), invalid);
  core.length--;
  core.sha256 = "0".repeat(64);
  assert.throws(() => inspectHome(directory, wrong), invalid);
  const mixed = snapshot(t, f.root, dir => copyFileSync(join(other.f.root, "core.sqlite"), join(dir, "core.sqlite")));
  assert.throws(() => inspectHome(mixed.directory, expected), invalid);
  assert.throws(() => inspectHome(mixed.directory, manifest(mixed.directory)), invalid);
  for (const name of ["core.sqlite-wal", "commands.sqlite-journal", "core.sqlite-shm", "devices.json"]) {
    const extra = snapshot(t, f.root, dir => writeFileSync(join(dir, name), "private"));
    assert.throws(() => inspectHome(extra.directory, expected), invalid);
  }
  const missing = snapshot(t, f.root, dir => rmSync(join(dir, "grants.jsonl")));
  assert.throws(() => inspectHome(missing.directory, expected), invalid);
  const wal = snapshot(t, f.root, dir => modify(dir, "commands.sqlite", "PRAGMA journal_mode=WAL"));
  assert.throws(() => inspectHome(wal.directory, manifest(wal.directory)), invalid);
  const damaged = snapshot(t, f.root, dir => writeFileSync(join(dir, "core.sqlite"), "PRIVATE"));
  assert.throws(() => inspectHome(damaged.directory, manifest(damaged.directory)), invalid);
  const torn = snapshot(t, f.root, dir => writeFileSync(join(dir, "grants.jsonl"), '{"token":"PRIVATE"'));
  assert.throws(() => inspectHome(torn.directory, manifest(torn.directory)), invalid);

  const file = join(directory, "grants.jsonl");
  const prepare = DatabaseSync.prototype.prepare;
  let changed = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!changed) {
      changed = true;
      chmodSync(file, 0o600);
      writeFileSync(file, readFileSync(file));
      chmodSync(file, 0o400);
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => inspectHome(directory, expected), invalid);
  assert.ok(changed);
});

test("broken identity, provenance, charge and receipt links cannot turn into accepted evidence", async t => {
  const { f } = await assignment(t, "done");
  const changes = [
    "UPDATE model_version SET version=2",
    "UPDATE continuity_schema SET version=2",
    "UPDATE operation_schema SET version=2",
    "UPDATE budget_meta SET version=2",
    "ALTER TABLE turn_calls ADD COLUMN private TEXT",
    "CREATE TABLE turn_reads(id TEXT PRIMARY KEY) STRICT",
    "CREATE TABLE turn_reads(id TEXT PRIMARY KEY) STRICT; INSERT INTO turn_reads VALUES ('read')",
    "CREATE TRIGGER incompatible AFTER UPDATE ON turn_calls BEGIN SELECT 1; END",
    "UPDATE model_proposals SET decision='reject'",
    "UPDATE model_turns SET turn='other'",
    "UPDATE turn_devices SET run='other'",
    "DELETE FROM turn_devices WHERE action='answer'",
    "UPDATE turn_devices SET device='unknown' WHERE action='answer'",
    "UPDATE turn_devices SET device=(SELECT json_extract(intent,'$.call.input.computer') FROM operation_writes)",
    "UPDATE turn_calls SET request='different'",
    "UPDATE turn_calls SET response=NULL WHERE phase='result'",
    "DELETE FROM budget_attempts WHERE purpose='initial'",
    "UPDATE budget_attempts SET model='different'",
    "UPDATE budget_attempts SET purpose='result'",
    "UPDATE budget_attempts SET reason='missing', actualMicros=0",
    "UPDATE operation_writes SET decision=NULL",
    "UPDATE operation_writes SET receipt=json_set(receipt,'$.intentId','different')",
    "UPDATE operation_writes SET receipt=json_set(receipt,'$.operationId','different')",
    "UPDATE operation_writes SET receipt=json_set(receipt,'$.computerId','different')",
    "UPDATE operation_writes SET receipt=json_set(receipt,'$.bytes',1)",
    "UPDATE continuity_events SET record=replace(record,'Preserve line breaks.', 'Changed') WHERE id='owner-yes'",
    "UPDATE continuity_events SET record=replace(record,'assent','message') WHERE id='assistant-yes'",
    "UPDATE continuity_events SET record=replace(record,'my note','other note') WHERE id LIKE 'request.%'",
    "UPDATE continuity_events SET record=replace(record,'my-file','other-file') WHERE id LIKE 'verified.%'",
    "UPDATE turn_calls SET response=json_set(response,'$.thinking','PRIVATE') WHERE phase='result'",
  ];
  for (const sql of changes) {
    const { directory } = snapshot(t, f.root, dir => modify(dir, "core.sqlite", sql));
    assert.throws(() => inspectHome(directory, manifest(directory)), invalid, sql);
  }
  for (const sql of [
    "UPDATE journal_meta SET version=2",
    "DELETE FROM journal_events WHERE eventKey='claimed'",
    "UPDATE journal_events SET body=json_set(body,'$.text','PRIVATE') WHERE eventKey='terminal'",
    "UPDATE journal_commands SET principal='other'",
    "UPDATE journal_events SET body=json_set(body,'$.text','Changed') WHERE eventKey LIKE 'waiting:%'",
  ]) {
    const { directory } = snapshot(t, f.root, dir => modify(dir, "commands.sqlite", sql));
    assert.throws(() => inspectHome(directory, manifest(directory)), invalid, sql);
  }
  for (const [from, to] of [['"operate"', '"observe"'], ['"stdinBytes":', '"wrong":']] as const) {
    const { directory } = snapshot(t, f.root, dir => {
      const file = join(dir, "grants.jsonl");
      writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
    });
    assert.throws(() => inspectHome(directory, manifest(directory)), invalid);
  }
});
