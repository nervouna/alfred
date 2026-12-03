// The computer channel's messages, as docs/computers.md describes them. A
// computer's runner holds `GET /runner/stream` open and Alfred writes the down
// messages to it, one JSON object per line; the runner POSTs batches of up
// events to `/runner/results`. The JSON files in fixtures/runner/ are the
// examples of both directions; the runner parses them without zod.

import { z } from "zod";

/** The longest POST body of `/runner/results` that the workbench and Alfred accept. */
export const MAX_RESULTS_BYTES = 1024 * 1024;
/** Alfred writes a `ping` to an idle stream this often. */
export const KEEP_ALIVE_MS = 15_000;
/** A job whose stream dropped stays pending this long; it rejects as lost after. */
export const RECONNECT_WINDOW_MS = 60_000;
/** After `cancel`, a job gets this long to report its exit; then it rejects. */
export const CANCEL_GRACE_MS = 10_000;

/** The longest wall time a job may ask for (a long job's; `computer_exec` asks for less). */
export const MAX_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** The most a job's `stdin` holds, decoded. */
export const MAX_STDIN_BYTES = 1024 * 1024;
/** The largest output cap a job may ask for, stdout and stderr together. */
export const MAX_OUTPUT_CAP_BYTES = 16 * 1024 * 1024;
const MAX_ARGV_ITEMS = 256;
/** The longest one argument of a job may be, in UTF-16 units. */
export const MAX_ARG_CHARS = 8192;
const MAX_CWD_CHARS = 4096;
const MAX_EVENTS_PER_BATCH = 1000;
const MAX_REPORTED_JOBS = 1000;

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const noNul = (s: string) => !s.includes("\0");
const Base64 = z.string().regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
/** The bytes a well-formed base64 string decodes to. */
const decodedBytes = (s: string) => (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
// The length check comes first: nothing longer than the cap's own encoding goes through the pattern.
const Stdin = z
  .string()
  .max(Math.ceil(MAX_STDIN_BYTES / 3) * 4)
  .pipe(Base64)
  .refine((s) => decodedBytes(s) <= MAX_STDIN_BYTES, { message: "stdin is over 1 MiB decoded" });

// --- Down: Alfred to the runner ---------------------------------------------

export const HelloSchema = z.strictObject({ type: z.literal("hello"), streamId: Id, keepAliveMs: z.number().int().min(1) });

/** What a job may do: look at the machine, or also change it. A grant's `none` is no job at all. */
export const EXEC_PROFILES = ["observe", "operate"] as const;
export type ExecProfile = (typeof EXEC_PROFILES)[number];

export const ExecSchema = z.strictObject({
  type: z.literal("exec"),
  jobId: Id,
  profile: z.enum(EXEC_PROFILES),
  argv: z
    .array(z.string().max(MAX_ARG_CHARS).refine(noNul))
    .min(1)
    .max(MAX_ARGV_ITEMS)
    .refine((a) => a[0] !== "", { message: "the program is empty" }),
  cwd: z.string().min(1).max(MAX_CWD_CHARS).refine(noNul).optional(),
  /** Base64, at most 1 MiB decoded: written to the process's standard input, which is then closed. Without it standard input is empty. */
  stdin: Stdin.optional(),
  timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS),
  outputCapBytes: z.number().int().min(1).max(MAX_OUTPUT_CAP_BYTES),
});

export const CancelSchema = z.strictObject({ type: z.literal("cancel"), jobId: Id });
export const PingSchema = z.strictObject({ type: z.literal("ping") });

export const DownMessageSchema = z.discriminatedUnion("type", [HelloSchema, ExecSchema, CancelSchema, PingSchema]);

export type Exec = z.infer<typeof ExecSchema>;
export type DownMessage = z.infer<typeof DownMessageSchema>;

// --- Up: the runner to Alfred -----------------------------------------------

export const STOPPED_BY = ["timeout", "cancel", "output-cap"] as const;
export type StoppedBy = (typeof STOPPED_BY)[number];

export const ReportSchema = z.strictObject({ type: z.literal("report"), jobIds: z.array(Id).max(MAX_REPORTED_JOBS) });

export const OutputSchema = z.strictObject({ type: z.literal("output"), jobId: Id, stream: z.enum(["stdout", "stderr"]), data: Base64 });

export const ExitSchema = z
  .strictObject({
    type: z.literal("exit"),
    jobId: Id,
    /** The exit code; null when a signal ended the process. */
    code: z.number().int().nullable(),
    /** The signal's name (`SIGKILL`); null when the process exited by itself. */
    signal: z.string().regex(/^SIG[A-Z0-9]{1,16}$/).nullable(),
    durationMs: z.number().int().min(0),
    /** The runner dropped output past the cap. */
    truncated: z.boolean(),
    /** What stopped the job, or null when it ended on its own. */
    stoppedBy: z.enum(STOPPED_BY).nullable(),
  })
  .refine((e) => (e.code === null) !== (e.signal === null), { message: "exactly one of code and signal is set" });

export const UpEventSchema = z.union([ReportSchema, OutputSchema, ExitSchema]);

export const BatchSchema = z.strictObject({
  bootId: Id,
  /** Starts at 1 for each boot id and grows by one per batch. */
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  events: z.array(UpEventSchema).min(1).max(MAX_EVENTS_PER_BATCH),
});

export type UpEvent = z.infer<typeof UpEventSchema>;
export type Batch = z.infer<typeof BatchSchema>;
