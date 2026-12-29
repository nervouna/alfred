import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { documentCommands } from "../../documents/commands.ts";
import { deliverDocument } from "../../documents/register.ts";
import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { refuse } from "./fixtures/refuse.ts";
import { captureArtifacts, openArtifacts, restoreArtifacts, type ArtifactManifest, type ArtifactSelection, type SealedReader } from "./index.ts";

const runId = "s2d8kp";
const delivery = "t4w9xr";
const botId = "editor";
const essay = "bots/editor/essay.md";
const notes = "bots/editor/notes.md";

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function lateDelivery(t: TestContext, intervening?: "unrelated" | "interim") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "late-delivery-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const file = path.join(source, "documents.json");
  const workspace = path.join(source, "workspace");
  const gitDir = path.join(source, "versions.git");
  const store = new DocumentStore({ file, events: new EventLog(path.join(source, "events.jsonl")) });
  const versions = new Versions({ workspace, gitDir });
  const local = (name: string) => path.join(workspace, name);
  fs.mkdirSync(path.dirname(local(essay)), { recursive: true });
  fs.writeFileSync(local(essay), "Essay\n");
  fs.writeFileSync(local(notes), "Notes\r\n");
  const root = await versions.init();
  async function deliver(name: string, id: string) {
    const abs = local(name);
    const result = await deliverDocument({ store, versions }, { path: name, abs, size: fs.statSync(abs).size, runId: id, botId });
    assert.ok(result);
    return result;
  }
  const primary = await deliver(essay, "k7m2qa");
  assert.equal(primary.version, root);
  store.submit({ ...primary, runId, annotations: [{ target: { kind: "document" }, comment: "Revise both" }] });
  fs.writeFileSync(local(essay), "Revised essay\n");
  fs.writeFileSync(local(notes), "Revised notes\r\n");
  const revision = await versions.commit("Revise both");
  assert.ok(revision);
  assert.deepEqual(revision.files, [essay, notes]);
  store.recordVersion({ paths: [essay], version: revision.version, reason: "revised", runId });
  store.recordVersion({ paths: revision.files, version: revision.version, reason: "changed", runId });
  store.finishRevision(runId, "done");
  assert.equal(store.byPath(notes), undefined);
  const commits = [revision.version, root];
  async function editFile(name: string, text: string, id: string) {
    fs.writeFileSync(local(name), text);
    const edit = await versions.commit("Edit " + name);
    assert.ok(edit);
    assert.deepEqual(edit.files, [name]);
    store.recordVersion({ paths: edit.files, version: edit.version, reason: "changed", runId: id });
    commits.unshift(edit.version);
  }
  if (intervening === "unrelated") await editFile("bots/editor/other.md", "Unrelated\n", "q9s2aw");
  if (intervening === "interim") await editFile(notes, "Notes\r\n", "q9s2aw");
  const secondary = await deliver(notes, delivery);
  assert.equal(secondary.version, commits[0]);
  if (intervening === "interim") await editFile(notes, "Revised notes\r\n", "c3r7vz");
  const commands = documentCommands({ reviseDocument: () => assert.fail() }, { store, versions });
  assert.ok(commands.undo);
  const result = await commands.undo({ type: "document.undo", documentId: primary.documentId, runId });
  assert.ok(result.ok);
  const head = result.body.document.version;
  commits.unshift(head);
  const stored = readDocumentFile(file);
  const input: ArtifactSelection = {
    ...stored, snapshotId: "late", sourceId: "project", files: [], attachments: [],
    parents: commits.map((version, i) => ({ version, parent: commits[i + 1] ?? null })),
    revisions: [],
  };
  for (const { document, versions: history } of stored.documents) {
    for (const { version } of history) {
      input.revisions.push({ documentId: document.id, version, path: document.path });
    }
  }
  const reader: SealedReader = {
    identity: async () => input.sourceId,
    parent: async (version) => (await versions.parent(version)) ?? null,
    show: async (id, version, name) => {
      assert.ok(input.revisions.some((item) => item.documentId === id && item.version === version && item.path === name));
      return versions.show(version, name);
    },
    current: async (name) => fs.readFileSync(local(name)),
  };
  const snapshot = () => [file, path.join(gitDir, "index"), local(notes), local(essay)].map((name) => fs.readFileSync(name));
  return { dir, source, versions, stored, head, revision, root, secondary, input, reader, snapshot };
}

test("a later run can first deliver a tracked collateral file at the primary revision before undo", async (t) => {
  const { dir, source, versions, stored, head, revision, root, secondary, input, reader, snapshot } = await lateDelivery(t);
  assert.equal(secondary.version, revision.version);
  assert.deepEqual(stored.documents[0]!.versions.map((v) => [v.version, v.reason, v.runId, v.undoes]), [
    [head, "undone", undefined, runId], [revision.version, "delivered", delivery, undefined],
  ]);
  const original = snapshot();
  const before = structuredClone(input);
  const { bytes, sha256 } = await captureArtifacts(input, reader);
  const destination = path.join(dir, "restore");
  const reject = (change: (value: ArtifactSelection) => void) => refuse(input, reader, bytes, destination, change);
  await reject(({ documents }) => { documents[0]!.versions[1]!.runId = runId; });
  await reject(({ documents }) => { delete documents[0]!.versions[1]!.runId; });
  await reject(({ documents }) => {
    const initial = documents[0]!.versions[1]!;
    initial.reason = "changed";
    initial.runId = runId;
  });
  await reject(({ revisions }) => { revisions[1]!.path = "bots/editor/other.md"; });
  await reject(({ documents, revisions }) => {
    delete documents[0]!.document.botId;
    documents[0]!.document.path = "notes.md";
    revisions[0]!.path = "notes.md";
    revisions[1]!.path = "notes.md";
  });
  await reject(({ documents, revisions }) => {
    documents[0]!.versions[1]!.version = root;
    revisions[1]!.version = root;
  });
  await reject((value) => {
    value.documents.pop();
    value.revisions.splice(2);
    value.annotations = [];
  });
  await assert.rejects(captureArtifacts(input, {
    ...reader,
    show: async (id, version, name) => {
      if (id === secondary.documentId && version === head) return Buffer.from("Revised notes\r\n");
      return reader.show(id, version, name);
    },
  }), { message: "invalid artifact source" });
  const newline = bytes.indexOf(10);
  const unchanged: ArtifactManifest = JSON.parse(bytes.subarray(0, newline).toString());
  unchanged.revisions[0]!.blob = unchanged.revisions[1]!.blob;
  const forged = Buffer.concat([Buffer.from(JSON.stringify(unchanged)), bytes.subarray(newline)]);
  assert.throws(() => restoreArtifacts(forged, digest(forged), destination), { message: "invalid artifact archive" });
  assert.equal(fs.existsSync(destination), false);
  restoreArtifacts(bytes, sha256, destination);
  assert.deepEqual(input, before);
  assert.deepEqual(snapshot(), original);
  assert.equal(await versions.head(), head);
  fs.rmSync(source, { recursive: true });

  const { manifest, read } = openArtifacts(destination, sha256);
  const expected = ["Notes\r\n", "Revised notes\r\n", "Essay\n", "Revised essay\n", "Essay\n"];
  function reference(text: string) {
    const data = Buffer.from(text);
    assert.deepEqual(read(digest(data)), data);
    return { sha256: digest(data), size: data.length };
  }
  assert.deepEqual(manifest, {
    ...before, format: 1,
    documents: before.documents.map((entry, i) => ({ ...entry, current: reference(original[i + 2]!.toString()) })),
    revisions: before.revisions.map((entry, i) => ({ ...entry, blob: reference(expected[i]!) })),
  });
});

for (const intervening of ["unrelated", "interim"] as const) {
  test(`a collateral file first delivered after an ${intervening} edit keeps the primary undo in either document order`, async (t) => {
    const { dir, source, versions, head, revision, root, secondary, input, reader, snapshot } = await lateDelivery(t, intervening);
    assert.notEqual(secondary.version, revision.version);
    assert.equal(await versions.parent(secondary.version), revision.version);
    assert.deepEqual(await versions.changedFiles(head), [essay, notes]);
    const original = snapshot();
    const restored = [];
    for (const primaryFirst of [false, true]) {
      const selected = structuredClone(input);
      if (primaryFirst) selected.documents.reverse();
      const before = structuredClone(selected);
      const { bytes, sha256 } = await captureArtifacts(selected, reader);
      const destination = path.join(dir, primaryFirst ? "primary" : "collateral");
      const reject = (change: (value: ArtifactSelection) => void) => refuse(selected, reader, bytes, destination, change);
      const index = primaryFirst ? 1 : 0;
      await reject(({ documents }) => { documents[index]!.versions[0]!.undoes = delivery; });
      await reject(({ documents, revisions }) => {
        documents[index]!.versions.at(-1)!.version = root;
        revisions.find((item) => item.version === secondary.version)!.version = root;
      });
      await reject(({ documents, parents, revisions }) => {
        parents.unshift({ version: later, parent: head });
        documents[index]!.document.version = later;
        documents[index]!.versions[0]!.version = later;
        revisions[0]!.version = later;
      });
      await reject(({ revisions }) => { revisions[0]!.path = "bots/editor/other.md"; });
      await reject(({ documents, revisions }) => {
        const doc = documents[index]!.document;
        doc.botId = "writer";
        doc.path = "bots/writer/notes.md";
        for (const item of revisions) {
          if (item.documentId === doc.id) item.path = doc.path;
        }
      });
      await reject((value) => {
        value.documents[1 - index]!.versions[1]!.reason = "changed";
        value.annotations = [];
      });
      restoreArtifacts(bytes, sha256, destination);
      assert.deepEqual(selected, before);
      restored.push({ destination, sha256, before });
    }
    assert.deepEqual(snapshot(), original);
    assert.equal(await versions.head(), head);
    fs.rmSync(source, { recursive: true });
    const expected = ["Notes\r\n", "Revised notes\r\n"];
    if (intervening === "interim") expected.push("Notes\r\n");
    expected.push("Essay\n", "Revised essay\n", "Essay\n");
    for (const { destination, sha256, before } of restored) {
      const { manifest, read } = openArtifacts(destination, sha256);
      function reference(text: string) {
        const data = Buffer.from(text);
        assert.deepEqual(read(digest(data)), data);
        return { sha256: digest(data), size: data.length };
      }
      assert.deepEqual(manifest, {
        ...before, format: 1,
        documents: before.documents.map((entry) => ({ ...entry, current: reference(entry.document.path === notes ? "Notes\r\n" : "Essay\n") })),
        revisions: before.revisions.map((entry, i) => ({ ...entry, blob: reference(expected[i]!) })),
      });
    }
  });
}

const later = "a".repeat(40);
const undo = "b".repeat(40);
const revised = "c".repeat(40);
const edit = "d".repeat(40);
const first = "e".repeat(40);
const at = "2026-12-23T11:00:00Z";
const documentId = "f2a5dk";
const chain = [later, undo, revised, edit, first];
const selection: ArtifactSelection = {
  snapshotId: "moved", sourceId: "fixture",
  documents: [{
    document: { id: documentId, botId, version: later, path: ".trash/essay.md", title: "Essay", kind: "markdown", createdAt: at, updatedAt: at },
    versions: [
      { version: later, at, reason: "changed" },
      { version: undo, at, reason: "undone", undoes: runId },
      { version: revised, at, reason: "revised", runId },
      { version: edit, at, reason: "changed" },
      { version: first, at, reason: "delivered", runId: delivery },
    ],
  }],
  annotations: [{
    id: "x8a99a", documentId, version: first, runId, target: { kind: "document" }, comment: "Revise",
    state: "returned", returnReason: "undone", createdAt: at, updatedAt: at,
  }],
  parents: chain.map((version, i) => ({ version, parent: chain[i + 1] ?? null })),
  revisions: chain.map((version) => ({ documentId, version, path: version === later ? "notes/moved.md" : essay })),
  files: [{ id: "upload", path: "inbox/scan.png", botId }],
  attachments: [{ messageId: "received", index: 0, botId, file: { path: "inbox/scan.png", kind: "image" } }],
};
const reader: SealedReader = {
  identity: async () => selection.sourceId,
  parent: async (version) => chain[chain.indexOf(version) + 1] ?? null,
  show: async (_, version) => Buffer.from(version === undo ? edit : version),
  current: async (name) => Buffer.from(name),
};

test("a bot's initial delivery must be in its exact home even after later moves and trash", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-home-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { bytes, sha256 } = await captureArtifacts(selection, reader);
  const destination = path.join(dir, "store");
  for (const name of ["notes/essay.md", "inbox/essay.md", ".trash/essay.md", "BOTS/editor/essay.md", "bots/editorial/essay.md"]) {
    await refuse(selection, reader, bytes, destination, ({ revisions }) => { revisions.at(-1)!.path = name; });
  }
  restoreArtifacts(bytes, sha256, destination);
  const { manifest } = openArtifacts(destination, sha256);
  assert.deepEqual(manifest.attachments, selection.attachments);
  assert.equal(manifest.documents[0]!.document.path, ".trash/essay.md");
  assert.equal(manifest.revisions[0]!.path, "notes/moved.md");
});

for (const [name, version] of [["revision", revised], ["undo", undo], ["later version", later]] as const) {
  test(`an undone revision cannot use an annotation submitted on the ${name}`, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-annotation-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { bytes } = await captureArtifacts(selection, reader);
    await refuse(selection, reader, bytes, path.join(dir, "store"), ({ annotations }) => { annotations[0]!.version = version; });
  });
}

test("an undone batch belongs to one earlier version and one recorded undo", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-batch-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = structuredClone(selection);
  input.annotations.push({ ...input.annotations[0]!, id: "p5t9bc" });
  const { bytes } = await captureArtifacts(input, reader);
  const destination = path.join(dir, "store");
  await refuse(input, reader, bytes, destination, ({ annotations }) => { annotations[1]!.version = edit; });
  await refuse(input, reader, bytes, destination, ({ annotations }) => { annotations[1]!.returnReason = "unanswered"; });
  await refuse(input, reader, bytes, destination, ({ annotations }) => { annotations[1]!.runId = "s3f8f9"; });
});

function annotatedHistory() {
  const input = structuredClone(selection);
  input.documents[0]!.versions.splice(1, 1);
  input.revisions.splice(1, 1);
  input.parents.splice(1, 1);
  input.parents[0]!.parent = revised;
  const other = { ...input.documents[0]!.document, id: "k99sjw", path: notes, version: first };
  input.documents.push({ document: other, versions: [{ version: first, at, reason: "delivered", runId: delivery }] });
  input.revisions.push({ documentId: other.id, version: first, path: notes });
  input.annotations[0]!.returnReason = "unanswered";
  const source = {
    ...reader,
    parent: async (version: string) => input.parents.find((entry) => entry.version === version)!.parent,
  };
  return { input, source, other };
}

test("a batch without an undo still targets its own document before the revision", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-revision-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const reversed of [false, true]) {
    const { input, source, other } = annotatedHistory();
    if (reversed) input.documents.reverse();
    const { bytes } = await captureArtifacts(input, source);
    const reject = (change: (value: ArtifactSelection) => void) => refuse(input, source, bytes, path.join(dir, "store"), change);
    for (const version of [revised, later]) {
      await reject(({ annotations }) => { annotations[0]!.version = version; });
    }
    await reject(({ annotations }) => { annotations[0]!.documentId = other.id; });
    await reject(({ annotations }) => {
      annotations.push({ ...annotations[0]!, id: "p5t9bc", version: edit });
    });
  }
});

test("batches without edits keep one target per run, independently of repeated deliveries", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-no-edit-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { input, source, other } = annotatedHistory();
  const annotation = input.annotations[0]!;
  input.annotations.push(
    { ...annotation, id: "p5t9bc", version: later, runId: "s3f8f9", returnReason: "failed" },
    { ...annotation, id: "h2nm6a", version: later, runId: "s3f8f9", returnReason: "failed" },
    { ...annotation, id: "m94wv7", documentId: other.id, runId: "c3r7vz", returnReason: "stopped" },
  );
  const { bytes, sha256 } = await captureArtifacts(input, source);
  const destination = path.join(dir, "store");
  await refuse(input, source, bytes, destination, ({ annotations }) => { annotations[2]!.version = edit; });
  await refuse(input, source, bytes, destination, ({ annotations }) => {
    annotations[1]!.version = first;
    annotations[2]!.version = first;
    annotations[2]!.documentId = other.id;
  });
  restoreArtifacts(bytes, sha256, destination);
  assert.deepEqual(openArtifacts(destination, sha256).manifest.annotations, input.annotations);
});
