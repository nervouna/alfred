import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { startApi } from "../../api/server.ts";
import { homeGateway } from "../gateway/index.ts";
import { alpha, command, fixture } from "../turn/fixtures.ts";
import { Journal } from "./index.ts";
import { inspectJournal } from "./inspect.ts";

const name = "commands.sqlite";
const invalid = { name: "Error", message: "Invalid frozen journal" };
const principal = "owner";
const original = {
  type: "message.send", clientId: "first", text: "  语音\nCafe\u0301  ", input: "voice",
  files: [{ path: "inbox/note.txt", kind: "file" }, { path: "inbox/photo.png", kind: "image" }],
} as const;
const follow = { type: "message.send", clientId: "more", text: "  Confirm?\n请补充  " } as const;

function scratch(t: TestContext, reset?: (root: string) => void) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "journal-read-")));
  t.after(() => {
    reset?.(root);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function pin(path: string) {
  const bytes = readFileSync(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { version: 1, principal, files: { [name]: { length: bytes.length, sha256 } } };
}

function freeze(t: TestContext, source: string, change?: (db: DatabaseSync) => void) {
  const root = scratch(t, path => chmodSync(join(path, "selection"), 0o700));
  const directory = join(root, "selection");
  const file = join(directory, name);
  mkdirSync(directory);
  copyFileSync(source, file);
  if (change) {
    const db = new DatabaseSync(file);
    try {
      change(db);
    } finally {
      db.close();
    }
  }
  const manifest = pin(file);
  chmodSync(file, 0o400);
  chmodSync(directory, 0o500);
  return { root, directory, file, manifest };
}

function history(t: TestContext, padding = 0) {
  const source = join(scratch(t), name);
  const db = new DatabaseSync(source);
  const other = new DatabaseSync(source);
  try {
    const journal = new Journal(db);
    const late = new Journal(other);
    function admit(clientId: string, botId: string) {
      const admission = journal.admit(principal, { type: "message.send", clientId, botId, text: "PRIVATE input" });
      assert.equal(admission.status, "accepted");
      return admission.receipt.runId;
    }
    for (let index = 0; index < padding; index++) {
      const run = admit("earlier-" + index, "alfred");
      assert.equal(journal.claim(principal, run).status, "applied");
      assert.equal(journal.settle(principal, run, "done", "Recorded.").status, "applied");
    }
    const admission = journal.admit(principal, { ...original, files: [...original.files] });
    assert.equal(admission.status, "accepted");
    const first = admission.receipt.runId;
    const claim = journal.claim(principal, first);
    assert.equal(claim.status, "applied");
    const bot = admit("second", "atlas");
    assert.equal(late.claim(principal, bot).status, "applied");
    assert.equal(journal.steer(principal, first, claim.event.id, follow).status, "accepted");
    assert.equal(late.wait(principal, bot, "previous", "Save?").status, "applied");
    assert.equal(journal.wait(principal, first, "interrupted", "Send?").status, "applied");
    assert.equal(late.resume(principal, bot, "previous").status, "applied");
    assert.equal(journal.stop(principal, first).status, "applied");
    assert.equal(late.resume(principal, first, "interrupted").status, "conflict");
    assert.equal(late.settle(principal, first, "done", "Late reply").status, "conflict");
    assert.equal(late.steer(principal, first, claim.event.id, follow).status, "duplicate");
    assert.equal(late.settle(principal, bot, "done", "  Exact answer.\n").status, "applied");
    for (const id of ["alfred", "atlas"]) {
      const run = admit("waiting-" + id, id);
      assert.equal(journal.claim(principal, run).status, "applied");
      assert.equal(journal.wait(principal, run, "choice", "Which " + id + "?").status, "applied");
    }
    admit("open", "alfred");
    return source;
  } finally {
    db.close();
    other.close();
  }
}

test("one global order crosses the page boundary and preserves distinct inputs, decisions and terminal receipts", t => {
  const source = history(t, 332);
  const { directory, manifest } = freeze(t, source);
  assert.deepEqual(manifest, pin(source));
  const result = inspectJournal(directory, manifest);
  assert.deepEqual(inspectJournal(directory, manifest), result);
  const { commands, events } = result;
  assert.equal(result.principal, principal);
  assert.equal(commands.length, 337);
  assert.equal(events.length, 1013);
  assert.equal(events.filter(event => event.kind === "accepted").length, 337);
  assert.equal(events.filter(event => event.kind === "steered").length, 1);
  assert.deepEqual(events.map(event => event.id), Array.from({ length: 1013 }, (_, index) => index + 1));
  assert.deepEqual(events.slice(996, 1006).map(event => [event.conversationId, event.clientId, event.kind]), [
    ["alfred", "first", "accepted"], ["alfred", "first", "claimed"],
    ["atlas", "second", "accepted"], ["atlas", "second", "claimed"],
    ["alfred", "more", "steered"], ["atlas", "second", "waiting"],
    ["alfred", "first", "waiting"], ["atlas", "second", "resumed"],
    ["alfred", "first", "stopped"], ["atlas", "second", "done"],
  ]);
  const tail = commands.slice(332);
  assert.deepEqual(tail.map(run => [run.state, run.open]), [
    ["stopped", false], ["done", false], ["waiting", true], ["waiting", true], ["accepted", true],
  ]);
  assert.deepEqual(tail[0]?.intent, { ...original, botId: "alfred" });
  assert.equal(tail[1]?.intent.input, "text");
  assert.equal(tail[1]?.intent.botId, "atlas");
  assert.equal(tail[0]?.steering?.text, follow.text);
  assert.equal(tail[0]?.steering?.after, 998);
  assert.deepEqual(tail[0]?.steering, events[1000]);
  assert.deepEqual(commands.flatMap(run => run.pending ?? []), [events[1008], events[1011]]);
  assert.doesNotMatch(JSON.stringify(result), /Late reply|"(approved|charge|execution|authority)":/i);
  const reopened = new DatabaseSync(source);
  try {
    const journal = new Journal(reopened);
    const originalEvents = ["alfred", "atlas"].flatMap(id => journal.readAfter(principal, id, 0, 2000));
    assert.deepEqual(events, originalEvents.sort((a, b) => a.id - b.id));
    for (const { receipt, open, ...rest } of tail) {
      assert.deepEqual(journal.get(principal, receipt.conversationId, receipt.runId), { ...rest, receipt });
    }
  } finally {
    reopened.close();
  }
  assert.deepEqual(pin(source), manifest);
  assert.deepEqual(pin(join(directory, name)), manifest);
  assert.deepEqual(readdirSync(directory), [name]);
});

function independentRead(root: string, manifest: ReturnType<typeof pin>, expected?: ReturnType<typeof inspectJournal>) {
  for (const path of [
    "src/api/schema.ts", "src/home/core-recovery/selection.ts", "src/home/journal/database.ts",
    "src/home/journal/records.ts", "src/home/journal/inspect.ts", "node_modules/zod",
  ]) {
    cpSync(new URL("../../../" + path, import.meta.url), join(root, path), { recursive: true });
  }
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { Socket } from "node:net";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const directory = process.cwd() + "/selection";
    assert.equal(process.permission.has("child"), false);
    assert.equal(process.permission.has("worker"), false);
    assert.throws(() => writeFileSync("denied", ""), { code: "ERR_ACCESS_DENIED" });
    globalThis.fetch = Socket.prototype.connect = globalThis.setInterval = globalThis.setTimeout = assert.fail;
    const { inspectJournal } = await import("./src/home/journal/inspect.ts");
    const { manifest, output } = JSON.parse(readFileSync(0, "utf8"));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (output === undefined) {
        assert.throws(() => inspectJournal(directory, manifest), { message: "Invalid frozen journal" });
      } else {
        assert.equal(JSON.stringify(inspectJournal(directory, manifest)), output);
      }
    }
  `], {
    cwd: root, env: { HOME: root }, timeout: 30_000, encoding: "utf8",
    input: JSON.stringify({ manifest, output: JSON.stringify(expected) }),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
}

test("a paired command API admission remains open without account trust, either engine, writes or outbound effects", async t => {
  const f = await fixture(t);
  const home = f.open();
  const socket = join(f.root, "command.sock");
  const close = await startApi({
    socket, ...homeGateway(home, alpha),
    admit: message => home.submit(message).status,
  });
  async function send(device: string) {
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: socket, method: "POST", path: "/commands", signal: AbortSignal.timeout(10_000),
        headers: { "Content-Type": "application/json", "Alfred-Device-Id": device },
      }, res => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ type: "message.send", ...command }));
    });
  }
  try {
    assert.equal(await send(f.computer.id), 403);
    assert.equal(await send(f.owner.id), 202);
    assert.equal(await send(f.owner.id), 200);
  } finally {
    await close();
  }
  const events = home.events(0);
  assert.equal(events.length, 1);
  const intent = home.request(events[0]!.runId);
  await home.close();
  const source = join(f.root, name);
  const before = readFileSync(source);
  const { root, directory, file, manifest } = freeze(t, source);
  const result = inspectJournal(directory, manifest);
  assert.deepEqual(result.events, events);
  assert.equal(result.commands.length, 1);
  assert.deepEqual(result.commands[0]?.intent, intent);
  assert.equal(result.commands[0]?.state, "accepted");
  assert.equal(result.commands[0]?.open, true);
  assert.ok(!JSON.stringify(result).includes(f.owner.token));
  independentRead(root, manifest, result);
  const reopened = f.open();
  assert.deepEqual(reopened.events(0), events);
  assert.deepEqual(reopened.request(events[0]!.runId), intent);
  await reopened.close();
  assert.deepEqual(readdirSync(directory), [name]);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readFileSync(source), before);
  assert.equal(f.calls.length, 0);
  assert.equal(f.runner.of("exec").length, 0);
});

test("the two complete index layouts need no upgrade and extra gateway routes are outside this selection", t => {
  const source = history(t);
  const current = freeze(t, source);
  const legacy = freeze(t, source, db => db.exec("DROP INDEX journal_steering_body; DROP INDEX journal_steering_key"));
  const expected = inspectJournal(current.directory, current.manifest);
  assert.deepEqual(inspectJournal(legacy.directory, legacy.manifest), expected);
  independentRead(legacy.root, legacy.manifest, expected);
  assert.deepEqual(pin(legacy.file), legacy.manifest);
  assert.deepEqual(readdirSync(legacy.directory), [name]);
  const unsupported = freeze(t, source, db => db.exec(`
    CREATE TABLE gateway_routes (clientId TEXT PRIMARY KEY, version INTEGER NOT NULL, route TEXT NOT NULL) STRICT;
    INSERT INTO gateway_routes VALUES ('first', 1, 'PRIVATE route')
  `));
  independentRead(unsupported.root, unsupported.manifest);
  assert.deepEqual(pin(unsupported.file), unsupported.manifest);
  assert.deepEqual(readdirSync(unsupported.directory), [name]);
});

test("a fresh digest cannot turn unsupported state, a broken link or an impossible delivery into evidence", t => {
  const source = history(t);
  for (const sql of [
    "PRAGMA user_version=2",
    "PRAGMA journal_mode=WAL",
    "UPDATE journal_meta SET version=2",
    "DROP INDEX journal_steering_body",
    "CREATE TABLE private_data (token TEXT); INSERT INTO private_data VALUES ('PRIVATE')",
    "CREATE VIEW unrelated AS SELECT * FROM journal_events",
    "CREATE TRIGGER extra AFTER INSERT ON journal_events BEGIN SELECT 1; END",
    "UPDATE journal_commands SET principal='other' WHERE clientId='open'",
    "UPDATE journal_commands SET conversationId='atlas' WHERE clientId='first'",
    "UPDATE journal_commands SET intent='{}' WHERE clientId='open'",
    "UPDATE journal_commands SET intent=json_set(intent,'$.clientId','changed') WHERE clientId='open'",
    "UPDATE journal_commands SET intent=json_set(intent,'$.token','PRIVATE') WHERE clientId='open'",
    "UPDATE journal_commands SET intent=replace(intent,'PRIVATE input',CAST(X'FF' AS TEXT)) WHERE clientId='open'",
    "UPDATE journal_commands SET principal=principal || char(0) || 'other' WHERE clientId='open'",
    "PRAGMA foreign_keys=OFF; DELETE FROM journal_commands WHERE clientId='open'",
    "DELETE FROM journal_events WHERE id=17; UPDATE sqlite_sequence SET seq=16",
    "DELETE FROM journal_events WHERE id=16",
    "DELETE FROM journal_events WHERE id=17",
    "UPDATE sqlite_sequence SET seq=18",
    "INSERT INTO sqlite_sequence SELECT * FROM sqlite_sequence",
    "UPDATE journal_events SET at='invalid' WHERE id=17",
    "UPDATE journal_events SET body='invalid PRIVATE' WHERE id=17",
    "UPDATE journal_events SET body=json_set(body,'$.kind','unknown') WHERE id=17",
    "UPDATE journal_events SET eventKey='claimed',body='{\"kind\":\"claimed\"}' WHERE id=17",
    "UPDATE journal_events SET body=json_set(body,'$.after',1) WHERE id=5",
    "UPDATE journal_events SET eventKey='steered:open', body=json_set(body,'$.clientId','open') WHERE id=5",
    "UPDATE journal_events SET eventKey='steered:first', body=json_set(body,'$.clientId','first') WHERE id=5",
    "UPDATE journal_events SET body=json_set(body,'$.text','/stop') WHERE id=5",
    "UPDATE journal_events SET body=json_set(body,'$.text',printf('%140000s','x')) WHERE id=10",
    "UPDATE journal_events SET body=json_set(body,'$.decisionId','different'),eventKey='resumed:different' WHERE id=8",
    "INSERT INTO journal_events SELECT 18, runId, 'progress:late', at, '{\"kind\":\"progress\",\"key\":\"late\",\"text\":\"PRIVATE\"}' FROM journal_events WHERE id=9",
  ]) {
    const { directory, file, manifest } = freeze(t, source, db => db.exec(sql));
    assert.throws(() => inspectJournal(directory, manifest), invalid, sql);
    assert.deepEqual(pin(file), manifest);
    assert.deepEqual(readdirSync(directory), [name]);
  }
});

test("a matching digest cannot conceal a trailing payload or an oversized event stream", t => {
  const source = history(t);
  const { directory, file } = freeze(t, source);
  chmodSync(file, 0o600);
  writeFileSync(file, "PRIVATE", { flag: "a" });
  chmodSync(file, 0o400);
  assert.throws(() => inspectJournal(directory, pin(file)), invalid);
  const oversized = freeze(t, source, db => db.exec(`
    INSERT INTO journal_events SELECT 18, runId, 'claimed', at, '{"kind":"claimed"}' FROM journal_events WHERE id=17;
    WITH RECURSIVE steps(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM steps WHERE n < 4096)
    INSERT INTO journal_events (runId, eventKey, at, body)
    SELECT runId, 'progress:' || n, at, json_object('kind', 'progress', 'key', CAST(n AS TEXT), 'text', 'x')
    FROM journal_events, steps WHERE id=18
  `));
  assert.throws(() => inspectJournal(oversized.directory, oversized.manifest), invalid);
  assert.deepEqual(pin(oversized.file), oversized.manifest);
});

test("a non-BMP message, file name and reply survive exact decoding while truncated UTF-8 is refused", t => {
  const source = history(t);
  const text = "  𠮷 🛰️\n";
  const path = "inbox/🌌.txt";
  const answer = "  Done 🧑‍🚀  ";
  const valid = freeze(t, source, db => {
    const journal = new Journal(db);
    const admission = journal.admit(principal, { type: "message.send", clientId: "unicode", text, files: [{ path }] });
    assert.equal(admission.status, "accepted");
    const runId = admission.receipt.runId;
    assert.equal(journal.claim(principal, runId).status, "applied");
    assert.equal(journal.settle(principal, runId, "done", answer).status, "applied");
  });
  const result = inspectJournal(valid.directory, valid.manifest);
  assert.equal(result.commands.at(-1)?.intent.text, text);
  assert.deepEqual(result.commands.at(-1)?.intent.files, [{ path }]);
  const reply = result.events.at(-1);
  assert.ok(reply?.kind === "done");
  assert.equal(reply.text, answer);
  assert.deepEqual(inspectJournal(valid.directory, valid.manifest), result);
  const truncated = freeze(t, source, db => db.exec(`
    UPDATE journal_commands SET intent=replace(intent,'PRIVATE input',CAST(X'F09F9B' AS TEXT)) WHERE clientId='open'
  `));
  assert.throws(() => inspectJournal(truncated.directory, truncated.manifest), invalid);
});

for (const [field, sql] of [
  ["message", "UPDATE journal_commands SET intent=replace(intent,'PRIVATE input','\\ud800') WHERE clientId='open'"],
  ["file name", "UPDATE journal_commands SET intent=replace(intent,'note.txt','\\udfff.txt') WHERE clientId='first'"],
  ["event", "UPDATE journal_events SET body=replace(body,'Which atlas?','\\ud800') WHERE id=16"],
] as const) {
  test("an escaped lone surrogate in the " + field + " invalidates the selection", t => {
    const { directory, file, manifest } = freeze(t, history(t), db => db.exec(sql));
    assert.throws(() => inspectJournal(directory, manifest), invalid);
    assert.deepEqual(pin(file), manifest);
  });
}

test("the command and principal limits each admit the last valid value and reject the next", t => {
  const source = join(scratch(t), name);
  const owner = "p".repeat(256);
  const db = new DatabaseSync(source);
  try {
    const journal = new Journal(db);
    for (let index = 0; index < 1024; index++) {
      const input = { type: "message.send", clientId: "item-" + index, text: "item" } as const;
      assert.equal(journal.admit(owner, input).status, "accepted");
    }
  } finally {
    db.close();
  }
  const exact = freeze(t, source);
  const accepted = inspectJournal(exact.directory, { ...exact.manifest, principal: owner });
  assert.equal(accepted.commands.length, 1024);
  assert.equal(accepted.principal, owner);
  const more = freeze(t, source, copy => {
    assert.equal(new Journal(copy).admit(owner, follow).status, "accepted");
  });
  assert.throws(() => inspectJournal(more.directory, { ...more.manifest, principal: owner }), invalid);
  const longer = freeze(t, source, copy => copy.exec("UPDATE journal_commands SET principal=principal || 'p'"));
  assert.throws(() => inspectJournal(longer.directory, { ...longer.manifest, principal: owner + "p" }), invalid);
});

test("the field and event limits include exactly 128 KiB and 4096 events", t => {
  const source = history(t);
  const empty = JSON.stringify({ kind: "done", text: "" });
  function selection(bytes: number, entries: number) {
    return freeze(t, source, db => {
      const text = "x".repeat(bytes - empty.length);
      db.prepare("UPDATE journal_events SET body=? WHERE id=10").run(JSON.stringify({ kind: "done", text }));
      db.exec(`INSERT INTO journal_events SELECT 18, runId, 'claimed', at, '{"kind":"claimed"}' FROM journal_events WHERE id=17`);
      db.prepare(`
        WITH RECURSIVE steps(n) AS (VALUES(19) UNION ALL SELECT n + 1 FROM steps WHERE n < ?)
        INSERT INTO journal_events (runId, eventKey, at, body)
        SELECT runId, 'progress:' || n, at, json_object('kind', 'progress', 'key', CAST(n AS TEXT), 'text', 'x')
        FROM journal_events, steps WHERE id=18
      `).run(entries);
    });
  }
  const exact = selection(131072, 4096);
  assert.equal(inspectJournal(exact.directory, exact.manifest).events.length, 4096);
  const wide = selection(131073, 19);
  assert.throws(() => inspectJournal(wide.directory, wide.manifest), invalid);
  const long = selection(131072, 4097);
  assert.throws(() => inspectJournal(long.directory, long.manifest), invalid);
});

test("the file limit includes a valid four MiB database and rejects the next complete page", t => {
  const source = history(t);
  for (const pages of [64, 65]) {
    const { directory, manifest } = freeze(t, source, db => {
      db.exec("PRAGMA page_size=65536; VACUUM; BEGIN");
      db.exec(`INSERT INTO journal_events SELECT 18, runId, 'claimed', at, '{"kind":"claimed"}' FROM journal_events WHERE id=17`);
      const count = db.prepare("PRAGMA page_count");
      const insert = db.prepare(`
        INSERT INTO journal_events (runId, eventKey, at, body)
        SELECT runId, ?, at, ? FROM journal_events WHERE id=18
      `);
      for (let index = 0; index < pages && count.get()?.page_count !== pages; index++) {
        const key = String(index);
        insert.run("progress:" + key, JSON.stringify({ kind: "progress", key, text: "x".repeat(60_000) }));
      }
      db.exec("COMMIT");
    });
    assert.equal(manifest.files[name].length, pages * 65536);
    if (pages === 64) assert.equal(inspectJournal(directory, manifest).commands.at(-1)?.state, "running");
    else assert.throws(() => inspectJournal(directory, manifest), invalid);
  }
});

test("only a private, fixed, closed selection bound to its principal and byte length can be inspected", t => {
  const source = history(t);
  const { directory, manifest, file, root } = freeze(t, source);
  const member = manifest.files[name];
  for (const wrong of [
    { ...manifest, version: 2 }, { ...manifest, principal: "other" }, { ...manifest, token: "PRIVATE" },
    { ...manifest, files: {} }, { ...manifest, files: { ...manifest.files, "core.sqlite": member } },
    { ...manifest, files: { [name]: { ...member, length: member.length + 1 } } },
    { ...manifest, files: { [name]: { ...member, sha256: "0".repeat(64) } } },
  ]) {
    assert.throws(() => inspectJournal(directory, wrong), invalid);
  }
  assert.throws(() => inspectJournal("selection", manifest), invalid);
  const alias = join(root, "alias");
  symlinkSync(directory, alias);
  assert.throws(() => inspectJournal(alias, manifest), invalid);
  for (const extra of ["-wal", "-shm", "-journal", ".unrelated"]) {
    const snapshot = freeze(t, source);
    chmodSync(snapshot.directory, 0o700);
    writeFileSync(snapshot.file + extra, "PRIVATE");
    chmodSync(snapshot.directory, 0o500);
    assert.throws(() => inspectJournal(snapshot.directory, manifest), invalid);
    assert.deepEqual(readdirSync(snapshot.directory).sort(), [name, name + extra]);
    assert.deepEqual(pin(snapshot.file), manifest);
  }
  for (const mode of [0o700, 0o550]) {
    chmodSync(directory, mode);
    assert.throws(() => inspectJournal(directory, manifest), invalid);
  }
  chmodSync(directory, 0o500);
  for (const mode of [0o600, 0o440]) {
    chmodSync(file, mode);
    assert.throws(() => inspectJournal(directory, manifest), invalid);
  }
  chmodSync(file, 0o400);
  linkSync(file, join(root, "copy"));
  assert.throws(() => inspectJournal(directory, manifest), invalid);
  assert.deepEqual(pin(file), manifest);
  assert.deepEqual(readdirSync(directory), [name]);
});

test("replacing a selected file with identical bytes during the read invalidates the whole result", t => {
  const { directory, manifest, file, root } = freeze(t, history(t));
  const prepare = DatabaseSync.prototype.prepare;
  let changed = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!changed) {
      changed = true;
      chmodSync(directory, 0o700);
      renameSync(file, join(root, "previous"));
      copyFileSync(join(root, "previous"), file);
      chmodSync(file, 0o400);
      chmodSync(directory, 0o500);
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => inspectJournal(directory, manifest), invalid);
  assert.ok(changed);
  assert.deepEqual(pin(file), manifest);
  assert.deepEqual(readdirSync(directory), [name]);
});
