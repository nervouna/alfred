// The framing between the runner's SystemdExecutor and a job host: one JSON
// object per line over the job socket, in both directions, with bounded lines.
// Both sides use this module, so what one writes is what the other accepts.

import { MAX_STDIN_BYTES } from "../protocol.ts";

/** The longest line the host accepts: a job with its argv and stdin (at most 1 MiB, in base64). */
export const MAX_JOB_LINE_BYTES = 16 * 1024 * 1024;
/** The longest line the executor accepts from the host. */
export const MAX_HOST_LINE_BYTES = 256 * 1024;
/** Raw output bytes in one `out` frame. */
export const OUT_CHUNK_BYTES = 32 * 1024;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_ARGV_ITEMS = 256;

/** What the runner sends first: the job, already resolved to a real working directory. */
export interface JobFrame {
  type: "job";
  argv: string[];
  cwd: string;
  home: string;
  stdin?: Buffer;
}
export interface StopFrame {
  type: "stop";
}
export type ToHost = JobFrame | StopFrame;

export interface StartedFrame {
  type: "started";
}
export interface OutFrame {
  type: "out";
  stream: "stdout" | "stderr";
  data: Buffer;
}
export interface ExitFrame {
  type: "exit";
  code: number | null;
  signal: string | null;
}
export type FromHost = StartedFrame | OutFrame | ExitFrame;

/** One line, newline included. */
export function encode(frame: ToHost | FromHost): Buffer {
  const wire: Record<string, unknown> = { ...frame };
  if ("data" in frame) wire.data = frame.data.toString("base64");
  if ("stdin" in frame && frame.stdin !== undefined) wire.stdin = frame.stdin.toString("base64");
  return Buffer.from(`${JSON.stringify(wire)}\n`);
}

export type Piece = { line: string } | { oversize: true };

/** Splits a byte stream into lines of at most `maxBytes`; a partial line waits for its newline, and an over-long one is reported once and skipped to its newline. */
export class LineSplitter {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private skipping = false;
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): Piece[] {
    const out: Piece[] = [];
    let rest = chunk;
    while (rest.length > 0) {
      const nl = rest.indexOf(0x0a);
      const part = nl < 0 ? rest : rest.subarray(0, nl);
      rest = nl < 0 ? rest.subarray(rest.length) : rest.subarray(nl + 1);
      if (this.skipping) {
        if (nl >= 0) this.skipping = false;
        continue;
      }
      if (this.pendingBytes + part.length > this.maxBytes) {
        out.push({ oversize: true });
        this.pending = [];
        this.pendingBytes = 0;
        this.skipping = nl < 0;
        continue;
      }
      if (nl < 0) {
        this.pending.push(part);
        this.pendingBytes += part.length;
        continue;
      }
      const line = Buffer.concat([...this.pending, part]).toString("utf8");
      this.pending = [];
      this.pendingBytes = 0;
      out.push({ line });
    }
    return out;
  }
}

type Obj = Record<string, unknown>;

function parseObject(line: string): Obj | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : undefined;
  } catch {
    return undefined;
  }
}

function hasOnly(o: Obj, keys: string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

function absolute(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4096 && !value.includes("\0");
}

/** The host's reading of a line from the runner; undefined when it is not a frame of the protocol. */
export function parseToHost(line: string): ToHost | undefined {
  const o = parseObject(line);
  if (!o) return undefined;
  if (o.type === "stop") return hasOnly(o, ["type"]) ? { type: "stop" } : undefined;
  if (o.type !== "job" || !hasOnly(o, ["type", "argv", "cwd", "home", "stdin"])) return undefined;
  const { argv, cwd, home, stdin } = o;
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > MAX_ARGV_ITEMS) return undefined;
  if (!argv.every((a) => typeof a === "string" && !a.includes("\0"))) return undefined;
  if (argv[0] === "" || !absolute(cwd) || !absolute(home)) return undefined;
  const job: JobFrame = { type: "job", argv: argv as string[], cwd, home };
  if (stdin !== undefined) {
    if (typeof stdin !== "string" || !BASE64.test(stdin)) return undefined;
    const bytes = Buffer.from(stdin, "base64");
    if (bytes.length > MAX_STDIN_BYTES) return undefined;
    job.stdin = bytes;
  }
  return job;
}

/** The executor's reading of a line from the host; undefined when it is not a frame of the protocol. */
export function parseFromHost(line: string): FromHost | undefined {
  const o = parseObject(line);
  if (!o) return undefined;
  if (o.type === "started") return hasOnly(o, ["type"]) ? { type: "started" } : undefined;
  if (o.type === "out") {
    if (!hasOnly(o, ["type", "stream", "data"])) return undefined;
    if ((o.stream !== "stdout" && o.stream !== "stderr") || typeof o.data !== "string" || !BASE64.test(o.data)) return undefined;
    return { type: "out", stream: o.stream, data: Buffer.from(o.data, "base64") };
  }
  if (o.type === "exit") {
    if (!hasOnly(o, ["type", "code", "signal"])) return undefined;
    const { code, signal } = o;
    const okCode = code === null || (typeof code === "number" && Number.isInteger(code));
    const okSignal = signal === null || (typeof signal === "string" && /^[A-Z0-9]{1,16}$/.test(signal));
    // Exactly one of the two is set, as the executor interface says.
    if (!okCode || !okSignal || (code === null) === (signal === null)) return undefined;
    return { type: "exit", code, signal };
  }
  return undefined;
}
