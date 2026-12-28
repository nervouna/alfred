import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, toToolDeclaration, type ToolCall,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, MemoryStorage, ROOT_CONVERSATION_ID, ToolTask,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension, TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";

import type { ExternalRequest, ExternalResult } from "../external/index.ts";
import { type catalog, requireValid } from "./protocol.ts";

export async function runScript(
  definition: ReturnType<typeof catalog>[number], request: ExternalRequest, signal: AbortSignal,
  current: () => boolean, dispatch: () => Promise<ExternalResult>,
) {
  const { name, inputSchema } = definition;
  const lookup = fauxToolCall(TOOL_SEARCH_TOOL_NAME, { query: name, limit: 1 }, { id: "load" });
  const selected = fauxToolCall(name, { ...request.arguments }, { id: "external" });
  const tool = defineTool({
    name,
    description: "text" in request.arguments ? "Create a synthetic post after confirmation." : "Read matching synthetic posts.",
    parameters: inputSchema,
    deferred: true,
    callers: ["model"],
    replay: "unsafe",
    async execute(input, api) {
      requireValid(api.caller === "model" && api.conversationId === ROOT_CONVERSATION_ID && api.callId === selected.id);
      requireValid(isDeepStrictEqual(input, request.arguments));
      signal.throwIfAborted();
      const { status, count } = await dispatch();
      return { output: [{ type: "text", text: JSON.stringify({ status, count }) }], control: { terminate: true } };
    },
  });
  const search = createToolSearchExtension();
  const initial = toToolDeclaration(search.tools![0]!);
  const steps = [
    { call: lookup, tools: [initial] },
    { call: selected, tools: [initial, toToolDeclaration(tool)] },
  ];
  const faux = fauxProvider({ api: "synthetic-mcp", tokenSize: { min: 4, max: 4 } });
  faux.setResponses(steps.map(step => fauxAssistantMessage(step.call, { stopReason: "toolUse" })));
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  let turn = 0;
  models.setProvider({
    ...faux.provider,
    streamSimple(model, transcript, options) {
      const step = steps[turn++];
      requireValid(step && current() && isDeepStrictEqual(getCurrentTools(transcript.messages), step.tools));
      const stop = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
      return faux.provider.streamSimple(model, transcript, { ...options, signal: stop });
    },
  });
  let permitted: ToolCall | undefined;
  const registry = createRegistry();
  registry.install(search);
  registry.install(defineExtension({
    name: "external",
    tools: [tool],
    hooks: [
      hook(GenerationTask, {
        afterResponse(message, api) {
          permitted = undefined;
          const expected = steps[turn - 1]?.call;
          if (!expected || api.conversationId !== ROOT_CONVERSATION_ID || message.stopReason !== "toolUse") return;
          if (isDeepStrictEqual(message.content, [expected]) && current()) permitted = expected;
        },
      }),
      hook(ToolTask, {
        beforeTool(call, api) {
          const expected = permitted;
          permitted = undefined;
          if (api.conversationId !== ROOT_CONVERSATION_ID || !isDeepStrictEqual(call, expected) || !current()) {
            return { block: "Unavailable" };
          }
        },
      }),
    ],
  }));
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: { retry: { enabled: false }, compaction: { enabled: false } },
  }, context);
  try {
    const { provider, id: modelId } = faux.getModel();
    const root = await harness.root(context, { agent: { model: { provider, modelId }, maxTurns: steps.length } });
    requireValid(current());
    const input = await root.submit({ type: "input", requestId: request.operationId, content: "Use the selected synthetic tool." }, context);
    await input.wait(context);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}
