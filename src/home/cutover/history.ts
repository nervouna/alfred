import { createHash } from "node:crypto";
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { DEFAULT_BOT_ID, EventSchema, type Command, type Event, type Message, type Run } from "../../api/schema.ts";
import type { ApiEvents } from "../../api/server.ts";
import { retiredEvent } from "./history-retired.ts";

type Send = Extract<Command, { type: "message.send" }>;
type ContextEntry = { role: "user" | "assistant"; text: string };
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function readPrefix(file: string, expected: string) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o077n) !== 0n) throw new Error("Expected private history");
    const bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(file, { bigint: true });
    if (stat.dev !== after.dev || stat.ino !== after.ino || stat.ctimeNs !== after.ctimeNs ||
        stat.size !== BigInt(bytes.length) || createHash("sha256").update(bytes).digest("hex") !== expected) {
      throw new Error("History does not match the selected snapshot");
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function parseLine(line: Uint8Array, position: number): Event | undefined {
  try {
    const text = decoder.decode(line);
    const raw: unknown = JSON.parse(text);
    if (JSON.stringify(raw) !== text) throw new Error();
    const event = EventSchema.safeParse(raw);
    if (event.success) {
      if (event.data.id !== position || !isDeepStrictEqual(event.data, raw)) throw new Error();
      return event.data;
    }
    if (retiredEvent.parse(raw).id !== position) throw new Error();
  } catch {
    throw new Error("Invalid history event at line " + position);
  }
}

function offset(prefix: number, id: number) {
  const shifted = prefix + id;
  if (id < 0 || !Number.isSafeInteger(id) || !Number.isSafeInteger(shifted)) throw new RangeError("Invalid event position");
  return shifted;
}

function joined(prefix: (Event | undefined)[], suffix: ApiEvents): ApiEvents {
  const size = prefix.length;
  function shift(event: Event) {
    if (event.id < 1) throw new Error("Invalid suffix event");
    return { ...structuredClone(event), id: offset(size, event.id) };
  }

  return {
    lastId: () => offset(size, suffix.lastId()),
    readSince(after, limit = 1000) {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 0) {
        throw new RangeError("Invalid history page");
      }
      const page: Event[] = [];
      for (let index = after; index < size && page.length < limit; index++) {
        const event = prefix[index];
        if (event) page.push(structuredClone(event));
      }
      const remaining = limit - page.length;
      if (!remaining) return page;
      const cursor = Math.max(0, after - size);
      const next = suffix.readSince(cursor, remaining);
      if (next.length > remaining) throw new Error("Oversized suffix page");
      for (const [index, event] of next.entries()) {
        if (event.id !== cursor + index + 1) throw new Error("Discontinuous suffix");
        page.push(shift(event));
      }
      return page;
    },
    subscribe(listener) {
      return suffix.subscribe(event => listener("id" in event ? shift(event) : structuredClone(event)));
    },
  };
}

function sameIntent(message: Message, command: Send) {
  return (message.botId ?? DEFAULT_BOT_ID) === (command.botId ?? DEFAULT_BOT_ID) &&
    (message.input ?? "text") === (command.input ?? "text") && message.text === command.text &&
    isDeepStrictEqual(message.files, command.files ?? []);
}

function chatText(message: Message) {
  return !message.taskId && message.error === undefined && !message.files.length && message.text.trim().length > 0;
}

function recent(messages: Message[], runs: Map<string, Run>, maxBytes: number, eligible: ReadonlySet<string>) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid context limit");
  const result: ContextEntry[] = [];
  const replies = new Map<string, string[]>();
  let bytes = 2;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const { runId, direction } = message;
    if (direction === "in" && !message.files.length && /^\/(new|resume)(\s|$)/i.test(message.text.trimStart())) break;
    if (!runId || !eligible.has(runId)) continue;
    const run = runs.get(runId);
    if (!run || run.kind !== "task" || run.taskId || run.status !== "done" || !run.endedAt) continue;
    if ((run.botId ?? DEFAULT_BOT_ID) !== (message.botId ?? DEFAULT_BOT_ID)) continue;
    if (direction === "out") {
      if (chatText(message)) {
        const parts = replies.get(runId) ?? [];
        parts.push(message.text);
        replies.set(runId, parts);
      }
      continue;
    }
    const parts = replies.get(runId);
    replies.delete(runId);
    if (!parts || !chatText(message) || message.text.trimStart().startsWith("/")) continue;
    const user: ContextEntry = { role: "user", text: message.text };
    const assistant: ContextEntry = { role: "assistant", text: parts.reverse().join("\n\n") };
    bytes += Buffer.byteLength(JSON.stringify(user)) + Buffer.byteLength(JSON.stringify(assistant));
    bytes += result.length ? 2 : 1;
    if (bytes > maxBytes) break;
    result.push(assistant, user);
  }
  return result.reverse();
}

export function openHistory(eventsFile: string, expectedSha256: string) {
  const bytes = readPrefix(eventsFile, expectedSha256);
  const prefix: (Event | undefined)[] = [];
  const runs = new Map<string, Run>();
  const reserved = new Set<string>();
  const messages = new Set<string>();
  const requests = new Map<string, Message | null>();
  const chats = new Map<string, Message[]>();
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    if (end < 0) throw new Error("Unterminated history event");
    const event = parseLine(bytes.subarray(start, end), prefix.length + 1);
    start = end + 1;
    prefix.push(event);
    if (!event) continue;
    if ("runId" in event.data && event.data.runId) reserved.add(event.data.runId);
    if (event.type === "run.updated") {
      runs.set(event.data.id, event.data);
      if (event.data.parentRunId) reserved.add(event.data.parentRunId);
    }
    if (event.type === "task.updated" && event.data.lastRunId) reserved.add(event.data.lastRunId);
    if (event.type !== "message.created") continue;
    const message = event.data;
    const bot = message.botId ?? DEFAULT_BOT_ID;
    const key = JSON.stringify([bot, message.id]);
    if (messages.has(key)) throw new Error("Duplicate history message at line " + event.id);
    messages.add(key);
    const projected = /^(?:in|out|first|steer)-([2-9a-hjkmnp-z]{6})(?:-\d+)?$/.exec(message.id);
    if (projected) reserved.add(projected[1]!);
    if (message.channel !== "app") continue;
    const chat = chats.get(bot) ?? [];
    chat.push(message);
    chats.set(bot, chat);
    if (message.direction === "in" && message.clientId) {
      requests.set(message.clientId, requests.has(message.clientId) ? null : message);
    }
  }

  return Object.freeze({
    lastId: prefix.length,
    events: (suffix: ApiEvents) => joined(prefix, suffix),
    hasRun: (id: string) => reserved.has(id) || runs.has(id),
    received: (clientId: string) => requests.has(clientId),
    lookup(command: Send): "duplicate" | "conflict" | undefined {
      const stored = requests.get(command.clientId);
      if (stored === undefined) return;
      return stored && sameIntent(stored, command) ? "duplicate" : "conflict";
    },
    context: (botId: string, maxBytes: number, eligible: ReadonlySet<string>) =>
      recent(chats.get(botId) ?? [], runs, maxBytes, eligible),
  });
}
