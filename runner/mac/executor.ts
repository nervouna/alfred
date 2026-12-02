// The Mac executor: an `observe` job is one `container run` in its own Linux VM, from
// a local image the install script built, and nothing of the job reaches the Mac but
// the read-only folders the owner configured. The operations the Mac offers on itself
// are the named ones of host-ops.ts. Nothing here starts the container system service
// or fetches or builds an image. Importing this module does nothing.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { FolderConfig } from "../config.ts";
import { EXIT_REFUSED } from "../executor.ts";
import type { Executor, JobCallbacks, JobSpec, RunningJob } from "../executor.ts";
import type { ExecProfile } from "../protocol.ts";
import { HostOps } from "./host-ops.ts";

/** The job image's local tag; the install script builds it from `Containerfile`. */
export const JOB_IMAGE = "alfred-runner-job:1";
/** The image's launcher: it strips the one letter every word of a job's argv carries, then runs the words. */
export const JOB_LAUNCHER = "/usr/local/bin/alfred-job";
/** The user a job runs as, set here and not left to the image. */
export const JOB_USER = "10001:10001";
export const MAX_JOBS = 6;
const CONTAINER_PATHS = ["/opt/homebrew/bin/container", "/usr/local/bin/container"];

/** The start of every container name of the runner of this device: a fixed-length digest, so no device's prefix is the start of another's. */
export function containerPrefix(deviceId: string): string {
  return `alfred-${crypto.createHash("sha256").update(deviceId).digest("hex").slice(0, 12)}-`;
}

/** The first of the usual places that holds a `container` program; the first when none does. */
export function defaultContainerPath(): string {
  return CONTAINER_PATHS.find((candidate) => fs.existsSync(candidate)) ?? (CONTAINER_PATHS[0] as string);
}

export interface RunArgsInput {
  name: string;
  spec: JobSpec;
  folders: readonly FolderConfig[];
  image?: string;
}

/**
 * The arguments of a job's `container run`. Every word of the job's argv follows the
 * image with one fixed letter in front, so none can read as an option of `container`
 * whatever it starts with (an empty word included); the launcher takes the letter off.
 */
export function runArgs({ name, spec, folders, image = JOB_IMAGE }: RunArgsInput): string[] {
  return [
    "run",
    "--rm",
    "--name",
    name,
    "--progress",
    "none",
    ...(spec.stdin === undefined ? [] : ["-i"]),
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/work",
    "--user",
    JOB_USER,
    "--cap-drop",
    "ALL",
    "--init",
    "--memory",
    "1G",
    "--cpus",
    "2",
    "--workdir",
    path.posix.resolve("/work", spec.cwd ?? "."),
    "--env",
    "HOME=/work",
    "--env",
    "LANG=C.UTF-8",
    ...folders.flatMap((folder) => ["--mount", `type=bind,source=${folder.path},target=/mnt/${folder.name},readonly`]),
    "--entrypoint",
    JOB_LAUNCHER,
    image,
    ...spec.argv.map((word) => `j${word}`),
  ];
}

export interface ContainerExecutorOptions {
  /** The device's id: the prefix of every container this runner starts comes from it. */
  deviceId: string;
  folders?: readonly FolderConfig[];
  /** An absolute path; the usual places when omitted. */
  containerPath?: string;
  image?: string;
  log?: (line: string) => void;
  /** The named operations of the host; the Mac's own table when omitted. */
  hostOps?: HostOps;
  /** The environment of the `container` program; `PATH`, `HOME` and `LANG` when omitted. */
  env?: Readonly<Record<string, string>>;
  /** How long a stopped job's client gets to end before it is killed; 1000 ms when omitted. */
  clientWaitMs?: number;
  /** Seconds a container gets after the stop signal; 2 when omitted. */
  stopGraceSec?: number;
  /** The most time spent removing one container; 7000 ms when omitted. */
  removeBoundMs?: number;
  /** How often the list is read while a container goes away; 100 ms when omitted. */
  pollMs?: number;
  /** The most time any single `container` command may take, apart from the stop; 15 000 ms when omitted. */
  commandMs?: number;
}

interface Job {
  /** Absent for a named operation of the host. */
  name?: string;
  stopRequested: boolean;
  child?: ChildProcess;
  closed?: Promise<void>;
  clientResult?: { code: number | null; signal: string | null };
  teardown?: Promise<boolean>;
  finishing: boolean;
  cb: JobCallbacks;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ContainerExecutor implements Executor {
  /** Only `observe` is built; `operate` is refused by the runner. */
  readonly enforces: readonly ExecProfile[] = ["observe"];
  private readonly prefix: string;
  private readonly folders: readonly FolderConfig[];
  private readonly containerPath: string;
  private readonly image: string;
  private readonly log: (line: string) => void;
  private readonly host: HostOps;
  private readonly env: Readonly<Record<string, string>>;
  private readonly clientWaitMs: number;
  private readonly stopGraceSec: number;
  private readonly removeBoundMs: number;
  private readonly pollMs: number;
  private readonly commandMs: number;
  private readonly jobs = new Set<Job>();
  /** Containers of this runner that were not removed, or not looked for yet: reconciled before the next job. */
  private dirty = true;
  private reconciling?: Promise<void>;
  private ready: Promise<void> = Promise.resolve();

  constructor(opts: ContainerExecutorOptions) {
    this.prefix = containerPrefix(opts.deviceId);
    this.folders = opts.folders ?? [];
    this.containerPath = opts.containerPath ?? defaultContainerPath();
    this.image = opts.image ?? JOB_IMAGE;
    this.log = opts.log ?? (() => {});
    this.host = opts.hostOps ?? new HostOps();
    this.env = opts.env ?? { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir(), LANG: "C.UTF-8" };
    this.clientWaitMs = opts.clientWaitMs ?? 1000;
    this.stopGraceSec = opts.stopGraceSec ?? 2;
    this.removeBoundMs = opts.removeBoundMs ?? 7000;
    this.pollMs = opts.pollMs ?? 100;
    this.commandMs = opts.commandMs ?? 15_000;
  }

  /** Clears what an earlier run of this runner left, before the first job. */
  prepare(): Promise<void> {
    this.ready = this.reconcile();
    return this.ready;
  }

  start(spec: JobSpec, cb: JobCallbacks): RunningJob {
    const job: Job = { stopRequested: false, finishing: false, cb };
    const refuse = (message: string): RunningJob => {
      queueMicrotask(() => {
        cb.output("stderr", Buffer.from(`runner: not started: ${message}\n`));
        cb.exit({ code: EXIT_REFUSED, signal: null });
      });
      return { stop() {} };
    };
    if (this.jobs.size >= MAX_JOBS) return refuse(`${MAX_JOBS} jobs are running already`);
    if (spec.profile !== "observe") return refuse(`the container executor runs observe jobs only`);
    // The slot is held until the exit is reported.
    this.jobs.add(job);
    const release = (result: { code: number | null; signal: string | null }) => {
      this.jobs.delete(job);
      cb.exit(result);
    };
    const hosted = this.host.start(spec, { output: cb.output, exit: release });
    if (hosted) return hosted;
    if (spec.argv[0] === undefined) {
      this.jobs.delete(job);
      return refuse("no program");
    }
    job.name = `${this.prefix}${crypto.randomBytes(8).toString("hex")}`;
    void this.launch(job, spec);
    return {
      stop: () => {
        job.stopRequested = true;
        if (job.child) void this.finish(job);
      },
    };
  }

  // --- Starting a job -----------------------------------------------------------------

  private async launch(job: Job, spec: JobSpec): Promise<void> {
    const refuse = (message: string) => {
      this.jobs.delete(job);
      job.cb.output("stderr", Buffer.from(`runner: not started: ${message}\n`));
      job.cb.exit({ code: EXIT_REFUSED, signal: null });
    };
    try {
      await this.ready;
      // A sweep that is running is waited for, so no job starts beside a container it is about to remove.
      if (this.dirty || this.reconciling) await this.reconcile();
      if (job.stopRequested) return refuse("the job was stopped first");
      if ((await this.cli(["system", "status"])).code !== 0) return refuse("the container system service is not running (the owner starts it with: container system start)");
      if (job.stopRequested) return refuse("the job was stopped first");
      if ((await this.cli(["image", "inspect", this.image])).code !== 0) return refuse(`the job image ${this.image} is missing (the owner builds it by running the install script again)`);
      if (job.stopRequested) return refuse("the job was stopped first");
      this.spawnClient(job, spec);
    } catch (err) {
      refuse((err as NodeJS.ErrnoException).code ?? "error");
    }
  }

  private spawnClient(job: Job, spec: JobSpec): void {
    const name = job.name as string;
    let child: ChildProcess & { stdout: NodeJS.ReadableStream; stderr: NodeJS.ReadableStream };
    try {
      child = spawn(this.containerPath, runArgs({ name, spec, folders: this.folders, image: this.image }), {
        env: { ...this.env },
        stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      }) as typeof child;
    } catch (err) {
      this.jobs.delete(job);
      job.cb.output("stderr", Buffer.from(`runner: not started: ${(err as NodeJS.ErrnoException).code ?? "error"}\n`));
      job.cb.exit({ code: EXIT_REFUSED, signal: null });
      return;
    }
    job.child = child;
    let markClosed = () => {};
    job.closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    child.once("close", () => markClosed());
    if (spec.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(spec.stdin);
    }
    const forward = (stream: "stdout" | "stderr") => (data: Buffer) => {
      if (!job.finishing) job.cb.output(stream, data);
    };
    child.stdout.on("data", forward("stdout"));
    child.stderr.on("data", forward("stderr"));
    child.once("error", (err: NodeJS.ErrnoException) => {
      // A client that could not start has no pid and gets no `close` worth waiting for.
      if (child.pid !== undefined) return;
      job.cb.output("stderr", Buffer.from(`runner: not started: cannot run the container program (${err.code ?? "error"})\n`));
      job.clientResult = { code: err.code === "ENOENT" ? 127 : EXIT_REFUSED, signal: null };
      markClosed();
      void this.finish(job);
    });
    child.once("close", (code, signal) => {
      job.clientResult ??= { code, signal };
      void this.finish(job);
    });
    if (job.stopRequested) void this.finish(job);
  }

  // --- Ending a job -------------------------------------------------------------------

  /** The exit is reported once the client has ended and `container` no longer lists the container. */
  private async finish(job: Job): Promise<void> {
    const removed = await this.tearDown(job);
    if (job.finishing) return;
    job.finishing = true;
    this.jobs.delete(job);
    if (removed && job.clientResult) return job.cb.exit(job.clientResult);
    if (!removed) {
      this.log(`container ${job.name} could not be removed; it is tried again before the next job`);
      this.dirty = true;
      job.cb.output("stderr", Buffer.from("runner: the container could not be removed; reported as killed\n"));
    }
    job.cb.exit({ code: null, signal: "SIGKILL" });
  }

  /** The client first, so it cannot create the container behind the removal's back, then the container. */
  private tearDown(job: Job): Promise<boolean> {
    job.teardown ??= (async () => {
      const child = job.child;
      if (child && job.closed && child.exitCode === null && child.signalCode === null) {
        // A client ended while it may still be asking for its container: whether one can appear after the list is read is not known,
        // so the next job sweeps the prefix first.
        this.dirty = true;
        child.kill("SIGTERM");
        await Promise.race([job.closed, sleep(this.clientWaitMs)]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await Promise.race([job.closed, sleep(this.clientWaitMs)]);
        }
      } else if (job.closed) {
        await job.closed;
      }
      return this.removeContainer(job.name as string);
    })();
    return job.teardown;
  }

  /** Stops (with a grace), kills if it is still there, deletes, and waits until it is not listed; false when the bound runs out first. */
  private async removeContainer(name: string): Promise<boolean> {
    const deadline = Date.now() + this.removeBoundMs;
    const left = () => Math.max(0, deadline - Date.now());
    const gone = async () => (await this.list(Math.max(left(), 1)))?.includes(name) === false;
    if (await gone()) return true;
    await this.cli(["stop", "--time", String(this.stopGraceSec), name], Math.min(left(), this.stopGraceSec * 1000 + 3000));
    if (await gone()) return true;
    await this.cli(["kill", name], Math.min(left(), 3000));
    if (await gone()) return true;
    await this.cli(["delete", "--force", name], Math.min(left(), 3000));
    while (left() > 0) {
      if (await gone()) return true;
      await sleep(Math.min(this.pollMs, left()));
    }
    return gone();
  }

  // --- Leftovers ----------------------------------------------------------------------

  private owns(name: string): boolean {
    return name.startsWith(this.prefix) && /^[0-9a-f]{16}$/.test(name.slice(this.prefix.length));
  }

  /** Removes every container with this runner's prefix that is not a live job. One pass at a time. */
  private reconcile(): Promise<void> {
    this.reconciling ??= (async () => {
      this.dirty = false;
      const listed = await this.list();
      if (listed === undefined) {
        this.log("the containers could not be listed (is the container system service running?); looked for again before the next job");
        this.dirty = true;
        return;
      }
      const live = new Set([...this.jobs].map((job) => job.name));
      const stale = listed.filter((name) => this.owns(name) && !live.has(name));
      const results = await Promise.all(stale.map((name) => this.removeContainer(name)));
      stale.forEach((name, i) => {
        if (results[i]) this.log(`removed the leftover container ${name}`);
        else {
          this.log(`the leftover container ${name} could not be removed; tried again before the next job`);
          this.dirty = true;
        }
      });
    })()
      .catch(() => {
        this.dirty = true;
      })
      .finally(() => {
        this.reconciling = undefined;
      });
    return this.reconciling;
  }

  // --- The container program ----------------------------------------------------------

  /** The names of every container, running or not; undefined when `container` could not say. */
  private async list(timeoutMs?: number): Promise<string[] | undefined> {
    const result = await this.cli(["list", "--all", "--quiet"], timeoutMs);
    if (result.code !== 0) return undefined;
    return result.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  }

  /** One command of the container program, without a shell. Never rejects; a command that overruns `timeoutMs` is killed and has no code. */
  private cli(args: string[], timeoutMs = this.commandMs): Promise<{ code: number | null; stdout: string }> {
    return new Promise((resolve) => {
      let stdout = "";
      let child: ChildProcess;
      try {
        child = spawn(this.containerPath, args, { env: { ...this.env }, stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        return resolve({ code: null, stdout: "" });
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), Math.max(timeoutMs, 1));
      child.stdout?.on("data", (data: Buffer) => {
        if (stdout.length < 1024 * 1024) stdout += data.toString("utf8");
      });
      child.once("error", () => {
        clearTimeout(timer);
        resolve({ code: null, stdout: "" });
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout });
      });
    });
  }
}
