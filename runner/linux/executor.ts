// The Linux executor: a job is a connection to a profile's job socket. systemd
// starts one instance of that profile's static unit per connection, and the
// confinement is written in the unit, so nothing sent here can change it. The
// job host in the instance runs the command (job-host.ts).

import net from "node:net";
import fs from "node:fs";

import { EXIT_REFUSED, resolveCwd } from "../executor.ts";
import type { Executor, JobCallbacks, JobSpec, RunningJob } from "../executor.ts";
import type { ExecProfile } from "../protocol.ts";
import { LineSplitter, MAX_HOST_LINE_BYTES, encode, parseFromHost } from "./frames.ts";

/** The job socket of each profile that has a unit. `operate` has none: the runner refuses it. */
export const JOB_SOCKETS: Readonly<Partial<Record<ExecProfile, string>>> = { observe: "/run/alfred-runner/alfred-job-observe.sock" };

export interface SystemdExecutorOptions {
  workRoot: string;
  /** Profile to socket path; the installed units' sockets when omitted. */
  sockets?: Readonly<Partial<Record<ExecProfile, string>>>;
  /** How long a stopped job may take to report before the connection is cut, which ends the job in its host; 15 000 ms when omitted. */
  stopWaitMs?: number;
}

export class SystemdExecutor implements Executor {
  private readonly workRoot: string;
  private readonly sockets: Readonly<Partial<Record<ExecProfile, string>>>;
  private readonly stopWaitMs: number;

  constructor(opts: SystemdExecutorOptions) {
    this.workRoot = opts.workRoot;
    this.sockets = opts.sockets ?? JOB_SOCKETS;
    this.stopWaitMs = opts.stopWaitMs ?? 15_000;
  }

  /** The profiles whose socket exists now, read at each use: without a socket a job is refused by the runner. */
  get enforces(): readonly ExecProfile[] {
    return (Object.keys(this.sockets) as ExecProfile[]).filter((profile) => {
      const socket = this.sockets[profile];
      return socket !== undefined && fs.existsSync(socket);
    });
  }

  start(spec: JobSpec, cb: JobCallbacks): RunningJob {
    const refuse = (message: string): RunningJob => {
      queueMicrotask(() => {
        cb.output("stderr", Buffer.from(`runner: not started: ${message}\n`));
        cb.exit({ code: EXIT_REFUSED, signal: null });
      });
      return { stop() {} };
    };
    try {
      const cwd = resolveCwd(this.workRoot, spec.cwd);
      if ("error" in cwd) return refuse(cwd.error);
      if (spec.argv[0] === undefined) return refuse("no program");
      const socketPath = this.sockets[spec.profile];
      if (socketPath === undefined) return refuse(`there is no job socket for the ${spec.profile} profile`);
      return this.connect(socketPath, spec, cwd.dir, cb);
    } catch (err) {
      return refuse((err as NodeJS.ErrnoException).code ?? "error");
    }
  }

  private connect(socketPath: string, spec: JobSpec, cwd: string, cb: JobCallbacks): RunningJob {
    const socket = net.connect(socketPath);
    const lines = new LineSplitter(MAX_HOST_LINE_BYTES);
    let finished = false;
    let started = false;
    let violated = false;
    let stopSent = false;
    let failure: string | undefined;
    let stopTimer: NodeJS.Timeout | undefined;

    const finish = (result: { code: number | null; signal: string | null }, note?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(stopTimer);
      if (note !== undefined) cb.output("stderr", Buffer.from(`${note}\n`));
      cb.exit(result);
      socket.destroy();
    };

    socket.on("error", (err: NodeJS.ErrnoException) => {
      failure = err.code ?? "error";
    });
    socket.on("data", (chunk: Buffer) => {
      if (finished) return;
      for (const piece of lines.push(chunk)) {
        const frame = "line" in piece ? parseFromHost(piece.line) : undefined;
        if (frame === undefined) {
          // The host speaks the protocol or nothing: hanging up ends the job in its unit.
          violated = true;
          socket.destroy();
          return;
        }
        if (frame.type === "started") started = true;
        else if (frame.type === "out") cb.output(frame.stream, frame.data);
        else {
          finish({ code: frame.code, signal: frame.signal });
          return;
        }
      }
    });
    socket.on("close", () => {
      if (finished) return;
      if (started || violated) {
        // The job's end is unknown: it is never reported as success.
        finish({ code: null, signal: "SIGKILL" }, `runner: the job host ended without reporting an exit${violated ? " (it sent something that is not a frame)" : ""}`);
      } else {
        finish({ code: EXIT_REFUSED, signal: null }, `runner: not started: the job socket ${failure === undefined ? "closed the connection" : `failed (${failure})`}`);
      }
    });

    socket.write(
      encode({ type: "job", argv: spec.argv, cwd, home: this.workRoot, ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }) }),
    );

    return {
      stop: () => {
        if (finished || stopSent) return;
        stopSent = true;
        socket.write(encode({ type: "stop" }));
        // A host that does not answer is cut off: its unit then ends the job.
        stopTimer = setTimeout(() => socket.destroy(), this.stopWaitMs);
      },
    };
  }
}
