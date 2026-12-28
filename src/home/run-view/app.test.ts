import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import type { Event, Run, Settings, Task } from "../../api/schema.ts";
import type { BudgetCharge } from "../budget/index.ts";
import type { PairedAskHost } from "../turn/asked.ts";
import type { DirectDecision, DirectHost } from "../turn/direct.ts";
import type { LocalRequest, Response as ModelResponse } from "../turn/runtime.ts";

const temp = fs.realpathSync(tmpdir());
const root = fs.mkdtempSync(join(temp, "run-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const directory = join(root, "home");
const state = join(temp, "run-app-" + randomUUID());
const workspace = join(directory, "workspace");
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_WORKBENCH_STATE = join(directory, "devices");

const { askCard, wrappedAnswer } = await import("../../agent/ask-format.ts");
const { BotStore } = await import("../../bots/store.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { EventLog } = await import("../../events.ts");
const { envSettings } = await import("../../agent/config.ts");
const { SettingsStore } = await import("../../settings/store.ts");
const { SPEECH_VOICES } = await import("../../speech.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { notificationFor } = await import("../../workbench/push.ts");
const { AppFeed } = await import("../feed/index.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, beta, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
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

async function post(app: Client, body: object, status = 202) {
  const response = await fetch(app.url + "commands", {
    method: "POST", body: JSON.stringify(body), signal: timeout(),
    headers: { Authorization: "Bearer " + app.token, "Content-Type": "application/json" },
  });
  await response.body?.cancel();
  assert.equal(response.status, status);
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

const brief = "Take [this](https://park.example) path?\n*Literally* " + "尾".repeat(200);
const answer = { kind: "answer", text: "PRIVATE-child: east." } as const;
const summary = "Go east.";
const askProfile = { askedBotId: walk.botId };

function evidence<T>(name: string, read: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(directory, name + ".sqlite"));
  try { return read(db); } finally { db.close(); }
}

function receipts() {
  return evidence("core", db => {
    const rows = db.prepare("SELECT * FROM home_asks_v1").all();
    assert.equal(rows.length, 1);
    const charges = db.prepare("SELECT * FROM budget_attempts ORDER BY rowid").all() as unknown as BudgetCharge[];
    return { row: rows[0]!, charges };
  });
}

function askFixture(t: TestContext, runBudgetUsd = 0.01) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.mkdirSync(workspace, { mode: 0o700 });
  const devices = new DeviceStore(join(directory, "devices"));
  const phone = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const computer = devices.createDevice("scratch", "computer");
  const trigger = devices.createDevice("trigger", "trigger");
  const clock = { at: Date.parse("2026-01-02T12:00:00Z") };
  const bots = new BotStore({ file: join(directory, "bots.json"), events: new EventLog(join(directory, "bots.jsonl")) });
  const bot = bots.create({
    id: walk.botId, name: "Guide", description: "Local guide", instructions: "PRIVATE-role", model: "haiku",
    runBudgetUsd, tools: [],
  });
  const choice = { ...beta, disclose: ["text"] } as const;
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<ModelResponse>();
  const calls: LocalRequest[] = [];
  let revision = 1;
  let session: ReturnType<typeof open> | undefined;
  let view: Awaited<ReturnType<typeof openAppRunView>> | undefined;
  const host: PairedAskHost = {
    clientId: primary.clientId, text: primary.text, store: bots, botId: bot.id, tier: bot.model, choice,
    current() {
      const parent = session?.home.events(0).find(event => event.clientId === primary.clientId);
      if (!parent) return;
      return {
        assignment: { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary", turn: parent.runId },
        actor: "main", kind: "chat", origin: "paired-app", attended: true, deviceId: phone.id,
        revision, bot, choice, discloseRole: true,
      };
    },
    script(request, signal) {
      calls.push(request);
      entered.resolve(signal);
      return release.promise;
    },
  };
  function script(request: LocalRequest): ModelResponse {
    calls.push(request);
    if (messages(request).at(-1)?.role === "toolResult") return { kind: "answer", text: summary };
    if (messages(request).at(-1)?.content === "Hello") return { kind: "answer", text: "Hi." };
    return { kind: "ask", input: { botId: bot.id, brief } };
  }
  async function close() {
    view?.close();
    await session?.close();
  }
  t.after(async () => {
    release.resolve(answer);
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
      fs.renameSync(state, join(directory, "initial"));
    }
    fs.mkdirSync(state, { mode: 0o700 });
    session = open({ directory, phone, computer: computer.id, clock, ask: { host, script } }, mode);
    const selection: { askedBotId: string } = { ...askProfile };
    view = await openAppRunView(state, session.feed, selection);
    selection.askedBotId = "other";
    assert.equal(view.error, undefined);
    const { url } = await session.serve(view);
    return { ...session, view, app: { url, token: phone.token } };
  }
  async function begin() {
    const first = await start("create");
    const { app, feed } = first;
    await post(app, primary);
    await waitFor(first, 3);
    const before = feed.readSince(0);
    const main = admitted(before, primary);
    const question = before[2];
    const card = askCard(bot, undefined, brief);
    assert.ok(question?.type === "question.asked");
    assert.deepEqual(question.data, { id: question.data.id, runId: main.id, questions: [card] });
    const tap = { type: "question.answer", questionId: question.data.id, answers: { [card.question]: "确认" } };
    const stop = { type: "run.stop", runId: main.id };
    assert.deepEqual(await get(app, "runs"), { runs: [main] });
    await replay(app, before);
    assert.equal(calls.length, 1);
    return { first, main, before, card, tap, stop };
  }
  return {
    begin, start, close, calls, entered, release, host, bot, phone, computer, other, trigger,
    revoke: () => { revision++; },
  };
}

async function verifyAsk(
  current: Awaited<ReturnType<ReturnType<typeof askFixture>["start"]>>, main: Run,
  outcome: "done" | "failed" | "stopped" | "none",
) {
  const { app, feed, home } = current;
  const events = feed.readSince(0);
  const { row, charges } = receipts();
  const terminal = events.at(-1)!;
  const parent = charges.filter(charge => charge.runId === main.id);
  const amount = parent.reduce((sum, charge) => sum + charge.actualMicros!, 0);
  const done = outcome === "done";
  const header: Run = {
    ...main, status: done ? "done" : "stopped", endedAt: terminal.at, costUsd: amount / 1_000_000, model: alpha.model,
  };
  assert.equal(parent.length, done ? 2 : 1);
  assert.ok(parent.every(charge => charge.status === "settled" && charge.actualMicros! > 0));
  assert.equal(terminal.type, "run.updated");
  assert.deepEqual(terminal.data, header);
  const runs = [header];
  const children = events.filter(event => event.type === "run.updated" && event.data.kind === "ask");
  assert.equal(children.length, outcome === "none" ? 0 : 1);
  assert.equal(charges.length, parent.length + children.length);
  const child = charges.find(charge => charge.runId !== main.id);
  if (outcome !== "none") {
    const approval = events.find(event => event.type === "question.answered");
    assert.ok(approval && child && child.runId === row.id && child.model === beta.model);
    assert.equal(child.status, outcome === "stopped" ? "unresolved" : "settled");
    if (child.status === "settled") assert.ok(child.actualMicros! > 0);
    const run: Run = {
      id: child.runId, botId: walk.botId, kind: "ask", parentRunId: main.id, askedBy: "alfred", title: "ask",
      status: outcome, model: beta.model, startedAt: approval.at, endedAt: terminal.at, files: [],
      costUsd: (child.actualMicros ?? 0) / 1_000_000,
      ...(outcome === "stopped" && { error: "Unresolved model charge" }),
    };
    const event = events.at(done ? -3 : -2)!;
    assert.deepEqual(event, { type: "run.updated", id: event.id, at: terminal.at, data: run });
    assert.ok(main.startedAt <= approval.at && approval.at <= terminal.at);
    assert.equal(notificationFor(event), undefined);
    runs.push(run);
  }
  if (done) {
    const reply = events.at(-2)!;
    assert.ok(reply.type === "message.created" && reply.data.runId === main.id && reply.data.text === summary);
    assert.equal(reply.at, terminal.at);
  }
  const { spend } = home.inspect(main.id);
  assert.equal(spend.runMicros, BigInt(amount));
  assert.equal(spend.dayMicros, BigInt(amount + (child?.actualMicros ?? child?.maxMicros ?? 0)));
  assert.equal(spend.monthMicros, spend.dayMicros);
  assert.equal(spend.pending.length, outcome === "stopped" ? 1 : 0);
  if (outcome === "stopped") {
    assert.deepEqual(await get(app, "settings", 503), { error: "The spend is not available." });
  } else {
    const settings = await get(app, "settings") as { spentTodayUsd: number; spentMonthUsd: number };
    assert.equal(settings.spentTodayUsd, Number(spend.dayMicros) / 1_000_000);
    assert.equal(settings.spentMonthUsd, settings.spentTodayUsd);
  }
  assert.deepEqual(await get(app, "runs"), { runs: runs.toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)) });
  for (const run of runs) assert.deepEqual(await get(app, "runs/" + run.id), { run, steps: [] });
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE-|bot_answer|provider|message.delta/);
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /PRIVATE-|Literally|deviceId|attemptId|bot_answer|Go east/);
  for (let i = 0; i <= events.length; i++) await replay(app, events, i);
  return { events, row, charges };
}

function askCursors(events: ReturnType<typeof homeGateway>["events"]) {
  return Array.from({ length: events.lastId() + 1 }, (_, cursor) => events.readSince(cursor));
}

async function reopenAskGateway(f: ReturnType<typeof askFixture>, history: boolean) {
  const hub = new JobHub();
  const home = new TurnHome({
    directory, token: f.phone.token, policy, runCapMicros: 20_000,
    runtime: piRuntime(request => {
      f.calls.push(request);
      return assert.fail();
    }),
    computer: { id: f.computer.id, hub, unlocked: () => false },
  });
  try {
    const gateway = homeGateway(home, { ...alpha, disclose: ["text", "tool"] }, undefined,
      history ? { pairedAsk: f.host, askHistory: true } : { pairedAsk: f.host });
    return askCursors(gateway.events);
  } finally {
    hub.close();
    await home.close();
  }
}

test("a paid ask cannot reopen with a shorter legacy cursor history", { timeout: 60_000 }, async t => {
  const f = askFixture(t);
  const { first, main, tap } = await f.begin();
  f.release.resolve(answer);
  await post(first.app, tap);
  await waitFor(first, 7);
  const saved = await verifyAsk(first, main, "done");
  const cursors = askCursors(first.gateway.events);
  assert.equal(cursors.length, 8);
  await f.close();
  assert.deepEqual(await reopenAskGateway(f, true), cursors);
  await assert.rejects(reopenAskGateway(f, false), /Incompatible ask history/);
  const second = await f.start("resume");
  assert.deepEqual(askCursors(second.gateway.events), cursors);
  assert.deepEqual(await verifyAsk(second, main, "done"), saved);
  assert.deepEqual(f.calls.map(call => call.model), [alpha.model, beta.model, alpha.model]);
  await f.close();
  evidence("core", db => {
    assert.equal(db.prepare("DELETE FROM ask_cards").run().changes, 1);
  });
  for (const history of [true, false]) {
    await assert.rejects(reopenAskGateway(f, history), history ? /Inconsistent paired ask history/ : /Incompatible ask history/);
    assert.deepEqual(receipts(), { row: saved.row, charges: saved.charges });
    assert.deepEqual(f.calls.map(call => call.model), [alpha.model, beta.model, alpha.model]);
  }
});

test("a persisted ask interrupted before its journal wait stops without publishing a card", { timeout: 60_000 }, async t => {
  const f = askFixture(t);
  const first = await f.start("create");
  const { Journal } = await import("../journal/index.ts");
  const wait = Journal.prototype.wait;
  const databases = ["commands", "core"];
  let prefix: Event[] = [];
  const snapshot = t.mock.method(Journal.prototype, "wait", function (this: InstanceType<typeof Journal>, ...args: Parameters<typeof wait>) {
    prefix = first.feed.readSince(0);
    for (const name of databases) {
      evidence(name, db => db.prepare("VACUUM INTO ?").run(join(directory, name + ".saved")));
    }
    fs.copyFileSync(join(directory, "feed.sqlite"), join(directory, "feed.saved"));
    return wait.apply(this, args);
  });
  await post(first.app, primary);
  await waitFor(first, 3);
  snapshot.mock.restore();
  assert.equal(snapshot.mock.callCount(), 1);
  assert.equal(prefix.length, 2);
  const main = admitted(prefix, primary);
  const question = first.feed.readSince(2)[0];
  assert.ok(question?.type === "question.asked" && question.data.runId === main.id);
  const card = askCard(f.bot, undefined, brief);
  assert.deepEqual(question.data.questions, [card]);
  await f.close();
  function restore() {
    for (const name of databases) {
      const path = join(directory, name + ".sqlite");
      for (const suffix of ["-journal", "-wal", "-shm"]) assert.equal(fs.existsSync(path + suffix), false);
      fs.copyFileSync(join(directory, name + ".saved"), path + ".restore");
      fs.renameSync(path + ".restore", path);
    }
  }
  restore();
  fs.renameSync(join(directory, "feed.saved"), join(directory, "feed.sqlite"));
  assert.equal(evidence("feed", db => db.prepare("SELECT length FROM feed_state WHERE id = 1").get()?.length), 2);
  const { row, charges } = receipts();
  assert.equal(row.status, "waiting");
  assert.equal(row.questionId, question.data.id);
  assert.equal(row.runId, main.id);
  assert.equal(charges.length, 1);
  assert.equal(charges[0]!.runId, main.id);
  assert.equal(charges[0]!.status, "settled");
  const second = await f.start("resume");
  const saved = await verifyAsk(second, main, "none");
  assert.deepEqual(second.home.events(0).map(event => event.kind), ["accepted", "claimed", "stopped"]);
  assert.equal(saved.events.length, 3);
  assert.deepEqual(saved.events.slice(0, 2), prefix);
  assert.deepEqual({ ...saved.row }, { ...row, status: "cancelled" });
  assert.deepEqual(saved.charges, charges);
  assert.equal(second.gateway.events.question(question.data.id), undefined);
  const cursors = askCursors(second.gateway.events);
  await post(second.app, primary, 200);
  await post(second.app, { type: "question.answer", questionId: question.data.id, answers: { [card.question]: "确认" } }, 404);
  assert.deepEqual(askCursors(second.gateway.events), cursors);
  assert.deepEqual(second.feed.readSince(0), saved.events);
  await f.close();
  assert.deepEqual(await reopenAskGateway(f, true), cursors);
  assert.deepEqual(receipts(), { row: saved.row, charges });
  evidence("core", db => {
    assert.equal(db.prepare("UPDATE ask_cards SET terminal = NULL WHERE terminal IS NOT NULL").run().changes, 1);
  });
  await assert.rejects(reopenAskGateway(f, true));
  assert.deepEqual(receipts(), { row: saved.row, charges });
  assert.deepEqual(f.calls.map(call => call.model), [alpha.model]);
  for (const boundary of ["before", "after"]) {
    await t.test("recovery interrupted " + boundary + " journal stop", async t => {
      restore();
      const stop = Journal.prototype.stop;
      const fault = t.mock.method(Journal.prototype, "stop", function (
        this: InstanceType<typeof Journal>, ...args: Parameters<typeof stop>
      ) {
        assert.deepEqual(args, ["owner", main.id]);
        if (boundary === "after") assert.equal(stop.apply(this, args).status, "applied");
        throw new Error("Interrupted recovery");
      });
      try {
        await assert.rejects(reopenAskGateway(f, true), /Interrupted recovery/);
      } finally {
        fault.mock.restore();
      }
      assert.equal(fault.mock.callCount(), 1);
      const interrupted = receipts();
      assert.deepEqual({ ...interrupted.row }, { ...row, status: "cancelled" });
      assert.deepEqual(interrupted.charges, charges);
      const kinds = evidence("commands", db => db.prepare(
        "SELECT json_extract(body, '$.kind') AS kind FROM journal_events ORDER BY id",
      ).all().map(event => event.kind));
      assert.deepEqual(kinds, boundary === "after" ? ["accepted", "claimed", "stopped"] : ["accepted", "claimed"]);
      const recovered = await reopenAskGateway(f, true);
      const events = recovered[0]!;
      assert.equal(events.length, 3);
      const at = events[2]!.at;
      assert.deepEqual(events, [...prefix, {
        id: 3, at, type: "run.updated",
        data: { ...main, status: "stopped", endedAt: at, model: alpha.model, costUsd: charges[0]!.actualMicros! / 1_000_000 },
      }]);
      assert.deepEqual(recovered, Array.from({ length: 4 }, (_, cursor) => events.slice(cursor)));
      assert.deepEqual(receipts(), interrupted);
      assert.deepEqual(await reopenAskGateway(f, true), recovered);
      assert.deepEqual(receipts(), interrupted);
      assert.deepEqual(f.calls.map(call => call.model), [alpha.model]);
    });
  }
});

test("paired ask history preserves terminal headers, literal card and immutable public cursors", { timeout: 60_000 }, async t => {
  const f = askFixture(t);
  const { first, main, before, tap } = await f.begin();
  const { app, feed } = first;
  for (const device of [f.other, f.computer, f.trigger]) {
    await get(app, "runs", 403, device.token);
    await post({ ...app, token: device.token }, tap, 403);
  }
  await post(app, { ...primary, clientId: "typed", text: "确认" }, 409);
  await post(app, { ...tap, questionId: "stale" }, 404);
  const copy = first.gateway.events.readSince(0)[2];
  assert.ok(copy?.type === "question.asked");
  copy.data.questions[0]!.question = "Changed";
  assert.deepEqual(feed.readSince(0), before);
  const notices: unknown[] = [];
  feed.subscribe(event => notices.push(event));
  await post(app, tap);
  await f.entered.promise;
  const child = receipts().row;
  assert.equal(child.status, "uncertain");
  assert.deepEqual(await get(app, "runs"), { runs: [main] });
  await post(app, { type: "run.stop", runId: child.id }, 404);
  await post(app, tap, 404);
  assert.deepEqual(feed.readSince(3).map(event => event.type), ["question.answered"]);
  assert.ok(first.store.append("document.removed", { id: "r4f7ma" }));
  f.release.resolve(answer);
  await waitFor(first, 8);
  const saved = await verifyAsk(first, main, "done");
  assert.deepEqual(notices, saved.events.slice(3));
  assert.deepEqual(saved.events[3]!.data, { runId: main.id, id: tap.questionId, answers: tap.answers });
  assert.equal(saved.row.status, "done");
  assert.deepEqual(f.calls.map(call => call.model), [alpha.model, beta.model, alpha.model]);
  const wrapped = wrappedAnswer({ kind: "done", botId: f.bot.id, botName: f.bot.name, runId: String(child.id), answer: answer.text });
  assert.deepEqual(messages(f.calls[2]!).at(-1)?.content, [{ type: "text", text: wrapped }]);
  f.host.store.update(f.bot.id, { name: "Renamed", instructions: "New PRIVATE-role" });
  const second = await f.start("resume");
  await post(second.app, primary, 200);
  await post(second.app, tap, 404);
  assert.deepEqual(await verifyAsk(second, main, "done"), saved);
  assert.equal(f.calls.length, 3);
  await post(second.app, { ...primary, clientId: "plain", text: "Hello" });
  await waitFor(second, 12);
  assert.deepEqual(second.feed.readSince(0, 8), saved.events);
  assert.equal(second.feed.readSince(8).filter(event => event.type === "run.updated" && event.data.kind === "ask").length, 0);
  assert.equal(f.calls.length, 4);
});

for (const action of ["decline", "restart", "stale", "budget", "reject", "stop", "close"] as const) {
  test("paired ask history records only admitted work on " + action, { timeout: 45_000 }, async t => {
    const f = askFixture(t, action === "budget" ? 0.00001 : undefined);
    const { first, main, before, tap, card, stop } = await f.begin();
    const { app, feed } = first;
    const interrupted = action === "stop" || action === "close";
    let outcome: "stopped" | "failed" | "none" = "none";
    if (action === "decline") {
      await post(app, { ...tap, answers: { [card.question]: "不要" } });
    } else if (action === "stale" || action === "reject" || action === "budget") {
      if (action === "stale") feed.subscribe(event => { if (event.type === "question.answered") f.revoke(); });
      if (action === "reject") {
        outcome = "failed";
        f.release.resolve({ kind: "ask", input: { botId: "other", brief: "Nested" } });
      }
      const work = first.home.drive(main.id);
      await post(app, tap);
      assert.equal(await work, "waiting");
      assert.deepEqual(feed.readSince(3).map(event => event.type), ["question.answered", "run.updated"]);
      await post(app, stop);
    } else if (interrupted) {
      outcome = "stopped";
      await post(app, tap);
      const signal = await f.entered.promise;
      if (action === "close") await f.close();
      else await post(app, stop);
      assert.equal(signal.aborted, true);
      f.release.resolve(answer);
    }
    const saved = action === "restart" || action === "close" ? undefined : await verifyAsk(first, main, outcome);
    const second = await f.start("resume");
    if (action === "close" && second.home.inspect(main.id).state === "waiting") await post(second.app, stop);
    const replayed = await verifyAsk(second, main, outcome);
    if (saved) assert.deepEqual(replayed, saved);
    assert.deepEqual(replayed.events.slice(0, 3), before);
    if (action === "restart") {
      assert.deepEqual(replayed.events[3]?.data, { runId: main.id, id: tap.questionId, answers: {}, cancelled: true });
    }
    await post(second.app, primary, 200);
    await post(second.app, tap, 404);
    assert.equal(f.calls.length, outcome === "none" ? 1 : 2);
    assert.deepEqual(receipts().charges, replayed.charges);
  });
}

test("ask history requires matching profiles even before a card is shown", async t => {
  const f = askFixture(t);
  const first = await f.start("create");
  const scratch = () => {
    const path = fs.mkdtempSync(join(temp, "other-"));
    t.after(() => fs.rmSync(path, { recursive: true, force: true }));
    return path;
  };
  for (const profile of [undefined, selected, { askedBotId: "other" }, { ...askProfile, ...selected }, { ...askProfile, costUsd: 0 }]) {
    await assert.rejects(openAppRunView(scratch(), first.feed, profile));
  }
  const binding = { owner: "owner", home: "host", store: "history" };
  const store = new EventLog(join(directory, "alternate.jsonl"));
  const database = join(directory, "alternate.sqlite");
  const options = { binding, store, database, onError: assert.fail };
  assert.throws(() => new AppFeed({
    ...options, home: first.gateway.events, mode: "create", binding: { ...binding, owner: "other" },
  }));
  new AppFeed({ ...options, home: first.gateway.events, mode: "create" }).close();
  await f.close();
  const hub = new JobHub();
  const home = new TurnHome({
    directory, token: f.phone.token, policy, runtime: piRuntime(() => assert.fail()), runCapMicros: 20_000,
    computer: { id: f.computer.id, hub, unlocked: () => false },
  });
  try {
    assert.throws(() => homeGateway(home, alpha, undefined, { askHistory: true }));
    const legacy = homeGateway(home, alpha, undefined, { pairedAsk: f.host });
    assert.throws(() => new AppFeed({ ...options, home: legacy.events, mode: "resume" }));
    const feed = new AppFeed({ ...options, database: join(directory, "legacy.sqlite"), home: legacy.events, mode: "create" });
    try {
      await assert.rejects(openAppRunView(scratch(), feed, askProfile));
    } finally {
      feed.close();
    }
  } finally {
    hub.close();
    await home.close();
  }
  const next = await f.start("resume");
  assert.throws(() => new AppFeed({
    ...options, database: join(directory, "legacy.sqlite"), home: next.gateway.events, mode: "resume",
  }));
  assert.deepEqual(f.calls, []);
});

test("ask history refuses altered authority, substituted models, duplicate calls and invalid time", { timeout: 45_000 }, async t => {
  const f = askFixture(t);
  const { first, tap, main } = await f.begin();
  f.release.resolve(answer);
  await post(first.app, tap);
  await waitFor(first, 7);
  const { row } = await verifyAsk(first, main, "done");
  await f.close();
  const hub = new JobHub();
  t.after(() => hub.close());
  async function read(host = f.host, token = f.phone.token) {
    const home = new TurnHome({
      directory, token, policy, runtime: piRuntime(() => assert.fail()), runCapMicros: 20_000,
      computer: { id: f.computer.id, hub, unlocked: () => false },
    });
    try {
      const gateway = homeGateway(home, { ...alpha, disclose: ["text", "tool"] }, undefined, {
        pairedAsk: host, askHistory: true,
      });
      return gateway.events.readSince(0);
    } finally {
      await home.close();
    }
  }
  assert.equal((await read()).length, 7);
  await assert.rejects(read(f.host, f.other.token));
  await assert.rejects(read({ ...f.host, botId: "other" }));
  await assert.rejects(read({ ...f.host, choice: { ...alpha, disclose: ["text"] } }));
  const cases = [
    "UPDATE ask_cards SET child = parent",
    "DELETE FROM ask_cards",
    "UPDATE ask_cards SET reservation = NULL",
    "UPDATE gateway_charges SET charge = json_set(charge, '$.micros', 0)",
    "UPDATE home_asks_v1 SET question = json_set(question, '$.questions[0].question', 'Write?')",
    "UPDATE home_asks_v1 SET request = json_set(request, '$.botId', 'other')",
    "UPDATE home_asks_v1 SET id = runId",
    "UPDATE turn_devices SET device = 'other' WHERE action = 'ask'",
    "UPDATE turn_calls SET response = NULL WHERE run = '" + row.id + "'",
    "UPDATE turn_calls SET response = '{}' WHERE run = '" + main.id + "' AND phase = 'initial'",
    "UPDATE budget_attempts SET runId = '" + main.id + "' WHERE runId = '" + row.id + "'",
    "UPDATE budget_attempts SET model = 'other' WHERE runId = '" + row.id + "'",
    "UPDATE budget_attempts SET actualMicros = actualMicros + 1 WHERE runId = '" + row.id + "'",
    "DELETE FROM budget_attempts WHERE runId = '" + row.id + "'",
    "INSERT INTO turn_calls VALUES ('different', '" + row.id + "', 'other', 'initial', NULL)",
    "UPDATE model_proposals SET card = json_set(card, '$.assignment.bot', 'other') WHERE json_extract(card, '$.assignment.turn') = '" + row.id + "'",
    "UPDATE journal_events SET at = '2000-01-01T00:00:00.000Z' WHERE json_extract(body, '$.kind') = 'resumed'",
    "UPDATE journal_events SET at = '2000-01-01T00:00:00.000Z' WHERE eventKey = 'terminal'",
  ];
  for (const sql of cases) {
    const name = sql.includes("journal_events") ? "commands" : "core";
    const path = join(directory, name + ".sqlite");
    evidence(name, db => {
      db.prepare("VACUUM INTO ?").run(path + ".saved");
      assert.equal(db.prepare(sql).run().changes, 1);
      if (sql.includes("home_asks_v1")) db.exec("UPDATE home_asks_meta SET changed = 0");
    });
    await assert.rejects(read(), sql);
    fs.renameSync(path + ".saved", path);
  }
  assert.equal((await read()).length, 7);
  assert.equal(f.calls.length, 3);
});
