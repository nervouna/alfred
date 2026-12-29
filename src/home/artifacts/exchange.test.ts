import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { documentCommands } from "../../documents/commands.ts";
import { deliverDocument } from "../../documents/register.ts";
import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { refuse, refuseArchive } from "./fixtures/refuse.ts";
import { captureArtifacts, openArtifacts, restoreArtifacts, type ArtifactSelection, type SealedReader } from "./index.ts";

const essay = "essay.md";
const notes = "notes.md";
const other = "other.md";
const runId = "s2d8kp";

async function exchange(t: TestContext, kind: "primary" | "collateral" | "delivery") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-exchange-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const workspace = path.join(source, "workspace");
  const file = path.join(source, "documents.json");
  const versions = new Versions({ workspace, gitDir: path.join(source, "versions.git") });
  const store = new DocumentStore({ file, events: new EventLog(path.join(source, "events.jsonl")) });
  const local = (name: string) => path.join(workspace, name);
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(local(essay), "Essay\n");
  fs.writeFileSync(local(notes), "Notes\r\n");
  if (kind === "primary") fs.writeFileSync(local(other), "Revised essay\n");
  if (kind === "collateral") fs.writeFileSync(local(other), "Other\n");
  const first = await versions.init();
  const original = new Map<string, string>();
  async function deliver(name: string, id: string) {
    const abs = local(name);
    const result = await deliverDocument({ store, versions }, { path: name, abs, size: fs.statSync(abs).size, runId: id });
    assert.ok(result);
    original.set(result.documentId, name);
    return result;
  }
  const primary = await deliver(essay, "k7m2qa");
  const secondary = await deliver(notes, "k7m2qa");
  let incoming = kind === "delivery" ? undefined : await deliver(other, "k7m2qa");
  const [annotation] = store.submit({ ...primary, runId, annotations: [{ target: { kind: "document" }, comment: "Revise" }] });
  assert.ok(annotation);
  store.reply(annotation.id, runId, "Updated");
  fs.writeFileSync(local(essay), "Revised essay\n");
  fs.writeFileSync(local(notes), "Revised notes\r\n");
  if (kind === "collateral") fs.writeFileSync(local(other), "Revised notes\r\n");
  const edit = await versions.commit("Revise");
  assert.ok(edit);
  store.recordVersion({ paths: [essay], version: edit.version, reason: "revised", runId });
  store.recordVersion({ paths: edit.files, version: edit.version, reason: "changed", runId });
  store.finishRevision(runId, "done");

  function move(from: string, to: string) {
    fs.renameSync(local(from), local(to));
    assert.equal(store.move(from, to).length, 1);
  }
  const exchanged = kind === "primary" ? essay : notes;
  if (kind === "delivery") {
    fs.mkdirSync(local(".trash"));
    move(notes, ".trash/notes.md");
    fs.writeFileSync(local(notes), "Revised notes\r\n");
    incoming = await deliver(notes, "t4w9xr");
    assert.equal(incoming.version, edit.version);
  } else {
    move(exchanged, "temporary.md");
    move(other, exchanged);
    move("temporary.md", other);
  }
  assert.ok(incoming);
  assert.equal(store.byPath(exchanged)?.id, incoming.documentId);
  assert.equal(await versions.commit("Exchange"), undefined);
  assert.equal(store.get(primary.documentId)?.version, edit.version);
  const commands = documentCommands({ reviseDocument: () => assert.fail() }, { store, versions });
  assert.ok(commands.undo);
  const result = await commands.undo({ type: "document.undo", documentId: primary.documentId, runId });
  assert.ok(result.ok);
  const undo = await versions.head();
  assert.ok(undo);
  assert.deepEqual(await versions.changedFiles(undo), edit.files);
  assert.equal(result.body.document.version, kind === "primary" ? edit.version : undo);
  assert.equal(store.get(incoming.documentId)?.version, undo);
  if (kind !== "delivery") assert.equal(store.get(secondary.documentId)?.version, undo);
  assert.equal(store.annotation(annotation.id)?.returnReason, "undone");
  assert.equal(store.annotation(annotation.id)?.reply, "Updated");
  const commits = [undo, edit.version, first];
  if (kind === "primary") {
    fs.writeFileSync(local(other), "Later essay\n");
    const later = await versions.commit("After undo");
    assert.ok(later);
    store.recordVersion({ paths: later.files, version: later.version, reason: "changed", runId: "c3r7vz" });
    commits.unshift(later.version);
  }
  const selection: ArtifactSelection = {
    snapshotId: "exchange", sourceId: "project", ...readDocumentFile(file), files: [], attachments: [],
    parents: commits.map((version, index) => ({ version, parent: commits[index + 1] ?? null })),
    revisions: [],
  };
  const current = new Map<string, Buffer>();
  const history = new Map<string, Buffer>();
  for (const { document, versions: items } of selection.documents) {
    current.set(document.id, fs.readFileSync(local(document.path)));
    for (const { version } of items) {
      const name = version === first || version === edit.version ? original.get(document.id)! : document.path;
      selection.revisions.push({ documentId: document.id, version, path: name });
      const data = await versions.show(version, name);
      assert.ok(data);
      history.set(document.id + version, data);
    }
  }
  const reader: SealedReader = {
    identity: async () => selection.sourceId,
    parent: async (version) => (await versions.parent(version)) ?? null,
    current: async (name) => fs.readFileSync(local(name)),
    show: async (_, version, name) => versions.show(version, name),
  };
  return { dir, source, selection, reader, undo, first, revision: edit.version, incoming, primary, current, history };
}

for (const kind of ["primary", "collateral", "delivery"] as const) {
  test("undo retains the original revision paths and the actual recipients after a " + kind + " exchange", async (t) => {
    const { dir, source, selection, reader, undo, first, revision, incoming, primary, current, history } = await exchange(t, kind);
    const restored = [];
    for (const reverse of [false, true]) {
      const input = structuredClone(selection);
      if (reverse) {
        input.documents.reverse();
        input.revisions.reverse();
      }
      const expected = structuredClone(input);
      const { bytes, sha256 } = await captureArtifacts(input, reader);
      const destination = path.join(dir, "store-" + reverse);
      restoreArtifacts(bytes, sha256, destination);
      const reject = (change: (value: ArtifactSelection) => void) => refuse(input, reader, bytes, destination, change);
      const recipient = incoming.documentId;
      await reject(({ revisions }) => {
        revisions.find((entry) => entry.version === undo && entry.documentId === recipient)!.path = "elsewhere.md";
      });
      if (kind === "delivery") {
        await reject(({ documents }) => {
          documents.find((entry) => entry.document.id === recipient)!.versions.at(-1)!.runId = runId;
        });
        await reject(({ documents }) => {
          delete documents.find((entry) => entry.document.id === recipient)!.versions.at(-1)!.runId;
        });
      } else {
        await reject(({ documents, revisions }) => {
          documents.find((entry) => entry.document.id === recipient)!.document.botId = "editor";
          revisions.find((entry) => entry.version === first && entry.documentId === recipient)!.path = "bots/editor/other.md";
        });
        await reject(({ revisions }) => {
          const name = kind === "primary" ? essay : notes;
          revisions.find((entry) => entry.version === revision && entry.path === name)!.path = "elsewhere.md";
        });
      }
      if (kind === "primary") {
        await reject(({ parents }) => {
          const later = parents[0]!.version;
          parents[0] = { version: undo, parent: later };
          parents[1] = { version: later, parent: revision };
        });
        await reject((value) => {
          value.documents = value.documents.filter(({ document }) => document.id !== recipient);
          value.revisions = value.revisions.filter((entry) => entry.documentId !== recipient);
        });
        await reject(({ annotations }) => { annotations[0]!.documentId = recipient; });
        assert.equal(expected.annotations[0]!.documentId, primary.documentId);
      }
      const wrong = history.get(recipient + incoming.version)!;
      await assert.rejects(captureArtifacts(input, {
        ...reader,
        show: async (id, version, name) => {
          if (id === recipient && version === undo) return wrong;
          return reader.show(id, version, name);
        },
      }), { message: "invalid artifact source" });
      refuseArchive(bytes, destination, ({ revisions }) => {
        const restored = revisions.find((entry) => entry.version === undo && entry.documentId === recipient)!;
        restored.blob = revisions.find((entry) => entry.version === incoming.version && entry.documentId === recipient)!.blob;
      });
      assert.deepEqual(input, expected);
      restored.push({ destination, sha256, expected });
    }
    fs.rmSync(source, { recursive: true });
    for (const { destination, sha256, expected } of restored) {
      const { manifest, read } = openArtifacts(destination, sha256);
      assert.deepEqual(manifest.annotations, expected.annotations);
      assert.deepEqual(manifest.parents, expected.parents);
      assert.deepEqual(manifest.documents.map(({ document, versions }) => ({ document, versions })), expected.documents);
      assert.deepEqual(manifest.revisions.map(({ documentId, version, path }) => ({ documentId, version, path })), expected.revisions);
      for (const entry of manifest.documents) assert.deepEqual(read(entry.current.sha256), current.get(entry.document.id));
      for (const entry of manifest.revisions) assert.deepEqual(read(entry.blob.sha256), history.get(entry.documentId + entry.version));
    }
  });
}
