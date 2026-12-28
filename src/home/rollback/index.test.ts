import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { inspectPairedHome } from "../core-recovery/paired.ts";
import { fixture } from "../service/fixture.ts";
import { comparePairedHomes } from "./index.ts";

const commands = "commands.sqlite";
const core = "core.sqlite";
const first = { type: "message.send", clientId: "first", text: "Private question" };
const second = { type: "message.send", clientId: "second", text: "Private follow-up" };
const third = { type: "message.send", clientId: "third", text: "Private final request" };
const duplicate = { status: 200, body: { accepted: false, duplicate: true } };
const invalid = { name: "Error", message: "Invalid paired home comparison" };
const zero = { turns: 0, settledMicros: 0, outstandingMicros: 0 };

function pin(directory: string) {
  function member(name: string) {
    const bytes = fs.readFileSync(join(directory, name));
    return { length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return { [commands]: member(commands), [core]: member(core) };
}

function rehearsal(t: TestContext) {
  const f = fixture(t);
  const homeId = randomUUID();
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "rollback-")));
  const selections: string[] = [];
  t.after(() => {
    for (const directory of selections) fs.chmodSync(directory, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function capture(change?: (directory: string) => void, device = f.owner.id) {
    const directory = fs.mkdtempSync(join(root, "selection-"));
    selections.push(directory);
    for (const name of [commands, core]) fs.copyFileSync(join(f.directory, name), join(directory, name));
    change?.(directory);
    for (const name of fs.readdirSync(directory)) fs.chmodSync(join(directory, name), 0o400);
    fs.chmodSync(directory, 0o500);
    const manifest = { version: 1, profile: "paired-text", principal: "owner", device, files: pin(directory) };
    return { homeId, directory, manifest };
  }
  async function startFirst() {
    const a = await f.start("create");
    await a.discard(first, a.next());
    a.release();
    const events = await a.until(4);
    await a.close();
    return events;
  }
  return { ...f, startFirst, capture };
}

type Capture = ReturnType<ReturnType<typeof rehearsal>["capture"]>;

function readAlone(root: string, earlier: Capture, later: Capture, expected: unknown) {
  for (const file of [
    "src/agent/secret.ts", "src/api/schema.ts", "src/home/continuity/records.ts", "src/home/models/history.ts",
    "src/home/core-recovery/calls.ts", "src/home/core-recovery/selection.ts", "src/home/core-recovery/paired.ts",
    "src/home/journal/inspect.ts", "src/home/journal/database.ts", "src/home/journal/records.ts",
    "src/home/rollback/index.ts", "node_modules/zod",
  ]) {
    fs.cpSync(new URL("../../../" + file, import.meta.url), join(root, file), { recursive: true });
  }
  const child = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=.", "--allow-fs-read=" + earlier.directory, "--allow-fs-read=" + later.directory,
    "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { Server, Socket } from "node:net";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    assert.equal(process.permission.has("child"), false);
    assert.equal(process.permission.has("worker"), false);
    assert.throws(() => writeFileSync("denied", ""), { code: "ERR_ACCESS_DENIED" });
    globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = globalThis.setInterval = globalThis.setTimeout = assert.fail;
    const { comparePairedHomes } = await import("./src/home/rollback/index.ts");
    const { earlier, later, expected } = JSON.parse(readFileSync(0, "utf8"));
    assert.deepEqual(comparePairedHomes(earlier, later), expected);
    assert.deepEqual(comparePairedHomes(earlier, later), expected);
    assert.throws(() => comparePairedHomes(later, earlier), { message: "Invalid paired home comparison" });
  `], { cwd: root, env: { HOME: root }, timeout: 30_000, encoding: "utf8", input: JSON.stringify({ earlier, later, expected }) });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
}

function ledger(directory: string) {
  const db = new DatabaseSync(join(directory, core), { readOnly: true });
  try {
    return db.prepare("SELECT * FROM budget_attempts ORDER BY rowid").all();
  } finally {
    db.close();
  }
}

test("a duplicate, a second reply and a lost dispatch reconcile against the stopped writer exactly once", async t => {
  const f = rehearsal(t);
  const initial = await f.startFirst();
  const earlier = f.capture();
  const b = await f.start("resume");
  assert.deepEqual(await b.api("commands", first), duplicate);
  assert.deepEqual(await b.replay(), initial);
  await b.close();
  const reopened = f.capture();
  assert.notDeepEqual(reopened.manifest.files[core], earlier.manifest.files[core]);

  const c = await f.start("resume");
  const sent = c.next();
  assert.equal((await c.api("commands", second)).status, 202);
  await sent;
  c.release();
  const done = await c.until(8);
  await c.close();
  assert.deepEqual(done.slice(0, 4), initial);
  const completed = f.capture();

  const d = await f.start("resume");
  const dispatched = d.next();
  assert.equal((await d.api("commands", third)).status, 202);
  await dispatched;
  const live = await d.until(10);
  assert.deepEqual(live.slice(0, 8), done);
  await d.kill();
  assert.equal(ledger(f.directory)[2]?.status, "dispatched");
  const e = await f.start("resume");
  const recovered = await e.until(11);
  assert.deepEqual(recovered.slice(0, 10), live);
  await e.close();
  const later = f.capture();
  const source = pin(f.directory);
  const charges = ledger(f.directory);
  assert.deepEqual(charges.map(row => row.status), ["settled", "settled", "unresolved"]);
  const [one, two, three] = charges;
  assert.ok(one && two && three);
  const original = initial[3]!;
  const reply = done[7]!;
  const pending = recovered[10]!;
  assert.ok(original.type === "run.updated" && original.data.status === "done");
  assert.ok(reply.type === "run.updated" && reply.data.status === "done");
  assert.ok(pending.type === "run.updated" && pending.data.title === "Pending: Unknown charge");
  assert.deepEqual(charges.map(row => row.runId), [original.data.id, reply.data.id, pending.data.id]);
  const prior = Math.round(original.data.costUsd * 1_000_000);
  const cost = Math.round(reply.data.costUsd * 1_000_000);
  assert.deepEqual(charges.map(row => row.actualMicros), [prior, cost, null]);
  const hold = three.maxMicros;
  assert.ok(typeof hold === "number" && hold > 0 && prior > 0 && cost > 0);
  const start = { turns: 1, settledMicros: prior, outstandingMicros: 0 };
  const middle = { turns: 2, settledMicros: prior + cost, outstandingMicros: 0 };
  const end = { turns: 3, settledMicros: prior + cost, outstandingMicros: hold };
  const added = {
    runId: two.runId, requestId: "request." + two.runId, attemptId: two.attemptId,
    acceptedEventId: 4, claimedEventId: 5, replyEventId: 6, settledMicros: cost,
  };
  const interrupted = {
    runId: three.runId, requestId: "request." + three.runId, attemptId: three.attemptId,
    acceptedEventId: 7, claimedEventId: 8, replyEventId: null, settledMicros: null,
  };
  const unresolved = [{
    runId: three.runId, attemptId: three.attemptId, waitingEventId: 9,
    decisionId: "review." + three.runId, outstandingMicros: hold,
  }];
  assert.deepEqual(comparePairedHomes(earlier, reopened), {
    earlier: start, later: start, delta: zero, added: [], unresolved: [],
  });
  assert.deepEqual(comparePairedHomes(reopened, completed), {
    earlier: start, later: middle, delta: { ...zero, turns: 1, settledMicros: cost }, added: [added], unresolved: [],
  });
  assert.deepEqual(comparePairedHomes(completed, later), {
    earlier: middle, later: end, delta: { ...zero, turns: 1, outstandingMicros: hold }, added: [interrupted], unresolved,
  });
  const expected = {
    earlier: start, later: end, delta: { turns: 2, settledMicros: cost, outstandingMicros: hold },
    added: [added, interrupted], unresolved,
  };
  assert.deepEqual(comparePairedHomes(earlier, later), expected);
  assert.throws(() => comparePairedHomes(later, earlier), invalid);
  readAlone(f.scratch("reader-"), earlier, later, expected);
  for (const selection of [earlier, reopened, completed, later]) {
    assert.deepEqual(pin(selection.directory), selection.manifest.files);
    assert.deepEqual(fs.readdirSync(selection.directory).sort(), [commands, core]);
  }
  assert.deepEqual(pin(f.directory), source);
  const fresh = await f.start("resume");
  for (const body of [first, second, third]) assert.deepEqual(await fresh.api("commands", body), duplicate);
  assert.deepEqual(await fresh.replay(), recovered);
  assert.deepEqual(await fresh.replay(11), []);
  await fresh.close();
  assert.equal(f.attempts.length, 3);
  assert.deepEqual(ledger(f.directory), charges);
  assert.deepEqual(comparePairedHomes(later, f.capture()), {
    earlier: end, later: end, delta: zero, added: [], unresolved,
  });
});

function change(directory: string, file: string, sql: string) {
  const db = new DatabaseSync(join(directory, file));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

test("valid individual readings with a rewritten prefix, receipt, cost, device or approval cannot be combined", async t => {
  const f = rehearsal(t);
  await f.startFirst();
  const a = f.capture();
  const id = randomUUID();
  const digest = createHash("sha256").update("Altered question").digest("hex");
  const alternatives = [
    f.capture(dir => {
      change(dir, commands, `
        UPDATE journal_commands SET intent=json_set(intent,'$.text','Altered question');
        UPDATE gateway_routes SET route=json_set(route,'$.digest','${digest}')
      `);
      change(dir, core, "UPDATE continuity_events SET record=json_set(record,'$.entry.text','Altered question')");
    }),
    f.capture(dir => {
      change(dir, commands, "UPDATE journal_events SET body=json_set(body,'$.text','Different answer.') WHERE id=3");
      change(dir, core, "UPDATE turn_calls SET response=json_set(response,'$.text','Different answer.')");
    }),
    f.capture(dir => change(dir, commands, `
      UPDATE journal_commands SET clientId='changed', intent=json_set(intent,'$.clientId','changed');
      UPDATE gateway_routes SET clientId='changed'
    `)),
    f.capture(dir => change(dir, commands, "UPDATE journal_events SET at='2000-01-01T00:00:00.000Z' WHERE id=1")),
    f.capture(dir => change(dir, core, `
      UPDATE budget_attempts SET actualMicros=actualMicros+1;
      UPDATE gateway_charges SET charge=json_set(charge,'$.micros',json_extract(charge,'$.micros')+1)
    `)),
    f.capture(dir => change(dir, core, `
      UPDATE model_turns SET proposal=NULL;
      UPDATE model_proposals SET id='${id}', card=json_set(card,'$.id','${id}');
      UPDATE model_turns SET proposal='${id}'
    `)),
    f.capture(dir => {
      change(dir, commands, `UPDATE gateway_routes SET route=json_set(route,'$.device','${f.other.id}')`);
      change(dir, core, `UPDATE turn_devices SET device='${f.other.id}'`);
    }, f.other.id),
  ];
  for (const b of alternatives) {
    assert.equal(inspectPairedHome(b.directory, b.manifest).turns.length, 1);
    assert.throws(() => comparePairedHomes(a, b), invalid);
  }
});

test("neither side accepts claims, wrong pins, extra effects, missing spend or a different home", async t => {
  const f = rehearsal(t);
  await f.startFirst();
  const a = f.capture();
  const b = f.capture();
  const { manifest } = b;
  const facts = inspectPairedHome(b.directory, manifest);
  const other = rehearsal(t);
  await other.startFirst();
  for (const rejected of [
    a, facts, { ...b, facts }, { ...b, homeId: randomUUID() }, other.capture(),
    { ...b, manifest: { ...manifest, principal: "other" } },
    { ...b, manifest: { ...manifest, device: f.other.id } },
    { ...b, manifest: { ...manifest, version: 2 } },
    { ...b, manifest: { ...manifest, files: { ...manifest.files, [core]: manifest.files[commands] } } },
    f.capture(dir => fs.writeFileSync(join(dir, "private.sqlite"), "PRIVATE")),
    f.capture(dir => fs.copyFileSync(join(other.directory, commands), join(dir, commands))),
    f.capture(dir => change(dir, core, "DELETE FROM budget_attempts")),
    f.capture(dir => change(dir, core, "DELETE FROM gateway_charges")),
    f.capture(dir => change(dir, core, "INSERT INTO operation_writes VALUES ('op','id','{}','{}','waiting',NULL,NULL)")),
  ]) {
    assert.throws(() => comparePairedHomes(a, rejected), invalid);
    assert.throws(() => comparePairedHomes(rejected, a), invalid);
  }
});

for (const during of [1, 2]) {
  test("replacing the other selection with identical bytes during inspection " + during + " invalidates both", async t => {
    const f = rehearsal(t);
    await f.startFirst();
    const a = f.capture();
    const b = f.capture();
    const { directory } = during === 1 ? b : a;
    const file = join(directory, core);
    const copy = join(f.scratch("replace-"), core);
    fs.copyFileSync(file, copy);
    const prepare = DatabaseSync.prototype.prepare;
    let reads = 0;
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql.includes("FROM budget_attempts") && ++reads === during) {
        fs.chmodSync(directory, 0o700);
        fs.renameSync(copy, file);
        fs.chmodSync(directory, 0o500);
      }
      return prepare.call(this, sql);
    });
    assert.throws(() => comparePairedHomes(a, b), invalid);
    assert.ok(reads >= during);
    assert.deepEqual(pin(directory), a.manifest.files);
  });
}
