import { createHash } from "node:crypto";

import type { Event } from "../../api/schema.ts";
import type { RecollectionSource } from "./index.ts";

export const origin = { workspaceId: "atlas", snapshotId: "day-1" };
const scope = { principalId: "alex", conversationId: "alfred" };
const at = "2026-02-03T09:10:11.000Z";
export const today = "2026-02-04";
export const fields = { name: "Maps", description: "Print size", type: "preference", body: "Use A5." };
export const update = { action: "update", memory: 1, ...fields };
export const create = { action: "create", file: "maps.md", ...fields };

export function sha256(data: string | Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export function note(sourceId: string, name: string, text: string): RecollectionSource {
  const bytes = new TextEncoder().encode(text);
  return { ...origin, sourceId, path: "memory/" + name + ".md", role: "memory", botId: null, bytes };
}

type MessageEvent = Extract<Event, { type: "message.created" }>;

export function turn(runId: string, id: number, request: string, reply: string): [MessageEvent, MessageEvent] {
  const common = { runId, at, channel: "app" } as const;
  return [
    {
      id, at, type: "message.created",
      data: { ...common, files: [], direction: "in", id: "in-" + runId, clientId: "send-" + runId, text: request },
    },
    {
      id: id + 2, at, type: "message.created",
      data: { ...common, files: [], direction: "out", id: "out-" + runId, text: reply },
    },
  ];
}

export function fixture(
  events: MessageEvent[] = turn("k7m2qa", 11, "I prefer A5.", "A5 it is."),
  files = [note("older", "a", "Map size"), note("newer", "z", "---\nupdated: 2026-02-02\n---\nMap size")],
) {
  const manifest = {
    version: 1, ...origin, locale: new Intl.Collator().resolvedOptions().locale,
    files: files.map(({ sourceId, path, role, botId, bytes }) => ({
      sourceId, path, role, botId, length: bytes.length, sha256: sha256(bytes),
    })),
  };
  const selected = {
    ...scope, selectionId: "reading-1", approved: true, today, manifest,
    events: events.map(({ id, data, at }) => ({
      eventId: id, messageId: data.id, runId: data.runId, at, clientId: data.clientId ?? null,
      role: data.direction === "in" ? "owner" : "assistant", sha256: sha256(data.text),
    })),
  };
  return { input: { ...scope, ...origin, files, events }, selected };
}
