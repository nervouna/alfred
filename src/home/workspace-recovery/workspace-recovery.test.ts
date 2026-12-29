import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { serialize } from "node:v8";

import { readRecollections } from "../recollections/index.ts";
import { digest } from "../recovery/fixtures/project.ts";
import { checkRecovery } from "../recovery/index.ts";
import { restore, scratch, select, workspace } from "./fixtures/workspace.ts";
import { checkWorkspaceRecovery } from "./index.ts";

type Fixture = Awaited<ReturnType<typeof restore>>;

function inspect({ directory, pinned, receipts, manifestBytes, sources }: Fixture) {
  return checkWorkspaceRecovery(directory, pinned, receipts, manifestBytes, sources);
}

function repin(input: Fixture, manifest: unknown = input.manifest) {
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const pinned = { ...input.pinned, workspaceSha256: digest(manifestBytes) };
  return { ...input, pinned, manifestBytes };
}

function refuse(input: Fixture) {
  let published;
  assert.throws(() => {
    published = inspect(input);
  }, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Invalid workspace recovery inputs");
    assert.equal(error.cause, undefined);
    assert.deepEqual(Object.keys(error), []);
    assert.doesNotMatch(error.stack!, /sensitive|bots\/|work\.txt|ALFRED\.md|private-marker|token=/);
    return true;
  });
  assert.equal(published, undefined);
}

function snapshot(directory: string) {
  return fs.readdirSync(directory).sort().map(name => {
    const path = join(directory, name);
    const { ino, mode, mtimeNs } = fs.lstatSync(path, { bigint: true });
    return { name, ino, mode, mtimeNs, sha256: digest(fs.readFileSync(path)) };
  });
}

function coldRead(t: TestContext, input: Fixture, rejected: Fixture[] = []) {
  const root = scratch(t);
  for (const path of [
    "src/api/schema.ts", "src/agent/memory-format.ts", "src/agent/secret.ts", "src/home/operations/records.ts",
    "src/home/archive", "src/home/artifacts", "src/home/reconciliation", "src/home/recovery",
    "src/home/recollections/index.ts", "src/home/workspace-recovery/index.ts", "node_modules/zod",
  ]) {
    fs.cpSync(new URL("../../../" + path, import.meta.url), join(root, path), {
      recursive: true, filter: name => !name.endsWith(".test.ts") && !name.endsWith("/fixtures"),
    });
  }
  fs.mkdirSync(join(root, "memory"));
  fs.writeFileSync(join(root, "memory/MEMORY.md"), "unrelated sensitive index");
  const attempts = [input, ...rejected];
  const access = attempts.map(({ directory }) => "--allow-fs-read=" + directory);
  const args = attempts.map(({ directory, pinned, receipts, manifestBytes, sources }) =>
    [directory, pinned, receipts, manifestBytes, sources]);
  const result = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=.", ...access, "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      import { Socket } from "node:net";
      import { mock } from "node:test";
      import { deserialize } from "node:v8";
      const attempts = deserialize(readFileSync(0));
      const [args, ...rejected] = attempts;
      const original = structuredClone(attempts);
      assert.equal(process.permission.has("fs.write", args[0]), false);
      assert.equal(process.permission.has("child"), false);
      for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
        assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
      }
      const blocked = [
        mock.method(globalThis, "fetch", assert.fail),
        mock.method(Socket.prototype, "connect", assert.fail),
        mock.method(globalThis, "setTimeout", assert.fail),
        mock.method(globalThis, "setInterval", assert.fail),
      ];
      const { checkWorkspaceRecovery } = await import("./src/home/workspace-recovery/index.ts");
      const view = checkWorkspaceRecovery(...args);
      for (const other of rejected) {
        assert.throws(() => checkWorkspaceRecovery(...other), { message: "Invalid workspace recovery inputs" });
      }
      assert.deepEqual(checkWorkspaceRecovery(...args), view);
      assert.deepEqual(attempts, original);
      for (const call of blocked) assert.equal(call.mock.callCount(), 0);
      mock.restoreAll();
      process.stdout.write(createHash("sha256").update(JSON.stringify(view)).digest("hex"));
    `,
  ], {
    cwd: root, env: { HOME: root, LANG: "sv_SE.UTF-8", ALFRED_WORKSPACE: root }, timeout: 30_000,
    input: serialize(args), encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout, /sensitive|instructions|notes\/|private-marker/);
  return result.stdout;
}

test("a cold read keeps two equal homes distinct, retains trash and rebuilds only the shared index", async t => {
  const input = await restore(t);
  const original = structuredClone(input);
  const before = snapshot(input.directory);
  const { manifest, sources } = input;
  const view = inspect(input);
  assert.equal(view.workspaceId, "atlas");
  assert.equal(view.snapshotId, "project");
  assert.equal(view.sourceId, "source");
  assert.deepEqual(view.shared, manifest.shared.files);
  assert.deepEqual(view.homes, manifest.homes.map(({ botId, name, rules }) => ({ botId, name, rules: rules.files[0] })));
  assert.equal(view.homes[0]!.rules.sha256, view.homes[1]!.rules.sha256);
  assert.notEqual(view.homes[0]!.rules.sourceId, view.homes[1]!.rules.sourceId);
  const { lines, capped } = readRecollections(sources.shared, manifest.shared);
  assert.deepEqual(view.index, { lines, capped });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /Green tea/);
  assert.deepEqual(view.files, manifest.files);
  const current = { size: 22, sha256: digest(Buffer.from("sensitive working copy")) };
  assert.deepEqual(view.files.slice(-2).map(file => file.blob), [current, current]);
  assert.deepEqual(view.documents, [{
    id: "f2a5dk", botId: "editor", version: "c".repeat(40), path: ".trash/sensitive.md", current,
  }]);
  const draft = { size: 15, sha256: digest(Buffer.from("sensitive draft")) };
  const revision = { size: 18, sha256: digest(Buffer.from("sensitive revision")) };
  assert.deepEqual(view.revisions, [
    { documentId: "f2a5dk", version: "a".repeat(40), path: "bots/editor/sensitive.md", blob: draft },
    { documentId: "f2a5dk", version: "b".repeat(40), path: "bots/editor/moved.md", blob: revision },
    { documentId: "f2a5dk", version: "c".repeat(40), path: "bots/editor/moved.md", blob: draft },
  ]);
  assert.doesNotMatch(JSON.stringify(view), /Schedule|instructions|tools|grants|decisions|accounts|tasks|argv|messages/);
  assert.equal(coldRead(t, input), digest(Buffer.from(JSON.stringify(view))));
  assert.deepEqual(input, original);
  assert.deepEqual(snapshot(input.directory), before);
  const reversed = { homes: sources.homes.toReversed(), shared: sources.shared.toReversed() };
  assert.deepEqual(inspect({ ...input, sources: reversed }), view);
  sources.homes[0]!.files[0]!.bytes.fill(0);
  refuse(input);
  assert.deepEqual(view, inspect(original));
});

test("a matching project, history, snapshot, artifact source and workspace seal are all required", async t => {
  const input = await restore(t);
  const { pinned, manifest, directory, manifestBytes } = input;
  const before = snapshot(directory);
  for (const change of [
    { version: 2 }, { workspaceSha256: "0".repeat(64) }, { access: true },
    { project: { ...pinned.project, sourceId: "other" } },
    { project: { ...pinned.project, artifactsSha256: "a".repeat(64) } },
    { project: { ...pinned.project, receiptsSha256: "b".repeat(64) } },
  ]) {
    refuse({ ...input, pinned: Object.assign({}, pinned, change) });
  }
  for (const change of [
    { version: 2 }, { workspaceId: "other" }, { grants: [] }, { index: ["private-marker"] },
    { project: { ...manifest.project, sourceId: "other" } },
    { shared: { ...manifest.shared, snapshotId: "other" } },
    { shared: { ...manifest.shared, workspaceId: "other" } },
  ]) {
    refuse(repin(input, { ...manifest, ...change }));
  }
  const changed = structuredClone(input);
  changed.manifest.workspaceId = "other";
  for (const group of [changed.manifest.shared, ...changed.manifest.homes.map(home => home.rules)]) {
    group.workspaceId = "other";
  }
  for (const file of [...changed.sources.shared, ...changed.sources.homes.flatMap(home => home.files)]) {
    file.workspaceId = "other";
  }
  refuse({ ...repin(changed), pinned });
  const duplicate = Buffer.from('{"version":1,' + Buffer.from(manifestBytes).toString().slice(1));
  refuse({ ...input, manifestBytes: duplicate, pinned: { ...pinned, workspaceSha256: digest(duplicate) } });
  refuse({ ...input, receipts: input.receipts.subarray(1) });
  const other = workspace();
  other.bots[0]!.instructions = "another private-marker";
  const last = other.events.at(-2)!;
  assert.equal(last.type, "bot.updated");
  last.data.instructions = other.bots[0]!.instructions;
  const another = await restore(t, other);
  assert.doesNotThrow(() => inspect(another));
  refuse({ ...input, directory: another.directory });
  refuse({ ...another, pinned });
  const resealed = workspace();
  resealed.selection.sourceId = "other";
  const different = await restore(t, resealed);
  refuse({ ...input, directory: different.directory });
  refuse({ ...input, directory: different.directory, pinned: { ...pinned, project: different.pinned.project } });
  assert.deepEqual(snapshot(directory), before);
});

test("an exact roster is checked against the bot list and its latest events, including unused homes", async t => {
  const input = await restore(t);
  const { manifest } = input;
  const [first, last] = manifest.homes;
  for (const homes of [
    [first], [first, first], [first, last, last], [first, { ...last, botId: "alfred" }],
    [first, { ...last, name: "editor" }], [first, { ...last, name: "Retired" }],
    [first, { ...last, botId: "retired" }], [first, { ...last, tools: [] }],
  ]) {
    refuse(repin(input, { ...manifest, homes }));
  }
  const missing = structuredClone(input);
  missing.manifest.homes.pop();
  missing.sources.homes.pop();
  refuse(repin(missing));
  const retired = structuredClone(input);
  retired.manifest.homes[1]!.botId = "retired";
  const home = retired.sources.homes[1]!;
  home.botId = "retired";
  home.files[0]!.botId = "retired";
  home.files[0]!.path = "bots/retired/ALFRED.md";
  retired.manifest.homes[1]!.rules = select(home.files);
  refuse(repin(retired));
  for (const name of [" EDITOR ", "Ａlfred", "editor"]) {
    const conflict = workspace();
    conflict.bots[1]!.name = name;
    const event = conflict.events.at(-1)!;
    assert.equal(event.type, "bot.updated");
    event.data.name = name;
    refuse(await restore(t, conflict));
  }
  const extra = workspace();
  extra.bots.push({ ...extra.bots[0]!, id: "third", name: "Guest" });
  refuse(await restore(t, extra));
  const changed = workspace();
  const event = changed.events.at(-1)!;
  assert.equal(event.type, "bot.updated");
  event.data.name = "Another";
  refuse(await restore(t, changed));
  event.data.id = "retired";
  refuse(await restore(t, changed));
});

test("a foreign last source, even with the same bytes, cannot publish any partial home or index", async t => {
  const input = await restore(t);
  const { directory, sources } = input;
  const before = snapshot(directory);
  const [editor, writer] = sources.homes;
  const extra = { ...sources.shared[0]!, sourceId: "extra" };
  for (const change of [
    { shared: sources.shared.slice(1) }, { shared: [...sources.shared, extra] },
    { homes: [editor!] }, { homes: [editor!, writer!, writer!] }, { homes: [writer!, writer!] },
    { homes: [editor!, { ...writer!, files: [] }] },
    { homes: [editor!, { ...writer!, files: [...writer!.files, extra] }] },
    { homes: [editor!, { ...writer!, files: editor!.files }] },
    { homes: [{ ...editor!, files: writer!.files }, { ...writer!, files: editor!.files }] },
    { index: "unrelated" }, { devices: [] }, { access: true },
  ]) {
    refuse({ ...input, sources: { ...sources, ...change } });
  }
  for (const change of [
    { botId: "editor" }, { path: "bots/editor/ALFRED.md" }, { sourceId: "rules-editor" }, { workspaceId: "other" },
    { snapshotId: "different" }, { role: "memory" }, { bytes: Buffer.of(1) }, { active: true },
  ]) {
    const modified = structuredClone(input);
    Object.assign(modified.sources.homes[1]!.files[0]!, change);
    refuse(modified);
  }
  for (const change of [
    { botId: "editor", path: "bots/editor/ALFRED.md" },
    { botId: null, path: "memory/other.md", role: "memory" },
    { botId: null, path: "ALFRED.md", role: "root-rules" },
    { sourceId: "rules-editor" }, { sourceId: "recent" }, { sourceId: "work-editor" },
    { bytes: Buffer.from("token=private-marker") }, { bytes: Buffer.from("Bearer private-marker") },
    { bytes: new Uint8Array(new SharedArrayBuffer(3)) },
  ]) {
    const modified = structuredClone(input);
    const group = modified.sources.homes[1]!;
    Object.assign(group.files[0]!, change);
    modified.manifest.homes[1]!.rules = select(group.files);
    refuse(repin(modified));
  }
  for (const change of [
    { role: "bot-rules", botId: "writer", path: "bots/writer/ALFRED.md", sourceId: "second-writer" },
    { role: "skill", path: "skills/example/SKILL.md" },
    { path: "memory/MEMORY.md" }, { path: "memory/old.md" }, { path: "devices.json" },
    { path: "workbench/agent-state.json" }, { path: "claude/cache.md" }, { role: "access" },
    { bytes: Buffer.from("token=private-marker") },
  ]) {
    const modified = structuredClone(input);
    Object.assign(modified.sources.shared[2]!, change);
    modified.manifest.shared = select(modified.sources.shared);
    refuse(repin(modified));
  }
  const swapped = structuredClone(input);
  swapped.manifest.homes[1]!.rules = swapped.manifest.homes[0]!.rules;
  refuse(repin(swapped));
  const active = structuredClone(input);
  let reads = 0;
  Object.defineProperty(active.sources.homes[1]!.files[0]!, "bytes", {
    enumerable: true, get() {
      reads++;
      return writer!.files[0]!.bytes;
    },
  });
  refuse(active);
  assert.equal(reads, 0);
  assert.deepEqual(snapshot(directory), before);
});

test("ordinary work files are selected by complete identity, independent of matching blobs", async t => {
  const input = await restore(t);
  const { manifest } = input;
  const selected = manifest.files.slice(0, -1);
  const last = manifest.files.at(-1)!;
  const other = selected.at(-1)!;
  for (const files of [
    selected, [...manifest.files, last], [...selected, other], [...selected, { ...last, botId: "editor" }],
    [...selected, { ...last, id: other.id }], [...selected, { ...last, path: other.path }],
    [...selected, { ...last, blob: { ...last.blob, size: 0 } }],
    [...selected, { ...last, blob: { ...last.blob, sha256: "0".repeat(64) } }],
    [...selected, { ...last, grant: true }],
  ]) {
    refuse(repin(input, { ...manifest, files }));
  }
  for (const file of [
    { id: "extra", path: "notes/work.txt", botId: "writer" },
    { id: "extra", path: "bots/alfred/notes/work.txt", botId: "alfred" },
    { id: "extra", path: ".trash/bots/editor/notes/work.txt", botId: "writer" },
    { id: "extra", path: "memory/old.md" }, { id: "extra", path: "MEMORY/MEMORY.md" },
    { id: "extra", path: "bots/writer/memory/MEMORY.md", botId: "writer" },
    { id: "extra", path: "bots/writer/cache/state.dat", botId: "writer" },
    { id: "extra", path: "notes/access.txt" }, { id: "rules-editor", path: "notes/work.txt" },
  ]) {
    const data = workspace();
    data.selection.files.push(file);
    const changed = await restore(t, data);
    assert.doesNotThrow(() => checkRecovery(changed.directory, changed.pinned.project, changed.receipts));
    refuse(changed);
  }
  const data = workspace();
  data.selection.documents[0]!.document.path = ".trash/bots/writer/other.md";
  refuse(await restore(t, data));
  data.selection.documents[0]!.document.path = ".trash/bots/editor/notes/other.md";
  const valid = await restore(t, data);
  assert.equal(inspect(valid).documents[0]!.path, ".trash/bots/editor/notes/other.md");
});

test("both older version paths and intermediate moves stay with their document owner", async t => {
  const moved = workspace();
  for (const revision of moved.selection.revisions.slice(1)) revision.path = "notes/moved.md";
  const outside = await restore(t, moved);
  assert.doesNotThrow(() => checkRecovery(outside.directory, outside.pinned.project, outside.receipts));
  refuse(outside);
  const invalid = workspace();
  const update = invalid.events.find(event => event.type === "document.updated")!;
  update.data.path = "bots/editor/../writer/notes/foreign.md";
  await assert.rejects(restore(t, invalid), { message: "Invalid archive source" });
  for (const path of [
    "bots/writer/notes/foreign.md", ".trash/bots/writer/notes/foreign.md",
    "bots/editor/．．/writer/notes/foreign.md", "bots/editor/ALFRED.md", "notes/moved.md",
  ]) {
    const data = workspace();
    const { document } = data.selection.documents[0]!;
    const removed = data.events.findIndex(event => event.type === "document.removed");
    const event = { id: 0, type: "document.updated" as const, at: document.updatedAt };
    data.events.splice(removed, 0,
      { ...event, data: { ...document, path } },
      { ...event, data: { ...document, path: "bots/editor/notes/back.md" } },
    );
    const input = await restore(t, data);
    assert.doesNotThrow(() => checkRecovery(input.directory, input.pinned.project, input.receipts));
    refuse(input);
  }
});

test("moving into and out of trash preserves identities when a later delivery reuses an old path", async t => {
  const data = workspace();
  const { document } = data.selection.documents[0]!;
  const removed = data.events.findIndex(event => event.type === "document.removed");
  const event = { id: 0, type: "document.updated" as const, at: document.updatedAt };
  data.events.splice(removed, 0,
    { ...event, data: { ...document, path: ".trash/bots/editor/notes/draft.md" } },
    { ...event, data: { ...document, path: "bots/editor/notes/back.md" } },
  );
  const { version, path } = data.selection.revisions[0]!;
  const replacement = { ...document, id: "j4g2af", version, path };
  data.selection.documents.push({
    document: replacement, versions: [{ version, reason: "delivered", at: replacement.updatedAt }],
  });
  data.selection.revisions.push({ documentId: replacement.id, version, path });
  data.events.push({ ...event, data: replacement });
  const view = inspect(await restore(t, data));
  assert.deepEqual(view.documents.map(file => file.path), [document.path, path]);
  assert.deepEqual(view.revisions.filter(file => file.path === path).map(file => file.documentId), [document.id, replacement.id]);
});

function verifyCold(t: TestContext, accepted: Fixture, rejected: Fixture[]) {
  for (const other of rejected) refuse(other);
  const view = inspect(accepted);
  assert.equal(coldRead(t, accepted, rejected), digest(Buffer.from(JSON.stringify(view))));
  return view;
}

function upload() {
  const data = workspace();
  const event = data.events[0]!;
  assert.equal(event.type, "message.created");
  const message = event.data;
  const file = data.selection.files.find(entry => entry.id === "image")!;
  const link = data.selection.attachments.find(entry => entry.messageId === message.id)!;
  message.channel = "app";
  message.botId = "editor";
  file.botId = "editor";
  link.botId = "editor";
  return { data, message, file, link };
}

test("a bot can receive an app upload in the shared inbox only at the selected incoming message slot", async t => {
  const accepted = await restore(t, upload().data);
  const rejected = [];
  for (const mode of ["outgoing", "channel", "unlinked", "bot", "message", "position", "outside", "resent"]) {
    const { data, message, file, link } = upload();
    if (mode === "outgoing") message.direction = "out";
    if (mode === "channel") message.channel = "wechat";
    if (mode === "unlinked") {
      message.files = [];
      data.selection.attachments = data.selection.attachments.filter(item => item !== link);
    }
    if (mode === "bot") message.botId = "writer";
    if (mode === "message") link.messageId = "other";
    if (mode === "position") link.index = 1;
    if (mode === "outside") {
      file.path = "notes/other.png";
      message.files[0]!.path = file.path;
      link.file.path = file.path;
    }
    if (mode === "resent") {
      const sent = { ...message, id: "resent", direction: "out" as const };
      data.events.push({ id: 0, type: "message.created", at: sent.at, data: sent });
      data.selection.attachments.push({ ...link, messageId: sent.id });
    }
    rejected.push(await restore(t, data));
  }
  const view = verifyCold(t, accepted, rejected);
  assert.equal(view.files.find(file => file.id === "image")!.botId, "editor");
});

function addVersion(data: ReturnType<typeof workspace>, path: string, reason: "changed" | "delivered") {
  const { document, versions } = data.selection.documents[0]!;
  const version = "d".repeat(40);
  const item = { version, reason, at: document.updatedAt };
  if (reason === "delivered") versions.unshift({ ...item, runId: data.facts.records[1]!.id });
  else versions.unshift(item);
  data.selection.parents.unshift({ version, parent: document.version });
  data.selection.revisions.push({ documentId: document.id, version, path });
  document.version = version;
}

function restoredDocument(path: string) {
  const data = workspace();
  const { document } = data.selection.documents[0]!;
  document.path = path;
  const event = { id: 0, type: "document.updated" as const, at: document.updatedAt };
  data.events.push({ ...event, data: { ...document } });
  return { data, document, event };
}

test("a proven trash restore can keep the original owner at root, including a subsequent changed version", async t => {
  const plain = await restore(t, restoredDocument("inbox/restored.md").data);
  const path = "notes/restored.md";
  const { data, document, event } = restoredDocument(path);
  addVersion(data, path, "changed");
  data.events.push({ ...event, data: { ...document } });
  const changed = await restore(t, data);
  const direct = restoredDocument(path);
  direct.data.events = direct.data.events.filter(item => item.type !== "document.removed");
  const skipped = structuredClone(data);
  skipped.events.splice(-2, 1);
  const swapped = structuredClone(data);
  swapped.selection.revisions.at(-1)!.path = "notes/other.md";
  const moved = restoredDocument(path);
  moved.document.path = "notes/other.md";
  moved.data.events.push({ ...event, data: { ...moved.document } });
  const rejected = [];
  for (const source of [direct.data, skipped, swapped, moved.data]) {
    const input = await restore(t, source);
    assert.doesNotThrow(() => checkRecovery(input.directory, input.pinned.project, input.receipts));
    rejected.push(input);
  }
  const view = verifyCold(t, changed, rejected);
  assert.equal(view.documents[0]!.botId, "editor");
  assert.equal(view.documents[0]!.path, path);
  assert.equal(view.revisions.at(-1)!.path, path);
  assert.equal(inspect(plain).documents[0]!.path, "inbox/restored.md");
  const legacy = structuredClone(data);
  const removed = legacy.events.findIndex(item => item.type === "document.removed");
  const restored = legacy.events.find(item => item.type === "document.updated" && item.data.path === path)!;
  assert.equal(restored.type, "document.updated");
  legacy.events[removed] = { ...event, data: { ...restored.data, path: ".trash/old.md" } };
  assert.equal(inspect(await restore(t, legacy)).documents[0]!.path, path);
  await assert.rejects(restore(t, restoredDocument("bots/writer/other.md").data), { message: "invalid artifact source" });
});

test("each bot delivery must originate at home even when the current document is in trash", async t => {
  function delivered(path: string) {
    const data = workspace();
    const { document } = data.selection.documents[0]!;
    addVersion(data, path, "delivered");
    const index = data.events.findIndex(item => item.type === "document.removed");
    data.events.splice(index, 0, { id: 0, type: "document.updated", at: document.updatedAt, data: { ...document, path } });
    return data;
  }
  const accepted = await restore(t, delivered("bots/editor/notes/again.md"));
  const rejected = [];
  for (const path of [".trash/again.md", ".trash/bots/editor/again.md"]) {
    const invalid = await restore(t, delivered(path));
    assert.doesNotThrow(() => checkRecovery(invalid.directory, invalid.pinned.project, invalid.receipts));
    rejected.push(invalid);
  }
  const moved = delivered("bots/editor/notes/again.md");
  moved.selection.revisions.at(-1)!.path = ".trash/again.md";
  rejected.push(await restore(t, moved));
  const { data, document, event } = restoredDocument("notes/restored.md");
  addVersion(data, document.path, "delivered");
  data.events.push({ ...event, data: { ...document } });
  rejected.push(await restore(t, data));
  assert.equal(verifyCold(t, accepted, rejected).revisions.at(-1)!.path, "bots/editor/notes/again.md");
});

test("a visible path is exclusive until its document moves or is removed", async t => {
  function reuse(mode: "overlap" | "alias" | "moved" | "removed") {
    const data = workspace();
    const { document } = data.selection.documents[0]!;
    const { version, path } = data.selection.revisions[0]!;
    const next = { ...document, id: "j4g2af", version, path };
    if (mode === "alias") next.path = "bots/editor/SENSITIVE.md";
    if (mode === "removed") next.path = "bots/editor/moved.md";
    data.selection.documents.push({ document: next, versions: [{ version, at: next.updatedAt, reason: "delivered" }] });
    data.selection.revisions.push({ documentId: next.id, version, path });
    let index = data.events.findIndex(item => item.type === "document.updated") + 1;
    if (mode === "moved") {
      index = data.events.findIndex(item => item.type === "document.updated" && item.data.path.endsWith("moved.md")) + 1;
    }
    if (mode === "removed") index = data.events.length;
    data.events.splice(index, 0, { id: 0, type: "document.updated", at: next.updatedAt, data: next });
    return data;
  }
  const accepted = await restore(t, reuse("moved"));
  const removed = await restore(t, reuse("removed"));
  const rejected = [await restore(t, reuse("overlap")), await restore(t, reuse("alias"))];
  for (const input of rejected) assert.doesNotThrow(() => checkRecovery(input.directory, input.pinned.project, input.receipts));
  assert.equal(verifyCold(t, accepted, rejected).documents.length, 2);
  assert.equal(inspect(removed).documents.length, 2);
});

test("only the frozen pair of stores is inspected, with constant artifact passes and a final recheck", async t => {
  const counts = [];
  for (const count of [0, 64]) {
    const data = workspace();
    const { parents, documents, revisions } = data.selection;
    const { document, versions } = documents[0]!;
    for (let i = 0; i < count; i++) {
      data.selection.files.push({ id: "extra-" + i, path: "notes/extra-" + i + ".txt" });
      const version = i.toString(16).padStart(40, "0");
      parents.at(-1)!.parent = version;
      parents.push({ version, parent: null });
      versions.push({ version, reason: "delivered", at: document.createdAt });
      revisions.push({ documentId: document.id, version, path: "bots/editor/notes/draft.md" });
    }
    const input = await restore(t, data);
    const target = join(input.directory, "artifacts");
    const open = fs.openSync;
    let reads = 0;
    const watch = t.mock.method(fs, "openSync", (name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (name === target) reads++;
      return open(name, flags, mode);
    });
    const summary = inspect(input);
    assert.equal(summary.files.length, 4 + count);
    assert.equal(summary.revisions.length, 3 + count);
    assert.equal(new Set(summary.files.map(file => file.blob.sha256)).size, 1 + count);
    assert.equal(new Set(summary.revisions.map(file => file.blob.sha256)).size, 2 + count);
    watch.mock.restore();
    counts.push(reads);
    const before = snapshot(input.directory);
    let attempts = 0;
    const fault = t.mock.method(fs, "openSync", (name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (name === target && ++attempts === reads) throw new Error("token=private-marker");
      return open(name, flags, mode);
    });
    refuse(input);
    fault.mock.restore();
    assert.equal(attempts, reads);
    assert.deepEqual(snapshot(input.directory), before);
    fs.writeFileSync(join(input.directory, "unexpected.txt"), "sensitive");
    refuse(input);
  }
  assert.deepEqual(counts, [3, 3]);
});

test("replacing either store during the last verification with an identical copy aborts publication", async t => {
  for (const name of ["history.sqlite", "artifacts"]) {
    const input = await restore(t);
    const file = join(input.directory, name);
    const target = join(input.directory, "artifacts");
    const replacement = join(scratch(t), name);
    fs.copyFileSync(file, replacement);
    fs.chmodSync(replacement, fs.statSync(file).mode & 0o777);
    const open = fs.openSync;
    let reads = 0;
    const swap = t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      const fd = open(path, flags, mode);
      if (path === target && ++reads === 3) fs.renameSync(replacement, file);
      return fd;
    });
    refuse(input);
    swap.mock.restore();
    assert.equal(reads, 3);
  }
});
