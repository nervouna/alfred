// The runner: holds Alfred's request stream open, runs the jobs it brings and
// posts what they print and how they ended (docs/computers.md).

import { ProcessGroupExecutor } from "./executor.ts";
import type { Executor } from "./executor.ts";
import { SystemdExecutor } from "./linux/executor.ts";
import { ContainerExecutor } from "./mac/executor.ts";
import { JobManager } from "./jobs.ts";
import { Outbox } from "./outbox.ts";
import { KEEP_ALIVE_MS, parseDown } from "./protocol.ts";
import type { DownMessage } from "./protocol.ts";
import type { RunnerConfig } from "./config.ts";

/** A line longer than this is not a message of Alfred's: it is dropped, and the stream goes on. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/** A stream that stayed up this long counts as healthy: the backoff starts over. */
const STABLE_MS = 60_000;
const POST_TIMEOUT_MS = 30_000;

export interface RunnerOptions {
  config: RunnerConfig;
  executor?: Executor;
  log?: (line: string) => void;
  /** First backoff step; 500 ms when omitted. */
  backoffBaseMs?: number;
  /** How long a stream must stay up to reset the backoff; 60 s when omitted. */
  stableMs?: number;
  /** Process-group executor: grace between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  random?: () => number;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export class Runner {
  private readonly config: RunnerConfig;
  private readonly log: (line: string) => void;
  private readonly outbox: Outbox;
  private readonly jobs: JobManager;
  private readonly executor: Executor;
  private readonly backoffBaseMs: number;
  private readonly stableMs: number;
  private readonly random: () => number;
  private readonly stopped = new AbortController();
  private connection?: AbortController;
  /** A stream with its greeting in: results may be posted. */
  private online = false;
  private pumping = false;
  private loop?: Promise<void>;

  constructor(opts: RunnerOptions) {
    this.config = opts.config;
    this.log = opts.log ?? ((line) => console.error(`${new Date().toISOString()} ${line}`));
    this.backoffBaseMs = opts.backoffBaseMs ?? 500;
    this.stableMs = opts.stableMs ?? STABLE_MS;
    this.random = opts.random ?? Math.random;
    this.outbox = new Outbox(opts.config.outageQueueBytes);
    const executor = opts.executor ?? this.executorFor(opts);
    this.executor = executor;
    this.jobs = new JobManager(
      executor,
      {
        output: (jobId, stream, data) => {
          const kept = this.outbox.output(jobId, stream, data);
          this.pump();
          return kept;
        },
        exit: (event) => {
          this.outbox.exit(event);
          this.pump();
        },
      },
      (line) => this.log(line),
      { unenforcedProfiles: opts.config.unenforcedProfiles },
    );
  }

  private executorFor(opts: RunnerOptions): Executor {
    const { config } = opts;
    if (config.executor === "systemd") return new SystemdExecutor({ workRoot: config.workRoot });
    if (config.executor === "container") return new ContainerExecutor({ deviceId: config.deviceId, folders: config.folders, log: (line) => this.log(line) });
    return new ProcessGroupExecutor({ workRoot: config.workRoot, ...(opts.killGraceMs === undefined ? {} : { killGraceMs: opts.killGraceMs }) });
  }

  /** This start's boot id. */
  get bootId(): string {
    return this.outbox.bootId;
  }

  /** Dials out and keeps dialling until `stop`. */
  start(): void {
    // An executor with leftovers of an earlier run clears them before the first stream opens, so before any job.
    this.loop ??= (async () => {
      await this.executor.prepare?.();
      await this.connectLoop();
    })();
  }

  /** Ends the stream and stops every job (no exit is reported for them). Resolves once the connection loop has ended. */
  async stop(): Promise<void> {
    this.stopped.abort();
    this.connection?.abort();
    this.jobs.stopAll();
    await this.loop;
  }

  /** Resolves once no job is live, or after `ms`; for the process that waits for the jobs `stop` stopped before it exits. */
  async jobsEnded(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.jobs.liveIds().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  // --- The stream -------------------------------------------------------------

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.deviceToken}`,
      "CF-Access-Client-Id": this.config.accessClientId,
      "CF-Access-Client-Secret": this.config.accessClientSecret,
    };
  }

  private async connectLoop(): Promise<void> {
    let attempt = 0;
    while (!this.stopped.signal.aborted) {
      const openedAt = Date.now();
      try {
        await this.readStream();
      } catch (err) {
        if (!this.stopped.signal.aborted) this.log(`stream ended: ${err instanceof Error ? err.message : "error"}`);
      }
      this.online = false;
      if (this.stopped.signal.aborted) return;
      if (Date.now() - openedAt >= this.stableMs) attempt = 0;
      const ceiling = this.config.backoffCeilingMs;
      const step = Math.min(ceiling, this.backoffBaseMs * 2 ** Math.min(attempt, 30));
      // Jittered between half and all of the step, so computers that lost Alfred together do not return together.
      const delay = Math.round(step * (0.5 + this.random() * 0.5));
      attempt += 1;
      this.log(`reconnecting in ${delay} ms`);
      await sleep(delay, this.stopped.signal);
    }
  }

  private async readStream(): Promise<void> {
    const connection = new AbortController();
    this.connection = connection;
    let deadMs = 3 * KEEP_ALIVE_MS;
    let deadTimer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(deadTimer);
      deadTimer = setTimeout(() => {
        this.log(`nothing heard for ${deadMs} ms; treating the stream as dead`);
        connection.abort();
      }, deadMs);
    };
    arm();
    try {
      const res = await fetch(`${this.config.server}/api/runner/stream`, { headers: this.headers(), signal: connection.signal });
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel();
        throw new Error(`the server answered ${res.status}`);
      }
      const decoder = new TextDecoder();
      let pending = "";
      let skipping = false;
      for await (const chunk of res.body) {
        arm();
        pending += decoder.decode(chunk, { stream: true });
        for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
          const line = pending.slice(0, nl);
          pending = pending.slice(nl + 1);
          if (skipping) skipping = false;
          else this.onLine(line, (keepAliveMs) => {
            deadMs = 3 * keepAliveMs;
            arm();
          });
        }
        if (pending.length > MAX_LINE_BYTES) {
          this.log(`a line over ${MAX_LINE_BYTES} bytes was dropped`);
          pending = "";
          skipping = true;
        }
      }
      throw new Error("the server closed the stream");
    } finally {
      clearTimeout(deadTimer);
      connection.abort();
      if (this.connection === connection) this.connection = undefined;
    }
  }

  private onLine(line: string, setKeepAlive: (keepAliveMs: number) => void): void {
    if (line.trim() === "") return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      this.log(`ignored a line that is not JSON (${line.length} characters)`);
      return;
    }
    const parsed = parseDown(json);
    if (!parsed.ok) {
      this.log(`ignored a message that does not parse: ${parsed.error}`);
      return;
    }
    this.onMessage(parsed.value, setKeepAlive);
  }

  private onMessage(msg: DownMessage, setKeepAlive: (keepAliveMs: number) => void): void {
    switch (msg.type) {
      case "hello":
        setKeepAlive(msg.keepAliveMs);
        this.log(`connected (stream ${msg.streamId})`);
        // The first batch after a connect starts with what is still running here.
        this.outbox.report(this.jobs.liveIds());
        this.online = true;
        this.pump();
        return;
      case "exec":
        this.jobs.exec(msg);
        return;
      case "cancel":
        this.jobs.cancel(msg.jobId);
        return;
      case "ping":
        return;
    }
  }

  // --- The results ------------------------------------------------------------

  /** Posts waiting batches, one at a time, while a stream is up. */
  private pump(): void {
    if (this.pumping || !this.online) return;
    this.pumping = true;
    this.post().finally(() => {
      this.pumping = false;
      // Something may have been queued as the loop ended.
      if (this.online && !this.stopped.signal.aborted && this.outbox.next()) this.pump();
    });
  }

  private async post(): Promise<void> {
    let failures = 0;
    let restarted = false;
    while (this.online && !this.stopped.signal.aborted) {
      const batch = this.outbox.next();
      if (!batch) return;
      let status = 0;
      let json: unknown;
      try {
        const res = await fetch(`${this.config.server}/api/runner/results`, {
          method: "POST",
          headers: { ...this.headers(), "Content-Type": "application/json" },
          body: batch.body,
          signal: AbortSignal.any([this.stopped.signal, AbortSignal.timeout(POST_TIMEOUT_MS)]),
        });
        status = res.status;
        json = await res.json().catch(() => undefined);
      } catch {
        // Unreachable or too slow: the batch is repeated.
      }
      const body = (typeof json === "object" && json !== null ? json : {}) as Record<string, unknown>;
      if (status === 200 && body.ack === batch.seq) {
        this.outbox.acknowledged();
        failures = 0;
        restarted = false;
        continue;
      }
      if (status === 409) {
        const expected = body.expectedSeq;
        if (typeof expected === "number" && Number.isInteger(expected) && expected >= 1 && expected !== batch.seq) {
          this.log(`batch ${batch.seq} refused out of sequence; going on from ${expected}`);
          this.outbox.renumber(expected);
        } else if (!restarted) {
          // Alfred insists on a number this batch already has: start again under a new boot id.
          this.log("sequence refused again; starting a new boot id");
          this.outbox.restartBoot();
          restarted = true;
        } else {
          failures += 1;
          await sleep(this.retryDelay(failures), this.stopped.signal);
        }
        continue;
      }
      if (status === 400 || status === 413) {
        // Repeating a body that does not fit would never end; the batch is dropped and the log says so.
        this.log(`batch ${batch.seq} was refused with ${status} and is dropped`);
        this.outbox.discard();
        continue;
      }
      failures += 1;
      this.log(`posting batch ${batch.seq} failed${status ? ` (${status})` : ""}; trying again`);
      await sleep(this.retryDelay(failures), this.stopped.signal);
    }
  }

  private retryDelay(failures: number): number {
    const step = Math.min(this.config.backoffCeilingMs, this.backoffBaseMs * 2 ** Math.min(failures - 1, 30));
    return Math.round(step * (0.5 + this.random() * 0.5));
  }
}
