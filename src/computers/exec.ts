import { z } from "zod";

import { fail, ok } from "../agent/tool-results.ts";
import { type ComputerCalls, jobProfile } from "./calls.ts";
import type { JobResult } from "./hub.ts";

/** The wall time of a call that names none, and the longest one may name. */
export const DEFAULT_TIMEOUT_SEC = 120;
export const MAX_TIMEOUT_SEC = 30 * 60;
/** What a result returns of each stream: its last bytes. */
export const RETURNED_TAIL_BYTES = 32 * 1024;

/** A stream's last bytes as text, with a note of what was cut. */
export function tailOf(name: string, bytes: Buffer): string {
  if (bytes.length === 0) return `${name}: empty`;
  if (bytes.length <= RETURNED_TAIL_BYTES) return `${name} (${bytes.length} bytes):\n${bytes.toString("utf8")}`;
  let start = bytes.length - RETURNED_TAIL_BYTES;
  while (start < bytes.length && ((bytes[start] as number) & 0xc0) === 0x80) start++;
  return `${name} (the last ${bytes.length - start} of ${bytes.length} bytes; the first ${start} bytes are cut):\n${bytes.subarray(start).toString("utf8")}`;
}

export const exitLine = (result: Pick<JobResult, "code" | "signal" | "stoppedBy" | "truncated" | "durationMs">) =>
  [result.code === null ? `signal ${result.signal}` : `exit code ${result.code}`, `stopped by: ${result.stoppedBy ?? "nothing"}`, `output truncated: ${result.truncated ? "yes" : "no"}`, `${result.durationMs} ms`].join(" | ");

export const argvSchema = z
  .array(z.string().max(8192).refine((a) => !a.includes("\0"), "must not hold NUL"))
  .min(1)
  .max(256)
  .refine((a) => a[0] !== "", "the program is empty");
export const computerSchema = z.string().min(1).describe("The computer's name or id, from computer_list");
const execSchema = z.object({
  computer: computerSchema,
  argv: argvSchema.describe("The program and its arguments"),
  cwd: z.string().min(1).max(4096).optional().describe("The working directory on the computer"),
  timeoutSec: z.int().min(1).max(MAX_TIMEOUT_SEC).optional().describe(`Wall time in seconds, default ${DEFAULT_TIMEOUT_SEC}, at most ${MAX_TIMEOUT_SEC}`),
});
type ExecInput = z.infer<typeof execSchema>;

export function execOperation({ grantFor, runJob }: Pick<ComputerCalls, "grantFor" | "runJob">, unattended: boolean) {
  return {
    name: "computer_exec",
    description: `Run one command on one of this bot's computers (see computer_list): argv is the program and its arguments, run without a shell (use ["sh", "-c", "..."] when you need one). The call waits for the exit and returns the exit code, what stopped the job (timeout, cancel, output cap), whether output was cut, the duration, and the last ${RETURNED_TAIL_BYTES / 1024} KiB of stdout and stderr. timeoutSec defaults to ${DEFAULT_TIMEOUT_SEC} and is at most ${MAX_TIMEOUT_SEC}; for a longer job use computer_start. The command runs under the profile of the owner's grant (an unattended run is always observe), and the runner may refuse a profile it cannot enforce (exit 126). A Mac runs commands in a Linux container, and ["@host"] lists the read-only operations it offers on itself. A computer that is not connected fails at once. Every call is recorded with its command but not its output.`,
    inputSchema: execSchema.shape,
    async handler({ computer, argv, cwd, timeoutSec }: ExecInput, extra: unknown) {
      // The grant is read now, never kept from the start of the run.
      const found = grantFor(computer);
      if ("refusal" in found) return fail(found.refusal);
      const profile = jobProfile(found.grant, unattended);
      const done = await runJob(found.grant, profile, "exec", { argv, ...(cwd === undefined ? {} : { cwd }) }, (timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000, extra);
      if ("failure" in done) return fail(done.failure);
      const { result } = done;
      return ok([exitLine(result), tailOf("stdout", result.stdout), tailOf("stderr", result.stderr)].join("\n"));
    },
  };
}
