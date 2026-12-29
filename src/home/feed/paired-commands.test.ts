import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test, type TestContext } from "node:test";

import { request } from "../../api/client.ts";
import {
  EventSchema, IdeaAcceptedSchema, IdeaGenerationAcceptedSchema, MemoryResultSchema, RulesSchema, SettingsDetailSchema,
  TaskResultSchema, type Event, type Idea, type IdeaGeneration, type Task,
} from "../../api/schema.ts";

const directory = mkdtempSync(join(realpathSync(tmpdir()), "paired-"));
const workspace = join(directory, "workspace");
const state = join(directory, "state");
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_STATE_DIR = state;
afterEach(() => {
  for (const name of readdirSync(directory)) rmSync(join(directory, name), { recursive: true, force: true });
});
after(() => rmSync(directory, { recursive: true, force: true }));

const { MemoryLock } = await import("../../agent/memory.ts");
const { EventLog } = await import("../../events.ts");
const { IDEAS_FILE, MAX_CLOSED_IDEAS, IdeaStore } = await import("../../ideas/store.ts");
const { SETTINGS_FILE, SETTINGS_MIRROR_FILE } = await import("../../settings/store.ts");
const { SPEECH_VOICES } = await import("../../speech.ts");
const { writeJson } = await import("../../store.ts");
const { readIdeaList, readTaskList } = await import("../../workbench/data.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { policy } = await import("../service/profile.ts");
const { openPairedCommands } = await import("./paired-commands.ts");

const timeout = () => AbortSignal.timeout(15_000);
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const schedule = { kind: "interval", hours: 3 } as const;
const fields = { title: "Crossings", brief: "Compare the paths.", model: "haiku", budgetUsd: 1 } as const;
const create = { type: "task.create", ...fields, schedule, webhook: true };
const draft = { title: "Bridge", brief: "Map it.", why: "Find a crossing.", kind: "once", model: "haiku", estimateUsd: 0.1 } as const;
const accept = (idea: Idea) => ({ type: "idea.accept", ideaId: idea.id, ...fields, schedule: idea.schedule });
const generate = { type: "idea.generate" };
const update = { type: "settings.update", speechVoice: SPEECH_VOICES[1]!.id, sessionIdleHours: 7 };
const reset = { type: "settings.update", reset: ["sessionIdleHours", "speechVoice"] };
const save = { type: "rules.save", text: "# Routes\n", version: hash("") };
const note = { name: "Route", description: "Preferred crossing", kind: "project", body: "Use the bridge." };
const add = { type: "memory.create", ...note };
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const caughtUp = "event: caught-up\ndata: {}\n\n";

function fixture(t: TestContext) {
  mkdirSync(workspace, { mode: 0o700 });
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const trigger = devices.createDevice("trigger", "trigger");
  const computer = devices.createDevice("computer", "computer");

  async function open(mode: "create" | "resume") {
    const service = await openPairedCommands({ directory, owner, mode });
    const server = createServer(service.handle);
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await service.close();
    }
    t.after(close);
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";

    function api(path: string, body?: unknown, token = owner.token, signal = timeout(), after = 0) {
      return fetch(url + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body), signal,
        headers: {
          Authorization: "Bearer " + token, "Content-Type": "application/json",
          "Alfred-Device-Id": owner.id, "Last-Event-ID": String(after),
        },
      });
    }
    async function get(path: string) {
      const response = await api(path);
      assert.equal(response.status, 200);
      return response.json();
    }
    async function post(command: unknown, token = owner.token) {
      const response = await api("commands", command, token);
      return { status: response.status, body: await response.json() };
    }
    async function send(command: unknown, status: number, expected?: unknown) {
      const reply = await post(command);
      assert.equal(reply.status, status, JSON.stringify(reply.body));
      if (expected !== undefined) assert.deepEqual(reply.body, expected);
      return reply.body;
    }
    async function cursors(history: Event[]) {
      assert.deepEqual(service.feed.readSince(0), history);
      const health = await request(service.socket, "GET", "/health", undefined, { signal: timeout() });
      assert.deepEqual(JSON.parse(health.body), { ok: true, lastEventId: history.length });
      for (let cursor = 0; cursor <= history.length; cursor++) {
        const response = await api("events?after=999", undefined, owner.token, timeout(), cursor);
        assert.equal(response.status, 200);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let text = "";
        try {
          while (!text.includes(caughtUp)) {
            const part = await reader.read();
            assert.ok(!part.done);
            text += part.value;
          }
        } finally {
          await reader.cancel();
        }
        let expected = ": ping\n\n";
        for (const event of history.slice(cursor)) {
          const data = JSON.stringify(EventSchema.parse(event));
          expected += "id: " + event.id + "\nevent: " + event.type + "\ndata: " + data + "\n\n";
        }
        assert.equal(text, expected + caughtUp);
      }
    }
    return { ...service, server, close, api, get, post, send, cursors };
  }
  return { devices, owner, other, computer, trigger, open };
}

type Service = Awaited<ReturnType<ReturnType<typeof fixture>["open"]>>;

async function catalogs(service: Service, tasks: Task[], ideas: Idea[], lastGeneration?: IdeaGeneration) {
  assert.deepEqual(service.tasks.list(), tasks);
  assert.deepEqual(service.ideas.list(), ideas);
  assert.deepEqual(service.ideas.lastGeneration(), lastGeneration);
  assert.equal(service.ideas.generatingRunId(), undefined);
  assert.deepEqual(await service.get("tasks"), { timeZone: zone, tasks });
  assert.deepEqual(await service.get("ideas"), { ideas, ...(lastGeneration && { lastGeneration }) });
  for (const task of tasks) assert.deepEqual(await service.get("tasks/" + task.id), { task, runs: [] });
}

test("manual admission and competing accepts keep one task per idea through a lost reply and every app cursor", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  await a.send({ type: "task.run", taskId: "zzzzzz" }, 404, { error: "no task zzzzzz" });
  const created = await a.send(create, 201);
  const { task } = TaskResultSchema.parse(created);
  assert.deepEqual(created, { task: a.tasks.get(task.id) });
  assert.equal(task.status, "active");
  assert.equal(task.origin, "manual");
  const run = { type: "task.run", taskId: task.id, payload: "East" };
  assert.deepEqual(await a.post(run, f.trigger.token), { status: 403, body: { error: "an authorized app device is required" } });
  const edit = { type: "task.update", taskId: task.id };
  const changed = { ...task, title: "Footbridges" };
  await a.send({ ...edit, title: changed.title }, 200, { task: changed });
  const { nextRunAt, ...rest } = changed;
  assert.ok(nextRunAt);
  const paused = { ...rest, status: "paused" } as const;
  await a.send({ ...edit, status: "paused" }, 200, { task: paused });
  await a.send(run, 202, { accepted: true });
  assert.deepEqual(a.runs, [{ taskId: task.id, payload: run.payload }]);
  const generated = await a.send(generate, 202);
  const { runId } = IdeaGenerationAcceptedSchema.parse(generated);
  assert.deepEqual(generated, { runId: a.ideas.generatingRunId() });
  assert.deepEqual(await a.get("ideas"), { ideas: [], generatingRunId: runId });
  await a.send(generate, 409, { error: "ideas are being generated" });
  const [single, recurring, third] = a.ideas.add([draft, { ...draft, kind: "recurring", schedule }, { ...draft, title: "Ford" }], runId);
  assert.ok(single && recurring && third);
  a.ideas.finishGeneration(runId, { trigger: "requested", status: "done", added: 3, note: "Three choices." });
  const generation = a.ideas.lastGeneration();
  assert.equal(generation?.added, 3);
  await a.send({ ...accept(single), schedule: { kind: "once", at: "2020-01-01T00:00:00Z" } }, 400, {
    error: "A one-time task's time has already passed; choose a later time.",
  });
  await a.send(save, 200, { text: save.text, version: hash(save.text), maxBytes: 8192 });
  const [left, right] = await Promise.all([
    a.post(accept(single)), a.post(accept(single)),
    a.send({ ...save, text: "Stale" }, 409, { error: "version: not the current version of ALFRED.md" }),
  ]);
  const winner = left.status === 200 ? left : right;
  const loser = left.status === 200 ? right : left;
  assert.equal(winner.status, 200);
  assert.deepEqual(loser, { status: 409, body: { error: "the idea is accepted" } });
  const onceTask = IdeaAcceptedSchema.parse(winner.body).task;
  const accepted = { ...single, state: "accepted", taskId: onceTask.id } as const;
  assert.deepEqual(winner.body, { idea: accepted, task: a.tasks.get(onceTask.id) });
  const at = new Date(Date.parse(onceTask.createdAt) + 60_000).toISOString();
  assert.deepEqual(onceTask.schedule, { kind: "once", at });
  assert.equal(onceTask.nextRunAt, at);
  assert.equal(onceTask.status, "active");
  const lost = new AbortController();
  const detach = a.feed.subscribe(event => {
    if (event.type === "idea.updated" && event.data.id === recurring.id && event.data.state === "accepted") lost.abort();
  });
  await assert.rejects(a.api("commands", accept(recurring), f.owner.token, lost.signal), { name: "AbortError" });
  detach();
  const repeated = a.ideas.get(recurring.id);
  assert.ok(repeated?.taskId);
  const repeatTask = a.tasks.get(repeated.taskId);
  assert.ok(repeatTask);
  assert.deepEqual(repeated, { ...recurring, state: "accepted", taskId: repeatTask.id });
  assert.deepEqual(repeatTask.schedule, schedule);
  assert.equal(repeatTask.origin, "idea");
  assert.equal(repeatTask.status, "active");
  const rejection = { reason: "not-now", note: "Closed for repairs." } as const;
  const rejected = { ...third, state: "rejected", rejection } as const;
  const reject = { type: "idea.reject", ideaId: third.id, ...rejection };
  await a.send(reject, 200, { idea: rejected });
  await a.send(reject, 409, { error: "the idea is rejected" });
  const tasks = [repeatTask, onceTask, paused];
  const ideas = [accepted, repeated, rejected];
  const history = a.changes.readSince(0);
  assert.deepEqual(history.map(event => [event.type, event.data]), [
    ["task.updated", task], ["task.updated", changed], ["task.updated", paused],
    ["idea.updated", single], ["idea.updated", recurring], ["idea.updated", third],
    ["task.updated", onceTask], ["idea.updated", accepted], ["task.updated", repeatTask], ["idea.updated", repeated],
    ["idea.updated", rejected],
  ]);
  await catalogs(a, tasks, ideas, generation);
  await a.cursors(history);
  await a.close();
  const b = await f.open("resume");
  await b.send(accept(recurring), 409, { error: "the idea is accepted" });
  await b.send(accept(third), 409, { error: "the idea is rejected" });
  assert.deepEqual(b.ideas.lastGeneration(), generation);
  await catalogs(b, tasks, ideas, generation);
  await b.cursors(history);
  assert.deepEqual(a.runs, [{ taskId: task.id, payload: run.payload }]);
  assert.deepEqual(a.generations, ["requested"]);
  assert.deepEqual(b.runs, []);
  assert.deepEqual(b.generations, []);
});

test("a disconnected reader and an old answer cannot repeat an interleaved reply or authorize a change", { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const a = await f.open("create");
  const stream = await a.api("events");
  assert.equal(stream.status, 200);
  const done = Promise.withResolvers<void>();
  const live: Event[] = [];
  const detach = a.feed.subscribe(event => {
    if ("id" in event) live.push(event);
    if (event.type === "run.updated" && event.data.status === "done") done.resolve();
  });
  const message = { type: "message.send", clientId: "history", text: "Which crossing?" };
  await a.send(create, 201);
  await stream.body!.cancel();
  await a.send(message, 202, { accepted: true });
  await done.promise;
  await a.send(update, 200);
  detach();
  assert.deepEqual(live.map(event => event.type), [
    "task.updated", "message.created", "run.updated", "message.created", "run.updated", "settings.updated",
  ]);
  const reply = live[3];
  assert.ok(reply?.type === "message.created" && reply.data.direction === "out" && reply.data.text === "Received.");
  const recorded = new URL("../../../fixtures/api/events/question-answered.json", import.meta.url);
  const event = EventSchema.parse(JSON.parse(readFileSync(recorded, "utf8")));
  assert.ok(event.type === "question.answered");
  const tap = { type: "question.answer", questionId: event.data.id, answers: event.data.answers };
  const refused = { error: "no open question " + tap.questionId };
  await a.send(tap, 404, refused);
  await a.cursors(live);
  await a.close();
  const b = await f.open("resume");
  await b.send(tap, 404, refused);
  await b.send(message, 200, { accepted: false, duplicate: true });
  await b.cursors(live);
  assert.equal(b.tasks.list().length, 1);
  assert.deepEqual(b.runs, []);
  assert.deepEqual(readdirSync(workspace), []);
});

test("settings reset once, while rules and memory keep their real versions and lock without advancing the cursor", async t => {
  const f = fixture(t);
  const unrelated = join(workspace, "notes", "ALFRED.md");
  mkdirSync(join(workspace, "notes"));
  writeFileSync(unrelated, "Keep this.\n");
  const a = await f.open("create");
  const original = SettingsDetailSchema.parse(await a.get("settings"));
  assert.equal(original.settings.memoryScanMinutes, 0);
  assert.equal(original.settings.ideasAt, null);
  const selected = {
    ...original.settings, sessionIdleHours: update.sessionIdleHours, speechVoice: update.speechVoice,
    overridden: ["sessionIdleHours", "speechVoice"],
  };
  for (const command of [{ ...update, model: "opus" }, { ...reset, reset: [...reset.reset, "ideasAt"] }]) {
    await a.send(command, 400, { error: "Only the speech voice and session idle hours can change" });
  }
  await a.send({ ...update, speechVoice: "not-offered" }, 400, { error: "speechVoice: not one of the offered voices" });
  assert.deepEqual(await a.get("settings"), original);
  await a.send(update, 200, { settings: selected });
  await a.send(update, 200, { settings: selected });
  assert.deepEqual(await a.get("settings"), { ...original, settings: selected });
  const initial = RulesSchema.parse(await a.get("rules"));
  assert.deepEqual(initial, { text: "", version: hash(""), maxBytes: 8192 });
  const saved = { ...initial, text: save.text, version: hash(save.text) };
  await a.send(save, 200, saved);
  assert.deepEqual(await a.get("rules"), saved);
  const file = "route.md";
  const path = join(workspace, "memory", file);
  const created = await a.send(add, 201);
  const { memory } = MemoryResultSchema.parse(created);
  assert.deepEqual(created, { memory: { ...note, file, updated: memory.updated, version: hash(readFileSync(path)) } });
  assert.deepEqual(await a.get("memories"), { memories: [memory], promptCount: 1 });
  const modify = { type: "memory.update", file, version: memory.version, ...note, body: "Take the ferry." };
  const remove = { type: "memory.delete", file, version: memory.version };
  const scan = new MemoryLock(join(state, "memory.lock"));
  assert.ok(scan.tryAcquire("scan"));
  try {
    await a.send(modify, 409, { error: "Alfred is tidying memory right now; try again shortly." });
    assert.deepEqual(await a.get("memories"), { memories: [memory], promptCount: 1 });
  } finally {
    scan.release();
  }
  const edited = await a.send(modify, 200);
  const bytes = readFileSync(path);
  const latest = { ...memory, body: modify.body, version: hash(bytes), updated: MemoryResultSchema.parse(edited).memory.updated };
  assert.notEqual(latest.version, memory.version);
  assert.deepEqual(edited, { memory: latest });
  const head = await a.versions.head();
  assert.ok(head);
  assert.deepEqual(await a.versions.show(head, "memory/" + file), bytes);
  assert.equal((await a.versions.show(head, "ALFRED.md"))?.toString(), save.text);
  const history = a.changes.readSince(0);
  assert.deepEqual(history.map(event => [event.type, event.data]), [["settings.updated", selected]]);
  await a.cursors(history);
  await a.close();

  const b = await f.open("resume");
  assert.deepEqual(await b.get("settings"), { ...original, settings: selected });
  assert.deepEqual(await b.get("rules"), saved);
  assert.deepEqual(await b.get("memories"), { memories: [latest], promptCount: 1 });
  await b.send(save, 409, { error: "version: not the current version of ALFRED.md" });
  for (const command of [modify, remove]) {
    await b.send(command, 409, { error: "version: not the current version of " + file });
  }
  assert.equal(await b.versions.head(), head);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(readFileSync(join(workspace, "ALFRED.md"), "utf8"), save.text);
  await b.cursors(history);
  const current = { ...remove, version: latest.version };
  await b.send(current, 200, { deleted: true });
  await b.send(current, 404, { error: "no memory " + file });
  assert.deepEqual(await b.get("memories"), { memories: [], promptCount: 0 });
  assert.ok(!existsSync(path));
  assert.deepEqual(readFileSync(join(workspace, ".trash", "memory", file)), bytes);
  assert.doesNotMatch(readFileSync(join(workspace, "memory", "MEMORY.md"), "utf8"), /route\.md/);
  await b.send(reset, 200, { settings: original.settings });
  assert.deepEqual(await b.get("settings"), original);
  const tail = b.changes.readSince(1);
  assert.deepEqual(tail.map(event => [event.type, event.data]), [["settings.updated", original.settings]]);
  await b.cursors([...history, ...tail]);
  await b.close();
  const c = await f.open("resume");
  assert.deepEqual(await c.get("settings"), original);
  assert.deepEqual(await c.get("rules"), saved);
  assert.deepEqual(await c.get("memories"), { memories: [], promptCount: 0 });
  assert.equal(readFileSync(unrelated, "utf8"), "Keep this.\n");
  await c.cursors([...history, ...tail]);
});

test("the paired app is checked again between workbench authentication and command execution", async t => {
  const f = fixture(t);
  for (const owner of [f.computer, f.trigger, { ...f.owner, id: f.other.id }]) {
    await assert.rejects(openPairedCommands({ directory, mode: "create", owner }));
  }
  const a = await f.open("create");
  const [idea] = a.ideas.add([draft], "m7x2zd");
  assert.ok(idea);
  const commands = [create, generate, accept(idea), update, save, add];
  for (const [device, error] of [
    [f.other, "This app device is not authorized."], [f.trigger, "This device may only run webhook tasks."],
    [f.computer, "This device may only use the runner routes."],
  ] as const) {
    for (const command of commands) {
      assert.deepEqual(await a.post(command, device.token), { status: 403, body: { error } });
    }
  }
  const direct = await request(a.socket, "POST", "/commands", create, { signal: timeout() });
  assert.equal(direct.status, 403);
  const upload = await request(a.socket, "POST", "/uploads?name=test.md", Buffer.from("Refuse"), { signal: timeout() });
  assert.equal(upload.status, 403);
  assert.deepEqual(JSON.parse(upload.body), { error: "an authorized app device is required" });
  await a.send({ ...create, botId: "guide" }, 503, { error: "bots are not available" });
  const answer = { type: "question.answer", questionId: "write-m7x2zd", answers: { "Save it?": "确认" } };
  await a.send(answer, 404, { error: "no open question " + answer.questionId });
  await a.cursors(a.changes.readSince(0));
  a.server.once("request", () => f.devices.revokeDevice(f.owner.id));
  await a.send(accept(idea), 403, { error: "an authorized app device is required" });
  for (const command of commands) await a.send(command, 401, { error: "A paired device's token is required." });
  assert.deepEqual(a.runs, []);
  assert.deepEqual(a.generations, []);
  assert.deepEqual(a.tasks.list(), []);
  assert.deepEqual(a.ideas.list(), [idea]);
  assert.deepEqual(a.settings.get().overridden, []);
  assert.deepEqual(readdirSync(workspace), []);
  assert.equal(a.changes.lastId(), 1);
  await a.close();
  for (const owner of [f.owner, f.other]) await assert.rejects(openPairedCommands({ directory, mode: "resume", owner }));
});

test("an interrupted feed commit recovers the writer's accepted idea and only its missing tail", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  const [idea] = a.ideas.add([draft], "m7x2zd");
  assert.ok(idea);
  const database = join(directory, "feed.sqlite");
  a.changes.subscribe(event => {
    if (event.type === "task.updated") chmodSync(database, 0o644);
  });
  await a.send(accept(idea), 500, { error: "internal error" });
  chmodSync(database, 0o600);
  const history = a.changes.readSince(0);
  assert.deepEqual(history.map(event => event.type), ["idea.updated", "task.updated", "idea.updated"]);
  assert.throws(() => a.feed.lastId());
  await a.close();
  const b = await f.open("resume");
  await b.send(accept(idea), 409, { error: "the idea is accepted" });
  const tasks = b.tasks.list();
  assert.equal(tasks.length, 1);
  await catalogs(b, tasks, [{ ...idea, state: "accepted", taskId: tasks[0]!.id }]);
  await b.cursors(history);
});

test("a missing source event cannot be acknowledged or reconstructed by replay", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  t.mock.method(a.changes, "append", () => undefined);
  await a.send(update, 500, { error: "internal error" });
  assert.equal(a.settings.get().sessionIdleHours, update.sessionIdleHours);
  assert.equal(a.changes.lastId(), 0);
  assert.equal(a.feed.lastId(), 0);
  await a.close();
  await assert.rejects(f.open("resume"), /Incomplete command/);
});

test("a failed second store write stops new accepts without hiding the first writer's result", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  const [idea] = a.ideas.add([draft], "m7x2zd");
  assert.ok(idea);
  mkdirSync(IDEAS_FILE + "." + process.pid + ".tmp");
  await a.send(accept(idea), 500, { error: "internal error" });
  const retry = await a.api("commands", accept(idea));
  assert.equal(retry.status, 503);
  await retry.body?.cancel();
  assert.deepEqual(a.ideas.list(), [idea]);
  assert.equal(a.tasks.list().length, 1);
  assert.deepEqual(a.changes.readSince(0).map(event => event.type), ["idea.updated", "task.updated"]);
  await a.close();
  await assert.rejects(f.open("resume"), /Incomplete command/);
});

function interrupt(owner: { id: string; token: string }, command: unknown, point: string) {
  const file = join(import.meta.dirname, "fixtures", "interrupt-paired.ts");
  const child = spawnSync(process.execPath, [file], {
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace },
    input: JSON.stringify({ owner, command, point }), encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
  });
  assert.ifError(child.error);
  assert.equal(child.status, 37, child.stderr);
  return new EventLog(join(directory, "changes.jsonl")).readSince(0);
}

for (const point of ["before", "unpublished", "between", "second", "complete", "contradictory"]) {
  test("paired acceptance after process exit at " + point + " never creates a second task", async t => {
    const f = fixture(t);
    const a = await f.open("create");
    const [idea] = a.ideas.add([draft], "m7x2zd");
    assert.ok(idea);
    await a.close();
    const command = accept(idea);
    const history = interrupt(f.owner, command, point === "contradictory" ? "complete" : point);
    const { tasks } = readTaskList();
    const closed = point === "second" || point === "complete" || point === "contradictory";
    assert.equal(tasks.length, point === "before" ? 0 : 1);
    const final = { ...idea, state: "accepted", taskId: tasks[0]?.id };
    assert.deepEqual(readIdeaList(), { ideas: [closed ? final : idea] });
    const expected = ["idea.updated"];
    if (point !== "before" && point !== "unpublished") expected.push("task.updated");
    if (point === "complete" || point === "contradictory") expected.push("idea.updated");
    assert.deepEqual(history.map(event => event.type), expected);
    if (point === "contradictory") writeJson(IDEAS_FILE, { ideas: [idea] });
    if (point !== "before" && point !== "complete") {
      for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(f.open("resume"), /Incomplete command/);
      assert.deepEqual(readTaskList().tasks, tasks);
      assert.deepEqual(new EventLog(join(directory, "changes.jsonl")).readSince(0), history);
      return;
    }
    const b = await f.open("resume");
    await b.cursors(history);
    if (point === "before") {
      const accepted = IdeaAcceptedSchema.parse(await b.send(command, 200));
      assert.equal(accepted.idea.id, idea.id);
    }
    await b.send(command, 409, { error: "the idea is accepted" });
    const committed = b.changes.readSince(0);
    assert.deepEqual(committed.map(event => event.type), ["idea.updated", "task.updated", "idea.updated"]);
    const [task] = b.tasks.list();
    assert.ok(task);
    await b.close();
    const c = await f.open("resume");
    await c.send(command, 409, { error: "the idea is accepted" });
    await catalogs(c, [task], [{ ...idea, state: "accepted", taskId: task.id }]);
    await c.cursors(committed);
  });
}

for (const command of [create, update, { type: "idea.reject", reason: "not-now" }]) {
  test(command.type + " cannot resume after a process exit after the write and before its event", async t => {
    const f = fixture(t);
    const a = await f.open("create");
    const [idea] = a.ideas.add([draft], "m7x2zd");
    assert.ok(idea);
    await a.close();
    const body = command.type === "idea.reject" ? { ...command, ideaId: idea.id } : command;
    const events = interrupt(f.owner, body, "unpublished");
    assert.deepEqual(events.map(event => event.type), ["idea.updated"]);
    await assert.rejects(f.open("resume"), /Incomplete command/);
  });
}

function fullCatalog() {
  const events = new EventLog(join(directory, "changes.jsonl"));
  const ideas = new IdeaStore({ events, now: policy.now });
  const drafts = Array.from({ length: MAX_CLOSED_IDEAS + 1 }, (_, index) => ({ ...draft, title: "Path " + index }));
  const items = ideas.add(drafts, "m7x2zd");
  assert.equal(items.length, 201);
  const last = items.pop()!;
  const kept = items.map(item => ideas.reject(item.id, { reason: "not-now" })!);
  assert.equal(kept.length, 200);
  return { last, kept, cursor: events.lastId() };
}

for (const action of ["accept", "reject"]) {
  test("the native retention limit keeps the final " + action + " event after removing the idea", async t => {
    const f = fixture(t);
    const { last, kept, cursor } = fullCatalog();
    const a = await f.open("create");
    const reject = { type: "idea.reject", ideaId: last.id, reason: "not-now" };
    const command = action === "accept" ? accept(last) : reject;
    const body = await a.send(command, 200);
    const tasks = a.tasks.list();
    assert.equal(tasks.length, Number(action === "accept"));
    const history = a.changes.readSince(cursor);
    if (action === "accept") {
      const idea = { ...last, state: "accepted", taskId: tasks[0]!.id };
      assert.deepEqual(body, { idea, task: tasks[0] });
      assert.deepEqual(history.map(event => [event.type, event.data]), [["task.updated", tasks[0]], ["idea.updated", idea]]);
    } else {
      const idea = { ...last, state: "rejected", rejection: { reason: reject.reason } };
      assert.deepEqual(body, { idea });
      assert.deepEqual(history.map(event => [event.type, event.data]), [["idea.updated", idea]]);
    }
    await catalogs(a, tasks, kept);
    assert.deepEqual(a.feed.readSince(cursor), history);
    await a.close();
    const b = await f.open("resume");
    await b.send(command, 404, { error: "no idea " + last.id });
    await catalogs(b, tasks, kept);
    assert.deepEqual(b.feed.readSince(cursor), history);
  });
}

test("a pruned idea must leave exactly the native retained records across process exit", async t => {
  const f = fixture(t);
  const { last, kept } = fullCatalog();
  const a = await f.open("create");
  await a.close();
  const command = accept(last);
  const events = interrupt(f.owner, command, "complete");
  assert.deepEqual(readIdeaList(), { ideas: kept });
  const changed = [...kept];
  changed[0] = { ...changed[0]!, title: "Another route" };
  writeJson(IDEAS_FILE, { ideas: changed });
  await assert.rejects(f.open("resume"), /Incomplete command/);
  writeJson(IDEAS_FILE, { ideas: kept });
  const b = await f.open("resume");
  await b.send(command, 404, { error: "no idea " + last.id });
  assert.deepEqual(b.feed.readSince(0), events);
  assert.equal(b.tasks.list().length, 1);
});

test("a synchronous feed read failure stops the service before another owner write", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  const database = join(directory, "feed.sqlite");
  chmodSync(database, 0o644);
  const failed = await request(a.socket, "GET", "/health", undefined, { signal: timeout() });
  assert.equal(failed.status, 500);
  chmodSync(database, 0o600);
  for (const command of [create, update, save, add, generate]) {
    const response = await a.api("commands", command);
    await response.body?.cancel();
    assert.equal(response.status, 503);
  }
  assert.deepEqual(a.tasks.list(), []);
  assert.equal(a.changes.lastId(), 0);
  assert.deepEqual(readdirSync(workspace), []);
  await a.close();
  const b = await f.open("resume");
  await b.cursors([]);
});

test("a failed settings mirror rebuilds from the exact override and event without publishing another change", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  const initial = SettingsDetailSchema.parse(await a.get("settings"));
  const obstacle = SETTINGS_MIRROR_FILE + "." + process.pid + ".tmp";
  mkdirSync(obstacle);
  const expected = { ...initial.settings, sessionIdleHours: 7, overridden: ["sessionIdleHours"] };
  await a.send({ type: "settings.update", sessionIdleHours: 7 }, 200, { settings: expected });
  assert.deepEqual(JSON.parse(readFileSync(SETTINGS_MIRROR_FILE, "utf8")), initial.settings);
  assert.deepEqual(JSON.parse(readFileSync(SETTINGS_FILE, "utf8")), { sessionIdleHours: 7 });
  const events = a.changes.readSince(0);
  assert.deepEqual(events.map(event => [event.type, event.data]), [["settings.updated", expected]]);
  rmSync(obstacle, { recursive: true });
  await a.close();
  const b = await f.open("resume");
  assert.deepEqual(await b.get("settings"), { ...initial, settings: expected });
  await b.cursors(events);
  await b.close();
  for (const content of ["", "invalid", '{"sessionIdleHours":8}']) {
    if (content) writeFileSync(SETTINGS_FILE, content);
    else rmSync(SETTINGS_FILE);
    await assert.rejects(f.open("resume"));
  }
});

test("an override without its original source event cannot resume", async t => {
  const f = fixture(t);
  const a = await f.open("create");
  await a.close();
  writeJson(SETTINGS_FILE, { sessionIdleHours: 7 });
  await assert.rejects(f.open("resume"));
});
