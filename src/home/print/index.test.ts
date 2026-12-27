import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import type { OperationRun } from "../operations/policy.ts";
import { fixture, hash, note, pdf, request } from "./fixture.ts";
import { printNote, reviewNote } from "./index.ts";

type Fixture = ReturnType<typeof fixture>;

function interrupt(f: Fixture, point: string) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "interrupt.ts"), point], {
    input: JSON.stringify({ root: f.root, live: f.live, approval: f.host.approved() }),
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: f.root, ALFRED_STATE_DIR: f.state, ALFRED_WORKSPACE: f.workspace },
  });
  if (point === "duplicate") assert.equal(result.status, 0, result.stderr);
  else assert.equal(result.signal, "SIGKILL", result.stderr);
}

function untouched(f: Fixture) {
  assert.equal(fs.existsSync(f.output), false);
  assert.equal(fs.existsSync(join(f.state, "workbench")), false);
  assert.equal(fs.existsSync(join(f.state, "events")), false);
  assert.deepEqual(fs.readdirSync(f.root).filter(name => name.startsWith(".render-")), []);
}

function during(f: Fixture, change: () => void) {
  const render = f.host.render;
  f.host.render = async (...args) => {
    const output = await render(...args);
    change();
    return output;
  };
}

test("intent precedes rendering, one duplicate loses and a lost reply reopens the exact receipt", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(join(f.workspace, ".gitattributes"), "*.pdf text eol=crlf");
  const unrelated = join(f.workspace, "notes", "other.md");
  fs.writeFileSync(unrelated, "unselected");
  const approval = f.approve();
  assert.equal(approval.sha256, hash(note));
  assert.equal(approval.bytes, Buffer.byteLength(note));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const render = f.host.render;
  f.host.render = async (...args) => {
    entered.resolve();
    await release.promise;
    return render(...args);
  };
  const first = f.execute();
  await Promise.race([entered.promise, first.then(() => assert.fail("Rendering did not start"))]);
  const intent = fs.readFileSync(join(f.root, "print.intent"), "utf8");
  assert.ok(!intent.includes("Café") && !intent.includes(f.owner.token));
  assert.equal(fs.existsSync(f.output), false);
  interrupt(f, "duplicate");
  assert.deepEqual(await printNote({ ...f.host }, request, f.controller.signal), { outcome: "uncertain" });
  fs.writeFileSync(unrelated, "edited independently");
  release.resolve();
  const printed = await first;
  assert.ok(printed.outcome === "printed");
  const again = await printNote({ ...f.host }, request, f.controller.signal);
  assert.deepEqual(again, printed);
  assert.deepEqual(f.recording, [note]);
  const { receipt } = printed;
  assert.equal(receipt.sha256, hash(pdf));
  assert.equal(receipt.bytes, pdf.length);
  assert.equal(receipt.operationId, request.operationId);
  assert.equal(receipt.output, request.output);
  assert.equal(receipt.intentId, hash(intent));
  const versions = new Versions({ workspace: f.workspace, gitDir: join(f.state, "workbench", "versions.git") });
  assert.equal(await versions.head(), receipt.version);
  assert.deepEqual(await versions.changedFiles(receipt.version), [request.output]);
  const initial = await versions.parent(receipt.version);
  assert.ok(initial);
  assert.deepEqual(await versions.changedFiles(initial), []);
  assert.ok((await versions.show(receipt.version, request.output))?.equals(pdf));
  assert.ok(fs.readFileSync(f.output).equals(pdf));
  assert.equal(fs.statSync(f.output).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(f.source, "utf8"), note);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "edited independently");
  const events = new EventLog(join(f.state, "events", "events.jsonl")).readSince(0);
  assert.deepEqual(events.map(event => event.type), ["document.updated"]);
  assert.deepEqual(fs.readdirSync(f.root).filter(name => name.startsWith(".render-")), []);
});

for (const point of ["publication", "receipt"]) {
  test("hard interruption at " + point + " never republishes a file on restart", async (t) => {
    const f = fixture(t);
    f.approve();
    interrupt(f, point);
    assert.ok(fs.readFileSync(f.output).equals(pdf));
    const original = fs.statSync(f.output, { bigint: true });
    const retry = await f.execute();
    assert.equal(retry.outcome, point === "publication" ? "uncertain" : "printed");
    assert.deepEqual(await f.execute(), retry);
    assert.deepEqual(f.recording, []);
    assert.equal(fs.statSync(f.output, { bigint: true }).ino, original.ino);
    const events = new EventLog(join(f.state, "events", "events.jsonl")).readSince(0);
    assert.deepEqual(events.map(event => event.type), ["document.updated"]);
  });
}

test("only the explicit reviewed request and a still paired, attended main actor can print", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.execute(), { outcome: "refused" });
  const invalid = [
    { source: "notes/entry.html" }, { source: "notes/../entry.md" }, { source: "notes/alfred.md" },
    { source: ".git/file.md" }, { source: "notes/.entry.md" }, { source: f.source },
    { output: "reports/entry.html" }, { output: "notes/entry.pdf" }, { output: "reports/../entry.pdf" },
    { output: "reports/foo.pdf\n" }, { output: undefined }, { extra: "grant" },
  ];
  for (const patch of invalid) assert.equal(reviewNote(f.host, { ...request, ...patch }), undefined);
  f.approve();
  for (const patch of invalid) assert.deepEqual(await f.execute({ ...request, ...patch }), { outcome: "refused" });
  for (const patch of [{ output: "reports/new.pdf" }, { operationId: "other" }]) {
    assert.deepEqual(await f.execute({ ...request, ...patch }), { outcome: "refused" });
  }
  const original = f.live.run;
  const changes: Partial<OperationRun>[] = [
    { botId: "other" }, { actor: "child" }, { actor: "nested" }, { principal: "other" }, { active: false },
    { runId: "aaaaaa" }, { conversationId: "other" }, { authenticatedOwner: false }, { attended: false },
    ...original.tools.map(tool => ({ tools: original.tools.filter(name => name !== tool) })),
  ];
  for (const patch of changes) {
    f.live.run = { ...original, ...patch };
    assert.deepEqual(await f.execute(), { outcome: "refused" });
  }
  f.live.run = original;
  f.live.deviceId = f.other.id;
  assert.deepEqual(await f.execute(), { outcome: "refused" });
  f.live.deviceId = f.owner.id;
  f.live.revision++;
  assert.deepEqual(await f.execute(), { outcome: "refused" });
  f.live.revision--;
  f.expire();
  assert.deepEqual(await f.execute(), { outcome: "refused" });
  assert.deepEqual(f.recording, []);
  untouched(f);
});

for (const phase of ["approved", "published", "interrupted"]) {
  test(phase + " requests never open a different note, changed identity or unauthorized source", async (t) => {
    const f = fixture(t);
    const other = join(f.workspace, "notes", "other.md");
    fs.writeFileSync(other, "unselected", { mode: 0o600 });
    f.approve();
    if (phase === "published") assert.equal((await f.execute()).outcome, "printed");
    if (phase === "interrupted") interrupt(f, "publication");
    const opened = t.mock.method(fs, "openSync");
    assert.equal(reviewNote(f.host, { ...request, source: "notes/other.md" }), undefined);
    assert.deepEqual(await f.execute({ ...request, source: "notes/other.md" }), { outcome: "refused" });
    assert.deepEqual(await f.execute({ ...request, output: "reports/other.pdf" }), { outcome: "refused" });
    assert.deepEqual(await f.execute({ ...request, operationId: "new" }), { outcome: "refused" });
    f.live.revision++;
    assert.deepEqual(await f.execute(), { outcome: "refused" });
    f.live.revision--;
    fs.renameSync(f.source, f.source + ".original");
    fs.renameSync(other, f.source);
    assert.deepEqual(await f.execute(), { outcome: "refused" });
    const paths = opened.mock.calls.map(call => call.arguments[0]);
    assert.equal(paths.includes(other), false, "Opened an unselected path");
    assert.equal(paths.includes(f.source), false, "Opened a substituted or unauthorized note");
  });
}

test("malformed, private, oversized or non-ordinary input cannot authorize a render", async (t) => {
  const f = fixture(t);
  const reviewing = { ...f.host, approved: () => undefined };
  f.approve();
  for (const value of ["", "  ", "a\0b", "token " + f.owner.token, "Bearer private", Buffer.from([0xff]), "a".repeat(4097)]) {
    fs.writeFileSync(f.source, value);
    assert.equal(reviewNote(reviewing, request), undefined);
    assert.deepEqual(await f.execute(), { outcome: "refused" });
  }
  fs.writeFileSync(f.source, note);
  fs.chmodSync(f.source, 0o644);
  assert.equal(reviewNote(reviewing, request), undefined);
  fs.chmodSync(f.source, 0o600);
  fs.linkSync(f.source, join(f.workspace, "copy"));
  assert.equal(reviewNote(reviewing, request), undefined);
  fs.unlinkSync(f.source);
  fs.symlinkSync(join(f.workspace, "copy"), f.source);
  assert.equal(reviewNote(reviewing, request), undefined);
  assert.deepEqual(f.recording, []);
  untouched(f);
});

for (const [label, change] of Object.entries({
  revocation: (f: Fixture) => f.devices.revokeDevice(f.owner.id),
  approval: (f: Fixture) => f.revoke(),
  expiration: (f: Fixture) => f.expire(),
  run: (f: Fixture) => { f.live.run.active = false; },
  device: (f: Fixture) => { f.live.deviceId = f.other.id; },
  edit: (f: Fixture) => fs.writeFileSync(f.source, "other"),
  missing: (f: Fixture) => fs.unlinkSync(f.source),
  replacement: (f: Fixture) => {
    fs.renameSync(f.source, f.source + ".old");
    fs.writeFileSync(f.source, note, { mode: 0o600 });
  },
  "new reports folder": (f: Fixture) => {
    fs.renameSync(dirname(f.output), dirname(f.output) + ".old");
    fs.mkdirSync(dirname(f.output), { mode: 0o700 });
  },
  "indirect reports folder": (f: Fixture) => {
    fs.renameSync(dirname(f.output), dirname(f.output) + ".old");
    fs.symlinkSync(f.root, dirname(f.output));
  },
  "workspace permissions": (f: Fixture) => fs.chmodSync(f.workspace, 0o755),
})) {
  test(label + " during rendering prevents publication", async (t) => {
    const f = fixture(t);
    f.approve();
    during(f, () => change(f));
    assert.deepEqual(await f.execute(), { outcome: "refused" });
    assert.deepEqual(f.recording, [note]);
    untouched(f);
  });
}

test("an existing destination, including a late collision, is never adopted or replaced", async (t) => {
  for (const late of [true, false]) {
    const f = fixture(t);
    const occupy = () => fs.writeFileSync(f.output, "another writer", { mode: 0o600, flag: "wx" });
    if (late) {
      f.approve();
      during(f, occupy);
    } else {
      occupy();
      assert.equal(reviewNote(f.host, request), undefined);
    }
    assert.deepEqual(await f.execute(), { outcome: "refused" });
    assert.equal(fs.readFileSync(f.output, "utf8"), "another writer");
    assert.equal(fs.existsSync(f.state), false);
    assert.equal(f.recording.length, Number(late));
  }
});

test("a competing creation after the final check wins the exclusive link", async (t) => {
  const f = fixture(t);
  f.approve();
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (source: string, destination: string) => {
    fs.writeFileSync(f.output, "winner", { mode: 0o600, flag: "wx" });
    link(source, destination);
  });
  assert.deepEqual(await f.execute(), { outcome: "refused" });
  assert.equal(fs.readFileSync(f.output, "utf8"), "winner");
  assert.equal(fs.existsSync(f.state), false);
});

test("stopping before and during rendering prevents publication even if the renderer completes", async (t) => {
  for (const duringRender of [true, false]) {
    const f = fixture(t);
    f.approve();
    if (duringRender) during(f, () => f.controller.abort());
    else f.controller.abort();
    assert.deepEqual(await f.execute(), { outcome: "stopped" });
    assert.equal(f.recording.length, Number(duringRender));
    untouched(f);
  }
});

test("failed, incomplete, misreported and oversized render artifacts are discarded privately", async (t) => {
  for (const bad of ["throw", "partial", "length", "oversize"] as const) {
    const f = fixture(t);
    f.approve();
    f.host.render = async (_source, file) => {
      if (bad === "throw") throw new Error("private");
      fs.writeFileSync(file, bad === "partial" ? "%PDF-1.7\n" : pdf);
      if (bad === "oversize") fs.truncateSync(file, 21 * 1024 * 1024);
      return { bytes: fs.statSync(file).size + Number(bad === "length") };
    };
    assert.deepEqual(await f.execute(), { outcome: "refused" });
    untouched(f);
  }
});

for (const [label, change] of Object.entries({
  deleted: (f: Fixture) => fs.unlinkSync(f.output),
  partial: (f: Fixture) => fs.writeFileSync(f.output, "%PDF-1.7"),
  replaced: (f: Fixture) => {
    fs.renameSync(f.output, f.output + ".old");
    fs.writeFileSync(f.output, pdf, { mode: 0o600 });
  },
  receipt: (f: Fixture) => fs.writeFileSync(join(f.root, "print.receipt"), "{}"),
  catalog: (f: Fixture) => fs.unlinkSync(join(f.state, "workbench", "documents.json")),
  notice: (f: Fixture) => fs.truncateSync(join(f.state, "events", "events.jsonl")),
  version: (f: Fixture) => fs.renameSync(join(f.state, "workbench", "versions.git"), join(f.root, "old")),
})) {
  test("a stale " + label + " artifact yields no receipt or replay", async (t) => {
    const f = fixture(t);
    f.approve();
    assert.equal((await f.execute()).outcome, "printed");
    change(f);
    assert.deepEqual(await printNote({ ...f.host }, request, f.controller.signal), { outcome: "uncertain" });
    assert.deepEqual(f.recording, [note]);
  });
}
