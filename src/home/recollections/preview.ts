import { createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";

import {
  EXTRACTION_JSON_SCHEMA, EXTRACTION_SYSTEM_PROMPT, MAX_CANDIDATES, MAX_CONVERSATION_CHARS,
  candidateFile, clipMessage, extractionPrompt, parseExtraction, type Candidate, type TranscriptMessage,
} from "../../agent/memory-extraction.ts";
import { DEFAULT_BOT_ID, MAX_COMMAND_BYTES, MessageSchema, MessageSendSchema } from "../../api/schema.ts";
import { check, id, isMemoryFile, portable, readRecollections } from "./index.ts";

const scope = { principalId: id, conversationId: z.literal(DEFAULT_BOT_ID) };
const selected = z.strictObject({
  ...scope, selectionId: id, approved: z.literal(true), today: z.iso.date(), manifest: z.unknown(), events: z.unknown(),
});
const message = MessageSchema.shape;
const committed = z.strictObject({
  id: z.int().positive(),
  type: z.literal("message.created"),
  at: message.at.max(64),
  data: z.strictObject({
    id: message.id,
    at: message.at,
    runId: message.runId.unwrap(),
    clientId: message.clientId,
    channel: z.literal("app"),
    direction: message.direction,
    files: z.tuple([]),
    text: z.string().min(1).max(MAX_COMMAND_BYTES),
  }),
});
const sources = z.strictObject({
  ...scope, workspaceId: id, snapshotId: id, files: z.unknown(), events: z.array(committed).min(2).max(256),
});
const answer = z.strictObject({ readingId: z.string(), output: z.unknown() });

interface Target {
  sourceId: string;
  file: string;
  version: string;
}

interface Draft {
  proposal: Candidate;
  target?: Target;
}

function checkData(value: unknown, depth = 0) {
  if (value === null || typeof value !== "object") return;
  check(depth <= 6 && !types.isProxy(value));
  const array = Array.isArray(value);
  check(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
  const keys = Reflect.ownKeys(value);
  if (array) check(value.length <= 1024 && keys.length === value.length + 1);
  for (const [i, key] of keys.entries()) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    check(typeof key === "string" && key !== "__proto__" && field?.enumerable && "value" in field);
    if (array) check(key === String(i));
    if (key === "bytes" && types.isUint8Array(field.value)) {
      const prototype = Object.getPrototypeOf(field.value);
      check(prototype === Uint8Array.prototype || prototype === Buffer.prototype);
      check(!Object.hasOwn(field.value, "buffer") && !Object.hasOwn(field.value, "byteLength"));
      continue;
    }
    checkData(field.value, depth + 1);
  }
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function conversation(events: z.infer<typeof committed>[]) {
  const clients = new Set<string>();
  const runs = new Set<string>();
  let current: string | undefined;
  let steered = false;
  let previous = 0;
  let chars = 0;
  const references = [];
  const messages = [];
  for (const { id, at, data } of events) {
    const { runId, clientId, text } = data;
    check(id > previous && data.at === at && portable(text) && text.trim());
    previous = id;
    const owner = data.direction === "in";
    if (owner) {
      check(clientId && portable(clientId) && !clients.has(clientId));
      clients.add(clientId);
      check(MessageSendSchema.shape.text.safeParse(text).success && !text.trimStart().startsWith("[Request interrupted"));
      if (current) {
        check(!steered && current === runId && data.id === "steer-" + runId);
        steered = true;
      } else {
        check(!runs.has(runId) && data.id === "in-" + runId);
        runs.add(runId);
        current = runId;
        steered = false;
      }
    } else {
      check(current === runId && data.id === "out-" + runId && !("clientId" in data));
      current = undefined;
    }
    const role: TranscriptMessage["role"] = owner ? "user" : "assistant";
    const speaker: "owner" | "assistant" = owner ? "owner" : "assistant";
    const clipped = clipMessage(role, text.trim());
    chars += clipped.length;
    check(chars <= MAX_CONVERSATION_CHARS && clipped.isWellFormed());
    messages.push({ role, text: clipped, timestamp: at });
    references.push({
      eventId: id, messageId: data.id, runId, at, clientId: clientId ?? null,
      role: speaker, sha256: sha256(text),
    });
  }
  check(!current);
  return { messages, references };
}

function read(input: unknown, approval: unknown) {
  checkData(approval);
  checkData(input);
  const choice = selected.parse(approval);
  const { principalId, conversationId, workspaceId, snapshotId, files, events } = sources.parse(input);
  check(choice.principalId === principalId && choice.conversationId === conversationId);
  const { manifest, memories } = readRecollections(files, choice.manifest);
  check(manifest.workspaceId === workspaceId && manifest.snapshotId === snapshotId);
  check(memories.length === manifest.files.length);
  const versions = new Map(manifest.files.map(file => [file.sourceId, file.sha256]));
  const targets = new Map<string, Target>();
  for (const { sourceId, memory } of memories) {
    check(!/["<>\r\n]/.test(memory.type) && !/["<>\r\n]/.test(memory.updated));
    const version = versions.get(sourceId);
    check(version);
    targets.set(memory.file, { sourceId, file: memory.file, version });
  }
  const { messages, references } = conversation(events);
  check(isDeepStrictEqual(choice.events, references));
  const prompt = extractionPrompt(memories.map(item => item.memory), messages, choice.today);
  const source = { workspaceId, snapshotId, principalId, conversationId, events: references };
  const readingId = sha256(JSON.stringify([choice.selectionId, source, manifest, prompt]));
  return { source, readingId, prompt, targets };
}

function reviewDrafts(output: unknown, targets: Map<string, Target>) {
  const parsed = parseExtraction(output);
  check(parsed.success && isDeepStrictEqual(output, parsed.data));
  const proposals = parsed.data.memories;
  check(proposals.length <= MAX_CANDIDATES);
  const shown = [...targets.keys()];
  const files = proposals.map(item => candidateFile(item, shown));
  const drafts: Draft[] = [];
  for (const [i, proposal] of proposals.entries()) {
    const file = files[i];
    if (!file || !isMemoryFile(file) || !portable(file)) continue;
    if (files.indexOf(file) !== files.lastIndexOf(file)) continue;
    const { name, description, body } = proposal;
    if (!name.trim() || !description.trim() || !body.trim() || !portable([name, description, body].join("\n"))) continue;
    const target = targets.get(file);
    if (proposal.action === "update" && target) drafts.push({ proposal, target });
    if (proposal.action === "create" && !target) drafts.push({ proposal });
  }
  return { drafts, rejected: proposals.length - drafts.length };
}

function checked<T>(operation: () => T) {
  try {
    return operation();
  } catch {
    throw new Error("Invalid memory reading");
  }
}

export function prepareMemoryReview(input: unknown, currentSelection: () => unknown) {
  const { readingId, prompt } = checked(() => read(input, currentSelection()));
  return Object.freeze({
    id: readingId,
    prompt,
    systemPrompt: EXTRACTION_SYSTEM_PROMPT,
    schema: structuredClone(EXTRACTION_JSON_SCHEMA),
    review(response: unknown) {
      return checked(() => {
        const latest = read(input, currentSelection());
        check(latest.readingId === readingId);
        checkData(response);
        const receipt = answer.parse(response);
        check(receipt.readingId === readingId);
        return { ...latest.source, readingId, ...reviewDrafts(receipt.output, latest.targets) };
      });
    },
  });
}
