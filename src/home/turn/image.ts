import { createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { crc32, Inflate, inflateSync } from "node:zlib";
import { z } from "zod";

import { MessageSendSchema } from "../../api/schema.ts";
import type { Assignment, Choice } from "../models/index.ts";
import { plain } from "../operations/policy.ts";
import type { AttachmentMessage } from "./attachment.ts";
import { responsesDestination, type Runtime } from "./runtime.ts";
import { safe } from "./search.ts";

export const imageRuntimes = new WeakSet<Runtime>();
export const imageChoice = Object.freeze({ ...responsesDestination, disclose: Object.freeze(["text", "media"] as const) });

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const dimension = z.int().min(1).max(512);
const source = z.union([
  z.strictObject({
    file: z.strictObject({
      path: z.string().regex(/^inbox\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]{1,64}\.png$/u), kind: z.literal("image"),
    }),
    sha256: digest,
  }),
  z.strictObject({
    file: z.strictObject({
      path: z.string().regex(/^inbox\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]{1,64}\.pdf$/u), kind: z.literal("file"),
    }),
    page: z.int().positive(), pages: z.int().positive().max(20), sha256: digest,
  }).refine(value => value.page <= value.pages),
]);

function plainText(text: string) {
  return safe(text) && /^[\p{L}\p{N}][\p{L}\p{N} ,，.。'?!？！-]*$/u.test(text) &&
    !/[A-Za-z0-9]{48}/.test(text) && !text.includes("iVBORw0KGgo");
}

export const ImageEvidence = z.strictObject({
  source,
  raster: z.strictObject({ width: dimension, height: dimension, bytes: z.int().positive().max(65_536), sha256: digest }),
  expiresAt: z.int().positive(),
}).refine(({ source, raster }) => "page" in source ? source.sha256 !== raster.sha256 : source.sha256 === raster.sha256);
export type ImageEvidence = z.infer<typeof ImageEvidence>;

const approved = ImageEvidence.safeExtend({
  clientId: MessageSendSchema.shape.clientId,
  text: z.string().max(512).refine(plainText),
});
export type ImageDecision = z.infer<typeof approved> & typeof imageChoice & {
  principal: "owner";
  bot: "alfred";
  conversation: "alfred";
  role: "primary";
  actor: "main";
  attended: true;
  scope: "single-image";
  deviceId: string;
  runId: string;
};

export interface ImageHost {
  approved: z.infer<typeof approved>;
  current(): ImageDecision | undefined;
  render(): Pick<ImageEvidence, "source" | "raster"> & { content: Uint8Array } | undefined;
  review(answer: string): boolean;
}

export function captureImage(host: ImageHost): ImageHost {
  const approved = structuredClone(host.approved);
  const { current, render, review } = host;
  return {
    approved,
    current() {
      const live = current.call(host);
      if (host.current !== current || host.render !== render || host.review !== review ||
          !isDeepStrictEqual(host.approved, approved)) return;
      return live;
    },
    render: () => render.call(host),
    review: text => review.call(host, text),
  };
}

export function imageIntent(message: AttachmentMessage) {
  return message.files?.some(file => file.kind === "image" || file.path.endsWith(".pdf")) === true;
}

export function imageEvidence(host: ImageHost, intent: AttachmentMessage, choice: Choice | undefined) {
  const grant = approved.safeParse(host.approved).data;
  if (!grant || grant.clientId !== intent.clientId || grant.text !== intent.text ||
      !isDeepStrictEqual(intent.files, [grant.source.file]) || !isDeepStrictEqual(choice, imageChoice)) return;
  const { source, raster, expiresAt } = grant;
  return { source, raster, expiresAt };
}

function validPng(bytes: Buffer, { width, height, sha256 }: ImageEvidence["raster"]) {
  if (createHash("sha256").update(bytes).digest("hex") !== sha256 || bytes.length < 57 ||
      bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an || bytes.readUInt32BE(16) !== width ||
      bytes.readUInt32BE(20) !== height || !bytes.subarray(24, 29).equals(Buffer.from([8, 2, 0, 0, 0]))) return false;
  const chunks: Buffer[] = [];
  let density = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + length + 8;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) return false;
    } else if (type === "pHYs" && !density && !chunks.length && length === 9 && bytes[end - 1]! <= 1) {
      density = true;
    } else if (type === "IDAT" && length && chunks.length < 32) {
      chunks.push(bytes.subarray(offset + 8, end));
    } else if (type === "IEND" && !length && end + 4 === bytes.length && chunks.length) {
      const stride = width * 3 + 1;
      const limit = stride * height;
      const compressed = Buffer.concat(chunks);
      const decoded: unknown = inflateSync(compressed, { info: true, maxOutputLength: limit, rejectGarbageAfterEnd: true });
      if (!plain(decoded) || !(decoded.engine instanceof Inflate) || decoded.engine.bytesWritten !== compressed.length ||
          !Buffer.isBuffer(decoded.buffer)) return false;
      const rows = decoded.buffer;
      if (rows.length !== limit) return false;
      for (let row = 0; row < limit; row += stride) {
        if (rows[row]! > 4) return false;
      }
      return true;
    } else return false;
    offset = end + 4;
  }
  return false;
}

export function selectImage(
  host: ImageHost, assignment: Assignment, intent: AttachmentMessage, deviceId: string, choice: Choice,
  now: () => number, active: () => boolean,
) {
  const { turn: runId, ...scope } = assignment;
  const grant = imageEvidence(host, intent, choice);
  const owner = { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary" } as const;
  if (!grant || !isDeepStrictEqual(scope, owner)) throw new Error("Image unavailable");
  const { text, clientId } = intent;
  const decision: ImageDecision = {
    ...grant, ...owner, ...imageChoice, deviceId, runId, text, clientId, actor: "main", attended: true, scope: "single-image",
  };
  let receipt: ReturnType<ImageHost["render"]>;
  let taken = false;
  function authorized() {
    if (!isDeepStrictEqual(host.current(), decision) || !active()) return false;
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0 || time >= decision.expiresAt) return false;
    if (!receipt) return !taken;
    const { content, ...proof } = receipt;
    return plain(receipt) && types.isUint8Array(content) && !types.isSharedArrayBuffer(content.buffer) &&
      content.byteLength === decision.raster.bytes &&
      isDeepStrictEqual(proof, { source: decision.source, raster: decision.raster }) &&
      createHash("sha256").update(content).digest("hex") === decision.raster.sha256;
  }
  function take() {
    if (taken || !authorized()) throw new Error("Image unavailable");
    taken = true;
    receipt = host.render();
    if (!receipt || !plain(receipt) || !authorized()) throw new Error("No reviewed render");
    const copy = Buffer.from(receipt.content);
    if (!validPng(copy, decision.raster) || !authorized()) throw new Error("Invalid PNG");
    return copy.toString("base64");
  }
  function reviewed(answer: string) {
    return answer.length <= 512 && plainText(answer) && authorized() && host.review(answer) === true && authorized();
  }
  if (!authorized()) throw new Error("Image unavailable");
  return Object.freeze({ ref: "image." + runId, text, authorized, take, reviewed });
}

export type SelectedImage = ReturnType<typeof selectImage>;
