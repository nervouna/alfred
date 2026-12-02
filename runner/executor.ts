// The executor interface and the generic one: a job is a process in its own
// process group, which enforces no profile. An enforcing executor replaces it per
// platform (linux/executor.ts: a systemd unit per job; mac/executor.ts: a container
// per job); the rest of the runner only sees this interface.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";

import type { ExecProfile } from "./protocol.ts";

export interface JobSpec {
  /** What the job may do; an executor that enforces a profile confines the job to it. */
  profile: ExecProfile;
  argv: string[];
  /** Relative to the work root, or absolute; must resolve inside the work root. */
  cwd?: string;
  /** Written to the process's standard input, which is then closed. Without it standard input is empty. */
  stdin?: Buffer;
}

export interface JobCallbacks {
  /** Bytes the job wrote. Called in order, and never after `exit`. */
  output(stream: "stdout" | "stderr", data: Buffer): void;
  /** The job is over and nothing of it is left running; called once. Exactly one of code and signal is non-null. */
  exit(result: { code: number | null; signal: string | null }): void;
}

export interface RunningJob {
  /** Stops the whole job: everything it started, not only its first process. Safe to call more than once. `exit` follows. */
  stop(): void;
}

export interface Executor {
  /** The profiles this executor confines a job to. A job under another profile is refused by the runner (exit 126) unless its config sets `unenforcedProfiles`. */
  readonly enforces: readonly ExecProfile[];
  start(spec: JobSpec, callbacks: JobCallbacks): RunningJob;
  /** Run once when the runner starts, before it takes a job (an executor with leftovers of an earlier run clears them here). Never rejects. */
  prepare?(): Promise<void>;
}

/** A job that could not be started: the shell's code for "found but cannot run". */
export const EXIT_REFUSED = 126;
/** The program does not exist. */
export const EXIT_NOT_FOUND = 127;

const JOB_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export interface ProcessGroupOptions {
  workRoot: string;
  /** How long a group gets after SIGTERM before SIGKILL; 2000 ms when omitted. */
  killGraceMs?: number;
  /** How long to wait for a job's pipes to close after its leader exited; 1000 ms when omitted. */
  drainMs?: number;
  /** The environment of every job, instead of `PATH`, `HOME` (the work root) and `LANG`. */
  env?: Readonly<Record<string, string>>;
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The real directory a job runs in, or the reason it may not. */
export function resolveCwd(workRoot: string, cwd: string | undefined): { dir: string } | { error: string } {
  let root: string;
  try {
    root = fs.realpathSync(workRoot);
  } catch {
    return { error: "the work root does not exist" };
  }
  let real: string;
  try {
    real = fs.realpathSync(path.resolve(root, cwd ?? "."));
  } catch {
    return { error: "the working directory does not exist" };
  }
  if (!inside(root, real)) return { error: "the working directory is outside the work root" };
  return { dir: real };
}

/** The signal's name, for a leader a signal ended. */
function signalName(signal: NodeJS.Signals | null): string | null {
  return signal;
}

export class ProcessGroupExecutor implements Executor {
  /** The generic executor confines a job to nothing: it enforces neither profile. */
  readonly enforces: readonly ExecProfile[] = [];
  private readonly workRoot: string;
  private readonly killGraceMs: number;
  private readonly drainMs: number;
  private readonly env: Readonly<Record<string, string>>;

  constructor(opts: ProcessGroupOptions) {
    this.workRoot = opts.workRoot;
    this.env = opts.env ?? { PATH: JOB_PATH, HOME: opts.workRoot, LANG: "C.UTF-8" };
    this.killGraceMs = opts.killGraceMs ?? 2000;
    this.drainMs = opts.drainMs ?? 1000;
  }

  start(spec: JobSpec, cb: JobCallbacks): RunningJob {
    const refuse = (code: number, message: string): RunningJob => {
      // The callbacks run after start returns, so a caller can hold the handle before the exit arrives.
      queueMicrotask(() => {
        cb.output("stderr", Buffer.from(`${message}\n`));
        cb.exit({ code, signal: null });
      });
      return { stop() {} };
    };

    const cwd = resolveCwd(this.workRoot, spec.cwd);
    if ("error" in cwd) return refuse(EXIT_REFUSED, `runner: not started: ${cwd.error}`);
    const [program, ...args] = spec.argv;
    if (program === undefined) return refuse(EXIT_REFUSED, "runner: not started: no program");

    // No shell, a new process group (detached makes the child a session and group leader), and an environment of the runner's making.
    // Some failures (E2BIG: arguments past the system's limit, which the protocol's own limits allow) throw here rather than
    // emit 'error'; they become a refused exit like any job that could not start.
    let child: ChildProcess & { stdout: Readable; stderr: Readable };
    try {
      child = spawn(program, args, {
        cwd: cwd.dir,
        env: { ...this.env },
        detached: true,
        stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      }) as ChildProcess & { stdout: Readable; stderr: Readable };
    } catch (err) {
      return refuse(EXIT_REFUSED, `runner: not started: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
    if (spec.stdin !== undefined && child.stdin) {
      // A process that does not read its input closes the pipe early: that is its business, not a runner error.
      child.stdin.on("error", () => {});
      child.stdin.end(spec.stdin);
    }

    let finished = false;
    let leaderGone = false;
    let result: { code: number | null; signal: string | null } | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    const finish = (r: { code: number | null; signal: string | null }) => {
      if (finished) return;
      finished = true;
      clearTimeout(graceTimer);
      clearTimeout(drainTimer);
      cb.exit(r);
    };
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // No such group: nothing of the job is left.
      }
    };

    // A leader that could not start (no such program) has no pid and gets no 'exit'.
    child.once("error", (err: NodeJS.ErrnoException) => {
      if (child.pid !== undefined || finished) return;
      const code = err.code === "ENOENT" ? EXIT_NOT_FOUND : EXIT_REFUSED;
      cb.output("stderr", Buffer.from(`runner: not started: ${err.code ?? "error"}\n`));
      finish({ code, signal: null });
    });
    child.stdout.on("data", (data: Buffer) => {
      if (!finished) cb.output("stdout", data);
    });
    child.stderr.on("data", (data: Buffer) => {
      if (!finished) cb.output("stderr", data);
    });
    child.once("exit", (code, signal) => {
      leaderGone = true;
      result = { code, signal: signalName(signal) };
      // Whatever the leader left running in its group goes now; a child that holds the pipes open would otherwise keep the job alive.
      killGroup("SIGKILL");
      clearTimeout(graceTimer);
      // The pipes close once the group is gone; one an escaped process still holds does not hold the exit.
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(result as { code: number | null; signal: string | null });
      }, this.drainMs);
    });
    child.once("close", () => {
      if (result) finish(result);
    });

    return {
      stop: () => {
        if (finished || leaderGone) return;
        killGroup("SIGTERM");
        graceTimer ??= setTimeout(() => killGroup("SIGKILL"), this.killGraceMs);
      },
    };
  }
}
