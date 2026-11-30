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
