// The named operations a Mac runner offers on the Mac itself: a fixed table from a
// name to absolute commands with fixed arguments, all read-only and none needing
// sudo. A job asks for one with the argv ["@host", "<name>"], and ["@host"] lists
// them. Nothing of the argv reaches a command; the commands run without a shell, each
// in its own process group that is stopped as a whole, with a minimal fixed environment.

import os from "node:os";

import { EXIT_REFUSED, ProcessGroupExecutor } from "../executor.ts";
import type { JobCallbacks, JobSpec, RunningJob } from "../executor.ts";

/** The first word of a job's argv that asks for an operation of the host. */
export const HOST_WORD = "@host";

export interface HostCommand {
  /** An absolute path. */
  command: string;
  args: readonly string[];
}

export interface HostOp {
  /** One line, for the list. */
  summary: string;
  /** Run one after the other; a first step that fails does not stop the next. */
  steps: readonly HostCommand[];
  /** Applied to the whole standard output when the steps are done, for what needs code. Output is held until then. */
  filter?: (stdout: string) => string;
}

/** The most output held for a filter; past it the oldest goes, since the output cap of the job does not see what is held. */
const MAX_HELD_BYTES = 16 * 1024 * 1024;

const BREW = "/opt/homebrew/bin/brew";

/** `launchctl list` prints `PID<TAB>Status<TAB>Label`: the jobs whose last exit status is not 0. */
export function failedLaunchdJobs(text: string): string {
  const [header = "", ...rest] = text.split("\n");
  const failed = rest.filter((line) => {
    const fields = line.split("\t");
    return fields.length >= 3 && fields[1] !== "0";
  });
  return failed.length === 0 ? "no launchd job has a failed exit status\n" : `${[header, ...failed].join("\n")}\n`;
}

/** The last `count` lines of `text`. */
export function lastLines(count: number): (text: string) => string {
  return (text) => {
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    return `${lines.slice(-count).join("\n")}\n`;
  };
}

export const HOST_OPS: ReadonlyMap<string, HostOp> = new Map<string, HostOp>([
  ["disk", { summary: "disk usage of the mounted volumes", steps: [{ command: "/bin/df", args: ["-h"] }] }],
  ["apfs", { summary: "APFS containers and volumes", steps: [{ command: "/usr/sbin/diskutil", args: ["apfs", "list"] }] }],
  ["uptime", { summary: "uptime and load average", steps: [{ command: "/usr/bin/uptime", args: [] }] }],
  ["os-version", { summary: "macOS product and build version", steps: [{ command: "/usr/bin/sw_vers", args: [] }] }],
  ["power", { summary: "power management settings", steps: [{ command: "/usr/bin/pmset", args: ["-g"] }] }],
  ["launchd-failed", { summary: "launchd jobs whose last exit status is not 0", steps: [{ command: "/bin/launchctl", args: ["list"] }], filter: failedLaunchdJobs }],
  ["brew-outdated", { summary: "Homebrew packages that have a newer version", steps: [{ command: BREW, args: ["outdated"] }] }],
  ["brew-services", { summary: "Homebrew services and their state", steps: [{ command: BREW, args: ["services", "list"] }] }],
  [
    "time-machine",
    {
      summary: "Time Machine destinations and the state of a backup",
      steps: [
        { command: "/usr/bin/tmutil", args: ["destinationinfo"] },
        { command: "/usr/bin/tmutil", args: ["status"] },
      ],
    },
  ],
  ["software-updates", { summary: "macOS updates that are available (takes about 10 s)", steps: [{ command: "/usr/sbin/softwareupdate", args: ["--list"] }] }],
  [
    "log-errors",
    {
      summary: "error lines of the unified log from the last 5 minutes (the last 200)",
      steps: [{ command: "/usr/bin/log", args: ["show", "--last", "5m", "--style", "compact", "--predicate", "messageType == error"] }],
      filter: lastLines(200),
    },
  ],
]);

/** The environment of a host command: Homebrew does not update itself or report. */
export function hostEnv(): Record<string, string> {
  return {
    PATH: "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: os.homedir(),
    LANG: "en_US.UTF-8",
    HOMEBREW_NO_AUTO_UPDATE: "1",
    HOMEBREW_NO_ANALYTICS: "1",
    HOMEBREW_NO_ENV_HINTS: "1",
    HOMEBREW_NO_INSTALL_CLEANUP: "1",
  };
}

export interface HostOpsOptions {
  /** The operations offered; `HOST_OPS` when omitted. */
  table?: ReadonlyMap<string, HostOp>;
  /** The environment of a command; `hostEnv()` when omitted. */
  env?: Readonly<Record<string, string>>;
  killGraceMs?: number;
  drainMs?: number;
  /** The most output held for a filter; 16 MiB when omitted. */
  maxHeldBytes?: number;
}

export class HostOps {
  private readonly table: ReadonlyMap<string, HostOp>;
  private readonly commands: ProcessGroupExecutor;
  private readonly maxHeldBytes: number;

  constructor(opts: HostOpsOptions = {}) {
    this.table = opts.table ?? HOST_OPS;
    this.maxHeldBytes = opts.maxHeldBytes ?? MAX_HELD_BYTES;
    this.commands = new ProcessGroupExecutor({
      workRoot: "/",
      env: opts.env ?? hostEnv(),
      ...(opts.killGraceMs === undefined ? {} : { killGraceMs: opts.killGraceMs }),
      ...(opts.drainMs === undefined ? {} : { drainMs: opts.drainMs }),
    });
  }

  /** Answers a job whose first word is exactly `@host`; undefined for any other job, which is not the host's. */
  start(spec: JobSpec, cb: JobCallbacks): RunningJob | undefined {
    if (spec.argv[0] !== HOST_WORD) return undefined;
    const refuse = (message: string): RunningJob => {
      queueMicrotask(() => {
        cb.output("stderr", Buffer.from(`runner: not started: ${message}\n`));
        cb.exit({ code: EXIT_REFUSED, signal: null });
      });
      return { stop() {} };
    };
    if (spec.stdin !== undefined || spec.cwd !== undefined) return refuse(`a ${HOST_WORD} job takes no stdin and no working directory`);
    if (spec.argv.length === 1) {
      const list = [...this.table].map(([name, op]) => `${name}  ${op.summary}\n`).join("");
      queueMicrotask(() => {
        cb.output("stdout", Buffer.from(list));
        cb.exit({ code: 0, signal: null });
      });
      return { stop() {} };
    }
    const name = spec.argv[1] as string;
    const op = spec.argv.length === 2 ? this.table.get(name) : undefined;
    if (op === undefined) return refuse(spec.argv.length > 2 ? `${HOST_WORD} takes one operation name and nothing else` : `no host operation named ${JSON.stringify(name.slice(0, 40))} (${HOST_WORD} lists them)`);
    return this.run(op, cb);
  }

  private run(op: HostOp, cb: JobCallbacks): RunningJob {
    const held: Buffer[] = [];
    let heldBytes = 0;
    const hold = (data: Buffer) => {
      held.push(data);
      heldBytes += data.length;
      while (heldBytes > this.maxHeldBytes && held.length > 1) heldBytes -= (held.shift() as Buffer).length;
    };
    let current: RunningJob | undefined;
    let stopped = false;
    let outcome: { code: number | null; signal: string | null } | undefined;
    const step = (i: number): void => {
      const next = op.steps[i];
      if (stopped || next === undefined) {
        // A filter reads whole output: on a part of it, it could say something untrue.
        if (op.filter && !stopped) cb.output("stdout", Buffer.from(op.filter(Buffer.concat(held).toString("utf8"))));
        // Stopped before a command ran: never a success.
        cb.exit(outcome ?? (next === undefined ? { code: 0, signal: null } : { code: null, signal: "SIGTERM" }));
        return;
      }
      if (op.steps.length > 1) {
        const line = Buffer.from(`$ ${[next.command, ...next.args].join(" ")}\n`);
        if (op.filter) hold(line);
        else cb.output("stdout", line);
        // The line itself may have stopped the job.
        if (stopped) return step(i);
      }
      current = this.commands.start(
        { profile: "observe", argv: [next.command, ...next.args] },
        {
          output: (stream, data) => {
            if (stream === "stdout" && op.filter) hold(data);
            else cb.output(stream, data);
          },
          exit: (result) => {
            // The first step that did not end well decides the exit; a stop is reported as the signal that ended it.
            if (outcome === undefined && (result.code !== 0 || result.signal !== null)) outcome = result;
            step(i + 1);
          },
        },
      );
    };
    // After start returns, as every callback of an executor: the first line may reach the job's output cap, and its stop needs the handle.
    queueMicrotask(() => step(0));
    return {
      stop: () => {
        stopped = true;
        current?.stop();
      },
    };
  }
}
