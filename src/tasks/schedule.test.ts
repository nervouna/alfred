import assert from "node:assert/strict";
import { test } from "node:test";

import type { Schedule } from "../api/schema.ts";

// Schedules are local times: pin the zone before any date is made, so the result does not depend on the machine.
process.env.TZ = "Asia/Taipei";

const { nextOccurrence, occurrencesBetween } = await import("./schedule.ts");

const at = (iso: string) => new Date(iso);

test("a daily time is the next one strictly after the given moment", () => {
  const daily: Schedule = { kind: "daily", time: "08:00" };
  assert.deepEqual(nextOccurrence(daily, at("2026-10-26T07:59:00+08:00")), at("2026-10-26T08:00:00+08:00"));
  assert.deepEqual(nextOccurrence(daily, at("2026-10-26T08:00:00+08:00")), at("2026-10-27T08:00:00+08:00"), "the time itself is not after itself");
  assert.deepEqual(nextOccurrence(daily, at("2026-10-26T09:30:00+08:00")), at("2026-10-27T08:00:00+08:00"));
  assert.deepEqual(nextOccurrence(daily, at("2026-12-31T23:59:00+08:00")), at("2027-01-01T08:00:00+08:00"), "across the year's end");
});

test("a weekly time runs on its weekdays, across the week's end too", () => {
  const monWed: Schedule = { kind: "weekly", days: [1, 3], time: "08:00" };
  assert.deepEqual(nextOccurrence(monWed, at("2026-10-25T20:00:00+08:00")), at("2026-10-26T08:00:00+08:00"), "Sunday night to Monday");
  assert.deepEqual(nextOccurrence(monWed, at("2026-10-26T09:00:00+08:00")), at("2026-10-28T08:00:00+08:00"), "Monday to Wednesday");
  assert.deepEqual(nextOccurrence(monWed, at("2026-10-28T08:00:00+08:00")), at("2026-11-02T08:00:00+08:00"), "from Wednesday's time to next Monday");
  const sunday: Schedule = { kind: "weekly", days: [7], time: "06:00" };
  assert.deepEqual(nextOccurrence(sunday, at("2026-10-26T00:00:00+08:00")), at("2026-11-01T06:00:00+08:00"));
});

test("an interval counts elapsed hours from now, or from the previous occurrence when it has one", () => {
  const sixHours: Schedule = { kind: "interval", hours: 6 };
  assert.deepEqual(nextOccurrence(sixHours, at("2026-10-26T10:00:00+08:00")), at("2026-10-26T16:00:00+08:00"), "no previous: after plus hours");
  const from0800 = at("2026-10-26T08:00:00+08:00");
  assert.deepEqual(nextOccurrence(sixHours, at("2026-10-26T10:00:00+08:00"), from0800), at("2026-10-26T14:00:00+08:00"), "previous plus 6h, not 10:00 plus 6h");
  assert.deepEqual(nextOccurrence(sixHours, at("2026-10-26T14:00:00+08:00"), from0800), at("2026-10-26T20:00:00+08:00"), "an occurrence is not after itself");
  assert.deepEqual(nextOccurrence(sixHours, at("2026-10-26T21:00:00+08:00"), from0800), at("2026-10-27T02:00:00+08:00"), "occurrences already past are skipped");
  const everyDay: Schedule = { kind: "interval", hours: 24 };
  assert.deepEqual(nextOccurrence(everyDay, at("2026-10-26T12:00:00+08:00"), at("2026-10-01T00:00:00+08:00")), at("2026-10-27T00:00:00+08:00"), "after a long gap");
});

test("a one-time task is due only while its time is ahead", () => {
  const once: Schedule = { kind: "once", at: "2026-10-26T12:00:00.000Z" };
  assert.deepEqual(nextOccurrence(once, at("2026-10-26T10:00:00+08:00")), at("2026-10-26T12:00:00Z"));
  assert.equal(nextOccurrence(once, at("2026-10-26T12:00:00Z")), undefined, "its time itself is not after");
  assert.equal(nextOccurrence(once, at("2026-10-26T13:00:00Z")), undefined, "later it is past");
});

test("occurrencesBetween lists the times in (from, to], oldest first, and stops at 1000", () => {
  const daily: Schedule = { kind: "daily", time: "08:00" };
  assert.deepEqual(occurrencesBetween(daily, at("2026-10-25T08:00:00+08:00"), at("2026-10-28T08:00:00+08:00")), [
    at("2026-10-26T08:00:00+08:00"),
    at("2026-10-27T08:00:00+08:00"),
    at("2026-10-28T08:00:00+08:00"),
  ]);
  const hourly: Schedule = { kind: "interval", hours: 1 };
  const many = occurrencesBetween(hourly, at("2026-10-26T00:00:00+08:00"), at("2026-12-26T00:00:00+08:00"));
  assert.equal(many.length, 1000);
  assert.deepEqual(many[0], at("2026-10-26T01:00:00+08:00"));
});

test("a monthly time runs on its days, in order, across the month's and the year's end", () => {
  const monthly: Schedule = { kind: "monthly", days: [1, 15], time: "09:00" };
  assert.deepEqual(nextOccurrence(monthly, at("2026-10-26T00:00:00+08:00")), at("2026-11-01T09:00:00+08:00"));
  assert.deepEqual(nextOccurrence(monthly, at("2026-11-01T09:00:00+08:00")), at("2026-11-15T09:00:00+08:00"), "the time itself is not after itself");
  assert.deepEqual(nextOccurrence(monthly, at("2026-12-15T09:00:00+08:00")), at("2027-01-01T09:00:00+08:00"), "across the year's end");
  assert.deepEqual(nextOccurrence(monthly, at("2026-11-01T08:59:00+08:00")), at("2026-11-01T09:00:00+08:00"));
});

test("a monthly day the month lacks is skipped, not moved: the end of February and the 30-day months", () => {
  const last: Schedule = { kind: "monthly", days: [28, 29, 30, 31], time: "09:00" };
  const feb2027 = occurrencesBetween(last, at("2027-02-01T00:00:00+08:00"), at("2027-03-01T00:00:00+08:00"));
  assert.deepEqual(feb2027, [at("2027-02-28T09:00:00+08:00")], "2027 is not a leap year");
  const feb2028 = occurrencesBetween(last, at("2028-02-01T00:00:00+08:00"), at("2028-03-01T00:00:00+08:00"));
  assert.deepEqual(feb2028, [at("2028-02-28T09:00:00+08:00"), at("2028-02-29T09:00:00+08:00")], "2028 is");
  const april = occurrencesBetween(last, at("2026-04-01T00:00:00+08:00"), at("2026-05-01T00:00:00+08:00"));
  assert.deepEqual(april.map((d) => d.getDate()), [28, 29, 30], "April has no 31st");

  const only31: Schedule = { kind: "monthly", days: [31], time: "09:00" };
  assert.deepEqual(nextOccurrence(only31, at("2027-01-31T09:00:00+08:00")), at("2027-03-31T09:00:00+08:00"), "from Jan 31 to Mar 31");
  assert.deepEqual(nextOccurrence(only31, at("2026-07-31T09:00:00+08:00")), at("2026-08-31T09:00:00+08:00"));
  assert.deepEqual(nextOccurrence(only31, at("2026-08-31T09:00:00+08:00")), at("2026-10-31T09:00:00+08:00"), "September has 30 days");
  const only30: Schedule = { kind: "monthly", days: [30], time: "09:00" };
  assert.deepEqual(nextOccurrence(only30, at("2027-01-30T09:00:00+08:00")), at("2027-03-30T09:00:00+08:00"), "February has no 30th");
});

test("monthly occurrences between two moments are listed oldest first", () => {
  const monthly: Schedule = { kind: "monthly", days: [1], time: "09:00" };
  const times = occurrencesBetween(monthly, at("2026-10-26T00:00:00+08:00"), at("2027-01-01T10:00:00+08:00"));
  assert.deepEqual(times, [at("2026-11-01T09:00:00+08:00"), at("2026-12-01T09:00:00+08:00"), at("2027-01-01T09:00:00+08:00")]);
});

test("until is the last local day, inclusive: the run on it happens, none after", () => {
  const daily: Schedule = { kind: "daily", time: "09:00", until: "2026-12-31" };
  assert.deepEqual(nextOccurrence(daily, at("2026-12-30T09:00:00+08:00")), at("2026-12-31T09:00:00+08:00"), "the boundary day runs");
  assert.equal(nextOccurrence(daily, at("2026-12-31T09:00:00+08:00")), undefined, "none after it");
  assert.equal(nextOccurrence(daily, at("2026-12-31T23:59:00+08:00")), undefined);
  assert.deepEqual(nextOccurrence(daily, at("2026-12-31T08:00:00+08:00")), at("2026-12-31T09:00:00+08:00"));
  assert.equal(nextOccurrence(daily, at("2027-03-01T00:00:00+08:00")), undefined, "long past");

  const weekly: Schedule = { kind: "weekly", days: [1], time: "09:00", until: "2026-11-08" }; // Sunday
  assert.deepEqual(occurrencesBetween(weekly, at("2026-10-25T00:00:00+08:00"), at("2026-12-31T00:00:00+08:00")), [at("2026-10-26T09:00:00+08:00"), at("2026-11-02T09:00:00+08:00")]);

  const monthly: Schedule = { kind: "monthly", days: [1, 31], time: "09:00", until: "2026-12-01" };
  assert.deepEqual(occurrencesBetween(monthly, at("2026-11-02T00:00:00+08:00"), at("2027-06-01T00:00:00+08:00")), [at("2026-12-01T09:00:00+08:00")]);
  const noDayLeft: Schedule = { kind: "monthly", days: [31], time: "09:00", until: "2026-11-30" };
  assert.equal(nextOccurrence(noDayLeft, at("2026-10-31T09:00:00+08:00")), undefined, "the next 31st is after the last day");

  const interval: Schedule = { kind: "interval", hours: 12, until: "2026-10-27" };
  const from = at("2026-10-26T08:00:00+08:00");
  assert.deepEqual(nextOccurrence(interval, at("2026-10-27T01:00:00+08:00"), from), at("2026-10-27T08:00:00+08:00"));
  assert.deepEqual(nextOccurrence(interval, at("2026-10-27T08:00:00+08:00"), from), at("2026-10-27T20:00:00+08:00"), "20:00 on the last day still runs");
  assert.equal(nextOccurrence(interval, at("2026-10-27T20:00:00+08:00"), from), undefined, "08:00 on the 28th does not");
});
