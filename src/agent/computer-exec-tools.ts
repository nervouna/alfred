// A bot's tools for the computers the owner granted it (docs/computers.md, "The tools"): computer_list names them,
// computer_exec runs a command on one through the job hub and waits, computer_read and computer_write read and write a
// file, and computer_start, computer_status and computer_cancel run a job longer than one call. A bot is offered them
// when it has at least one grant, with no entry in its `tools` (the owner's tap on the grant card was the consent); a
// subagent's call is denied (subagents.ts). Everything is read again at each call: a grant withdrawn mid-run fails the
// next call before it reaches the runner.
//
// The profile a job is sent under is the grant's, lowered to `observe` in every unattended run (jobProfile): a scheduled
// task, a watcher's or a webhook's run (all runs of a task) and a revision run never get `operate`, whatever the grant says.
// The runner refuses a profile it cannot enforce (runner/jobs.ts), so a call does nothing on a real machine until an
// enforcing executor exists.
//
// Reading and writing a file are commands like any other, sent under the run's profile: the runner has no file access of
// its own, so the profile is enforced in one place, the executor. A path is always an argument of the command (a
// positional parameter of a fixed `sh -c` script), never part of shell text.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { MAX_COMPUTER_EXEC_RECORDED_BYTES } from "../api/schema.ts";
import type { ComputerExecRecord } from "../api/schema.ts";
import type { ComputerAccess, Grant } from "../computers/access.ts";
import type { JobHub, JobResult } from "../computers/hub.ts";
import { JobError, LONG_JOB_OUTPUT_CAP_BYTES, LONG_JOB_OUTPUT_KEEP_BYTES, LongJobLimitError, MAX_LIVE_LONG_JOBS } from "../computers/hub.ts";
import type { LongOutcome } from "../computers/hub.ts";
import { CANCEL_GRACE_MS, MAX_STDIN_BYTES } from "../computers/protocol.ts";
import type { ExecProfile } from "../computers/protocol.ts";
import { describeError, log } from "../log.ts";
import { computerBrowseToolDefinition } from "./computer-browse-tool.ts";
import { anySignal, callSignal, fail, ok } from "./tools.ts";

export const COMPUTER_EXEC_TOOL_NAMES = [
  "mcp__alfred__computer_list",
  "mcp__alfred__computer_exec",
  "mcp__alfred__computer_read",
  "mcp__alfred__computer_write",
  "mcp__alfred__computer_start",
  "mcp__alfred__computer_status",
  "mcp__alfred__computer_cancel",
  "mcp__alfred__computer_browse",
];

/** The wall time of a call that names none, and the longest one may name. */
export const DEFAULT_TIMEOUT_SEC = 120;
export const MAX_TIMEOUT_SEC = 30 * 60;
/** The same for a long job (`computer_start`). */
export const DEFAULT_LONG_TIMEOUT_SEC = 60 * 60;
export const MAX_LONG_TIMEOUT_SEC = 6 * 60 * 60;
/** The most stdout and stderr together a job keeps and sends. */
export const OUTPUT_CAP_BYTES = 1024 * 1024;
/** What a result returns of each stream: its last bytes. */
export const RETURNED_TAIL_BYTES = 32 * 1024;
/** `computer_read` returns this much when `maxBytes` is not given, and at most the ceiling. */
export const READ_DEFAULT_BYTES = 64 * 1024;
export const READ_MAX_BYTES = 256 * 1024;
/** The most content one `computer_write` sends. */
export const WRITE_MAX_BYTES = MAX_STDIN_BYTES;
/** Wall time of a read or a write. */
const FILE_CALL_TIMEOUT_MS = 60_000;

/**
 * The scripts of the file tools. Each is a fixed `sh -c` text; the path is `$1` and a number is `$2` or `$3`, handed over
 * as arguments, so nothing a bot chose is ever shell text. A redirect (`< "$1"`, `> "$1"`) takes the path as it is, a name
 * that starts with `-` included. The read prints the file's size on a line of its own, then the bytes from `$2` (1-based).
 */
export const READ_SCRIPT = 'wc -c < "$1" && tail -c +"$2" < "$1" | head -c "$3"';
export const WRITE_SCRIPT = 'cat > "$1"';
export const APPEND_SCRIPT = 'cat >> "$1"';

/** The argv of a read: the script, then the path, the 1-based first byte and the byte count as separate arguments. */
export function readArgv(path: string, offset: number, maxBytes: number): string[] {
  return ["sh", "-c", READ_SCRIPT, "sh", path, String(offset + 1), String(maxBytes)];
}

/** The argv of a write. The content is not here: it goes as the job's stdin. */
export function writeArgv(path: string, append: boolean): string[] {
  return ["sh", "-c", append ? APPEND_SCRIPT : WRITE_SCRIPT, "sh", path];
}

/**
 * The profile a job is sent under: the grant's, and `observe` in every unattended run. This is the one place the
 * profile is lowered; the caller has no way to ask for more than the grant gives.
 */
export function jobProfile(grant: Pick<Grant, "profile">, unattended: boolean): ExecProfile {
  return unattended || grant.profile === "observe" ? "observe" : "operate";
}

function byteLength(s: string): number {
  return Buffer.byteLength(s);
}

/** The first `n` bytes of `s`, ending on a whole character. */
function takeBytes(s: string, n: number): string {
  const bytes = Buffer.from(s);
  if (bytes.length <= n) return s;
  let end = n;
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString();
}

/** What an event records of a command: `argv` and `cwd` together within the recorded cap, with `cut` set when something was left out. */
export function recordedCommand(argv: readonly string[], cwd: string | undefined): { argv: string[]; cwd?: string; cut: boolean } {
  const total = (cwd === undefined ? 0 : byteLength(cwd)) + argv.reduce((sum, a) => sum + byteLength(a), 0);
  if (total <= MAX_COMPUTER_EXEC_RECORDED_BYTES) return { argv: [...argv], ...(cwd === undefined ? {} : { cwd }), cut: false };
  let left = MAX_COMPUTER_EXEC_RECORDED_BYTES;
  let kept: string | undefined;
  if (cwd !== undefined) {
    kept = takeBytes(cwd, Math.floor(left / 4));
    left -= byteLength(kept);
  }
  const recorded: string[] = [];
  for (const arg of argv) {
    if (left <= 0) break;
    const part = takeBytes(arg, left);
    recorded.push(part);
    left -= byteLength(part);
  }
  return { argv: recorded, ...(kept === undefined ? {} : { cwd: kept }), cut: true };
}

/** A stream's last bytes as text, with a note of what was cut. */
export function tailOf(name: string, bytes: Buffer): string {
  if (bytes.length === 0) return `${name}: empty`;
  if (bytes.length <= RETURNED_TAIL_BYTES) return `${name} (${bytes.length} bytes):\n${bytes.toString("utf8")}`;
  let start = bytes.length - RETURNED_TAIL_BYTES;
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  return `${name} (the last ${bytes.length - start} of ${bytes.length} bytes; the first ${start} bytes are cut):\n${bytes.subarray(start).toString("utf8")}`;
}

/**
 * The bytes as UTF-8 text, or undefined when they are binary: invalid UTF-8, or holding a NUL. A window cut out of a
 * file may start inside a character (`fromMiddle`) or end inside one (`cutAtEnd`): up to three bytes of such a partial
 * character are left out rather than taken for binary. Returns the text and how many bytes were left out at each end.
 */
export function decodeWindow(bytes: Buffer, fromMiddle: boolean, cutAtEnd: boolean): { text: string; skipped: number; length: number } | undefined {
  let start = 0;
  if (fromMiddle) while (start < bytes.length && start < 3 && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  let end = bytes.length;
  if (cutAtEnd) {
    for (let back = 1; back <= 3 && end - back >= start; back++) {
      const b = bytes[end - back] as number;
      if ((b & 0xc0) === 0x80) continue;
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
      if (need > back) end -= back;
      break;
    }
  }
  const body = bytes.subarray(start, end);
  if (body.includes(0)) return undefined;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(body), skipped: start, length: body.length };
  } catch {
    return undefined;
  }
}

export interface ComputerExecToolOptions {
  access: Pick<ComputerAccess, "list" | "get" | "recordExec">;
  hub: Pick<JobHub, "connected" | "run" | "startLong" | "longStatus" | "cancelLong">;
  /** The bot whose run this is; Alfred itself is `alfred`. */
  botId: string;
  /** The run is a task's or a revision's: nobody watches it, so a job is sent under `observe` whatever the grant says. */
  unattended: boolean;
  /** The run's record id, for the event; a bare query has none. */
  runId?: string;
  /** The run's signal: a stop of the run cancels a job that is running. */
  signal?: AbortSignal;
  /** How long after a job's timeout the call gives up waiting for its exit; CANCEL_GRACE_MS when omitted. */
  cancelGraceMs?: number;
}

type Outcome = Pick<ComputerExecRecord, "exitCode" | "signal" | "error" | "stoppedBy" | "stdoutBytes" | "stderrBytes"> & { durationMs?: number };
const NOTHING = { exitCode: null, signal: null, stoppedBy: null, stdoutBytes: 0, stderrBytes: 0 } as const;

const argvSchema = z
  .array(z.string().max(8192).refine((a) => !a.includes("\0"), "must not hold NUL"))
  .min(1)
  .max(256)
  .refine((a) => a[0] !== "", "the program is empty");
const computerSchema = z.string().min(1).describe("The computer's name or id, from computer_list");
const pathSchema = z.string().min(1).max(4096).refine((p) => !p.includes("\0"), "must not hold NUL").describe("The file's path on the computer: absolute, or relative to the runner's working directory");

/** What the tools that send jobs share: the grant a call names, the recording of a call, and the sending of one job. */
export interface ComputerCalls {
  grants: () => Grant[];
  connectedName: (computerId: string) => string | undefined;
  displayName: (grant: Grant) => string;
  grantFor: (computer: string) => { grant: Grant } | { refusal: string };
  record: (grant: Grant, profile: ExecProfile, command: { argv: readonly string[]; cwd?: string }, started: number, kind: NonNullable<ComputerExecRecord["tool"]>, outcome: Outcome, extra?: Pick<ComputerExecRecord, "jobId" | "started" | "stdinBytes">) => void;
  runJob: (grant: Grant, profile: ExecProfile, kind: "exec" | "read" | "write", command: { argv: string[]; cwd?: string }, timeoutMs: number, callExtra: unknown, stdin?: Buffer) => Promise<{ result: JobResult } | { failure: string }>;
}

export function computerCalls({ access, hub, botId, runId, signal, cancelGraceMs = CANCEL_GRACE_MS }: ComputerExecToolOptions): ComputerCalls {
  const grants = () => access.list().filter((g) => g.botId === botId);
  const connectedName = (computerId: string) => hub.connected().find((c) => c.id === computerId)?.name;
  const displayName = (grant: Grant) => connectedName(grant.computerId) ?? grant.computerName;

  /** The grant a call names, read now, or the refusal text. Nothing has been sent when this refuses. */
  const grantFor = (computer: string): { grant: Grant } | { refusal: string } => {
    const mine = grants();
    if (mine.length === 0) return { refusal: "Refused: this bot has no computer grant (the owner may have withdrawn it). Nothing was sent." };
    const named = mine.filter((g) => g.computerId === computer || g.computerName === computer || connectedName(g.computerId) === computer);
    const exact = named.filter((g) => g.computerId === computer);
    const matches = exact.length ? exact : named;
    if (matches.length === 0) return { refusal: "Refused: this bot has no such computer. Call computer_list for the names. Nothing was sent." };
    if (matches.length > 1) return { refusal: "Refused: that name fits more than one computer; use its id from computer_list. Nothing was sent." };
    return { grant: matches[0] as Grant };
  };

  /** Appends one `computer.exec` event; a failure to write it never fails the call. */
  const record = (grant: Grant, profile: ExecProfile, command: { argv: readonly string[]; cwd?: string }, started: number, kind: NonNullable<ComputerExecRecord["tool"]>, outcome: Outcome, extra: Pick<ComputerExecRecord, "jobId" | "started" | "stdinBytes"> = {}) => {
    try {
      access.recordExec({
        botId,
        computerId: grant.computerId,
        computerName: displayName(grant),
        ...(runId === undefined ? {} : { runId }),
        ...recordedCommand(command.argv, command.cwd),
        profile,
        durationMs: Math.max(0, Math.round(Date.now() - started)),
        tool: kind,
        ...outcome,
        ...extra,
      });
    } catch (err) {
      log.error(`recording a computer call failed: ${describeError(err)}`);
    }
  };

  /**
   * Runs one job and waits, recording the call as `tool`. Returns the result, or the text of a failure (the computer is
   * offline, the job was lost, the call was stopped). A command past the channel's limits is refused with nothing sent
   * and nothing recorded.
   */
  const runJob = async (
    grant: Grant,
    profile: ExecProfile,
    kind: "exec" | "read" | "write",
    command: { argv: string[]; cwd?: string },
    timeoutMs: number,
    callExtra: unknown,
    stdin?: Buffer,
  ): Promise<{ result: JobResult } | { failure: string }> => {
    const started = Date.now();
    const extra = stdin === undefined ? {} : { stdinBytes: stdin.length };
    if (connectedName(grant.computerId) === undefined) {
      record(grant, profile, command, started, kind, { ...NOTHING, error: "offline" }, extra);
      return { failure: `Failed (offline): ${JSON.stringify(displayName(grant))} is not connected now. Nothing was queued; try again when it is.` };
    }
    // The tool gives up at the job's timeout plus the cancel grace; the hub then waits its own grace for the exit and rejects the job.
    const abort = AbortSignal.any([...[anySignal(signal, callSignal(callExtra))].filter((s): s is AbortSignal => s !== undefined), AbortSignal.timeout(timeoutMs + cancelGraceMs)]);
    try {
      const result = await hub.run(grant.computerId, { profile, argv: command.argv, ...(command.cwd === undefined ? {} : { cwd: command.cwd }), timeoutMs, outputCapBytes: OUTPUT_CAP_BYTES, ...(stdin === undefined ? {} : { stdin }) }, abort);
      record(grant, profile, command, started, kind, { exitCode: result.code, signal: result.signal, error: null, stoppedBy: result.stoppedBy, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length, durationMs: result.durationMs }, extra);
      return { result };
    } catch (err) {
      const stopped = err instanceof Error && err.name === "AbortError";
      if (!(err instanceof JobError) && !stopped) {
        // The hub refused the job before sending it (a command past the protocol's limits): nothing reached the computer.
        log.error(`computer_${kind} failed: ${describeError(err)}`);
        return { failure: "Refused: the command does not fit the channel's limits. Nothing was sent." };
      }
      const error = err instanceof JobError ? err.kind : "aborted";
      record(grant, profile, command, started, kind, { ...NOTHING, error }, extra);
      return { failure: `Failed (${error}): ${err instanceof Error ? err.message : "the call was stopped"}. The command may or may not have run.` };
    }
  };

  return { grants, connectedName, displayName, grantFor, record, runJob };
}

export function computerExecToolDefinitions(options: ComputerExecToolOptions) {
  const { hub, botId, unattended } = options;
  const calls = computerCalls(options);
  const { grants, connectedName, displayName, grantFor, record, runJob } = calls;

  const exitLine = (result: Pick<JobResult, "code" | "signal" | "stoppedBy" | "truncated" | "durationMs">) =>
    [result.code === null ? `signal ${result.signal}` : `exit code ${result.code}`, `stopped by: ${result.stoppedBy ?? "nothing"}`, `output truncated: ${result.truncated ? "yes" : "no"}`, `${result.durationMs} ms`].join(" | ");

  const list = tool(
    "computer_list",
    "List the computers the owner granted this bot: name, id, the profile commands run under in this run (observe: look only; operate: may also change the machine; an unattended run is always observe), and whether the computer is connected now. The other computer tools take the name or id.",
    {},
    async () => {
      const mine = grants();
      if (mine.length === 0) return fail("This bot has no computers: the owner has not granted it any.");
      const lines = mine.map((g) => {
        const name = connectedName(g.computerId);
        return `- ${JSON.stringify(name ?? g.computerName)} (${g.computerId}): ${jobProfile(g, unattended)}, ${name === undefined ? "not connected now" : "connected now"}`;
      });
      return ok([`${mine.length} computer${mine.length === 1 ? "" : "s"}:`, ...lines].join("\n"));
    },
  );

  const exec = tool(
    "computer_exec",
    `Run one command on one of this bot's computers (see computer_list): argv is the program and its arguments, run without a shell (use ["sh", "-c", "..."] when you need one). The call waits for the exit and returns the exit code, what stopped the job (timeout, cancel, output cap), whether output was cut, the duration, and the last ${RETURNED_TAIL_BYTES / 1024} KiB of stdout and stderr. timeoutSec defaults to ${DEFAULT_TIMEOUT_SEC} and is at most ${MAX_TIMEOUT_SEC}; for a longer job use computer_start. The command runs under the profile of the owner's grant (an unattended run is always observe), and the runner may refuse a profile it cannot enforce (exit 126). A Mac runs commands in a Linux container, and ["@host"] lists the read-only operations it offers on itself. A computer that is not connected fails at once. Every call is recorded with its command but not its output.`,
    {
      computer: computerSchema,
      argv: argvSchema.describe("The program and its arguments"),
      cwd: z.string().min(1).max(4096).optional().describe("The working directory on the computer"),
      timeoutSec: z.int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`Wall time in seconds, default ${DEFAULT_TIMEOUT_SEC}, at most ${MAX_TIMEOUT_SEC}`),
    },
    async ({ computer, argv, cwd, timeoutSec }, extra) => {
      // The grant is read now, never kept from the start of the run.
      const found = grantFor(computer);
      if ("refusal" in found) return fail(found.refusal);
      const profile = jobProfile(found.grant, unattended);
      const done = await runJob(found.grant, profile, "exec", { argv, ...(cwd === undefined ? {} : { cwd }) }, (timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000, extra);
      if ("failure" in done) return fail(done.failure);
      const { result } = done;
      return ok([exitLine(result), tailOf("stdout", result.stdout), tailOf("stderr", result.stderr)].join("\n"));
    },
  );

  const read = tool(
    "computer_read",
    `Read a file on one of this bot's computers (see computer_list), as a command under the run's profile. Returns up to maxBytes (default ${READ_DEFAULT_BYTES}, at most ${READ_MAX_BYTES}) from offset (default 0), and the file's total size. Content that is not valid UTF-8 is reported as "binary, N bytes" without the bytes. A path is a file name, whatever it looks like.`,
    {
      computer: computerSchema,
      path: pathSchema,
      offset: z.int().min(0).max(Number.MAX_SAFE_INTEGER - READ_MAX_BYTES).optional().describe("The first byte to read, default 0"),
      maxBytes: z.int().min(1).max(READ_MAX_BYTES).optional().describe(`How many bytes to read, default ${READ_DEFAULT_BYTES}, at most ${READ_MAX_BYTES}`),
    },
    async ({ computer, path: file, offset = 0, maxBytes = READ_DEFAULT_BYTES }, extra) => {
      const found = grantFor(computer);
      if ("refusal" in found) return fail(found.refusal);
      const profile = jobProfile(found.grant, unattended);
      const done = await runJob(found.grant, profile, "read", { argv: readArgv(file, offset, maxBytes) }, FILE_CALL_TIMEOUT_MS, extra);
      if ("failure" in done) return fail(done.failure);
      const { result } = done;
      if (result.code !== 0 || result.stoppedBy !== null) return fail([`Could not read ${JSON.stringify(file)}: ${exitLine(result)}`, tailOf("stderr", result.stderr)].join("\n"));
      const newline = result.stdout.indexOf(10);
      const size = newline < 0 ? Number.NaN : Number.parseInt(result.stdout.subarray(0, newline).toString("ascii").trim(), 10);
      const body = newline < 0 ? Buffer.alloc(0) : result.stdout.subarray(newline + 1);
      const total = Number.isSafeInteger(size) ? `${size} bytes in the file` : "the file's size is not known";
      if (body.length === 0) return ok(`${JSON.stringify(file)}: ${total}; nothing at offset ${offset}.`);
      const text = decodeWindow(body, offset > 0, body.length >= maxBytes);
      if (!text) return ok(`${JSON.stringify(file)}: ${total}; binary, ${body.length} bytes (not shown).`);
      const from = offset + text.skipped;
      return ok(`${JSON.stringify(file)}: ${total}; bytes ${from} to ${from + text.length}:\n${text.text}`);
    },
  );

  const write = tool(
    "computer_write",
    `Write a file on one of this bot's computers (see computer_list), as a command under the run's profile: content (at most ${WRITE_MAX_BYTES / 1024 / 1024} MiB) replaces the file, or is added to its end with append. Needs the operate profile: it is refused for an observe grant and in every unattended run, before anything is sent. The runner may still refuse it (exit 126). The call is recorded with the content's size, not the content. A path is a file name, whatever it looks like.`,
    {
      computer: computerSchema,
      path: pathSchema,
      content: z.string().describe("The file's new content, as UTF-8 text"),
      append: z.boolean().optional().describe("Add to the end of the file instead of replacing it"),
    },
    async ({ computer, path: file, content, append }, extra) => {
      const found = grantFor(computer);
      if ("refusal" in found) return fail(found.refusal);
      const profile = jobProfile(found.grant, unattended);
      if (profile !== "operate") {
        return fail(`Refused: computer_write needs the operate profile and this run's is observe (${unattended ? "an unattended run is always observe" : "the owner's grant is observe"}). Nothing was sent.`);
      }
      const bytes = Buffer.from(content, "utf8");
      if (bytes.length > WRITE_MAX_BYTES) return fail(`Refused: the content is ${bytes.length} bytes and a write takes at most ${WRITE_MAX_BYTES}. Nothing was sent.`);
      const done = await runJob(found.grant, profile, "write", { argv: writeArgv(file, append === true) }, FILE_CALL_TIMEOUT_MS, extra, bytes);
      if ("failure" in done) return fail(done.failure);
      const { result } = done;
      if (result.code !== 0 || result.stoppedBy !== null) return fail([`Could not write ${JSON.stringify(file)}: ${exitLine(result)}`, tailOf("stderr", result.stderr)].join("\n"));
      return ok(`${append === true ? "Appended" : "Wrote"} ${bytes.length} bytes ${append === true ? "to" : "as"} ${JSON.stringify(file)}.`);
    },
  );

  const start = tool(
    "computer_start",
    `Start a job on one of this bot's computers (see computer_list) that may run longer than one call, and return its job id at once. argv is the program and its arguments, run without a shell. timeoutSec defaults to ${DEFAULT_LONG_TIMEOUT_SEC} and is at most ${MAX_LONG_TIMEOUT_SEC}. The job belongs to this bot, not to this run: it goes on after the run ends, until it exits, times out, is cancelled, or Alfred restarts (nothing survives a restart). Any later run of this bot reads it with computer_status and stops it with computer_cancel. At most ${MAX_LIVE_LONG_JOBS} jobs run at once per bot. The profile is the same as computer_exec's. The start and the end of the job are recorded, with its command but not its output.`,
    {
      computer: computerSchema,
      argv: argvSchema.describe("The program and its arguments"),
      cwd: z.string().min(1).max(4096).optional().describe("The working directory on the computer"),
      timeoutSec: z.int().min(1).max(MAX_LONG_TIMEOUT_SEC).optional().describe(`Wall time in seconds, default ${DEFAULT_LONG_TIMEOUT_SEC}, at most ${MAX_LONG_TIMEOUT_SEC}`),
    },
    async ({ computer, argv, cwd, timeoutSec }) => {
      const found = grantFor(computer);
      if ("refusal" in found) return fail(found.refusal);
      const { grant } = found;
      const profile = jobProfile(grant, unattended);
      const command = { argv, ...(cwd === undefined ? {} : { cwd }) };
      const started = Date.now();
      if (connectedName(grant.computerId) === undefined) {
        record(grant, profile, command, started, "job", { ...NOTHING, error: "offline" });
        return fail(`Failed (offline): ${JSON.stringify(displayName(grant))} is not connected now. Nothing was queued; try again when it is.`);
      }
      let jobId: string;
      try {
        // The job is the bot's, not this run's signal: nothing here is passed on to stop it.
        ({ jobId } = hub.startLong(
          grant.computerId,
          botId,
          { profile, argv, ...(cwd === undefined ? {} : { cwd }), timeoutMs: (timeoutSec ?? DEFAULT_LONG_TIMEOUT_SEC) * 1000, outputCapBytes: LONG_JOB_OUTPUT_CAP_BYTES },
          (endedId: string, outcome: LongOutcome) => {
            record(grant, profile, command, Date.now() - outcome.durationMs, "job", { exitCode: outcome.exit?.code ?? null, signal: outcome.exit?.signal ?? null, error: outcome.error ?? null, stoppedBy: outcome.exit?.stoppedBy ?? null, stdoutBytes: outcome.stdoutBytes, stderrBytes: outcome.stderrBytes, durationMs: outcome.durationMs }, { jobId: endedId });
          },
        ));
      } catch (err) {
        if (err instanceof LongJobLimitError) return fail(`Refused: ${err.message}. Cancel one with computer_cancel or wait for one to end. Nothing was sent.`);
        if (err instanceof JobError) {
          record(grant, profile, command, started, "job", { ...NOTHING, error: err.kind });
          return fail(`Failed (${err.kind}): ${err.message}. Nothing was queued.`);
        }
        log.error(`computer_start failed: ${describeError(err)}`);
        return fail("Refused: the command does not fit the channel's limits. Nothing was sent.");
      }
      record(grant, profile, command, started, "job", { ...NOTHING, error: null, durationMs: 0 }, { jobId, started: true });
      return ok(`Started job ${jobId} on ${JSON.stringify(displayName(grant))} under ${profile}. It keeps running after this run; read it with computer_status and stop it with computer_cancel.`);
    },
  );

  const status = tool(
    "computer_status",
    `Read a job this bot started with computer_start: whether it is running or ended, how it ended (exit code or signal, what stopped it, or the failure), its duration, and the last ${RETURNED_TAIL_BYTES / 1024} KiB of each stream so far. An ended job can be read for an hour. Only the bot that started a job can read it.`,
    { jobId: z.string().min(1).max(64).describe("The job id computer_start returned") },
    async ({ jobId }) => {
      const job = hub.longStatus(jobId, botId);
      if (!job) return fail("No such job: it is unknown, ended more than an hour ago, was lost when Alfred restarted, or is not this bot's.");
      // Output of a computer the bot no longer has is not read back to it.
      const grant = grants().find((g) => g.computerId === job.computerId);
      if (!grant) return fail("Refused: this bot has no computer grant for this job's computer now (the owner may have withdrawn it). The job is unchanged.");
      const head =
        job.state === "running"
          ? `job ${jobId}: running${job.cancelRequested ? " (cancel requested)" : ""} | ${job.durationMs} ms so far`
          : `job ${jobId}: ended | ${job.exit ? exitLine({ ...job.exit, durationMs: job.durationMs }) : `failed (${job.error}) | ${job.durationMs} ms`}`;
      const cut = job.cutBytes > 0 ? [`The first ${job.cutBytes} bytes of output were dropped to stay within ${LONG_JOB_OUTPUT_KEEP_BYTES / 1024 / 1024} MiB.`] : [];
      return ok([head, ...cut, tailOf("stdout", job.stdout), tailOf("stderr", job.stderr)].join("\n"));
    },
  );

  const cancel = tool(
    "computer_cancel",
    "Stop a job this bot started with computer_start. The runner is asked to stop it; read its end with computer_status, which then shows stopped by: cancel. Only the bot that started a job can cancel it.",
    { jobId: z.string().min(1).max(64).describe("The job id computer_start returned") },
    async ({ jobId }) => {
      const answer = hub.cancelLong(jobId, botId);
      if (answer === "unknown") return fail("No such job: it is unknown, ended more than an hour ago, was lost when Alfred restarted, or is not this bot's.");
      if (answer === "ended") return ok(`Job ${jobId} has already ended; computer_status shows how.`);
      return ok(`Asked the runner to stop job ${jobId}. It ends when the runner reports its exit; read it with computer_status.`);
    },
  );

  return [list, exec, read, write, start, status, cancel, computerBrowseToolDefinition(calls)];
}
