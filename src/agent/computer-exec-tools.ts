// A bot's tools for the computers the owner granted it (docs/computers.md, "The tools"): computer_list names them and
// computer_exec runs a command on one through the job hub. A bot is offered them when it has at least one grant, with no
// entry in its `tools` (the owner's tap on the grant card was the consent); a subagent's call is denied (subagents.ts).
// Everything is read again at each call: a grant withdrawn mid-run fails the next call before it reaches the runner.
//
// The profile a job is sent under is the grant's, lowered to `observe` in every unattended run (jobProfile): a scheduled
// task, a watcher's or a webhook's run (all runs of a task) and a revision run never get `operate`, whatever the grant says.
// The runner refuses a profile it cannot enforce (runner/jobs.ts), so a call does nothing on a real machine until an
// enforcing executor exists.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { MAX_COMPUTER_EXEC_RECORDED_BYTES } from "../api/schema.ts";
import type { ComputerExecRecord } from "../api/schema.ts";
import type { ComputerAccess, Grant } from "../computers/access.ts";
import type { JobHub } from "../computers/hub.ts";
import { JobError } from "../computers/hub.ts";
import { CANCEL_GRACE_MS } from "../computers/protocol.ts";
import type { ExecProfile } from "../computers/protocol.ts";
import { describeError, log } from "../log.ts";
import { anySignal, callSignal, fail, ok } from "./tools.ts";

export const COMPUTER_EXEC_TOOL_NAMES = ["mcp__alfred__computer_list", "mcp__alfred__computer_exec"];

/** The wall time of a call that names none, and the longest one may name. */
export const DEFAULT_TIMEOUT_SEC = 120;
export const MAX_TIMEOUT_SEC = 30 * 60;
/** The most stdout and stderr together a job keeps and sends. */
export const OUTPUT_CAP_BYTES = 1024 * 1024;
/** What a result returns of each stream: its last bytes. */
export const RETURNED_TAIL_BYTES = 32 * 1024;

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

export interface ComputerExecToolOptions {
  access: Pick<ComputerAccess, "list" | "get" | "recordExec">;
  hub: Pick<JobHub, "connected" | "run">;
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

export function computerExecToolDefinitions({ access, hub, botId, unattended, runId, signal, cancelGraceMs = CANCEL_GRACE_MS }: ComputerExecToolOptions) {
  const grants = () => access.list().filter((g) => g.botId === botId);
  const connectedName = (computerId: string) => hub.connected().find((c) => c.id === computerId)?.name;

  const list = tool(
    "computer_list",
    "List the computers the owner granted this bot: name, id, the profile commands run under in this run (observe: look only; operate: may also change the machine; an unattended run is always observe), and whether the computer is connected now. computer_exec takes the name or id.",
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
    `Run one command on one of this bot's computers (see computer_list): argv is the program and its arguments, run without a shell (use ["sh", "-c", "..."] when you need one). The call waits for the exit and returns the exit code, what stopped the job (timeout, cancel, output cap), whether output was cut, the duration, and the last ${RETURNED_TAIL_BYTES / 1024} KiB of stdout and stderr. timeoutSec defaults to ${DEFAULT_TIMEOUT_SEC} and is at most ${MAX_TIMEOUT_SEC}. The command runs under the profile of the owner's grant (an unattended run is always observe), and the runner may refuse a profile it cannot enforce (exit 126). A computer that is not connected fails at once. Every call is recorded with its command but not its output.`,
    {
      computer: z.string().min(1).describe("The computer's name or id, from computer_list"),
      argv: z
        .array(z.string().max(8192).refine((a) => !a.includes("\0"), "must not hold NUL"))
        .min(1)
        .max(256)
        .refine((a) => a[0] !== "", "the program is empty")
        .describe("The program and its arguments"),
      cwd: z.string().min(1).max(4096).optional().describe("The working directory on the computer"),
      timeoutSec: z.int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`Wall time in seconds, default ${DEFAULT_TIMEOUT_SEC}, at most ${MAX_TIMEOUT_SEC}`),
    },
    async ({ computer, argv, cwd, timeoutSec }, extra) => {
      // The grant is read now, never kept from the start of the run.
      const mine = grants();
      if (mine.length === 0) return fail("Refused: this bot has no computer grant (the owner may have withdrawn it). Nothing was sent.");
      const named = mine.filter((g) => g.computerId === computer || g.computerName === computer || connectedName(g.computerId) === computer);
      const exact = named.filter((g) => g.computerId === computer);
      const matches = exact.length ? exact : named;
      if (matches.length === 0) return fail("Refused: this bot has no such computer. Call computer_list for the names. Nothing was sent.");
      if (matches.length > 1) return fail("Refused: that name fits more than one computer; use its id from computer_list. Nothing was sent.");
      const grant = matches[0] as Grant;
      const profile = jobProfile(grant, unattended);
      const started = Date.now();
      const timeoutMs = (timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
      const name = connectedName(grant.computerId) ?? grant.computerName;

      const record = (outcome: Pick<ComputerExecRecord, "exitCode" | "signal" | "error" | "stoppedBy" | "stdoutBytes" | "stderrBytes"> & { durationMs?: number }) => {
        const command = recordedCommand(argv, cwd);
        try {
          access.recordExec({
            botId,
            computerId: grant.computerId,
            computerName: name,
            ...(runId === undefined ? {} : { runId }),
            ...command,
            profile,
            durationMs: Math.max(0, Math.round(Date.now() - started)),
            ...outcome,
          });
        } catch (err) {
          log.error(`recording a computer call failed: ${describeError(err)}`);
        }
      };
      const nothing = { exitCode: null, signal: null, stoppedBy: null, stdoutBytes: 0, stderrBytes: 0 } as const;

      if (connectedName(grant.computerId) === undefined) {
        record({ ...nothing, error: "offline" });
        return fail(`Failed (offline): ${JSON.stringify(name)} is not connected now. Nothing was queued; try again when it is.`);
      }

      // The tool gives up at the job's timeout plus the cancel grace; the hub then waits its own grace for the exit and rejects the job.
      const abort = AbortSignal.any([...[anySignal(signal, callSignal(extra))].filter((s): s is AbortSignal => s !== undefined), AbortSignal.timeout(timeoutMs + cancelGraceMs)]);
      try {
        const result = await hub.run(grant.computerId, { profile, argv, ...(cwd === undefined ? {} : { cwd }), timeoutMs, outputCapBytes: OUTPUT_CAP_BYTES }, abort);
        record({ exitCode: result.code, signal: result.signal, error: null, stoppedBy: result.stoppedBy, stdoutBytes: result.stdout.length, stderrBytes: result.stderr.length, durationMs: result.durationMs });
        const head = [
          result.code === null ? `signal ${result.signal}` : `exit code ${result.code}`,
          `stopped by: ${result.stoppedBy ?? "nothing"}`,
          `output truncated: ${result.truncated ? "yes" : "no"}`,
          `${result.durationMs} ms`,
        ].join(" | ");
        return ok([head, tailOf("stdout", result.stdout), tailOf("stderr", result.stderr)].join("\n"));
      } catch (err) {
        const stopped = err instanceof Error && err.name === "AbortError";
        if (!(err instanceof JobError) && !stopped) {
          // The hub refused the job before sending it (a command past the protocol's limits): nothing reached the computer.
          log.error(`computer_exec failed: ${describeError(err)}`);
          return fail("Refused: the command does not fit the channel's limits. Nothing was sent.");
        }
        const error = err instanceof JobError ? err.kind : "aborted";
        record({ ...nothing, error });
        return fail(`Failed (${error}): ${err instanceof Error ? err.message : "the call was stopped"}. The command may or may not have run.`);
      }
    },
  );

  return [list, exec];
}
