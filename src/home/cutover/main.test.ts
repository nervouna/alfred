import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { after, test } from "node:test";
import { setTimeout } from "node:timers/promises";

const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "home-entry-")));
const source = join(base, "original");
const directory = join(base, "writer");
const state = join(source, "state");
const workspace = join(source, "workspace");
const mirror = join(state, "workbench");
const now = new Date().toISOString();
const day = now.slice(0, 10);
const month = day.slice(0, 7);
const model = "gpt-6.3-astra";
const prior = { model: "opus", spendDay: day, spendMonth: month, spendDayUsd: 1, spendMonthUsd: 2, totalCostUsd: 5 };
process.env.ALFRED_STATE_DIR = state;
process.env.ALFRED_WORKSPACE = workspace;
after(() => fs.rmSync(base, { recursive: true, force: true }));

const { writeJson } = await import("../../store.ts");
const { RunListSchema, SettingsDetailSchema } = await import("../../api/schema.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { certificate, issuer } = await import("../access/loopback.ts");
const { serve } = await import("./main.ts");
const { accounting, eligibleRuns, selectProfile } = await import("./profile.ts");
const { inspectSnapshot } = await import("./snapshot.ts");
const { assertion, verifier } = issuer();

function fixture(name: string) {
  const file = new URL("../../../fixtures/api/" + name + ".json", import.meta.url);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

const routes = { provider: "openai", sonnet: model, opus: model, haiku: "gpt-6-luna" };
const settings = { ...fixture("responses/settings-detail").settings, monthlyBudgetUsd: 20 };
const archived = fixture("events/run-updated-done");
const bot = fixture("events/bot-updated").data;
const pairing = new DeviceStore(join(source, "workbench-app"));
const phone = pairing.createDevice("phone");
const desktop = pairing.createDevice("desktop");
fs.mkdirSync(directory, { mode: 0o700 });
fs.mkdirSync(workspace);
fs.writeFileSync(join(workspace, "ALFRED.md"), "Call the project Morning");
fs.mkdirSync(join(state, "events"), { recursive: true });
writeJson(join(state, "agent-state.json"), { owner: prior });
const overrides = { dailyBudgetUsd: settings.dailyBudgetUsd, ideasAt: null };
writeJson(join(state, "settings.json"), overrides);
writeJson(join(mirror, "settings.json"), settings);
writeJson(join(mirror, "models.json"), { chat: routes, tasks: { ...routes, provider: "deepseek" } });
writeJson(join(mirror, "spend.json"), { day, month, dayUsd: 1, monthUsd: 2 });
writeJson(join(mirror, "tasks.json"), { timeZone: "UTC", tasks: [] });
writeJson(join(mirror, "bots.json"), { bots: [bot] });
writeJson(join(mirror, "status.json"), { stoppedAt: now });
fs.writeFileSync(join(mirror, "runs.jsonl"), JSON.stringify({ ...archived.data, toolCalls: 1 }) + "\n");
fs.writeFileSync(join(state, "events", "events.jsonl"), JSON.stringify({ ...archived, id: 1 }) + "\n", { mode: 0o600 });
const capture = inspectSnapshot(source);
const profile = () => selectProfile(source, capture.sha256, model, 12);

test("the inherited caps and previous spend follow the local day across a month boundary", () => {
  let date = new Date("2026-12-31T15:59:55Z");
  const original = { day: "2026-12-31", dayUsd: 2, month: "2026-12", monthUsd: 11.9, totalUsd: 30 };
  const { total, policy } = accounting(original, "Asia/Taipei", settings, 12, () => date);
  assert.equal(policy.limits().monthMicros, 100_000);
  assert.equal(policy.limits().dayMicros, 28_000_000);
  const spent = { settledTodayMicros: 12n, settledMonthMicros: 92n };
  assert.deepEqual(total(spent), { monthlyBudgetUsd: 12, settledTodayMicros: 2_000_012n, settledMonthMicros: 11_900_092n });
  date = new Date("2026-12-31T16:00:05Z");
  assert.equal(policy.limits().monthMicros, 12_000_000);
  assert.equal(policy.limits().dayMicros, 30_000_000);
  assert.deepEqual(total(spent), { ...spent, monthlyBudgetUsd: 12 });
  date = new Date("2026-12-28T12:00:00Z");
  assert.throws(() => policy.limits(), /Time/);
});

test("only the selected same-provider session can contribute previous exchanges", () => {
  const old = { ...archived.data, sessionId: "current", toolCalls: 1 };
  const account = { sessionId: "current", sessionProvider: "openai", lastRunAt: old.endedAt };
  const at = Date.parse(old.endedAt) + 100;
  assert.deepEqual([...eligibleRuns(account, at, 1, "alfred", [old])], [old.id]);
  for (const change of [{ sessionProvider: "other" }, { sessionId: "retired" }, { lastRunAt: "invalid" }]) {
    assert.equal(eligibleRuns({ ...account, ...change }, at, 1, "alfred", [old]).size, 0);
  }
  assert.equal(eligibleRuns(account, at + 3_600_000, 1, "alfred", [old]).size, 0);
  assert.equal(eligibleRuns(account, at, 1, bot.id, [old]).size, 0);
});

test("a valid new digest cannot make a stale settings mirror authoritative", () => {
  const saved = join(state, "settings.json");
  const account = join(state, "agent-state.json");
  const load = () => selectProfile(source, inspectSnapshot(source).sha256, model, 12);
  try {
    for (const key of ["dailyBudgetUsd", "monthlyBudgetUsd", "runBudgetUsd", "sessionIdleHours"]) {
      writeJson(saved, { ...overrides, [key]: 1 });
      assert.throws(load, /Stale settings mirror/);
    }
    writeJson(saved, {});
    assert.throws(load, /Stale settings mirror/);
    writeJson(saved, overrides);
    writeJson(account, { owner: { ...prior, model: "haiku" } });
    assert.throws(load, /Stale model mirror/);
  } finally {
    writeJson(saved, overrides);
    writeJson(account, { owner: prior });
  }
  assert.deepEqual(inspectSnapshot(source), capture);
});

test("no listener or provider starts on initialization, a changed source or an implicit switch", () => {
  assert.throws(() => selectProfile(source, "a".repeat(64), model, 20), /Snapshot/);
  assert.throws(() => selectProfile(source, capture.sha256, "gpt-6-luna", 20), /destination/);
  assert.throws(() => selectProfile(directory, capture.sha256, model, 20), /match/);
  assert.equal(profile().bots.size, 0);
  assert.ok(profile().reserved(archived.data.id));
  assert.throws(() => profile().profile(bot.id));
});

test("an oversized legacy rules file keeps the original byte limit and is never rewritten", () => {
  const file = join(workspace, "ALFRED.md");
  const previous = fs.readFileSync(file);
  const rule = "Rule " + "字".repeat(3000) + "end marker";
  try {
    fs.writeFileSync(file, rule);
    const current = selectProfile(source, inspectSnapshot(source).sha256, model, 12);
    const { instructions } = current.profile("alfred");
    assert.match(instructions, /Rule 字/);
    assert.match(instructions, /8192 bytes/);
    assert.doesNotMatch(instructions, /end marker/);
    assert.equal(fs.readFileSync(file, "utf8"), rule);
  } finally {
    fs.writeFileSync(file, previous);
  }
  assert.deepEqual(inspectSnapshot(source), capture);
});

function initialize() {
  return spawnSync(process.execPath, [join(import.meta.dirname, "main.ts"), "init"], {
    env: {
      ALFRED_HOME_SOURCE: source, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace,
      ALFRED_HOME_MODEL: model, ALFRED_HOME_MONTHLY_LIMIT_USD: "12", ALFRED_HOME_DIR: directory,
      ALFRED_HOME_SNAPSHOT: capture.sha256,
    },
    encoding: "utf8", timeout: 20_000,
  });
}

test("the selected service reopens the paired app, original history and one real Pi submission", async t => {
  const result = initialize();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(directory).sort(), ["core.sqlite", "devices.json"]);
  assert.equal(initialize().status, 1);
  const selected = profile();
  const config = { selected, directory, access: verifier, port: 0 };
  let server = await serve({ ...config, apiKey: "" });
  assert.equal(server.localPort, undefined);
  t.after(() => server.close());
  const message = { type: "message.send", text: "Which project?", clientId: "request" };

  function invoke(path: string, command?: object, token = phone.token) {
    const headers = {
      Authorization: "Bearer " + token, "Cf-Access-Jwt-Assertion": assertion, "Content-Type": "application/json",
    };
    return fetch("http://127.0.0.1:" + server.port + path, {
      method: command ? "POST" : "GET", headers, body: JSON.stringify(command), signal: AbortSignal.timeout(5000),
    });
  }

  assert.equal((await invoke("/api/ping")).status, 204);
  assert.equal((await invoke("/api/commands", message)).status, 400);
  assert.equal((await invoke("/api/tasks")).status, 200);
  assert.equal((await invoke("/api/bots")).status, 200);
  assert.equal((await invoke("/api/commands", { ...message, botId: bot.id })).status, 404);
  const refused = await invoke("/api/commands", { type: "task.run", taskId: "abcdef" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /only text chat and stop/);
  const before = SettingsDetailSchema.parse(await (await invoke("/api/settings")).json());
  assert.equal(before.spentTodayUsd, 1);
  assert.equal(before.settings.monthlyBudgetUsd, 12);
  await server.close();

  let requests = 0;
  let body = "";
  const local = { ...certificate(base), address: "127.0.0.1", port: 0, peers: ["127.0.0.1"] };
  const chat = {
    ...config, local, apiKey: "test-only",
    async transport(request: Request) {
      requests++;
      body = await request.text();
      const item = {
        type: "message", id: "msg_a", role: "assistant", phase: "final_answer", status: "completed",
        content: [{ type: "output_text", text: "Morning" }],
      };
      const usage = {
        input_tokens: 100, output_tokens: 5, total_tokens: 105, input_tokens_details: { cached_tokens: 0 },
      };
      const terminal = { id: "resp_a", model, service_tier: "default", status: "completed", usage, output: [item] };
      const parts = [{ type: "response.output_item.done", item, output_index: 0 }, { type: "response.completed", response: terminal }];
      const stream = parts.map(part => "data: " + JSON.stringify(part) + "\n\n").join("");
      return new Response(stream + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  };
  for (const address of ["0.0.0.0", "example.invalid", "203.0.113.1"]) {
    await assert.rejects(serve({ ...chat, local: { ...local, address } }), /private listener/);
  }
  await assert.rejects(serve({ ...chat, local: { ...local, peers: [] } }), /private listener/);
  await assert.rejects(serve({ ...chat, local: { ...local, peers: ["192.168.1.2"] } }), /private client/);
  function sendLocal(command: object, token: string, ca: Buffer = local.cert) {
    assert.ok(server.localPort);
    return new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const call = request({
        method: "POST", host: local.address, port: server.localPort, path: "/api/commands", ca,
        signal: AbortSignal.timeout(5000), agent: false,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      }, reply => {
        text(reply).then(body => resolve({ status: reply.statusCode, body }), reject);
      });
      call.once("error", reject);
      call.end(JSON.stringify(command));
    });
  }
  server = await serve(chat);
  await assert.rejects(serve(chat), /locked/);
  await assert.rejects(sendLocal(message, desktop.token, Buffer.from("untrusted")), /cert/i);
  assert.equal((await sendLocal(message, "absent")).status, 401);
  assert.equal((await invoke("/api/commands", message)).status, 202);
  const retry = await sendLocal(message, desktop.token);
  assert.equal(retry.status, 200);
  assert.deepEqual(JSON.parse(retry.body), { accepted: false, duplicate: true });
  assert.equal((await sendLocal({ ...message, text: "Conflicting" }, phone.token)).status, 409);
  assert.equal((await invoke("/api/commands", message, desktop.token)).status, 200);
  assert.equal((await invoke("/api/commands", { ...message, text: "Other" })).status, 409);
  for (let i = 0; i < 200; i++) {
    const results = RunListSchema.parse(await (await invoke("/api/runs")).json());
    if (results.runs.length === 2 && results.runs[0]?.status === "done") break;
    if (i === 199) assert.fail("The new run did not appear beside the original one");
    await setTimeout(10);
  }
  assert.equal(requests, 1);
  assert.match(body, /Call the project Morning/);
  assert.doesNotMatch(body, /test-only/);
  const after = SettingsDetailSchema.parse(await (await invoke("/api/settings")).json());
  assert.equal(after.spentTodayUsd, 1.001);
  assert.equal(after.spentMonthUsd, 2.001);
  await server.close();

  server = await serve({ ...chat, selected: profile() });
  assert.equal((await sendLocal(message, phone.token)).status, 200);
  local.key.fill(0);
  const stream = await invoke("/api/events?after=1", undefined, desktop.token);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  let replay = "";
  while (!replay.includes("event: caught-up")) {
    const { value, done } = await reader.read();
    if (done) break;
    replay += Buffer.from(value!).toString("utf8");
  }
  await reader.cancel();
  assert.deepEqual(replay.match(/^id: \d+$/gm), ["id: 2", "id: 3", "id: 4", "id: 5"]);
  assert.match(replay, /Morning/);
  assert.equal((await invoke("/api/commands", message)).status, 200);
  assert.equal(requests, 1);
  const active = new DeviceStore(directory);
  active.revokeDevice(desktop.id);
  assert.equal((await invoke("/api/ping", undefined, desktop.token)).status, 401);
  assert.equal((await invoke("/api/ping")).status, 204);
  assert.deepEqual(inspectSnapshot(source), capture);
  assert.equal(profile().paired(directory).authorize(desktop.id), false);
  const other = active.createDevice("new");
  assert.equal((await invoke("/api/ping", undefined, other.token)).status, 403);
  assert.throws(() => profile().paired(directory), /Unexpected active device/);
  assert.deepEqual(inspectSnapshot(source), capture);
});
