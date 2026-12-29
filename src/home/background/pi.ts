import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  configure, createRegistry, defineExtension, defineTask, Harness, type ConversationId, type TaskId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { destinations, type Destination } from "../turn/runtime.ts";

type Input = Destination & { id: string };
type Dispatch = (signal: AbortSignal) => Promise<string | undefined>;

function agent({ provider, model }: Destination) {
  return { model: { provider, modelId: model }, tools: [], extensions: [], maxTurns: 1 };
}

function input(id: string) {
  return { type: "input", content: id, requestId: id } as const;
}

const anchor = defineTask<Input, { phase: "delegate" }, boolean>({
  name: "home.background",
  version: 1,
  initial: () => ({ phase: "delegate" }),
  phases: {
    async delegate(task, runtime, ctx) {
      let childId: ConversationId | undefined;
      await runtime.commit(async tx => {
        const child = await tx.createConversation({ ownership: { kind: "task", taskId: runtime.taskId } });
        childId = child.id;
        await configure(tx, child.id, agent(task.input));
        return undefined;
      }, ctx);
      if (!childId) throw new Error("Missing background conversation");
      const conversation = await runtime.conversation(childId, ctx);
      if (!conversation) throw new Error("Unavailable background conversation");
      const submission = await conversation.submit(input(task.input.id), ctx);
      const result = (await submission.wait(ctx)).status === "done";
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
    },
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

function localModels(calls: Map<string, Destination & { dispatch: Dispatch }>) {
  const models = createModels();
  for (const { provider, model } of destinations) {
    const faux = fauxProvider({
      provider, api: "local-" + provider, models: [{ id: model, input: ["text"] }], tokenSize: { min: 4, max: 4 },
    });
    models.setProvider({
      ...faux.provider,
      streamSimple(target, transcript, options) {
        faux.appendResponses([async (actual, settings) => {
          const message = actual.messages.at(-1);
          const signal = settings?.signal;
          if (!signal || message?.role !== "user" || typeof message.content !== "string") {
            throw new Error("Unexpected background input");
          }
          const call = calls.get(message.content);
          if (!call || call.provider !== target.provider || call.model !== target.id) {
            throw new Error("Unassigned background input");
          }
          calls.delete(message.content);
          signal.throwIfAborted();
          const result = await call.dispatch(signal);
          if (!result) throw new Error("No authorized result");
          return fauxAssistantMessage(result);
        }]);
        return faux.provider.streamSimple(target, transcript, options);
      },
    });
  }
  return models;
}

export async function openRuntime(directory: string, parent: Input) {
  const calls = new Map<string, Destination & { dispatch: Dispatch }>();
  const tasks = new Map<string, Promise<TaskId<boolean>>>();
  const registry = createRegistry();
  registry.install(defineExtension({ name: "home", tasks: [anchor] }));
  const storage = await openNodeSqliteStorage(join(directory, parent.id + ".sqlite"));
  const harness = await Harness.open(storage, {
    registry, models: localModels(calls), settings: { retry: { maxRetries: 0 }, compaction: { enabled: false } },
  }, context);
  try {
    const root = await harness.root(context, { agent: agent(parent) });
    if ((await harness.inspect(context)).tasks.length) await root.abort(context, { background: true });
    return {
      async foreground(dispatch: Dispatch) {
        calls.set(parent.id, { ...parent, dispatch });
        try {
          const submission = await root.submit(input(parent.id), context);
          return (await submission.wait(context)).status === "done";
        } finally {
          calls.delete(parent.id);
        }
      },
      async child(job: Input, dispatch: Dispatch) {
        calls.set(job.id, { ...job, dispatch });
        const created = root.commit(tx => tx.createTask(anchor, job, {
          ownership: { kind: "conversation" }, background: true, abandonOnRestart: true,
        }), context);
        tasks.set(job.id, created);
        try {
          const task = await harness.waitForTask(await created, context);
          return task.state.outcome.status === "completed" && task.state.outcome.result;
        } finally {
          tasks.delete(job.id);
          calls.delete(job.id);
        }
      },
      async stop(id: string) {
        const created = tasks.get(id);
        if (created) await harness.abortTask(await created, context);
      },
      async interrupt() {
        await root.abort(context);
      },
      async close() {
        try {
          await root.abort(context, { background: true });
        } finally {
          await harness.close(context);
        }
      },
    };
  } catch (error) {
    await harness.close(context);
    throw error;
  }
}
