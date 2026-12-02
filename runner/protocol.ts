// The computer channel's messages as docs/computers.md describes them, checked
// by hand: the runner imports nothing from Alfred. The fixtures in
// fixtures/runner/ keep this file and Alfred's parser (src/computers/protocol.ts)
// in agreement.

export const MAX_RESULTS_BYTES = 1024 * 1024;
export const KEEP_ALIVE_MS = 15_000;
export const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;
export const MAX_STDIN_BYTES = 1024 * 1024;
export const MAX_OUTPUT_CAP_BYTES = 16 * 1024 * 1024;
export const MAX_EVENTS_PER_BATCH = 1000;
const MAX_ARGV_ITEMS = 256;
const MAX_ARG_CHARS = 8192;
const MAX_CWD_CHARS = 4096;
export const MAX_REPORTED_JOBS = 1000;

export const STOPPED_BY = ["timeout", "cancel", "output-cap"] as const;
export type StoppedBy = (typeof STOPPED_BY)[number];

export const EXEC_PROFILES = ["observe", "operate"] as const;
export type ExecProfile = (typeof EXEC_PROFILES)[number];

export interface Hello {
  type: "hello";
  streamId: string;
  keepAliveMs: number;
}
export interface Exec {
  type: "exec";
  jobId: string;
  profile: ExecProfile;
  argv: string[];
  cwd?: string;
  /** Base64, at most 1 MiB decoded: the job's standard input, closed after it. */
  stdin?: string;
  timeoutMs: number;
  outputCapBytes: number;
}
export interface Cancel {
  type: "cancel";
  jobId: string;
}
export interface Ping {
  type: "ping";
}
export type DownMessage = Hello | Exec | Cancel | Ping;

export interface Report {
  type: "report";
  jobIds: string[];
}
export interface Output {
  type: "output";
  jobId: string;
  stream: "stdout" | "stderr";
  /** Base64. */
  data: string;
}
export interface Exit {
  type: "exit";
  jobId: string;
  code: number | null;
  signal: string | null;
  durationMs: number;
  truncated: boolean;
  stoppedBy: StoppedBy | null;
}
export type UpEvent = Report | Output | Exit;

export interface Batch {
  bootId: string;
  seq: number;
  events: UpEvent[];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SIGNAL = /^SIG[A-Z0-9]{1,16}$/;

class Invalid extends Error {}

function fail(message: string): never {
  throw new Invalid(message);
}

type Obj = Record<string, unknown>;

/** An object with every required key and no key but the required and optional ones. */
function object(value: unknown, where: string, required: string[], optional: string[] = []): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where}: not an object`);
  const obj = value as Obj;
  for (const key of required) if (!(key in obj)) fail(`${where}.${key}: missing`);
  for (const key of Object.keys(obj)) if (!required.includes(key) && !optional.includes(key)) fail(`${where}: unknown key ${key.slice(0, 40)}`);
  return obj;
}

function id(value: unknown, where: string): string {
  if (typeof value !== "string" || !ID.test(value)) fail(`${where}: not an id`);
  return value;
}

function int(value: unknown, where: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(`${where}: not an integer from ${min} to ${max}`);
  return value;
}

function string(value: unknown, where: string, max: number, min = 0): string {
  if (typeof value !== "string" || value.length < min || value.length > max || value.includes("\0")) fail(`${where}: not a string of ${min} to ${max} characters without NUL`);
  return value;
}

/** Base64 that decodes to at most 1 MiB; the length is checked before the pattern. */
function stdin(value: unknown): string {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_STDIN_BYTES / 3) * 4 || !BASE64.test(value)) fail("exec.stdin: not base64 of at most 1 MiB");
  const bytes = (value.length / 4) * 3 - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  if (bytes > MAX_STDIN_BYTES) fail("exec.stdin: over 1 MiB decoded");
  return value;
}

function bool(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") fail(`${where}: not a boolean`);
  return value;
}

function parseDownValue(json: unknown): DownMessage {
  const type = typeof json === "object" && json !== null ? (json as Obj).type : undefined;
  switch (type) {
    case "hello": {
      const o = object(json, "hello", ["type", "streamId", "keepAliveMs"]);
      return { type, streamId: id(o.streamId, "hello.streamId"), keepAliveMs: int(o.keepAliveMs, "hello.keepAliveMs", 1, Number.MAX_SAFE_INTEGER) };
    }
    case "exec": {
      const o = object(json, "exec", ["type", "jobId", "profile", "argv", "timeoutMs", "outputCapBytes"], ["cwd", "stdin"]);
      const profile = o.profile;
      if (profile !== "observe" && profile !== "operate") fail("exec.profile: not observe or operate");
      if (!Array.isArray(o.argv) || o.argv.length < 1 || o.argv.length > MAX_ARGV_ITEMS) fail(`exec.argv: not a list of 1 to ${MAX_ARGV_ITEMS} strings`);
      const argv = o.argv.map((a, i) => string(a, `exec.argv.${i}`, MAX_ARG_CHARS));
      if (argv[0] === "") fail("exec.argv: the program is empty");
      const exec: Exec = {
        type,
        jobId: id(o.jobId, "exec.jobId"),
        profile,
        argv,
        timeoutMs: int(o.timeoutMs, "exec.timeoutMs", 1, MAX_TIMEOUT_MS),
        outputCapBytes: int(o.outputCapBytes, "exec.outputCapBytes", 1, MAX_OUTPUT_CAP_BYTES),
      };
      if (o.cwd !== undefined) exec.cwd = string(o.cwd, "exec.cwd", MAX_CWD_CHARS, 1);
      if (o.stdin !== undefined) exec.stdin = stdin(o.stdin);
      return exec;
    }
    case "cancel": {
      const o = object(json, "cancel", ["type", "jobId"]);
      return { type, jobId: id(o.jobId, "cancel.jobId") };
    }
    case "ping":
      object(json, "ping", ["type"]);
      return { type };
    default:
      return fail("unknown message type");
  }
}

function parseUpEvent(json: unknown, where: string): UpEvent {
  const type = typeof json === "object" && json !== null ? (json as Obj).type : undefined;
  switch (type) {
    case "report": {
      const o = object(json, where, ["type", "jobIds"]);
      if (!Array.isArray(o.jobIds) || o.jobIds.length > MAX_REPORTED_JOBS) fail(`${where}.jobIds: not a list of at most ${MAX_REPORTED_JOBS} ids`);
      return { type, jobIds: o.jobIds.map((j, i) => id(j, `${where}.jobIds.${i}`)) };
    }
    case "output": {
      const o = object(json, where, ["type", "jobId", "stream", "data"]);
      if (o.stream !== "stdout" && o.stream !== "stderr") fail(`${where}.stream: not stdout or stderr`);
      if (typeof o.data !== "string" || !BASE64.test(o.data)) fail(`${where}.data: not base64`);
      return { type, jobId: id(o.jobId, `${where}.jobId`), stream: o.stream, data: o.data };
    }
    case "exit": {
      const o = object(json, where, ["type", "jobId", "code", "signal", "durationMs", "truncated", "stoppedBy"]);
      const code = o.code === null ? null : int(o.code, `${where}.code`, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      if (o.signal !== null && (typeof o.signal !== "string" || !SIGNAL.test(o.signal))) fail(`${where}.signal: not a signal name`);
      if ((code === null) === (o.signal === null)) fail(`${where}: exactly one of code and signal is set`);
      if (o.stoppedBy !== null && !(STOPPED_BY as readonly unknown[]).includes(o.stoppedBy)) fail(`${where}.stoppedBy: not a stop reason`);
      return {
        type,
        jobId: id(o.jobId, `${where}.jobId`),
        code,
        signal: o.signal,
        durationMs: int(o.durationMs, `${where}.durationMs`, 0, Number.MAX_SAFE_INTEGER),
        truncated: bool(o.truncated, `${where}.truncated`),
        stoppedBy: o.stoppedBy as StoppedBy | null,
      };
    }
    default:
      return fail(`${where}: unknown event type`);
  }
}

function parseBatchValue(json: unknown): Batch {
  const o = object(json, "batch", ["bootId", "seq", "events"]);
  if (!Array.isArray(o.events) || o.events.length < 1 || o.events.length > MAX_EVENTS_PER_BATCH) fail(`batch.events: not a list of 1 to ${MAX_EVENTS_PER_BATCH} events`);
  return {
    bootId: id(o.bootId, "batch.bootId"),
    seq: int(o.seq, "batch.seq", 1, Number.MAX_SAFE_INTEGER),
    events: o.events.map((e, i) => parseUpEvent(e, `batch.events.${i}`)),
  };
}

function run<T>(parse: () => T): Parsed<T> {
  try {
    return { ok: true, value: parse() };
  } catch (err) {
    if (err instanceof Invalid) return { ok: false, error: err.message };
    throw err;
  }
}

/** A message from Alfred's stream, already JSON-decoded. */
export function parseDown(json: unknown): Parsed<DownMessage> {
  return run(() => parseDownValue(json));
}

/** A results batch: what the runner sends, checked by its own tests. */
export function parseBatch(json: unknown): Parsed<Batch> {
  return run(() => parseBatchValue(json));
}
