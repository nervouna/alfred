import { once } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";

import type { DirectDecision, DirectHost } from "../turn/direct.ts";
import type { LocalRequest } from "../turn/runtime.ts";

let resolved = 0;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("@anthropic-ai/claude-agent-sdk")) {
      resolved++;
      throw new Error("Unexpected SDK import");
    }
    return next(specifier, context);
  },
});
process.umask(0o077);
export type BoundaryFault = "replace-settings";
const [{ failPublish, paired, boundaryFault: requested, ...options }] = await once(process, "message");
const boundaryFault: BoundaryFault | undefined = requested;
const { openPrivateHome } = await import("./index.ts");
const { BotStore } = await import("../../bots/store.ts");
const { EventLog } = await import("../../events.ts");
const rename = fs.renameSync;
const interruptPublish = failPublish || boundaryFault === "replace-settings";
if (interruptPublish) {
  mock.method(fs, "renameSync", (from: string, to: string) => {
    if (interruptPublish && to === options.transport + "/live") {
      if (boundaryFault === "replace-settings") {
        const file = join(options.state, "workbench", "settings.json");
        fs.copyFileSync(file, file + ".other", fs.constants.COPYFILE_EXCL);
        rename(file + ".other", file);
      }
      throw new Error("Publication interrupted");
    }
    rename(from, to);
  });
}
const finished = Promise.withResolvers<void>();
let release = Promise.withResolvers<void>();
let releaseDirect = Promise.withResolvers<void>();
let direct: DirectHost | undefined;
const decisions = new Map<string, DirectDecision>();

function report({ provider, model, messages }: LocalRequest) {
  const turns = messages.map(entry => {
    const message = entry as { role: string; content: string | { text: string }[] };
    const content = typeof message.content === "string" ? [message.content] : message.content.map(part => part.text);
    return { role: message.role, content };
  });
  process.send?.({ provider, model, turns });
}

function control(message: string) {
  if (message === "close") finished.resolve();
  if (message === "release") release.resolve();
  if (message === "release-direct") releaseDirect.resolve();
  if (message === "withdraw") {
    decisions.clear();
    process.send?.(message);
  }
  if (message === "replace" && direct) {
    direct.script = () => ({ kind: "answer", text: "Unexpected script" });
    process.send?.(message);
  }
}
process.on("message", control);
try {
  if (paired) {
    for (const decision of paired.decisions) decisions.set(decision.command.clientId, decision);
    const store = new BotStore({
      file: join(options.directory, "bots.json"), events: new EventLog(join(options.transport, "private.jsonl")),
    });
    direct = {
      store, botId: paired.botId, tier: paired.tier, choice: paired.choice,
      current: id => decisions.get(id),
      async script(request) {
        releaseDirect = Promise.withResolvers<void>();
        report(request);
        await releaseDirect.promise;
        return { kind: "answer", text: "Take the bridge." };
      },
    };
  }
  const service = await openPrivateHome({
    direct, ...options,
    async answer(request: LocalRequest) {
      release = Promise.withResolvers<void>();
      report(request);
      await release.promise;
      return "Synthetic answer.";
    },
  }).catch((error: Error) => {
    const frames = error.stack?.match(/[a-z-]+\.ts:[0-9]+:[0-9]+/gi);
    process.send?.({ refused: true, frames });
  });
  if (service) {
    process.send?.({ command: service.command, workbench: service.workbench });
    await finished.promise;
    await Promise.all([service.close(), service.close()]);
    await service.close();
  }
} finally {
  process.off("message", control);
  mock.restoreAll();
}
if (resolved) throw new Error("Resolved the retired SDK");
