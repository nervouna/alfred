import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { BotStore } from "../../bots/store.ts";
import { JobHub } from "../../computers/hub.ts";
import { EventLog } from "../../events.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { Deliveries } from "../gateway/events.ts";
import { Journal } from "../journal/index.ts";
import type { DirectDecision, DirectHost, DirectMessage } from "./direct.ts";
import { alpha, beta, initial, messages, policy } from "./fixtures.ts";
import { TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";
import type { LocalRequest, LocalScript, Response } from "./runtime.ts";

const command = { type: "message.send", input: "text", botId: "guide", clientId: "walk", text: "Ask Alfred about the park." } as const;
const primary = { clientId: "main", text: "PRIVATE-main" };
const choice = { ...beta, disclose: ["text"] } as const;

function provider(text: string) {
  const calls: LocalRequest[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Response>();
  const result = { kind: "answer", text } as const;
  const control = {
    calls, started: started.promise, finish: () => release.resolve(result),
    reply: (): Response | Promise<Response> => result,
    hold() { control.reply = () => release.promise; },
  };
  const script: LocalScript = request => {
    calls.push(request);
    started.resolve();
    return control.reply();
  };
  return Object.assign(control, { script });
}

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "direct-"));
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("computer", "computer");
  const hub = new JobHub();
  const file = join(directory, "bots.json");
  const store = new BotStore({ file, events: new EventLog(join(directory, "bots.jsonl")), now: policy.now });
  const bot = store.create({
    id: "guide", name: "Guide", description: "A local guide", instructions: "Walk slowly.", model: "haiku",
    runBudgetUsd: 0.002, tools: [],
  });
  store.create({ ...bot, id: "other", instructions: "PRIVATE-other" });
  const main = provider("PRIVATE-reply");
  const second = provider("Take the east path.");
  const limits = policy.limits();
  const grants = new Map<string, DirectDecision>();
  const direct: DirectHost = {
    store, botId: bot.id, tier: bot.model, choice, script: second.script,
    current: id => grants.get(id),
  };
  function grant(message: DirectMessage = command) {
    const approved: DirectDecision = {
      command: message, principal: "owner", origin: "paired-app", role: "primary", actor: "main", attended: true,
      scope: "direct-text", deviceId: owner.id, bot: store.get(bot.id)!, choice: direct.choice,
    };
    grants.set(message.clientId, structuredClone(approved));
    return message;
  }
  const homes: TurnHome[] = [];
  function openHome(direct?: DirectHost, token = owner.token, runCapMicros = 10_000) {
    const home = new TurnHome({
      directory, token, computer: { id: computer.id, hub, unlocked: () => false },
      policy: { now: policy.now, limits: () => limits }, runCapMicros, runtime: piRuntime(main.script), direct,
    });
    homes.push(home);
    return home;
  }
  function open(token = owner.token, runCapMicros = 10_000) {
    const home = openHome(direct, token, runCapMicros);
    const chat = home.direct;
    assert.ok(chat, "A configured home must expose the selected direct chat");
    function submit(message: DirectMessage = command) {
      const result = chat!.submit(grant(message));
      assert.equal(result.status, "accepted");
      return result.receipt.runId;
    }
    return { home, chat, submit };
  }
  t.after(async () => {
    main.finish();
    second.finish();
    for (const home of homes) await home.close();
    hub.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, devices, owner, computer, store, bot, main, second, limits, grants, grant, direct, open, openHome };
}

test("two main actors overlap with separate Pi requests and receipts in the same owner ledger", async t => {
  const baseline = setup(t);
  const standalone = baseline.openHome();
  assert.equal(standalone.direct, undefined);
  assert.equal(await standalone.drive(initial(standalone, primary)), "done");
  const followup = { ...primary, clientId: "again" };
  assert.equal(await standalone.drive(initial(standalone, followup)), "done");
  const isolated = baseline.main.calls.map(request => request.messages);
  assert.equal(isolated.length, 2);
  await standalone.close();
  const f = setup(t);
  f.main.hold();
  f.second.hold();
  const { home, chat, submit } = f.open();
  const app = new Deliveries(home, () => false);
  const run = initial(home, primary);
  const main = home.drive(run);
  await Promise.race([f.main.started, main]);
  assert.equal(f.main.calls.length, 1);
  const id = submit();
  assert.equal(chat.submit(command).status, "duplicate");
  assert.equal(chat.submit(f.grant({ ...command, clientId: "extra" })).status, "conflict");
  assert.equal(chat.submit(f.grant({ ...command, ...primary })).status, "conflict");
  assert.equal(home.submit({ clientId: command.clientId, text: command.text }).status, "conflict");
  assert.equal(home.submit(command).status, "unsupported");
  assert.equal(await home.stop(id), false);
  assert.equal(await chat.stop(run), false);
  assert.throws(() => home.inspect(id));
  assert.throws(() => chat.inspect(run));
  const work = chat.drive(id);
  const duplicate = chat.drive(id);
  await Promise.race([f.second.started, work]);
  assert.equal(f.second.calls.length, 1);
  const request = f.second.calls[0]!;
  assert.equal(request.provider, beta.provider);
  assert.equal(request.model, beta.model);
  assert.deepEqual(request.messages, [
    { role: "system", content: "Guide\nA local guide\nWalk slowly.", timestamp: 0 },
    { role: "user", content: command.text, timestamp: 0 },
  ]);
  assert.equal(f.main.calls[0]!.model, alpha.model);
  assert.deepEqual(f.main.calls[0]!.messages, isolated[0]);
  const attempt = chat.inspect(id).attempt!;
  assert.equal(attempt.status, "dispatched");
  assert.equal(attempt.model, beta.model);
  assert.equal(attempt.runCapMicros, 2000);
  assert.equal(attempt.runId, id);
  const { spend, attempts } = home.inspect(run);
  assert.equal(attempts[0]?.runCapMicros, 10_000);
  assert.notEqual(attempt.attemptId, attempts[0]?.attemptId);
  assert.deepEqual(spend.pending.map(a => a.attemptId).sort(), [attempt.attemptId, attempts[0]!.attemptId].sort());
  f.second.finish();
  assert.equal(await work, "done");
  assert.equal(await duplicate, "done");
  assert.equal(home.inspect(run).state, "running");
  const evidence = chat.inspect(id);
  assert.deepEqual(evidence.intent, command);
  assert.deepEqual(evidence.receipt, { clientId: command.clientId, conversationId: f.bot.id, runId: id });
  assert.deepEqual(evidence.choice, choice);
  assert.equal(evidence.tier, "haiku");
  assert.deepEqual(evidence.events.map(e => e.kind), ["accepted", "claimed", "done"]);
  assert.ok(evidence.events.every(e => e.conversationId === f.bot.id && e.principal === "owner" && e.runId === id));
  const done = evidence.events.at(-1);
  assert.ok(done?.kind === "done" && done.text === "Take the east path.");
  assert.equal(evidence.attempt?.status, "settled");
  assert.equal(evidence.attempt?.attemptId, attempt.attemptId);
  assert.deepEqual(evidence.charge, { model: beta.model, micros: evidence.attempt!.actualMicros, unresolved: false });
  f.main.finish();
  assert.equal(await main, "done");
  const total = BigInt(evidence.attempt!.actualMicros! + home.inspect(run).attempts[0]!.actualMicros!);
  assert.equal(home.inspect(run).spend.dayMicros, total);
  assert.equal(home.inspect(run).spend.monthMicros, total);
  assert.deepEqual(home.inspect(run).spend.pending, []);
  assert.doesNotMatch(JSON.stringify(app.readSince(0)), /Guide|path|walk/);
  await home.close();
  const next = f.open();
  assert.equal(next.chat.submit(command).status, "duplicate");
  assert.equal(await next.chat.drive(id), "done");
  assert.deepEqual(next.chat.inspect(id), evidence);
  assert.equal(next.home.inspect(run).spend.dayMicros, total);
  assert.equal(f.second.calls.length, 1);
  const nextId = next.submit({ ...command, clientId: "route", text: "And then?" });
  assert.equal(await next.chat.drive(nextId), "done");
  const history = messages(f.second.calls[1]!);
  assert.deepEqual(history.map(entry => entry.role), ["system", "user", "assistant", "user"]);
  assert.deepEqual(history[0], request.messages[0]);
  assert.deepEqual(history[1], request.messages[1]);
  assert.deepEqual(history[2]?.content, [{ type: "text", text: done.text }]);
  assert.equal(history[3]?.content, "And then?");
  assert.doesNotMatch(JSON.stringify(f.second.calls), /PRIVATE-|toolsAdded|grants|deviceId/);
  const again = initial(next.home, followup);
  assert.equal(await next.home.drive(again), "done");
  assert.deepEqual(f.main.calls.map(request => request.messages), isolated);
  for (const text of [f.bot.name, f.bot.description, f.bot.instructions, command.text, done.text, "And then?"]) {
    assert.ok(!JSON.stringify(f.main.calls).includes(text));
  }
});

test("only the paired app with the exact host decision can address one existing text-only bot", async t => {
  const f = setup(t);
  assert.throws(() => f.open(f.computer.token), /Paired owner/);
  f.direct.botId = "alfred";
  assert.throws(() => f.open(), /distinct bot/);
  f.direct.botId = f.bot.id;
  const { home, chat } = f.open();
  assert.equal(chat.submit(command).status, "unsupported");
  f.grant();
  const grant = f.grants.get(command.clientId)!;
  for (const change of [
    { principal: "other" }, { origin: "assistant" }, { actor: "helper" }, { attended: false },
    { role: "specialist" }, { scope: "ask" }, { deviceId: f.computer.id },
    { command: { ...command, text: "Changed" } }, { bot: { ...f.bot, model: "opus" } },
    { bot: { ...f.bot, instructions: "Changed" } }, { choice: { ...choice, model: alpha.model } },
    { choice: undefined }, { choice: beta },
  ]) {
    f.grants.set(command.clientId, { ...grant, ...change } as DirectDecision);
    assert.equal(chat.submit(command).status, "unsupported");
  }
  for (const change of [
    { botId: "other" }, { botId: "alfred" }, { botId: undefined }, { input: "voice" }, { input: undefined },
    { text: "/stop" }, { text: f.owner.token }, { text: "Bearer placeholder" }, { text: "a\0b" },
    { actor: "main" }, { files: [{ path: "inbox/private.md", kind: "file" }] },
  ]) {
    const message = { ...command, ...change } as DirectMessage;
    assert.equal(chat.submit(f.grant(message)).status, "unsupported");
  }
  f.store.update(f.bot.id, { tools: ["WebFetch"] });
  assert.equal(chat.submit(f.grant()).status, "unsupported");
  f.store.update(f.bot.id, { tools: [], instructions: f.owner.token });
  assert.equal(chat.submit(f.grant()).status, "unsupported");
  f.store.update(f.bot.id, { instructions: "Walk.", model: "opus" });
  assert.equal(chat.submit(f.grant()).status, "unsupported");
  assert.deepEqual(home.events(0), []);
  assert.deepEqual(f.second.calls, []);
  assert.deepEqual(f.main.calls, []);
});

test("admission survives reopen and rejects a replacement device, destination or bot revision", async t => {
  const f = setup(t);
  const first = f.open();
  const id = first.submit();
  const evidence = first.chat.inspect(id);
  assert.equal(evidence.state, "accepted");
  assert.equal(evidence.attempt, undefined);
  await first.home.close();
  assert.throws(() => first.chat.inspect(id), /closed/);
  assert.throws(() => first.chat.submit(command), /closed/);
  const other = f.devices.createDevice("tablet");
  const replacement = f.open(other.token);
  f.grants.get(command.clientId)!.deviceId = other.id;
  assert.equal(replacement.chat.submit(command).status, "conflict");
  assert.throws(() => replacement.chat.inspect(id));
  assert.equal(await replacement.chat.stop(id), false);
  await replacement.home.close();
  f.direct.choice = { ...alpha, disclose: ["text"] };
  const moved = f.open();
  assert.equal(moved.chat.submit(f.grant()).status, "conflict");
  await moved.home.close();
  f.direct.choice = choice;
  const resumed = f.open();
  assert.equal(resumed.chat.submit(f.grant()).status, "duplicate");
  assert.deepEqual(resumed.chat.inspect(id), evidence);
  assert.equal(await resumed.chat.drive(id), "done");
  const revised = resumed.submit({ ...command, clientId: "revised" });
  await resumed.home.close();
  const changed = f.store.update(f.bot.id, { instructions: "Take the bus." });
  assert.equal(changed.updatedAt, f.bot.updatedAt);
  const next = f.open();
  assert.equal(next.chat.submit(f.grant({ ...command, clientId: "revised" })).status, "conflict");
  assert.equal(await next.chat.drive(revised), "stopped");
  assert.equal(next.chat.inspect(revised).attempt, undefined);
  const fresh = next.submit({ ...command, clientId: "fresh", text: "Now?" });
  assert.equal(await next.chat.drive(fresh), "done");
  assert.equal(f.second.calls.length, 2);
  assert.equal(f.second.calls[1]?.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(f.second.calls[1]), /east path|Walk slowly/);
  await next.home.close();
  f.direct.choice = { ...alpha, disclose: ["text"] };
  const switched = f.open();
  const newer = switched.submit({ ...command, clientId: "newer", text: "Here?" });
  assert.equal(await switched.chat.drive(newer), "done");
  assert.equal(f.second.calls[2]?.model, alpha.model);
  assert.equal(f.second.calls[2]?.messages.length, 2);
});

for (const change of ["device", "grant", "revision", "model"] as const) {
  test("a late answer cannot publish after a change of " + change, async t => {
    const f = setup(t);
    f.second.hold();
    const { chat, submit, home } = f.open();
    const id = submit();
    const work = chat.drive(id);
    await Promise.race([work, f.second.started]);
    const pending = chat.inspect(id).attempt!;
    assert.equal(pending.status, "dispatched");
    if (change === "device") f.devices.revokeDevice(f.owner.id);
    if (change === "grant") f.grants.delete(command.clientId);
    if (change === "revision") f.store.update(f.bot.id, { runBudgetUsd: 0.0001 });
    if (change === "model") f.direct.choice = { ...alpha, disclose: ["text"] };
    f.second.finish();
    assert.equal(await work, "stopped");
    if (change === "device") {
      assert.throws(() => chat.inspect(id), /closed/);
    } else {
      assert.equal(chat.inspect(id).attempt?.status, "settled");
      assert.deepEqual(chat.inspect(id).events.map(e => e.kind), ["accepted", "claimed", "stopped"]);
      assert.equal(await chat.drive(id), "stopped");
      assert.deepEqual(home.events(0), []);
    }
    assert.equal(f.second.calls.length, 1);
  });
}

for (const first of ["main", "direct"] as const) {
  test("stopping " + first + " leaves the concurrent actor running", async t => {
    const f = setup(t);
    f.main.hold();
    f.second.hold();
    const { home, chat, submit } = f.open();
    const run = initial(home, primary);
    const id = submit();
    const main = home.drive(run);
    const other = chat.drive(id);
    await Promise.all([Promise.race([main, f.main.started]), Promise.race([other, f.second.started])]);
    assert.equal(home.inspect(run).spend.pending.length, 2);
    const stopping = first === "main" ? home.stop(run) : chat.stop(id);
    assert.equal(home.inspect(run).state, first === "main" ? "stopped" : "running");
    assert.equal(chat.inspect(id).state, first === "direct" ? "stopped" : "running");
    const before = chat.inspect(id);
    if (first === "direct") {
      assert.deepEqual(before.charge, { model: beta.model, micros: before.attempt!.maxMicros, unresolved: true });
    }
    f.main.finish();
    f.second.finish();
    assert.equal(await stopping, true);
    assert.equal(await main, first === "main" ? "stopped" : "done");
    assert.equal(await other, first === "direct" ? "stopped" : "done");
    if (first === "direct") assert.deepEqual(chat.inspect(id).charge, before.charge);
    assert.equal(home.events(0).filter(e => e.kind === "done").length, Number(first !== "main"));
    assert.equal(chat.inspect(id).events.filter(e => e.kind === "done").length, Number(first !== "direct"));
    assert.equal(f.main.calls.length, 1);
    assert.equal(f.second.calls.length, 1);
  });

  for (const period of ["dayMicros", "monthMicros"] as const) {
    test(first + " holds the last " + period + " reservation", async t => {
      const f = setup(t);
      const { home, chat, submit } = f.open();
      const run = initial(home, primary);
      const id = submit();
      const held = first === "main" ? f.main : f.second;
      held.hold();
      const work = first === "main" ? home.drive(run) : chat.drive(id);
      await Promise.race([work, held.started]);
      const pending = home.inspect(run).spend.pending;
      assert.equal(pending.length, 1);
      f.limits[period] = pending[0]!.maxMicros;
      assert.equal(first === "main" ? await chat.drive(id) : await home.drive(run), "waiting");
      assert.deepEqual(home.inspect(run).spend.pending, pending);
      assert.equal(f.main.calls.length + f.second.calls.length, 1);
      held.finish();
      assert.equal(await work, "done");
      assert.deepEqual(home.inspect(run).spend.pending, []);
    });
  }
}

for (const fault of ["missing", "excess", "closed"] as const) {
  test("a " + fault + " direct receipt blocks both conversations after restart", async t => {
    const f = setup(t);
    if (fault === "missing") f.second.reply = () => { throw new Error("No receipt"); };
    if (fault === "excess") f.second.reply = () => ({ kind: "answer", text: "abc".repeat(2400) });
    if (fault === "closed") f.second.hold();
    const first = f.open();
    const id = first.submit();
    const work = first.chat.drive(id);
    await Promise.race([work, f.second.started]);
    assert.equal(f.second.calls.length, 1);
    if (fault === "closed") await first.home.close();
    assert.equal(await work, fault === "closed" ? "stopped" : "waiting");
    await first.home.close();
    const { home, chat, submit } = f.open();
    f.second.finish();
    const evidence = chat.inspect(id);
    assert.equal(evidence.attempt?.status, "unresolved");
    assert.equal(evidence.attempt?.reason, fault === "excess" ? "excess" : "missing");
    assert.equal(chat.submit(command).status, "duplicate");
    assert.equal(await chat.drive(id), evidence.state);
    assert.ok(!evidence.events.some(e => e.kind === "done"));
    if (evidence.state === "waiting") assert.equal(await chat.stop(id), true);
    const run = initial(home, primary);
    assert.equal(await home.drive(run), "waiting");
    const next = submit({ ...command, clientId: "next" });
    assert.equal(await chat.drive(next), "waiting");
    assert.deepEqual(home.inspect(run).spend.pending, [evidence.attempt]);
    assert.equal(f.second.calls.length, 1);
    assert.deepEqual(f.main.calls, []);
  });
}

test("a narrow run limit and unresolved primary charge each prevent direct dispatch", async t => {
  const f = setup(t);
  f.store.update(f.bot.id, { runBudgetUsd: 0.0005 });
  const { home, chat, submit } = f.open();
  const id = submit();
  assert.equal(await chat.drive(id), "waiting");
  assert.equal(chat.inspect(id).attempt, undefined);
  assert.equal(await chat.stop(id), true);
  f.store.update(f.bot.id, { runBudgetUsd: 0.002 });
  f.main.reply = () => { throw new Error("Lost receipt"); };
  const run = initial(home, primary);
  assert.equal(await home.drive(run), "waiting");
  const next = submit({ ...command, clientId: "next" });
  assert.equal(await chat.drive(next), "waiting");
  assert.equal(home.inspect(run).spend.pending[0]?.status, "unresolved");
  assert.deepEqual(f.second.calls, []);
});

test("a provider cannot use a tool, speak as a child or deliver private content", async t => {
  const f = setup(t);
  const { home, chat, submit } = f.open();
  for (const response of [
    { kind: "write", input: { computer: f.computer.id, path: "notes/no", content: "no" } },
    { kind: "read", input: { file_path: "notes/private" } },
    { kind: "answer", text: "Hi", actor: "child" },
    { kind: "answer", text: f.owner.token },
    { kind: "refusal" },
  ] as const) {
    const id = submit({ ...command, clientId: "unsupported-" + f.second.calls.length });
    f.second.reply = () => response;
    assert.equal(await chat.drive(id), "waiting");
    assert.equal(await chat.drive(id), "waiting");
    assert.equal(chat.inspect(id).attempt?.status, "settled");
    assert.ok(!chat.inspect(id).events.some(e => e.kind === "done"));
    assert.equal(await chat.stop(id), true);
  }
  assert.equal(f.second.calls.length, 5);
  assert.deepEqual(home.events(0), []);
});

for (const stage of ["inbound", "device", "binding", "proposal", "claimed"] as const) {
  test("recovery preserves the original command after interruption at " + stage, async t => {
    const f = setup(t);
    const first = f.open();
    const id = first.submit();
    const original = first.chat.inspect(id);
    await first.home.close();
    const db = new DatabaseSync(join(f.directory, "core.sqlite"));
    const commands = new DatabaseSync(join(f.directory, "commands.sqlite"));
    try {
      if (stage === "claimed") {
        assert.equal(new Journal(commands).claim("owner", id).status, "applied");
      } else {
        db.prepare("DELETE FROM model_turns WHERE turn = ?").run(id);
        if (stage === "proposal") db.exec("UPDATE model_proposals SET decision = 'pending'");
        else db.exec("DELETE FROM model_proposals");
        if (stage === "inbound" || stage === "device") db.prepare("DELETE FROM direct_turns WHERE run = ?").run(id);
        if (stage === "inbound") db.prepare("DELETE FROM turn_devices WHERE run = ?").run(id);
      }
    } finally {
      db.close();
      commands.close();
    }
    const { home, chat, submit } = f.open();
    assert.deepEqual(chat.interrupted, {
      runId: id, reason: stage === "claimed" ? "interrupted" : "incomplete-admission",
    });
    assert.equal(chat.submit(command).status, stage === "claimed" ? "duplicate" : "conflict");
    assert.equal(home.submit({ clientId: command.clientId, text: command.text }).status, "conflict");
    if (stage === "inbound") assert.throws(() => chat.drive(id));
    else assert.equal(await chat.drive(id), "stopped");
    assert.deepEqual(f.second.calls, []);
    assert.deepEqual(f.main.calls, []);
    const next = submit({ ...command, clientId: "new", text: "Next" });
    assert.equal(await chat.drive(next), "done");
    assert.equal(f.second.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(f.second.calls), /Ask Alfred/);
    await home.close();
    const records = new DatabaseSync(join(f.directory, "commands.sqlite"));
    try {
      const recovered = new Journal(records).get("owner", f.bot.id, id);
      assert.equal(recovered?.state, "stopped");
      assert.deepEqual(recovered?.receipt, original.receipt);
      assert.deepEqual(recovered?.intent, original.intent);
    } finally {
      records.close();
    }
  });
}

for (const winner of ["direct", "main"] as const) {
  test("the first " + winner + " receipt owns the client id across chats and restart", async t => {
    const f = setup(t);
    const first = f.open();
    const same = { clientId: command.clientId, text: command.text };
    const direct = f.grant();
    const id = winner === "direct" ? first.submit() : initial(first.home, same);
    function check({ home, chat }: typeof first) {
      const main = home.submit(same);
      const bot = chat.submit(direct);
      assert.equal(main.status, winner === "main" ? "duplicate" : "conflict");
      assert.equal(bot.status, winner === "direct" ? "duplicate" : "conflict");
      if (main.status === "duplicate") assert.equal(main.receipt.runId, id);
      if (bot.status === "duplicate") assert.equal(bot.receipt.runId, id);
    }
    check(first);
    await first.home.close();
    const next = f.open();
    check(next);
    assert.equal(winner === "direct" ? await next.chat.drive(id) : await next.home.drive(id), "done");
    assert.equal(f.second.calls.length, Number(winner === "direct"));
    assert.equal(f.main.calls.length, Number(winner === "main"));
  });
}

test("a lost submitter retires an admitted command without transferring it to a new device", async t => {
  const f = setup(t);
  const first = f.open();
  const id = first.submit();
  await first.home.close();
  f.devices.revokeDevice(f.owner.id);
  const replacement = f.devices.createDevice("tablet");
  const next = f.open(replacement.token);
  assert.deepEqual(next.chat.interrupted, { runId: id, reason: "lost-device" });
  const grant = f.grants.get(command.clientId)!;
  grant.deviceId = replacement.id;
  assert.equal(next.chat.submit(command).status, "conflict");
  assert.throws(() => next.chat.drive(id));
  assert.throws(() => next.chat.inspect(id));
  assert.deepEqual(f.second.calls, []);
  const fresh = { ...command, clientId: "fresh", text: "A different walk" };
  f.grants.set("fresh", { ...grant, command: fresh });
  const result = next.chat.submit(fresh);
  assert.equal(result.status, "accepted");
  assert.equal(await next.chat.drive(result.receipt.runId), "done");
  assert.equal(f.second.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(f.second.calls), /Ask Alfred/);
});
