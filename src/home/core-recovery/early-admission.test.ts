import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { fixture } from "../service/fixture.ts";
import { inspectBusyTextHome } from "./busy-text.ts";
import { inspectEarlyAdmission } from "./early-admission.ts";
import { inspectPairedHome } from "./paired.ts";

const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), "early-admission-"));
const reader = join(root, "reader");
const commands = "commands.sqlite";
const core = "core.sqlite";
const primary = { provider: "cedar", model: "cedar-1", disclose: ["text"] };
const clock = "2026-01-02T12:00:00.000Z";
const limits = { timeZone: "UTC", dayMicros: 50_000, monthMicros: 100_000, runCapMicros: 20_000 };
const invalid = { name: "Error", message: "Invalid frozen early admission" };
const greeting = { type: "message.send", clientId: "first", text: "Hello" };
const dictated = { ...greeting, text: "  春天的 cafe\u0301 ☕\n还开着吗？  ", input: "voice" };
const stages = ["before-audit", "after-audit", "before-approval", "dictation", "busy-text"] as const;
type Stage = typeof stages[number];

after(() => fs.rmSync(root, { recursive: true, force: true }));

function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function pin(directory: string) {
  function member(name: string) {
    const bytes = fs.readFileSync(join(directory, name));
    return { length: bytes.length, sha256: digest(bytes) };
  }
  return { [commands]: member(commands), [core]: member(core) };
}

function freeze(t: TestContext, source: string, change?: (directory: string) => void) {
  const directory = fs.mkdtempSync(join(root, "closed-"));
  t.after(() => fs.chmodSync(directory, 0o700));
  for (const name of [commands, core]) {
    const destination = join(directory, name);
    fs.copyFileSync(join(source, name), destination);
    if (change) fs.chmodSync(destination, 0o600);
  }
  change?.(directory);
  for (const name of fs.readdirSync(directory)) fs.chmodSync(join(directory, name), 0o400);
  fs.chmodSync(directory, 0o500);
  return directory;
}

function capture(t: TestContext, source: string) {
  const files = pin(source);
  const directory = freeze(t, source);
  assert.deepEqual(pin(directory), files);
  const db = new DatabaseSync(join(directory, core), { readOnly: true });
  try {
    const session = db.prepare("SELECT session FROM budget_meta").get()?.session;
    assert.ok(typeof session === "string");
    for (const table of ["turn_calls", "budget_attempts", "model_turns", "continuity_events", "continuity_projects"]) {
      assert.deepEqual(db.prepare("SELECT * FROM " + table).all(), []);
    }
    const operations = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_writes'").get();
    if (operations) assert.deepEqual(db.prepare("SELECT * FROM operation_writes").all(), []);
    const proposals = db.prepare("SELECT id, decision, trial FROM model_proposals").all();
    return { directory, files, session, proposals, operations: !!operations };
  } finally {
    db.close();
  }
}

async function interrupted(t: TestContext, stage: Stage) {
  const f = fixture(t);
  const command = stage === "dictation" ? dictated : greeting;
  const options = { recording: stage === "dictation", busyText: stage === "busy-text" || undefined };
  const host = await f.start("create", options);
  const db = new DatabaseSync(join(f.directory, core));
  try {
    let statement = "INSERT ON model_proposals";
    if (stage === "before-audit") statement = "INSERT ON turn_devices";
    if (stage === "before-approval") statement = "UPDATE OF decision ON model_proposals";
    db.exec("CREATE TRIGGER interrupt BEFORE " + statement + " BEGIN SELECT RAISE(ABORT, 'Interrupted admission'); END");
    assert.equal((await host.api("commands", command)).status, 500);
    await host.kill();
    db.exec("DROP TRIGGER interrupt");
  } finally {
    db.close();
  }
  const accepted = capture(t, f.directory);
  assert.equal(accepted.operations, stage !== "before-audit");
  const proposalId = accepted.proposals[0]?.id ?? null;
  if (stage === "before-approval") {
    assert.ok(typeof proposalId === "string");
    assert.deepEqual(accepted.proposals.map(row => ({ ...row })), [{ id: proposalId, decision: "pending", trial: "untried" }]);
  } else {
    assert.deepEqual(accepted.proposals, []);
  }
  const reopened = await f.start("resume", options);
  const replay = await reopened.replay();
  assert.equal(replay.length, 2);
  const [message, terminal] = replay;
  assert.ok(message?.type === "message.created" && terminal?.type === "run.updated");
  const runId = terminal.data.id;
  const acceptedAt = message.at;
  const stoppedAt = terminal.at;
  const { clientId, text } = command;
  assert.deepEqual(message.data, {
    id: "in-" + runId, runId, clientId, direction: "in", channel: "app", text, files: [], at: acceptedAt,
    ...(stage === "dictation" && { input: "voice" }),
  });
  assert.deepEqual(terminal.data, {
    id: runId, kind: "task", title: text, status: "stopped", startedAt: acceptedAt, endedAt: stoppedAt, costUsd: 0, files: [],
  });
  assert.deepEqual(await reopened.witness(0), { reads: [], calls: [] });
  await reopened.close();
  const stopped = capture(t, f.directory);
  assert.equal(stopped.operations, true);
  assert.deepEqual(stopped.proposals, accepted.proposals);
  assert.notEqual(stopped.session, accepted.session);
  assert.deepEqual(f.attempts, []);
  assert.deepEqual(fs.readdirSync(f.workspace), []);
  fs.rmSync(f.directory, { recursive: true });
  const common = {
    version: 1, profile: "paired-early-admission", principal: "owner", device: f.owner.id, primary, clock, limits,
    stage, runId, clientId, textSha256: digest(text), acceptedAt, proposalId,
  };
  function snapshot(source: typeof accepted, end: string | null) {
    const manifest = { ...common, budgetSession: source.session, stoppedAt: end, files: source.files };
    return { directory: source.directory, manifest };
  }
  return { accepted: snapshot(accepted, null), stopped: snapshot(stopped, stoppedAt), other: f.other.id, text };
}

type Snapshot = Awaited<ReturnType<typeof interrupted>>["accepted"];

function unchanged({ directory, manifest }: Snapshot) {
  assert.deepEqual(fs.readdirSync(directory).sort(), [commands, core]);
  assert.deepEqual(pin(directory), manifest.files);
}

function independent({ directory, manifest }: Snapshot, expected: unknown) {
  if (!fs.existsSync(reader)) {
    for (const file of [
      "src/agent/secret.ts", "src/api/schema.ts", "src/home/continuity/records.ts", "src/home/models/history.ts",
      "src/home/core-recovery/calls.ts", "src/home/core-recovery/selection.ts", "src/home/core-recovery/paired.ts",
      "src/home/core-recovery/early-admission.ts", "src/home/journal/inspect.ts", "src/home/journal/database.ts",
      "src/home/journal/records.ts", "node_modules/zod",
    ]) fs.cpSync(new URL("../../../" + file, import.meta.url), join(reader, file), { recursive: true });
  }
  const script = `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { Server, Socket } from "node:net";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const { directory, manifest, expected } = JSON.parse(readFileSync(0, "utf8"));
    assert.equal(process.permission.has("child"), false);
    assert.equal(process.permission.has("worker"), false);
    assert.equal(process.permission.has("fs.write", directory), false);
    globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = globalThis.setInterval = globalThis.setTimeout = assert.fail;
    const { inspectEarlyAdmission } = await import("./src/home/core-recovery/early-admission.ts");
    for (let i = 0; i < 2; i++) assert.deepEqual(inspectEarlyAdmission(directory, manifest), expected);
  `;
  const child = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=.", "--allow-fs-read=" + directory, "--input-type=module", "-e", script,
  ], {
    cwd: reader, env: { HOME: reader }, timeout: 30_000, encoding: "utf8", input: JSON.stringify({ directory, manifest, expected }),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
}

function verify(snapshot: Snapshot, text: string) {
  const { directory, manifest } = snapshot;
  const { stage, device, principal, runId, clientId, acceptedAt, stoppedAt, proposalId, files } = manifest;
  const receipt = { runId, clientId, conversationId: "alfred" };
  const input = stage === "dictation" ? "voice" : "text";
  const intent = { type: "message.send", clientId, text, botId: "alfred", input };
  const prefix = input === "voice" ? JSON.stringify([input, clientId, primary, device, "locked"]) + "\0" : "";
  const route = {
    principal, bot: "alfred", device, computer: "locked", choice: primary, digest: digest(prefix + text),
    ...(stage === "busy-text" && { busyText: true }),
  };
  const events = [{ ...receipt, principal, id: 1, at: acceptedAt, kind: "accepted" }];
  if (stoppedAt) events.push({ ...receipt, principal, id: 2, at: stoppedAt, kind: "stopped" });
  const assignment = { principal, bot: "alfred", conversation: "alfred", role: "primary", turn: runId };
  const card = { id: proposalId, assignment, choice: primary, expiresAt: Date.parse("2026-01-02T12:10:00.000Z") };
  const expected = {
    principal, receipt, intent, route, events, state: stoppedAt ? "stopped" : "accepted",
    submitter: stage === "before-audit" ? null : device,
    proposal: proposalId ? { card, decision: "pending", trial: "untried" } : null,
    model: null, calls: [], attempts: [], effects: [],
    terminalCharge: stoppedAt ? { model: null, micros: 0, unresolved: false } : null,
  };
  for (let read = 0; read < 2; read++) {
    assert.deepEqual(inspectEarlyAdmission(directory, manifest), expected);
    unchanged(snapshot);
  }
  const paired = { version: 1, profile: "paired-text", principal, device, files };
  assert.throws(() => inspectPairedHome(directory, paired), { message: "Invalid frozen paired home" });
  for (const profile of ["paired-busy-text", "paired-service-busy-text"]) {
    const time = profile === "paired-busy-text" ? "2026-01-02T00:00:00.000Z" : clock;
    const old = { ...paired, profile, primary, clock: time, limits };
    assert.throws(() => inspectBusyTextHome(directory, old), { message: "Invalid frozen busy text home" });
  }
  independent(snapshot, expected);
  unchanged(snapshot);
}

function refuseChanged(t: TestContext, snapshot: Snapshot, name: string, changes: string[]) {
  for (const sql of changes) {
    const directory = freeze(t, snapshot.directory, copy => {
      const db = new DatabaseSync(join(copy, name));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    });
    const manifest = { ...snapshot.manifest, files: pin(directory) };
    assert.notDeepEqual(manifest.files, snapshot.manifest.files);
    assert.throws(() => inspectEarlyAdmission(directory, manifest), invalid, sql);
    unchanged({ directory, manifest });
  }
}

function otherRun(id: string) {
  return id === "222222" ? "333333" : "222222";
}

function rejectContradictions(t: TestContext, accepted: Snapshot, stopped: Snapshot, other: string) {
  const runId = otherRun(accepted.manifest.runId);
  const proposalId = randomUUID();
  refuseChanged(t, accepted, commands, [
    "UPDATE journal_commands SET principal='other'",
    "UPDATE journal_commands SET intent=json_set(intent,'$.text','Changed')",
    "UPDATE journal_commands SET intent=json_set(intent,'$.input','voice')",
    "UPDATE journal_commands SET intent=json_set(intent,'$.files',json('[{\"path\":\"inbox/file\"}]'))",
    "UPDATE journal_events SET at='2000-01-01T00:00:00.000Z'",
    "UPDATE journal_events SET body=json_set(body,'$.extra','PRIVATE')",
    "UPDATE sqlite_sequence SET seq=2",
    "INSERT INTO journal_events SELECT 2,runId,'claimed',at,'{\"kind\":\"claimed\"}' FROM journal_events",
    "UPDATE gateway_routes SET version=2",
    "UPDATE gateway_routes SET route=json_set(route,'$.device','" + other + "')",
    "UPDATE gateway_routes SET route=json_set(route,'$.choice.model','maple-2')",
    "UPDATE gateway_routes SET route=json_set(route,'$.digest','missing')",
    "UPDATE gateway_routes SET route=route || char(0) || 'PRIVATE'",
    "UPDATE gateway_routes SET rowid=2",
    "DELETE FROM gateway_routes",
    "INSERT INTO gateway_routes SELECT 'another',version,route FROM gateway_routes",
    "UPDATE journal_commands SET clientId='other',intent=json_set(intent,'$.clientId','other'); UPDATE gateway_routes SET clientId='other'",
    "UPDATE journal_commands SET intent=json_set(intent,'$.text','Changed'); UPDATE gateway_routes SET route=json_set(route,'$.digest','"
      + digest("Changed") + "')",
    `INSERT INTO journal_commands SELECT '${runId}',principal,'next',conversationId,json_set(intent,'$.clientId','next') FROM journal_commands;
     INSERT INTO journal_events SELECT 2,'${runId}','accepted',at,body FROM journal_events;
     INSERT INTO gateway_routes SELECT 'next',version,route FROM gateway_routes`,
  ]);
  refuseChanged(t, accepted, core, [
    "PRAGMA application_id=1",
    "CREATE TABLE extra(id TEXT) STRICT",
    "CREATE INDEX extra ON turn_devices(device)",
    "ALTER TABLE budget_attempts ADD COLUMN extra TEXT",
    "UPDATE continuity_schema SET version=2",
    "UPDATE model_version SET version=2",
    "UPDATE operation_schema SET version=2",
    "UPDATE budget_meta SET version=2",
    "UPDATE budget_meta SET session='" + randomUUID() + "'",
    "INSERT INTO continuity_projects VALUES ('{}',0)",
    "INSERT INTO continuity_events VALUES ('{}',1,'request','{}')",
    "INSERT INTO operation_writes VALUES ('op','id','{}','{}','waiting',NULL,NULL)",
    "INSERT INTO turn_calls SELECT 'attempt',run,run || '.0','initial',NULL FROM turn_devices",
    "INSERT INTO budget_attempts SELECT 'attempt','owner',run,'cedar-1','initial',1,20000,'2026-01-02','2026-01','settled',NULL,0 FROM turn_devices",
    "DELETE FROM turn_devices",
    "UPDATE turn_devices SET action='answer'",
    "INSERT INTO turn_devices SELECT run,'answer',device FROM turn_devices",
    "UPDATE turn_devices SET device='" + other + "'",
    "DELETE FROM model_proposals",
    "UPDATE model_proposals SET decision='accept'",
    "UPDATE model_proposals SET trial='passed'",
    "UPDATE model_proposals SET sequence=2",
    "UPDATE model_proposals SET scope='[]'",
    `UPDATE model_proposals SET id='${proposalId}',card=json_set(card,'$.id','${proposalId}')`,
    "UPDATE model_proposals SET card=json_set(card,'$.assignment.turn','" + runId + "')",
    "UPDATE model_proposals SET card=json_set(card,'$.choice.disclose[1]','tool')",
    "UPDATE model_proposals SET card=json_set(card,'$.expiresAt',json_extract(card,'$.expiresAt')+1)",
    "INSERT INTO model_turns SELECT scope,json_extract(card,'$.assignment.turn'),id,'{\"status\":\"ready\"}' FROM model_proposals",
    "CREATE TABLE gateway_charges (runId TEXT PRIMARY KEY, version INTEGER NOT NULL, identity TEXT NOT NULL, charge TEXT NOT NULL) STRICT",
  ]);
  refuseChanged(t, stopped, commands, [
    "UPDATE journal_events SET eventKey='claimed',body='{\"kind\":\"claimed\"}' WHERE id=2",
    "DELETE FROM journal_events WHERE id=2; UPDATE sqlite_sequence SET seq=1",
  ]);
  refuseChanged(t, stopped, core, [
    "DROP TABLE gateway_charges",
    "DELETE FROM gateway_charges",
    "UPDATE gateway_charges SET version=2",
    "UPDATE gateway_charges SET identity=json_set(identity,'$[3]',1)",
    "UPDATE gateway_charges SET charge=json_set(charge,'$.model','cedar-1')",
    "UPDATE gateway_charges SET charge=json_set(charge,'$.micros',1)",
    "UPDATE gateway_charges SET charge=json_remove(charge,'$.micros')",
    "UPDATE gateway_charges SET charge=json_set(charge,'$.unresolved',json('true'))",
    "INSERT INTO gateway_charges SELECT 'another',version,identity,charge FROM gateway_charges",
    "UPDATE model_proposals SET decision='accept'; INSERT INTO model_turns SELECT scope,json_extract(card,'$.assignment.turn'),id,"
      + "'{\"status\":\"ready\"}' FROM model_proposals",
  ]);
}

function rejectSelection(t: TestContext, snapshot: Snapshot, other: string) {
  const { directory, manifest } = snapshot;
  const { files } = manifest;
  for (const change of [
    { version: 2 }, { profile: "paired-text" }, { principal: "other" }, { device: other }, { token: "PRIVATE" },
    { stage: "after-audit", proposalId: null }, { proposalId: randomUUID() }, { budgetSession: randomUUID() },
    { clock: "2026-01-02T00:00:00.000Z" }, { limits: { ...limits, dayMicros: 100_000 } }, { primary: { ...primary, disclose: ["tool"] } },
    { clientId: "other" }, { runId: otherRun(manifest.runId) }, { textSha256: digest("Other") }, { stoppedAt: null },
    { files: { ...files, [core]: { ...files[core], length: 1 } } },
    { files: { ...files, [commands]: { ...files[commands], sha256: "0".repeat(64) } } },
  ]) assert.throws(() => inspectEarlyAdmission(directory, { ...manifest, ...change }), invalid);
  const extra = freeze(t, directory, copy => fs.writeFileSync(join(copy, "grants.jsonl"), "PRIVATE"));
  assert.throws(() => inspectEarlyAdmission(extra, manifest), invalid);
  for (const name of [commands, core]) {
    const file = join(directory, name);
    fs.chmodSync(file, 0o440);
    assert.throws(() => inspectEarlyAdmission(directory, manifest), invalid);
    fs.chmodSync(file, 0o400);
  }
  const prepare = DatabaseSync.prototype.prepare;
  for (const target of [commands, core, "selection"]) {
    let changed = false;
    const selection = structuredClone(manifest);
    const mock = t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (!changed && sql.includes("budget_attempts")) {
        changed = true;
        if (target === "selection") {
          selection.limits.runCapMicros++;
        } else {
          const file = join(directory, target);
          const previous = join(root, randomUUID());
          fs.chmodSync(directory, 0o700);
          fs.renameSync(file, previous);
          fs.copyFileSync(previous, file);
          fs.chmodSync(file, 0o400);
          fs.chmodSync(directory, 0o500);
        }
      }
      return prepare.call(this, sql);
    });
    assert.throws(() => inspectEarlyAdmission(directory, selection), invalid);
    mock.mock.restore();
    assert.ok(changed);
    unchanged(snapshot);
  }
}

for (const stage of stages) {
  test("one interrupted service input before and after stopping (" + stage + ")", async t => {
    const { accepted, stopped, text, other } = await interrupted(t, stage);
    verify(accepted, text);
    verify(stopped, text);
    assert.throws(() => inspectEarlyAdmission(accepted.directory, stopped.manifest), invalid);
    assert.throws(() => inspectEarlyAdmission(stopped.directory, accepted.manifest), invalid);
    if (stage === "before-approval") {
      rejectContradictions(t, accepted, stopped, other);
      rejectSelection(t, stopped, other);
    }
    for (const snapshot of [accepted, stopped]) {
      const { directory, manifest } = snapshot;
      if (stage === "before-audit") {
        assert.throws(() => inspectEarlyAdmission(directory, { ...manifest, device: other }), invalid);
        assert.throws(() => inspectEarlyAdmission(directory, { ...manifest, stage: "after-audit" }), invalid);
        refuseChanged(t, snapshot, core, [
          `INSERT INTO turn_devices VALUES ('${manifest.runId}','submit','${manifest.device}')`,
          "DROP TABLE budget_attempts",
          "DROP TABLE turn_calls",
        ]);
      }
      if (stage === "after-audit") refuseChanged(t, snapshot, core, ["DELETE FROM turn_devices"]);
      if (stage === "dictation") {
        refuseChanged(t, snapshot, commands, [
          "UPDATE gateway_routes SET route=json_set(route,'$.digest','" + digest(text) + "')",
          "UPDATE journal_commands SET intent=json_set(intent,'$.input','text')",
        ]);
      }
      if (stage === "busy-text") {
        refuseChanged(t, snapshot, commands, [
          "UPDATE gateway_routes SET route=json_remove(route,'$.busyText')",
          "UPDATE gateway_routes SET route=json_set(route,'$.target',json('{}'))",
        ]);
      }
    }
  });
}
