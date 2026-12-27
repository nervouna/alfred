import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

import type { Pairing, SettingsDetail } from "./api/schema.ts";

const marker = "synthetic-provider-input";
const model = "gpt-6-luna";

function scratch(t: TestContext) {
  const root = fs.mkdtempSync("/tmp/alf-live-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const HOME = path.join(root, "home");
  const ALFRED_WORKSPACE = path.join(root, "workspace");
  const ALFRED_STATE_DIR = path.join(root, "state");
  for (const dir of [HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE]) fs.mkdirSync(dir);
  return {
    PATH: process.env.PATH, HOME, ALFRED_WORKSPACE, ALFRED_STATE_DIR,
    ALFRED_PROVIDER: "openai", ALFRED_CHAT_PROVIDER: "openai", ALFRED_OPENAI_API_KEY: marker,
  };
}

test("live app-dev refuses other profiles, a missing key, conflicting modes and reused state before pairing", (t) => {
  const env = scratch(t);
  function reject(overrides: NodeJS.ProcessEnv, ...args: string[]) {
    const result = spawnSync(process.execPath, ["scripts/app-dev.ts", "--ui-live", ...args], {
      env: { ...env, ...overrides }, encoding: "utf8", timeout: 15_000,
    });
    assert.ok(result.status === 1 || result.status === 2);
    assert.ok(!result.stdout && !result.stderr.includes(marker));
  }
  reject({ ALFRED_OPENAI_API_KEY: " " });
  reject({ ALFRED_PROVIDER: "deepseek" });
  reject({ ALFRED_CHAT_PROVIDER: "anthropic" });
  reject({}, "--ui-fixture");
  reject({}, "--model", "sonnet");
  reject({}, "--ideas-at", "08:00");
  reject({}, "--friction-at", "08:00");
  reject({}, "--port", marker);
  fs.writeFileSync(path.join(env.ALFRED_STATE_DIR, "existing"), "");
  reject({});
});

const sdk = `
  export * from "${import.meta.resolve("@anthropic-ai/claude-agent-sdk")}";
  export function query(params) {
    const interrupt = new AbortController();
    return Object.assign(messages(params, interrupt.signal), { interrupt: async () => interrupt.abort() });
  }
  async function* messages({ prompt, options }, signal) {
    const { env, model, tools, allowedTools, maxBudgetUsd, maxTurns } = options;
    if (JSON.stringify([env, process.env]).includes("synthetic-provider-input")) process.exit(81);
    if (model !== "gpt-6-luna" || !(maxBudgetUsd > 0 && maxBudgetUsd <= 0.3 && maxTurns <= 12)) process.exit(82);
    for (const tier of ["DEFAULT_HAIKU", "DEFAULT_OPUS", "DEFAULT_SONNET", "SMALL_FAST"]) {
      if (env["ANTHROPIC_" + tier + "_MODEL"] !== model) process.exit(83);
    }
    if (options.persistSession !== false && (!tools.includes("AskUserQuestion") || !options.canUseTool)) process.exit(84);
    if (!allowedTools.includes("Write") || !allowedTools.includes("mcp__alfred__deliver")) process.exit(89);
    if (options.agents || tools.includes("Agent") || tools.includes("WebSearch") || allowedTools.includes("mcp__alfred__generate_image")) process.exit(85);
    const session_id = crypto.randomUUID();
    for await (const input of prompt) {
      yield { type: "system", subtype: "init", session_id };
      const action = options.persistSession === false ? "task" : input.message.content;
      const request = (id) => globalThis.loopback(env.ANTHROPIC_BASE_URL + "/v1/messages", {
        method: "POST",
        headers: { "x-api-key": env.ANTHROPIC_API_KEY },
        body: JSON.stringify({ model: id, messages: [{ role: "user", content: action }], stream: !["whole", "interrupt"].includes(action), max_tokens: 100000 }),
      });
      const blocked = await request("gpt-6.3-astra");
      if (blocked.status !== 400) process.exit(86);
      if (action === "race") {
        await Promise.all([request(model), request(model)]);
      } else if (action !== "absent") {
        const response = await request(model);
        const answer = await response.text();
        if (answer.includes("synthetic-provider-input")) process.exit(87);
        if (["whole", "stream"].includes(action) && !answer.includes("private-answer")) process.exit(88);
        if (action === "interrupt") {
          const block = JSON.parse(answer).content[0];
          const event = { hook_event_name: "PreToolUse", tool_name: block.name, tool_input: block.input, tool_use_id: block.id, session_id, cwd: options.cwd };
          const decisions = options.hooks.PreToolUse.flatMap(match => match.hooks).map(hook => hook(event, block.id, { signal }));
          process.stdout.write("[synthetic] asking\\n");
          const denied = (await Promise.all(decisions)).some(d => d.hookSpecificOutput?.permissionDecision === "deny");
          if (!signal.aborted || !denied) process.exit(90);
          yield {
            type: "result", subtype: "error_during_execution", is_error: true, errors: [], terminal_reason: "aborted_tools",
            session_id, user_message_uuid: input.uuid, num_turns: 1, total_cost_usd: 0, modelUsage: {},
          };
          continue;
        }
      }
      yield {
        type: "result", subtype: "success", is_error: action === "sdk-error", result: "private-answer",
        session_id, user_message_uuid: input.uuid, num_turns: 1, total_cost_usd: 0, modelUsage: {},
      };
    }
  }
`;

const harness = `
  import { subscribe } from "node:diagnostics_channel";
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@anthropic-ai/claude-agent-sdk") return { shortCircuit: true, url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(sdk))} };
      return next(specifier, context);
    },
  });
  subscribe("tracing:child_process.spawn:start", ({ options }) => {
    if (options.file !== "git" || JSON.stringify(options).includes("synthetic-provider-input")) process.exit(91);
  });
  subscribe("undici:request:create", ({ request }) => {
    if (!request.origin.startsWith("http://127.0.0.1:")) process.exit(92);
  });
  globalThis.loopback = fetch;
  let racing = false;
  globalThis.fetch = async (url, init) => {
    if (url !== "https://api.openai.com/v1/responses" || init.redirect !== "error" || init.method !== "POST") process.exit(93);
    if (new Headers(init.headers).get("authorization") !== "Bearer synthetic-provider-input") process.exit(94);
    const body = JSON.parse(init.body);
    if (body.model !== "gpt-6-luna" || body.store !== false || !(body.max_output_tokens <= 4096)) process.exit(95);
    const action = body.input[0].content[0].text;
    if (action === "forbidden" || racing) process.exit(96);
    if (action === "race") {
      racing = true;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (action === "large" && (body.service_tier !== "default" || body.prompt_cache_options)) process.exit(97);
    if (action === "error") return new Response("synthetic-provider-input", { status: 401 });
    if (action === "cancel") {
      process.stdout.write("[synthetic] pending\\n");
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("synthetic-provider-input"))));
    }
    const output = [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "private-answer" }] }];
    const usage = { input_tokens: action === "large" ? 450000 : 50, output_tokens: 24 };
    const response = { status: "completed", model: action === "wrong" ? "gpt-6.3-astra" : body.model, output, usage, service_tier: "default" };
    if (action === "interrupt") {
      const options = [{ label: "Red", description: "" }, { label: "Blue", description: "" }];
      const questions = [{ question: "Color?", header: "Color", options, multiSelect: false }];
      response.output = [{ type: "function_call", call_id: "call_1", name: "AskUserQuestion", arguments: JSON.stringify({ questions }) }];
    }
    if (action === "unpriced") delete response.usage;
    if (action === "negative") response.usage.input_tokens = -1;
    if (action === "fast") response.service_tier = "fast";
    if (!body.stream) return Response.json(response);
    const delta = { type: "response.output_text.delta", item_id: "msg", content_index: 0, delta: "private-answer" };
    const frames = [delta];
    if (action !== "truncated") frames.push({ type: "response.completed", response });
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\\n\\n").join(""), { headers: { "content-type": "text/event-stream" } });
  };
`;

async function service(t: TestContext) {
  const env = scratch(t);
  const args = ["--import", "data:text/javascript," + encodeURIComponent(harness), "scripts/app-dev.ts", "--ui-live", "--seed-bot", "--port", "0"];
  const child = spawn(process.execPath, args, { env, timeout: 30_000, killSignal: "SIGKILL" });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next() {
    const line = await lines.next();
    if (line.done) assert.fail("missing service output, exit " + (await closed)[0]);
    assert.ok(!line.value.includes(marker) && !line.value.includes("private-answer"));
    return line.value;
  }
  const line = await next();
  assert.ok(line.startsWith("[pairing] "));
  const pairing: Pairing = JSON.parse(line.slice("[pairing] ".length));
  const port = Number(new URL(pairing.server).port);
  assert.ok(port > 0 && port <= 65535 && pairing.server === `http://127.0.0.1:${port}`);
  const headers = { Authorization: "Bearer " + pairing.device.token, "Content-Type": "application/json" };
  const settings = await fetch(pairing.server + "/api/settings", { headers });
  assert.equal(settings.status, 200);
  const detail = await settings.json() as SettingsDetail;
  assert.equal(detail.models?.tasks.haiku, model);
  assert.equal(detail.settings.memoryScanMinutes, 0);
  async function command(body: object, status = 202, server = pairing.server) {
    const response = await fetch(server + "/api/commands", {
      method: "POST", headers, body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    return response;
  }
  async function send(text: string, botId?: string) {
    await command({ type: "message.send", text, clientId: randomUUID(), botId });
    return next();
  }
  async function stop(code: number) {
    child.kill("SIGTERM");
    assert.equal((await closed)[0], code);
    const socket = net.connect(port, "127.0.0.1");
    await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" }).finally(() => socket.destroy());
    assert.ok(!diagnostics.includes(marker) && !diagnostics.includes("private-answer"));
    for (const file of fs.readdirSync(env.ALFRED_STATE_DIR, { recursive: true, withFileTypes: true, encoding: "utf8" })) {
      if (file.isFile()) assert.ok(!fs.readFileSync(path.join(file.parentPath, file.name)).includes(marker));
    }
  }
  return { server: pairing.server, send, stop, next, command, settings: detail.settings };
}

test("simultaneous translated services reject each other's devices and shut down independently", async (t) => {
  const [a, b] = await Promise.all([service(t), service(t)]);
  assert.notEqual(a.server, b.server);
  const message = { type: "message.send", text: "whole", clientId: randomUUID() };
  await a.command(message, 401, b.server);
  await b.command(message, 401, a.server);
  const results = await Promise.all([a.send("whole"), b.send("wrong")]);
  assert.deepEqual(results, ["[ui-live] done", "[ui-live] failed"]);
  await b.stop(1);
  assert.equal(await a.send("stream"), "[ui-live] done");
  await a.stop(0);
  assert.deepEqual(JSON.parse((await a.next()).slice("[ui-live] ".length)), { model, requests: 2, answers: 2, stopped: 0 });
});

test("live app-dev uses only Luna through the real translator and emits bounded evidence after clean shutdown", async (t) => {
  const s = await service(t);
  assert.equal(await s.send("whole"), "[ui-live] done");
  assert.equal(await s.send("stream"), "[ui-live] done");
  await s.stop(0);
  const report = await s.next();
  assert.ok(report.startsWith("[ui-live] {"));
  assert.deepEqual(JSON.parse(report.slice("[ui-live] ".length)), { model, requests: 2, answers: 2, stopped: 0 });
});

test("a question stopped at its card is separate from a successful answer", async (t) => {
  const s = await service(t);
  assert.equal(await s.send("interrupt"), "[synthetic] asking");
  assert.equal(await s.send("/stop"), "[ui-live] stopped");
  assert.equal(await s.send("stream"), "[ui-live] done");
  await s.stop(0);
  assert.deepEqual(JSON.parse((await s.next()).slice("[ui-live] ".length)), { model, requests: 2, answers: 1, stopped: 1 });
});

test("the bot and an immediate task retain the inexpensive tier and their run caps", async (t) => {
  const s = await service(t);
  assert.equal(await s.send("whole", "helper"), "[ui-live] done");
  const response = await s.command({
    type: "task.create", title: "test", model: "haiku", budgetUsd: 0.3, schedule: { kind: "daily", time: "08:00" }, brief: "test",
  }, 201);
  const { task } = await response.json() as { task: { id: string } };
  await s.command({ type: "task.run", taskId: task.id });
  assert.equal(await s.next(), "[ui-live] done");
  await s.stop(0);
});

test("eight independent services share three dollars even after a long-context exchange", async (t) => {
  const s = await service(t);
  assert.equal(s.settings.dailyBudgetUsd, 3 / 8);
  assert.equal(s.settings.monthlyBudgetUsd, 3 / 8);
  assert.equal(await s.send("large"), "[ui-live] done");
  assert.equal(await s.send("forbidden"), "[ui-live] failed");
  await s.stop(1);
});

for (const scenario of ["absent", "wrong", "error", "truncated", "sdk-error", "cancel", "unpriced", "negative", "fast", "race"]) {
  test("live app-dev cannot accept " + scenario + " as a successful interaction", async (t) => {
    const s = await service(t);
    const progress = await s.send(scenario);
    assert.equal(progress, scenario === "cancel" ? "[synthetic] pending" : "[ui-live] failed");
    await s.stop(1);
  });
}
