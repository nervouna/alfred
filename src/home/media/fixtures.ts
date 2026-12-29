import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { saveMedia } from "../../agent/media.ts";
import type { Question } from "../../api/schema.ts";
import { Budget } from "../budget/index.ts";
import { operation, run, tap } from "../external/fixtures.ts";
import type { OperationRun } from "../operations/index.ts";
import { HomeMedia, type ImageDispatch, type MediaGrant, type MediaHost } from "./index.ts";

export const account = "external:media";
export const image = "mcp__alfred__generate_image";
export const save = "mcp__alfred__save_media";
export const primary: OperationRun = { ...run, tools: [image, save] };

export function batch(id: string, n = 1): MediaGrant {
  return {
    operationId: id, assignment: operation(id).assignment, revision: 1, destination: "synthetic-image",
    maxMicros: n * 10, runCapMicros: 100,
    call: { name: image, input: { prompt: "Private [lake]\n景色", aspect_ratio: "3:2", n, output: "images/" + id + "/image.jpg" } },
  };
}

export function clip(id: string, kind: "audio" | "video"): MediaGrant {
  const extension = kind === "audio" ? "mp3" : "mp4";
  return {
    operationId: id, assignment: operation(id).assignment, revision: 1, destination: kind === "audio" ? "synthetic-audio" : "synthetic-video",
    maxMicros: 1, runCapMicros: 100, url: "https://media.invalid/fixtures/" + id + "?ticket=private",
    call: { name: save, input: { source: id, output: kind + "/" + id + "/clip." + extension } },
  };
}

export function reply({ operationId, intentId, input }: ImageDispatch, n = input.n) {
  const images = Array.from({ length: n }, (_, i) => Uint8Array.of(255, 216, i, 255, 217));
  return { operationId, intentId, micros: input.n * 8, images };
}

export function setup(t: TestContext) {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "home-media-"));
  const file = join(dir, "home.db");
  const workspace = join(dir, "workspace");
  fs.mkdirSync(workspace, { mode: 0o700 });
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const calls: ImageDispatch[] = [];
  const cards: Question[] = [];
  const urls: string[] = [];
  const facts = {
    now: new Date("2026-12-20T00:00:00Z"), run: structuredClone(primary),
    response: () => new Response(Uint8Array.of(7, 8, 9), { headers: { "Content-Type": "audio/mpeg; charset=binary" } }),
  };
  const source = new AsyncLocalStorage<{ url?: string }>();
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    const selected = source.getStore();
    if (!selected || selected.url !== url.href) throw new Error("Unselected source");
    selected.url = undefined;
    urls.push(url.href);
    return facts.response();
  });

  function open(peer?: Budget) {
    const db = new DatabaseSync(file);
    connections.push(db);
    const budget = new Budget(db, peer ?? {
      now: () => facts.now,
      limits: (ownerId) => ({ timeZone: "UTC", dayMicros: ownerId === "owner" ? 30 : 120, monthMicros: 120 }),
    });

    function media(admitted: MediaGrant, changes: Partial<MediaHost> = {}) {
      const grant = structuredClone(admitted);
      const host: MediaHost = {
        workspace, admitted, current: () => ({ grant, run: facts.run }), now: () => facts.now,
        ask: async (id, card) => {
          cards.push(card);
          return tap(id, card);
        },
        generate: async (request) => {
          calls.push(request);
          return reply(request);
        },
        save: async ({ operationId, intentId, url }, options) => {
          const saved = await source.run({ url }, () => saveMedia(url, undefined, options));
          return { operationId, intentId, micros: 0, ...saved };
        },
        ...changes,
      };
      const bridge = new HomeMedia(db, budget, host);
      const execute = (signal?: AbortSignal) => bridge.execute(operation(admitted.operationId, signal, admitted.assignment.turn), admitted.call);
      return { bridge, execute, grant, host };
    }

    return { db, budget, media };
  }
  return { open, calls, cards, urls, file, workspace, facts };
}

export const offline = { ask: undefined, save: undefined, generate: undefined };
export const refused = { status: "refused", count: 0, refs: [] };
export const uncertain = { status: "uncertain", count: 0, refs: [] };
export const failed = { status: "failed", count: 0, refs: [] };
