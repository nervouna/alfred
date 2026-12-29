import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { deliverDocument } from "../../documents/register.ts";
import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import { refuse, refuseArchive } from "./fixtures/refuse.ts";
import { captureArtifacts, restoreArtifacts, type ArtifactSelection, type SealedReader } from "./index.ts";

function scratch(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "artifact-identity-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reference(data: Buffer) {
  return { sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
}

const before = Buffer.from("Draft\r\n");
const after = Buffer.from("Final\r\n");

for (const kind of ["file", "directory"]) {
  test("an unchanged delivery after a " + kind + " move shares only the historical bytes", async (t) => {
    const dir = scratch(t);
    const source = path.join(dir, "source");
    const file = path.join(source, "documents.json");
    const workspace = path.join(source, "workspace");
    const gitDir = path.join(source, "versions.git");
    const versions = new Versions({ workspace, gitDir });
    const store = new DocumentStore({ file, events: new EventLog(path.join(source, "events.jsonl")) });
    const root = await versions.init();
    const botId = "editor";
    const original = "bots/editor/notes/essay.md";
    const moved = "bots/editor/archive/essay.md";
    const local = (name: string) => path.join(workspace, name);
    async function deliver(runId: string) {
      const abs = local(original);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, before);
      const result = await deliverDocument({ versions, store }, { path: original, abs, size: before.length, runId, botId });
      assert.ok(result);
      return result;
    }
    const first = await deliver("s2d8kp");
    const from = kind === "file" ? original : path.dirname(original);
    const to = kind === "file" ? moved : path.dirname(moved);
    fs.mkdirSync(path.dirname(local(to)), { recursive: true });
    fs.renameSync(local(from), local(to));
    assert.equal(store.move(from, to)[0]?.id, first.documentId);
    const second = await deliver("k7m2qa");
    assert.notEqual(first.documentId, second.documentId);
    assert.equal(second.version, first.version);
    assert.equal(await versions.head(), first.version);
    assert.equal(store.byPath(original)?.id, second.documentId);
    assert.equal(store.byPath(moved)?.id, first.documentId);
    assert.equal(await versions.show(first.version, moved), undefined);
    fs.writeFileSync(local(original), after);
    const change = await versions.commit("Edit replacement", { paths: [original] });
    assert.ok(change);
    assert.deepEqual(change.files, [original]);
    store.recordVersion({ paths: change.files, version: change.version, reason: "changed", runId: "t4w9xr" });
    const shared = [first, second].map((item) => ({ ...item, path: original }));
    const selection: ArtifactSelection = {
      snapshotId: "move", sourceId: "project", ...readDocumentFile(file), files: [],
      parents: [
        { version: change.version, parent: first.version },
        { version: first.version, parent: root },
        { version: root, parent: null },
      ],
      revisions: [...shared, { documentId: second.documentId, version: change.version, path: original }],
      attachments: shared.map((file, index) => ({ messageId: "sent", index, botId, file })),
    };
    const inputs = [file, path.join(gitDir, "index"), local(moved), local(original)];
    const snapshot = () => inputs.map((name) => fs.readFileSync(name));
    const initial = snapshot();
    const captured = [];
    for (const reverse of [false, true]) {
      const input = structuredClone(selection);
      if (reverse) {
        input.documents.reverse();
        input.revisions.reverse();
      }
      const expected = structuredClone(input);
      const seen: ArtifactSelection["revisions"] = [];
      const reader: SealedReader = {
        identity: async () => input.sourceId,
        parent: async (version) => (await versions.parent(version)) ?? null,
        current: async (name) => {
          assert.ok(name === original || name === moved);
          return fs.readFileSync(local(name));
        },
        show: async (documentId, version, name) => {
          seen.push({ documentId, version, path: name });
          return versions.show(version, name);
        },
      };
      const archive = await captureArtifacts(input, reader);
      assert.deepEqual(seen, expected.revisions);
      assert.deepEqual(input, expected);
      captured.push({ archive, expected });
    }
    assert.deepEqual(snapshot(), initial);
    assert.equal(await versions.head(), change.version);
    fs.rmSync(source, { recursive: true });

    const inspect = fileURLToPath(new URL("./fixtures/inspect.ts", import.meta.url));
    for (const [index, { archive, expected }] of captured.entries()) {
      const destination = path.join(dir, "store-" + index);
      restoreArtifacts(archive.bytes, archive.sha256, destination);
      restoreArtifacts(archive.bytes, archive.sha256, destination);
      const output = execFileSync(process.execPath, [inspect, destination, archive.sha256], { cwd: dir, env: { PATH: "" }, encoding: "utf8" });
      const current: Buffer[] = expected.documents.map(({ document }) => document.id === first.documentId ? before : after);
      const history: Buffer[] = expected.revisions.map(({ version }) => version === change.version ? after : before);
      assert.deepEqual(JSON.parse(output), {
        manifest: {
          ...expected, format: 1,
          documents: expected.documents.map((entry, i) => ({ ...entry, current: reference(current[i]!) })),
          revisions: expected.revisions.map((entry, i) => ({ ...entry, blob: reference(history[i]!) })),
        },
        data: [...current, ...history].map((bytes) => bytes.toString("base64")),
      });
      assert.deepEqual(archive.bytes.subarray(archive.bytes.indexOf(10) + 1), Buffer.concat(current));
    }
  });
}

const first = "a".repeat(40);
const shared = "b".repeat(40);
const at = "2026-12-23T11:00:00Z";
const common = "notes/é.md";
const old = "f2a5dk";
const replacement = "k99sjw";

function sharedSelection(): ArtifactSelection {
  const fields = { version: shared, title: "Essay", kind: "markdown" as const, createdAt: at, updatedAt: at };
  return {
    snapshotId: "shared", sourceId: "project", files: [], annotations: [], attachments: [],
    parents: [{ version: shared, parent: first }, { version: first, parent: null }],
    documents: [
      {
        document: { ...fields, id: old, path: ".trash/essay.md" },
        versions: [{ version: shared, at, reason: "changed", runId: "s2d8kp" }, { version: first, at, reason: "delivered" }],
      },
      {
        document: { ...fields, id: replacement, path: common },
        versions: [{ version: shared, at, reason: "delivered", runId: "t4w9xr" }],
      },
    ],
    revisions: [
      { documentId: old, version: first, path: "essay.md" },
      { documentId: old, version: shared, path: common },
      { documentId: replacement, version: shared, path: common },
    ],
  };
}

test("shared historical files require one exact path, owner and independently read content in either order", async (t) => {
  const dir = scratch(t);
  for (const reverse of [false, true]) {
    const input = sharedSelection();
    if (reverse) {
      input.documents.reverse();
      input.revisions.reverse();
    }
    const source: SealedReader = {
      identity: async () => input.sourceId,
      parent: async (version) => version === first ? null : first,
      current: async (name) => name === common ? before : after,
      show: async (_, version) => version === shared ? before : after,
    };
    const { bytes, sha256 } = await captureArtifacts(input, source);
    const destination = path.join(dir, "store-" + reverse);
    restoreArtifacts(bytes, sha256, destination);
    const reject = (change: (value: ArtifactSelection) => void) => refuse(input, source, bytes, destination, change);
    await reject(({ revisions }) => { revisions.push({ ...revisions[1]! }); });
    await reject(({ revisions }) => { revisions.splice(1, 1); });
    await reject(({ documents }) => { documents[0]!.document.path = documents[1]!.document.path; });
    await reject(({ files }) => { files.push({ id: "duplicate", path: common }); });
    for (const alias of ["notes/e\u0301.md", "NOTES/É.md", common + "/child.md"]) {
      await reject(({ revisions }) => { revisions[1]!.path = alias; });
    }
    await reject(({ documents, revisions }) => {
      documents.find(({ document }) => document.id === old)!.document.botId = "editor";
      revisions.find((item) => item.version === first)!.path = "bots/editor/essay.md";
    });
    for (const conflict of [after, Buffer.from("Different length"), undefined]) {
      const calls: string[] = [];
      await assert.rejects(captureArtifacts(input, {
        ...source,
        show: async (id, version, name) => {
          if (version === shared) calls.push(id);
          if (id === replacement) return conflict;
          return source.show(id, version, name);
        },
      }), { message: "invalid artifact source" });
      if (conflict) assert.deepEqual(calls.sort(), [old, replacement].sort());
    }
    refuseArchive(bytes, destination, ({ revisions }) => { revisions[1]!.blob = reference(after); });
    refuseArchive(bytes, destination, ({ revisions }) => { revisions[1]!.blob.size++; });
    assert.deepEqual(fs.readFileSync(destination), bytes);
  }
});
