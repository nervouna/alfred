import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { RunSchema } from "../../api/schema.ts";
import { restoreArchive } from "../archive/index.ts";
import { restoreArtifacts } from "../artifacts/index.ts";
import { capture, digest, project, reassigned } from "./fixtures/project.ts";
import { checkRecovery } from "./index.ts";

type Capture = Awaited<ReturnType<typeof capture>>;

function scratch(t: TestContext) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "recovery-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function restore(t: TestContext, { history, artifacts, pinned }: Capture) {
  const directory = scratch(t);
  const db = new DatabaseSync(join(directory, "history.sqlite"));
  try {
    assert.equal(restoreArchive(db, history), "imported");
  } finally {
    db.close();
  }
  restoreArtifacts(artifacts.bytes, pinned.artifactsSha256, join(directory, "artifacts"));
  return directory;
}

function hashes({ history, artifacts, receipts }: Capture) {
  return [...Object.values(history.files), artifacts.bytes, receipts].map(digest);
}

function stored(directory: string) {
  return fs.readdirSync(directory).map(name => [name, digest(fs.readFileSync(join(directory, name)))]);
}

function reopen(directory: string, { pinned, receipts }: Capture) {
  for (const path of ["src/api/schema.ts", "src/home/archive", "src/home/artifacts", "src/home/reconciliation",
    "src/home/recovery", "node_modules/zod"]) {
    fs.cpSync(new URL("../../../" + path, import.meta.url), join(directory, path), {
      recursive: true, filter: name => !name.endsWith(".test.ts") && !name.endsWith("/fixtures"),
    });
  }
  const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=.", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { Socket } from "node:net";
    import { mock } from "node:test";
    const blocked = [
      mock.method(globalThis, "fetch", assert.fail),
      mock.method(Socket.prototype, "connect", assert.fail),
      mock.method(globalThis, "setInterval", assert.fail),
      mock.method(globalThis, "setTimeout", assert.fail),
    ];
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name));
    }
    const { checkRecovery } = await import("./src/home/recovery/index.ts");
    const { pinned, receipts } = JSON.parse(readFileSync(0, "utf8"));
    const summary = checkRecovery(process.cwd(), pinned, Buffer.from(receipts, "base64"));
    for (const call of blocked) assert.equal(call.mock.callCount(), 0);
    mock.restoreAll();
    process.stdout.write(JSON.stringify(summary));
  `], {
    cwd: directory, env: {}, timeout: 30000, encoding: "utf8",
    input: JSON.stringify({ pinned, receipts: receipts.toString("base64") }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout, /sensitive|\.trash|instructions|argv|brief|accounts/);
  return result.stdout;
}

const invalid = { message: "Invalid recovery inputs" };

async function rejectsRecovery(t: TestContext, source: ReturnType<typeof project>) {
  const input = await capture(source);
  const directory = restore(t, input);
  const before = stored(directory);
  assert.throws(() => checkRecovery(directory, input.pinned, input.receipts), invalid);
  assert.deepEqual(stored(directory), before);
}

test("a fresh process recovers each historical delivery in event order and keeps pending work inert", async t => {
  const input = await capture(project(990));
  const before = hashes(input);
  const directory = restore(t, input);
  const original = stored(directory);
  const summary = checkRecovery(directory, input.pinned, input.receipts);
  const { messages, receipts } = summary;
  assert.deepEqual(messages.map(m => m.eventId), [1, ...Array.from({ length: 991 }, (_, i) => i + 11)]);
  assert.deepEqual(messages[0], {
    eventId: 1, botId: "alfred", attachments: [digest(Buffer.from("sensitive current inbox/sensitive.png"))],
  });
  assert.deepEqual(messages.at(-1), {
    eventId: 1001, botId: "editor",
    attachments: [digest(Buffer.from("sensitive draft")), digest(Buffer.from("sensitive current bots/editor/sensitive.csv"))],
  });
  assert.deepEqual(summary.tasks, [{ id: "t5w2hf", botId: "editor", status: "paused" }]);
  assert.deepEqual(summary.documents, [{
    id: "f2a5dk", botId: "editor", version: "c".repeat(40), trashed: true,
    sha256: digest(Buffer.from("sensitive current .trash/sensitive.md")),
  }]);
  assert.deepEqual(summary.annotations, [
    { id: "x8a99a", documentId: "f2a5dk", runId: "p5s7hf", state: "submitted" },
    { id: "k4m9xq", documentId: "f2a5dk", runId: "r2abcy", state: "returned" },
  ]);
  assert.deepEqual(summary.decisions, [
    { botId: "editor", runId: "k7m2qa", eventIds: [3, 4], status: "answered-unverified" },
    { botId: "editor", runId: "k7m2qa", eventIds: [5], status: "unresolved" },
  ]);
  assert.deepEqual(receipts.deliveries, [
    { runId: "e7v5mk", taskId: "t5w2hf", botId: "editor", position: 1 },
    { runId: "r2abcy", documentId: "f2a5dk", outcome: "done", botId: "editor", position: 1 },
  ]);
  assert.deepEqual(receipts.issues, [{ code: "incomplete", runId: "p5s7hf" }]);
  assert.equal(receipts.runs.find(r => r.runId === "k7m2qa")?.outcome, "matched");
  assert.deepEqual(receipts.unverifiedExecutions, [{ botId: "editor", runId: "k7m2qa", eventIds: [6] }]);
  assert.equal(receipts.model.totalUsd, null);
  assert.deepEqual(stored(directory), original);
  assert.equal(reopen(restore(t, input), input), JSON.stringify(summary));
  assert.deepEqual(hashes(input), before);
});

test("independent pins reject a different history, source seal, payload or receipt serialization under the same name", async t => {
  const input = await capture(project());
  const { pinned, receipts } = input;
  const directory = restore(t, input);
  const before = stored(directory);
  const alternative = project();
  alternative.bots[0]!.instructions = "other";
  alternative.selection.sourceId = "other";
  const other = await capture(alternative);
  const history = restore(t, { ...input, history: other.history });
  assert.throws(() => checkRecovery(history, pinned, receipts), invalid);
  const artifacts = restore(t, { ...other, history: input.history });
  assert.throws(() => checkRecovery(artifacts, pinned, receipts), invalid);
  assert.throws(() => checkRecovery(artifacts, { ...pinned, artifactsSha256: other.artifacts.sha256 }, receipts), invalid);
  const redrafted = await capture(project(), "different draft");
  const sameSeal = restore(t, redrafted);
  assert.throws(() => checkRecovery(sameSeal, pinned, receipts), invalid);
  assert.throws(() => checkRecovery(directory, pinned, Buffer.concat([receipts, Buffer.of(10)])), invalid);
  const changed = Buffer.from(receipts.toString().replace("sensitive", "different"));
  assert.throws(() => checkRecovery(directory, pinned, changed), invalid);
  const malformed = Buffer.from('{"sensitive":');
  assert.throws(() => checkRecovery(directory, { ...pinned, receiptsSha256: digest(malformed) }, malformed), invalid);
  assert.deepEqual(stored(directory), before);
  const file = join(directory, "artifacts");
  fs.unlinkSync(file);
  fs.writeFileSync(file, input.artifacts.bytes.subarray(0, -1), { mode: 0o400 });
  assert.throws(() => checkRecovery(directory, pinned, receipts), invalid);
});

test("a late byte read failure withholds the entire summary and leaves the stores unchanged", async t => {
  const input = await capture(project());
  const directory = restore(t, input);
  const before = stored(directory);
  const open = fs.openSync;
  const target = join(directory, "artifacts");
  let reads = 0;
  const fault = t.mock.method(fs, "openSync", (name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (name === target) {
      reads++;
      if (reads === 4) throw new Error("sensitive");
    }
    return open(name, flags, mode);
  });
  const control = checkRecovery(directory, input.pinned, input.receipts);
  assert.equal(control.messages.length, 2);
  assert.equal(reads, 2);
  assert.throws(() => checkRecovery(directory, input.pinned, input.receipts), invalid);
  fault.mock.restore();
  assert.equal(reads, 4);
  assert.deepEqual(stored(directory), before);
});

test("recovery reads the complete artifact store twice regardless of the number of distinct blobs", async t => {
  for (const count of [0, 16, 128]) {
    const source = project();
    for (let index = 0; index < count; index++) {
      source.selection.files.push({ id: "extra-" + index, path: "inbox/extra-" + index + ".txt" });
    }
    const input = await capture(source);
    const directory = restore(t, input);
    const reads = t.mock.method(fs, "readFileSync");
    const summary = checkRecovery(directory, input.pinned, input.receipts);
    reads.mock.restore();
    const passes = reads.mock.calls.filter(({ result }) => Buffer.isBuffer(result) && result.equals(input.artifacts.bytes));
    assert.equal(passes.length, 2);
    assert.equal(summary.messages.length, 2);
  }
});

test("replacing the artifact store and its supplied digest after the first read cannot publish a summary", async t => {
  const input = await capture(project());
  const replacement = await capture(project(), "changed draft");
  const directory = restore(t, input);
  const target = join(directory, "artifacts");
  const other = join(restore(t, replacement), "artifacts");
  const original = fs.statSync(target);
  const pinned = { ...input.pinned };
  const close = fs.closeSync;
  const swap = t.mock.method(fs, "closeSync", (fd: number) => {
    const file = fs.fstatSync(fd);
    close(fd);
    if (file.dev !== original.dev || file.ino !== original.ino) return;
    fs.renameSync(other, target);
    pinned.artifactsSha256 = replacement.pinned.artifactsSha256;
  });
  const published: ReturnType<typeof checkRecovery>[] = [];
  assert.throws(() => published.push(checkRecovery(directory, pinned, input.receipts)), invalid);
  swap.mock.restore();
  assert.deepEqual(published, []);
  assert.notEqual(pinned.artifactsSha256, input.pinned.artifactsSha256);
  assert.equal(digest(fs.readFileSync(target)), replacement.pinned.artifactsSha256);
  assert.deepEqual(fs.readdirSync(directory).sort(), ["artifacts", "history.sqlite"]);
});

test("even separately valid captures must bind both directions of every attachment", async t => {
  for (const edit of [
    ({ selection }) => selection.attachments.pop(),
    ({ selection }) => selection.attachments.push({ ...selection.attachments[0]!, messageId: "orphan" }),
    ({ selection }) => { selection.attachments[0]!.index = 2; },
    ({ selection }) => { selection.attachments[0]!.file.kind = "voice"; },
    ({ selection }) => { selection.attachments[1]!.file = selection.revisions[1]!; },
    ({ selection }) => {
      selection.attachments[2]!.botId = "editor";
      selection.files[0]!.botId = "editor";
    },
    ({ events }) => {
      const first = events[0]!;
      assert.equal(first.type, "message.created");
      events.unshift({ ...first, data: { ...first.data, botId: "editor" } });
    },
    ({ events }) => {
      const sent = events[10]!;
      assert.equal(sent.type, "message.created");
      sent.data.files.reverse();
    },
  ] satisfies ((source: ReturnType<typeof project>) => void)[]) {
    const source = project();
    edit(source);
    const input = await capture(source);
    assert.throws(() => checkRecovery(restore(t, input), input.pinned, input.receipts), invalid);
  }
});

test("document, annotation, run and task links reject contradictions across the stores and pending deliveries", async t => {
  for (const edit of [
    ({ selection }) => { selection.snapshotId = "other"; },
    ({ selection }) => { selection.documents[0]!.document.taskId = "k7m2qa"; },
    ({ selection }) => { selection.documents[0]!.document.path = "bots/editor/moved.md"; },
    ({ selection }) => { selection.documents[0]!.versions[2]!.runId = "r2abcy"; },
    ({ selection }) => { selection.annotations[0]!.runId = "e7v5mk"; },
    ({ selection }) => { selection.annotations[0]!.version = "b".repeat(40); },
    ({ tasks }) => { tasks[0]!.botId = "alfred"; },
    ({ bots }) => { bots.pop(); },
    ({ facts }) => { facts.records[1]!.botId = "alfred"; },
    ({ facts }) => { facts.records[2]!.documentId = "k4m9xq"; },
    ({ facts }) => { facts.accounts["bot:editor"]!.revisionDeliveries![0]!.documentId = "k4m9xq"; },
    ({ facts }) => { facts.accounts["bot:editor"]!.taskDeliveries![0]!.taskId = "k4m9xq"; },
    ({ events }) => {
      const message = events[10]!;
      assert.equal(message.type, "message.created");
      message.data.runId = "k7m2qa";
    },
    ({ events }) => {
      const document = events[15]!;
      assert.equal(document.type, "document.updated");
      document.data.version = "b".repeat(40);
    },
    ({ events }) => {
      const pending = events[18]!;
      assert.equal(pending.type, "run.updated");
      pending.data.status = "done";
      pending.data.endedAt = pending.at;
    },
    ({ events }) => {
      const event = events[18]!;
      assert.equal(event.type, "run.updated");
      event.data.documentId = "k4m9xq";
    },
  ] satisfies ((source: ReturnType<typeof project>) => void)[]) {
    const source = project();
    edit(source);
    const input = await capture(source);
    assert.throws(() => checkRecovery(restore(t, input), input.pinned, input.receipts), invalid);
  }
});

test("a missing ledger receipt keeps the delivery and separate job discrepancy visible", async t => {
  const source = project();
  source.facts.records = source.facts.records.slice(0, 2);
  const input = await capture(source);
  const { receipts } = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(receipts.deliveries.length, 2);
  assert.deepEqual(receipts.issues, [
    { code: "incomplete", runId: "r2abcy" }, { code: "incomplete", runId: "p5s7hf" },
    { code: "delivery", runId: "r2abcy", position: 1 },
  ]);
  assert.equal(receipts.unverifiedExecutions.length, 1);
});

test("redelivering unchanged bytes for another task preserves the first revision's task and the next batch's task", async t => {
  const input = await capture(reassigned());
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  const revisions = summary.receipts.runs.filter(run => run.kind === "revision");
  assert.deepEqual(revisions.map(run => [run.runId, run.taskId]), [["r2abcy", "t5w2hf"], ["p5s7hf", "h7sy2v"]]);
  assert.deepEqual(summary.messages.at(-1)?.attachments, [digest(Buffer.from("sensitive draft"))]);
  assert.equal(reopen(restore(t, input), input), JSON.stringify(summary));

  const wrong = reassigned();
  const revision = wrong.facts.records[2]!;
  revision.taskId = wrong.tasks[0]!.id;
  for (const event of wrong.events) {
    if (event.type === "run.updated" && event.data.id === revision.id) event.data.taskId = revision.taskId;
  }
  await rejectsRecovery(t, wrong);
});

test("a later run cannot take credit for another task's original delivery", async t => {
  const source = reassigned();
  source.selection.documents[0]!.versions[2]!.runId = source.tasks[0]!.lastRunId;
  await rejectsRecovery(t, source);
});

test("only a redelivery can inherit a task when the delivering run has none", async t => {
  const source = project();
  const { selection, facts, events } = source;
  const versions = selection.documents[0]!.versions;
  const first = versions.at(-1)!;
  first.runId = facts.records[0]!.id;
  await rejectsRecovery(t, source);

  const update = events.find(event => event.type === "document.updated")!;
  const chat = structuredClone(update);
  delete chat.data.taskId;
  events.splice(events.indexOf(update), 0, chat);
  const reassignment = await capture(source);
  assert.equal(checkRecovery(restore(t, reassignment), reassignment.pinned, reassignment.receipts).messages.length, 2);

  const version = "d".repeat(40);
  const before = selection.revisions[0]!;
  selection.parents.at(-1)!.parent = version;
  selection.parents.push({ version, parent: null });
  versions.push({ ...first, version, runId: facts.records[1]!.id });
  selection.revisions.push({ ...before, version });
  chat.data = { ...update.data, version };
  const inherited = await capture(source);
  assert.equal(checkRecovery(restore(t, inherited), inherited.pinned, inherited.receipts).messages.length, 2);
});

test("a revision can deliver a separate summary while running but its final message belongs to the revised document", async t => {
  const source = project();
  const { events, selection, facts } = source;
  const run = facts.records[2]!;
  const at = run.startedAt;
  const version = "d".repeat(40);
  const path = "bots/editor/summary.md";
  const document = { ...selection.documents[0]!.document, id: "j2fd3w", path, version };
  const file = { documentId: document.id, version, path, kind: "file" as const };
  const revision = selection.parents[1]!;
  selection.parents.splice(2, 0, { version, parent: revision.parent });
  revision.parent = version;
  selection.documents.push({ document, versions: [{ reason: "delivered", runId: run.id, at, version }] });
  selection.revisions.push({ documentId: document.id, version, path });
  selection.attachments.push({ botId: run.botId, messageId: "summary", file, index: 0 });
  const post = {
    id: 0, at, type: "message.created" as const, data: {
      id: "summary", at, channel: "app" as const, direction: "out" as const, text: "", files: [file],
      runId: run.id, botId: run.botId, taskId: run.taskId,
    },
  };
  const running = RunSchema.parse({ ...run, status: "running", costUsd: 0, endedAt: undefined });
  events.splice(13, 0, { id: 0, at, type: "run.updated", data: running }, { id: 0, at, type: "document.updated", data: document }, post);
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.deepEqual(summary.messages.at(-1)?.attachments, [digest(Buffer.from("sensitive draft"))]);
  events.splice(events.indexOf(post), 1);
  const end = events.findLastIndex(event => event.type === "run.updated" && event.data.id === run.id);
  events.splice(end + 1, 0, post);
  await rejectsRecovery(t, source);
});

test("an earlier delivery cannot use a future revision or a path already left behind", async t => {
  const source = project(990);
  const sent = source.events[1000]!;
  assert.equal(sent.type, "message.created");
  const future = source.selection.revisions[1]!;
  source.selection.attachments[1]!.file = future;
  sent.data.files[0] = future;
  await rejectsRecovery(t, source);

  const moved = project();
  const [afterMove] = moved.events.splice(12, 1);
  moved.events.splice(10, 0, afterMove!);
  await rejectsRecovery(t, moved);
});

test("deliveries before the first retained update cannot run ahead of it or one another", async t => {
  const source = project(990);
  const { events, selection } = source;
  const [first] = events.splice(9, 1);
  const sent = events[999]!;
  assert.equal(sent.type, "message.created");
  events.splice(1000, 0, first!);
  const partial = await capture(source);
  const summary = checkRecovery(restore(t, partial), partial.pinned, partial.receipts);
  assert.equal(summary.messages.at(-1)?.eventId, 1000);
  const future = selection.revisions[1]!;
  selection.attachments[1]!.file = future;
  sent.data.files[0] = future;
  await rejectsRecovery(t, source);

  const file = selection.revisions[0]!;
  const later = { ...sent.data, id: "later", files: [file] };
  selection.attachments.push({ messageId: later.id, botId: later.botId, file, index: 0 });
  events.splice(1000, 0, { ...sent, data: later });
  await rejectsRecovery(t, source);
  source.events = events.filter(event => event.type !== "document.updated");
  await rejectsRecovery(t, source);
});

test("a document may be removed after its batch was queued, but cannot accept a batch while removed", async t => {
  const source = project();
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.documents[0]?.trashed, true);
  assert.equal(summary.annotations[0]?.state, "submitted");
  const [removed] = source.events.splice(19, 1);
  assert.equal(removed?.type, "document.removed");
  source.events.splice(17, 0, removed);
  await rejectsRecovery(t, source);
});

test("every retained document update keeps the same creation time", async t => {
  const source = project();
  for (const event of source.events) {
    if (event.type !== "document.updated") continue;
    const original = event.data.createdAt;
    event.data.createdAt = "2020-01-01T00:00:00Z";
    await rejectsRecovery(t, source);
    event.data.createdAt = original;
  }
});

test("the selected document cannot change its creation time after removal", async t => {
  const source = project();
  source.selection.documents[0]!.document.createdAt = "2020-01-01T00:00:00Z";
  await rejectsRecovery(t, source);
});

test("returning to an older version is inconsistent even when a later undo matches the catalog", async t => {
  const source = project();
  const updates = source.events.filter(event => event.type === "document.updated");
  const earlier = structuredClone(updates[1]!);
  source.events.splice(source.events.indexOf(updates.at(-1)!), 0, earlier);
  await rejectsRecovery(t, source);
});

test("a removal preserves the title from the last delivery, including a same-version retitle", async t => {
  const source = project();
  const document = source.selection.documents[0]!.document;
  document.title = "New title";
  await rejectsRecovery(t, source);
  const update = structuredClone(source.events.findLast(event => event.type === "document.updated")!);
  update.data.title = document.title;
  source.events.splice(-1, 0, update);
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.documents[0]?.trashed, true);
});

function activeProject() {
  const source = project();
  source.events = source.events.filter(event => event.type !== "document.removed");
  const last = source.events.findLast(event => event.type === "document.updated")!;
  source.selection.documents[0]!.document = { ...last.data };
  return source;
}

test("a visible document's title must match the last update", async t => {
  const source = activeProject();
  source.selection.documents[0]!.document.title = "Different title";
  await rejectsRecovery(t, source);
});

test("a visible document's kind must match the last update", async t => {
  const source = activeProject();
  source.selection.documents[0]!.document.kind = "image";
  await rejectsRecovery(t, source);
});

test("a visible document's update time must match the last update", async t => {
  const source = activeProject();
  source.selection.documents[0]!.document.updatedAt = "2026-12-23T12:00:00Z";
  await rejectsRecovery(t, source);
});

test("both deletion formats allow silent renames in trash and a recorded move back out", async t => {
  for (const legacy of [false, true]) {
    const source = project();
    const document = source.selection.documents[0]!.document;
    if (legacy) {
      const data = { ...document };
      source.events.splice(-1, 1, { id: 0, at: data.updatedAt, type: "document.updated", data });
    }
    document.path = ".trash/renamed.txt";
    document.kind = "text";
    document.updatedAt = "2026-12-23T12:00:00Z";
    const trashed = await capture(source);
    const first = checkRecovery(restore(t, trashed), trashed.pinned, trashed.receipts);
    assert.equal(first.documents[0]?.trashed, true);

    document.path = "bots/editor/restored.pdf";
    document.kind = "pdf";
    document.updatedAt = "2026-12-23T13:00:00Z";
    source.events.push({ id: 0, at: document.updatedAt, type: "document.updated", data: { ...document } });
    const restored = await capture(source);
    const second = checkRecovery(restore(t, restored), restored.pinned, restored.receipts);
    assert.equal(second.documents[0]?.trashed, false);
    assert.deepEqual(second.messages, first.messages);
    document.kind = "text";
    await rejectsRecovery(t, source);
  }
});

function revisionPost(source: ReturnType<typeof project>, id: string, position: number) {
  const run = source.facts.records[2]!;
  const file = { ...source.selection.revisions[1]!, kind: "file" as const };
  const at = run.startedAt;
  source.selection.attachments.push({ messageId: id, botId: run.botId, index: 0, file });
  const message = {
    id, botId: run.botId, runId: run.id, taskId: run.taskId, direction: "out" as const,
    channel: "app" as const, text: "sensitive", files: [file], at,
  };
  source.events.splice(position, 0, { id: 0, at, type: "message.created", data: message });
  return message;
}

test("a revision cannot deliver its own document while running", async t => {
  const mixed = project();
  const sent = mixed.events[10]!;
  assert.equal(sent.type, "message.created");
  sent.data.runId = mixed.facts.records[2]!.id;
  await rejectsRecovery(t, mixed);

  const early = project();
  revisionPost(early, "early", 14);
  await rejectsRecovery(t, early);
});

test("one successful revision post survives missing receipts or a missing terminal event, two are contradictory", async t => {
  const source = project();
  revisionPost(source, "first", 15);
  for (const missing of ["record", "event"] as const) {
    const partial = structuredClone(source);
    if (missing === "record") partial.facts.records = partial.facts.records.slice(0, 2);
    else partial.events.splice(14, 1);
    const input = await capture(partial);
    const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
    assert.deepEqual(summary.messages.at(-1)?.attachments, [digest(Buffer.from("sensitive revision"))]);
    assert.equal(summary.receipts.runs.find(run => run.runId === "r2abcy")?.outcome, "unverified");
  }
  revisionPost(source, "again", 16);
  await rejectsRecovery(t, source);
});

test("a successful final revision message includes the document when visible at posting", async t => {
  const source = project();
  const run = source.facts.records[2]!;
  const data = {
    id: "note", channel: "app" as const, direction: "out" as const, text: "sensitive", files: [],
    runId: run.id, botId: run.botId, taskId: run.taskId, at: run.startedAt,
  };
  const post = { id: 0, at: data.at, type: "message.created" as const, data };
  source.events.splice(15, 0, post);
  await rejectsRecovery(t, source);
  source.events.splice(15, 1);
  source.events.splice(14, 0, { ...post, data: { ...data, id: "interim" } });
  source.events.splice(16, 0, { ...post, data: { ...data, id: "failed", error: "sensitive" } });
  source.events.push(post);
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.messages.length, 5);
  assert.deepEqual(summary.messages.at(-1)?.attachments, []);
});

test("a queued revision requires its submitted batch and can only answer once running", async t => {
  const source = project();
  const annotation = source.selection.annotations[0]!;
  const update = source.events[17]!;
  const queued = source.events[18]!;
  assert.equal(update.type, "annotation.updated");
  assert.equal(queued.type, "run.updated");
  const missing = structuredClone(source);
  missing.events.splice(17, 1);
  missing.selection.annotations.shift();
  await rejectsRecovery(t, missing);
  annotation.state = "resolved";
  annotation.reply = "sensitive";
  update.data = { ...annotation };
  await rejectsRecovery(t, source);
  queued.data.status = "running";
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.annotations[0]?.state, "resolved");
});

test("the artifact reader rejects a mixed-version batch on an undone revision", async () => {
  const source = project();
  const previous = source.selection.annotations[1]!;
  const other = { ...previous, id: "j2fd3w", version: "b".repeat(40) };
  source.selection.annotations.push(other);
  source.events.push({ id: 0, at: other.updatedAt, type: "annotation.updated", data: other });
  await assert.rejects(capture(source), { message: "invalid artifact source" });
});

test("a pending revision cannot collect annotations from two different versions of its document", async t => {
  const source = project();
  const pending = source.events[18]!;
  assert.equal(pending.type, "run.updated");
  pending.data.status = "running";
  const submitted = source.selection.annotations[0]!;
  const answered = { ...submitted, id: "j2fd3w", state: "resolved" as const, reply: "sensitive" };
  const recorded = { ...answered };
  source.selection.annotations.push(answered);
  source.events.push({ id: 0, at: recorded.updatedAt, type: "annotation.updated", data: recorded });
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.annotations.at(-1)?.state, "resolved");
  answered.version = "b".repeat(40);
  await assert.rejects(capture(source), { message: "invalid artifact source" });
  recorded.version = answered.version;
  answered.version = submitted.version;
  await rejectsRecovery(t, source);
});

function earlierAnnotation(state: "submitted" | "returned") {
  const source = project();
  const latest = source.events.find(event => event.type === "annotation.updated" && event.data.state === state)!;
  assert.equal(latest.type, "annotation.updated");
  const earlier = structuredClone(latest);
  source.events.splice(source.events.indexOf(latest), 0, earlier);
  return { source, earlier: earlier.data, latest: latest.data };
}

test("repeated annotation events cannot change the original comment, creation time or target", async t => {
  const { source } = earlierAnnotation("submitted");
  const input = await capture(source);
  const summary = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(summary.annotations[0]?.state, "submitted");
  for (const change of [
    { comment: "Earlier comment" },
    { createdAt: "2020-01-01T00:00:00Z" },
    { target: { kind: "passage", quote: "Earlier passage", prefix: "", suffix: "" } },
  ]) {
    const sample = earlierAnnotation("submitted");
    Object.assign(sample.earlier, change);
    await rejectsRecovery(t, sample.source);
  }
});

test("neither a returned nor a resolved annotation can become submitted again", async t => {
  const { source, earlier } = earlierAnnotation("submitted");
  earlier.state = "returned";
  earlier.returnReason = "unanswered";
  await rejectsRecovery(t, source);
  earlier.state = "resolved";
  delete earlier.returnReason;
  earlier.reply = "Earlier answer";
  await rejectsRecovery(t, source);
});

test("undo can follow an unanswered annotation or keep a resolved reply without a retained submission", async t => {
  const { source, earlier, latest } = earlierAnnotation("returned");
  earlier.returnReason = "unanswered";
  const unanswered = await capture(source);
  const first = checkRecovery(restore(t, unanswered), unanswered.pinned, unanswered.receipts);
  assert.equal(first.annotations[1]?.state, "returned");
  earlier.state = "resolved";
  delete earlier.returnReason;
  earlier.reply = "Earlier answer";
  latest.reply = earlier.reply;
  source.selection.annotations[1]!.reply = earlier.reply;
  const answered = await capture(source);
  const second = checkRecovery(restore(t, answered), answered.pinned, answered.receipts);
  assert.deepEqual(second.annotations, first.annotations);
  assert.doesNotMatch(JSON.stringify(second), /Earlier answer/);
});

test("undo cannot lose or replace a reply even if the last event and the catalog agree", async t => {
  const { source, earlier, latest } = earlierAnnotation("returned");
  earlier.state = "resolved";
  delete earlier.returnReason;
  earlier.reply = "Earlier answer";
  await rejectsRecovery(t, source);
  latest.reply = "Different answer";
  source.selection.annotations[1]!.reply = latest.reply;
  await rejectsRecovery(t, source);
});

test("an earlier task update cannot carry a different creation time", async t => {
  const source = project();
  const latest = source.events.find(event => event.type === "task.updated")!;
  const earlier = structuredClone(latest);
  earlier.data.createdAt = "2020-01-01T00:00:00Z";
  source.events.splice(source.events.indexOf(latest), 0, earlier);
  await rejectsRecovery(t, source);
});

test("only the last task update must agree with the full task catalog entry", async t => {
  const source = project();
  const task = source.tasks[0]!;
  const earlier = { ...task, status: "active" as const, nextRunAt: task.updatedAt };
  source.events.unshift({ id: 0, at: task.updatedAt, type: "task.updated", data: earlier });
  const input = await capture(source);
  assert.equal(checkRecovery(restore(t, input), input.pinned, input.receipts).tasks[0]?.status, "paused");
  for (const patch of [{ status: "done" as const }, { brief: "other" }, { lastRunId: undefined }]) {
    const changed = structuredClone(source);
    changed.tasks[0] = { ...task, ...patch };
    await rejectsRecovery(t, changed);
  }
});

test("the last task run uses the execution start instant, even when both task copies agree", async t => {
  const source = project();
  const update = source.events.find(event => event.type === "task.updated")!;
  const start = source.events[7]!;
  assert.equal(start.type, "run.updated");
  const queued = structuredClone(start);
  queued.data.status = "queued";
  queued.data.startedAt = "2020-01-01T00:00:00Z";
  source.events.splice(7, 0, queued);
  for (const time of [undefined, new Date(start.data.startedAt).toISOString()]) {
    source.tasks[0]!.lastRunAt = time;
    update.data.lastRunAt = time;
    const input = await capture(source);
    assert.equal(checkRecovery(restore(t, input), input.pinned, input.receipts).tasks.length, 1);
  }
  source.tasks[0]!.lastRunAt = queued.data.startedAt;
  update.data.lastRunAt = queued.data.startedAt;
  await rejectsRecovery(t, source);
});

test("each run can contribute at most one delivery note", async t => {
  const source = project();
  const account = source.facts.accounts["bot:editor"]!;
  const tasks = account.taskDeliveries!;
  const revisions = account.revisionDeliveries!;
  account.taskDeliveries = [...tasks, ...tasks];
  await rejectsRecovery(t, source);
  account.taskDeliveries = tasks;
  account.revisionDeliveries = [...revisions, ...revisions];
  await rejectsRecovery(t, source);
});

test("a quiet task cannot have delivered a message even after the chat cleared its delivery note", async t => {
  const source = project();
  const run = source.facts.records[1]!;
  const terminal = source.events[11]!;
  assert.equal(terminal.type, "run.updated");
  run.quietNote = "sensitive";
  terminal.data.quietNote = run.quietNote;
  delete source.facts.accounts["bot:editor"]!.taskDeliveries;
  await rejectsRecovery(t, source);
  const message = source.events[10]!;
  assert.equal(message.type, "message.created");
  const failed = structuredClone(source);
  const attempted = failed.events[10]!;
  assert.equal(attempted.type, "message.created");
  attempted.data.error = "sensitive";
  const failedInput = await capture(failed);
  assert.equal(checkRecovery(restore(t, failedInput), failedInput.pinned, failedInput.receipts).receipts.runs[1]?.quiet, true);
  message.data.files = [];
  source.selection.attachments = source.selection.attachments.filter(item => item.messageId !== message.data.id);
  await rejectsRecovery(t, source);
  delete message.data.runId;
  const input = await capture(source);
  assert.equal(checkRecovery(restore(t, input), input.pinned, input.receipts).receipts.runs[1]?.quiet, true);
});

test("a valid external row with missing run evidence is unsettled, a malformed row is never accepted", async t => {
  const source = project();
  const row = source.facts.external[0]!;
  row.runId = "g2sd3w";
  const input = await capture(source);
  const { receipts } = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(receipts.external.totalUsd, null);
  assert.equal(receipts.external.entries[0]?.status, "unknown");
  assert.deepEqual(receipts.issues.at(-1), { code: "external", position: 1, runId: row.runId });
  for (const patch of [
    { server: "" }, { tool: "" }, { units: -1 }, { usd: -1 }, { reserveUsd: 2 }, { estimated: false },
    { at: "sensitive" }, { role: 10 }, { runId: "sensitive" }, { runId: "k7m2qa", units: -1 },
  ]) {
    const damaged = structuredClone(source);
    Object.assign(damaged.facts.external[0]!, patch);
    await rejectsRecovery(t, damaged);
  }
});

function missingParentCharge(kind: "subagent" | "ask", costUsd = 0.25) {
  const source = project();
  const { facts, events, bots } = source;
  const parent = facts.records[0]!;
  const child = { ...parent, id: "g2sd3w", parentRunId: parent.id, costUsd, kind };
  if (kind === "ask") {
    bots.push({ ...bots[0]!, id: "reader" });
    child.botId = "reader";
    child.askedBy = parent.botId;
  }
  facts.records = [child, ...facts.records.slice(1)];
  events.splice(6, 0, { id: 0, at: child.startedAt, type: "run.updated", data: RunSchema.parse(child) });
  return source;
}

test("a missing parent charge leaves the caller, its child and its unfinished job visible without settling them", async t => {
  for (const kind of ["subagent", "ask"] as const) {
    const source = missingParentCharge(kind);
    const input = await capture(source);
    const { receipts } = checkRecovery(restore(t, input), input.pinned, input.receipts);
    assert.equal(receipts.runs.find(run => run.runId === "k7m2qa")?.outcome, "unverified");
    assert.ok(receipts.issues.some(issue => issue.code === "parent" && issue.runId === "g2sd3w"));
    assert.equal(receipts.model.totalUsd, null);
    assert.equal(receipts.external.totalUsd, null);
    assert.deepEqual(receipts.unverifiedExecutions, [{ botId: "editor", runId: "k7m2qa", eventIds: [6] }]);

    const conflict = structuredClone(source);
    conflict.facts.records[0]!.costUsd = 0.5;
    await rejectsRecovery(t, conflict);
    const child = source.facts.records[0]!;
    if (kind === "ask") child.askedBy = "alfred";
    else child.botId = "alfred";
    const update = source.events[6]!;
    assert.equal(update.type, "run.updated");
    update.data = RunSchema.parse(child);
    await rejectsRecovery(t, source);
  }
});

test("a missing parent charge cannot conceal a scheduled caller when only the messages name its task", async t => {
  const source = missingParentCharge("subagent");
  source.events.splice(7, 1);
  const input = await capture(source);
  const { receipts } = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.equal(receipts.runs.find(run => run.runId === "k7m2qa")?.outcome, "unverified");
  const message = source.events[10]!;
  assert.equal(message.type, "message.created");
  message.data.runId = "k7m2qa";
  await rejectsRecovery(t, source);
});

test("terminal events and run files bound a helper's cost even without a parent charge, asked bots bill separately", async t => {
  const asked = await capture(missingParentCharge("ask", 1.25));
  const { receipts } = checkRecovery(restore(t, asked), asked.pinned, asked.receipts);
  assert.equal(receipts.model.knownUsd, "3.25");
  const source = missingParentCharge("subagent", 1.25);
  await rejectsRecovery(t, source);
  const [end] = source.events.splice(7, 1);
  assert.equal(end?.type, "run.updated");
  const file = { ...end.data, toolCalls: 1, updatedAt: end.at, steps: [] };
  source.facts.files = [{ runId: file.id, file }];
  await rejectsRecovery(t, source);
  file.status = "running";
  delete file.endedAt;
  const partial = await capture(source);
  assert.equal(checkRecovery(restore(t, partial), partial.pinned, partial.receipts).receipts.model.totalUsd, null);
});

test("known helper costs add as exact decimal values before comparing with an uncharged parent", async t => {
  const source = missingParentCharge("subagent", 0.1);
  const parent = source.events[7]!;
  assert.equal(parent.type, "run.updated");
  parent.data.costUsd = 0.3;
  function addHelper(id: string, costUsd: number) {
    const helper = { ...source.facts.records[0]!, id, costUsd };
    source.facts.records = [...source.facts.records, helper];
    source.events.splice(7, 0, { id: 0, at: helper.startedAt, type: "run.updated", data: RunSchema.parse(helper) });
  }
  addHelper("j2fd3w", 0.2);
  const input = await capture(source);
  assert.equal(checkRecovery(restore(t, input), input.pinned, input.receipts).receipts.model.totalUsd, null);
  addHelper("s6c9dp", 1e-20);
  await rejectsRecovery(t, source);
});

test("terminal events, run files and charges contribute exactly once to a charged parent's helper costs", async t => {
  const source = project();
  const { facts, events } = source;
  const parent = facts.records[0]!;
  const helper = { ...parent, id: "g2sd3w", kind: "subagent" as const, parentRunId: parent.id, costUsd: 1.25 };
  const data = RunSchema.parse(helper);
  events.splice(6, 0, { id: 0, at: data.startedAt, type: "run.updated", data });
  await rejectsRecovery(t, source);
  data.costUsd = 0.1;
  const sibling = { ...helper, id: "h7sy2v", costUsd: 0.9 };
  facts.records = [...facts.records, sibling];
  facts.files = [{ runId: sibling.id, file: { ...sibling, updatedAt: sibling.startedAt, steps: [] } }];
  events.splice(6, 0, { id: 0, at: sibling.startedAt, type: "run.updated", data: RunSchema.parse(sibling) });
  const input = await capture(source);
  const { receipts } = checkRecovery(restore(t, input), input.pinned, input.receipts);
  assert.ok(receipts.issues.some(issue => issue.code === "incomplete" && issue.runId === helper.id));
  assert.equal(receipts.model.totalUsd, null);
  data.costUsd = 0.2;
  await rejectsRecovery(t, source);
  data.kind = "ask";
  data.botId = "alfred";
  data.askedBy = parent.botId;
  const asked = await capture(source);
  const summary = checkRecovery(restore(t, asked), asked.pinned, asked.receipts);
  assert.equal(summary.receipts.model.totalUsd, null);
});

test("a child stopping between stores cannot publish a result and a clean retry uses unchanged sources", async t => {
  const input = await capture(project());
  const before = hashes(input);
  const directory = scratch(t);
  const archive = new URL("../archive/index.ts", import.meta.url);
  const { manifest, files } = input.history;
  const payload = Object.entries(files).map(([name, bytes]) => [name, Buffer.from(bytes).toString("base64")]);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { restoreArchive } from ${JSON.stringify(archive.href)};
    const { manifest, payload } = JSON.parse(readFileSync(0, "utf8"));
    const files = Object.fromEntries(payload.map(([name, data]) => [name, Buffer.from(data, "base64")]));
    const db = new DatabaseSync("history.sqlite");
    restoreArchive(db, { manifest, files });
    db.close();
    process.exit(37);
  `], { cwd: directory, env: {}, encoding: "utf8", input: JSON.stringify({ manifest, payload }), timeout: 30000 });
  assert.equal(child.status, 37, child.stderr);
  assert.equal(child.stdout, "");
  assert.deepEqual(fs.readdirSync(directory), ["history.sqlite"]);
  assert.throws(() => checkRecovery(directory, input.pinned, input.receipts), invalid);
  const retry = restore(t, input);
  const summary = checkRecovery(retry, input.pinned, input.receipts);
  assert.deepEqual(checkRecovery(restore(t, input), input.pinned, input.receipts), summary);
  assert.deepEqual(hashes(input), before);
});
