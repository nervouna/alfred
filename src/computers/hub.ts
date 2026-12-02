// The job hub: what Alfred keeps of each computer's channel (docs/computers.md).
// A computer holds one request stream open (`attach`); `run` sends a job down it
// and resolves with the job's exit and output, which the runner reports in
// batches (`receive`). The hub holds jobs in memory only: after Alfred restarts
// it holds none, and tells a runner that reports a live job to cancel it.

import crypto from "node:crypto";
import type http from "node:http";

import { log } from "../log.ts";
import { BatchSchema, CANCEL_GRACE_MS, ExecSchema, KEEP_ALIVE_MS, RECONNECT_WINDOW_MS } from "./protocol.ts";
import type { DownMessage, ExecProfile, StoppedBy, UpEvent } from "./protocol.ts";

/** A stream that lets this much pile up unread is dropped; room for the largest `exec` (1 MiB of stdin is 1.4 MiB of base64) and a few more. */
const MAX_UNREAD_BYTES = 4 * 1024 * 1024;

/** A bot may have this many long jobs live at once; a fifth is refused. */
export const MAX_LIVE_LONG_JOBS = 4;
/** An ended long job stays readable this long, then is dropped. */
export const ENDED_JOB_RETENTION_MS = 60 * 60 * 1000;
/** Alfred keeps at most this much output of a long job, stdout and stderr together, cut from the front. */
export const LONG_JOB_OUTPUT_KEEP_BYTES = 1024 * 1024;
/** The output cap a long job is sent with: the runner stops the job past it. */
export const LONG_JOB_OUTPUT_CAP_BYTES = 16 * 1024 * 1024;

/** What a job asks for: the `exec` message without its ids. */
export interface JobSpec {
  /** What the job may do on the computer; the runner confines it to this or refuses it. */
  profile: ExecProfile;
  argv: string[];
  cwd?: string;
  timeoutMs: number;
  /** Alfred keeps at most this many bytes of stdout and stderr together, whatever the runner sends. */
  outputCapBytes: number;
  /** Written to the process's standard input, which is then closed; at most 1 MiB. */
  stdin?: Buffer;
}

/** What `JobSpec` becomes on the wire. */
function wire(spec: JobSpec) {
  const { stdin, ...rest } = spec;
  return { ...rest, ...(stdin === undefined ? {} : { stdin: stdin.toString("base64") }) };
}

export interface JobResult {
  code: number | null;
  signal: string | null;
  durationMs: number;
  stoppedBy: StoppedBy | null;
  /** Output was dropped, by the runner or by Alfred. */
  truncated: boolean;
  stdout: Buffer;
  stderr: Buffer;
}

export type JobErrorKind = "offline" | "lost" | "no-exit" | "closed";

/** Why `run` did not get an exit: the computer has no stream, the job was lost, the runner gave no exit after a cancel, or the hub closed. */
export class JobError extends Error {
  readonly kind: JobErrorKind;
  constructor(kind: JobErrorKind, message: string) {
    super(message);
    this.name = "JobError";
    this.kind = kind;
  }
}

/** A long job was refused because its bot already has the most live ones. */
export class LongJobLimitError extends Error {
  constructor() {
    super(`a bot may have at most ${MAX_LIVE_LONG_JOBS} long jobs running`);
    this.name = "LongJobLimitError";
  }
}

/** How a long job ended, as `onEnd` and the status give it. */
export interface LongOutcome {
  /** The runner's exit; absent when the job gave none (`error` is then set). */
  exit?: { code: number | null; signal: string | null; stoppedBy: StoppedBy | null; truncated: boolean };
  error?: JobErrorKind;
  durationMs: number;
  /** Everything the job wrote, not only what Alfred still holds. */
  stdoutBytes: number;
  stderrBytes: number;
}

export interface LongStatus extends LongOutcome {
  jobId: string;
  computerId: string;
  state: "running" | "ended";
  /** A cancel was requested and the exit has not come yet. */
  cancelRequested: boolean;
  /** The most recent output Alfred holds, at most LONG_JOB_OUTPUT_KEEP_BYTES together. */
  stdout: Buffer;
  stderr: Buffer;
  /** Bytes dropped from the front of the output to stay within that. */
  cutBytes: number;
}

export interface HubOptions {
  keepAliveMs?: number;
  reconnectWindowMs?: number;
  cancelGraceMs?: number;
  /** The clock of long jobs' durations and retention, in ms; Date.now when omitted. */
  now?: () => number;
}

/** The answer to a results POST: the status and the JSON body. */
export interface ReceiveReply {
  status: 200 | 400 | 409;
  body: Record<string, unknown>;
}

interface Stream {
  id: string;
  res: http.ServerResponse;
  timer: NodeJS.Timeout;
}

/** A computer that has a stream open now: its device id and the name the workbench gave with the stream. */
export interface ConnectedComputer {
  id: string;
  name: string;
}

interface Computer {
  stream?: Stream;
  /** The name the workbench sent with the current stream (the device's own, from its store). */
  name?: string;
  bootId?: string;
  /** The last sequence number applied for `bootId`. */
  seq: number;
  /** Rejects the computer's jobs as lost when its stream does not come back in time. */
  lostTimer?: NodeJS.Timeout;
}

interface Job {
  id: string;
  computerId: string;
  capBytes: number;
  stdout: Buffer[];
  stderr: Buffer[];
  size: number;
  truncated: boolean;
  cancelRequested: boolean;
  /** The grace a cancelled long job gets to report its exit. */
  graceTimer?: NodeJS.Timeout;
  /** Settles the job and forgets it. */
  settle: (outcome: { result: JobResult } | { error: JobError }) => void;
  /** Set for a long job: its output and who owns it. */
  long?: Long;
}

/** A long job as the hub holds it, live or ended. */
interface Long {
  jobId: string;
  computerId: string;
  owner: string;
  startedAt: number;
  chunks: { stream: "stdout" | "stderr"; data: Buffer }[];
  kept: number;
  cut: number;
  totals: { stdout: number; stderr: number };
  endedAt?: number;
  outcome?: LongOutcome;
  /** The Job while it is live. */
  job?: Job;
}

export class JobHub {
  private readonly keepAliveMs: number;
  private readonly reconnectWindowMs: number;
  private readonly cancelGraceMs: number;
  private readonly now: () => number;
  private readonly longs = new Map<string, Long>();
  private readonly computers = new Map<string, Computer>();
  private readonly jobs = new Map<string, Job>();

  constructor(opts: HubOptions = {}) {
    this.keepAliveMs = opts.keepAliveMs ?? KEEP_ALIVE_MS;
    this.reconnectWindowMs = opts.reconnectWindowMs ?? RECONNECT_WINDOW_MS;
    this.cancelGraceMs = opts.cancelGraceMs ?? CANCEL_GRACE_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Whether the computer has a stream open now. */
  online(computerId: string): boolean {
    return this.computers.get(computerId)?.stream !== undefined;
  }

  /** The computers that have a stream open now, in the order they first connected: id and name. A name the workbench did not send is the id. */
  connected(): ConnectedComputer[] {
    return [...this.computers].flatMap(([id, computer]) => (computer.stream ? [{ id, name: computer.name ?? id }] : []));
  }

  /**
   * The computer's request stream: answers 200 on `res` and writes NDJSON to it until either side ends it. A stream the
   * computer already had is closed. `name` is the device's name as the workbench read it from its own store.
   */
  attach(computerId: string, res: http.ServerResponse, name?: string): void {
    const computer = this.computer(computerId);
    computer.name = name;
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    // The greeting goes out with the headers: a proxy in front holds them until the first body byte.
    const stream: Stream = { id: crypto.randomUUID(), res, timer: setInterval(() => this.write(computer, stream, { type: "ping" }), this.keepAliveMs) };
    stream.timer.unref();
    const old = computer.stream;
    computer.stream = stream;
    clearTimeout(computer.lostTimer);
    computer.lostTimer = undefined;
    // The old stream is no longer the computer's, so its close does not count as a drop.
    if (old) old.res.destroy();
    res.once("close", () => {
      clearInterval(stream.timer);
      if (computer.stream !== stream) return;
      computer.stream = undefined;
      this.startLostTimer(computerId, computer);
    });
    res.flushHeaders();
    this.write(computer, stream, { type: "hello", streamId: stream.id, keepAliveMs: this.keepAliveMs });
  }

  /**
   * Runs a job on the computer. Resolves with the exit and the output; rejects at
   * once when the computer has no stream (nothing is queued). An aborted `signal`
   * sends `cancel`, and the job still resolves with the runner's exit, or rejects
   * when none comes within the grace period.
   */
  async run(computerId: string, spec: JobSpec, signal: AbortSignal): Promise<JobResult> {
    const exec = ExecSchema.parse({ type: "exec", jobId: crypto.randomUUID(), ...wire(spec) });
    signal.throwIfAborted();
    const computer = this.computers.get(computerId);
    if (!computer?.stream) throw new JobError("offline", `computer ${computerId} has no open stream`);

    return new Promise<JobResult>((resolve, reject) => {
      const timers: NodeJS.Timeout[] = [];
      const job: Job = {
        id: exec.jobId,
        computerId,
        capBytes: exec.outputCapBytes,
        stdout: [],
        stderr: [],
        size: 0,
        truncated: false,
        cancelRequested: false,
        settle: (outcome) => {
          this.jobs.delete(job.id);
          for (const timer of timers) clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          if ("result" in outcome) resolve(outcome.result);
          else reject(outcome.error);
        },
      };
      const onAbort = () => {
        if (job.cancelRequested) return;
        job.cancelRequested = true;
        this.sendTo(computerId, { type: "cancel", jobId: job.id });
        timers.push(setTimeout(() => job.settle({ error: new JobError("no-exit", `job ${job.id} gave no exit ${this.cancelGraceMs} ms after cancel`) }), this.cancelGraceMs).unref());
      };
      this.jobs.set(job.id, job);
      signal.addEventListener("abort", onAbort, { once: true });
      this.sendTo(computerId, exec);
    });
  }

  /**
   * Starts a long job on the computer for `owner` (a bot id) and returns its id at once. The hub holds the job until it
   * ends: by its own exit, a cancel, the runner's timeout, a computer that does not come back, or `close()`. `onEnd`
   * is called once when it ends, never for a job the hub forgot by restarting. Rejects when the computer has no stream
   * (nothing is queued) and with LongJobLimitError when the owner already has MAX_LIVE_LONG_JOBS live ones.
   */
  startLong(computerId: string, owner: string, spec: JobSpec, onEnd: (jobId: string, outcome: LongOutcome) => void = () => {}): { jobId: string } {
    this.prune();
    const exec = ExecSchema.parse({ type: "exec", jobId: crypto.randomUUID(), ...wire(spec) });
    if (!this.computers.get(computerId)?.stream) throw new JobError("offline", `computer ${computerId} has no open stream`);
    if ([...this.longs.values()].filter((l) => l.owner === owner && l.endedAt === undefined).length >= MAX_LIVE_LONG_JOBS) throw new LongJobLimitError();

    const long: Long = { jobId: exec.jobId, computerId, owner, startedAt: this.now(), chunks: [], kept: 0, cut: 0, totals: { stdout: 0, stderr: 0 } };
    let deadline: NodeJS.Timeout | undefined;
    const job: Job = {
      id: exec.jobId,
      computerId,
      capBytes: exec.outputCapBytes,
      stdout: [],
      stderr: [],
      size: 0,
      truncated: false,
      cancelRequested: false,
      long,
      settle: (outcome) => {
        this.jobs.delete(job.id);
        clearTimeout(deadline);
        clearTimeout(job.graceTimer);
        long.job = undefined;
        const endedAt = this.now();
        long.endedAt = endedAt;
        const sizes = { stdoutBytes: long.totals.stdout, stderrBytes: long.totals.stderr };
        long.outcome =
          "result" in outcome
            ? { exit: { code: outcome.result.code, signal: outcome.result.signal, stoppedBy: outcome.result.stoppedBy, truncated: outcome.result.truncated || long.cut > 0 }, durationMs: outcome.result.durationMs, ...sizes }
            : { error: outcome.error.kind, durationMs: Math.max(0, endedAt - long.startedAt), ...sizes };
        try {
          onEnd(long.jobId, long.outcome);
        } catch (err) {
          log.error(`computers: the end of long job ${long.jobId} was not handled: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    };
    long.job = job;
    this.longs.set(long.jobId, long);
    this.jobs.set(job.id, job);
    // The runner enforces the timeout; this is for a runner that lost the job without telling us.
    deadline = setTimeout(() => job.settle({ error: new JobError("no-exit", `job ${job.id} gave no exit ${this.cancelGraceMs} ms after its timeout`) }), exec.timeoutMs + this.cancelGraceMs);
    deadline.unref();
    this.sendTo(computerId, exec);
    return { jobId: job.id };
  }

  /** A long job of `owner` that is running or ended less than an hour ago; undefined for an id that is unknown or another owner's. */
  longStatus(jobId: string, owner: string): LongStatus | undefined {
    this.prune();
    const long = this.longs.get(jobId);
    if (!long || long.owner !== owner) return undefined;
    const outcome: LongOutcome = long.outcome ?? { durationMs: Math.max(0, this.now() - long.startedAt), stdoutBytes: long.totals.stdout, stderrBytes: long.totals.stderr };
    return {
      ...outcome,
      jobId,
      computerId: long.computerId,
      state: long.endedAt === undefined ? "running" : "ended",
      cancelRequested: long.job?.cancelRequested ?? false,
      stdout: Buffer.concat(long.chunks.filter((c) => c.stream === "stdout").map((c) => c.data)),
      stderr: Buffer.concat(long.chunks.filter((c) => c.stream === "stderr").map((c) => c.data)),
      cutBytes: long.cut,
    };
  }

  /**
   * Asks the runner to stop a long job of `owner`. The job ends when the runner reports its exit, with `stoppedBy:
   * "cancel"`, or as no-exit after the cancel grace. `unknown` is an id that is not held or not the owner's; `ended` a
   * job that is over.
   */
  cancelLong(jobId: string, owner: string): "sent" | "ended" | "unknown" {
    this.prune();
    const long = this.longs.get(jobId);
    if (!long || long.owner !== owner) return "unknown";
    const job = long.job;
    if (!job) return "ended";
    if (job.cancelRequested) return "sent";
    job.cancelRequested = true;
    // A computer that is offline is told when it reports the job after it reconnects.
    this.sendTo(job.computerId, { type: "cancel", jobId });
    job.graceTimer = setTimeout(() => job.settle({ error: new JobError("no-exit", `job ${jobId} gave no exit ${this.cancelGraceMs} ms after cancel`) }), this.cancelGraceMs);
    job.graceTimer.unref();
    return "sent";
  }

  /** Asks the runner to stop every live long job of `owner` on the computer, as `cancelLong` does for one. Returns how many it asked. */
  cancelLongOf(owner: string, computerId: string): number {
    let asked = 0;
    for (const long of [...this.longs.values()]) {
      if (long.owner !== owner || long.computerId !== computerId || long.endedAt !== undefined) continue;
      if (this.cancelLong(long.jobId, owner) === "sent") asked++;
    }
    return asked;
  }

  /** Drops the long jobs that ended more than ENDED_JOB_RETENTION_MS ago. */
  private prune(): void {
    const now = this.now();
    for (const [id, long] of this.longs) if (long.endedAt !== undefined && now - long.endedAt >= ENDED_JOB_RETENTION_MS) this.longs.delete(id);
  }

  /** Applies a results POST of the computer. A batch seen before is acknowledged and ignored; a gap in the sequence is refused. */
  receive(computerId: string, json: unknown): ReceiveReply {
    const parsed = BatchSchema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { status: 400, body: { error: `${issue?.path.join(".") || "batch"}: ${issue?.message ?? "invalid"}` } };
    }
    const batch = parsed.data;
    const computer = this.computer(computerId);
    if (computer.bootId === batch.bootId) {
      if (batch.seq <= computer.seq) return { status: 200, body: { ack: batch.seq, duplicate: true } };
      if (batch.seq !== computer.seq + 1) return { status: 409, body: { error: `expected batch ${computer.seq + 1}`, expectedSeq: computer.seq + 1 } };
    } else if (computer.bootId !== undefined && batch.seq !== 1) {
      // A boot id that is new starts at 1. A computer the hub has not heard from (Alfred restarted) is taken at whatever number it is at.
      return { status: 409, body: { error: "a new boot id starts at batch 1", expectedSeq: 1 } };
    }
    computer.bootId = batch.bootId;
    computer.seq = batch.seq;
    for (const event of batch.events) this.apply(computerId, event);
    return { status: 200, body: { ack: batch.seq } };
  }

  /** Ends every stream and rejects every job that is still pending. */
  close(): void {
    for (const computer of this.computers.values()) {
      clearTimeout(computer.lostTimer);
      computer.lostTimer = undefined;
      const stream = computer.stream;
      computer.stream = undefined;
      if (stream) {
        clearInterval(stream.timer);
        stream.res.destroy();
      }
    }
    for (const job of [...this.jobs.values()]) job.settle({ error: new JobError("closed", "the hub is closed") });
  }

  private computer(id: string): Computer {
    let computer = this.computers.get(id);
    if (!computer) {
      computer = { seq: 0 };
      this.computers.set(id, computer);
    }
    return computer;
  }

  private write(computer: Computer, stream: Stream, message: DownMessage): boolean {
    if (stream.res.destroyed) return false;
    stream.res.write(`${JSON.stringify(message)}\n`);
    if (stream.res.writableLength > MAX_UNREAD_BYTES) {
      log.warn(`computers: dropping a stream that left ${stream.res.writableLength} bytes unread`);
      stream.res.destroy();
      return false;
    }
    return computer.stream === stream;
  }

  /** Writes to the computer's current stream; false when it has none. */
  private sendTo(computerId: string, message: DownMessage): boolean {
    const computer = this.computers.get(computerId);
    return computer?.stream ? this.write(computer, computer.stream, message) : false;
  }

  private startLostTimer(computerId: string, computer: Computer): void {
    if (computer.lostTimer || ![...this.jobs.values()].some((j) => j.computerId === computerId)) return;
    computer.lostTimer = setTimeout(() => {
      computer.lostTimer = undefined;
      for (const job of [...this.jobs.values()]) {
        if (job.computerId === computerId) job.settle({ error: new JobError("lost", `computer ${computerId} did not reconnect within ${this.reconnectWindowMs} ms`) });
      }
    }, this.reconnectWindowMs);
    computer.lostTimer.unref();
  }

  /** The job an event is about, when this computer was issued it; otherwise the event is logged and ignored. */
  private owned(computerId: string, event: { type: string; jobId: string }): Job | undefined {
    const job = this.jobs.get(event.jobId);
    if (job?.computerId === computerId) return job;
    log.warn(`computers: ${computerId} sent ${event.type} for job ${event.jobId}, which the hub ${job ? "issued to another computer" : "does not hold"}; ignored`);
    return undefined;
  }

  private apply(computerId: string, event: UpEvent): void {
    if (event.type === "report") {
      // A job the hub does not hold for this computer is one it forgot (it restarted, or the run ended): the runner stops it.
      for (const id of event.jobIds) {
        const job = this.jobs.get(id);
        if (job?.computerId !== computerId || job.cancelRequested) this.sendTo(computerId, { type: "cancel", jobId: id });
      }
      return;
    }
    const job = this.owned(computerId, event);
    if (!job) return;
    if (event.type === "output") {
      const bytes = Buffer.from(event.data, "base64");
      // An empty chunk carries nothing: it is not retained, so a runner cannot pile up empty objects past the cap.
      if (bytes.length === 0) return;
      if (job.long) {
        appendLong(job.long, event.stream, bytes);
        return;
      }
      const room = job.capBytes - job.size;
      if (bytes.length > room) job.truncated = true;
      // Nothing past the cap is kept, and a cut chunk is copied so the rest of its buffer can go.
      if (room <= 0) return;
      const kept = bytes.length > room ? Buffer.from(bytes.subarray(0, room)) : bytes;
      (event.stream === "stdout" ? job.stdout : job.stderr).push(kept);
      job.size += kept.length;
      return;
    }
    job.settle({
      result: {
        code: event.code,
        signal: event.signal,
        durationMs: event.durationMs,
        stoppedBy: event.stoppedBy,
        truncated: event.truncated || job.truncated,
        stdout: Buffer.concat(job.stdout),
        stderr: Buffer.concat(job.stderr),
      },
    });
  }
}

/** Keeps the output of a long job within LONG_JOB_OUTPUT_KEEP_BYTES by dropping from the front. */
function appendLong(long: Long, stream: "stdout" | "stderr", data: Buffer): void {
  long.totals[stream] += data.length;
  long.chunks.push({ stream, data });
  long.kept += data.length;
  while (long.kept > LONG_JOB_OUTPUT_KEEP_BYTES) {
    const excess = long.kept - LONG_JOB_OUTPUT_KEEP_BYTES;
    const first = long.chunks[0] as { stream: "stdout" | "stderr"; data: Buffer };
    if (first.data.length <= excess) {
      long.chunks.shift();
      long.kept -= first.data.length;
      long.cut += first.data.length;
    } else {
      // A copy, so the rest of the original buffer can go.
      first.data = Buffer.from(first.data.subarray(excess));
      long.kept -= excess;
      long.cut += excess;
    }
  }
}
