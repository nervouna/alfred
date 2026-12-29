import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { inspectContinuity } from "./inspect.ts";
import {
  ContinuityStore, type ContinuityContext, type ContinuityEntry, type ContinuityRecord,
  type ContinuityScope, type ContinuitySource,
} from "./store.ts";

const name = "core.sqlite";
const invalid = { name: "Error", message: "Invalid frozen continuity" };
const atlas = { principalId: "alex", conversationId: "maps", projectId: "atlas", botId: "alfred" };
const editor = { ...atlas, botId: "editor" };
const terms = "  Check the cafe\u0301 names.\r\n请保留原文。\n";
const amendment = "Check addresses too.";

function record(
  scope: ContinuityScope, id: string, actor: ContinuitySource["actor"], entry: ContinuityEntry,
  via: ContinuitySource["via"] = "message",
): ContinuityRecord {
  const actorId = { owner: scope.principalId, assistant: scope.botId, core: "core" }[actor];
  const source = { id, actor, actorId, at: "2026-01-02T00:00:00Z", via, portable: true as const };
  return { scope, source, entry };
}

function originals() {
  function propose(scope: ContinuityScope, id: string, previousId: string | null, text = terms) {
    return record(scope, id, "assistant", { kind: "proposal", text, agreementId: "names", previousId });
  }
  function accept(scope: ContinuityScope, actor: "owner" | "assistant", proposalId: string, text = terms) {
    const entry = { kind: "assent", text: "I accept.", proposalId, terms: text } as const;
    return record(scope, proposalId + "-" + actor, actor, entry, "assent");
  }
  function withdraw(scope: ContinuityScope, actor: "owner" | "assistant", proposalId: string) {
    const entry = { kind: "withdrawal", text: "Withdraw.", proposalId } as const;
    return record(scope, "stop-" + proposalId, actor, entry, "withdrawal");
  }
  return [
    record(atlas, "request", "owner", { kind: "request", text: terms }),
    record(editor, "other", "owner", { kind: "request", text: terms }),
    record(atlas, "first", "assistant", { kind: "observation", text: "One sign." }),
    record(atlas, "second", "assistant", { kind: "observation", text: "One sign." }),
    record(editor, "third", "assistant", { kind: "observation", text: "One sign." }),
    record(atlas, "guess", "assistant", { kind: "assumption", text: "One place.", aboutId: "first" }),
    record(atlas, "fix", "owner", { kind: "correction", text: "Two places.", aboutId: "second" }),
    record(atlas, "lesson", "assistant", { kind: "lesson", text: "Check both doors.", aboutId: "fix" }),
    record(atlas, "check", "core", { kind: "verified", text: "Checked both." }, "verification"),
    record(atlas, "print", "assistant", { kind: "decision", text: "Print?" }),
    record(atlas, "proof", "assistant", { kind: "decision", text: "Print?" }),
    record(atlas, "answer", "owner", { kind: "resolution", text: "Yes.", decisionId: "proof" }),
    record(atlas, "rule", "owner", { kind: "instruction", text: "Label routes." }, "selection"),
    record(atlas, "note", "owner", { kind: "memory", text: "Routes are numbered." }, "selection"),
    propose(atlas, "v1", null), propose(editor, "other-v1", null),
    accept(atlas, "assistant", "v1"), accept(editor, "owner", "other-v1"),
    accept(atlas, "owner", "v1"), accept(editor, "assistant", "other-v1"),
    propose(atlas, "v2", "v1", amendment), accept(atlas, "owner", "v2", amendment),
    withdraw(atlas, "assistant", "v2"),
    propose(atlas, "v3", "stop-v2", amendment), accept(atlas, "owner", "v3", amendment),
    accept(atlas, "assistant", "v3", amendment), withdraw(atlas, "owner", "v3"),
    propose(atlas, "v4", "stop-v3"), withdraw(editor, "assistant", "other-v1"),
  ];
}

function scratch(t: TestContext, reset?: (root: string) => void) {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "inspect-continuity-")));
  t.after(() => {
    reset?.(root);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function write(t: TestContext, records = originals()) {
  const source = join(scratch(t), name);
  const db = new DatabaseSync(source);
  const contexts = new Map<string, ContinuityContext>();
  try {
    const store = new ContinuityStore(db);
    for (const { scope, source, entry } of records) {
      store.record(scope, source, entry);
      contexts.set(source.id, store.context(scope));
    }
  } finally {
    db.close();
  }
  return { source, records, contexts };
}

function digest(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function pin(records: ContinuityRecord[]) {
  const groups = new Map<string, [number, ContinuityRecord][]>();
  for (const [index, record] of records.entries()) {
    const key = JSON.stringify(record.scope);
    const rows = groups.get(key) ?? [];
    rows.push([index + 1, record]);
    groups.set(key, rows);
  }
  return Array.from(groups.values(), rows => ({
    scope: rows[0]![1].scope, entries: rows.length, recordsSha256: digest(JSON.stringify(rows)),
  }));
}

function member(file: string) {
  const bytes = fs.readFileSync(file);
  return { length: bytes.length, sha256: digest(bytes) };
}

function restore(t: TestContext, written: ReturnType<typeof write>, change?: (db: DatabaseSync) => void) {
  const root = scratch(t, path => fs.chmodSync(join(path, "selection"), 0o700));
  const directory = join(root, "selection");
  fs.mkdirSync(directory);
  const file = join(directory, name);
  fs.copyFileSync(written.source, file);
  if (change) {
    const db = new DatabaseSync(file);
    try {
      change(db);
    } finally {
      db.close();
    }
  }
  const manifest = { version: 1, files: { [name]: member(file) }, projects: pin(written.records) };
  fs.chmodSync(file, 0o400);
  fs.chmodSync(directory, 0o500);
  function unchanged() {
    assert.deepEqual(fs.readdirSync(directory), [name]);
    assert.deepEqual(member(file), manifest.files[name]);
  }
  return { root, directory, file, manifest, unchanged };
}

function readAlone(snapshot: ReturnType<typeof restore>, expected?: ReturnType<typeof inspectContinuity>) {
  const { root, manifest } = snapshot;
  for (const file of [
    "src/agent/secret.ts", "src/api/schema.ts", "src/home/continuity/records.ts", "src/home/continuity/inspect.ts",
    "src/home/core-recovery/calls.ts", "src/home/core-recovery/selection.ts", "src/home/core-recovery/paired.ts",
    "src/home/journal/inspect.ts", "src/home/journal/database.ts", "src/home/journal/records.ts",
    "src/home/models/history.ts", "src/home/print/files.ts", "node_modules/zod",
  ]) {
    fs.cpSync(new URL("../../../" + file, import.meta.url), join(root, file), { recursive: true });
  }
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { Server, Socket } from "node:net";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    for (const permission of ["fs.write", "child", "worker"]) assert.equal(process.permission.has(permission), false);
    let effects = 0;
    function denied() {
      effects++;
      assert.fail("Unexpected side effect");
    }
    globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = denied;
    globalThis.setImmediate = globalThis.setInterval = globalThis.setTimeout = denied;
    const { inspectContinuity } = await import("./src/home/continuity/inspect.ts");
    const { manifest, output } = JSON.parse(readFileSync(0, "utf8"));
    const inspect = () => inspectContinuity(process.cwd() + "/selection", manifest);
    for (let i = 0; i < 2; i++) {
      if (output) assert.equal(JSON.stringify(inspect()), output);
      else assert.throws(inspect, { message: "Invalid frozen continuity" });
    }
    assert.equal(effects, 0);
  `], {
    cwd: root, env: { HOME: root }, timeout: 30_000, encoding: "utf8",
    input: JSON.stringify({ manifest, output: JSON.stringify(expected) }),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
  snapshot.unchanged();
}

test("a cold read preserves the originals and every writer projection across interleaved bot homes", t => {
  const written = write(t);
  const snapshot = restore(t, written);
  const { directory, manifest } = snapshot;
  assert.deepEqual(member(written.source), manifest.files[name]);
  const result = inspectContinuity(directory, manifest);
  const projects = [atlas, editor].map(scope => {
    const records = written.records.filter(record => record.scope === scope);
    const history = records.map((record, index) => ({
      position: index + 1, record, context: written.contexts.get(record.source.id),
    }));
    return { scope, history };
  });
  assert.deepEqual(result, { projects });
  function at(id: string) {
    const entry = result.projects.flatMap(project => project.history).find(item => item.record.source.id === id);
    assert.ok(entry);
    return entry.context;
  }
  assert.deepEqual(at("request").evidence, []);
  assert.deepEqual(at("proof").pending.map(d => d.source.id), ["print", "proof"]);
  assert.deepEqual(at("answer").pending.map(d => d.source.id), ["print"]);
  assert.equal(at("v1").proposals[0]?.assistant, undefined);
  assert.deepEqual(at("v1-assistant").agreements, []);
  assert.equal(at("v1-owner").agreements[0]?.text, terms);
  const pending = at("v2-owner");
  assert.equal(pending.agreements[0]?.source.id, "v1");
  assert.equal(pending.proposals[0]?.owner?.id, "v2-owner");
  assert.equal(pending.proposals[0]?.assistant, undefined);
  assert.equal(at("stop-v2").agreements[0]?.source.id, "v1");
  assert.deepEqual(at("stop-v2").proposals, []);
  assert.equal(at("v3-assistant").agreements[0]?.source.id, "v3");
  assert.equal(at("other-v1-assistant").agreements[0]?.assistant.actorId, "editor");
  for (const id of ["stop-v3", "stop-other-v1"]) {
    assert.deepEqual(at(id).agreements, []);
    assert.deepEqual(at(id).proposals, []);
  }
  assert.equal(at("v4").proposals[0]?.source.id, "v4");
  assert.deepEqual(at("v4").agreements, []);
  assert.deepEqual(inspectContinuity(directory, manifest), result);
  readAlone(snapshot, result);
});

test("each identity in a scope separates projects even within the same bot home", t => {
  const scopes = [
    atlas, { ...atlas, principalId: "other" }, { ...atlas, conversationId: "other" }, { ...atlas, projectId: "other" },
  ];
  const records = scopes.map((scope, index) => record(scope, "sign-" + index, "assistant", {
    kind: "observation", text: "One sign.",
  }));
  records.push(record(atlas, "fix", "owner", { kind: "correction", text: "Two signs.", aboutId: "sign-0" }));
  const written = write(t, records);
  const { directory, manifest } = restore(t, written);
  const result = inspectContinuity(directory, manifest);
  assert.deepEqual(result.projects.map(project => project.scope), scopes);
  for (const [index, { history }] of result.projects.entries()) {
    assert.deepEqual(history[0]?.record, records[index]);
    assert.equal(history.length, index === 0 ? 2 : 1);
  }
  for (const index of [1, 2, 3]) {
    const changed = structuredClone(records);
    const fix = changed.at(-1)!;
    assert.ok(fix.entry.kind === "correction");
    fix.entry.aboutId = "sign-" + index;
    const snapshot = restore(t, { ...written, records: changed }, db => {
      db.prepare("UPDATE continuity_events SET record=? WHERE id='fix'").run(JSON.stringify(fix));
    });
    assert.throws(() => inspectContinuity(snapshot.directory, snapshot.manifest), invalid);
  }
});

test("a closed selection pins every scope, project order, entry count and record commitment", t => {
  const { directory, manifest, unchanged } = restore(t, write(t));
  const first = manifest.projects[0]!;
  const second = manifest.projects[1]!;
  const file = manifest.files[name];
  for (const wrong of [
    undefined, {}, { ...manifest, version: 2 }, { ...manifest, extra: "PRIVATE" },
    { ...manifest, files: {} }, { ...manifest, files: { ...manifest.files, "extra.sqlite": file } },
    { ...manifest, files: { [name]: { ...file, length: file.length + 1 } } },
    { ...manifest, files: { [name]: { ...file, sha256: "0".repeat(64) } } },
  ]) assert.throws(() => inspectContinuity(directory, wrong), invalid);
  for (const projects of [
    [], [first], [second, first], [first, first], [first, second, second],
    [{ ...first, entries: first.entries - 1 }, second], [{ ...first, recordsSha256: undefined }, second],
    [{ ...first, recordsSha256: second.recordsSha256 }, second], Array(33).fill(first),
  ]) assert.throws(() => inspectContinuity(directory, { ...manifest, projects }), invalid);
  for (const field of Object.keys(atlas)) {
    const scope = { ...atlas, [field]: "other" };
    const projects = [{ ...first, scope }, second];
    assert.throws(() => inspectContinuity(directory, { ...manifest, projects }), invalid);
  }
  unchanged();
});

test("repinning the file cannot reassign equal words, hide a withdrawal or exchange events", t => {
  const written = write(t);
  for (const sql of [
    "UPDATE continuity_events SET record=json_set(record,'$.entry.aboutId','first') WHERE id='fix'",
    "UPDATE continuity_events SET record=json_set(record,'$.entry.decisionId','print') WHERE id='answer'",
    "UPDATE continuity_events SET record=json_set(record,'$.entry.text','PRIVATE') WHERE id='request'",
    "UPDATE continuity_events SET id='new',record=json_set(record,'$.source.id','new') WHERE id='first'",
    "UPDATE continuity_events SET rowid=-rowid WHERE rowid IN (1,2); UPDATE continuity_events SET rowid=3+rowid WHERE rowid<0",
    "UPDATE continuity_events SET rowid=-rowid WHERE rowid IN (4,5); UPDATE continuity_events SET rowid=9+rowid WHERE rowid<0",
    "UPDATE continuity_events SET position=-position WHERE id IN ('first','second'); UPDATE continuity_events SET position=5+position WHERE position<0",
    "DELETE FROM continuity_events WHERE id='stop-v3'",
    "UPDATE continuity_events SET scope=(SELECT scope FROM continuity_projects WHERE rowid=2),position=100 WHERE id='fix'",
  ]) {
    const snapshot = restore(t, written, db => db.exec(sql));
    assert.throws(() => inspectContinuity(snapshot.directory, snapshot.manifest), invalid, sql);
    snapshot.unchanged();
  }
  const lost = restore(t, written, db => {
    db.exec("DELETE FROM continuity_events WHERE id='stop-other-v1'; UPDATE continuity_projects SET entries=entries-1 WHERE rowid=2");
  });
  assert.throws(() => inspectContinuity(lost.directory, lost.manifest), invalid);
  lost.manifest.projects[1]!.entries--;
  assert.throws(() => inspectContinuity(lost.directory, lost.manifest), invalid);
  readAlone(lost);
});

test("even matching pins cannot replace Project validation or cross a project boundary", t => {
  const written = write(t);
  function reject(id: string, change: (record: ContinuityRecord) => void) {
    const records = structuredClone(written.records);
    const value = records.find(record => record.source.id === id)!;
    change(value);
    const { directory, manifest } = restore(t, { ...written, records }, db => {
      db.prepare("UPDATE continuity_events SET record=? WHERE id=?").run(JSON.stringify(value), id);
    });
    assert.throws(() => inspectContinuity(directory, manifest), invalid);
  }
  reject("fix", value => { value.entry = { kind: "correction", text: "Two places.", aboutId: "third" }; });
  reject("fix", value => { value.scope = editor; });
  reject("v1-owner", value => { value.source.via = "message"; });
  reject("v1-owner", value => { value.source.actorId = "other"; });
  reject("v1-assistant", value => {
    assert.ok(value.entry.kind === "assent");
    value.entry.terms = terms.normalize();
  });
  reject("rule", value => { value.source.via = "message"; });
  reject("request", value => { value.entry.text = "Bearer PRIVATE"; });
});

test("schema drift, inconsistent indexes, noncanonical bytes and oversized history fail as a unit", t => {
  const written = write(t);
  for (const sql of [
    "PRAGMA application_id=1", "PRAGMA user_version=1", "PRAGMA journal_mode=WAL",
    "CREATE TABLE extra (id TEXT) STRICT", "ALTER TABLE continuity_projects ADD COLUMN other TEXT",
    "CREATE INDEX extra ON continuity_events(position)", "UPDATE continuity_schema SET version=2",
    "INSERT INTO continuity_schema VALUES (2)", "UPDATE continuity_projects SET entries=entries-1",
    "UPDATE continuity_projects SET scope=scope || ' ' WHERE rowid=1",
    "UPDATE continuity_events SET rowid=100 WHERE rowid=1", "UPDATE continuity_events SET position=100 WHERE rowid=1",
    "UPDATE continuity_events SET id=id || char(0) || 'PRIVATE' WHERE rowid=1",
    "UPDATE continuity_events SET record=record || ' ' WHERE rowid=1",
    "UPDATE continuity_events SET record=record || CAST(x'FF' AS TEXT) WHERE rowid=1",
    "UPDATE continuity_events SET record='PRIVATE' WHERE rowid=1",
  ]) {
    const snapshot = restore(t, written, db => db.exec(sql));
    assert.throws(() => inspectContinuity(snapshot.directory, snapshot.manifest), invalid, sql);
    snapshot.unchanged();
  }
  const large = record(atlas, "large", "assistant", { kind: "observation", text: "x".repeat(110_000) });
  const requests = Array.from({ length: 80 }, (_, i) => record(atlas, "r" + i, "owner", { kind: "request", text: terms }));
  const expanded = restore(t, write(t, [large, ...requests]));
  assert.throws(() => inspectContinuity(expanded.directory, expanded.manifest), invalid);
  large.entry.text = "x".repeat(128 * 1024);
  const oversized = restore(t, write(t, [large]));
  assert.throws(() => inspectContinuity(oversized.directory, oversized.manifest), invalid);
});

test("an interrupted, shared or writable copy is never opened as a closed selection", t => {
  const written = write(t);
  const { root, directory, file, manifest } = restore(t, written);
  const inspect = () => inspectContinuity(directory, manifest);
  for (const suffix of ["-journal", "-wal", "-shm", ".partial"]) {
    const dirty = restore(t, written);
    fs.chmodSync(dirty.directory, 0o700);
    fs.writeFileSync(dirty.file + suffix, "PRIVATE");
    fs.chmodSync(dirty.directory, 0o500);
    assert.throws(() => inspectContinuity(dirty.directory, manifest), invalid);
    assert.equal(fs.readFileSync(dirty.file + suffix, "utf8"), "PRIVATE");
  }
  const alias = join(root, "alias");
  fs.symlinkSync(directory, alias);
  assert.throws(() => inspectContinuity(alias, manifest), invalid);
  fs.chmodSync(directory, 0o700);
  assert.throws(inspect, invalid);
  fs.chmodSync(directory, 0o500);
  for (const mode of [0o600, 0o440]) {
    fs.chmodSync(file, mode);
    assert.throws(inspect, invalid);
  }
  fs.chmodSync(file, 0o600);
  fs.appendFileSync(file, "PRIVATE");
  fs.chmodSync(file, 0o400);
  manifest.files[name] = member(file);
  assert.throws(inspect, invalid);
  const shared = restore(t, written);
  fs.linkSync(shared.file, join(root, "shared"));
  assert.throws(() => inspectContinuity(shared.directory, shared.manifest), invalid);
  const partial = restore(t, written);
  fs.chmodSync(partial.file, 0o600);
  fs.truncateSync(partial.file, partial.manifest.files[name].length - 1);
  fs.chmodSync(partial.file, 0o400);
  partial.manifest.files[name] = member(partial.file);
  assert.throws(() => inspectContinuity(partial.directory, partial.manifest), invalid);
});

test("a different caller selection at publication invalidates the entire read", t => {
  const { directory, manifest, unchanged } = restore(t, write(t));
  const prepare = DatabaseSync.prototype.prepare;
  let changed = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!changed && sql.includes("FROM continuity_events")) {
      changed = true;
      const project = manifest.projects[0]!;
      project.scope = { ...project.scope, projectId: "other" };
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => inspectContinuity(directory, manifest), invalid);
  assert.equal(changed, true);
  unchanged();
});

test("a byte-identical replacement during inspection invalidates even the projects already read", t => {
  const { root, directory, file, manifest, unchanged } = restore(t, write(t));
  const prepare = DatabaseSync.prototype.prepare;
  let replaced = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!replaced && sql.includes("FROM continuity_events")) {
      replaced = true;
      fs.chmodSync(directory, 0o700);
      fs.renameSync(file, join(root, "old"));
      fs.copyFileSync(join(root, "old"), file);
      fs.chmodSync(file, 0o400);
      fs.chmodSync(directory, 0o500);
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => inspectContinuity(directory, manifest), invalid);
  assert.equal(replaced, true);
  unchanged();
});
