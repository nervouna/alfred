import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { documentCommands } from "../../documents/commands.ts";
import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { captureArtifacts, openArtifacts, restoreArtifacts, type ArtifactSelection, type SealedReader } from "./index.ts";

const runId = "s2d8kp";
const editRun = "t4w9xr";
const returnRun = "c3r7vz";

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function project(t: TestContext, commitReturn: boolean) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-undo-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const workspace = path.join(source, "workspace");
  const gitDir = path.join(source, "versions.git");
  const file = path.join(source, "documents.json");
  const store = new DocumentStore({ file, events: new EventLog(path.join(source, "events.jsonl")) });
  const versions = new Versions({ workspace, gitDir });
  const local = (name: string) => path.join(workspace, name);
  const root = await versions.init();
  fs.writeFileSync(local("essay.md"), "Essay\n");
  fs.writeFileSync(local("notes.md"), "Notes\r\n");
  const first = await versions.commit("Deliver");
  assert.ok(first);
  const essay = store.deliver({ path: "essay.md", title: "Essay", kind: "markdown", version: first.version });
  const notes = store.deliver({ path: "notes.md", title: "Notes", kind: "markdown", version: first.version });
  store.submit({
    documentId: essay.id, version: first.version, runId,
    annotations: [{ target: { kind: "document" }, comment: "Revise both" }],
  });
  fs.writeFileSync(local(essay.path), "Revised essay\n");
  fs.writeFileSync(local(notes.path), "Revised notes\r\n");
  const revision = await versions.commit("Revise both");
  assert.ok(revision);
  store.recordVersion({ paths: [essay.path], version: revision.version, reason: "revised", runId });
  store.recordVersion({ paths: revision.files, version: revision.version, reason: "changed", runId });
  store.finishRevision(runId, "done");

  const commits = [revision.version, first.version, root];
  async function commitNotes(id: string) {
    const commit = await versions.commit("Edit notes");
    assert.ok(commit);
    store.recordVersion({ paths: commit.files, version: commit.version, reason: "changed", runId: id });
    commits.unshift(commit.version);
  }
  fs.writeFileSync(local(notes.path), "Interim\n");
  await commitNotes(editRun);
  fs.writeFileSync(local(notes.path), "Revised notes\r\n");
  if (commitReturn) await commitNotes(returnRun);

  const commands = documentCommands({ reviseDocument: () => assert.fail() }, { versions, store });
  assert.ok(commands.undo);
  const result = await commands.undo({ type: "document.undo", documentId: essay.id, runId });
  assert.ok(result.ok);
  const head = result.body.document.version;
  commits.unshift(head);
  const stored = readDocumentFile(file);
  const [secondary, primary] = stored.documents;
  assert.ok(secondary && primary);
  assert.equal(secondary.document.id, notes.id);
  assert.equal(primary.document.id, essay.id);
  assert.deepEqual(secondary.versions.map((v) => v.version), commits.slice(0, -1));
  assert.deepEqual(primary.versions.map((v) => v.version), [head, revision.version, first.version]);
  const selection: ArtifactSelection = {
    snapshotId: "undo", sourceId: "project", ...stored, files: [], attachments: [],
    parents: commits.map((version, i) => ({ version, parent: commits[i + 1] ?? null })),
    revisions: [],
  };
  for (const { document, versions: history } of stored.documents) {
    for (const { version } of history) {
      selection.revisions.push({ documentId: document.id, version, path: document.path });
    }
  }
  const reader: SealedReader = {
    identity: async () => "project",
    parent: async (version) => (await versions.parent(version)) ?? null,
    show: async (_, version, name) => versions.show(version, name),
    current: async (name) => fs.readFileSync(local(name)),
  };
  const inputs = [file, path.join(gitDir, "index"), local(notes.path), local(essay.path)];
  const snapshot = () => inputs.map((name) => fs.readFileSync(name));
  return { dir, source, versions, head, selection, reader, snapshot };
}

for (const commitReturn of [true, false]) {
  const kind = commitReturn ? "committed" : "uncommitted";
  test(`undo preserves every version after a collateral edit and ${kind} return to the revision bytes`, async (t) => {
    const { dir, source, versions, head, selection, reader, snapshot } = await project(t, commitReturn);
    const before = structuredClone(selection);
    const inputs = snapshot();
    const { bytes, sha256 } = await captureArtifacts(selection, reader);
    const destination = path.join(dir, "store");
    restoreArtifacts(bytes, sha256, destination);
    assert.deepEqual(selection, before);
    assert.deepEqual(snapshot(), inputs);
    assert.equal(await versions.head(), head);
    fs.rmSync(source, { recursive: true });

    const { manifest, read } = openArtifacts(destination, sha256);
    const notes = ["Notes\r\n", "Interim\n", "Revised notes\r\n", "Notes\r\n"];
    if (commitReturn) notes.splice(1, 0, "Revised notes\r\n");
    const expected = [...notes, "Essay\n", "Revised essay\n", "Essay\n"];
    function reference(content: string) {
      const data = Buffer.from(content);
      assert.deepEqual(read(digest(data)), data);
      return { sha256: digest(data), size: data.length };
    }
    assert.deepEqual(manifest, {
      ...before, format: 1,
      documents: before.documents.map((entry, i) => ({ ...entry, current: reference(inputs[i + 2]!.toString()) })),
      revisions: before.revisions.map((entry, i) => ({ ...entry, blob: reference(expected[i]!) })),
    });
  });
}

test("an undo can retain only the collateral document but cannot borrow an unrelated run or version", async (t) => {
  const { selection, reader } = await project(t, true);
  const notes = selection.documents[0]!;
  const subset = {
    ...selection, documents: [notes], annotations: [],
    revisions: selection.revisions.filter((revision) => revision.documentId === notes.document.id),
  };
  async function refuse(change: (input: ArtifactSelection) => void, input = selection) {
    const invalid = structuredClone(input);
    change(invalid);
    let reads = 0;
    const source = { ...reader, identity: async () => { reads++; return "project"; } };
    await assert.rejects(captureArtifacts(invalid, source), { message: "invalid artifact source" });
    assert.equal(reads, 0);
  }
  await refuse(({ documents }) => { documents[0]!.versions[3]!.runId = editRun; });
  await refuse(({ documents }) => { documents[0]!.versions[0]!.undoes = returnRun; });
  await refuse(({ documents }) => { documents[0]!.versions[3]!.reason = "delivered"; }, subset);
  await refuse(({ documents }) => { documents[0]!.versions[3]!.reason = "revised"; }, subset);
  await refuse(({ documents }) => { documents[0]!.document.botId = "editor"; });
  await refuse(({ documents }) => { documents[0]!.versions[1]!.runId = runId; });
  await refuse(({ documents }) => { documents[1]!.versions[1]!.reason = "changed"; });
  await refuse(({ annotations }) => { annotations[0]!.documentId = notes.document.id; });
  await refuse(({ revisions }) => { revisions[3]!.path = "other.md"; }, subset);
  await refuse(({ documents }) => {
    const history = documents[0]!.versions;
    history[0] = { version: history[0]!.version, at: history[0]!.at, reason: "changed", runId };
    history[3] = { version: history[3]!.version, at: history[3]!.at, reason: "undone", undoes: runId };
  }, subset);
  await captureArtifacts(subset, reader);
});

test("a retained parent at the revision path must agree with the undo bytes on capture and restore", async (t) => {
  const { dir, selection, head, reader } = await project(t, true);
  await assert.rejects(captureArtifacts(selection, {
    ...reader,
    show: async (id, version, name) => {
      if (version === head && name === "notes.md") return Buffer.from("Different");
      return reader.show(id, version, name);
    },
  }), { message: "invalid artifact source" });
  const { bytes } = await captureArtifacts(selection, reader);
  const newline = bytes.indexOf(10);
  const manifest = JSON.parse(bytes.subarray(0, newline).toString());
  manifest.revisions[0].blob = manifest.revisions[3].blob;
  const invalid = Buffer.concat([Buffer.from(JSON.stringify(manifest)), bytes.subarray(newline)]);
  const destination = path.join(dir, "invalid");
  assert.throws(() => restoreArtifacts(invalid, digest(invalid), destination), { message: "invalid artifact archive" });
  assert.equal(fs.existsSync(destination), false);
});
