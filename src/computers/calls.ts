import { anySignal, callSignal } from "../agent/tool-signals.ts";
import { MAX_COMPUTER_EXEC_RECORDED_BYTES, type ComputerExecRecord } from "../api/schema.ts";
import { describeError, log } from "../log.ts";
import type { ComputerAccess, Grant } from "./access.ts";
import { JobError, type JobHub, type JobResult } from "./hub.ts";
import { CANCEL_GRACE_MS, type ExecProfile } from "./protocol.ts";

/** The most stdout and stderr together a job keeps and sends. */
export const OUTPUT_CAP_BYTES = 1024 * 1024;
export const WRITE_SCRIPT = 'cat > "$1"';
export const APPEND_SCRIPT = 'cat >> "$1"';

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
export const NOTHING = { exitCode: null, signal: null, stoppedBy: null, stdoutBytes: 0, stderrBytes: 0 } as const;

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
