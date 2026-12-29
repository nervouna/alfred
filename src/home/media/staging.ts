import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual, types } from "node:util";

import { checkToolInput, resolveInside } from "../../agent/guard.ts";
import { batchFiles, createImageGenerator, slugify, type MmxRunner } from "../../agent/image.ts";
import { MEDIA_MAX_BYTES, type SavedMedia, type SaveMediaOptions } from "../../agent/media.ts";
import { writeScope } from "../../agent/subagents.ts";
import { plain } from "../operations/policy.ts";
import { image, origin, type Admitted, type ImageInput } from "./policy.ts";

interface Key {
  readonly operationId: string;
  readonly intentId: string;
}

export interface ImageDispatch extends Key {
  readonly input: Readonly<ImageInput>;
}

interface Usage extends Key {
  micros: number;
}

export interface Adapters {
  generate?(request: ImageDispatch, signal: AbortSignal): Promise<(Usage & { images: Uint8Array[] }) | undefined>;
  save?(request: Key & { readonly url: string }, options: SaveMediaOptions): Promise<(Usage & SavedMedia) | undefined>;
}

interface Receipt {
  micros: number;
  contents: Buffer[];
}

export function vacant({ workspace, folder, paths, grant }: Admitted) {
  if (fs.realpathSync(workspace) !== workspace || !fs.lstatSync(workspace).isDirectory()) return false;
  const scope = writeScope({ unattended: true });
  const directory = path.join(workspace, folder);
  if (resolveInside(workspace, folder) !== directory || fs.lstatSync(directory, { throwIfNoEntry: false })) return false;
  return paths.every(output => resolveInside(workspace, output) === path.join(workspace, output) &&
    !checkToolInput(workspace, grant.call.name, { output }, scope));
}

function usage(expected: Key, value: unknown, output: readonly string[]) {
  const fields = ["operationId", "intentId", "micros", ...output];
  if (!plain(value) || Object.keys(value).length !== fields.length) return;
  if (!fields.every(field => Object.hasOwn(value, field))) return;
  if (value.operationId !== expected.operationId || value.intentId !== expected.intentId) return;
  const { micros } = value;
  if (typeof micros === "number" && Number.isSafeInteger(micros) && micros >= 0) return micros;
}

function images(value: unknown, n: number) {
  if (types.isProxy(value) || !Array.isArray(value) || value.length > n) return;
  if (Reflect.ownKeys(value).length !== value.length + 1) return;
  const copies: Buffer[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i);
    const bytes: unknown = item?.value;
    if (!item?.enumerable || !types.isUint8Array(bytes) || types.isSharedArrayBuffer(bytes.buffer) ||
        bytes.byteLength < 4 || bytes.byteLength > MEDIA_MAX_BYTES) return;
    const copy = Buffer.from(bytes);
    if (copy.readUInt16BE() !== 0xffd8 || copy.readUInt16BE(copy.length - 2) !== 0xffd9) return;
    copies.push(copy);
  }
  return copies;
}

async function generateBatch(
  root: string, request: ImageDispatch, maxMicros: number, generate: NonNullable<Adapters["generate"]>, signal: AbortSignal,
  dispatch: () => boolean, current: () => boolean,
): Promise<Receipt | undefined> {
  const { input } = request;
  const files = batchFiles("image.jpg", input.n);
  let verified: Receipt | undefined;
  const run: MmxRunner = async () => {
    const failure = { exitCode: 1, stdout: "", stderr: "" };
    if (!dispatch()) return failure;
    const receipt = await generate(request, signal);
    const micros = usage(request, receipt, ["images"]);
    if (micros === undefined || !current()) return failure;
    if (micros > maxMicros) {
      verified = { micros, contents: [] };
      return failure;
    }
    const copies = images(receipt?.images, input.n);
    if (!copies) return failure;
    verified = { micros, contents: [] };
    for (const [i, bytes] of copies.entries()) {
      fs.writeFileSync(path.join(root, files[i]!), bytes, { flag: "wx", mode: 0o600 });
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const generateImage = createImageGenerator({ root, bin: root, run, signal });
  try {
    const result = await generateImage({ prompt: input.prompt, aspectRatio: input.aspect_ratio, n: input.n, output: "image.jpg" });
    if (verified && !result.failed && isDeepStrictEqual(result.files, files)) {
      verified.contents = files.map(file => fs.readFileSync(path.join(root, file)));
    }
  } catch {
    return verified;
  }
  return verified;
}

export async function receive(
  admitted: Admitted, adapters: Adapters, signal: AbortSignal, dispatch: () => boolean, current: () => boolean,
): Promise<Receipt | undefined> {
  const { grant, intentId, contentType } = admitted;
  const { call, operationId } = grant;
  const root = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), "home-media-stage-"));
  try {
    if (call.name === image) {
      if (!adapters.generate) return;
      const request = Object.freeze({ operationId, intentId, input: Object.freeze({ ...call.input }) });
      return await generateBatch(root, request, grant.maxMicros, adapters.generate, signal, dispatch, current);
    }
    if (!adapters.save || !grant.url) return;
    const request = Object.freeze({ operationId, intentId, url: grant.url });
    const options = { root, origins: Object.freeze([origin]), signal, maxBytes: MEDIA_MAX_BYTES };
    if (!dispatch()) return;
    const saved = await adapters.save(request, options);
    const micros = usage(request, saved, ["contentType", "file", "bytes"]);
    if (!saved || micros === undefined || !current()) return;
    const failure = { micros, contents: [] };
    if (micros > grant.maxMicros) return failure;
    if (saved.contentType !== contentType || typeof saved.file !== "string" || saved.file.length > 128 ||
        !/^(audio|video)\/\d{4}-\d{2}-\d{2}\/[a-z0-9-]{1,64}\.(mp3|mp4)$/.test(saved.file)) return failure;
    if (path.basename(saved.file) !== slugify(call.input.source) + path.extname(call.input.output) ||
        saved.file.split("/")[0] !== call.input.output.split("/")[0]) return failure;
    const file = path.join(root, saved.file);
    if (resolveInside(root, saved.file) !== file) return failure;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== saved.bytes || stat.size < 1 || stat.size > MEDIA_MAX_BYTES) return failure;
    return { micros, contents: [fs.readFileSync(file)] };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
