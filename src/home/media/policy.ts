import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";

import { underMediaOrigin } from "../../agent/external.ts";
import { CARD_MAX_CHARS, checkCall, unsafeCharacter } from "../../agent/external-confirm.ts";
import { ASPECT_RATIOS, batchFiles, MAX_IMAGES_PER_CALL } from "../../agent/image.ts";
import type { QuestionOutcome } from "../../agent/questions.ts";
import type { Question } from "../../api/schema.ts";
import { authority } from "../external/policy.ts";
import { AssignmentSchema } from "../models/history.ts";
import { Id, plain, type OperationRun } from "../operations/policy.ts";

export const origin = "https://media.invalid/fixtures/";
export const account = "external:media";
export const image = "mcp__alfred__generate_image";
const save = "mcp__alfred__save_media";
const prompt = z.string().max(CARD_MAX_CHARS * 2).refine(text =>
  text.trim().length > 0 && !unsafeCharacter(text) && !/[\t\p{Default_Ignorable_Code_Point}\p{Co}\p{Cn}\u2800\ufffd]/u.test(text));
const imageInput = z.strictObject({
  prompt,
  aspect_ratio: z.enum(ASPECT_RATIOS),
  n: z.int().min(1).max(MAX_IMAGES_PER_CALL),
  output: z.string().regex(/^images\/[a-z0-9-]{1,64}\/image\.jpg$/),
});
const saveInput = z.strictObject({
  source: z.string().regex(/^[a-z0-9-]{1,64}$/),
  output: z.string().regex(/^(audio|video)\/[a-z0-9-]{1,64}\/clip\.(mp3|mp4)$/),
});
const callSchema = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal(image), input: imageInput }),
  z.strictObject({ name: z.literal(save), input: saveInput }),
]);
const identity = z.strictObject({ operationId: Id, assignment: AssignmentSchema.strict() });
const operationSchema = identity.extend({ signal: z.instanceof(AbortSignal) });
const grantSchema = identity.extend({
  revision: z.int().positive(),
  destination: z.enum(["synthetic-image", "synthetic-audio", "synthetic-video"]),
  maxMicros: z.int().positive(),
  runCapMicros: z.int().positive(),
  call: callSchema,
  url: z.string().max(512).optional(),
});

export type MediaOperation = z.infer<typeof operationSchema>;
export type MediaGrant = z.infer<typeof grantSchema>;
export type ImageInput = z.infer<typeof imageInput>;

export interface Access {
  workspace: string;
  admitted: MediaGrant;
  current(): { grant: MediaGrant; run: OperationRun } | undefined;
  now(): Date;
  ask?(operationId: string, card: Question, signal: AbortSignal): Promise<{ operationId: string; outcome: QuestionOutcome }>;
}

export function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function matchesDestination({ call, destination, url }: MediaGrant) {
  if (call.name === image) return destination === "synthetic-image" && url === undefined;
  const { source, output } = call.input;
  if (!url || !/^https:\/\/media\.invalid\/fixtures\/[a-z0-9-]{1,64}(\?ticket=[a-zA-Z0-9_-]{1,128})?$/.test(url)) return false;
  const parsed = new URL(url);
  if (!underMediaOrigin(parsed, [origin]) || parsed.pathname !== "/fixtures/" + source) return false;
  if (destination === "synthetic-audio") return output.startsWith("audio/") && output.endsWith(".mp3");
  return destination === "synthetic-video" && output.startsWith("video/") && output.endsWith(".mp4");
}

function plainGrant(value: unknown) {
  return plain(value) && plain(value.assignment) && plain(value.call) && plain(value.call.input);
}

export function admit({ admitted, workspace }: Access) {
  if (!plainGrant(admitted) || !path.isAbsolute(workspace)) return;
  const grant = grantSchema.safeParse(admitted).data;
  if (!grant || !matchesDestination(grant) || grant.maxMicros > grant.runCapMicros) return;
  const { assignment, call, operationId, destination, maxMicros, runCapMicros, revision } = grant;
  if (assignment.principal !== "owner" || assignment.bot !== "alfred" || assignment.role !== "primary") return;
  const n = call.name === image ? call.input.n : 0;
  const paths = batchFiles(call.input.output, n || 1);
  const args = { operationId, ...assignment, revision, destination, maxMicros, runCapMicros, ...call.input, paths };
  const checked = checkCall("home", call.name, Object.keys(args), args);
  if (!checked.ok) return;
  const intentId = digest(JSON.stringify({ workspace, grant }));
  const attempt = {
    ownerId: account, runId: assignment.turn, attemptId: operationId, model: call.name,
    purpose: intentId, maxMicros, runCapMicros,
  };
  const contentType = {
    "synthetic-image": "image/jpeg",
    "synthetic-audio": "audio/mpeg",
    "synthetic-video": "video/mp4",
  }[destination];
  return {
    grant, workspace, intentId, attempt, paths, contentType, card: checked.card, n,
    folder: path.dirname(call.input.output),
  };
}

export type Admitted = NonNullable<ReturnType<typeof admit>>;

export function matchesRequest({ grant }: Admitted, operation: unknown, call: unknown) {
  if (!plain(operation) || !plain(operation.assignment) || !plain(call) || !plain(call.input)) return false;
  const parsed = operationSchema.safeParse(operation).data;
  return !!parsed && parsed.operationId === grant.operationId && isDeepStrictEqual(parsed.assignment, grant.assignment) &&
    isDeepStrictEqual(callSchema.safeParse(call).data, grant.call);
}

export function available(host: Access, { grant, workspace }: Admitted) {
  const current = host.current();
  if (!current || !plainGrant(current.grant) || !plainGrant(host.admitted)) return false;
  if (!isDeepStrictEqual(current.grant, grant) || !isDeepStrictEqual(host.admitted, grant) || host.workspace !== workspace) return false;
  const { run } = current;
  if (!plain(run) || types.isProxy(run.tools) || !Array.isArray(run.tools) || run.tools.length > 64) return false;
  return authority(() => ({ run, revision: current.grant.revision }), grant.assignment, grant.call.name) === grant.revision;
}
