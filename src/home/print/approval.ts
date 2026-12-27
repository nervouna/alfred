import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { unsafeCharacter } from "../../agent/external-confirm.ts";
import { checkToolInput, resolveInside } from "../../agent/guard.ts";
import { looksLikeSecret } from "../../agent/memory.ts";
import { writeScope } from "../../agent/subagents.ts";
import { DEFAULT_BOT_ID, RunStopSchema } from "../../api/schema.ts";
import type { renderPdf } from "../../pdf.ts";
import { allowedRead, currentRun, Id, plain, type OperationRun } from "../operations/policy.ts";
import type { TurnHome } from "../turn/index.ts";
import { absent, digest, directory, readOrdinary, requirePrint } from "./files.ts";

const Request = z.strictObject({
  operationId: Id,
  source: z.string().regex(/^notes\/[a-z0-9][a-z0-9-]{0,63}\.md$/).refine(name => name !== "notes/alfred.md"),
  output: z.string().regex(/^reports\/[a-z0-9][a-z0-9-]{0,63}\.pdf$/),
});

export type PrintApproval = Readonly<z.infer<typeof Request> & {
  runId: string;
  deviceId: string;
  authority: string;
  identity: string;
  bytes: number;
  sha256: string;
  issuedAt: number;
  expiresAt: number;
}>;

export interface PrintHost extends Pick<TurnHome, "authorizeApp" | "containsCredential"> {
  root: string;
  now(): number;
  current(): { deviceId: string; revision: number; run: OperationRun } | undefined;
  approved(): PrintApproval | undefined;
  render?: typeof renderPdf;
}

function select(host: PrintHost, value: unknown, issuedAt: number, approved?: PrintApproval, signal?: AbortSignal) {
  requirePrint(plain(value) && Number.isSafeInteger(issuedAt) && issuedAt >= 0);
  const request = Request.parse(value);
  const { source, output } = request;
  const live = host.current();
  const run = currentRun(() => live?.run);
  requirePrint(live && run?.principal === "owner" && run.actor === "main" && run.attended && run.botId === DEFAULT_BOT_ID);
  requirePrint(RunStopSchema.shape.runId.safeParse(run.runId).success);
  const { revision, deviceId } = live;
  requirePrint(Number.isSafeInteger(revision) && revision > 0 && Id.safeParse(deviceId).success && host.authorizeApp(deviceId) === true);
  const render = "mcp__alfred__render_pdf";
  requirePrint(run.tools.includes(render) && run.tools.includes("mcp__alfred__deliver"));
  const workspace = join(host.root, "workspace");
  const roots = [host.root, workspace, join(workspace, "notes"), join(workspace, "reports")].map(directory);
  const binding = {
    ...request, runId: run.runId, deviceId, authority: digest(JSON.stringify({ run, revision, root: host.root, roots })),
    issuedAt, expiresAt: issuedAt + 600_000,
  };
  if (approved) {
    const { identity, bytes, sha256, ...expected } = approved;
    requirePrint(isDeepStrictEqual(binding, expected));
    requirePrint(typeof identity === "string" && typeof sha256 === "string" && Number.isSafeInteger(bytes));
    const now = host.now();
    requirePrint(Number.isSafeInteger(now) && issuedAt <= now && now < binding.expiresAt);
  } else {
    requirePrint(absent(join(workspace, output)));
    for (const name of ["state", "print.intent", "print.receipt"]) requirePrint(absent(join(host.root, name)));
  }
  requirePrint(allowedRead(workspace, run, { name: "Read", input: { file_path: source } }));
  requirePrint(!checkToolInput(workspace, render, { source, output }, writeScope({})));
  requirePrint(resolveInside(workspace, source) === join(workspace, source));
  requirePrint(resolveInside(workspace, output) === join(workspace, output));
  signal?.throwIfAborted();
  const input = readOrdinary(join(workspace, source), 4096, { expected: approved });
  requirePrint(isUtf8(input.data));
  const text = input.data.toString("utf8");
  const reviewed = text + "\n" + JSON.stringify(request);
  requirePrint(text.trim() && !unsafeCharacter(text) && !looksLikeSecret(reviewed) && !/\bBearer\s+\S+/i.test(text));
  requirePrint(host.containsCredential(reviewed) === false);
  const approval: PrintApproval = { ...binding, identity: input.identity, bytes: input.bytes, sha256: input.sha256 };
  return { text, approval };
}

export function reviewNote(host: PrintHost, value: unknown) {
  try {
    if (host.approved() !== undefined) return;
    return select(host, value, host.now());
  } catch {
    return;
  }
}

export function authorized(host: PrintHost, value: unknown, signal: AbortSignal, original?: PrintApproval) {
  signal.throwIfAborted();
  const approved = host.approved();
  requirePrint(approved && plain(approved));
  if (original) requirePrint(isDeepStrictEqual(original, approved));
  const selection = select(host, value, approved.issuedAt, approved, signal);
  requirePrint(isDeepStrictEqual(selection.approval, approved));
  signal.throwIfAborted();
  return selection;
}
