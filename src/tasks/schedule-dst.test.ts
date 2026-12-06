import assert from "node:assert/strict";
import { test } from "node:test";

import type { Schedule } from "../api/schema.ts";

// New York moves its clocks forward on 2026-03-08 (02:00 to 03:00) and back on 2026-11-01 (02:00 to 01:00).
process.env.TZ = "America/New_York";

const { nextOccurrence, occurrencesBetween } = await import("./schedule.ts");

const at = (iso: string) => new Date(iso);

test("a daily time in the spring-forward gap runs once, at the time Date gives it", () => {
  const daily: Schedule = { kind: "daily", time: "02:30" };
  assert.deepEqual(occurrencesBetween(daily, at("2026-03-07T12:00:00-05:00"), at("2026-03-09T12:00:00-04:00")), [
    at("2026-03-08T03:30:00-04:00"), // 02:30 does not exist on 8 March; Date gives 03:30 EDT
    at("2026-03-09T02:30:00-04:00"),
  ]);
});

test("a daily time in the fall-back hour runs once, at its first instance", () => {
  const daily: Schedule = { kind: "daily", time: "01:30" };
  assert.deepEqual(occurrencesBetween(daily, at("2026-10-31T12:00:00-04:00"), at("2026-11-02T12:00:00-05:00")), [
    at("2026-11-01T01:30:00-04:00"),
    at("2026-11-02T01:30:00-05:00"),
  ]);
});

test("a daily time keeps its local hour across both changes", () => {
  const daily: Schedule = { kind: "daily", time: "08:00" };
  const times = occurrencesBetween(daily, at("2026-03-01T00:00:00-05:00"), at("2026-11-30T00:00:00-05:00"));
  assert.ok(times.length > 200);
  assert.ok(times.every((t) => t.getHours() === 8 && t.getMinutes() === 0), "every run is at 08:00 local");
  // Local 08:00 on consecutive days is 23 hours apart across the spring change (8 March) and 25 across the autumn one (1 November).
  const hoursBetween = (day: string, next: string) => (new Date(`${next}T08:00:00`).getTime() - new Date(`${day}T08:00:00`).getTime()) / 3_600_000;
  assert.equal(hoursBetween("2026-03-07", "2026-03-08"), 23);
  assert.equal(hoursBetween("2026-03-01", "2026-03-02"), 24);
  assert.equal(hoursBetween("2026-10-31", "2026-11-01"), 25);
});

test("an interval keeps its elapsed hours across a change", () => {
  const everyDay: Schedule = { kind: "interval", hours: 24 };
  assert.deepEqual(nextOccurrence(everyDay, at("2026-03-07T12:00:00-05:00")), at("2026-03-08T13:00:00-04:00"), "24 hours later is 13:00 EDT the next day");
  assert.deepEqual(nextOccurrence(everyDay, at("2026-03-08T12:00:00-04:00"), at("2026-03-07T12:00:00-05:00")), at("2026-03-08T13:00:00-04:00"));
});

test("a monthly time keeps its local hour across both changes, and a time in the gap or the repeated hour runs once", () => {
  const monthly: Schedule = { kind: "monthly", days: [1, 8], time: "02:30" };
  assert.deepEqual(occurrencesBetween(monthly, at("2026-03-01T00:00:00-05:00"), at("2026-03-31T00:00:00-04:00")), [
    at("2026-03-01T02:30:00-05:00"),
    at("2026-03-08T03:30:00-04:00"), // 02:30 does not exist on 8 March; Date gives 03:30 EDT
  ]);
  const fall: Schedule = { kind: "monthly", days: [1], time: "01:30" };
  assert.deepEqual(occurrencesBetween(fall, at("2026-10-15T00:00:00-04:00"), at("2026-12-02T00:00:00-05:00")), [
    at("2026-11-01T01:30:00-04:00"), // 1 November's 01:30 occurs twice; the first instance
    at("2026-12-01T01:30:00-05:00"),
  ]);
  const times = occurrencesBetween({ kind: "monthly", days: [1], time: "08:00" }, at("2026-01-01T00:00:00-05:00"), at("2026-12-31T00:00:00-05:00"));
  assert.equal(times.length, 12);
  assert.ok(times.every((t) => t.getHours() === 8 && t.getMinutes() === 0), "every run is at 08:00 local");
});

test("until is a local day: the run on it happens even when it is the day of a change", () => {
  const daily: Schedule = { kind: "daily", time: "03:30", until: "2026-03-08" };
  assert.deepEqual(occurrencesBetween(daily, at("2026-03-06T12:00:00-05:00"), at("2026-03-12T00:00:00-04:00")), [at("2026-03-07T03:30:00-05:00"), at("2026-03-08T03:30:00-04:00")]);
  const late: Schedule = { kind: "daily", time: "23:30", until: "2026-11-01" };
  assert.equal(nextOccurrence(late, at("2026-11-01T23:30:00-05:00")), undefined, "the 25-hour day's last run is the last");
  assert.deepEqual(nextOccurrence(late, at("2026-10-31T23:30:00-04:00")), at("2026-11-01T23:30:00-05:00"));
});
