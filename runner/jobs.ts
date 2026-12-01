// What the runner does with a job whatever executes it: the timeout, the output
// cap, `cancel`, and the exit event with its `stoppedBy` and `truncated`.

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

export class JobManager {
  private readonly executor: Executor;
  private readonly sink: JobSink;
  private readonly log: (line: string) => void;
  private readonly jobs = new Map<string, Job>();

  constructor(executor: Executor, sink: JobSink, log: (line: string) => void) {
    this.executor = executor;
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
    job.running = this.executor.start(
      { argv: msg.argv, ...(msg.cwd === undefined ? {} : { cwd: msg.cwd }) },
      {
        output: (stream, data) => this.onOutput(job, msg.outputCapBytes, stream, data),
        exit: (result) => this.onExit(job, result),
      },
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
