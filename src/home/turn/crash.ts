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
  process.send?.({ runId, card, calls: responses ? requests : calls.length });
  await setTimeout(20_000);
}
const responses = at === "responses" || at === "configured";
const choice = {
  provider: "synthetic-responses", model: "gpt-6-luna", disclose: ["text", "agreement", "project"],
} as const;
let requests = 0;
async function fixture() {
  requests++;
  const item = {
    type: "message", role: "assistant", status: "completed", id: "PRIVATE-result",
    content: [{ type: "output_text", text: "Committed by Pi." }],
  };
  const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15 };
  const output = { type: "response.output_item.done", output_index: 0, item };
  const done = { type: "response.completed", response: { status: "completed", output: [item], usage } };
  return new Response([output, done].map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
async function responseEngine() {
  const { piResponsesRuntime } = await import("./pi.ts");
  if (at === "configured") {
    assert.throws(() => piResponsesRuntime(fixture), /environment/i);
    process.send?.({ calls: requests });
    await setTimeout(20_000);
  }
  return piResponsesRuntime(fixture);
}
const engine = responses ? await responseEngine() : piRuntime(async (request, signal) => {
  if (at === "card") return model(computer, calls)(request, signal);
  calls.push(request);
  if (at === "dispatch") await pause();
  return { kind: "answer", text: "Committed by Pi." };
}, pause);
const home = new TurnHome({
  directory, token, policy, runCapMicros: 20_000, computer: { id: computer, hub, unlocked: () => true },
  runtime: {
    ...engine,
    async drive(host) {
      const result = await engine.drive(host);
      if ((at === "answer" || responses) && result.kind === "answer") await pause();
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
function start() {
  if (at === "verification") return resumeWrite();
  if (!responses) return initial(home);
  const admission = home.submit(command, choice);
  assert.equal(admission.status, "accepted");
  const { runId } = admission.receipt;
  home.bindDestination(runId, choice);
  return runId;
}
const runId = start();
try {
  const state = await home.drive(runId);
  assert.fail("Writer ended before interruption: " + state + " " + home.inspect(runId).pending?.text);
} finally {
  await home.close();
  hub.close();
}
