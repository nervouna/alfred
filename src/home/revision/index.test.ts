import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { Correction } from "./index.ts";

const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "revision-")));
const workspace = join(directory, "workspace");
const state = join(directory, "state");
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
after(() => fs.rmSync(directory, { recursive: true, force: true }));

const { JobHub } = await import("../../computers/hub.ts");
const { deliverDocument } = await import("../../documents/register.ts");
const { DocumentStore, DOCUMENTS_FILE } = await import("../../documents/store.ts");
const { Versions, VERSIONS_GIT_DIR } = await import("../../documents/versions.ts");
const { EventLog } = await import("../../events.ts");
const { readRunFile, readRunLog, runFilePath } = await import("../../runs.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { openRevision } = await import("./index.ts");

const path = "notes/test.txt";
const abs = join(workspace, path);
const other = join(workspace, "untouched.txt");
const original = "Before α(2) after\n";
const result = "Before $& $1 后 after\n";

async function fixture(t: TestContext, bytes = Buffer.from(original)) {
  const events = new EventLog();
  const store = new DocumentStore({ events });
  const versions = new Versions({ workspace, gitDir: VERSIONS_GIT_DIR });
  fs.mkdirSync(join(workspace, "notes"), { mode: 0o700, recursive: true });
  await versions.init();
  fs.writeFileSync(abs, bytes, { mode: 0o600 });
  const delivery = await deliverDocument({ store, versions }, { path, abs, size: bytes.length });
  assert.ok(delivery);
  fs.writeFileSync(other, "untouched");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const hub = new JobHub();
  const start = () => new TurnHome({
    directory, token: owner.token, policy, runCapMicros: 20_000,
    computer: { id: "offline", unlocked: () => false, hub },
    runtime: piRuntime(async () => assert.fail("Unexpected model call")),
  });
  let home = start();
  t.after(async () => {
    await home.close();
    hub.close();
    fs.rmSync(workspace, { recursive: true });
    fs.rmSync(state, { recursive: true });
  });
  const command = {
    type: "document.revise" as const, ...delivery, annotations: [{ target: { kind: "document" as const }, comment: "Fix the number." }],
  };
  const approved: Correction = {
    id: "edit", actor: "main", owner: "owner", botId: "alfred", approved: true, scope: "synthetic-revision",
    deviceId: owner.id, role: "app", workspace, path, command, expiresAt: Date.now() + 60_000,
    oldText: "α(2)", newText: "$& $1 后", reply: "Updated.",
  };
  const facts: { current?: Correction } = { current: structuredClone(approved) };
  const open = () => openRevision({ directory, home, events, approved, current: () => facts.current });
  const revision = open();
  async function restart() {
    await home.close();
    home = start();
    return open();
  }
  const reader = () => new DocumentStore({ events });
  const { documentId, version } = delivery;
  const annotations = () => reader().annotations(documentId);
  async function queue() {
    const reply = await revision.documents.revise(command);
    assert.ok(reply.ok);
    return reply.body.runId;
  }
  const undo = (runId: string) => revision.documents.undo({ type: "document.undo", documentId, runId });
  return { approved, facts, devices, owner, open, restart, reader, revision, queue, command, annotations, versions, version, events, undo, close: () => home.close() };
}

test("an exact grant and a single unchanged request are required before admission", async t => {
  const f = await fixture(t);
  const { approved, command, facts, revision } = f;
  const denied = async () => assert.equal((await revision.documents.revise(command)).ok, false);
  for (const patch of [
    { owner: "other" }, { actor: "child" }, { role: "trigger" }, { botId: "other" }, { deviceId: "unpaired" },
    { scope: "other" }, { approved: false }, { expiresAt: 1 }, { workspace: state }, { path: "notes/second.txt" },
    { id: "another" }, { reply: "Changed" }, { oldText: "other" }, { newText: "other" }, { unexpected: true },
    { command: { ...command, version: "f".repeat(40) } }, { newText: f.owner.token },
  ]) {
    facts.current = { ...approved, ...patch } as Correction;
    await denied();
  }
  facts.current = undefined;
  await denied();
  facts.current = structuredClone(approved);
  const submitting = revision.documents.revise(command);
  command.annotations[0]!.comment = "different";
  assert.equal((await submitting).ok, false);
  assert.equal(f.events.lastId(), 1);
  assert.deepEqual(f.annotations(), []);
  assert.deepEqual(readRunLog(), []);
  assert.equal(await f.versions.head(), f.version);
  assert.equal(fs.readFileSync(abs, "utf8"), original);
});

test("a queued or running stop returns the original annotation and cannot run later", async t => {
  for (const running of [false, true]) await t.test(String(running), async child => {
    const f = await fixture(child);
    const id = await f.queue();
    const work = running ? f.revision.apply(id) : undefined;
    assert.equal(f.revision.stop(id), true);
    if (work) assert.equal(await work, "stopped");
    assert.equal(await f.revision.apply(id), "refused");
    assert.equal(f.annotations()[0]?.returnReason, "stopped");
    assert.equal(readRunFile(id)?.status, "stopped");
    assert.equal(fs.readFileSync(abs, "utf8"), original);
    assert.equal(await f.versions.head(), f.version);
  });
});

test("an expired, overbroad, malformed or sensitive proposal cannot authorize itself", async t => {
  const f = await fixture(t);
  const safe = structuredClone(f.approved);
  for (const patch of [{ expiresAt: 1 }, { newText: f.owner.token }, { reply: "password: abcdefghi" }, { newText: "α(2)" },
    { newText: "X".repeat(257) }, { oldText: "" }, { actor: "child" }, { path: "notes/../test.txt" },
    { path: "memory/test.txt" }, { path: "notes/code.js" }, { path: "notes/alfred.md" }, { extra: true },
  ]) {
    Object.assign(f.approved, safe, patch);
    f.facts.current = structuredClone(f.approved);
    let opened;
    try {
      opened = f.open();
    } catch (error) {
      assert.match(String(error), /Revision unavailable/);
      continue;
    }
    assert.equal((await opened.documents.revise(f.command)).ok, false);
  }
  assert.deepEqual(f.annotations(), []);
  assert.deepEqual(readRunLog(), []);
  assert.equal(fs.readFileSync(abs, "utf8"), original);
});

test("a process exit between rename and commit leaves a pending edit without automatic recovery", async t => {
  const f = await fixture(t);
  await f.close();
  const interrupted = spawnSync(process.execPath, [fileURLToPath(new URL("./interrupt.ts", import.meta.url))], {
    timeout: 20_000,
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace },
    input: JSON.stringify({ approved: f.approved, token: f.owner.token }),
  });
  assert.equal(interrupted.status, 37);
  const reopened = await f.restart();
  assert.equal(reopened.unresolved(), true);
  const [annotation] = f.annotations();
  assert.ok(annotation?.state === "submitted");
  assert.equal(await reopened.apply(annotation.runId), "refused");
  assert.equal((await reopened.documents.revise(f.command)).ok, false);
  assert.equal(fs.readFileSync(abs, "utf8"), result);
  assert.equal(await f.versions.head(), f.version);
  assert.deepEqual(readRunLog(), []);
  assert.equal(readRunFile(annotation.runId)?.status, "running");
});

test("a verified completed revision can be undone exactly once by the same paired owner after restart", async t => {
  const f = await fixture(t);
  const id = await f.queue();
  const commit = t.mock.method(Versions.prototype, "commit");
  assert.equal(await f.revision.apply(id), "done");
  const revised = await f.versions.head();
  assert.ok(revised);
  const undo = { type: "document.undo" as const, documentId: f.command.documentId, runId: id };
  const restarted = await f.restart();
  assert.equal(restarted.unresolved(), false);
  assert.equal(await restarted.apply(id), "refused");
  assert.equal((await restarted.documents.revise(f.command)).ok, false);
  assert.equal(fs.readFileSync(abs, "utf8"), result);
  const reply = await restarted.documents.undo(undo);
  assert.ok(reply.ok);
  assert.equal(await f.versions.parent(reply.body.document.version), revised);
  assert.deepEqual(f.reader().versions(f.command.documentId)?.map(item => item.reason), ["undone", "revised", "delivered"]);
  assert.equal(f.annotations()[0]?.returnReason, "undone");
  assert.equal(f.annotations()[0]?.reply, "Updated.");
  assert.deepEqual(fs.readFileSync(abs), Buffer.from(original));
  assert.equal((await (await f.restart()).documents.undo(undo)).ok, false);
  assert.equal(await f.versions.head(), reply.body.document.version);
  assert.equal(commit.mock.callCount(), 2);
  assert.equal(readRunLog().length, 1);
});

test("restart cannot turn changed evidence or authority into an undo permission", async t => {
  for (const change of ["approval", "withdrawal", "identity", "head", "run", "annotation", "receipt", "device"]) await t.test(change, async child => {
    const f = await fixture(child);
    const id = await f.queue();
    assert.equal(await f.revision.apply(id), "done");
    if (change === "approval") {
      f.approved.id = "other";
      f.facts.current = structuredClone(f.approved);
    }
    if (change === "withdrawal") f.facts.current = undefined;
    if (change === "identity") {
      fs.renameSync(abs, abs + ".saved");
      fs.writeFileSync(abs, result, { mode: 0o600 });
    }
    if (change === "head") assert.ok(await f.versions.commit("New head", { paths: ["untouched.txt"] }));
    if (change === "run") {
      const run = readRunFile(id);
      fs.writeFileSync(runFilePath(id), JSON.stringify({ ...run, title: "Changed" }));
    }
    if (change === "annotation") {
      const data = JSON.parse(fs.readFileSync(DOCUMENTS_FILE, "utf8"));
      data.annotations[0].reply = "Changed";
      fs.writeFileSync(DOCUMENTS_FILE, JSON.stringify(data));
    }
    if (change === "receipt") fs.unlinkSync(join(state, "revision-completed"));
    const head = await f.versions.head();
    const reopened = await f.restart();
    if (change === "device") f.devices.revokeDevice(f.owner.id);
    if (change === "receipt") assert.equal(reopened.unresolved(), true);
    const undo = { type: "document.undo" as const, documentId: f.command.documentId, runId: id };
    assert.equal((await reopened.documents.undo(undo)).ok, false);
    assert.equal(await reopened.apply(id), "refused");
    assert.equal(fs.readFileSync(abs, "utf8"), result);
    assert.equal(await f.versions.head(), head);
    assert.equal(readRunLog().length, 1);
  });
});

test("losing the resolved annotation event holds the revision for reconciliation", async t => {
  const f = await fixture(t);
  const id = await f.queue();
  const append = f.events.append.bind(f.events);
  t.mock.method(f.events, "append", (...args: Parameters<typeof append>) => {
    if (args[0] === "annotation.updated") return undefined;
    return append(...args);
  });
  assert.equal(await f.revision.apply(id), "uncertain");
  assert.equal(readRunFile(id)?.status, "lost");
  assert.equal((await f.restart()).unresolved(), true);
  assert.equal(fs.readFileSync(abs, "utf8"), result);
});

test("a selected whole document gets one literal edit and cannot undo over a later change", async t => {
  const f = await fixture(t);
  const id = await f.queue();
  const commit = t.mock.method(Versions.prototype, "commit");
  const work = f.revision.apply(id);
  assert.equal(await f.revision.apply(id), "refused");
  assert.equal(await work, "done");
  assert.equal(commit.mock.callCount(), 1);
  assert.equal(fs.readFileSync(abs, "utf8"), result);
  assert.equal(fs.readFileSync(other, "utf8"), "untouched");
  const head = await f.versions.head();
  assert.ok(head);
  assert.deepEqual(await f.versions.changedFiles(head), [path]);
  assert.equal(await f.versions.parent(head), f.version);
  assert.deepEqual(f.annotations()[0]?.target, { kind: "document" });
  fs.writeFileSync(abs, "newer");
  assert.equal((await f.undo(id)).ok, false);
  assert.equal(fs.readFileSync(abs, "utf8"), "newer");
  assert.equal(await f.versions.head(), head);
});

test("revocation, a changed approval or a replaced file during the queue prevents dispatch", async t => {
  for (const change of ["device", "approval", "file", "identity", "link", "folder", "head"]) await t.test(change, async child => {
    const f = await fixture(child);
    const id = await f.queue();
    const work = change === "head" ? undefined : f.revision.apply(id);
    if (change === "device") f.devices.revokeDevice(f.owner.id);
    if (change === "approval") f.facts.current!.newText = "changed";
    if (change === "file") fs.writeFileSync(abs, "newer");
    if (change === "identity") {
      fs.renameSync(abs, abs + ".old");
      fs.writeFileSync(abs, original, { mode: 0o600 });
    }
    if (change === "link") fs.linkSync(abs, abs + ".link");
    if (change === "folder") {
      fs.renameSync(join(workspace, "notes"), join(workspace, "elsewhere"));
      fs.symlinkSync("elsewhere", join(workspace, "notes"));
    }
    if (change === "head") assert.ok(await f.versions.commit("Other change", { paths: ["untouched.txt"] }));
    assert.equal(await (work ?? f.revision.apply(id)), "failed");
    assert.equal(readRunFile(id)?.status, "failed");
    assert.equal(f.annotations()[0]?.returnReason, "failed");
    assert.equal(fs.readFileSync(abs, "utf8"), change === "file" ? "newer" : original);
    assert.equal(fs.readFileSync(other, "utf8"), "untouched");
    assert.equal(f.reader().get(f.command.documentId)?.version, f.version);
  });
});

test("ambiguous, missing, binary, oversized and malformed selections make no run", async t => {
  const cases = ["α(2) α(2)", "other", "α(2)", "α(2)\0", "α(2)" + "x".repeat(4096)].map(value => Buffer.from(value));
  cases.push(Buffer.from([0xff, ...Buffer.from(original)]));
  for (const [i, bytes] of cases.entries()) await t.test(String(i), async child => {
    const f = await fixture(child, bytes);
    assert.equal((await f.revision.documents.revise(f.command)).ok, false);
    assert.deepEqual(fs.readFileSync(abs), bytes);
    assert.deepEqual(f.annotations(), []);
    assert.equal(f.events.lastId(), 1);
    assert.deepEqual(readRunLog(), []);
  });
});

test("lost commit results stay unresolved across restart, with no repeated edit or inferred undo", async t => {
  const f = await fixture(t);
  const id = await f.queue();
  const commit = Versions.prototype.commit;
  const calls = t.mock.method(Versions.prototype, "commit", async function(this: InstanceType<typeof Versions>, ...args: Parameters<typeof commit>) {
    await commit.apply(this, args);
    throw new Error("Lost result");
  });
  assert.equal(await f.revision.apply(id), "uncertain");
  assert.equal(fs.readFileSync(abs, "utf8"), result);
  assert.equal(readRunFile(id)?.status, "lost");
  const revised = await f.versions.head();
  assert.notEqual(revised, f.version);
  assert.equal(f.annotations()[0]?.state, "submitted");
  const reopened = await f.restart();
  assert.equal(reopened.unresolved(), true);
  assert.equal((await reopened.documents.revise(f.command)).ok, false);
  assert.equal((await reopened.documents.undo({ type: "document.undo", documentId: f.command.documentId, runId: id })).ok, false);
  assert.equal(await reopened.apply(id), "refused");
  assert.equal(await f.versions.head(), revised);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(readRunLog().length, 1);
});

test("missing or conflicting evidence never permits an edit or a replay", async t => {
  for (const item of ["binding", "batch", "run"]) await t.test(item, async child => {
    const f = await fixture(child);
    const id = await f.queue();
    if (item === "binding") fs.unlinkSync(join(state, "revision.json"));
    if (item === "batch") {
      const data = JSON.parse(fs.readFileSync(DOCUMENTS_FILE, "utf8"));
      data.annotations[0].comment = "different";
      fs.writeFileSync(DOCUMENTS_FILE, JSON.stringify(data));
    }
    if (item === "run") fs.unlinkSync(runFilePath(id));
    assert.equal(await f.revision.apply(id), "uncertain");
    assert.equal((await (await f.restart()).documents.revise(f.command)).ok, false);
    assert.equal(fs.readFileSync(abs, "utf8"), original);
    assert.equal(await f.versions.head(), f.version);
  });
});

test("a fault during admission never strands a submitted batch or starts a second run", async t => {
  for (const point of ["submitted", "binding", "recorder", "queued"]) await t.test(point, async child => {
    const f = await fixture(child);
    const submit = DocumentStore.prototype.submit;
    if (point === "submitted") {
      child.mock.method(DocumentStore.prototype, "submit", function(this: InstanceType<typeof DocumentStore>, input: Parameters<typeof submit>[0]) {
        submit.call(this, input);
        throw new Error("Interrupted after submit");
      });
    }
    const write = fs.writeFileSync;
    child.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      const name = String(args[0]);
      if (point === "binding" && name === join(state, "revision.json")) throw new Error("Binding unavailable");
      if (point === "recorder" && name.includes("/runs/") && String(args[1]).includes('"queued"')) throw new Error("Run unavailable");
      return write(...args);
    });
    if (point === "queued") {
      const append = f.events.append.bind(f.events);
      child.mock.method(f.events, "append", (...args: Parameters<typeof append>) => {
        if (args[0] === "run.updated" && "status" in args[1] && args[1].status === "queued") return undefined;
        return append(...args);
      });
    }
    const reply = await f.revision.documents.revise(f.command);
    assert.ok(!reply.ok && reply.status === 500);
    assert.equal(f.annotations().length, 1);
    assert.equal(f.annotations()[0]?.returnReason, "failed");
    assert.equal(f.reader().revisionOf(f.command.documentId), undefined);
    assert.equal((await (await f.restart()).documents.revise(f.command)).ok, false);
    assert.equal(fs.readFileSync(abs, "utf8"), original);
    assert.equal(await f.versions.head(), f.version);
    assert.deepEqual(readRunLog().map(run => [run.id, run.status]), [[f.annotations()[0]?.runId, "failed"]]);
  });
});

test("an interrupted file publication remains visible on restart for either direction", async t => {
  for (const undo of [false, true]) await t.test(String(undo), async child => {
    const f = await fixture(child);
    const id = await f.queue();
    if (undo) assert.equal(await f.revision.apply(id), "done");
    const rename = fs.renameSync;
    let writes = 0;
    child.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      rename(...args);
      if (String(args[1]) === abs) {
        writes++;
        throw new Error("Lost rename result");
      }
    });
    if (undo) {
      const reply = await f.undo(id);
      assert.ok(!reply.ok && reply.status === 500);
    } else {
      assert.equal(await f.revision.apply(id), "uncertain");
    }
    assert.equal(f.revision.unresolved(), true);
    const reopened = await f.restart();
    assert.equal(reopened.unresolved(), true);
    assert.equal(await reopened.apply(id), "refused");
    assert.equal((await reopened.documents.undo({ type: "document.undo", documentId: f.command.documentId, runId: id })).ok, false);
    assert.equal(writes, 1);
    assert.equal(fs.readFileSync(abs, "utf8"), undo ? original : result);
  });
});

test("losing either post-commit store update cannot report a successful edit or undo", async t => {
  for (const undo of [false, true]) await t.test(String(undo), async child => {
    const f = await fixture(child);
    const id = await f.queue();
    if (undo) assert.equal(await f.revision.apply(id), "done");
    const record = DocumentStore.prototype.recordVersion;
    const writes = child.mock.method(DocumentStore.prototype, "recordVersion", function(this: InstanceType<typeof DocumentStore>, input: Parameters<typeof record>[0]) {
      record.call(this, input);
      throw new Error("Lost store result");
    });
    if (undo) {
      const reply = await f.undo(id);
      assert.ok(!reply.ok && reply.status === 500);
    } else {
      assert.equal(await f.revision.apply(id), "uncertain");
      assert.equal(readRunFile(id)?.status, "lost");
    }
    assert.equal((await f.restart()).unresolved(), true);
    assert.equal(writes.mock.callCount(), 1);
    assert.equal(fs.readFileSync(abs, "utf8"), undo ? original : result);
  });
});
