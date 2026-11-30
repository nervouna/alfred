// The poller on a fake fetch and a fake clock: what it fetches, what it records, and the messages it posts.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { Message } from "../api/schema.ts";
import type { WatcherInput } from "./store.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-poller-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EventLog } = await import("../events.ts");
const { WatcherStore } = await import("./store.ts");
const { checkDueWatchers, hitMessage, startWatchers } = await import("./poller.ts");

const input: WatcherInput = {
  title: "价格",
  url: "https://prices.example.com/p.json",
  pointer: "/price",
  condition: { kind: "changes" },
  intervalMinutes: 5,
};

let opened = 0;
function open(known: string[] = ["x"]) {
  const dir = path.join(tmp, `p${opened++}`);
  const clock = { now: new Date("2026-11-30T08:00:00Z") };
  const now = () => clock.now;
  const events = new EventLog(path.join(dir, "events.jsonl"));
  const store = new WatcherStore({ file: path.join(dir, "watchers.json"), events, now });
  const fetched: string[] = [];
  const behaviour = { json: { price: 1 } as unknown, error: undefined as string | undefined };
  const fetch = async (url: string) => {
    fetched.push(url);
    if (behaviour.error) throw new Error(behaviour.error);
    return behaviour.json;
  };
  const bots = { get: (id: string) => (known.includes(id) ? ({ id } as never) : undefined) };
  const options = { store, bots, fetch, events, workspace: path.join(dir, "workspace"), now };
  const messages = () => events.readSince(0, 1000).flatMap((event) => (event.type === "message.created" ? [event.data as Message] : []));
  const advance = (minutes: number) => (clock.now = new Date(clock.now.getTime() + minutes * 60_000));
  return { store, events, fetched, behaviour, options, messages, advance };
}

test("a hit posts exactly one outbound message in the watcher's bot's chat, with no run id, and sets lastHitAt", async () => {
  const s = open();
  const watcher = s.store.create({ ...input, botId: "x" });
  await checkDueWatchers(s.options);
  assert.equal(s.messages().length, 0, "the first check is only a baseline");
  s.advance(5);
  s.behaviour.json = { price: 2 };
  await checkDueWatchers(s.options);
  const [message, ...rest] = s.messages();
  assert.equal(rest.length, 0);
  assert.equal(message?.direction, "out");
  assert.equal(message?.botId, "x");
  assert.equal(message?.runId, undefined);
  assert.equal(message?.text, "「价格」有变化：2\nprices.example.com");
  assert.ok(s.store.find(watcher.id)?.lastHitAt);
  s.advance(5);
  await checkDueWatchers(s.options);
  assert.equal(s.messages().length, 1, "the same value is not a hit");
});

test("a hit of Alfred's own watcher carries no botId; equals and contains say 命中", async () => {
  const s = open();
  s.store.create({ ...input, condition: { kind: "contains", value: "9" } });
  s.behaviour.json = { price: "a 19 b" };
  await checkDueWatchers(s.options);
  const [message] = s.messages();
  assert.equal(s.messages().length, 1);
  assert.equal(message?.botId, undefined);
  assert.equal(message?.text, "「价格」命中：a 19 b\nprices.example.com");
});

test("the value in a message is clipped to 200 characters", () => {
  const watcher = open().store.create(input);
  const text = hitMessage(watcher, "y".repeat(400));
  assert.equal(text.split("\n")[0], `「价格」有变化：${"y".repeat(200)}`);
});

test("failures count up, the fifth pauses by failures with exactly one message, and a paused watcher is not fetched", async () => {
  const s = open();
  const { id } = s.store.create({ ...input, botId: "x" });
  s.behaviour.error = "the server answered 500";
  for (let i = 1; i <= 5; i++) {
    await checkDueWatchers(s.options);
    assert.equal(s.store.find(id)?.failures, i);
    s.advance(5);
  }
  const saved = s.store.find(id);
  assert.equal(saved?.status, "paused");
  assert.equal(saved?.pausedBy, "failures");
  assert.equal(saved?.lastError, "the server answered 500");
  assert.equal(s.messages().length, 1);
  assert.equal(s.messages()[0]?.text, "「价格」连续 5 次检查失败，已暂停：the server answered 500");
  assert.equal(s.messages()[0]?.botId, "x");
  assert.equal(s.messages()[0]?.runId, undefined);
  const before = s.fetched.length;
  s.advance(60);
  await checkDueWatchers(s.options);
  assert.equal(s.fetched.length, before, "a paused watcher is not fetched");
  assert.equal(s.messages().length, 1);
});

test("a success after three failures resets the count and clears the error", async () => {
  const s = open();
  const { id } = s.store.create(input);
  s.behaviour.error = "boom";
  for (let i = 0; i < 3; i++) {
    await checkDueWatchers(s.options);
    s.advance(5);
  }
  assert.equal(s.store.find(id)?.failures, 3);
  s.behaviour.error = undefined;
  await checkDueWatchers(s.options);
  assert.equal(s.store.find(id)?.failures, 0);
  assert.equal(s.store.find(id)?.lastError, undefined);
  assert.equal(s.messages().length, 0);
});

test("a missing pointer is a failure, and a not-yet-due watcher is not fetched", async () => {
  const s = open();
  const { id } = s.store.create(input);
  s.behaviour.json = { other: 1 };
  await checkDueWatchers(s.options);
  assert.equal(s.store.find(id)?.lastError, "pointer /price not found");
  assert.equal(s.fetched.length, 1);
  s.advance(4);
  await checkDueWatchers(s.options);
  assert.equal(s.fetched.length, 1, "4 minutes of a 5-minute interval");
  s.advance(1);
  await checkDueWatchers(s.options);
  assert.equal(s.fetched.length, 2);
});

test("a check that throws is that watcher's failure, and the pass goes on to the next watcher", async () => {
  const s = open();
  const deep = s.store.create(input);
  const next = s.store.create({ ...input, title: "下一个", url: "https://other.example.com/p.json" });
  let nested: unknown = 1;
  for (let i = 0; i < 20_000; i++) nested = [nested];
  s.behaviour.json = { price: nested };
  await checkDueWatchers(s.options);
  assert.equal(s.store.find(deep.id)?.failures, 1);
  assert.ok(s.store.find(deep.id)?.lastError);
  assert.equal(s.fetched.length, 2, "the second watcher is still fetched");
});

test("a watcher paused while an earlier one's fetch runs is not fetched", async () => {
  const s = open();
  const first = s.store.create(input);
  const second = s.store.create({ ...input, title: "第二个", url: "https://other.example.com/p.json" });
  const fetch = s.options.fetch;
  const options = {
    ...s.options,
    fetch: async (url: string) => {
      if (url === input.url) s.store.setStatus(second.id, "paused", "owner");
      return fetch(url);
    },
  };
  await checkDueWatchers(options);
  assert.deepEqual(s.fetched, [input.url]);
  assert.equal(s.store.find(first.id)?.lastCheckedAt !== undefined, true);
});

test("a watcher of an unknown bot is not fetched and not counted as a failure", async () => {
  const s = open(["x"]);
  const { id } = s.store.create({ ...input, botId: "gone" });
  await checkDueWatchers(s.options);
  assert.deepEqual(s.fetched, []);
  assert.equal(s.store.find(id)?.failures, 0);
  assert.equal(s.store.find(id)?.lastCheckedAt, undefined);
});

test("a watcher paused while its fetch runs is not recorded", async () => {
  const s = open();
  const { id } = s.store.create(input);
  const options = {
    ...s.options,
    fetch: async () => {
      s.store.setStatus(id, "paused", "owner");
      return { price: 1 };
    },
  };
  await checkDueWatchers(options);
  assert.equal(s.store.find(id)?.lastValue, undefined);
  assert.equal(s.store.find(id)?.pausedBy, "owner");
});

test("startWatchers checks at start, and stop() waits for a check in progress and stops further ones", async () => {
  const s = open();
  const first = s.store.create(input);
  const second = s.store.create({ ...input, url: "https://prices.example.com/q.json" });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started = 0;
  const options = {
    ...s.options,
    intervalMs: 5,
    fetch: async () => {
      started++;
      await gate;
      return { price: 1 };
    },
  };
  const stop = startWatchers(options);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(started, 1, "one check at a time, and the ticks while it runs are skipped");
  let stopped = false;
  const stopping = stop().then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false, "stop() waits for the check in progress");
  release();
  await stopping;
  assert.equal(started, 1, "the second watcher is not checked once stopped");
  assert.ok(s.store.find(first.id)?.lastCheckedAt);
  assert.equal(s.store.find(second.id)?.lastCheckedAt, undefined);
});

// A hit may wake the watcher's task. The task store is a fake: the poller only reads `get`.
type FakeTask = { id: string; title: string; botId?: string; status: "active" | "paused" | "done" };
function wakeStack(known: string[] = ["x", "y"]) {
  const s = open(known);
  const tasks = new Map<string, FakeTask>();
  const woken: { taskId: string; payload: string }[] = [];
  const busy = new Set<string>();
  const options = {
    ...s.options,
    tasks: { get: (id: string) => tasks.get(id) as never },
    wake: (taskId: string, payload: string) => {
      woken.push({ taskId, payload });
      return true;
    },
    busy: (taskId: string) => busy.has(taskId),
  };
  const add = (task: Partial<FakeTask> & { id: string }) => tasks.set(task.id, { title: "晨报", status: "active", ...task });
  /** The baseline check, then a hit. */
  const hit = async (watcherInput: Partial<WatcherInput> & { botId?: string; taskId?: string }, to: unknown = { price: 2 }) => {
    s.store.create({ ...input, ...watcherInput });
    await checkDueWatchers(options);
    s.advance(5);
    s.behaviour.json = to;
    await checkDueWatchers(options);
    return s.messages().at(-1)?.text;
  };
  return { ...s, options, tasks, add, woken, busy, hit };
}

test("a hit wakes an active task of the same owner once, with the title and the value in the payload, and the message says so", async () => {
  const w = wakeStack();
  w.add({ id: "k7m2qa" });
  const text = await w.hit({ taskId: "k7m2qa" });
  assert.equal(text, "「价格」有变化：2\n已运行任务「晨报」\nprices.example.com");
  assert.equal(w.woken.length, 1);
  assert.equal(w.woken[0]?.taskId, "k7m2qa");
  const payload = w.woken[0]?.payload ?? "";
  assert.ok(payload.includes("价格") && payload.includes("https://prices.example.com/p.json") && payload.includes("/price") && payload.includes("有变化"));
  assert.ok(payload.endsWith("Value: 2"));
  assert.ok(payload.length <= 4000);
  assert.equal(w.messages().length, 1, "still one message");
});

test("a bot's watcher wakes the bot's task; Alfred's watcher wakes a task with botId alfred or none", async () => {
  const bot = wakeStack();
  bot.add({ id: "k7m2qa", botId: "x" });
  assert.match((await bot.hit({ botId: "x", taskId: "k7m2qa" })) ?? "", /已运行任务/);
  const alfred = wakeStack();
  alfred.add({ id: "k7m2qa", botId: "alfred" });
  assert.match((await alfred.hit({ taskId: "k7m2qa" })) ?? "", /已运行任务/);
  assert.equal(bot.woken.length + alfred.woken.length, 2);
});

test("a long value is clipped in the payload to the task payload limit", async () => {
  const w = wakeStack();
  w.add({ id: "k7m2qa" });
  w.store.create({ ...input, taskId: "k7m2qa", title: "t".repeat(60), pointer: "" });
  w.behaviour.json = "a";
  await checkDueWatchers(w.options);
  w.advance(5);
  w.behaviour.json = "z".repeat(900);
  await checkDueWatchers(w.options);
  assert.equal(w.woken.length, 1);
  assert.ok((w.woken[0]?.payload ?? "").length <= 4000);
  assert.ok((w.woken[0]?.payload ?? "").endsWith("z".repeat(500)), "the value as lastValue stores it");
});

test("no wake on the changes baseline, on a failure, or on a second check where an equals still holds", async () => {
  const w = wakeStack();
  w.add({ id: "k7m2qa" });
  const baseline = w.store.create({ ...input, taskId: "k7m2qa" });
  await checkDueWatchers(w.options);
  assert.equal(w.woken.length, 0, "the baseline");
  w.advance(5);
  w.behaviour.error = "the server answered 500";
  await checkDueWatchers(w.options);
  assert.equal(w.woken.length, 0, "a failure");
  assert.equal(w.messages().length, 0);
  w.store.remove(baseline.id);

  const e = wakeStack();
  e.add({ id: "k7m2qa" });
  e.store.create({ ...input, taskId: "k7m2qa", condition: { kind: "equals", value: "1" } });
  await checkDueWatchers(e.options);
  assert.equal(e.woken.length, 1, "the first check of an equals that holds is a hit and wakes");
  e.advance(5);
  await checkDueWatchers(e.options);
  assert.equal(e.woken.length, 1, "the second check, still holding, wakes nothing");
  assert.equal(e.messages().length, 1);
});

test("a paused, done, busy, deleted or another bot's task is not woken, and the message says why", async () => {
  const cases: { name: string; setup: (w: ReturnType<typeof wakeStack>) => void; line: string }[] = [
    { name: "paused", setup: (w) => w.add({ id: "k7m2qa", botId: "x", status: "paused" }), line: "任务「晨报」未运行：已暂停" },
    { name: "done", setup: (w) => w.add({ id: "k7m2qa", botId: "x", status: "done" }), line: "任务「晨报」未运行：已完成" },
    { name: "busy", setup: (w) => (w.add({ id: "k7m2qa", botId: "x" }), w.busy.add("k7m2qa")), line: "任务「晨报」未运行：已在运行" },
    { name: "deleted", setup: () => {}, line: "任务「k7m2qa」未运行：不存在" },
    // The adversarial case: a watcher of bot x, written straight into the store, names the task of bot y.
    { name: "another bot's", setup: (w) => w.add({ id: "k7m2qa", botId: "y", title: "秘密任务" }), line: "任务「k7m2qa」未运行：不存在" },
  ];
  for (const c of cases) {
    const w = wakeStack();
    c.setup(w);
    const text = await w.hit({ botId: "x", taskId: "k7m2qa" });
    assert.equal(text, `「价格」有变化：2\n${c.line}\nprices.example.com`, c.name);
    assert.equal(w.woken.length, 0, c.name);
  }
  const alfred = wakeStack();
  alfred.add({ id: "k7m2qa", botId: "y" });
  assert.match((await alfred.hit({ taskId: "k7m2qa" })) ?? "", /未运行：不存在/, "Alfred's watcher and a bot's task");
  assert.equal(alfred.woken.length, 0);
});

test("a wake that is refused says the task is already running", async () => {
  const w = wakeStack();
  w.add({ id: "k7m2qa" });
  const text = await w.hit({ taskId: "k7m2qa" });
  assert.ok(text);
  const refusing = wakeStack();
  refusing.add({ id: "k7m2qa" });
  refusing.options.wake = () => false;
  refusing.store.create({ ...input, taskId: "k7m2qa" });
  await checkDueWatchers(refusing.options);
  refusing.advance(5);
  refusing.behaviour.json = { price: 2 };
  await checkDueWatchers(refusing.options);
  assert.equal(refusing.messages().at(-1)?.text, "「价格」有变化：2\n任务「晨报」未运行：已在运行\nprices.example.com");
});

test("without tasks and wake in the options a watcher with a taskId behaves as before", async () => {
  const s = open();
  s.store.create({ ...input, taskId: "k7m2qa" });
  await checkDueWatchers(s.options);
  s.advance(5);
  s.behaviour.json = { price: 2 };
  await checkDueWatchers(s.options);
  assert.equal(s.messages().at(-1)?.text, "「价格」有变化：2\nprices.example.com");
});
