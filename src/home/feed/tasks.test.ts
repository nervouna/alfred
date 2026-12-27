import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

import { EventSchema, LiveEventSchema, TaskDetailSchema, TaskListSchema, TaskResultSchema, type Event } from "../../api/schema.ts";
import type { Occurrence, Receipt } from "../initiative/index.ts";
import type { ModelRequest } from "../models/index.ts";

const directory = mkdtempSync(join(realpathSync(tmpdir()), "task-feed-"));
const workspace = join(directory, "workspace");
const socket = join(directory, "api.sock");
process.env.ALFRED_STATE_DIR = join(directory, "state");
process.env.ALFRED_WORKSPACE = workspace;
mkdirSync(workspace, { mode: 0o700 });
after(() => rmSync(directory, { recursive: true, force: true }));

const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { taskCommands } = await import("../../tasks/commands.ts");
const { TaskStore } = await import("../../tasks/store.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { notificationFor } = await import("../../workbench/push.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { Budget } = await import("../budget/index.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { Initiative } = await import("../initiative/index.ts");
const { ModelPolicy } = await import("../models/index.ts");
const { alpha, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { AppFeed } = await import("./index.ts");

const timeout = () => AbortSignal.timeout(15_000);
const caughtUp = "event: caught-up\ndata: {}\n\n";
const identity = { owner: "owner", bot: "alfred" };
const destination = { provider: "synthetic", model: "haiku" };

function stream(response: Response) {
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const deltas: string[] = [];
  let pending = "";
  async function read(until?: number) {
    const events: Event[] = [];
    for (;;) {
      while (!pending.includes("\n\n")) {
        const part = await reader.read();
        assert.ok(!part.done);
        pending += part.value;
      }
      const end = pending.indexOf("\n\n") + 2;
      const frame = pending.slice(0, end);
      pending = pending.slice(end);
      if (frame === ": ping\n\n") continue;
      if (frame === caughtUp) {
        assert.equal(until, undefined);
        return events;
      }
      assert.doesNotMatch(frame, /PRIVATE-/);
      const body = JSON.parse(frame.slice(frame.indexOf("data: ") + 6));
      if (!frame.startsWith("id: ")) {
        const live = LiveEventSchema.parse(body);
        assert.ok(until && live.type === "message.delta");
        deltas.push(live.data.text);
        continue;
      }
      const event = EventSchema.parse(body);
      assert.equal(frame, "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
      events.push(event);
      if (event.id === until) return events;
    }
  }
  return { read, deltas, close: () => reader.cancel() };
}

test("the paired app edits one task and reconnects between the delivered run and its reply during a chat", async t => {
  const devices = new DeviceStore(join(directory, "devices"));
  const phone = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("computer", "computer");
  const trigger = devices.createDevice("trigger", "trigger");
  const clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  const now = () => new Date(clock.at);
  const grants = new Map<string, Occurrence>();
  const calls: string[] = [];
  const errors: Error[] = [];
  const foreground: unknown[] = [];
  const release = Promise.withResolvers<void>();
  const reply = { result: { kind: "message", text: "Route changed." }, micros: 20 };
  const adapter = {
    ...destination, boundMicros: 40,
    answer: async (): Promise<Receipt> => reply,
    invoke(_request: ModelRequest, attempt: string) {
      calls.push(attempt);
      return adapter.answer();
    },
  };
  const unexpected = t.mock.fn(() => { throw new Error("Manual occurrences only"); });
  async function open(mode: "create" | "resume") {
    const hub = new JobHub();
    const runtime = piRuntime(async input => {
      foreground.push(messages(input).at(-1)?.content);
      await release.promise;
      return { kind: "answer", text: "Chat complete." };
    });
    const home = new TurnHome({
      directory, token: phone.token, policy, runtime, runCapMicros: 20_000,
      computer: { id: computer.id, hub, unlocked: () => false },
    });
    const gateway = homeGateway(home, alpha);
    const store = new EventLog(join(directory, "changes.jsonl"));
    const tasks = new TaskStore({ events: store, now });
    const db = new DatabaseSync(join(directory, "side.sqlite"));
    const budget = new Budget(db, { now, limits: () => ({ timeZone: "UTC", dayMicros: 500, monthMicros: 500 }) });
    const models = new ModelPolicy(db, () => clock.at);
    const options = { ...identity, db, tasks, taskEvents: store, models, budget, adapter, now, grant: (id: string) => grants.get(id) };
    const initiative = new Initiative(options);
    const isolated = new Initiative({ ...options, bot: "iris" });
    if (mode === "create") {
      for (const bot of ["alfred", "iris"]) {
        const assignment = { principal: identity.owner, bot, conversation: "initiative", role: "primary", turn: "seed" } as const;
        const card = models.propose(assignment, { ...destination, disclose: ["project"] }, clock.at + 100);
        assert.ok(models.ownerDecision(card, "accept"));
      }
    }
    const feed = new AppFeed({
      database: join(directory, "feed.sqlite"), mode,
      binding: { ...identity, home: "chat", store: "changes", initiative: "side" },
      home: gateway.events, store, initiative, onError: error => { errors.push(error); },
    });
    const server = createServer(createHandler({ workspace, devices, appDeviceId: phone.id, apiSocket: socket }));
    let closeApi: (() => Promise<void>) | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      release.resolve();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await closeApi?.();
      feed.close();
      initiative.close();
      isolated.close();
      db.close();
      hub.close();
      await home.close();
    }
    t.after(close);
    closeApi = await startApi({
      socket, ...gateway, events: feed, pageSize: 1,
      tasks: taskCommands(tasks, { runTask: unexpected, taskBusy: unexpected }),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";
    function api(path: string, body?: unknown, token = phone.token, after = 0) {
      return fetch(url + path, {
        signal: timeout(), method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Last-Event-ID": String(after) },
      });
    }
    async function edit(body: unknown, status = 200) {
      const response = await api("commands", body);
      assert.equal(response.status, status);
      const { task } = TaskResultSchema.parse(await response.json());
      assert.deepEqual(task, tasks.get(task.id));
      const detail = await api("tasks/" + task.id);
      assert.equal(detail.status, 200);
      assert.deepEqual(TaskDetailSchema.parse(await detail.json()).task, task);
      return task;
    }
    async function replay(after = 0) {
      const client = stream(await api("events?after=999", undefined, phone.token, after));
      try {
        return await client.read();
      } finally {
        await client.close();
      }
    }
    function due() {
      clock.at += 3_600_000;
      const list = tasks.takeDue();
      assert.equal(list.length, 1);
      const { task, scheduledAt } = list[0]!;
      const grant: Occurrence = {
        ...identity, ...destination, actor: "main", source: "task", grantId: "PRIVATE-" + clock.at,
        taskEventId: store.lastId(), id: task.id, model: task.model, instruction: task.brief,
        maxMicros: 40, scheduledAt: scheduledAt.getTime(), expiresAt: clock.at + 100,
      };
      grants.set(grant.grantId, grant);
      return initiative.queue(grant);
    }
    return { api, edit, replay, due, feed, close, initiative, isolated, budget, store, tasks, chat: gateway.events };
  }

  const first = await open("create");
  const create = { type: "task.create", title: "Route", brief: "Check route.", schedule: { kind: "interval", hours: 1 } };
  for (const device of [other, trigger, computer]) {
    for (const path of ["events", "tasks", "commands"]) {
      const response = await first.api(path, path === "commands" ? create : undefined, device.token);
      await response.body?.cancel();
      assert.equal(response.status, 403);
    }
  }
  const client = stream(await first.api("events"));
  assert.deepEqual(await client.read(), []);
  const task = await first.edit(create, 201);
  const update = { type: "task.update", taskId: task.id };
  const paused = first.due();
  await first.edit({ ...update, status: "paused" });
  assert.equal(await first.initiative.run(paused), "stopped");
  assert.equal(calls.length, 0);
  await first.edit({ ...update, status: "active", title: "New route" });
  const chat = await first.api("commands", { type: "message.send", text: "Check", clientId: "check" });
  await chat.body?.cancel();
  assert.equal(chat.status, 202);
  const live = await client.read(6);
  const silent = first.due();
  adapter.answer = async () => ({ result: { kind: "quiet", note: "No change." }, micros: 10 });
  assert.equal(await first.initiative.run(silent), "quiet");
  assert.equal(first.feed.lastId(), 8);
  const privateWake: Occurrence = {
    owner: identity.owner, bot: "iris", ...destination, actor: "main", source: "wake",
    id: "private", grantId: "PRIVATE-iris", maxMicros: 40, instruction: "Inspect.",
    scheduledAt: clock.at, expiresAt: clock.at + 100,
  };
  grants.set(privateWake.grantId, privateWake);
  adapter.answer = async () => ({ result: { kind: "message", text: "PRIVATE-iris" }, micros: 15 });
  assert.equal(await first.isolated.run(first.isolated.queue(privateWake)), "message");
  assert.equal(first.isolated.events().length, 2);
  assert.equal(first.feed.lastId(), 8);
  adapter.answer = async () => reply;
  const delivered = first.due();
  assert.equal(await first.initiative.run(delivered), "message");
  live.push(...await client.read(10));
  await client.close();
  assert.equal(first.feed.lastId(), 11);
  const reconnect = stream(await first.api("events?after=999", undefined, phone.token, 10));
  const tail = await reconnect.read();
  assert.deepEqual(tail.map(event => event.type), ["message.created"]);
  live.push(...tail);
  const held = Promise.withResolvers<Receipt>();
  adapter.answer = () => held.promise;
  const revoked = first.due();
  const pending = first.initiative.run(revoked);
  assert.equal(calls.length, 4);
  grants.clear();
  held.resolve(reply);
  assert.equal(await pending, "stopped");
  assert.equal(first.feed.lastId(), 12);
  release.resolve();
  live.push(...await reconnect.read(14));
  assert.equal(reconnect.deltas.join(""), "Chat complete.");
  await reconnect.close();

  const changes = first.store.readSince(0);
  const chatEvents = first.chat.readSince(0);
  const results = first.initiative.events();
  assert.deepEqual(results.map(event => event.type), ["run.updated", "run.updated", "message.created"]);
  assert.ok(results[0]?.type === "run.updated" && results[0].data.quietNote === "No change." && results[0].data.id === silent);
  assert.ok(results[2]?.type === "message.created" && results[2].data.runId === delivered && results[2].data.taskId === task.id);
  const expected = [
    ...changes.slice(0, 4), ...chatEvents.slice(0, 2), changes[4]!, results[0], changes[5]!,
    ...results.slice(1), changes[6]!, ...chatEvents.slice(2),
  ].map((event, i) => ({ ...event, id: i + 1 }));
  assert.deepEqual(live, expected);
  assert.deepEqual(await first.replay(), expected);
  const notifications = live.flatMap(event => notificationFor(event) ?? []);
  assert.deepEqual(notifications.map(note => [note.eventId, note.aps.alert.body]), [[11, reply.result.text], [13, "Chat complete."]]);
  const current = first.tasks.get(task.id);
  await first.close();
  const next = await open("resume");
  assert.deepEqual(await next.replay(), expected);
  assert.deepEqual(await next.replay(10), expected.slice(10));
  assert.deepEqual(await next.replay(14), []);
  const list = await next.api("tasks");
  assert.equal(list.status, 200);
  assert.deepEqual(TaskListSchema.parse(await list.json()).tasks, [current]);
  assert.deepEqual(next.initiative.events(), results);
  assert.equal(await next.initiative.run(delivered), "message");
  const receipts = calls.map(id => next.budget.inspect(identity.owner, id));
  assert.deepEqual(receipts.map(charge => [charge?.status, charge?.actualMicros]), [
    ["settled", 10], ["settled", 15], ["settled", 20], ["settled", 20],
  ]);
  assert.equal(next.budget.report(identity.owner, delivered).dayMicros, 65n);
  assert.deepEqual(foreground, ["Check"]);
  assert.equal(unexpected.mock.callCount(), 0);
  assert.deepEqual(errors, []);
});
