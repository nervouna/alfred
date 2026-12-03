// A daily clock for a job the handler runs once a day (the generation of ideas, the reading for friction): once the
// local time reaches the job's time on a day that has not had its job, it is started, checked at startup and then every
// minute. The time is read at each check, so it can be moved or turned off while Alfred runs. The day is recorded in a
// file once the job has started or the day was skipped (for lateness, or for the reason the job gives), so a restart does
// not run it twice. A refusal (the cap is reached, the job runs, Alfred is closing) leaves the day open: the next check
// tries again.

import { humanAge, localDate } from "./files.ts";
import { describeError, log } from "./log.ts";
import { readJson, writeJson } from "./store.ts";
import { MISSED_RUN_MS } from "./tasks/schedule.ts";

const CHECK_MS = 60_000;

/** What starting the job answered: it started (with the run it made, if it made one), or it was refused and why. */
export type DailyStart = { ok: true; body: { runId?: string } } | { ok: false; error: string };

export interface DailyOptions {
  /** What the job is called in the log: `daily <name> <day>: ...`. */
  name: string;
  /**
   * The time of day, HH:MM in the process's time zone, which is the owner's, read at each check. Undefined, null or an
   * empty string turns the job off: nothing is started until a time comes back.
   */
  at: () => string | null | undefined;
  /** The HH:MM an `at` text names; undefined for an empty one; throws for text that is not a time, which starts nothing. */
  parse: (text: string) => string | undefined;
  /** Starts the job: refused with a reason, or started. */
  start: () => DailyStart;
  /** A reason to skip the day, which finishes it. Asked after the lateness check, before the job starts. */
  skip?: () => string | undefined;
  /** The file that records the last day done. */
  file: string;
  now?: () => Date;
  /** How often it checks; a minute by default. */
  checkMs?: number;
}

/** The last day the file records as done; undefined when there is none, or the file cannot be read (it is written over). */
function readLastDay(file: string): string | undefined {
  try {
    const lastDay = readJson<{ lastDay?: unknown }>(file)?.lastDay;
    return typeof lastDay === "string" ? lastDay : undefined;
  } catch (err) {
    log.warn(`${file} cannot be read, so no day counts as done: ${describeError(err)}`);
    return undefined;
  }
}

/**
 * Starts the clock and returns a function that stops it. It checks at once and then every `checkMs`. The timer does not
 * keep the process alive. A failure of a check is logged and the timer goes on: so is a time that is not HH:MM, which
 * starts nothing. With no time the job is off, and nothing is started.
 */
export function startDaily({ name, at, parse, start, skip, file, now = () => new Date(), checkMs = CHECK_MS }: DailyOptions): () => void {
  let doneDay = readLastDay(file);
  /** The last reason said, so the same one is not said again every minute. */
  let said: string | undefined;

  const say = (day: string, text: string): void => {
    const line = `daily ${name} ${day}: ${text}`;
    if (line === said) return;
    said = line;
    log.info(line);
  };
  const finishDay = (day: string): void => {
    // Remembered here too, so a write that fails cannot make the day run again.
    doneDay = day;
    try {
      writeJson(file, { lastDay: day });
    } catch (err) {
      log.error(`saving ${file} failed: ${describeError(err)}`);
    }
  };

  const check = (): void => {
    try {
      const time = parse(at() ?? "");
      if (time === undefined) return;
      const current = now();
      const day = localDate(current);
      if (doneDay === day) return;
      const due = new Date(current.getFullYear(), current.getMonth(), current.getDate(), Number(time.slice(0, 2)), Number(time.slice(3, 5)));
      if (current < due) return;
      const late = current.getTime() - due.getTime();
      if (late > MISSED_RUN_MS) {
        say(day, `skipped, ${humanAge(late)} late`);
        finishDay(day);
        return;
      }
      const reason = skip?.();
      if (reason !== undefined) {
        say(day, `skipped, ${reason}`);
        finishDay(day);
        return;
      }
      const reply = start();
      if (!reply.ok) {
        say(day, `not started (${reply.error}), trying again on the next check`);
        return;
      }
      say(day, reply.body.runId === undefined ? "nothing new to read" : `started run ${reply.body.runId}`);
      finishDay(day);
    } catch (err) {
      log.error(`the daily ${name} check failed: ${describeError(err)}`);
    }
  };

  check();
  const timer = setInterval(check, checkMs);
  timer.unref();
  return () => clearInterval(timer);
}
