// When a task runs. Daily, weekly and once times are local times in the process's time zone, which is the
// owner's (TZ, Asia/Taipei in the container): JavaScript's local Date methods already apply the zone and its
// daylight-saving changes, so no library is needed. Interval times are elapsed hours and keep their cadence.

import type { Schedule } from "../api/schema.ts";
import { localDate } from "../files.ts";

const HOUR_MS = 3_600_000;
/** A run missed by at most this long still runs; an older miss is skipped. */
export const MISSED_RUN_MS = 6 * HOUR_MS;
/** The most occurrences one occurrencesBetween call returns: a guard against a runaway loop, not a limit the owner sees. */
const MAX_OCCURRENCES = 1000;

/** The variable that lets tasks be given a `monthly` schedule. Off unless it is 1 or true; read at each use. */
export const MONTHLY_TASKS_VARIABLE = "ALFRED_MONTHLY_TASKS";

/** Whether new schedules may be `monthly`: an app build before the one that decodes it fails its whole task list on such a task (#478). */
export function monthlyTasksEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env[MONTHLY_TASKS_VARIABLE]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Why a schedule may not be stored or proposed now, or undefined when it may: `monthly` while the setting is off. */
export function refusedSchedule(schedule: Schedule, env: Record<string, string | undefined> = process.env): string | undefined {
  if (schedule.kind === "monthly" && !monthlyTasksEnabled(env)) {
    return `Monthly schedules are not turned on (${MONTHLY_TASKS_VARIABLE}); use a daily or weekly schedule.`;
  }
  return undefined;
}

/**
 * The first scheduled time strictly after `after`, or undefined when there is none: a one-time task whose time has
 * passed, or a recurring one whose next time falls on a local day after its `until`. For an interval, `previous` is the occurrence the cadence counts from: the first
 * previous + k × hours (k ≥ 1) after `after`. Without it, the next time is after + hours.
 */
export function nextOccurrence(schedule: Schedule, after: Date, previous?: Date): Date | undefined {
  const next = nextBeforeUntil(schedule, after, previous);
  if (next === undefined || schedule.kind === "once" || schedule.until === undefined) return next;
  return localDate(next) > schedule.until ? undefined : next;
}

function nextBeforeUntil(schedule: Schedule, after: Date, previous?: Date): Date | undefined {
  switch (schedule.kind) {
    case "once": {
      const at = new Date(schedule.at);
      return at > after ? at : undefined;
    }
    case "daily":
      return nextLocalTime(after, schedule.time, () => true);
    case "weekly": {
      const days = schedule.days;
      return nextLocalTime(after, schedule.time, (weekday) => days.includes(weekday));
    }
    case "monthly":
      return nextMonthlyTime(after, schedule.days, schedule.time, schedule.until);
    case "interval": {
      const step = schedule.hours * HOUR_MS;
      if (previous === undefined) return new Date(after.getTime() + step);
      const k = Math.max(1, Math.floor((after.getTime() - previous.getTime()) / step) + 1);
      return new Date(previous.getTime() + k * step);
    }
  }
}

/** The scheduled times in (from, to], oldest first, at most MAX_OCCURRENCES of them. */
export function occurrencesBetween(schedule: Schedule, from: Date, to: Date, previous?: Date): Date[] {
  const times: Date[] = [];
  let at = nextOccurrence(schedule, from, previous);
  while (at !== undefined && at <= to && times.length < MAX_OCCURRENCES) {
    times.push(at);
    at = nextOccurrence(schedule, at, previous);
  }
  return times;
}

/**
 * The first local HH:MM after `after` on a day that `onDay` accepts (weekday 1 is Monday, 7 is Sunday). Days are
 * counted on the calendar, so a daylight-saving change does not move the time of day. A time that does not exist
 * on its day comes out where Date puts it; one that occurs twice gives its first instance.
 */
function nextLocalTime(after: Date, time: string, onDay: (weekday: number) => boolean): Date | undefined {
  const hours = Number(time.slice(0, 2));
  const minutes = Number(time.slice(3, 5));
  const year = after.getFullYear();
  const month = after.getMonth();
  const day = after.getDate();
  // Eight consecutive days cover every weekday; a daily time is found the next day.
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(year, month, day + offset, hours, minutes);
    const weekday = candidate.getDay() === 0 ? 7 : candidate.getDay();
    if (candidate > after && onDay(weekday)) return candidate;
  }
  return undefined;
}

/**
 * The first local HH:MM after `after` on one of the days of a month. A day the month lacks (31 in April, 30 and 29
 * in most Februaries) is skipped, not moved. A time inside a daylight-saving gap comes out where Date puts it. It
 * stops once a month starts after `until` (a local day, inclusive), which the caller then rejects.
 */
function nextMonthlyTime(after: Date, days: number[], time: string, until: string | undefined): Date | undefined {
  const hours = Number(time.slice(0, 2));
  const minutes = Number(time.slice(3, 5));
  // The longest stretch without a run is Jan 31 to Mar 31 (day 31 alone is skipped in 30-day months and February).
  for (let offset = 0; offset <= 14; offset++) {
    const first = new Date(after.getFullYear(), after.getMonth() + offset, 1);
    if (until !== undefined && localDate(first) > until) return undefined;
    for (const day of days) {
      const candidate = new Date(first.getFullYear(), first.getMonth(), day, hours, minutes);
      if (candidate.getMonth() !== first.getMonth()) continue; // the month has no such day
      if (candidate > after) return candidate;
    }
  }
  return undefined;
}
