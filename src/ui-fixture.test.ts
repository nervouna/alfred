import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { streamEvents } from "./api/client.ts";
import type { DocumentDetail, Event, LiveEvent, Pairing } from "./api/schema.ts";

const question = "请用 AskUserQuestion 工具问我喜欢红色还是蓝色（两个选项），等我回答后只回复我选的颜色。";
const write = "在 notes/hi.md 里写一行“你好”，然后只回复“好了”";
const markdown = "## 标题\n- 甲\n- 乙\n\n> 引用\n\n`代码` 和 [链接](https://example.com)\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n第一行\n第二行";
const harness = `
  import { subscribe } from "node:diagnostics_channel";
  subscribe("tracing:child_process.spawn:start", ({ options }) => {
    if (options.file !== "git") process.exit(91);
  });
  subscribe("undici:request:create", () => process.exit(92));
  subscribe("net.client.socket", ({ socket }) => {
    socket.on("connect", () => {
      if (socket.remoteAddress) process.exit(93);
    });
  });
`;

function scratch() {
  const root = fs.mkdtempSync("/tmp/alf-ui-");
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const state = path.join(root, "state");
  for (const dir of [home, state, workspace]) fs.mkdirSync(dir);
  const env = { PATH: process.env.PATH, HOME: home, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: workspace };
  return { root, workspace, state, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("synthetic app-dev is opt-in, rejects reused state and never needs a provider key", () => {
  const dirs = scratch();
  try {
    const options = { env: dirs.env, timeout: 15_000, encoding: "utf8" as const };
    const ordinary = spawnSync(process.execPath, ["scripts/app-dev.ts"], options);
    assert.equal(ordinary.status, 1);
    assert.ok(ordinary.stderr.includes("ALFRED_ANTHROPIC_API_KEY"));
    const zero = spawnSync(process.execPath, ["scripts/app-dev.ts", "--port", "0"], options);
    assert.equal(zero.status, 2);
    assert.ok(!zero.stdout && zero.stderr.includes("--port must be 1 to 65535"));
    for (const key of ["HOME", "ALFRED_WORKSPACE", "ALFRED_STATE_DIR"]) {
      const env: NodeJS.ProcessEnv = { ...dirs.env };
      delete env[key];
      const missing = spawnSync(process.execPath, ["scripts/app-dev.ts", "--ui-fixture"], { ...options, env });
      assert.equal(missing.status, 1, key);
      assert.ok(!missing.stdout.includes("[pairing]"));
    }
    fs.writeFileSync(path.join(dirs.state, "existing"), "");
    const reused = spawnSync(process.execPath, ["scripts/app-dev.ts", "--ui-fixture"], options);
    assert.equal(reused.status, 1);
    assert.ok(!reused.stdout.includes("[pairing]"));
  } finally {
    dirs.cleanup();
  }
});

type EventData = { [Frame in Event | LiveEvent as Frame["type"]]: Frame["data"] };

async function service(t: TestContext, ...seeds: string[]) {
  const dirs = scratch();
  const args = ["--import", "data:text/javascript," + encodeURIComponent(harness), "scripts/app-dev.ts", "--port", "0", "--ui-fixture", ...seeds];
  const child = spawn(process.execPath, args, { env: dirs.env, detached: true, timeout: 60_000 });
  const closed = once(child, "close");
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout });
  let lineCount = 0;
  lines.on("line", () => { lineCount++; });
  const events = streamEvents(path.join(dirs.state, "api/alfred.sock"), { signal: AbortSignal.timeout(45_000) });
  t.after(async () => {
    try {
      await events.return(undefined);
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      const [code] = await closed;
      clearTimeout(timer);
      assert.equal(code, 0);
      assert.ok(child.pid);
      assert.throws(() => process.kill(-child.pid!, 0), { code: "ESRCH" });
      assert.equal(lineCount, 1);
      assert.ok(diagnostics.includes("[ui-fixture] synthetic"));
      assert.ok(!diagnostics.includes("[pairing]") && !diagnostics.includes("分享测试"));
      const socket = net.connect(port, "127.0.0.1");
      await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" }).finally(() => socket.destroy());
    } finally {
      dirs.cleanup();
    }
  });

  const line = await Promise.race([
    once(lines, "line", { signal: AbortSignal.timeout(15_000) }),
    closed.then(([code]) => assert.fail("service closed before pairing, exit " + code)),
  ]);
  assert.ok(line[0].startsWith("[pairing] "), "missing private pairing");
  const pairing: Pairing = JSON.parse(line[0].slice("[pairing] ".length));
  const port = Number(new URL(pairing.server).port);
  assert.ok(port > 0 && port <= 65535);
  const server = `http://127.0.0.1:${port}`;
  assert.ok(pairing.server === server);
  const headers = { Authorization: "Bearer " + pairing.device.token };
  async function api(route: string, body?: string, status = 200, origin = server) {
    const response = await fetch(origin + "/api/" + route, {
      headers: { ...headers, "Content-Type": route.startsWith("uploads") ? "application/octet-stream" : "application/json" },
      method: body === undefined ? "GET" : "POST",
      body,
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, status, route);
    return response.json();
  }
  const command = (body: object, status = 202) => api("commands", JSON.stringify(body), status);
  const send = (text: string, extra = {}) => command({ type: "message.send", text, clientId: randomUUID(), ...extra });
  async function next<K extends keyof EventData>(type: K, matches: (data: EventData[K]) => boolean = () => true) {
    for (;;) {
      const item = await events.next();
      assert.ok(!item.done, "the event stream ended before " + type);
      if (item.value.type !== type) continue;
      const data = JSON.parse(item.value.data).data as EventData[K];
      if (matches(data)) return data;
    }
  }
  const reply = () => next("message.created", (message) => message.direction === "out");
  const finished = () => next("run.updated", (run) => ["done", "failed", "stopped"].includes(run.status));
  await reply();
  return { ...dirs, port, server, next, reply, finished, api, send, command };
}

test("simultaneous fixtures own separate listeners and refuse each other's devices", async (t) => {
  const [a, b] = await Promise.all([service(t), service(t)]);
  assert.notEqual(a.port, b.port);
  await a.api("settings", undefined, 401, b.server);
  await b.api("settings", undefined, 401, a.server);
  const intro = "用一句话介绍你自己";
  await Promise.all([a.send(write), b.send(intro)]);
  assert.equal((await a.next("message.created")).text, write);
  assert.equal((await b.next("message.created")).text, intro);
  assert.equal((await a.finished()).status, "done");
  assert.equal((await b.finished()).status, "done");
  assert.ok(fs.existsSync(path.join(a.workspace, "notes/hi.md")));
  assert.ok(!fs.existsSync(path.join(b.workspace, "notes/hi.md")));
});

test("an occupied fixed port fails without pairing and leaves the original fixture usable", async (t) => {
  const owner = await service(t);
  const dirs = scratch();
  t.after(dirs.cleanup);
  const args = ["--import", "data:text/javascript," + encodeURIComponent(harness), "scripts/app-dev.ts", "--ui-fixture", "--port", String(owner.port)];
  const result = spawnSync(process.execPath, args, { env: dirs.env, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
  assert.equal(result.status, 1);
  assert.ok(!result.stdout && !result.stderr.includes("[pairing]"));
  assert.ok(result.stderr.includes("[ui-fixture] service failed"));
  await owner.send("用一句话介绍你自己");
  assert.equal((await owner.finished()).status, "done");
});

test("the paired service streams chat, Markdown, a delayed bot reply, Share and a task through the handler", async (t) => {
  const s = await service(t, "--seed-bot");
  await s.send("用一句话介绍你自己");
  const delta = await s.next("message.delta");
  const intro = await s.reply();
  assert.ok(intro.text && intro.text === delta.text && !intro.botId);
  assert.equal((await s.finished()).costUsd, 0);
  await s.api("speech/" + intro.id, undefined, 503);
  await s.send(markdown + "\n\n请把以上消息原样重复一遍，不要放进代码块。");
  assert.ok((await s.reply()).text === markdown);
  await s.finished();
  await s.send("用一句话介绍你自己", { botId: "helper" });
  const helper = await s.reply();
  assert.ok(helper.botId === "helper" && helper.text);
  await s.finished();
  await s.send("只回复一个字：好", { botId: "helper" });
  const started = Date.now();
  const bot = await s.reply();
  assert.ok(bot.botId === "helper" && bot.text === "好");
  assert.ok(Date.now() - started > 2000);
  await s.finished();
  const { file } = await s.api("uploads?name=photo.png", "synthetic", 201) as { file: { path: string } };
  await s.send("分享测试 " + randomUUID().slice(0, 6), { files: [file] });
  assert.ok((await s.next("message.created")).files[0]?.path === file.path);
  assert.ok((await s.reply()).text.includes("照片"));
  await s.finished();
  const { task } = await s.command({
    type: "task.create", title: "UI 测试任务 309", model: "haiku", budgetUsd: 0.3, schedule: { kind: "daily", time: "08:00" },
    brief: "写两行关于咖啡的笔记。不要上网搜索，也不要用任何工具，直接回复这两行笔记。",
  }, 201) as { task: { id: string } };
  await s.command({ type: "task.run", taskId: task.id });
  const note = await s.reply();
  assert.ok(note.taskId === task.id && note.text.split("\n").length === 2);
  assert.equal((await s.finished()).status, "done");
});

test("questions wait independently for a Push or card choice, a typed answer, a stop or shutdown", async (t) => {
  const a = await service(t);
  const b = await service(t);
  await a.send(question);
  await b.send(question);
  const pending = await a.next("question.asked");
  const other = await b.next("question.asked");
  assert.notEqual(pending.id, other.id);
  const first = pending.questions[0]!;
  assert.deepEqual(first.options.map((option) => option.label), ["红色", "蓝色"]);
  const tap = { type: "question.answer", questionId: pending.id, answers: { [first.question]: "蓝色" } };
  await b.command(tap, 404);
  await delay(300);
  await a.command(tap);
  assert.equal((await a.next("question.answered")).id, pending.id);
  const answer = await a.reply();
  assert.ok(answer.runId === pending.runId && answer.text === "蓝色");
  await a.finished();
  await b.send("都不喜欢，我要绿色");
  assert.equal((await b.next("question.answered")).id, other.id);
  assert.ok((await b.reply()).text.includes("绿色"));
  await b.finished();
  await a.send(question);
  const stopping = await a.next("question.asked");
  await a.send("/stop");
  const stopped = await a.next("question.answered");
  assert.ok(stopped.cancelled && stopped.id === stopping.id);
  assert.equal((await a.finished()).status, "stopped");
  await b.send(question);
  await b.next("question.asked");
});

test("Write records the file, deliver registers it, both annotation replies and an undo cross the real version store", async (t) => {
  const s = await service(t, "--seed-documents");
  await s.send(write);
  assert.ok((await s.reply()).text === "好了");
  assert.equal((await s.finished()).files[0]?.path, "notes/hi.md");
  await s.send("在 notes/chip.md 里写一行“你好，附件”，用 deliver 把它发给我，然后只回复“发了”");
  const chipRun = await s.next("run.updated", (run) => run.status === "running");
  const chipMessage = await s.reply();
  assert.equal(chipMessage.runId, chipRun.id);
  const chip = chipMessage.files[0];
  assert.ok(chip?.documentId && chip.path === "notes/chip.md");
  await s.finished();
  const tag = String(Date.now() % 100000);
  const file = `notes/fruit-${tag}.md`;
  await s.send(`用 Write 在 ${file} 里写下这份 Markdown：第一行是 # 水果清单 ${tag}，空一行，下一行是 苹果很甜。，再空一行，最后一行是 香蕉很软。 写好后用 deliver 把它发给我，然后只回复“发了”`);
  const fruitRun = await s.next("run.updated", (run) => run.status === "running");
  const fruitMessage = await s.reply();
  assert.equal(fruitMessage.runId, fruitRun.id);
  const delivered = fruitMessage.files[0];
  assert.ok(delivered?.documentId && delivered.path === file && delivered.version);
  assert.ok((await s.reply()).text.includes("发了"));
  await s.finished();
  const read = () => fs.readFileSync(path.join(s.workspace, file), "utf8");
  const original = read();
  assert.ok(original.includes("苹果很甜。"));
  const documentId = delivered.documentId;
  const { runId } = await s.command({
    type: "document.revise", documentId, version: delivered.version,
    annotations: [
      { target: { kind: "passage", quote: "苹果", prefix: "", suffix: "很甜。" }, comment: "把这句改成英文" },
      { target: { kind: "document" }, comment: "在文末加一行：完" },
    ],
  }) as { runId: string };
  const detail = async () => await s.api("documents/" + documentId) as DocumentDetail;
  await s.next("run.updated", (run) => run.id === runId && run.status === "running");
  await delay(1000);
  assert.ok((await detail()).annotations.every((a) => a.state === "submitted"));
  assert.equal((await s.finished()).status, "done");
  const revised = await detail();
  assert.equal(revised.annotations.length, 2);
  assert.ok(revised.annotations.every((a) => a.state === "resolved" && a.reply));
  assert.ok(!read().includes("苹果很甜。") && read().trimEnd().endsWith("完"));
  await s.command({ type: "document.undo", documentId, runId }, 200);
  assert.ok(read() === original);
  const undone = await detail();
  assert.ok(undone.annotations.every((a) => a.returnReason === "undone"));
  assert.deepEqual(undone.versions.map((version) => version.reason), ["undone", "revised", "delivered"]);
});

test("unsupported requests and redirected writes fail without a live fallback or changes outside the workspace", async (t) => {
  const s = await service(t);
  for (const prompt of ["unsupported", write.replace("notes/hi.md", "../other.md"), write.replace("hi.md", "other.md")]) {
    await s.send(prompt);
    assert.ok((await s.reply()).text.includes("ui-fixture"));
    assert.equal((await s.finished()).status, "failed");
  }
  assert.ok(!fs.existsSync(path.join(s.root, "other.md")));
  assert.deepEqual(fs.readdirSync(path.join(s.workspace, "notes")), []);
  const outside = path.join(s.root, "outside.md");
  fs.writeFileSync(outside, "unchanged");
  fs.symlinkSync(outside, path.join(s.workspace, "notes", "hi.md"));
  await s.send(write);
  assert.equal((await s.finished()).status, "failed");
  assert.ok(fs.readFileSync(outside, "utf8") === "unchanged");
  fs.linkSync(outside, path.join(s.workspace, "notes", "chip.md"));
  await s.send("在 notes/chip.md 里写一行“你好，附件”，用 deliver 把它发给我，然后只回复“发了”");
  assert.equal((await s.finished()).status, "failed");
  assert.ok(fs.readFileSync(outside, "utf8") === "unchanged");
});
