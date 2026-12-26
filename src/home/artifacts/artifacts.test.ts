import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { captureArtifacts, openArtifacts, restoreArtifacts, type ArtifactSelection, type SealedReader } from "./index.ts";

function scratch(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifacts-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

const snapshotId = "snapshot_23";
const sourceId = "seal-4";
const botId = "editor";
const original = "bots/editor/notes/draft.md";
const moved = "bots/editor/notes/book.md";
const trash = ".trash/book.md";
const upload = "inbox/2026-12-23/image.png";
const table = "notes/table.csv";
const image = Buffer.from([0, 255, 0, 193, 128, 65]);

test("a clean offline reader recovers moved and undone versions, pending annotations, trash and untracked files", async (t) => {
  const dir = scratch(t);
  const source = path.join(dir, "source");
  const workspace = path.join(source, "workspace");
  const gitDir = path.join(source, "versions.git");
  const file = path.join(source, "documents.json");
  const events = new EventLog(path.join(source, "events.jsonl"));
  const store = new DocumentStore({ file, events });
  const history = new Versions({ workspace, gitDir });
  const local = (name: string) => path.join(workspace, name);
  for (const name of [original, trash, upload, table]) fs.mkdirSync(path.dirname(local(name)), { recursive: true });
  const root = await history.init();
  fs.writeFileSync(local(upload), image);
  fs.writeFileSync(local(original), "草稿\r\n");
  const first = await history.commit("Deliver");
  assert.ok(first);
  const doc = store.deliver({ path: original, version: first.version, title: "草稿", kind: "markdown", botId });
  fs.renameSync(local(original), local(moved));
  store.move(original, moved);
  const move = await history.commit("Move");
  assert.ok(move);

  const runId = "s2d8kp";
  const target = { kind: "passage" as const, quote: "草稿", prefix: "", suffix: "\r\n" };
  store.submit({ documentId: doc.id, version: first.version, runId, annotations: [{ target, comment: "Revise" }] });
  fs.writeFileSync(local(moved), "定稿\n");
  const second = await history.commit("Revise");
  assert.ok(second);
  store.recordVersion({ paths: [moved], version: second.version, reason: "revised", runId });
  store.finishRevision(runId, "done");

  await history.restore(move.version, [moved]);
  const undo = await history.commit("Undo");
  assert.ok(undo);
  store.recordVersion({ paths: [moved], version: undo.version, reason: "undone", undoes: runId });
  store.returnUndone(runId);
  store.submit({ documentId: doc.id, version: undo.version, runId: "k7m2qa", annotations: [{ target, comment: "Pending" }] });
  fs.renameSync(local(moved), local(trash));
  store.move(moved, trash);
  fs.writeFileSync(local(trash), "未提交\n");
  fs.writeFileSync(local(table), "a,b\n");
  assert.equal(await history.show(undo.version, upload), undefined);
  const parents = [];
  for (const version of [undo.version, second.version, move.version, first.version, root]) {
    parents.push({ version, parent: (await history.parent(version)) ?? null });
  }
  const revisions = [];
  const expected: Buffer[] = [];
  for (const commit of [undo, second, first]) {
    const name = commit === first ? original : moved;
    revisions.push({ documentId: doc.id, version: commit.version, path: name });
    const bytes = await history.show(commit.version, name);
    assert.ok(bytes);
    expected.push(bytes);
  }
  const selection: ArtifactSelection = {
    snapshotId, sourceId, ...readDocumentFile(file), parents, revisions,
    files: [{ id: "picture", path: upload, botId }, { id: "table", path: table }],
    attachments: [
      { messageId: "sent", index: 0, botId, file: { path: original, documentId: doc.id, version: first.version } },
      { messageId: "received", index: 0, botId, file: { path: upload, kind: "image" } },
    ],
  };
  const before = structuredClone(selection);
  const originals = [file, path.join(gitDir, "index"), local(trash), local(upload), local(table)];
  const inputs = originals.map((name) => fs.readFileSync(name));
  const archive = await captureArtifacts(selection, {
    identity: async () => sourceId,
    parent: async (version) => (await history.parent(version)) ?? null,
    show: async (documentId, version, name) => {
      assert.equal(documentId, doc.id);
      return history.show(version, name);
    },
    current: async (name) => fs.readFileSync(local(name)),
  });
  assert.deepEqual(selection, before);
  assert.equal(archive.sha256, digest(archive.bytes));
  const destination = path.join(dir, "restore");
  restoreArtifacts(archive.bytes, archive.sha256, destination);
  assert.deepEqual(originals.map((name) => fs.readFileSync(name)), inputs);
  assert.equal(await history.head(), undo.version);
  fs.rmSync(source, { recursive: true });

  const inspector = fileURLToPath(new URL("./fixtures/inspect.ts", import.meta.url));
  const output = execFileSync(process.execPath, [inspector, destination, archive.sha256], {
    cwd: dir, env: { PATH: "" }, encoding: "utf8",
  });
  const { manifest, data } = JSON.parse(output);
  const reference = (bytes: Buffer) => ({ sha256: digest(bytes), size: bytes.length });
  const current = reference(inputs[2]!);
  assert.deepEqual(manifest, {
    ...before, format: 1,
    documents: before.documents.map((entry) => ({ ...entry, current })),
    revisions: revisions.map((entry, i) => ({ ...entry, blob: reference(expected[i]!) })),
    files: before.files.map((entry, i) => ({ ...entry, blob: reference(inputs[i + 3]!) })),
  });
  assert.equal(manifest.annotations[0]?.state, "submitted");
  assert.equal(manifest.annotations[1]?.version, first.version);
  assert.deepEqual(data, [...inputs.slice(2), ...expected].map((bytes) => bytes.toString("base64")));
  assert.equal(fs.statSync(destination).mode & 0o777, 0o400);
  assert.deepEqual(fs.readdirSync(dir), ["restore"]);
});

const version = "a".repeat(40);
const documentId = "f2a5dk";
const at = "2026-12-23T11:00:00Z";
const selection: ArtifactSelection = {
  snapshotId, sourceId,
  documents: [{
    document: { id: documentId, botId, version, path: moved, kind: "markdown", title: "Book", createdAt: at, updatedAt: at },
    versions: [{ version, at, reason: "delivered" }],
  }],
  annotations: [{
    id: "x8a99a", documentId, version, runId: "q9s2aw", target: { kind: "document" }, comment: "Still pending",
    state: "submitted", createdAt: at, updatedAt: at,
  }],
  parents: [{ version, parent: null }],
  revisions: [{ documentId, version, path: original }],
  files: [{ id: "picture", botId, path: upload }],
  attachments: [{ messageId: "sent", index: 0, botId, file: { path: original, documentId, version } }],
};

const reader: SealedReader = {
  identity: async () => sourceId,
  parent: async () => null,
  show: async () => Buffer.from("draft"),
  current: async (name) => name === upload ? image : Buffer.from("draft"),
};

test("capture refuses a changed seal, a missing version or file and an inconsistent parent without disclosing source text", async () => {
  const changed = structuredClone(selection);
  await assert.rejects(captureArtifacts(changed, {
    ...reader,
    current: async () => {
      changed.documents[0]!.document.title = "changed";
      return image;
    },
  }), { message: "invalid artifact source" });
  let identity = sourceId;
  for (const overrides of [
    { identity: async () => "changed" },
    { parent: async () => "f".repeat(40) },
    { show: async () => undefined },
    { current: async () => undefined },
    { current: async () => { throw new Error("private contents"); } },
    { identity: async () => identity, show: async () => { identity = "changed"; return image; } },
  ]) {
    await assert.rejects(captureArtifacts(selection, { ...reader, ...overrides }), { message: "invalid artifact source" });
  }
});

test("malformed associations and ambiguous or unsafe paths fail before any source read", async () => {
  const entry = selection.documents[0]!;
  const revision = selection.revisions[0]!;
  const attachment = selection.attachments[0]!;
  const annotation = selection.annotations[0]!;
  const file = selection.files[0]!;
  const other = "b".repeat(40);
  let reads = 0;
  const source = { ...reader, identity: async () => { reads++; return sourceId; } };
  const invalid: unknown[] = [
    { snapshotId: " " },
    { documents: [entry, entry] },
    { documents: [{ ...entry, document: { ...entry.document, version: other } }] },
    { documents: [{ ...entry, versions: [{ version, at, reason: "undone", undoes: "h2nm6a" }] }] },
    { documents: [{ ...entry, versions: [...entry.versions, ...entry.versions] }] },
    { annotations: [annotation, annotation] },
    { annotations: [{ ...annotation, target: { kind: "document", ignored: "private" } }] },
    { annotations: [{ ...annotation, version: other }] },
    { annotations: [{ ...annotation, documentId: "b44fn3" }] },
    { parents: [] },
    { parents: [{ version, parent: version }] },
    { parents: [{ version, parent: null }, { version: other, parent: null }] },
    { revisions: [] },
    { revisions: [revision, revision] },
    { revisions: [{ ...revision, version: other }] },
    { revisions: [{ ...revision, path: "notes/../doc.md" }] },
    { attachments: [attachment, attachment] },
    { attachments: [{ ...attachment, botId: "other" }] },
    { attachments: [{ ...attachment, file: { path: moved, documentId, version } }] },
    { attachments: [{ ...attachment, file: { path: original, documentId, version: other } }] },
    { attachments: [{ ...attachment, file: { path: original } }] },
    { files: [file, { ...file, path: table }] },
    { files: [file, { ...file, id: "two" }] },
    { files: [{ ...file, path: moved.toUpperCase() }] },
    { files: [{ ...file, path: moved + "/nested.txt" }] },
    { files: [{ ...file, path: "notes/é.md" }, { id: "two", path: "notes/e\u0301.md" }] },
  ];
  for (const name of ["", "/abs.md", "../a.md", "a//b.md", "a\\b.md", "a\0b.md", "C:/book.md", "name./test.md",
    ".GIT/HEAD", "credentials.txt", "ALFRED.md", "skills/tool/SKILL.md", "devices.json", "claude/cache.jsonl", ".env", "private.pem", "hooks/run.sh"]) {
    invalid.push({ files: [{ ...file, path: name }] });
  }
  for (const change of invalid) {
    await assert.rejects(captureArtifacts(Object.assign({}, selection, change), source), { message: "invalid artifact source" });
  }
  assert.equal(reads, 0);
});

test("the same commit and identical bytes keep two owners, documents and attachment slots distinct", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const entry = selection.documents[0]!;
  const other = { ...entry.document, id: "k99sjw", path: "notes/book.md" };
  delete other.botId;
  const revision = { documentId: other.id, version, path: other.path };
  const input = {
    ...selection,
    documents: [...selection.documents, { document: other, versions: entry.versions }],
    revisions: [...selection.revisions, revision],
    attachments: [...selection.attachments, { messageId: "default", index: 0, file: revision }],
  };
  const { bytes, sha256 } = await captureArtifacts(input, reader);
  restoreArtifacts(bytes, sha256, destination);
  const { manifest } = openArtifacts(destination, sha256);
  assert.deepEqual(manifest.documents.map((doc) => doc.document), [entry.document, other]);
  assert.deepEqual(manifest.attachments, input.attachments);
  assert.deepEqual(manifest.revisions[0]?.blob, manifest.revisions[1]?.blob);
  const mismatched = { ...revision, documentId };
  input.attachments[1] = { messageId: "default", index: 0, file: mismatched };
  await assert.rejects(captureArtifacts(input, reader), { message: "invalid artifact source" });
});

test("the entire manifest and exact deduplicated blob set must verify before publication", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  const newline = bytes.indexOf(10);
  const manifest = JSON.parse(bytes.subarray(0, newline).toString());
  const data = bytes.subarray(newline + 1);
  assert.deepEqual(data, Buffer.concat([Buffer.from("draft"), image]));
  const badHeader = (changes: object) => Buffer.concat([Buffer.from(JSON.stringify({ ...manifest, ...changes }) + "\n"), data]);
  const corrupt = Buffer.from(bytes);
  corrupt[corrupt.length - 1] = 4;
  const title = badHeader({ snapshotId: "different" });
  assert.throws(() => restoreArtifacts(title, sha256, destination), { message: "invalid artifact archive" });
  for (const invalid of [
    corrupt, bytes.subarray(0, -1), Buffer.concat([bytes, image]), badHeader({ format: 2 }),
    badHeader({ extra: "not supported" }), badHeader({ revisions: [] }),
    badHeader({ files: [{ ...manifest.files[0], path: "../private" }] }),
    badHeader({ revisions: [{ ...manifest.revisions[0], blob: { ...manifest.documents[0].current, size: 0 } }] }),
    Buffer.from('{"format":1,"private":"not closed'),
    Buffer.concat([Buffer.from('{"format":0,'), bytes.subarray(1)]),
  ]) {
    assert.throws(() => restoreArtifacts(invalid, digest(invalid), destination), { message: "invalid artifact archive" });
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test("a partial write is never readable, retries preserve the original file and every read verifies it", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  let visible = true;
  const failure = t.mock.method(fs, "fsyncSync", () => {
    visible = fs.existsSync(destination);
    throw new Error("private failure");
  });
  assert.throws(() => restoreArtifacts(bytes, sha256, destination), { message: "artifact store unavailable" });
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(visible, false);
  failure.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), []);
  restoreArtifacts(bytes, sha256, destination);
  const ino = fs.statSync(destination).ino;
  const writes = t.mock.method(fs, "fsyncSync", () => { throw new Error("out of space"); });
  restoreArtifacts(bytes, sha256, destination);
  assert.equal(writes.mock.callCount(), 0);
  writes.mock.restore();
  assert.equal(fs.statSync(destination).ino, ino);
  const other = await captureArtifacts({ ...selection, snapshotId: "another" }, reader);
  assert.throws(() => restoreArtifacts(other.bytes, other.sha256, destination), { message: "artifact store unavailable" });
  assert.deepEqual(fs.readFileSync(destination), bytes);
  const { read } = openArtifacts(destination, sha256);
  const id = digest(image);
  read(id).fill(7);
  assert.deepEqual(read(id), image);
  assert.throws(() => read("private"), { message: "artifact store unavailable" });
  fs.unlinkSync(destination);
  fs.writeFileSync(destination, other.bytes, { mode: 0o400 });
  assert.throws(() => read(id), { message: "artifact store unavailable" });
  assert.throws(() => openArtifacts(destination, sha256), { message: "artifact store unavailable" });
});

test("refuse non-private destinations, links and occupied names even with matching bytes", async (t) => {
  const dir = scratch(t);
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  const existing = path.join(dir, "occupied");
  const alias = path.join(dir, "alias");
  const linked = path.join(dir, "linked");
  fs.writeFileSync(existing, bytes, { mode: 0o400 });
  fs.symlinkSync(existing, alias);
  fs.linkSync(existing, linked);
  const linkDir = path.join(dir, "folder");
  fs.symlinkSync(dir, linkDir);
  for (const target of [dir, existing, alias, linked, path.join(linkDir, "copy"), "relative"]) {
    assert.throws(() => restoreArtifacts(bytes, sha256, target), { message: "artifact store unavailable" });
    assert.throws(() => openArtifacts(target, sha256), { message: "artifact store unavailable" });
  }
  assert.deepEqual(fs.readFileSync(existing), bytes);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["alias", "folder", "linked", "occupied"]);
});

function crashAfterLink(destination: string, bytes: Buffer, sha256: string) {
  const script = fileURLToPath(new URL("./fixtures/crash.ts", import.meta.url));
  const result = spawnSync(process.execPath, [script, destination, sha256], {
    cwd: path.dirname(destination), env: { PATH: "" }, input: bytes,
  });
  assert.equal(result.status, 37, result.stderr.toString());
  assert.equal(fs.statSync(destination).nlink, 2);
  assert.deepEqual(fs.readFileSync(destination), bytes);
}

test("a retry completes publication after a process dies between link and cleanup", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  crashAfterLink(destination, bytes, sha256);
  const before = fs.statSync(destination);
  assert.throws(() => openArtifacts(destination, sha256), { message: "artifact store unavailable" });
  const other = await captureArtifacts({ ...selection, snapshotId: "other" }, reader);
  assert.throws(() => restoreArtifacts(other.bytes, other.sha256, destination), { message: "artifact store unavailable" });
  const unrelated = path.join(dir, "unrelated");
  fs.linkSync(destination, unrelated);
  assert.throws(() => restoreArtifacts(bytes, sha256, destination), { message: "artifact store unavailable" });
  assert.equal(fs.statSync(unrelated).nlink, 3);
  fs.unlinkSync(unrelated);
  restoreArtifacts(bytes, sha256, destination);
  const after = fs.statSync(destination);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mode & 0o7777, 0o400);
  assert.equal(after.nlink, 1);
  assert.deepEqual(fs.readdirSync(dir), ["store"]);
  assert.deepEqual(openArtifacts(destination, sha256).read(digest(image)), image);
});

test("recovery requires the precise staging inode and leaves all unrelated files alone", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  crashAfterLink(destination, bytes, sha256);
  const folder = fs.readdirSync(dir).find((name) => name.startsWith(".artifact-"));
  assert.ok(folder);
  const stage = path.join(dir, folder, "data");
  const unrelated = path.join(dir, "other");
  fs.renameSync(stage, unrelated);
  fs.writeFileSync(stage, bytes, { mode: 0o400 });
  const otherInode = fs.statSync(stage).ino;
  assert.throws(() => restoreArtifacts(bytes, sha256, destination), { message: "artifact store unavailable" });
  assert.equal(fs.statSync(stage).ino, otherInode);
  assert.equal(fs.statSync(unrelated).nlink, 2);
  assert.deepEqual(fs.readFileSync(destination), bytes);
});

test("failed staging cleans up without publishing a file", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  const failure = t.mock.method(fs, "renameSync", () => { throw new Error("failed staging"); });
  assert.throws(() => restoreArtifacts(bytes, sha256, destination), { message: "artifact store unavailable" });
  assert.equal(failure.mock.callCount(), 1);
  failure.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a paused publisher accepts a completed retry and leaves a reused staging name alone", async (t) => {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  const link = fs.linkSync;
  let stage = "";
  const hook = t.mock.method(fs, "linkSync", (source: string, target: string) => {
    link(source, target);
    if (target !== destination) return;
    stage = source;
    restoreArtifacts(bytes, sha256, destination);
    fs.mkdirSync(path.dirname(stage), { mode: 0o700, recursive: true });
    fs.writeFileSync(stage, "other file", { mode: 0o400, flag: "wx" });
  });
  restoreArtifacts(bytes, sha256, destination);
  hook.mock.restore();
  assert.equal(fs.readFileSync(stage, "utf8"), "other file");
  assert.equal(fs.statSync(destination).nlink, 1);
  assert.deepEqual(fs.readFileSync(destination), bytes);
});

async function compete(t: TestContext, ids: string[]) {
  const dir = scratch(t);
  const destination = path.join(dir, "store");
  const start = new Int32Array(new SharedArrayBuffer(4));
  const workers = [];
  const snapshots = [];
  for (const id of ids) {
    const snapshot = await captureArtifacts({ ...selection, snapshotId: id }, reader);
    snapshots.push(snapshot);
    const worker = new Worker(new URL("./fixtures/publish.ts", import.meta.url), { workerData: { start, snapshot, destination } });
    t.after(async () => { await worker.terminate(); });
    workers.push(worker);
    assert.deepEqual(await once(worker, "message"), ["ready"]);
  }
  const results = workers.map((worker) => once(worker, "message"));
  const exits = workers.map((worker) => once(worker, "exit"));
  Atomics.store(start, 0, 1);
  Atomics.notify(start, 0);
  const outcomes = (await Promise.all(results)).flat();
  assert.deepEqual(await Promise.all(exits), [[0], [0]]);
  assert.ok(outcomes.includes("published"));
  const winner = snapshots[outcomes.indexOf("published")]!;
  assert.deepEqual(fs.readFileSync(destination), winner.bytes);
  assert.deepEqual(fs.readdirSync(dir), ["store"]);
  return outcomes.sort();
}

test("two workers competing for one name leave only the complete winning snapshot", async (t) => {
  assert.deepEqual(await compete(t, ["one", "two"]), ["artifact store unavailable", "published"]);
});

test("concurrent retries of the same snapshot succeed together", async (t) => {
  assert.deepEqual(await compete(t, ["same", "same"]), ["published", "published"]);
});
