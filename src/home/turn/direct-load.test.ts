import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a home without either engine can inspect and stop a direct request without dispatch or fallback", async t => {
  const denied: string[] = [];
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (/^(@anthropic-ai\/claude-agent-sdk|@earendil-works\/|pi-|chord-1-7)/.test(name)) {
        denied.push(name);
        throw new Error("Engine unavailable");
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const { TurnHome } = await import("./index.ts");
  const { fakeRuntime } = await import("./fake.ts");
  const { BotStore } = await import("../../bots/store.ts");
  const { JobHub } = await import("../../computers/hub.ts");
  const { EventLog } = await import("../../events.ts");
  const { DeviceStore } = await import("../../workbench/devices.ts");
  const directory = mkdtempSync(join(tmpdir(), "direct-load-"));
  const hub = new JobHub();
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("scratch", "computer");
  const store = new BotStore({ file: join(directory, "bots.json"), events: new EventLog(join(directory, "bots.jsonl")) });
  const bot = store.create({
    id: "guide", name: "Guide", description: "Local guide", instructions: "Walk.", model: "haiku", runBudgetUsd: 1, tools: [],
  });
  const command = { type: "message.send", input: "text", clientId: "walk", botId: bot.id, text: "Where?" } as const;
  const choice = { provider: "maple", model: "maple-2", disclose: ["text"] } as const;
  const fallback = t.mock.fn(() => ({ kind: "answer", text: "Main" } as const));
  const script = t.mock.fn(() => ({ kind: "answer", text: "Guide" } as const));
  const options = {
    directory, token: owner.token, runCapMicros: 10_000, runtime: fakeRuntime(fallback),
    computer: { id: computer.id, hub, unlocked: () => false },
    policy: { now: () => new Date("2026-01-01Z"), limits: () => ({ timeZone: "UTC", dayMicros: 20_000, monthMicros: 30_000 }) },
  };
  const standalone = new TurnHome(options);
  assert.equal(standalone.direct, undefined);
  await standalone.close();
  const home = new TurnHome({
    ...options,
    direct: {
      store, botId: bot.id, tier: bot.model, choice, script,
      current: () => ({
        principal: "owner", deviceId: owner.id, origin: "paired-app", actor: "main", role: "primary",
        scope: "direct-text", attended: true, command, bot, choice,
      }),
    },
  });
  t.after(async () => {
    await home.close();
    hub.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const chat = home.direct!;
  const result = chat.submit(command);
  assert.equal(result.status, "accepted");
  const { runId } = result.receipt;
  const accepted = chat.inspect(runId);
  assert.equal(accepted.state, "accepted");
  assert.deepEqual(denied.slice(), []);
  await assert.rejects(chat.drive(runId), /Direct runtime unavailable/);
  assert.ok(denied.some(name => name.startsWith("@earendil-works/")));
  assert.deepEqual(chat.inspect(runId), accepted);
  assert.deepEqual(home.events(0), []);
  assert.equal(chat.submit(command).status, "duplicate");
  assert.equal(await chat.stop(runId), true);
  const stopped = chat.inspect(runId);
  assert.deepEqual(stopped.events.map(event => event.kind), ["accepted", "stopped"]);
  assert.deepEqual(stopped.charge, { model: choice.model, micros: 0, unresolved: false });
  assert.equal(stopped.attempt, undefined);
  assert.equal(await chat.drive(runId), "stopped");
  assert.deepEqual(readdirSync(join(directory, "engines")), []);
  assert.equal(script.mock.callCount(), 0);
  assert.equal(fallback.mock.callCount(), 0);
});
