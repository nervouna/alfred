import assert from "node:assert/strict";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createRegistry, defineExtension, defineSignal, defineTool, Harness, hook, ToolTask,
  type Conversation, type Report,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { agent } from "./scenario.ts";

export const Approval = defineSignal({ name: "save.approval", version: 1, schema: bool() });

export function fixture(responses: FauxResponseStep[], stream?: AssistantMessageEventStream) {
  const calls = { modelCalls: 0, writes: [] as string[] };
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider({
    ...faux.provider,
    streamSimple(model, transcript, options) {
      calls.modelCalls++;
      return stream ?? faux.provider.streamSimple(model, transcript, options);
    },
  });

  const save = defineTool({
    name: "save",
    description: "Save a note",
    parameters: obj({ text: str() }),
    replay: "unsafe",
    execute: async ({ text }) => {
      calls.writes.push(text);
      return { output: [{ type: "text", text: "Saved" }] };
    },
  });
  const registry = createRegistry();
  registry.install(defineExtension({
    name: "notes",
    tools: [save],
    hooks: [hook(ToolTask, {
      async beforeTool(call, api, ctx) {
        const decision = await api.readSignal(Approval, call.id, ctx);
        if (!decision) return { sleep: { signals: [Approval.key(call.id)] } };
        if (decision.kind !== "value" || !decision.value) return { block: "Declined" };
      },
    })],
  }));

  const reports: Report[] = [];
  async function open<T>(file: string, run: (harness: Harness, root: Conversation) => Promise<T>) {
    const storage = await openNodeSqliteStorage(file);
    const harness = await Harness.open(storage, {
      models,
      registry,
      settings: {
        progress: { partialIntervalMs: 1, persistWithinMs: 5 },
        retry: { maxRetries: 1, baseDelayMs: 1 },
      },
      onReport: (report) => reports.push(report),
    }, context);
    try {
      const root = await harness.root(context, { agent });
      return await run(harness, root);
    } finally {
      await harness.close(context);
      assert.deepEqual(reports, []);
    }
  }
  return { calls, open, reports };
}
