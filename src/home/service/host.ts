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
export type BoundaryFault = "replace-settings" | "unlist-after-bot-read";
const [{ failPublish, paired, approval, catalogApproval, fault, faultyRead, recording, replies, revokeOnPublish, observer, boundaryFault: requested, ...options }] =
  await once(process, "message");
const boundaryFault: BoundaryFault | undefined = requested;
const { openPrivateHome } = await import("./index.ts");
const { BotStore } = await import("../../bots/store.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
let listing = approval;
let catalogs = catalogApproval;
let unlistOnCatalog = false;
let withdrawAfterApproval = false;
let checkingList = false;
if (faultyRead || fault || boundaryFault === "unlist-after-bot-read") {
  const read = fs.readFileSync;
  mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, encoding?: BufferEncoding) => {
    if (fault && path === join(options.state, "workbench", fault.name + ".json")) {
      if (fault.action === "different-bots" || fault.action === "malformed") {
        fs.writeFileSync(path + ".other", fault.contents, { mode: 0o600, flag: "wx" });
        fs.renameSync(path + ".other", path);
      }
      if (fault.action === "failure") throw new Error("List read failed");
      if (fault.action === "withdraw") catalogs = undefined;
      if (fault.action === "substitute") return JSON.stringify({ timeZone: "UTC", [fault.name]: [] });
    }
    if (path === join(options.state, "workbench", "bots.json")) {
      if (faultyRead === "failure") throw new Error("Directory read failed");
      if (faultyRead === "revoke") listing = undefined;
      if (faultyRead === "replace") return JSON.stringify({ bots: [{ ...approval.bot, instructions: "Unlisted role" }] });
    }
    const result = encoding === undefined ? read(path) : read(path, encoding);
    if (fault && path === join(options.state, "workbench", fault.name + ".json")) {
      checkingList = true;
      if (fault.action === "withdraw-after-approval") withdrawAfterApproval = true;
      if (fault.action === "device") {
        new DeviceStore(join(options.directory, "devices")).revokeDevice(options.owner.id);
      }
      if (fault.action === "source" || fault.action === "mirror") {
        const file = fault.action === "source" ? join(options.directory, "bots.json") : path;
        fs.copyFileSync(file, file + ".other", fs.constants.COPYFILE_EXCL);
        fs.renameSync(file + ".other", file);
      }
    }
    if (checkingList && fault.after && path === join(options.directory, fault.after)) {
      checkingList = false;
      if (fault.action === "move") fs.renameSync(join(options.directory, fault.name + ".json"), fault.moved);
      if (fault.action === "withdraw-late") catalogs = undefined;
      if (fault.action === "unlist-late") listing = undefined;
    }
    if (checkingList && fault.action === "swap-settings" && typeof path === "number") {
      const root = join(options.state, "workbench");
      if (fs.fstatSync(path).ino === fs.lstatSync(join(root, "ideas.json")).ino) {
        checkingList = false;
        const settings = join(root, "settings.json");
        fs.copyFileSync(settings, settings + ".other", fs.constants.COPYFILE_EXCL);
        fs.renameSync(settings + ".other", settings);
      }
    }
    if (boundaryFault === "unlist-after-bot-read" && path === join(options.state, "workbench", "bots.json")) {
      unlistOnCatalog = true;
    }
    return result;
  });
}
const rename = fs.renameSync;
const interruptPublish = failPublish || boundaryFault === "replace-settings";
if (interruptPublish || revokeOnPublish) {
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
    if (revokeOnPublish && to.endsWith(".mp3")) {
      const devices = new DeviceStore(join(options.directory, "devices"));
      devices.revokeDevice(options.owner.id);
      if (revokeOnPublish === "replace") {
        fs.writeFileSync(to + ".other", Buffer.from([0, 99, 255]), { mode: 0o600, flag: "wx" });
        rename(to + ".other", to);
      }
    }
  });
}
const finished = Promise.withResolvers<void>();
let release = Promise.withResolvers<void>();
let releaseDirect = Promise.withResolvers<void>();
let direct: DirectHost | undefined;
const decisions = new Map<string, DirectDecision>();
const reads: string[] = [];
const calls: unknown[] = [];
const pending: PromiseWithResolvers<boolean>[] = [];
let waiting: number | undefined;

function observed() {
  if (waiting === undefined || reads.length < waiting) return;
  waiting = undefined;
  process.send?.({ reads, calls });
}

const witness = {
  observe(id: string) {
    reads.push(id);
    observed();
    if (observer === "throw") throw new Error("Observer failed");
    if (observer === "reject") return Promise.reject(new Error("Observer rejected"));
    if (observer === "stall") return Promise.withResolvers<void>().promise;
  },
  record(request: unknown) {
    calls.push(request);
    const gate = Promise.withResolvers<boolean>();
    pending.push(gate);
    return gate.promise;
  },
};

function report({ provider, model, messages }: LocalRequest) {
  const turns = messages.map(entry => {
    const message = entry as { role: string; content: string | { text: string }[] };
    const content = typeof message.content === "string" ? [message.content] : message.content.map(part => part.text);
    return { role: message.role, content };
  });
  process.send?.({ provider, model, turns });
}

type RecordingResult = { attempt: number; success: boolean };

function control(message: string | { reads: number } | RecordingResult | RecordingResult[]) {
  if (typeof message !== "string") {
    if ("reads" in message) {
      waiting = message.reads;
      observed();
    } else {
      const results = Array.isArray(message) ? message : [message];
      for (const { attempt, success } of results) pending[attempt - 1]!.resolve(success);
    }
    return;
  }
  if (message === "close") finished.resolve();
  if (message === "release") release.resolve();
  if (message === "release-direct") releaseDirect.resolve();
  if (message === "unlist") {
    listing = undefined;
    process.send?.(message);
  }
  if (message === "hide-catalogs") {
    catalogs = undefined;
    process.send?.(message);
  }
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
    direct, ...options, ...(recording === true && { speech: witness }),
    ...(approval !== undefined && { listing: () => listing }),
    ...(catalogApproval !== undefined && { catalogs: () => {
      if (unlistOnCatalog) {
        unlistOnCatalog = false;
        listing = undefined;
        process.send?.("listing-withdrawn");
      }
      const current = catalogs;
      if (withdrawAfterApproval) catalogs = undefined;
      return current;
    } }),
    async answer(request: LocalRequest) {
      release = Promise.withResolvers<void>();
      report(request);
      await release.promise;
      return replies?.shift() ?? "Synthetic answer.";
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
