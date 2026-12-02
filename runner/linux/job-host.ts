// The job host: the program a job unit runs, one per connection to the job
// socket (alfred-job-observe@.service). It is root inside the unit with only the
// capabilities it needs; the unit's own settings confine it and the job.
//
// It reads one job from the connection, runs the command as the job user in a
// cgroup of its own and ends the job as a whole: when the command exits, is
// stopped, or the connection goes away, it kills the cgroup and waits until it
// is empty. Only then does it report the exit.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

import { EXIT_NOT_FOUND, EXIT_REFUSED } from "../executor.ts";
import { CGROUP_ROOT, cgroupDirOf, createJobCgroup } from "./cgroup.ts";
import type { JobCgroup } from "./cgroup.ts";
import { LineSplitter, MAX_JOB_LINE_BYTES, OUT_CHUNK_BYTES, encode, parseToHost } from "./frames.ts";
import type { FromHost, JobFrame } from "./frames.ts";

/** The user a job runs as and its supplementary groups: its own, and the journal's. */
export const JOB_USER = "alfred-observe";
export const JOB_GROUPS = ["systemd-journal"];
const SETPRIV = "/usr/bin/setpriv";
const JOB_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/** Fixed scripts: the paths and the command reach them as arguments, never inside the text. */
const JOIN_SCRIPT = 'echo $$ > "$1" || exit 126; shift; exec "$@"';
const CHDIR_SCRIPT = 'cd -- "$1" || exit 126; shift; exec "$@"';

/**
 * The command line of a job. A shell joins the job's cgroup, before it runs anything of the job's,
 * and executes setpriv, which becomes the job user with the journal group, no capability in any
 * set and no way to gain one; a second shell changes to the working directory as that user.
 */
export function commandLine(job: JobFrame, procsFile: string): string[] {
  return [
    "/bin/sh", "-c", JOIN_SCRIPT, "sh", procsFile,
    SETPRIV, `--reuid=${JOB_USER}`, `--regid=${JOB_USER}`, `--groups=${JOB_GROUPS.join(",")}`,
    "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs", "--",
    "/bin/sh", "-c", CHDIR_SCRIPT, "sh", job.cwd, ...job.argv,
  ];
}

export interface HostDeps {
  /** Creates the job's cgroup; throws when it cannot. */
  openCgroup(): JobCgroup;
  /** Starts the command line with exactly this environment, and standard input as a pipe only when asked. */
  spawn(argv: string[], env: Record<string, string>, stdin: boolean): ChildProcess;
}

export interface HostOptions {
  /** Between SIGTERM and the kill of the whole cgroup; 2000 ms when omitted. */
  killGraceMs?: number;
  /** Poll interval while the cgroup empties; 5 ms when omitted. */
  pollMs?: number;
  /** The longest wait for the cgroup to empty before the host gives up and leaves it to its unit; 10 000 ms when omitted. */
  emptyWaitMs?: number;
  /** How long a connection may stay silent before its job arrives; 10 000 ms when omitted. */
  jobWaitMs?: number;
  log?: (line: string) => void;
}

/** Runs one job on `conn`; resolves when the host has nothing left to do. */
export function runJobHost(conn: Duplex, deps: HostDeps, opts: HostOptions = {}): Promise<void> {
  const killGraceMs = opts.killGraceMs ?? 2000;
  const pollMs = opts.pollMs ?? 5;
  const emptyWaitMs = opts.emptyWaitMs ?? 10_000;
  const jobWaitMs = opts.jobWaitMs ?? 10_000;
  const log = opts.log ?? ((line) => console.error(line));

  return new Promise<void>((resolve) => {
    const lines = new LineSplitter(MAX_JOB_LINE_BYTES);
    let phase: "waiting" | "running" | "ending" | "done" = "waiting";
    let gone = false;
    let cgroup: JobCgroup | undefined;
    let child: ChildProcess | undefined;
    let stopped = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let paused = false;
    let streamsOpen = 0;
    let onStreamsClosed: (() => void) | undefined;

    const send = (frame: FromHost): boolean => (gone || conn.destroyed ? true : conn.write(encode(frame)));
    const waitTimer = setTimeout(() => {
      if (phase === "waiting") finish();
    }, jobWaitMs);

    function finish(): void {
      if (phase === "done") return;
      phase = "done";
      clearTimeout(waitTimer);
      clearTimeout(graceTimer);
      // What was written must reach the runner before the process ends: the exit is the last word of a job.
      if (conn.destroyed) return resolve();
      conn.end(() => resolve());
      conn.once("close", () => resolve());
      setTimeout(resolve, 3000).unref();
    }

    function refuse(code: number, message: string): void {
      send({ type: "out", stream: "stderr", data: Buffer.from(`runner: not started: ${message}\n`) });
      send({ type: "exit", code, signal: null });
      finish();
    }

    // --- Starting -------------------------------------------------------------

    function start(job: JobFrame): void {
      if (job.argv[0]?.startsWith("-")) return refuse(EXIT_NOT_FOUND, "no such program");
      try {
        cgroup = deps.openCgroup();
      } catch (err) {
        log(`job host: could not create the job's cgroup: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
        return refuse(EXIT_REFUSED, "the job's cgroup could not be created");
      }
      try {
        child = deps.spawn(commandLine(job, cgroup.procsFile), { PATH: JOB_PATH, HOME: job.home, LANG: "C.UTF-8" }, job.stdin !== undefined);
      } catch (err) {
        cgroup.remove();
        return refuse(EXIT_REFUSED, (err as NodeJS.ErrnoException).code ?? "error");
      }
      phase = "running";
      const running = child;
      running.once("error", (err: NodeJS.ErrnoException) => {
        // The shell itself could not start.
        if (running.pid !== undefined || phase !== "running") return;
        cgroup?.remove();
        refuse(EXIT_REFUSED, err.code ?? "error");
      });
      if (job.stdin !== undefined && running.stdin) {
        // A command that does not read its input closes the pipe early: that is its business.
        running.stdin.on("error", () => {});
        running.stdin.end(job.stdin);
      }
      for (const [stream, readable] of [["stdout", running.stdout], ["stderr", running.stderr]] as const) {
        if (!readable) continue;
        streamsOpen += 1;
        readable.on("data", (data: Buffer) => relay(stream, data));
        readable.once("close", () => {
          streamsOpen -= 1;
          if (streamsOpen === 0) onStreamsClosed?.();
        });
      }
      running.once("exit", (code, signal) => void end({ code, signal }));
      send({ type: "started" });
      // A command that is stopped while it starts is stopped as any other.
    }

    // --- Output, with backpressure ----------------------------------------------

    function relay(stream: "stdout" | "stderr", data: Buffer): void {
      for (let at = 0; at < data.length; at += OUT_CHUNK_BYTES) {
        if (!send({ type: "out", stream, data: data.subarray(at, at + OUT_CHUNK_BYTES) }) && !paused) {
          // The runner reads slower than the job writes: the job's pipes fill and the job waits.
          paused = true;
          child?.stdout?.pause();
          child?.stderr?.pause();
          conn.once("drain", () => {
            paused = false;
            child?.stdout?.resume();
            child?.stderr?.resume();
          });
        }
      }
    }

    // --- Stopping and ending ----------------------------------------------------

    function stop(): void {
      if (phase !== "running" || stopped) return;
      stopped = true;
      cgroup?.signal("SIGTERM");
      graceTimer = setTimeout(() => cgroup?.kill(), killGraceMs);
    }

    function waitEmpty(): Promise<boolean> {
      const started = Date.now();
      return new Promise((done) => {
        const tick = () => {
          cgroup?.kill();
          if (cgroup?.isEmpty() ?? true) return done(true);
          if (Date.now() - started > emptyWaitMs) return done(false);
          setTimeout(tick, pollMs);
        };
        tick();
      });
    }

    /** The job is over, however it got there: kill what is left, wait until nothing is, then report. `result` is absent when no one is listening. */
    async function end(result: { code: number | null; signal: string | null } | undefined): Promise<void> {
      if (phase !== "running") return;
      phase = "ending";
      clearTimeout(graceTimer);
      const empty = await waitEmpty();
      if (!empty) {
        // Better no report than a false one: the connection is cut and the unit's end takes what is left.
        log("job host: the job's cgroup did not empty");
        gone = true;
        conn.destroy();
        return finish();
      }
      cgroup?.remove();
      // Nothing is left to write to the pipes: what they hold is read to its end.
      if (streamsOpen > 0 && !gone) await new Promise<void>((done) => (onStreamsClosed = done));
      if (result !== undefined) send({ type: "exit", code: result.code, signal: result.signal });
      finish();
    }

    function connectionLost(): void {
      if (gone) return;
      gone = true;
      if (phase === "running") void end(undefined);
      else if (phase === "waiting") finish();
      // Pipes that cannot be read any more must not hold the end up.
      onStreamsClosed?.();
    }

    // --- The connection ---------------------------------------------------------

    conn.on("data", (chunk: Buffer) => {
      for (const piece of lines.push(chunk)) {
        if (phase === "done") return;
        const frame = "line" in piece ? parseToHost(piece.line) : undefined;
        if (phase === "waiting") {
          if (frame?.type !== "job") return refuse(EXIT_REFUSED, "the job description is not valid");
          clearTimeout(waitTimer);
          start(frame);
        } else if (frame?.type === "stop") {
          stop();
        } else {
          // Anything but a stop after the job is not the runner's protocol: the job ends with the connection.
          conn.destroy();
          return;
        }
      }
    });
    conn.on("end", connectionLost);
    conn.on("close", connectionLost);
    conn.on("error", connectionLost);
  });
}

/** Closes every descriptor above 2 that is the connection itself (systemd also passes it as descriptor 3), so no command can inherit it. */
export function closeInheritedFds(ops: { listFds(): string[]; isConnection(fd: number): boolean; close(fd: number): void } = realFdOps()): number[] {
  const closed: number[] = [];
  for (const name of ops.listFds()) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd <= 2) continue;
    if (!ops.isConnection(fd)) continue;
    ops.close(fd);
    closed.push(fd);
  }
  return closed;
}

function realFdOps() {
  const same = fs.fstatSync(0);
  return {
    listFds: () => fs.readdirSync("/proc/self/fd"),
    isConnection(fd: number): boolean {
      try {
        const st = fs.fstatSync(fd);
        return st.isSocket() && st.ino === same.ino && st.dev === same.dev;
      } catch {
        return false;
      }
    },
    close: (fd: number) => fs.closeSync(fd),
  };
}

function main(): void {
  closeInheritedFds();
  // One duplex on descriptor 0: the connection systemd accepted.
  const conn = new net.Socket({ fd: 0, readable: true, writable: true });
  const own = cgroupDirOf(fs.readFileSync("/proc/self/cgroup", "utf8"), CGROUP_ROOT);
  const deps: HostDeps = {
    openCgroup: () => createJobCgroup(own),
    spawn: (argv, env, stdin) => {
      const [file, ...args] = argv as [string, ...string[]];
      return spawn(file, args, { cwd: "/", env, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    },
  };
  void runJobHost(conn, deps).then(() => process.exit(0));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main();
