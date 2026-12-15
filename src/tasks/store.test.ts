import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

import type { Schedule } from "../api/schema.ts";

// Schedules are local times: pin the zone before any date is made, so the result does not depend on the machine.
process.env.TZ = "Asia/Taipei";
// store.ts reads this at import time (through runs.ts), so set it before loading the module under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-tasks-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EventLog } = await import("../events.ts");
const { TaskListSchema } = await import("../api/schema.ts");
const { InvalidTask, TaskStore } = await import("./store.ts");

const at = (iso: string) => new Date(iso);
const START = at("2026-10-26T01:00:00Z"); // Monday 09:00 in Taipei
/** The clock the stores read; each test starts at START and may move it. */
let clock = START;
const now = () => clock;
beforeEach(() => {
  clock = START;
});

const morning: Schedule = { kind: "daily", time: "08:00" };

let opened = 0;
/** A store on files of its own, reading the clock. */
function open() {
  const dir = path.join(tmp, `store-${opened++}`);
  const file = path.join(dir, "tasks.json");
  const events = new EventLog(path.join(dir, "events.jsonl"));
  return { file, events, store: new TaskStore({ file, events, now }) };
}

/** The task.updated events of a log, as [task id, status], oldest first. */
function updates(events: InstanceType<typeof EventLog>): [string, string][] {
  return events.readSince(0).flatMap((event) => (event.type === "task.updated" ? [[event.data.id, event.data.status] as [string, string]] : []));
}

test("create applies the defaults, computes the first run and writes the file", () => {
  const { file, events, store } = open();
  const task = store.create({ title: "晨报", brief: "Summarize overnight news", schedule: morning }, "chat");

  assert.match(task.id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.equal(task.status, "active");
  assert.equal(task.model, "haiku");
  assert.equal(task.budgetUsd, 2);
  assert.equal(task.origin, "chat");
  assert.deepEqual(task.skips, []);
  assert.equal(task.createdAt, "2026-10-26T01:00:00.000Z");
  assert.equal(task.nextRunAt, "2026-10-27T00:00:00.000Z", "08:00 has passed today, so tomorrow at 08:00 Taipei");
  assert.deepEqual(TaskListSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))), { timeZone: "Asia/Taipei", tasks: [task] });
  assert.deepEqual(updates(events), [[task.id, "active"]]);
});

test("a one-time task whose time has passed is refused, and nothing is written", () => {
  const { file, events, store } = open();
  assert.throws(
    () => store.create({ title: "过期", brief: "x", schedule: { kind: "once", at: "2026-10-26T00:00:00.000Z" } }, "chat"),
    InvalidTask,
  );
  assert.deepEqual(store.list(), []);
  assert.equal(fs.existsSync(file), false);
  assert.equal(events.readSince(0).length, 0);
});

/** Runs `body` with the monthly setting on or off, and puts it back. */
function withMonthly<T>(value: string | undefined, body: () => T): T {
  const before = process.env.ALFRED_MONTHLY_TASKS;
  if (value === undefined) delete process.env.ALFRED_MONTHLY_TASKS;
  else process.env.ALFRED_MONTHLY_TASKS = value;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env.ALFRED_MONTHLY_TASKS;
    else process.env.ALFRED_MONTHLY_TASKS = before;
  }
}

test("a monthly schedule is refused unless the setting is on, on create and on update, also when paused; a last day is not", () => {
  const { file, events, store } = open();
  const monthly: Schedule = { kind: "monthly", days: [1, 2, 3], time: "08:00" };
  withMonthly(undefined, () => {
    assert.throws(() => store.create({ title: "月初", brief: "x", schedule: monthly }, "chat"), InvalidTask);
  });
  assert.equal(fs.existsSync(file), false);
  assert.equal(events.readSince(0).length, 0);
  const task = store.create({ title: "早报", brief: "x", schedule: morning }, "chat");
  store.update(task.id, { status: "paused" });
  withMonthly("0", () => {
    assert.throws(() => store.update(task.id, { schedule: monthly }), InvalidTask);
    assert.throws(() => store.update(task.id, { schedule: monthly, status: "active" }), InvalidTask);
  });
  assert.deepEqual(store.get(task.id)?.schedule, morning);
  assert.equal(store.get(task.id)?.status, "paused");

  const until = { kind: "daily", time: "08:00", until: "2026-12-31" } as const;
  withMonthly(undefined, () => assert.equal(store.update(task.id, { schedule: until })?.schedule.kind, "daily"));
  const on = withMonthly("1", () => store.create({ title: "月初", brief: "x", schedule: monthly }, "chat"));
  assert.equal(on.nextRunAt, "2026-11-01T00:00:00.000Z", "the 1st, 08:00 in Taipei");
  withMonthly("true", () => assert.equal(store.update(task.id, { schedule: monthly })?.schedule.kind, "monthly"));
});

test("a last day that has passed is refused on create and on update, also when paused, and nothing is written", () => {
  const { file, events, store } = open();
  const past: Schedule = { kind: "daily", time: "08:00", until: "2026-10-25" };
  assert.throws(() => store.create({ title: "过了", brief: "x", schedule: past }, "chat"), InvalidTask);
  // Today is the last day, but today's 08:00 has gone: no run is left either.
  assert.throws(() => store.create({ title: "今天", brief: "x", schedule: { kind: "daily", time: "08:00", until: "2026-10-26" } }, "chat"), InvalidTask);
  assert.equal(fs.existsSync(file), false);
  const task = store.create({ title: "早报", brief: "x", schedule: morning }, "chat");
  store.update(task.id, { status: "paused" });
  assert.throws(() => store.update(task.id, { schedule: past }), InvalidTask);
  assert.deepEqual(store.get(task.id)?.schedule, morning);
  assert.equal(events.readSince(0).length, 2, "the create and the pause");
});

test("a last day is inclusive: a run on that day happens, the one after is none, and the task is done when the last run is taken", () => {
  const { events, store } = open();
  clock = at("2026-12-30T00:00:00Z"); // 08:00 on 30 December in Taipei
  const task = store.create({ title: "年终", brief: "x", schedule: { kind: "daily", time: "09:00", until: "2026-12-31" } }, "chat");
  assert.equal(task.nextRunAt, "2026-12-30T01:00:00.000Z");
  clock = at("2026-12-30T01:00:00Z");
  assert.equal(store.takeDue().length, 1);
  assert.equal(store.get(task.id)?.nextRunAt, "2026-12-31T01:00:00.000Z", "the boundary day still runs");
  assert.equal(store.get(task.id)?.status, "active");
  clock = at("2026-12-31T01:00:00Z");
  const last = store.takeDue();
  assert.equal(last.length, 1, "its last run is handed over");
  assert.equal(last[0]?.task.status, "done");
  assert.equal("nextRunAt" in (store.get(task.id) ?? {}), false);
  assert.deepEqual(updates(events).slice(-1), [[task.id, "done"]], "the event says it is done");
  clock = at("2027-01-01T01:00:00Z");
  assert.deepEqual(store.takeDue(), [], "nothing after the last day");
});

test("a monthly task runs on its days, skips a month that has none of them, and is done after its last day", () => {
  const { store } = open();
  clock = at("2027-01-30T00:00:00Z");
  const task = withMonthly("1", () => store.create({ title: "月底", brief: "x", schedule: { kind: "monthly", days: [29, 30, 31], time: "09:00", until: "2027-03-01" } }, "chat"));
  const seen: string[] = [];
  for (let i = 0; i < 8 && store.get(task.id)?.status === "active"; i++) {
    clock = at(store.get(task.id)?.nextRunAt ?? "");
    for (const run of store.takeDue()) seen.push(run.scheduledAt.toISOString());
  }
  assert.deepEqual(seen, ["2027-01-30T01:00:00.000Z", "2027-01-31T01:00:00.000Z"], "February has none of 29 to 31");
  assert.equal(store.get(task.id)?.status, "done", "29 to 31 March are after the last day");
});

test("a recurring task whose last day passes while it is paused, then resumed, does not run and is done", () => {
  const { events, store } = open();
  const task = store.create({ title: "到期", brief: "x", schedule: { kind: "weekly", days: [1, 2, 3, 4, 5, 6, 7], time: "09:00", until: "2026-10-28" } }, "chat");
  store.update(task.id, { status: "paused" });
  clock = at("2026-11-02T01:00:00Z");
  assert.deepEqual(store.takeDue(), [], "paused tasks never run");
  const resumed = store.update(task.id, { status: "active" });
  assert.equal(resumed?.status, "done");
  assert.equal(resumed && "nextRunAt" in resumed, false);
  assert.deepEqual(updates(events).slice(-1), [[task.id, "done"]]);
  clock = at("2026-11-09T01:00:00Z");
  assert.deepEqual(store.takeDue(), [], "no run after the last day");
  // Resuming a done task whose last day has passed stays done too.
  assert.equal(store.update(task.id, { status: "active" })?.status, "done");
});

test("pausing drops the next run, and resuming counts from now", () => {
  const { store } = open();
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  const paused = store.update(task.id, { status: "paused" });
  assert.equal(paused?.status, "paused");
  assert.equal(paused && "nextRunAt" in paused, false);

  clock = at("2026-10-30T01:00:00Z"); // Friday 09:00 in Taipei
  assert.equal(store.update(task.id, { status: "active" })?.nextRunAt, "2026-10-31T00:00:00.000Z", "Saturday 08:00 Taipei");
  assert.equal(store.update("zzzzzz", { status: "paused" }), undefined, "no such task");
});

test("an interval starts over when it is resumed or given a new schedule", () => {
  const { store } = open();
  const task = store.create({ title: "盯盘", brief: "x", schedule: { kind: "interval", hours: 6 } }, "manual");
  assert.equal(task.nextRunAt, "2026-10-26T07:00:00.000Z", "six hours after now");
  assert.equal(store.update(task.id, { schedule: { kind: "interval", hours: 12 } })?.nextRunAt, "2026-10-26T13:00:00.000Z");
  store.update(task.id, { status: "paused" });
  clock = at("2026-10-26T04:00:00Z");
  assert.equal(store.update(task.id, { status: "active" })?.nextRunAt, "2026-10-26T16:00:00.000Z");
});

test("a change to a one-time task whose time has passed is refused, and changes nothing", () => {
  const { events, store } = open();
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  assert.throws(() => store.update(task.id, { schedule: { kind: "once", at: "2026-10-26T00:00:00.000Z" } }), InvalidTask);
  assert.deepEqual(store.get(task.id), task);
  assert.equal(events.readSince(0).length, 1, "only the create");
});

test("a new store reads the same tasks, newest created first; a file that is not a task list is an error", () => {
  const { file, events, store } = open();
  const first = store.create({ title: "一", brief: "x", schedule: morning }, "manual");
  clock = at("2026-10-26T02:00:00Z");
  const second = store.create({ title: "二", brief: "x", schedule: { kind: "interval", hours: 2 } }, "chat");

  const reopened = new TaskStore({ file, events, now });
  assert.deepEqual(reopened.list(), [second, first]);
  assert.deepEqual(reopened.get(first.id), first);

  fs.writeFileSync(file, JSON.stringify({ tasks: "nope" }));
  assert.throws(() => new TaskStore({ file, events, now }), (err: unknown) => err instanceof Error && err.message.includes(file));
  fs.writeFileSync(file, "{ not json");
  assert.throws(() => new TaskStore({ file, events, now }), (err: unknown) => err instanceof Error && err.message.includes(file));
});

test("a missing file is an empty list", () => {
  const { store } = open();
  assert.deepEqual(store.list(), []);
});

test("recordRun and recordSkip add to the task", () => {
  const { store } = open();
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  const ran = store.recordRun(task.id, "k7m2qa", at("2026-10-26T00:00:00Z"));
  assert.equal(ran?.lastRunId, "k7m2qa");
  assert.equal(ran?.lastRunAt, "2026-10-26T00:00:00.000Z");
  assert.deepEqual(store.recordSkip(task.id, at("2026-10-25T00:00:00Z"), "daily-cap")?.skips, [{ at: "2026-10-25T00:00:00.000Z", reason: "daily-cap" }]);
  assert.equal(store.recordRun("zzzzzz", "k7m2qa", START), undefined);
});

test("a run two hours late is due, and the task moves on", () => {
  const { events, store } = open();
  clock = at("2026-10-25T23:00:00Z"); // Monday 07:00 in Taipei
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  assert.equal(task.nextRunAt, "2026-10-26T00:00:00.000Z");

  clock = at("2026-10-26T02:00:00Z"); // 10:00 in Taipei
  const due = store.takeDue();
  assert.deepEqual(due.map((d) => [d.task.id, d.scheduledAt.toISOString()]), [[task.id, "2026-10-26T00:00:00.000Z"]]);
  assert.equal(due[0]?.task.nextRunAt, "2026-10-27T00:00:00.000Z");
  assert.deepEqual(store.get(task.id)?.skips, []);
  assert.equal(store.takeDue().length, 0, "nothing is due again");
  assert.equal(updates(events).length, 2, "the create and the move");
});

test("a run seven hours late is skipped as missed, and the next run is tomorrow", () => {
  const { store } = open();
  clock = at("2026-10-25T23:00:00Z");
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  clock = at("2026-10-26T07:00:00Z"); // 15:00 in Taipei
  assert.deepEqual(store.takeDue(), []);
  assert.deepEqual(store.get(task.id)?.skips, [{ at: "2026-10-26T00:00:00.000Z", reason: "missed" }]);
  assert.equal(store.get(task.id)?.nextRunAt, "2026-10-27T00:00:00.000Z");
});

test("after three days down, the latest run is due and the three missed days are skipped", () => {
  const { store } = open();
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual"); // Monday 09:00, next Tuesday 08:00
  clock = at("2026-10-30T02:00:00Z"); // Friday 10:00 in Taipei: Friday's run is two hours old
  const due = store.takeDue();
  assert.deepEqual(due.map((d) => d.scheduledAt.toISOString()), ["2026-10-30T00:00:00.000Z"]);
  assert.deepEqual(store.get(task.id)?.skips, [
    { at: "2026-10-29T00:00:00.000Z", reason: "missed" },
    { at: "2026-10-28T00:00:00.000Z", reason: "missed" },
    { at: "2026-10-27T00:00:00.000Z", reason: "missed" },
  ]);
  assert.equal(store.get(task.id)?.nextRunAt, "2026-10-31T00:00:00.000Z");
  assert.equal(store.takeDue().length, 0);
});

test("an interval keeps its cadence after a late run", () => {
  const { store } = open();
  const task = store.create({ title: "盯盘", brief: "x", schedule: { kind: "interval", hours: 2 } }, "manual");
  assert.equal(task.nextRunAt, "2026-10-26T03:00:00.000Z");
  clock = at("2026-10-26T09:30:00Z");
  const due = store.takeDue();
  assert.deepEqual(due.map((d) => d.scheduledAt.toISOString()), ["2026-10-26T09:00:00.000Z"]);
  assert.deepEqual(store.get(task.id)?.skips.map((s) => s.at), ["2026-10-26T07:00:00.000Z", "2026-10-26T05:00:00.000Z", "2026-10-26T03:00:00.000Z"]);
  assert.equal(store.get(task.id)?.nextRunAt, "2026-10-26T11:00:00.000Z", "on the two-hour cadence, not 2 hours after the late run");
});

test("a one-time task ends when its run is due, and when its run is missed", () => {
  const { store } = open();
  clock = at("2026-10-26T03:00:00Z");
  const soon = store.create({ title: "一次", brief: "x", schedule: { kind: "once", at: "2026-10-26T04:00:00.000Z" } }, "chat");
  clock = at("2026-10-26T04:30:00Z");
  const due = store.takeDue();
  assert.deepEqual(due.map((d) => d.task.id), [soon.id]);
  assert.equal(due[0]?.task.status, "done");
  assert.equal(due[0] && "nextRunAt" in due[0].task, false);

  const late = store.create({ title: "过期", brief: "x", schedule: { kind: "once", at: "2026-10-26T06:00:00.000Z" } }, "chat");
  clock = at("2026-10-26T13:00:00Z");
  assert.deepEqual(store.takeDue(), []);
  assert.equal(store.get(late.id)?.status, "done");
  assert.deepEqual(store.get(late.id)?.skips, [{ at: "2026-10-26T06:00:00.000Z", reason: "missed" }]);
});

test("skips are capped at ten, newest first", () => {
  const { store } = open();
  clock = at("2026-10-25T23:00:00Z");
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual"); // first run 26 October 08:00
  clock = at("2026-11-10T01:00:00Z"); // 09:00 on 10 November; that day's 08:00 run is an hour old
  assert.equal(store.takeDue().length, 1);
  const skips = store.get(task.id)?.skips ?? [];
  assert.equal(skips.length, 10);
  assert.equal(skips[0]?.at, "2026-11-09T00:00:00.000Z");
  assert.equal(skips[9]?.at, "2026-10-31T00:00:00.000Z");
});

test("onScheduleChange hears every update that carries a schedule, the same one included, and nothing else", () => {
  const { store } = open();
  const heard: string[] = [];
  const stop = store.onScheduleChange((task) => heard.push(task.schedule.kind === "daily" ? task.schedule.time : task.schedule.kind));
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  store.update(task.id, { title: "早报" });
  store.update(task.id, { status: "paused" });
  store.update(task.id, { schedule: { kind: "daily", time: "09:00" } });
  store.update(task.id, { schedule: { kind: "daily", time: "09:00" } });
  store.recordRun(task.id, "k7m2qa", clock);
  assert.deepEqual(heard, ["09:00", "09:00"]);
  stop();
  store.update(task.id, { schedule: morning });
  assert.equal(heard.length, 2);
});

test("onStatusChange hears a status change made through update, and nothing else", () => {
  const { store } = open();
  const heard: [string, string, string][] = [];
  store.onStatusChange((task, previous) => heard.push([task.id, previous, task.status]));
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  const once = store.create({ title: "一次", brief: "x", schedule: { kind: "once", at: "2026-10-26T02:00:00.000Z" } }, "manual");
  assert.deepEqual(heard, [], "a new task is no change");

  store.update(task.id, { title: "早报", schedule: { kind: "daily", time: "09:00" }, status: "active" });
  store.update(task.id, { status: "paused" });
  store.update(task.id, { status: "paused", title: "还是暂停" });
  store.update(task.id, { status: "active" });
  store.update(task.id, { status: "done" });
  store.update("zzzzzz", { status: "done" });
  store.recordRun(task.id, "k7m2qa", clock);
  store.recordSkip(task.id, clock, "missed");
  assert.deepEqual(heard, [
    [task.id, "active", "paused"],
    [task.id, "paused", "active"],
    [task.id, "active", "done"],
  ]);

  clock = at("2026-10-26T03:00:00Z");
  assert.equal(store.takeDue().length, 1);
  assert.equal(store.get(once.id)?.status, "done", "the store ended the one-time task as its run was taken");
  assert.equal(heard.length, 3, "and that is not a change of the owner's");
});

test("an explicit done on a task that is done already is announced, and a store's own done is not", () => {
  const { store } = open();
  const heard: [string, string, string][] = [];
  store.onStatusChange((task, previous) => heard.push([task.id, previous, task.status]));
  const once = store.create({ title: "一次", brief: "x", schedule: { kind: "once", at: "2026-10-26T02:00:00.000Z" } }, "manual");
  clock = at("2026-10-26T03:00:00Z");
  assert.equal(store.takeDue().length, 1);
  assert.deepEqual(heard, []);

  store.update(once.id, { status: "done" });
  assert.deepEqual(heard, [[once.id, "done", "done"]]);
  store.update(once.id, { title: "改名" });
  assert.equal(heard.length, 1, "a done that is not asked for is not an end");
});

test("a listener is told after the change is saved and logged, may stop listening, and cannot fail the update", () => {
  const { file, events, store } = open();
  const task = store.create({ title: "晨报", brief: "x", schedule: morning }, "manual");
  const seen: string[] = [];
  const stop = store.onStatusChange((changed) => {
    const saved = (JSON.parse(fs.readFileSync(file, "utf8")) as { tasks: { status: string }[] }).tasks[0]?.status;
    seen.push(`${store.get(changed.id)?.status} ${saved} ${updates(events).length}`);
    throw new Error("listener broke");
  });
  const second = store.onStatusChange((changed) => seen.push(`second ${changed.status}`));

  const paused = store.update(task.id, { status: "paused" });
  assert.equal(paused?.status, "paused", "the update went through");
  assert.deepEqual(seen, ["paused paused 2", "second paused"], "the first listener's error did not keep the second from hearing");

  stop();
  store.update(task.id, { status: "done" });
  assert.deepEqual(seen, ["paused paused 2", "second paused", "second done"]);
  second();
  store.update(task.id, { status: "paused" });
  assert.equal(seen.length, 3);
});

test("a bot's task stores its botId in the file, the event and every later change; Alfred's tasks store none, and \"alfred\" is not a bot", () => {
  const { file, events, store } = open();
  const mine = store.create({ botId: "tax", title: "税务提醒", brief: "Check the filing dates", schedule: morning }, "manual");
  const alfred = store.create({ title: "晨报", brief: "Summarize overnight news", schedule: morning }, "manual");

  assert.equal(mine.botId, "tax");
  assert.equal(Object.hasOwn(alfred, "botId"), false);
  const onDisk = TaskListSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))).tasks;
  assert.equal(onDisk.find((t) => t.id === mine.id)?.botId, "tax");
  assert.equal(Object.hasOwn(onDisk.find((t) => t.id === alfred.id) ?? {}, "botId"), false);
  const emitted = events.readSince(0).flatMap((e) => (e.type === "task.updated" ? [e.data] : []));
  assert.equal(emitted.find((t) => t.id === mine.id)?.botId, "tax");
  assert.equal(Object.hasOwn(emitted.find((t) => t.id === alfred.id) ?? {}, "botId"), false);

  const paused = store.update(mine.id, { status: "paused", title: "新标题" });
  assert.equal(paused?.botId, "tax", "a change never moves the task to another bot");
  assert.equal(store.get(mine.id)?.botId, "tax");
  assert.equal(store.recordRun(mine.id, "k7m2qa", new Date())?.botId, "tax");
  assert.equal(new TaskStore({ file, events, now }).get(mine.id)?.botId, "tax", "it replays from the file");
});
