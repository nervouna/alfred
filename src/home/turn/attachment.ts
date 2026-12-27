import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import type { FileRef } from "../../api/schema.ts";
import type { Choice } from "../models/index.ts";
import type { HomeUploads } from "../uploads/index.ts";

export const Evidence = z.strictObject({
  file: z.strictObject({ path: z.string().regex(/^inbox\/\d{4}-\d{2}-\d{2}\/[^/\\]+\.txt$/iu), kind: z.literal("file") }),
  bytes: z.int().min(1).max(4096),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type Evidence = z.infer<typeof Evidence>;

interface Approval extends Evidence {
  principal: "owner";
  deviceId: string;
  actor: "main";
  clientId: string;
  text: string;
  provider: string;
  model: string;
}

export interface AttachmentHost {
  current(): Approval | undefined;
  lookup: HomeUploads["lookup"];
  review(text: string): boolean;
}

export interface AttachmentMessage {
  clientId: string;
  text: string;
  files?: FileRef[];
}

export function selectAttachment(
  host: AttachmentHost, message: AttachmentMessage, deviceId: string, choice: Choice, saved?: Evidence,
) {
  const { clientId, text, files } = message;
  if (!text.trim() || files?.length !== 1 || !choice.disclose.includes("tool") || !choice.disclose.includes("text")) return;
  const approval = host.current();
  if (!approval) return;
  const { bytes, sha256 } = saved ?? approval;
  const evidence = Evidence.safeParse({ file: files[0], bytes, sha256 }).data;
  if (!evidence || (saved && !isDeepStrictEqual(saved, evidence))) return;
  const expected: Approval = {
    ...evidence, clientId, text, principal: "owner", deviceId, actor: "main", provider: choice.provider, model: choice.model,
  };
  if (!isDeepStrictEqual(approval, expected)) return;
  function authorized() {
    return isDeepStrictEqual(host.current(), expected);
  }
  function lookup() {
    if (!authorized()) return;
    const receipt = host.lookup("owner", deviceId, { ...expected.file });
    if (!receipt || !authorized()) return;
    const { content, ...metadata } = receipt;
    if (!isDeepStrictEqual(metadata, { version: 1, principal: "owner", deviceId, ...evidence })) return;
    if (content.length !== bytes || createHash("sha256").update(content).digest("hex") !== sha256) return;
    return content;
  }
  return { evidence, authorized, lookup, review: (answer: string) => host.review(answer) };
}

export type SelectedAttachment = NonNullable<ReturnType<typeof selectAttachment>>;
