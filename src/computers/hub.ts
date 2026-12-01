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

/** A stream that lets this much pile up unread is dropped. */
const MAX_UNREAD_BYTES = 1024 * 1024;

/** What a job asks for: the `exec` message without its ids. */
export interface JobSpec {
  /** What the job may do on the computer; the runner confines it to this or refuses it. */
  profile: ExecProfile;
  argv: string[];
  cwd?: string;
  timeoutMs: number;
  /** Alfred keeps at most this many bytes of stdout and stderr together, whatever the runner sends. */
  outputCapBytes: number;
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

export interface HubOptions {
  keepAliveMs?: number;
  reconnectWindowMs?: number;
  cancelGraceMs?: number;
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
  /** Settles the job and forgets it. */
  settle: (outcome: { result: JobResult } | { error: JobError }) => void;
}

export class JobHub {
  private readonly keepAliveMs: number;
  private readonly reconnectWindowMs: number;
  private readonly cancelGraceMs: number;
  private readonly computers = new Map<string, Computer>();
  private readonly jobs = new Map<string, Job>();

  constructor(opts: HubOptions = {}) {
    this.keepAliveMs = opts.keepAliveMs ?? KEEP_ALIVE_MS;
    this.reconnectWindowMs = opts.reconnectWindowMs ?? RECONNECT_WINDOW_MS;
    this.cancelGraceMs = opts.cancelGraceMs ?? CANCEL_GRACE_MS;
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
    const exec = ExecSchema.parse({ type: "exec", jobId: crypto.randomUUID(), ...spec });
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
