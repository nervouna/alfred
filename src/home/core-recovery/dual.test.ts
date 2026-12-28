import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { BotStore } from "../../bots/store.ts";
import { EventLog } from "../../events.ts";
import { inspectJournal } from "../journal/inspect.ts";
import { comparePairedHomes } from "../rollback/index.ts";
import { fixture } from "../service/fixture.ts";
import type { DirectDecision } from "../turn/direct.ts";
import { inspectHome } from "./index.ts";
import { inspectPairedHome } from "./paired.ts";

const commands = "commands.sqlite";
const core = "core.sqlite";
const invalid = { name: "Error", message: "Invalid frozen two-chat home" };
const primary = { provider: "cedar", model: "cedar-1", disclose: ["text"] } as const;
const maple = { provider: "maple", model: "maple-2", disclose: ["text"] } as const;
const first = { type: "message.send", clientId: "first", text: "  A \"quote\"\nthen 🛰️  " } as const;
const second = { ...first, clientId: "second", text: "More detail?" };
const walk = { type: "message.send", clientId: "walk", botId: "guide", text: " 滨河路\\north?\n" } as const;
const later = { ...walk, clientId: "later", text: "Another route?" };
const duplicate = { status: 200, body: { accepted: false, duplicate: true } };

function digest(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function selection(t: TestContext, choice: DirectDecision["choice"] = maple) {
  const f = fixture(t);
  const device = f.owner.id;
  const file = join(f.directory, "bots.json");
  const store = new BotStore({ file, events: new EventLog(join(f.scratch("events-"), "events.jsonl")) });
  const role = "PRIVATE-route\nUse \"paths\".";
  const equalCostLength = 396 + first.text.length - walk.text.length - "system:Guide\nLocal guide\n".length;
  const instructions = choice === primary ? role.padEnd(equalCostLength, "x") : role;
  const bot = store.create({
    id: walk.botId, name: "Guide", description: "Local guide", instructions,
    model: "haiku", tools: [], runBudgetUsd: 0.002,
  });
  const direct = {
    principal: "owner", deviceId: device, actor: "main", attended: true, origin: "paired-app",
    scope: "direct-text", role: "primary", bot, choice,
  } as const;
  const decisions: DirectDecision[] = [walk, later].map(command => ({
    ...direct, command: { ...command, input: "text" },
  }));
  const paired = { botId: bot.id, tier: bot.model, choice, decisions };
  const runCapMicros = 2000;
  const scope = digest(JSON.stringify([JSON.stringify({ ...direct, runCapMicros })]));
  const profile = {
    version: 1, profile: "paired-two-chat-text", principal: "owner", device, primary,
    direct: { bot, tier: bot.model, choice, scope, runCapMicros },
  };
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "two-chats-")));
  const copies: string[] = [];
  t.after(() => {
    for (const directory of copies) fs.chmodSync(directory, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  });

  function pin(directory: string) {
    function member(name: string) {
      const bytes = fs.readFileSync(join(directory, name));
      return { length: bytes.length, sha256: digest(bytes) };
    }
    return { [commands]: member(commands), [core]: member(core) };
  }

  function capture(change?: (directory: string) => void) {
    const directory = fs.mkdtempSync(join(root, "closed-"));
    copies.push(directory);
    for (const name of [commands, core]) fs.copyFileSync(join(f.directory, name), join(directory, name));
    change?.(directory);
    for (const name of fs.readdirSync(directory)) fs.chmodSync(join(directory, name), 0o400);
    fs.chmodSync(directory, 0o500);
    return { directory, manifest: { ...profile, files: pin(directory) } };
  }

  function ledger() {
    const db = new DatabaseSync(join(f.directory, core), { readOnly: true });
    try {
      return db.prepare("SELECT * FROM budget_attempts ORDER BY rowid").all().map(row => ({ ...row }));
    } finally {
      db.close();
    }
  }

  async function exercise() {
    const a = await f.start("create", { paired });
    const dispatch = a.next();
    assert.equal((await a.api("commands", first)).status, 202);
    await dispatch;
    await a.discard(walk, a.next());
    assert.deepEqual(await a.api("commands", walk), duplicate);
    assert.deepEqual(ledger().map(row => row.status), ["dispatched", "dispatched"]);
    a.releaseDirect();
    await a.until(6);
    a.release();
    const done = await a.until(8);
    const settings = await a.api("settings");
    assert.equal(settings.status, 200);
    await a.close();
    const settled = capture();

    const b = await f.start("resume", { paired });
    assert.deepEqual(await b.replay(), done);
    for (const command of [second, later]) {
      const next = b.next();
      assert.equal((await b.api("commands", command)).status, 202);
      await next;
    }
    b.release();
    const live = await b.until(14);
    await b.kill();
    const before = ledger();
    assert.deepEqual(before.map(row => row.status), ["settled", "settled", "settled", "dispatched"]);
    const c = await f.start("resume", { paired });
    const events = await c.until(15);
    assert.deepEqual(events.slice(0, 14), live);
    assert.equal((await c.api("settings")).status, 503);
    await c.close();
    const charges = ledger();
    assert.deepEqual(charges, [...before.slice(0, 3), { ...before[3], status: "unresolved", reason: "dispatched at restart" }]);
    assert.equal(f.attempts.length, 4);
    return { settled, events, charges, paid: settings.body.spentTodayUsd };
  }
  return { ...f, paired, capture, pin, ledger, exercise };
}

type Snapshot = ReturnType<ReturnType<typeof selection>["capture"]>;

function isolated(root: string, { directory, manifest }: Snapshot, expected: unknown) {
  for (const file of [
    "src/agent/secret.ts", "src/agent/external-confirm.ts", "src/agent/confirmation.ts", "src/agent/literal-text.ts",
    "src/api/schema.ts", "src/home/continuity/records.ts", "src/home/models/history.ts", "src/home/core-recovery/calls.ts",
    "src/home/core-recovery/selection.ts", "src/home/core-recovery/paired.ts", "src/home/core-recovery/dual.ts",
    "src/home/journal/inspect.ts", "src/home/journal/database.ts", "src/home/journal/records.ts", "node_modules/zod",
  ]) {
    fs.cpSync(new URL("../../../" + file, import.meta.url), join(root, file), { recursive: true });
  }
  const child = spawnSync(process.execPath, [
    "--permission", "--allow-fs-read=.", "--allow-fs-read=" + directory, "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync, writeFileSync } from "node:fs";
    import { Server, Socket } from "node:net";
    for (const name of ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"]) {
      assert.throws(() => import.meta.resolve(name), { code: "ERR_MODULE_NOT_FOUND" });
    }
    assert.equal(process.permission.has("child"), false);
    assert.equal(process.permission.has("worker"), false);
    assert.throws(() => writeFileSync("denied", ""), { code: "ERR_ACCESS_DENIED" });
    globalThis.fetch = Socket.prototype.connect = Server.prototype.listen = globalThis.setInterval = globalThis.setTimeout = assert.fail;
    const { inspectDualHome } = await import("./src/home/core-recovery/dual.ts");
    const { directory, manifest, expected } = JSON.parse(readFileSync(0, "utf8"));
    for (let i = 0; i < 2; i++) assert.ok(JSON.stringify(inspectDualHome(directory, manifest)) === expected);
    manifest.direct.bot.instructions += " altered";
    assert.throws(() => inspectDualHome(directory, manifest), { message: "Invalid frozen two-chat home" });
  `], {
    cwd: root, env: { HOME: root }, timeout: 30_000, encoding: "utf8",
    input: JSON.stringify({ directory, manifest, expected: JSON.stringify(expected) }),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
  assert.doesNotMatch(child.stderr, /PRIVATE-/);
}

test("two interleaved chats preserve the original inputs, delivery order and unresolved exposure in a cold process", async t => {
  const f = selection(t);
  const { settled, events, charges, paid } = await f.exercise();
  const snapshot = f.capture();
  const { directory, manifest } = snapshot;
  const { inspectDualHome } = await import("./dual.ts");
  const result = inspectDualHome(directory, manifest);
  const previous = inspectDualHome(settled.directory, settled.manifest);
  assert.deepEqual(result.events.slice(0, 6), previous.events);
  assert.deepEqual(result.turns.slice(0, 2), previous.turns);
  assert.equal(result.principal, "owner");
  assert.equal(result.device, f.owner.id);
  assert.deepEqual(result.events.map(event => event.kind), [
    "accepted", "claimed", "accepted", "claimed", "done", "done",
    "accepted", "claimed", "accepted", "claimed", "done", "stopped",
  ]);
  const offsets = [0, 1, 2, 3, 4, 6, 8, 9, 10, 11, 12, 14];
  assert.deepEqual(result.events.map(event => event.at), offsets.map(i => events[i]!.at));
  assert.deepEqual(result.events.map(event => event.runId), offsets.map(i => {
    const event = events[i]!;
    assert.ok(event.type === "run.updated" || event.type === "message.created");
    return event.type === "run.updated" ? event.data.id : event.data.runId;
  }));
  assert.deepEqual(result.turns.map(turn => turn.charge), charges);
  const inputs = [first, walk, second, later];
  const amounts = [7, 5, 13, 14].map((offset, index) => {
    const input = inputs[index]!;
    const turn = result.turns[index]!;
    const event = events[offset]!;
    assert.ok(event.type === "run.updated");
    const { id: runId, model, status, costUsd, botId = "alfred" } = event.data;
    const micros = Math.round(costUsd * 1_000_000);
    const direct = "botId" in input;
    const choice = direct ? maple : primary;
    assert.equal(botId, direct ? walk.botId : "alfred");
    assert.equal(model, choice.model);
    assert.deepEqual(turn.receipt, { runId, conversationId: botId, clientId: input.clientId });
    assert.deepEqual(turn.intent, { ...input, input: "text", botId });
    assert.deepEqual(turn.proposal.assignment, { principal: "owner", bot: botId, conversation: botId, role: "primary", turn: runId });
    assert.deepEqual(turn.proposal.choice, choice);
    assert.equal(turn.decision, "accept");
    assert.equal(turn.state, status);
    assert.equal(turn.call.id, charges[index]!.attemptId);
    assert.equal(turn.call.run, runId);
    assert.equal(turn.call.request, runId + ".0");
    assert.equal(turn.charge.runCapMicros, direct ? 2000 : 20_000);
    assert.deepEqual(turn.terminalCharge, { model, micros, unresolved: status === "stopped" });
    if (direct) {
      assert.equal(turn.route, null);
      const scope = manifest.direct.scope;
      const binding = digest(JSON.stringify([runId, scope, JSON.stringify(turn.intent)]));
      assert.deepEqual(turn.direct, { run: runId, scope, binding, tier: "haiku" });
    } else {
      assert.equal(turn.direct, null);
      assert.deepEqual(turn.route, {
        principal: "owner", bot: "alfred", device: f.owner.id, computer: "locked", choice, digest: digest(input.text),
      });
    }
    if (index === 3) {
      assert.equal(status, "stopped");
      assert.equal(turn.call.response, null);
      assert.deepEqual(turn.modelState, { status: "running", id: turn.call.id });
      assert.equal(turn.charge.actualMicros, null);
      assert.equal(turn.charge.maxMicros, micros);
    } else {
      assert.equal(status, "done");
      const reply = events[offset - 1]!;
      assert.ok(reply.type === "message.created" && reply.data.direction === "out");
      assert.deepEqual(turn.call.response, { kind: "answer", text: reply.data.text });
      assert.equal(turn.charge.actualMicros, micros);
    }
    return micros;
  });
  const [main, guide, more, held] = amounts as [number, number, number, number];
  assert.notEqual(main, guide);
  assert.equal((main + guide) / 1_000_000, paid);
  assert.deepEqual(previous.spend, { settledMicros: main + guide, outstandingMicros: 0, unresolved: false });
  assert.deepEqual(result.spend, { settledMicros: main + more + guide, outstandingMicros: held, unresolved: true });
  assert.deepEqual(result.chats, [
    { botId: "alfred", settledMicros: main + more, outstandingMicros: 0, unresolved: false },
    { botId: walk.botId, settledMicros: guide, outstandingMicros: held, unresolved: true },
  ]);
  assert.ok(!JSON.stringify(result).includes(f.owner.token));
  assert.ok(!JSON.stringify(result).includes(directory));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-|instructions|runBudgetUsd|credential|tokenSha256/);
  isolated(f.scratch("isolated-"), snapshot, result);
  assert.deepEqual(f.pin(directory), manifest.files);
  assert.deepEqual(f.pin(f.directory), manifest.files);
  assert.deepEqual(fs.readdirSync(directory).sort(), [commands, core]);
  for (const name of [commands, core]) assert.equal(fs.statSync(join(directory, name)).mode & 0o777, 0o400);
  assert.equal(fs.statSync(directory).mode & 0o777, 0o500);
  const d = await f.start("resume", { paired: f.paired });
  for (const command of inputs) assert.deepEqual(await d.api("commands", command), duplicate);
  assert.deepEqual(await d.replay(), events);
  await d.close();
  assert.deepEqual(f.ledger(), charges);
  assert.equal(f.attempts.length, 4);
});

test("independent selection and fresh digests cannot replace a caller, binding, receipt or charge", async t => {
  const f = selection(t, primary);
  await f.exercise();
  const { inspectDualHome } = await import("./dual.ts");
  const { directory, manifest } = f.capture();
  const { direct, device, files } = manifest;
  const result = inspectDualHome(directory, manifest);
  assert.ok(result.spend.unresolved);
  const [main, guide] = result.turns;
  assert.ok(main && guide && main.charge.actualMicros && guide.charge.actualMicros);
  assert.equal(main.charge.actualMicros, guide.charge.actualMicros);
  assert.equal(main.charge.model, guide.charge.model);
  const narrower = { version: 1, profile: "paired-text", principal: "owner", device, files };
  assert.throws(() => inspectPairedHome(directory, narrower), { message: "Invalid frozen paired home" });
  assert.throws(() => inspectHome(directory, manifest), { message: "Invalid frozen assignment" });
  assert.throws(() => inspectJournal(directory, manifest), { message: "Invalid frozen journal" });
  const homeId = randomUUID();
  const earlier = { directory, homeId, manifest: narrower };
  const later = { ...earlier, directory: f.capture().directory };
  assert.throws(() => comparePairedHomes(earlier, later), { message: "Invalid paired home comparison" });
  for (const wrong of [
    narrower, { ...manifest, version: 2 }, { ...manifest, principal: "other" }, { ...manifest, device: f.other.id },
    { ...manifest, primary: maple }, { ...manifest, primary: undefined }, { ...manifest, token: "PRIVATE-device" },
    { ...manifest, files: { ...files, [core]: { ...files[core], length: 1 } } },
    { ...manifest, files: { ...files, [commands]: { ...files[commands], sha256: "0".repeat(64) } } },
  ]) assert.throws(() => inspectDualHome(directory, wrong), invalid);
  for (const change of [
    { scope: undefined }, { scope: "0".repeat(64) }, { tier: "opus" }, { choice: maple }, { runCapMicros: 1999 },
    { choice: { ...primary, disclose: ["text", "tool"] } }, { bot: { ...direct.bot, id: "other" } },
    { bot: { ...direct.bot, instructions: "PRIVATE-other" } }, { bot: { ...direct.bot, runBudgetUsd: 0.001 } },
    { bot: { ...direct.bot, tools: ["WebFetch"] } }, { bot: { ...direct.bot, updatedAt: "2001-01-01T00:00:00.000Z" } },
  ]) assert.throws(() => inspectDualHome(directory, { ...manifest, direct: { ...direct, ...change } }), invalid);

  function tamper(file: string, sql: string) {
    const altered = f.capture(dir => {
      const db = new DatabaseSync(join(dir, file));
      try {
        db.exec(sql);
      } finally {
        db.close();
      }
    });
    assert.throws(() => inspectDualHome(altered.directory, altered.manifest), invalid, sql);
  }
  for (const sql of [
    "UPDATE gateway_routes SET route=(SELECT route FROM gateway_routes WHERE rowid=2) WHERE rowid=1",
    "UPDATE gateway_routes SET route=json_set(route,'$.device','other')",
    "UPDATE gateway_routes SET route=json_set(route,'$.choice.disclose[1]','tool')",
    "DELETE FROM gateway_routes WHERE rowid=1",
    "UPDATE journal_commands SET intent=json_set(intent,'$.text','different') WHERE clientId='walk'",
    "UPDATE journal_commands SET intent=json_set(intent,'$.input','voice') WHERE clientId='walk'",
    "UPDATE journal_commands SET conversationId='extra',intent=json_set(intent,'$.botId','extra') WHERE clientId='later'",
    "UPDATE journal_commands SET principal='other'",
    "UPDATE journal_events SET body=json_set(body,'$.text','other') WHERE id=5",
    "UPDATE journal_events SET id=13 WHERE id=5; UPDATE journal_events SET id=5 WHERE id=6; UPDATE journal_events SET id=6 WHERE id=13",
    "DELETE FROM journal_events WHERE id=12; UPDATE sqlite_sequence SET seq=11",
  ]) tamper(commands, sql);
  for (const sql of [
    "CREATE INDEX extra ON direct_turns(run)",
    "UPDATE direct_turns SET binding=(SELECT binding FROM direct_turns WHERE rowid=2) WHERE rowid=1",
    "UPDATE direct_turns SET scope='other'",
    "UPDATE direct_turns SET tier='opus'",
    "DELETE FROM direct_turns WHERE rowid=1",
    "INSERT INTO direct_turns SELECT 'other', scope, binding, tier FROM direct_turns WHERE rowid=1",
    "UPDATE turn_devices SET device='other' WHERE rowid=2",
    "UPDATE continuity_events SET record=json_set(record,'$.entry.text','changed') WHERE position=1",
    "DELETE FROM model_turns WHERE rowid=2",
    "UPDATE model_turns SET proposal=(SELECT id FROM model_proposals WHERE sequence=1) WHERE rowid=2",
    "UPDATE model_proposals SET decision='pending' WHERE sequence=2",
    "UPDATE model_proposals SET card=json_set(card,'$.assignment.role','specialist') WHERE sequence=2",
    "UPDATE model_proposals SET card=json_set(card,'$.choice.disclose[1]','tool') WHERE sequence=2",
    "UPDATE turn_calls SET response=NULL WHERE rowid=2",
    "UPDATE turn_calls SET run=(SELECT run FROM turn_calls WHERE rowid=1) WHERE rowid=2",
    "UPDATE turn_calls SET request='other.0' WHERE rowid=4",
    "UPDATE budget_attempts SET rowid=5 WHERE rowid=1; UPDATE budget_attempts SET rowid=1 WHERE rowid=2; UPDATE budget_attempts SET rowid=2 WHERE rowid=5",
    "UPDATE gateway_charges SET rowid=5 WHERE rowid=1; UPDATE gateway_charges SET rowid=1 WHERE rowid=2; UPDATE gateway_charges SET rowid=2 WHERE rowid=5",
    "UPDATE budget_attempts SET ownerId='other'",
    "UPDATE budget_attempts SET runId=(SELECT runId FROM budget_attempts WHERE rowid=1) WHERE rowid=2",
    "UPDATE budget_attempts SET actualMicros=actualMicros+1 WHERE rowid=2",
    "UPDATE budget_attempts SET actualMicros=actualMicros+1 WHERE rowid=2; UPDATE gateway_charges SET charge=json_set(charge,'$.micros',json_extract(charge,'$.micros')+1) WHERE rowid=1",
    "UPDATE budget_attempts SET runCapMicros=20000 WHERE rowid=2",
    "UPDATE budget_attempts SET maxMicros=maxMicros-1 WHERE rowid=3",
    "UPDATE budget_attempts SET maxMicros=maxMicros-1 WHERE rowid=4; UPDATE gateway_charges SET charge=json_set(charge,'$.micros',json_extract(charge,'$.micros')-1) WHERE rowid=4",
    "UPDATE budget_attempts SET maxMicros=maxMicros+1 WHERE rowid=2",
    "UPDATE budget_attempts SET status='settled',actualMicros=0,reason=NULL WHERE rowid=4",
    "UPDATE gateway_charges SET identity=(SELECT identity FROM gateway_charges WHERE rowid=2) WHERE rowid=1",
    "UPDATE gateway_charges SET charge=json_set(charge,'$.unresolved',json('false')) WHERE rowid=4",
    "DELETE FROM gateway_charges WHERE rowid=4",
  ]) tamper(core, sql);
  for (const extra of ["commands.sqlite-journal", "core.sqlite-wal", "bots.json"]) {
    const dirty = f.capture(dir => fs.writeFileSync(join(dir, extra), "PRIVATE-contents"));
    assert.throws(() => inspectDualHome(dirty.directory, dirty.manifest), invalid);
  }
  const prepare = DatabaseSync.prototype.prepare;
  let replaced = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (!replaced && sql.includes("budget_attempts")) {
      replaced = true;
      const file = join(directory, commands);
      const old = join(f.scratch("previous-"), commands);
      fs.chmodSync(directory, 0o700);
      fs.renameSync(file, old);
      fs.copyFileSync(old, file);
      fs.chmodSync(file, 0o400);
      fs.chmodSync(directory, 0o500);
    }
    return prepare.call(this, sql);
  });
  assert.throws(() => inspectDualHome(directory, manifest), invalid);
  assert.ok(replaced);
});
