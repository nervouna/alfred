import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { fixture } from "./fixture.ts";
import { first, thinking, unfinished, until } from "./scenario.ts";

const file = process.argv[2];
assert.ok(file);
const stream = createAssistantMessageEventStream();
const writer = fixture([], stream);
await writer.open(file, async (_, root) => {
  const { id } = await root.submit(first, context);
  const reader = await openNodeSqliteStorage(file);
  try {
    const scope = { kind: "conversation", conversationId: root.id } as const;
    const record = await reader.findDocument({ scope, kind: LiveDoc.definition.kind }, "current", context);
    assert.ok(record);
    const partial = fauxAssistantMessage([]);
    const persisted = () => until("persisted model progress", async () => {
      assert.deepEqual(writer.reports, []);
      const doc = await reader.document(record.id, "current", context);
      if (isDeepStrictEqual(doc?.value.generation, { attempt: 1, message: partial })) return doc?.deltasSinceBase;
    });

    stream.push({ type: "start", partial });
    const block = fauxThinking("");
    partial.content.push(block);
    stream.push({ type: "thinking_start", contentIndex: 0, partial });
    block.thinking = "Thinking";
    stream.push({ type: "thinking_delta", contentIndex: 0, delta: block.thinking, partial });
    const initial = await persisted();
    const delta = thinking.slice(block.thinking.length);
    block.thinking += delta;
    stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
    assert.ok(await persisted() > initial);
    stream.push({ type: "thinking_end", contentIndex: 0, content: thinking, partial });
    partial.content.push(fauxText(""));
    stream.push({ type: "text_start", contentIndex: 1, partial });
    partial.content[1] = fauxText(unfinished);
    stream.push({ type: "text_delta", contentIndex: 1, delta: unfinished, partial });
    await persisted();
  } finally {
    await reader.close(context);
  }
  assert.deepEqual(writer.reports, []);
  writeSync(1, JSON.stringify({ id, ...writer.calls }));
  process.kill(process.pid, "SIGKILL");
});
