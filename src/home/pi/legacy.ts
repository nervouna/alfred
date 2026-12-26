import assert from "node:assert/strict";

import { BACKGROUND_CONTEXT as context } from "chord-1-7/context";
import { createModels } from "pi-ai-1-7/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "pi-ai-1-7/providers/faux";
import {
  createRegistry, defineExtension, defineSignal, defineTool, Harness, hook, LiveDoc, ToolTask, type Report,
} from "pi-durable-1-7";
import { openNodeSqliteStorage } from "pi-durable-1-7/storage/sqlite/node";
import { bool, obj, str } from "pi-schema-1-7";
import { agent, first, pending, until } from "./scenario.ts";

const file = process.argv[2];
assert.ok(file);
const writes: string[] = [];
const save = defineTool({
  name: "save",
  description: "Save a note",
  parameters: obj({ text: str() }),
  replay: "unsafe",
  execute: async ({ text }) => {
    writes.push(text);
    return { output: [{ type: "text", text: "Saved" }] };
  },
});
const Approval = defineSignal({ name: "save.approval", version: 1, schema: bool() });
const registry = createRegistry();
registry.install(defineExtension({
  name: "notes",
  tools: [save],
  hooks: [hook(ToolTask, {
    beforeTool: (call) => ({ sleep: { signals: [Approval.key(call.id)] } }),
  })],
}));
const faux = fauxProvider();
faux.setResponses([
  fauxAssistantMessage("Hello"),
  fauxAssistantMessage(fauxToolCall("save", { text: "note" }, { id: "save-1" }), { stopReason: "toolUse" }),
]);
const models = createModels();
models.setProvider(faux.provider);
const reports: Report[] = [];
const storage = await openNodeSqliteStorage(file);
const harness = await Harness.open(storage, { models, registry, onReport: (report) => reports.push(report) }, context);
let receipt;
try {
  const root = await harness.root(context, { agent });
  const prior = await (await root.submit(first, context)).wait(context);
  assert.equal(prior.status, "done");
  const { id } = await root.submit(pending, context);
  const taskId = await until("a sleeping tool", async () => {
    const live = await harness.snapshot(LiveDoc, root.id, context);
    const slot = live?.tools?.[0];
    if (slot?.status === "sleeping") return slot.taskId;
  });
  receipt = { prior, id, taskId };
} finally {
  await harness.close(context);
  assert.deepEqual(reports, []);
}
console.log(JSON.stringify({ ...receipt, modelCalls: faux.state.callCount, writes }));
