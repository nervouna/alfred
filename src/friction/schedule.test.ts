// The daily reading for friction, on a fake clock and a fake timer: no model is called, and nothing is read.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

import type { FrictionReply } from "./generate.ts";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-schedule-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

const { FRICTION_SCHEDULE_FILE, startDailyFriction } = await import("./schedule.ts");
const { frictionAt, parseFrictionAt } = await import("../agent/config.ts");
const { STATE_DIR } = await import("../store.ts");

const at = (time: string, day = "2026-12-03") => new Date(`${day}T${time}:00+08:00`);
const MINUTE_MS = 60_000;

let opened = 0;
function setup({ time = "09:30", start = at("09:00"), file, replies }: { time?: string | null; start?: Date; file?: string; replies?: FrictionReply[] } = {}) {
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval"] });
  const stateFile = file ?? path.join(tmp, `case-${opened++}`, "friction-schedule.json");
  const clock = { now: start };
  const calls: number[] = [];
  const queued = [...(replies ?? [])];
  const read = (): FrictionReply => {
    calls.push(clock.now.getTime());
    return queued.shift() ?? { ok: true, body: { runId: "k7m2qa" } };
  };
  const schedule = { at: time };
  const stop = startDailyFriction({ at: () => schedule.at, read, file: stateFile, now: () => clock.now });
  const tick = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
    mock.timers.tick(ms);
  };
  const jump = (to: Date) => {
    clock.now = to;
    mock.timers.tick(MINUTE_MS);
  };
  return { calls, stop, tick, jump, stateFile, schedule };
}

test("it is off by default: ALFRED_FRICTION_AT unset or empty gives no time, a time gives it, anything else fails", () => {
  assert.equal(frictionAt({}), undefined);
  assert.equal(frictionAt({ ALFRED_FRICTION_AT: "" }), undefined);
  assert.equal(frictionAt({ ALFRED_FRICTION_AT: " 06:45 " }), "06:45");
  assert.throws(() => frictionAt({ ALFRED_FRICTION_AT: "6pm" }), /ALFRED_FRICTION_AT must be a 24-hour time as HH:MM/);
  assert.throws(() => parseFrictionAt("24:00"), /ALFRED_FRICTION_AT/);
});

test("with no time nothing is read, and a time turns it on from the next check", () => {
  const s = setup({ time: null, start: at("10:00") });
  s.tick(MINUTE_MS);
  assert.deepEqual(s.calls, []);
  s.schedule.at = "09:30";
  s.tick(MINUTE_MS);
  assert.equal(s.calls.length, 1);
  s.stop();
});

test("it reads once a day: not before the time, once at it, not again that day, and again the next day", () => {
  const s = setup({ start: at("09:28") });
  s.tick(MINUTE_MS);
  assert.deepEqual(s.calls, []);
  s.tick(MINUTE_MS);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0], at("09:30").getTime());
  assert.deepEqual(JSON.parse(fs.readFileSync(s.stateFile, "utf8")), { lastDay: "2026-12-03" });
  for (let t = at("09:45"); t < at("23:50"); t = new Date(t.getTime() + 41 * MINUTE_MS)) s.jump(t);
  assert.equal(s.calls.length, 1);
  s.jump(at("09:30", "2026-12-04"));
  assert.equal(s.calls.length, 2);
  s.stop();
});

test("a restart on the same day does not read again, and a restart on the next day does", () => {
  const first = setup({ start: at("09:31") });
  assert.equal(first.calls.length, 1);
  first.stop();
  const again = setup({ start: at("12:00"), file: first.stateFile });
  assert.deepEqual(again.calls, []);
  again.stop();
  const nextDay = setup({ start: at("09:40", "2026-12-04"), file: first.stateFile });
  assert.equal(nextDay.calls.length, 1);
  nextDay.stop();
});

test("a day with nothing new to read is done: the reading made no run, and no second one is made", () => {
  const s = setup({ start: at("09:30"), replies: [{ ok: true, body: {} }] });
  assert.equal(s.calls.length, 1);
  s.tick(MINUTE_MS);
  s.tick(MINUTE_MS);
  assert.equal(s.calls.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(s.stateFile, "utf8")).lastDay, "2026-12-03");
  s.stop();
});

test("a refusal leaves the day open and the next check tries again; a start more than 6 hours late is skipped for the day", () => {
  const s = setup({ start: at("09:30"), replies: [{ ok: false, status: 409, error: "friction is being read" }] });
  assert.equal(s.calls.length, 1);
  assert.equal(fs.existsSync(s.stateFile), false);
  s.tick(MINUTE_MS);
  assert.equal(s.calls.length, 2);
  s.stop();
  const late = setup({ start: at("16:00", "2026-12-05") });
  assert.deepEqual(late.calls, []);
  assert.equal(JSON.parse(fs.readFileSync(late.stateFile, "utf8")).lastDay, "2026-12-05");
  late.stop();
});

test("the finished day is in friction-schedule.json in the state directory, beside the ideas' own file", () => {
  assert.equal(FRICTION_SCHEDULE_FILE, path.join(STATE_DIR, "friction-schedule.json"));
});
