// What the runner does with a job whatever executes it: the timeout, the output
// cap, `cancel`, and the exit event with its `stoppedBy` and `truncated`.

import { EXIT_REFUSED } from "./executor.ts";
import type { Executor, RunningJob } from "./executor.ts";
import type { Exec, Exit, StoppedBy } from "./protocol.ts";

/** Where a job's output and exit go: the outbox. `output` says whether the bytes were taken. */
export interface JobSink {
  output(jobId: string, stream: "stdout" | "stderr", data: Buffer): boolean;
  exit(event: Exit): void;
}

interface Job {
  id: string;
  running?: RunningJob;
  startedAt: number;
  bytes: number;
  truncated: boolean;
  /** The outbox refused some output: the rest of this job's output is dropped too, so what is sent has no hole. */
  dropping: boolean;
  stoppedBy: StoppedBy | null;
  timer?: NodeJS.Timeout;
  over: boolean;
}

export interface JobManagerOptions {
  /** Run a job under a profile the executor does not enforce. For local tests only: without it such a job is refused with exit 126. */
  unenforcedProfiles?: boolean;
}

export class JobManager {
  private readonly executor: Executor;
  private readonly unenforcedProfiles: boolean;
  private readonly sink: JobSink;
  private readonly log: (line: string) => void;
  private readonly jobs = new Map<string, Job>();

  constructor(executor: Executor, sink: JobSink, log: (line: string) => void, opts: JobManagerOptions = {}) {
    this.executor = executor;
    this.unenforcedProfiles = opts.unenforcedProfiles === true;
    this.sink = sink;
    this.log = log;
  }

  /** The ids of the jobs that have not ended. */
  liveIds(): string[] {
    return [...this.jobs.keys()];
  }

  /** Starts a job; an id that is already live is ignored. */
  exec(msg: Exec): void {
    if (this.jobs.has(msg.jobId)) {
      this.log(`exec for job ${msg.jobId}, which is already running; ignored`);
      return;
    }
    const job: Job = { id: msg.jobId, startedAt: performance.now(), bytes: 0, truncated: false, dropping: false, stoppedBy: null, over: false };
    this.jobs.set(job.id, job);
    job.timer = setTimeout(() => this.stop(job, "timeout"), msg.timeoutMs);
    const callbacks = {
      output: (stream: "stdout" | "stderr", data: Buffer) => this.onOutput(job, msg.outputCapBytes, stream, data),
      exit: (result: { code: number | null; signal: string | null }) => this.onExit(job, result),
    };
    if (!this.unenforcedProfiles && !this.executor.enforces.includes(msg.profile)) {
      // Fail closed: a job the executor cannot confine to its profile never starts. The callbacks run after exec returns, as an executor's do.
      this.log(`job ${msg.jobId} refused: the ${msg.profile} profile is not enforced`);
      queueMicrotask(() => {
        callbacks.output("stderr", Buffer.from(`runner: not started: the ${msg.profile} profile is not enforced on this runner\n`));
        callbacks.exit({ code: EXIT_REFUSED, signal: null });
      });
      job.running = { stop() {} };
      return;
    }
    job.running = this.executor.start(
      { profile: msg.profile, argv: msg.argv, ...(msg.cwd === undefined ? {} : { cwd: msg.cwd }), ...(msg.stdin === undefined ? {} : { stdin: Buffer.from(msg.stdin, "base64") }) },
      callbacks,
    );
  }

  /** Stops a job on the server's word; one that is not live is ignored. */
  cancel(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) this.stop(job, "cancel");
  }

  /** Stops every job, for the runner's own shutdown. No exit is reported for them. */
  stopAll(): void {
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.over = true;
      job.running?.stop();
    }
  }

  private stop(job: Job, reason: StoppedBy): void {
    job.stoppedBy ??= reason;
    job.running?.stop();
  }

  private onOutput(job: Job, cap: number, stream: "stdout" | "stderr", data: Buffer): void {
    if (job.over) return;
    const room = cap - job.bytes;
    let chunk = data;
    if (data.length > room) {
      // Past the cap: what fits is kept, the rest is dropped, and the job is stopped.
      chunk = data.subarray(0, Math.max(room, 0));
      job.truncated = true;
      this.stop(job, "output-cap");
    }
    job.bytes += chunk.length;
    if (chunk.length === 0 || job.dropping) return;
    if (!this.sink.output(job.id, stream, chunk)) {
      job.dropping = true;
      job.truncated = true;
    }
  }

  private onExit(job: Job, result: { code: number | null; signal: string | null }): void {
    clearTimeout(job.timer);
    this.jobs.delete(job.id);
    if (job.over) return;
    job.over = true;
    this.sink.exit({
      type: "exit",
      jobId: job.id,
      code: result.code,
      signal: result.signal,
      durationMs: Math.max(0, Math.round(performance.now() - job.startedAt)),
      truncated: job.truncated,
      stoppedBy: job.stoppedBy,
    });
  }
}
