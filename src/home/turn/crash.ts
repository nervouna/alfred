import assert from "node:assert/strict";
import { once } from "node:events";
import { mock } from "node:test";
import { setTimeout } from "node:timers/promises";

import { JobHub } from "../../computers/hub.ts";
import { ContinuityStore } from "../continuity/store.ts";
import { command, initial, model, policy } from "./fixtures.ts";
import { TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";
import type { LocalRequest } from "./runtime.ts";

const [{ directory, token, computer, at }] = await once(process, "message");
const calls: LocalRequest[] = [];
const hub = new JobHub();
async function pause() {
  const { card } = home.inspect(runId);
  if (at === "card") assert.ok(card);
  process.send?.({ runId, card, calls: calls.length });
  await setTimeout(20_000);
}
const engine = piRuntime(async (request, signal) => {
  if (at === "card") return model(computer, calls)(request, signal);
  calls.push(request);
  if (at === "dispatch") await pause();
  return { kind: "answer", text: "Committed by Pi." };
}, pause);
const home = new TurnHome({
  directory, token, policy, runCapMicros: 20_000, computer: { id: computer, hub, unlocked: () => true },
  runtime: {
    abort: engine.abort,
    async drive(host) {
      const result = await engine.drive(host);
      if (at === "answer" && result.kind === "answer") await pause();
      return result;
    },
  },
});
function resumeWrite() {
  const admission = home.submit(command);
  assert.equal(admission.status, "duplicate");
  const record = ContinuityStore.prototype.record;
  mock.method(ContinuityStore.prototype, "record", function (this: ContinuityStore, ...args: Parameters<typeof record>) {
    if (args[2].kind === "verified") {
      process.send?.({ runId, calls: calls.length });
      process.kill(process.pid, "SIGSTOP");
      throw new Error("Interrupted before verification");
    }
    return record.apply(this, args);
  });
  return admission.receipt.runId;
}
const runId = at === "verification" ? resumeWrite() : initial(home);
try {
  const state = await home.drive(runId);
  assert.fail("Writer ended before interruption: " + state + " " + home.inspect(runId).pending?.text);
} finally {
  await home.close();
  hub.close();
}
