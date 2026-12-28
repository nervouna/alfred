import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { Event, Run, Settings, Task } from "../../api/schema.ts";
import type { DirectDecision, DirectHost } from "../turn/direct.ts";

const temp = fs.realpathSync(tmpdir());
const root = fs.mkdtempSync(join(temp, "run-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const directory = join(root, "home");
const state = join(temp, "run-app-" + randomUUID());
const workspace = join(directory, "workspace");
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_WORKBENCH_STATE = join(directory, "devices");

const { BotStore } = await import("../../bots/store.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { EventLog } = await import("../../events.ts");
const { envSettings } = await import("../../agent/config.ts");
const { SettingsStore } = await import("../../settings/store.ts");
const { SPEECH_VOICES } = await import("../../speech.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { notificationFor } = await import("../../workbench/push.ts");
const { AppFeed } = await import("../feed/index.ts");
const { alpha, beta, messages } = await import("../turn/fixtures.ts");
const { models, open } = await import("./app-fixture.ts");
const { openAppRunView, openRunView } = await import("./index.ts");

type Client = { url: string; token: string };

const workbench = join(state, "workbench");
const file = join(workbench, "runs.jsonl");
const timeout = () => AbortSignal.timeout(15_000);

async function get(app: Client, path: string, status = 200, token = app.token) {
  const response = await fetch(app.url + path, { headers: { Authorization: "Bearer " + token }, signal: timeout() });
  assert.equal(response.status, status);
  return response.json();
}

async function replay(app: Client, events: Event[], after = 0) {
  const response = await fetch(app.url + "events?after=999", {
    headers: { Authorization: "Bearer " + app.token, "Last-Event-ID": String(after) }, signal: timeout(),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const end = "event: caught-up\ndata: {}\n\n";
  let wire = "";
  try {
    while (!wire.includes(end)) {
      const part = await reader.read();
      assert.ok(!part.done);
      wire += part.value;
    }
  } finally {
    await reader.cancel();
  }
  let expected = ": ping\n\n";
  for (const event of events.slice(after)) {
    expected += "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";
  }
  assert.equal(wire, expected + end);
}

async function compare(app: Client, events: Event[], task: Task, settings: Settings, spend: number | null) {
  const latest = new Map<string, Run>();
  for (const event of events) {
    if (event.type === "run.updated") latest.set(event.data.id, event.data);
  }
  const runs = [...latest.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  assert.deepEqual(await get(app, "runs"), { runs: runs.slice(0, 100) });
  for (const run of runs) assert.deepEqual(await get(app, "runs/" + run.id), { run, steps: [] });
  const matching = runs.filter(run => run.taskId === task.id);
  assert.deepEqual(await get(app, "tasks/" + task.id), { task, runs: matching.slice(0, 50) });
  if (spend === null) {
    assert.deepEqual(await get(app, "settings", 503), { error: "The spend is not available." });
  } else {
    const speechVoices = SPEECH_VOICES.map(({ id, label }) => ({ id, label }));
    assert.deepEqual(await get(app, "settings"), {
      settings, speechVoices, models, spentTodayUsd: spend / 1_000_000, spentMonthUsd: spend / 1_000_000,
    });
  }
  await replay(app, events);
  const records = fs.readFileSync(file, "utf8");
  assert.deepEqual(records.trim().split("\n").map(line => JSON.parse(line)), [...latest.values()]);
  assert.doesNotMatch(records, /PRIVATE-|clientId|question\.|attemptId|operationId|Chat complete|A shorter route|steps/);
  return records;
}

async function restart(
  options: Parameters<typeof open>[0], events: Event[], task: Task, settings: Settings, total: number, original: string,
) {
  fs.renameSync(state, join(directory, "first"));
  fs.mkdirSync(state, { mode: 0o700 });
  const child = fork(join(import.meta.dirname, "restart.ts"), [], {
    env: { HOME: directory, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace, ALFRED_WORKBENCH_STATE: join(directory, "devices") },
    stdio: ["ignore", "ignore", "inherit", "ipc"], timeout: 30_000, killSignal: "SIGKILL",
  });
  const exited = once(child, "close");
  try {
    const ready = once(child, "message", { signal: timeout() });
    child.send(options);
    const [url] = await Promise.race([ready, exited.then(() => { throw new Error("Reader exited before opening"); })]);
    const app = { url, token: options.phone.token };
    assert.equal(await compare(app, events, task, settings, total), original);
    await replay(app, events, 6);
    await replay(app, events, events.length);
    child.send("close");
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

async function waitFor(session: ReturnType<typeof open>, count: number) {
  const signal = timeout();
  while (session.feed.lastId() < count) {
    signal.throwIfAborted();
    await setImmediate();
  }
  await setImmediate();
  assert.equal(session.feed.lastId(), count);
}

async function post(app: Client, body: object) {
  const response = await fetch(app.url + "commands", {
    method: "POST", body: JSON.stringify(body), signal: timeout(),
    headers: { Authorization: "Bearer " + app.token, "Content-Type": "application/json" },
  });
  await response.body?.cancel();
  assert.equal(response.status, 202);
}

async function prepare(t: TestContext) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.mkdirSync(state, { mode: 0o700 });
  fs.mkdirSync(workspace, { mode: 0o700 });
  const sessions: ReturnType<typeof open>[] = [];
  const views: Awaited<ReturnType<typeof openAppRunView>>[] = [];
  t.after(async () => {
    try {
      for (const view of views) view.close();
      for (const session of sessions) await session.close();
    } finally {
      fs.rmSync(state, { recursive: true, force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  const devices = new DeviceStore(join(directory, "devices"));
  const phone = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("scratch", "computer");
  const clock = { at: Date.parse("2026-01-02T12:00:00Z") };
  const options = { directory, phone, computer: computer.id, clock };
  function start(mode: "create" | "resume") {
    t.signal.throwIfAborted();
    const session = open(options, mode);
    sessions.push(session);
    return session;
  }

  async function reader(feed: InstanceType<typeof AppFeed>) {
    t.signal.throwIfAborted();
    const view = await openAppRunView(state, feed);
    views.push(view);
    return view;
  }

  const first = start("create");
  const { tasks, initiative, approve, feed, gateway, started } = first;
  const at = new Date(clock.at + 1000).toISOString();
  tasks.create({ title: "Route", brief: "Check route.", schedule: { kind: "once", at } }, "manual");
  clock.at = Date.parse(at);
  const { task } = tasks.takeDue()[0]!;
  assert.equal(task.status, "done");
  assert.equal(gateway.admit({ type: "message.send", clientId: "chat", text: "Check" }), "accepted");
  await started.promise;
  const quiet = approve("task", task.id);
  assert.equal(await initiative.run(quiet), "quiet");
  const wake = approve("wake", "route");
  assert.equal(await initiative.run(wake), "message");
  assert.equal(feed.lastId(), 7);
  const events = feed.readSince(0);
  const headers = events.flatMap(event => event.type === "run.updated" ? [event.data] : []);
  assert.deepEqual(headers.map(run => run.status), ["running", "done", "done"]);
  assert.deepEqual(headers.filter(run => run.quietNote).map(run => run.id), [quiet]);
  const plain = fs.mkdtempSync(join(temp, "run-plain-"));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const refused = openRunView(plain, feed);
  assert.ok(refused.error);
  refused.close();
  const fake = Object.assign(Object.create(AppFeed.prototype), { readSince: () => events, lastId: () => 7 });
  await assert.rejects(openAppRunView(state, fake));
  const view = await reader(feed);
  assert.equal(view.error, undefined);
  const text = fs.readFileSync(file, "utf8");
  assert.deepEqual(text.trim().split("\n").map(line => JSON.parse(line)), headers);
  const { url, settings } = await first.serve(view);
  const app = { url, token: phone.token };
  async function update() {
    const current = tasks.recordRun(task.id, quiet, new Date(clock.at))!;
    assert.equal(view.refresh(), false);
    first.mirrorTasks();
    const voice = SPEECH_VOICES.find(voice => voice.id !== settings.get().speechVoice)!;
    const changed = settings.update({ speechVoice: voice.id });
    await waitFor(first, 9);
    assert.equal(view.error, undefined);
    assert.equal(await compare(app, feed.readSince(0), current, changed, 50), text);
    return { current, changed };
  }

  return { first, app, settings, view, text, events, headers, task, quiet, wake, other, computer, options, update, start, reader };
}

test("a quiet task and a voluntary message leave the active chat in the paired run list", { timeout: 60_000 }, async t => {
  const { first, app, settings, view, text, events, headers, task, quiet, wake, other, computer, options, update } = await prepare(t);
  const { feed, gateway, calls, release } = first;
  const chat = headers[0]!.id;
  assert.equal(headers[1]!.taskId, task.id);
  assert.equal(headers[2]!.id, wake);
  assert.deepEqual(events.flatMap(event => notificationFor(event)?.runId ?? []), [wake]);
  assert.equal(calls.length, 3);
  await compare(app, events, task, settings.get(), 50);
  await replay(app, events, 6);
  for (const path of ["events", "runs", "runs/" + quiet, "tasks/" + task.id, "settings"]) {
    for (const device of [other, computer]) await get(app, path, 403, device.token);
  }

  for (const name of ["settings.json", "tasks.json", "models.json"]) {
    const path = join(workbench, name);
    const original = fs.readFileSync(path);
    const saved = join(directory, "saved");
    fs.linkSync(path, saved);
    assert.equal(view.refresh(), false);
    fs.unlinkSync(saved);
    fs.renameSync(path, saved);
    assert.equal(view.refresh(), false);
    fs.symlinkSync(saved, path);
    assert.equal(view.refresh(), false);
    fs.unlinkSync(path);
    fs.writeFileSync(path, original, { mode: 0o600 });
    assert.equal(view.refresh(), false);
    fs.renameSync(saved, path);
    fs.chmodSync(path, 0o644);
    assert.equal(view.refresh(), false);
    fs.chmodSync(path, 0o600);
    fs.writeFileSync(path, "{}");
    assert.equal(view.refresh(), false);
    assert.equal(fs.readFileSync(path, "utf8"), "{}");
    fs.writeFileSync(path, original);
    assert.ok(view.refresh());
  }

  const { current, changed } = await update();
  const foreign = join(workbench, "spend.json");
  fs.writeFileSync(foreign, "unrelated", { mode: 0o600 });
  release.resolve();
  await waitFor(first, 11);
  assert.ok(view.error);
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.deepEqual(await get(app, "runs/" + chat), { run: headers[0], steps: [] });
  assert.equal(fs.readFileSync(foreign, "utf8"), "unrelated");
  fs.unlinkSync(foreign);
  assert.ok(view.refresh());
  const history = feed.readSince(0);
  const terminal = history.at(-1);
  assert.ok(terminal?.type === "run.updated" && terminal.data.id === chat && terminal.data.status === "done");
  const charge = first.home.inspect(chat).attempts[0]!.actualMicros!;
  assert.ok(charge > 0);
  assert.equal(terminal.data.costUsd, charge / 1_000_000);
  const total = charge + 50;
  const original = await compare(app, history, current, changed, total);
  assert.deepEqual(history.flatMap(event => notificationFor(event)?.runId ?? []), [wake, chat]);
  assert.equal(calls.length, 3);
  view.close();
  assert.equal(view.refresh(), false);
  await assert.rejects(openAppRunView(state, feed));
  assert.throws(() => openRunView(state, gateway.events));
  const strict = fs.mkdtempSync(join(temp, "run-strict-"));
  t.after(() => fs.rmSync(strict, { recursive: true, force: true }));
  const chatOnly = openRunView(strict, feed);
  assert.ok(chatOnly.error);
  assert.deepEqual(fs.readdirSync(join(strict, "workbench")), []);
  chatOnly.close();
  await first.close();
  await restart(options, history, current, changed, total, original);
  assert.equal(fs.readFileSync(join(directory, "first", "workbench", "runs.jsonl"), "utf8"), original);
});

test("a resumed view uses startup settings until the next settings event", { timeout: 60_000 }, async t => {
  const initial = await prepare(t);
  const { first, start, reader } = initial;
  const { changed } = await initial.update();
  first.release.resolve();
  await waitFor(first, 11);
  const history = first.feed.readSince(0);
  assert.deepEqual(history.flatMap(event => event.type === "settings.updated" ? [event.data] : []), [changed]);
  initial.view.close();
  await first.close();
  fs.renameSync(state, join(directory, "first"));
  fs.mkdirSync(state, { mode: 0o700 });

  const session = start("resume");
  const { feed, store, tasks, initiative, approve } = session;
  const view = await reader(feed);
  const settings = new SettingsStore({
    file: join(directory, "overrides.json"), events: store, models: () => models,
    env: () => envSettings({ ALFRED_IDEAS_AT: "", ALFRED_COMPACT_TOKENS: "250000" }),
  });
  session.mirrorTasks();
  const startup = { ...changed, compactTokens: 250_000 };
  assert.notDeepEqual(startup, changed);
  assert.deepEqual(settings.get(), startup);
  assert.deepEqual(feed.readSince(0), history);
  assert.ok(view.bindStores({ settings, tasks, models }));
  assert.deepEqual(session.calls, []);

  const mirror = join(workbench, "settings.json");
  fs.writeFileSync(mirror, JSON.stringify(changed, null, 2));
  assert.equal(view.refresh(), false);
  fs.writeFileSync(mirror, JSON.stringify(startup, null, 2));
  assert.ok(view.refresh());
  const wake = approve("wake", "after-restart");
  assert.equal(await initiative.run(wake), "message");
  await waitFor(session, history.length + 2);
  assert.equal(view.error, undefined);
  const run = feed.readSince(history.length)[0];
  assert.ok(run?.type === "run.updated" && run.data.id === wake);
  const published = fs.readFileSync(file, "utf8");
  assert.equal(published.trimEnd().split("\n").at(-1), JSON.stringify(run.data));

  assert.ok(store.append("settings.updated", changed));
  assert.equal(view.refresh(), false);
  const live = settings.update({ dailyBudgetUsd: 45 });
  assert.ok(view.refresh());
  assert.deepEqual(JSON.parse(fs.readFileSync(mirror, "utf8")), live);
  assert.ok(store.append("settings.updated", startup));
  assert.equal(view.refresh(), false);
});

test("an interrupted initial publication grants no mirrors or reusable destination", { timeout: 60_000 }, async t => {
  const { first, settings, text } = await prepare(t);
  const { feed, gateway, tasks } = first;
  const root = fs.mkdtempSync(join(temp, "run-interrupted-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("Interrupted"); });
  const interrupted = await openAppRunView(root, feed);
  rename.mock.restore();
  t.after(() => interrupted.close());
  assert.equal(rename.mock.callCount(), 1);
  assert.ok(interrupted.error);
  assert.throws(() => interrupted.bindStores({ tasks, settings, models }));
  assert.deepEqual(fs.readdirSync(join(root, "workbench")), []);
  interrupted.close();
  assert.equal(interrupted.refresh(), false);
  assert.throws(() => interrupted.bindStores({ tasks, settings, models }));
  await assert.rejects(openAppRunView(root, feed));
  assert.throws(() => openRunView(root, gateway.events));
  assert.equal(fs.readFileSync(file, "utf8"), text);
  first.release.resolve();
  await waitFor(first, 9);
});

test("the list caps count distinct runs and a lost receipt stays unavailable", { timeout: 60_000 }, async t => {
  const initial = await prepare(t);
  const { first, options, update, start, reader } = initial;
  const { clock } = options;
  await update();
  first.release.resolve();
  await waitFor(first, 11);
  const history = first.feed.readSince(0);
  initial.view.close();
  await first.close();
  fs.renameSync(state, join(directory, "second"));
  fs.mkdirSync(state, { mode: 0o700 });
  const session = start("resume");
  const { feed, tasks, initiative, approve } = session;
  const view = await reader(feed);
  const { url, settings } = await session.serve(view);
  const app = { url, token: options.phone.token };
  assert.deepEqual(feed.readSince(0), history);
  assert.deepEqual(session.calls, []);
  const recurring = tasks.create({
    title: "Hourly", brief: "Check route.", schedule: { kind: "interval", hours: 1 },
  }, "manual");
  assert.ok(session.store.append("document.removed", { id: "k7m2qa" }));
  for (let i = 0; i < 51; i++) {
    clock.at += 3_600_000;
    const due = tasks.takeDue();
    assert.equal(due.length, 1);
    assert.equal(due[0]!.task.id, recurring.id);
    assert.equal(await initiative.run(approve("task", recurring.id)), "quiet");
    if (i < 50) assert.equal(await initiative.run(approve("wake", "route-" + i)), "message");
  }
  session.mirrorTasks();
  assert.ok(session.store.append("document.removed", { id: "r4f7ma" }));
  const count = history.length + 2 + 51 * 2 + 50 * 2 + 1;
  await waitFor(session, count);
  const boundary = feed.readSince(127, 1)[0];
  const reply = feed.readSince(128, 1)[0];
  assert.ok(boundary?.type === "run.updated" && boundary.id === 128);
  assert.ok(reply?.type === "message.created" && reply.data.runId === boundary.data.id);
  assert.equal(view.error, undefined);
  assert.equal(session.calls.length, 101);
  await post(app, { type: "message.send", text: "Lost receipt", clientId: "missing" });
  await waitFor(session, count + 3);
  const pending = feed.readSince(count + 2)[0];
  assert.ok(pending?.type === "run.updated" && pending.data.status === "running");
  assert.match(pending.data.title, /^Pending:/);
  await post(app, { type: "run.stop", runId: pending.data.id });
  await waitFor(session, count + 4);
  const settled = feed.readSince(0);
  const last = settled.at(-1);
  assert.ok(last?.type === "run.updated" && last.data.status === "stopped");
  assert.match(last.data.error ?? "", /unresolved/i);
  assert.equal(last.data.id, pending.data.id);
  assert.ok(last.data.costUsd > 0);
  const final = await compare(app, settled, tasks.get(recurring.id)!, settings.get(), null);
  assert.equal(session.calls.length, 102);
  assert.equal(final.trim().split("\n").length, 105);
  view.close();
  fs.writeFileSync(join(workbench, "foreign"), "");
  assert.ok(session.store.append("document.removed", { id: "k7m2qa" }));
  await setImmediate();
  assert.equal(view.error, undefined);
  assert.equal(fs.readFileSync(file, "utf8"), final);
  assert.equal(session.calls.length, 102);
});

const primary = { type: "message.send", clientId: "primary", text: "Main question" } as const;
const walk = { type: "message.send", clientId: "walk", botId: "guide", text: "Which path?" } as const;
const later = { ...walk, clientId: "pause", text: "One more" };
const selected = { directBotId: walk.botId };

function pair(t: TestContext, confirm = false) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.mkdirSync(workspace, { mode: 0o700 });
  const devices = new DeviceStore(join(directory, "devices"));
  const phone = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("scratch", "computer").id;
  if (confirm) {
    const access = new ComputerAccess({ events: new EventLog(join(directory, "grants.jsonl")) });
    assert.ok(access.record({ botId: "alfred", computerId: computer, computerName: "scratch", profile: "operate" }));
  }
  const clock = { at: Date.parse("2026-01-02T12:00:00Z") };
  const events = new EventLog(join(directory, "bots.jsonl"));
  const store = new BotStore({ events, file: join(directory, "bots.json"), now: () => new Date(clock.at) });
  const bot = store.create({
    id: walk.botId, name: "Guide", description: "Local guide", instructions: "PRIVATE-route",
    model: "haiku", runBudgetUsd: 0.002, tools: [],
  });
  const choice = { ...beta, disclose: ["text"] } as const;
  const decisions = new Map<string, DirectDecision>();
  for (const command of [walk, later]) {
    decisions.set(command.clientId, {
      command: { ...command, input: "text" }, bot, choice, principal: "owner", origin: "paired-app",
      deviceId: phone.id, role: "primary", actor: "main", attended: true, scope: "direct-text",
    });
  }
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const direct: DirectHost = {
    store, botId: bot.id, tier: bot.model, choice, current: id => decisions.get(id),
    async script(request, signal) {
      const text = messages(request).at(-1)?.content;
      calls.push(text);
      if (!confirm && text === walk.text) return { kind: "answer", text: "Go east." };
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve();
      await release.promise;
      if (confirm) throw new Error("PRIVATE-missing");
      return { kind: "answer", text: "PRIVATE-late" };
    },
  };
  let session: ReturnType<typeof open> | undefined;
  let view: Awaited<ReturnType<typeof openAppRunView>> | undefined;
  async function close() {
    release.resolve();
    view?.close();
    await session?.close();
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      fs.rmSync(state, { recursive: true, force: true });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  async function start(mode: "create" | "resume") {
    if (mode === "resume") {
      await close();
      fs.renameSync(state, join(directory, "original"));
    }
    fs.mkdirSync(state, { mode: 0o700 });
    const current = open({ directory, phone, computer, clock, paired: { direct, confirm } }, mode);
    session = current;
    const reader = await openAppRunView(state, current.feed, selected);
    view = reader;
    assert.equal(reader.error, undefined);
    const { url, settings } = await current.serve(reader);
    const app = { url, token: phone.token };
    async function check(count: number, ...runs: Run[]) {
      await waitFor(current, count);
      assert.equal(reader.error, undefined);
      const ordered = runs.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
      assert.deepEqual(await get(app, "runs"), { runs: ordered });
      for (const run of runs) assert.deepEqual(await get(app, "runs/" + run.id), { run, steps: [] });
      const text = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(text, /PRIVATE-|clientId|question\.|attemptId|deviceId|operationId|Go east|Chat complete|steps/);
      assert.ok(!text.includes(phone.id) && !text.includes(computer));
      const history = current.feed.readSince(0);
      await replay(app, history);
      return history;
    }
    async function retry(body: object, status = 200) {
      const result = await fetch(app.url + "commands", {
        method: "POST", body: JSON.stringify(body), signal: timeout(),
        headers: { Authorization: "Bearer " + phone.token, "Content-Type": "application/json" },
      });
      assert.equal(result.status, status);
      const response = await result.json();
      if (status === 200) assert.deepEqual(response, { accepted: false, duplicate: true });
    }
    return { ...current, app, settings, view: reader, check, retry };
  }
  return { start, clock, other, calls, entered, release, aborted };
}

function admitted(events: Event[], command: typeof primary | typeof walk | typeof later): Run {
  const [inbound, running] = events;
  assert.ok(inbound?.type === "message.created" && running?.type === "run.updated");
  const id = inbound.data.runId;
  assert.ok(id);
  const speaker = "botId" in command ? { botId: command.botId } : {};
  assert.deepEqual(inbound.data, {
    ...speaker, id: "in-" + id, runId: id, at: inbound.at, clientId: command.clientId, channel: "app",
    direction: "in", text: command.text, files: [],
  });
  assert.deepEqual(running.data, {
    ...speaker, id, startedAt: inbound.at, status: "running", title: command.text, files: [], kind: "task", costUsd: 0,
  });
  return running.data;
}

test("paired run details survive a lost reply, a targeted stop and all twelve cursor positions", { timeout: 60_000 }, async t => {
  const f = pair(t);
  const first = await f.start("create");
  const { app, feed, home, view, check } = first;
  await post(app, primary);
  await first.started.promise;
  const main = admitted(feed.readSince(0), primary);
  await check(2, main);
  f.clock.at += 100;
  await post(app, walk);
  await waitFor(first, 6);
  const guide = admitted(feed.readSince(2), walk);
  const settled = home.direct!.inspect(guide.id).attempt!;
  assert.equal(settled.status, "settled");
  const done: Run = {
    ...guide, status: "done", endedAt: feed.readSince(5)[0]!.at, model: beta.model, costUsd: settled.actualMicros! / 1_000_000,
  };
  await check(6, main, done);
  await first.retry(walk);
  await first.retry({ ...primary, clientId: walk.clientId }, 409);
  const change = first.store.append("document.removed", { id: "r4f7ma" });
  assert.ok(change);
  const changed = await check(7, main, done);
  assert.deepEqual(changed[6], { ...change, id: 7 });
  f.clock.at += 100;
  await post(app, later);
  await f.entered.promise;
  const active = admitted(feed.readSince(7), later);
  const both = await check(9, main, done, active);
  assert.equal(home.inspect(main.id).spend.pending.length, 2);
  for (const path of ["runs", "runs/" + active.id]) await get(app, path, 403, f.other.token);
  const stopping = post(app, { type: "run.stop", runId: active.id });
  await f.aborted.promise;
  assert.deepEqual(await check(9, main, done, active), both);
  f.release.resolve();
  await stopping;
  const charge = home.direct!.inspect(active.id).charge!;
  const stopped: Run = {
    ...active, status: "stopped", endedAt: feed.readSince(9)[0]!.at, model: beta.model, costUsd: charge.micros / 1_000_000,
    ...(charge.unresolved && { error: "Unresolved model charge" }),
  };
  await check(10, main, done, stopped);
  assert.equal(home.inspect(main.id).state, "running");
  const prior = fs.readFileSync(file, "utf8");
  const foreign = join(workbench, "foreign");
  fs.writeFileSync(foreign, "untouched");
  first.release.resolve();
  await waitFor(first, 12);
  assert.ok(view.error);
  const original = feed.readSince(0);
  for (const path of ["runs", "runs/" + main.id]) await get(app, path, 503);
  assert.equal(fs.readFileSync(file, "utf8"), prior);
  assert.equal(fs.readFileSync(foreign, "utf8"), "untouched");
  fs.unlinkSync(foreign);
  assert.ok(view.refresh());
  const { attempts, spend } = home.inspect(main.id);
  const complete: Run = {
    ...main, status: "done", endedAt: original[11]!.at, model: alpha.model, costUsd: attempts[0]!.actualMicros! / 1_000_000,
  };
  const history = await check(12, complete, done, stopped);
  assert.deepEqual(history, original);
  assert.deepEqual(history.map(event => event.type), [
    "message.created", "run.updated", "message.created", "run.updated", "message.created", "run.updated",
    "document.removed", "message.created", "run.updated", "run.updated", "message.created", "run.updated",
  ]);
  assert.deepEqual(history.flatMap(event => event.type === "message.created" && event.data.direction === "out"
    ? [[event.data.runId, event.data.botId, event.data.text]] : []), [
    [guide.id, walk.botId, "Go east."], [main.id, undefined, "Chat complete."],
  ]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await assert.rejects(openAppRunView(state, feed, selected));
  const second = await f.start("resume");
  for (const command of [primary, walk, later]) await second.retry(command);
  assert.deepEqual(await second.check(12, complete, done, stopped), original);
  for (let cursor = 0; cursor <= original.length; cursor++) await replay(second.app, original, cursor);
  assert.deepEqual(second.home.inspect(main.id).spend, spend);
  assert.deepEqual(second.home.direct!.inspect(active.id).charge, charge);
  assert.deepEqual(first.calls, ["chat"]);
  assert.deepEqual(second.calls, []);
  assert.deepEqual(f.calls, [walk.text, later.text]);
});

test("a missing direct receipt leaves the primary confirmation and a quiet task intact", { timeout: 60_000 }, async t => {
  const f = pair(t, true);
  const first = await f.start("create");
  const { app, feed, tasks, home, gateway } = first;
  await post(app, primary);
  await waitFor(first, 3);
  const main = admitted(feed.readSince(0), primary);
  const card = feed.readSince(2)[0];
  assert.ok(card?.type === "question.asked" && card.data.runId === main.id);
  await post(app, walk);
  await f.entered.promise;
  const guide = admitted(feed.readSince(3), walk);
  await first.check(5, main, guide);
  const at = new Date(f.clock.at + 1000).toISOString();
  tasks.create({ title: "Route", brief: "Check route.", schedule: { kind: "once", at } }, "manual");
  f.clock.at = Date.parse(at);
  const { task } = tasks.takeDue()[0]!;
  first.mirrorTasks();
  const quiet = first.approve("task", task.id);
  assert.equal(await first.initiative.run(quiet), "quiet");
  const background: Run = {
    id: quiet, taskId: task.id, kind: "task", title: "task", status: "done", startedAt: at, endedAt: at,
    model: "haiku", costUsd: 0.00002, quietNote: "No change.", files: [],
  };
  await first.check(8, main, guide, background);
  f.release.resolve();
  await first.check(9, main, { ...guide, title: "Pending: Review required" }, background);
  await post(app, { type: "run.stop", runId: guide.id });
  const missing = home.direct!.inspect(guide.id).attempt!;
  assert.equal(missing.status, "unresolved");
  const stopped: Run = {
    ...guide, status: "stopped", endedAt: feed.readSince(9)[0]!.at, model: beta.model,
    costUsd: missing.maxMicros / 1_000_000, error: "Unresolved model charge",
  };
  const before = await first.check(10, main, stopped, background);
  assert.deepEqual(gateway.events.question(card.data.id)?.card, card.data.questions[0]);
  await compare(app, before, task, first.settings.get(), null);
  const second = await f.start("resume");
  await second.retry(walk);
  assert.deepEqual(await second.check(10, main, stopped, background), before);
  await compare(second.app, before, task, second.settings.get(), null);
  for (let cursor = 0; cursor <= before.length; cursor++) await replay(second.app, before, cursor);
  assert.deepEqual(second.gateway.events.question(card.data.id)?.card, card.data.questions[0]);
  assert.deepEqual(second.home.direct!.inspect(guide.id).attempt, missing);
  await post(second.app, { type: "run.stop", runId: main.id });
  const tail = second.feed.readSince(10);
  assert.deepEqual(tail.map(event => event.type), ["question.answered", "run.updated"]);
  assert.deepEqual(tail[0]!.data, { id: card.data.id, runId: main.id, cancelled: true, answers: {} });
  const charge = second.home.inspect(main.id).attempts[0]!;
  await second.check(12, {
    ...main, status: "stopped", endedAt: tail[1]!.at, model: alpha.model, costUsd: charge.actualMicros! / 1_000_000,
  }, stopped, background);
  assert.deepEqual(f.calls, [walk.text]);
  assert.equal(first.calls.length, 2);
  assert.deepEqual(second.calls, []);
});
