import { once } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";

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
const [{ failPublish, boundaryFault: requested, ...options }] = await once(process, "message");
const boundaryFault: BoundaryFault | undefined = requested;
const { openPrivateHome } = await import("./index.ts");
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
function control(message: string) {
  if (message === "close") finished.resolve();
  if (message === "release") release.resolve();
}
process.on("message", control);
try {
  const service = await openPrivateHome({
    ...options,
    async answer({ provider, model, messages }) {
      release = Promise.withResolvers<void>();
      const turns = messages.map(entry => {
        const message = entry as { role: string; content: string | { text: string }[] };
        const content = typeof message.content === "string" ? [message.content] : message.content.map(part => part.text);
        return { role: message.role, content };
      });
      process.send?.({ provider, model, turns });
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
