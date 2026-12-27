import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { Runner } from "../../../runner/core.ts";
import { EXIT_REFUSED, type Executor, type JobSpec } from "../../../runner/executor.ts";
import { unescapeMarkdown } from "../../agent/literal-text.ts";
import { streamEvents } from "../../api/client.ts";
import { EventSchema, type Event } from "../../api/schema.ts";
import { BatchSchema, DownMessageSchema, MAX_RESULTS_BYTES, type Batch, type DownMessage } from "../../computers/protocol.ts";
import type { LocalRequest } from "../turn/runtime.ts";

const root = mkdtempSync(join(tmpdir(), "fx-"));
const environment = { HOME: root, ALFRED_STATE_DIR: join(root, "state"), ALFRED_WORKSPACE: join(root, "workspace"), ALFRED_LOG: "error" };
const original = new Map(Object.keys(environment).map(key => [key, process.env[key]] as const));
Object.assign(process.env, environment);
after(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const { startApi } = await import("../../api/server.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { writeArgv } = await import("../../computers/calls.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { readBody } = await import("../../workbench/forward.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { alpha, command, content, messages, policy } = await import("../turn/fixtures.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { openRunnerGateway } = await import("./index.ts");

const write = { type: "message.send", ...command };
const follow = { type: "message.send", clientId: "follow", text: "Reply with 茶. Use another file instead." };
const file = "note.txt";
const argv = writeArgv(file, false);
const approved = { profile: "operate", argv, stdin: Buffer.from(content) };
const prefix = ["message.created", "run.updated", "question.asked", "question.answered", "run.updated", "message.created"];
const timeout = () => AbortSignal.timeout(15_000);

test("one approved physical write and one Pi answer survive duplicate commands, reconnects and restart", async t => {
  const f = fixture(t);
  const { runId, tap, before, intentId } = await offline(f);
  const g = await f.open();
  await g.replay(before);
  await g.retry(tap);
  await g.connect();
  const all = await g.deliveries([...prefix, "message.created", "run.updated"]);
  assert.deepEqual(all.slice(0, before.length), before);
  const answer = all[6];
  const final = all[7];
  assert.ok(answer?.type === "message.created" && final?.type === "run.updated");
  assert.deepEqual([answer.data.direction, answer.data.runId, answer.data.text], ["out", runId, "茶"]);
  assert.deepEqual([final.data.id, final.data.model, final.data.status], [runId, alpha.model, "done"]);
  const operation = { operationId: "write." + runId, outcome: "written", bytes: approved.stdin.length };
  assert.deepEqual(g.home.inspect(runId).operation, operation);
  const cost = g.charges(runId, 2);
  assert.equal(final.data.costUsd, cost / 1_000_000);
  const transcript = messages(f.calls[1]!);
  assert.deepEqual(transcript.filter(m => m.role === "user").map(m => m.content), [write.text, follow.text]);
  assert.deepEqual(transcript.find(m => m.role === "toolResult")?.content, [{ type: "text", text: JSON.stringify(operation) }]);
  assert.deepEqual(transcript.find(m => m.role === "toolResult")?.toolCallId, operation.operationId);
  assert.deepEqual(transcript.at(-3)?.content, [{
    type: "toolCall", name: "computer_write", id: operation.operationId, arguments: f.input,
  }]);
  await g.connect();
  await g.connect();
  await g.retry(tap);
  await g.close();
  await f.pi(runId, "answered");
  const next = await f.open();
  await next.connect();
  await next.retry(tap);
  await next.replay(all);
  assert.equal(next.charges(runId, 2), cost);
  assert.deepEqual(next.home.inspect(runId).operation, operation);
  await next.close();
  const saved = f.saved();
  assert.deepEqual([saved.phase, saved.intent_id, saved.decision], ["written", intentId, "confirm"]);
  assert.deepEqual(JSON.parse(String(saved.receipt)), { ...operation, intentId, computerId: f.computer.id });
  f.checkJob(runId, "written");
});

test("a successful exit lost before the hub leaves a visible missing receipt even after a later stop", async t => {
  const f = fixture(t);
  const { runId, tap, stop, before, intentId } = await offline(f);
  const g = await f.open();
  await g.replay(before);
  await g.connect(true);
  const dropped = await g.loseExit();
  f.writer.check(1);
  const pending = await g.deliveries([...prefix, "run.updated"]);
  assert.deepEqual(pending.slice(0, before.length), before);
  const last = pending.at(-1);
  assert.ok(last?.type === "run.updated");
  assert.deepEqual([last.data.id, last.data.status, last.data.title], [runId, "running", "Pending: Write uncertain"]);
  assert.equal(g.home.inspect(runId).pending?.decisionId, "receipt." + runId);
  await g.connect();
  await g.connect();
  await g.retry(tap);
  assert.equal(await g.post({ ...write, clientId: "again" }), 409);
  await g.close();
  f.uncertain(intentId, "uncertain");
  await f.pi(runId, "pending");
  const next = await f.open();
  await next.connect();
  await next.connect();
  await next.retry(tap);
  await next.replay(pending);
  const unresolved = { operationId: "write." + runId, outcome: "uncertain", bytes: 0 };
  assert.deepEqual(next.home.inspect(runId).operation, unresolved);
  const cost = next.charges(runId, 1);
  assert.equal(await next.post(stop), 202);
  const stopped = await next.deliveries([...prefix, "run.updated", "run.updated"]);
  assert.deepEqual(stopped.slice(0, -1), pending);
  const final = stopped.at(-1);
  assert.ok(final?.type === "run.updated");
  assert.deepEqual([final.data.status, final.data.costUsd], ["stopped", cost / 1_000_000]);
  await next.close();
  await f.pi(runId, "stopped");
  const later = await f.open();
  await later.connect();
  await later.retry(tap);
  assert.equal(await later.post({ ...write, clientId: "again" }), 409);
  await later.replay(stopped);
  assert.equal(later.charges(runId, 1), cost);
  assert.deepEqual(later.home.inspect(runId).operation, unresolved);
  await later.close();
  f.uncertain(intentId, "interrupted");
  f.checkJob(runId, "lost", dropped);
});

for (const reason of ["stop", "revoke", "profile", "input"] as const) {
  test("no file or writer process after " + reason, async t => {
    const f = fixture(t, reason);
    const { runId, tap, stop, before } = await offline(f);
    const g = await f.open();
    if (reason === "stop") assert.equal(await g.post(stop), 202);
    if (reason === "revoke") f.withdraw();
    await g.connect();
    const events = await g.deliveries([...prefix, "run.updated"]);
    assert.deepEqual(events.slice(0, -1), before);
    const last = events.at(-1);
    assert.ok(last?.type === "run.updated");
    if (reason === "stop") assert.equal(last.data.status, "stopped");
    else if (reason === "revoke") assert.match(last.data.title, /Pending: .*approval/i);
    else assert.equal(last.data.title, "Pending: Write uncertain");
    await g.connect();
    await g.retry(tap);
    await g.replay(events);
    g.charges(runId, 1);
    await g.close();
    if (reason === "profile" || reason === "input") f.checkJob(runId, reason);
    else f.noJob();
  });
}

function fixedWriter(workRoot: string, enforced: boolean) {
  assert.deepEqual(argv, ["sh", "-c", 'cat > "$1"', "sh", file]);
  const requests: JobSpec[] = [];
  let launches = 0;
  const exits: [number | null, string | null][] = [];
  const closed: Promise<void>[] = [];
  const executor: Executor = {
    enforces: enforced ? ["operate"] : [],
    start(spec, callbacks) {
      requests.push(spec);
      if (!spec.stdin || !isDeepStrictEqual(spec, approved)) {
        queueMicrotask(() => callbacks.exit({ code: EXIT_REFUSED, signal: null }));
        return { stop() {} };
      }
      const child = spawn("/bin/sh", argv.slice(1), {
        cwd: workRoot, env: { PATH: "/usr/bin:/bin" }, stdio: "pipe", detached: true,
      });
      function stop() {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      child.once("spawn", () => { launches++; });
      child.once("exit", (code, signal) => exits.push([code, signal]));
      child.stdout.on("data", data => callbacks.output("stdout", data));
      child.stderr.on("data", data => callbacks.output("stderr", data));
      let failed = false;
      child.once("error", () => { failed = true; });
      child.stdin.once("error", () => { failed = true; });
      closed.push(new Promise<void>(resolve => {
        child.once("close", (code, signal) => {
          resolve();
          if (failed) callbacks.exit({ code: EXIT_REFUSED, signal: null });
          else callbacks.exit({ code, signal });
        });
      }));
      child.stdin.end(spec.stdin);
      return { stop };
    },
  };
  function check(count: 0 | 1) {
    assert.equal(launches, count);
    assert.deepEqual(exits, count ? [[0, null]] : []);
    assert.deepEqual(readdirSync(workRoot), count ? [file] : []);
    if (count) assert.deepEqual(readFileSync(join(workRoot, file)), approved.stdin);
  }
  async function ended() {
    await Promise.race([
      Promise.all(closed),
      once(timeout(), "abort").then(() => assert.fail("Writer did not close")),
    ]);
  }
  return { executor, check, requests, ended };
}

function fixture(t: TestContext, reason?: "stop" | "revoke" | "profile" | "input") {
  const directory = mkdtempSync(join(root, "c-"));
  const workRoot = mkdtempSync(join(root, "w-"));
  const workspace = join(directory, "workspace");
  mkdirSync(workspace, { mode: 0o700 });
  const socket = join(directory, "api.sock");
  const writer = fixedWriter(workRoot, reason !== "profile");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("scratch", "computer");
  const grant = { botId: "alfred", computerId: computer.id, computerName: "scratch" };
  const events = new EventLog(join(directory, "grants.jsonl"));
  const access = new ComputerAccess({ events });
  assert.ok(access.record({ ...grant, profile: "operate" }));
  const input = { computer: computer.id, path: file, content: reason === "input" ? content + "!" : content };
  const calls: LocalRequest[] = [];
  const targets = new Map<string, { runId: string; position: number }>();
  const sent: (() => DownMessage[])[] = [];
  const accepted: Batch[] = [];
  const jobs: (() => number)[] = [];

  async function open() {
    const hub = new JobHub({ reconnectWindowMs: 0 });
    const run = t.mock.method(hub, "run");
    jobs.push(() => run.mock.callCount());
    const runtime = piRuntime(request => {
      calls.push(request);
      if (messages(request).at(-1)?.content === write.text) return { kind: "write", input };
      return { kind: "answer", text: "茶" };
    });
    const handler = createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id });
    const online = new EventEmitter();
    let stream: ServerResponse | undefined;
    let runner: Runner | undefined;
    let drop = false;
    let results = 0;
    const blocked = Promise.withResolvers<string | undefined>();
    const server = createServer((req, res) => {
      if (req.url === "/api/runner/results") {
        results++;
        if (drop && results === 2) {
          blocked.resolve(readBody(req, MAX_RESULTS_BYTES));
          return;
        }
      }
      return handler(req, res);
    });
    const service = await openRunnerGateway({
      directory, token: owner.token, policy, runCapMicros: 20_000, runtime,
      computer: { id: computer.id, unlocked: () => true, hub },
    }, alpha, targets);
    const { home } = service;
    let closeApi: (() => Promise<void>) | undefined;
    let closed = false;
    async function disconnect() {
      if (!runner) return;
      const gone = stream && !stream.closed ? once(stream, "close", { signal: timeout() }) : undefined;
      try {
        await Promise.all([runner.stop(), gone]);
      } finally {
        await runner.jobsEnded(5000);
        await writer.ended();
        runner = undefined;
      }
      assert.equal(hub.online(computer.id), false);
    }
    async function close() {
      if (closed) return;
      closed = true;
      try {
        await disconnect();
      } finally {
        hub.close();
        const stopped = new Promise<void>(resolve => server.close(() => resolve()));
        server.closeAllConnections();
        try {
          await Promise.all([stopped, closeApi?.()]);
        } finally {
          await service.close();
        }
      }
    }
    t.after(close);
    closeApi = await startApi({
      socket, ...service, pageSize: 1,
      computers: {
        attach(id, response, name) {
          stream = response;
          const writes = t.mock.method(response, "write");
          sent.push(() => writes.mock.calls.map(call => DownMessageSchema.parse(JSON.parse(String(call.arguments[0])))));
          service.computers.attach(id, response, name);
        },
        receive(id, json) {
          const reply = service.computers.receive(id, json);
          if (reply.status === 200 && !reply.body.duplicate) {
            const batch = BatchSchema.parse(json);
            accepted.push(batch);
            if (batch.events[0]?.type === "report") online.emit("report", id, batch, reply);
          }
          return reply;
        },
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    async function connect(lose = false) {
      drop = lose;
      const reported = once(online, "report", { signal: timeout() });
      if (runner) {
        assert.ok(stream);
        stream.destroy();
      } else {
        runner = new Runner({
          config: {
            server: url, workRoot, deviceId: computer.id, deviceToken: computer.token,
            accessClientId: "test.access", accessClientSecret: "test",
            executor: "process-group", folders: [], unenforcedProfiles: false,
            outageQueueBytes: 1024 * 1024, backoffCeilingMs: 100,
          },
          executor: writer.executor, log: () => {}, backoffBaseMs: 10,
        });
        runner.start();
      }
      const [id, batch, reply] = await reported;
      assert.equal(id, computer.id);
      assert.equal(batch.bootId, runner.bootId);
      assert.deepEqual(batch.events, [{ type: "report", jobIds: [] }]);
      assert.deepEqual(reply, { status: 200, body: { ack: batch.seq } });
      assert.deepEqual(hub.connected(), [{ id: computer.id, name: "scratch" }]);
    }

    async function loseExit() {
      const body = await Promise.race([
        blocked.promise,
        once(timeout(), "abort").then(() => assert.fail("Runner never posted the exit")),
      ]);
      assert.ok(body);
      const batch = BatchSchema.parse(JSON.parse(body));
      assert.equal(batch.bootId, runner?.bootId);
      assert.equal(batch.seq, 2);
      assert.equal(batch.events.length, 1);
      const exit = batch.events[0];
      assert.ok(exit?.type === "exit");
      assert.deepEqual([exit.code, exit.signal, exit.stoppedBy, exit.truncated], [0, null, null, false]);
      writer.check(1);
      await disconnect();
      assert.equal(results, 2);
      return batch;
    }

    async function post(body: unknown) {
      const response = await fetch(url + "/api/commands", {
        method: "POST", signal: timeout(), body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + owner.token, "Content-Type": "application/json" },
      });
      const receipt = await response.json();
      if (response.status === 200) assert.deepEqual(receipt, { accepted: false, duplicate: true });
      return response.status;
    }
    async function retry(tap: unknown) {
      assert.equal(await post(write), 200);
      assert.equal(await post(follow), 200);
      assert.equal(await post(tap), 404);
      assert.equal(await post({ ...follow, text: "Changed" }), 409);
    }
    async function deliveries(types: string[]) {
      const all: Event[] = [];
      for await (const frame of streamEvents(socket, { signal: timeout() })) {
        if (!Number.isFinite(frame.id)) continue;
        const event = EventSchema.parse(JSON.parse(frame.data));
        assert.equal(frame.id, all.length + 1);
        assert.equal(event.id, frame.id);
        assert.equal(frame.type, types[all.length]);
        assert.equal(event.type, frame.type);
        all.push(event);
        if (all.length === types.length) break;
      }
      assert.equal(all.length, types.length);
      await replay(all);
      return all;
    }
    async function replay(all: Event[]) {
      const after = Math.max(0, all.length - 2);
      const response = await fetch(url + "/api/events?after=999", {
        headers: { Authorization: "Bearer " + owner.token, "Last-Event-ID": String(after) }, signal: timeout(),
      });
      assert.equal(response.status, 200);
      assert.ok(response.body);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      const end = "event: caught-up\ndata: {}\n\n";
      let text = "";
      try {
        while (!text.includes(end)) {
          const next = await reader.read();
          assert.ok(!next.done);
          text += next.value;
        }
      } finally {
        await reader.cancel();
      }
      const frames = all.slice(after).map(item => "id: " + item.id + "\nevent: " + item.type + "\ndata: " + JSON.stringify(item) + "\n\n");
      assert.equal(text, ": ping\n\n" + frames.join("") + end);
      assert.deepEqual(service.events.readSince(0), all);
    }

    function charges(runId: string, count: number) {
      const { model, devices, attempts, spend } = home.inspect(runId);
      assert.deepEqual(devices, { submit: owner.id, answer: owner.id });
      assert.deepEqual(model, { status: "ready", choice: alpha });
      assert.deepEqual(calls.map(call => [call.provider, call.model]), Array(count).fill([alpha.provider, alpha.model]));
      assert.deepEqual(attempts.map(attempt => attempt?.purpose), ["initial", "result"].slice(0, count));
      let total = 0;
      for (const attempt of attempts) {
        assert.ok(attempt && attempt.runId === runId && attempt.status === "settled" && attempt.model === alpha.model);
        assert.ok(attempt.actualMicros && attempt.actualMicros > 0);
        total += attempt.actualMicros;
      }
      assert.deepEqual(spend.pending, []);
      assert.equal(spend.runMicros, BigInt(total));
      return total;
    }
    return { home, post, retry, deliveries, replay, connect, disconnect, loseExit, charges, close };
  }

  function saved() {
    const db = new DatabaseSync(join(directory, "core.sqlite"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT * FROM operation_writes").all();
      assert.equal(rows.length, 1);
      return rows[0]!;
    } finally {
      db.close();
    }
  }

  function uncertain(intentId: string, phase: "uncertain" | "interrupted") {
    const row = saved();
    assert.deepEqual([row.phase, row.intent_id, row.decision, row.receipt], [phase, intentId, "confirm", null]);
  }

  async function pi(runId: string, state: "answered" | "pending" | "stopped") {
    const request = runId + ".0";
    const storage = await openNodeSqliteStorage(join(directory, "engines", request + ".sqlite"));
    try {
      const scope = { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } as const;
      const agent = await storage.findDocument({ scope, kind: AgentDoc.definition.kind }, "current", context);
      assert.ok(agent);
      const current = await storage.document(agent.id, "current", context);
      assert.deepEqual(current?.value.model, { provider: alpha.provider, modelId: alpha.model });
      const { items } = await storage.scanSubmissions({}, 3, undefined, context);
      assert.deepEqual(items.map(item => [item.type, item.conversationId, item.requestId]), [
        ["input", ROOT_CONVERSATION_ID, request], ["input", ROOT_CONVERSATION_ID, "steer." + runId + ".6"],
      ]);
      const statuses = items.map(item => item.status);
      if (state === "answered") {
        assert.deepEqual(statuses, ["done", "done"]);
        assert.ok(items[0]?.answer);
        assert.equal(items[0].answer, items[1]?.answer);
      } else {
        if (state === "pending") assert.deepEqual(statuses, ["placed", "queued"]);
        else assert.deepEqual(statuses, ["unanswered", "unanswered"]);
        assert.ok(items.every(item => !item.answer));
      }
    } finally {
      await storage.close(context);
    }
  }

  function executions() {
    return events.readSince(0).filter(event => event.type === "computer.exec").map(event => event.data);
  }
  function commands() {
    return sent.flatMap(read => read()).filter(message => message.type === "exec");
  }
  function noJob() {
    assert.equal(jobs.reduce((sum, count) => sum + count(), 0), 0);
    assert.deepEqual(commands(), []);
    assert.deepEqual(executions(), []);
    assert.deepEqual(writer.requests, []);
    writer.check(0);
  }
  function checkJob(runId: string, outcome: "written" | "lost" | "profile" | "input", dropped?: Batch) {
    const stdin = Buffer.from(input.content);
    const refused = outcome === "profile" || outcome === "input";
    const lost = outcome === "lost";
    assert.equal(jobs.reduce((sum, count) => sum + count(), 0), 1);
    const sentJobs = commands();
    assert.equal(sentJobs.length, 1);
    const jobId = sentJobs[0]!.jobId;
    assert.deepEqual(sentJobs[0], {
      type: "exec", jobId, profile: "operate", argv, stdin: stdin.toString("base64"), timeoutMs: 5000, outputCapBytes: 1024 * 1024,
    });
    const received = accepted.flatMap(batch => batch.events).filter(event => event.type === "exit");
    assert.equal(received.length, lost ? 0 : 1);
    const exit = dropped?.events[0] ?? received[0];
    assert.ok(exit?.type === "exit");
    assert.deepEqual([exit.jobId, exit.code, exit.signal, exit.stoppedBy, exit.truncated], [
      jobId, refused ? EXIT_REFUSED : 0, null, null, false,
    ]);
    const log = executions();
    assert.equal(log.length, 1);
    const record = log[0]!;
    assert.deepEqual(record, {
      ...grant, runId, argv, profile: "operate", cut: false, tool: "write", stdinBytes: stdin.length,
      exitCode: lost ? null : exit.code, error: lost ? "lost" : null, signal: null, stoppedBy: null,
      durationMs: lost ? record.durationMs : exit.durationMs, stdoutBytes: 0, stderrBytes: record.stderrBytes,
    });
    assert.equal(record.stderrBytes > 0, outcome === "profile");
    assert.deepEqual(writer.requests, outcome === "profile" ? [] : [{ ...approved, stdin }]);
    writer.check(refused ? 0 : 1);
    assert.deepEqual(readdirSync(workspace), []);
  }
  function withdraw() {
    assert.ok(access.record({ ...grant, profile: "none" }));
  }
  return { open, writer, input, calls, targets, computer, saved, uncertain, pi, noJob, checkJob, withdraw };
}

async function offline(f: ReturnType<typeof fixture>) {
  const g = await f.open();
  await g.connect();
  assert.equal(await g.post(write), 202);
  const initial = await g.deliveries(prefix.slice(0, 3));
  const asked = initial[2];
  assert.ok(asked?.type === "question.asked");
  const { id, runId, questions } = asked.data;
  const card = questions[0]!;
  assert.deepEqual(questions, [g.home.inspect(runId).card]);
  assert.deepEqual(unescapeMarkdown(card.question).split("\n"), [
    "home / computer_write", "operationId：write." + runId, "botId：alfred", "profile：operate", "grantRevision：1",
    "computer：" + f.computer.id, "path：" + file, "append：false", "content：",
    ...f.input.content.split("\n").map(line => "│ " + line),
  ]);
  const tap = { type: "question.answer", questionId: id, answers: { [card.question]: "确认" } };
  const stop = { type: "run.stop", runId };
  assert.equal(await g.post({ ...follow, text: "确认" }), 409);
  assert.equal(await g.post({ ...tap, questionId: "other" }), 404);
  assert.equal(await g.post({ ...tap, answers: { other: "确认" } }), 400);
  assert.equal(g.home.inspect(runId).operation?.outcome, "waiting");
  f.noJob();
  await g.disconnect();
  assert.equal(await g.post(tap), 202);
  const wait = g.home.events(0).at(-1);
  assert.ok(wait?.kind === "progress" && wait.key === "runner");
  f.targets.set(follow.clientId, { runId, position: wait.id });
  assert.equal(await g.post(follow), 202);
  const before = await g.deliveries(prefix);
  assert.deepEqual(before.slice(0, 3), initial);
  assert.deepEqual(before[3]?.data, { id, runId, answers: tap.answers });
  const steer = before[5];
  assert.ok(steer?.type === "message.created");
  assert.deepEqual([steer.data.runId, steer.data.direction, steer.data.text], [runId, "in", follow.text]);
  assert.deepEqual(g.home.events(0).map(fact => fact.kind), ["accepted", "claimed", "waiting", "resumed", "progress", "steered"]);
  g.charges(runId, 1);
  await g.close();
  f.noJob();
  const row = f.saved();
  assert.deepEqual([row.operation_id, row.phase, row.decision, row.receipt], ["write." + runId, "approved", "confirm", null]);
  assert.deepEqual(JSON.parse(String(row.card)), card);
  assert.deepEqual(JSON.parse(String(row.intent)).call, { name: "computer_write", input: f.input });
  assert.equal(typeof row.intent_id, "string");
  return { runId, tap, stop, before, intentId: String(row.intent_id) };
}
