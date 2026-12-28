import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { getCurrentTools } from "@earendil-works/pi-ai";

import { request, streamEvents, type Frame } from "../../api/client.ts";
import { EventSchema, LiveEventSchema, MAX_COMMAND_BYTES, type Event } from "../../api/schema.ts";
import type { ApiOptions } from "../../api/server.ts";
import type { BudgetCharge } from "../budget/index.ts";
import type { Choice } from "../models/index.ts";
import type { PairedAskHost } from "../turn/asked.ts";
import type { DirectHost } from "../turn/direct.ts";
import type { InputWindow, LocalRequest, LocalScript, Response, WindowReport } from "../turn/runtime.ts";

const tmp = mkdtempSync(join(tmpdir(), "gw-"));
const workspace = join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = join(tmp, "state");
process.env.ALFRED_WORKSPACE = workspace;
mkdirSync(join(workspace, "inbox"), { recursive: true });
after(() => rmSync(tmp, { recursive: true, force: true }));

const { startApi } = await import("../../api/server.ts");
const { askCard, wrappedAnswer } = await import("../../agent/ask-format.ts");
const { ASK_TIMEOUT_MS } = await import("../../agent/config.ts");
const { BotStore } = await import("../../bots/store.ts");
const { writeArgv } = await import("../../computers/calls.ts");
const { ComputerAccess } = await import("../../computers/access.ts");
const { FakeRunner } = await import("../../computers/fake-runner.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { Budget } = await import("../budget/index.ts");
const { Journal } = await import("../journal/index.ts");
const { alpha, beta, command, content, messages, model, path, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { homeGateway, openRunnerGateway } = await import("./index.ts");

const send = { type: "message.send", clientId: "original", text: "  Hello\n你好  " } as const;
const write = { ...command, type: "message.send" } as const;
const timeout = () => AbortSignal.timeout(12_000);

function scratch(
  t: TestContext, targets?: ReadonlyMap<string, { runId: string; position: number }>, window?: InputWindow, automatic = false,
) {
  const directory = mkdtempSync(join(tmp, "h-"));
  const socket = join(directory, "api.sock");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const trigger = devices.createDevice("webhook", "trigger");
  const computer = devices.createDevice("scratch", "computer");
  const grants = new EventLog(join(directory, "grants.jsonl"));
  const access = new ComputerAccess({ events: grants });
  assert.ok(access.record({ botId: "alfred", computerId: computer.id, computerName: "scratch", profile: "operate" }));
  const calls: LocalRequest[] = [];
  const script = model(computer.id, calls);
  async function open(
    reply?: LocalScript,
    wrap?: (admit: NonNullable<ApiOptions["admit"]>) => NonNullable<ApiOptions["admit"]>,
    online = true,
    choice: Choice = alpha,
    selection?: { pairedAsk: PairedAskHost; direct?: DirectHost; now(): Date },
  ) {
    const hub = new JobHub(automatic ? { reconnectWindowMs: 0 } : {});
    const runtime = piRuntime((input, signal) => {
      if (!reply && (!automatic || messages(input).at(-1)?.content !== steer.text)) return script(input, signal);
      calls.push(input);
      if (reply) return reply(input, signal);
      return { kind: "answer", text: "茶" };
    }, undefined, window);
    const options = {
      directory, token: owner.token, policy: selection ? { ...policy, now: selection.now } : policy, runCapMicros: 20_000, runtime,
      direct: selection?.direct,
      computer: { id: computer.id, unlocked: () => true, hub },
    };
    const service = automatic ? await openRunnerGateway(options, choice, targets) : undefined;
    const home = service?.home ?? new TurnHome(options);
    const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id }));
    let closeApi: (() => Promise<void>) | undefined;
    let runner: InstanceType<typeof FakeRunner> | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      runner?.drop();
      hub.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeApi?.();
      await setImmediate();
      if (service) await service.close();
      else await home.close();
    }
    t.after(close);
    const gateway = service ?? homeGateway(home, choice, targets, {
      pairedAsk: selection?.pairedAsk, direct: selection?.direct && true,
    });
    closeApi = await startApi({
      socket, ...gateway, admit: wrap?.(gateway.admit) ?? gateway.admit, computers: service?.computers ?? hub, pageSize: 1,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    runner = new FakeRunner({ url, token: computer.token });
    if (online) {
      assert.equal(await runner.connect(), 200);
      assert.equal((await runner.report([])).status, 200);
    }
    async function post(body: unknown, token = owner.token, headers: Record<string, string> = {}) {
      const res = await fetch(url + "/api/commands", {
        method: "POST", signal: timeout(), body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      });
      await res.body?.cancel();
      return res.status;
    }
    async function stream(after = 0) {
      const res = await fetch(url + "/api/events?after=" + after, {
        headers: { Authorization: "Bearer " + owner.token }, signal: timeout(),
      });
      assert.equal(res.status, 200);
      assert.ok(res.body);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      t.after(async () => { await reader.cancel().catch(() => {}); });
      let pending = "";
      return async (until = "event: caught-up\ndata: {}\n\n") => {
        while (!pending.includes(until)) {
          const result = await reader.read();
          assert.ok(!result.done);
          pending += result.value;
        }
        const end = pending.indexOf(until) + until.length;
        const text = pending.slice(0, end);
        pending = pending.slice(end);
        return text;
      };
    }
    return { home, gateway, runner, post, stream, close, url, hub, service, runtime };
  }
  async function post(body: unknown, signal = timeout(), appId = owner.id) {
    const req = httpRequest({
      socketPath: socket, method: "POST", path: "/commands", signal, agent: false,
      headers: { "Content-Type": "application/json", "Alfred-Device-Id": appId },
    });
    req.end(JSON.stringify(body));
    const [res] = await once(req, "response");
    let text = "";
    res.setEncoding("utf8");
    for await (const chunk of res) text += chunk;
    return { status: res.statusCode, body: text };
  }
  async function frames(end: string, after = 0) {
    const received: Frame[] = [];
    for await (const frame of streamEvents(socket, { after: 1000, lastEventId: after, signal: timeout() })) {
      received.push(frame);
      const parsed = JSON.parse(frame.data);
      if (Number.isNaN(frame.id)) {
        assert.deepEqual(LiveEventSchema.parse(parsed), parsed);
        continue;
      }
      const event = EventSchema.parse(parsed);
      assert.deepEqual(event, parsed);
      assert.equal(frame.id, event.id);
      assert.equal(frame.type, event.type);
      if (frame.type === end || (event.type === "run.updated" && event.data.status === end)) return received;
    }
    assert.fail("Stream ended early");
  }
  return { directory, socket, devices, owner, trigger, computer, calls, open, post, frames, access };
}

function checked(frames: Frame[], types: string[], after = 0): Event[] {
  const stored = frames.filter((frame) => Number.isFinite(frame.id));
  assert.deepEqual(stored.map((frame) => frame.type), types);
  assert.deepEqual(stored.map((frame) => frame.id), types.map((_, i) => after + i + 1));
  return stored.map((frame) => EventSchema.parse(JSON.parse(frame.data)));
}

function sse(frames: Frame[]) {
  return frames.map(({ id, type, data }) => "id: " + id + "\nevent: " + type + "\ndata: " + data + "\n\n").join("");
}

const message = "message.created";
const run = "run.updated";
const ask = "question.asked";
const answered = "question.answered";
const caughtUp = "event: caught-up\ndata: {}\n\n";

test("only explicit admission replaces the original in-memory duplicate rule", async (t) => {
  const socket = join(tmp, "legacy.sock");
  const submitted: string[] = [];
  const close = await startApi({
    socket, events: new EventLog(join(tmp, "legacy.jsonl")),
    handler: {
      async submit(inbound) { submitted.push(inbound.text); },
      async answerQuestion() { return false; },
      async stopRun() { return false; },
    },
  });
  t.after(close);
  assert.equal((await request(socket, "POST", "/commands", send)).status, 202);
  const retry = await request(socket, "POST", "/commands", { ...send, text: "changed" });
  assert.equal(retry.status, 200);
  assert.deepEqual(JSON.parse(retry.body), { accepted: false, duplicate: true });
  assert.deepEqual(submitted, [send.text]);
});

test("roles, size, command, bot and inbox checks precede admission, which rejects unsupported shapes", async (t) => {
  const f = scratch(t);
  let admissions = 0;
  const g = await f.open(undefined, (admit) => (input) => {
    admissions++;
    return admit(input);
  });
  assert.equal(await g.post(send, "invalid"), 401);
  assert.equal(await g.post(send, f.computer.token), 403);
  assert.equal(await g.post(send, f.trigger.token), 403);
  const oversized = httpRequest({
    socketPath: f.socket, path: "/commands", method: "POST", signal: timeout(),
    headers: { "Content-Type": "application/json" },
  });
  oversized.end(JSON.stringify({ ...send, text: "a".repeat(MAX_COMMAND_BYTES) }));
  const [res] = await once(oversized, "response");
  res.resume();
  assert.equal(res.statusCode, 413);
  assert.equal((await f.post({ ...send, token: "synthetic" })).status, 400);
  assert.equal((await f.post({ ...send, model: "other" })).status, 400);
  assert.equal((await f.post({ ...send, botId: "other" })).status, 503);
  const attachment = { ...send, files: [{ path: "inbox/test" }] };
  assert.match((await f.post(attachment)).body, /no such file/);
  assert.equal(admissions, 0);
  writeFileSync(join(workspace, "inbox/test"), "data");
  for (const body of [
    attachment, { ...send, input: "voice" }, { ...send, text: "/model" },
    { ...send, text: "Bearer dummy" }, { ...send, text: f.owner.token }, { ...send, clientId: f.owner.token },
    { ...send, text: "a " + f.computer.token + " here" }, { ...send, clientId: f.trigger.token },
    { ...send, text: "first\0last" }, { ...send, clientId: "sk-" + "a".repeat(26) },
    { ...send, clientId: "ghp_" + "0123456789".repeat(3) },
  ]) assert.equal((await f.post(body)).status, 400);
  assert.equal(admissions, 11);
  assert.deepEqual(g.home.events(0), []);
  assert.equal(f.calls.length, 0);
  const clientId = "B58010E9-8E76-49F2-9C57-3A177C839D8C";
  assert.equal(await g.post({ ...write, clientId }), 202);
  const [stored] = checked(await f.frames(ask), [message, run, ask]);
  assert.ok(stored?.type === message && stored.data.clientId === clientId);
});

test("a failed commit has no acknowledgement, a lost one survives conflicts, simultaneous retries and restart", async (t) => {
  const f = scratch(t);
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  t.after(() => { release.resolve(); answer.resolve(); });
  const text = "The original answer with line breaks.\nSecond line.";
  const g = await f.open(async () => {
    await answer.promise;
    return { kind: "answer", text };
  }, (admit) => async (input) => {
    const result = await admit(input);
    if (result === "accepted") {
      committed.resolve();
      await release.promise;
    }
    return result;
  });
  const lock = new DatabaseSync(join(f.directory, "commands.sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.equal((await f.post(send)).status, 500);
  } finally {
    lock.close();
  }
  assert.deepEqual(g.home.events(0), []);
  const read = await g.stream();
  assert.equal(await read(), ": ping\n\n" + caughtUp);
  const lost = new AbortController();
  const dropped = assert.rejects(f.post(send, AbortSignal.any([lost.signal, timeout()])), /abort/i);
  await Promise.race([committed.promise, once(timeout(), "abort").then(() => assert.fail("No admission"))]);
  const id = g.home.events(0)[0]!.runId;
  assert.equal(g.home.inspect(id).model?.choice?.model, alpha.model);
  const conflict = { ...send, text: "changed" };
  const retries = await Promise.all([f.post(send), g.post({ ...send, botId: "alfred", input: "text" }), g.post(conflict)]);
  assert.deepEqual(retries, [{ status: 200, body: '{"accepted":false,"duplicate":true}' }, 200, 409]);
  lost.abort();
  await dropped;
  release.resolve();
  const early = await f.frames("running");
  checked(early, [message, run]);
  const partial = await f.frames(message);
  assert.deepEqual(partial, early.slice(0, 1));
  answer.resolve();
  const result = await f.frames("done");
  const durable = result.filter((frame) => Number.isFinite(frame.id));
  const events = checked(result, [message, run, message, run]);
  const [incoming, running, outgoing, done] = events;
  assert.ok(incoming?.type === message && outgoing?.type === message && running?.type === run && done?.type === run);
  const facts = g.home.events(0);
  assert.match(id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.deepEqual(incoming.data, {
    id: incoming.data.id, channel: "app", direction: "in", text: send.text, at: facts[0]!.at, clientId: send.clientId,
    files: [], runId: id,
  });
  assert.notEqual(incoming.data.id, outgoing.data.id);
  assert.equal(outgoing.data.direction, "out");
  assert.equal(outgoing.data.text, text);
  assert.equal(outgoing.data.runId, id);
  assert.deepEqual(events.map((event) => event.at), [facts[0]!.at, facts[1]!.at, facts[2]!.at, facts[2]!.at]);
  assert.equal(done.data.status, "done");
  assert.equal(done.data.model, alpha.model);
  assert.ok(done.data.costUsd > 0);
  assert.equal(done.data.costUsd, Number(g.home.inspect(id).spend.runMicros) / 1_000_000);
  assert.equal(done.data.endedAt, facts[2]!.at);
  assert.equal(done.data.startedAt, running.data.startedAt);
  assert.equal(running.data.id, id);
  const live = await read(sse(durable.slice(-2)));
  const pieces = live.split("\n\n").filter((part) => part.startsWith("event: message.delta"));
  assert.ok(pieces.length > 1);
  const deltas = pieces.map((part) => LiveEventSchema.parse(JSON.parse(part.split("data: ")[1]!)));
  assert.equal(deltas.map((delta) => {
    assert.ok(delta.type === "message.delta" && delta.data.runId === id);
    return delta.data.text;
  }).join(""), text);
  assert.equal(f.calls.length, 1);
  assert.equal(messages(f.calls[0]!).at(-1)?.content, send.text);
  await g.close();
  const next = await f.open();
  assert.equal(await next.post(send), 200);
  assert.equal((await f.post(conflict)).status, 409);
  assert.deepEqual(await f.frames("done"), durable);
  assert.deepEqual(await f.frames("done", 2), durable.slice(2));
  assert.equal(await (await next.stream(3))(), ": ping\n\n" + sse(durable.slice(3)) + caughtUp);
  assert.equal(f.calls.length, 1);
  assert.equal(next.runner.of("exec").length, 0);
});

async function pending(
  f: ReturnType<typeof scratch>, online = true, wrap?: Parameters<typeof f.open>[1], choice: Choice = alpha,
) {
  const g = await f.open(undefined, wrap, online, choice);
  assert.equal(await g.post(write), 202);
  const before = await f.frames(ask);
  const events = checked(before, [message, run, ask]);
  const asked = events[2];
  assert.ok(asked?.type === ask);
  const { id, runId, questions } = asked.data;
  const card = g.home.inspect(runId).card;
  assert.ok(card);
  assert.deepEqual(questions, [card]);
  assert.equal(asked.at, g.home.events(0).at(-1)?.at);
  assert.equal(f.calls.length, 1);
  assert.equal(g.runner.of("exec").length, 0);
  const tap = { type: "question.answer", questionId: id, answers: { [card.question]: "确认" } };
  const stop = { type: "run.stop", runId };
  return { g, before, tap, stop, runId, card };
}

test("the exact recovered card accepts one owner tap, with a bounded result and stable replay", async (t) => {
  const f = scratch(t);
  const { g, before, tap, runId, card } = await pending(f);
  await g.close();
  const next = await f.open();
  assert.equal(await (await next.stream())(), ": ping\n\n" + sse(before) + caughtUp);
  assert.equal(await next.post({ ...send, text: "确认" }), 409);
  assert.equal(await next.post({ ...tap, questionId: "other" }), 404);
  for (const answers of [{ other: "确认" }, { [card.question]: "yes" }, { ...tap.answers, extra: "确认" }]) {
    assert.equal(await next.post({ ...tap, answers }), 400);
  }
  assert.equal(next.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(next.home.inspect(runId).card, card);
  const results = await Promise.all([next.post(tap), next.post(tap)]);
  assert.deepEqual(results.sort(), [202, 404]);
  const jobId = await next.runner.nextJob();
  const answeredOnce = await f.frames(answered, before.length);
  const [decision] = checked(answeredOnce, [answered], before.length);
  assert.ok(decision?.type === answered);
  assert.deepEqual(decision.data, { id: tap.questionId, runId, answers: tap.answers });
  assert.equal(decision.at, next.home.events(0).find((event) => event.kind === "resumed")?.at);
  assert.equal(f.calls.length, 1);
  const reply = await next.runner.post([FakeRunner.output(jobId, "PRIVATE-output"), FakeRunner.exit(jobId)]);
  assert.equal(reply.status, 200);
  const all = (await f.frames("done")).filter((frame) => Number.isFinite(frame.id));
  const events = checked(all, [message, run, ask, answered, message, run]);
  assert.deepEqual(all.slice(0, before.length), before);
  assert.deepEqual(all.slice(3, 4), answeredOnce);
  assert.equal(f.calls.length, 2);
  assert.equal(next.runner.of("exec").length, 1);
  const result = messages(f.calls[1]!).at(-1);
  assert.ok(result?.role === "toolResult" && Array.isArray(result.content));
  assert.deepEqual(JSON.parse(result.content[0]!.text), {
    operationId: "write." + runId, outcome: "written", bytes: Buffer.byteLength(content),
  });
  assert.doesNotMatch(JSON.stringify([events, f.calls]), /PRIVATE-output/);
  assert.equal(await next.post(tap), 404);
  await next.close();
  const replay = await f.open();
  assert.equal(await replay.post(write), 200);
  assert.equal(await replay.post(tap), 404);
  assert.equal(await (await replay.stream())(), ": ping\n\n" + sse(all) + caughtUp);
  assert.equal(f.calls.length, 2);
  assert.equal(replay.runner.of("exec").length, 0);
});

test("only the owner may stop or answer and a stopped card closes before the run even after restart", async (t) => {
  const f = scratch(t);
  const { g, before, tap, stop, runId } = await pending(f);
  const revoked = f.devices.createDevice("old");
  f.devices.revokeDevice(revoked.id);
  for (const body of [tap, stop]) {
    assert.equal(await g.post(body, "unknown"), 401);
    assert.equal(await g.post(body, revoked.token), 401);
    assert.equal(await g.post(body, f.computer.token), 403);
    assert.equal(await g.post(body, f.trigger.token), 403);
  }
  assert.equal(await g.post({ ...stop, runId: "232323" === runId ? "343434" : "232323" }), 404);
  assert.equal(await g.post(stop), 202);
  assert.equal(await g.post(tap), 404);
  assert.equal(await g.post(stop), 404);
  const all = await f.frames("stopped");
  const events = checked(all, [message, run, ask, answered, run]);
  assert.deepEqual(all.slice(0, 3), before);
  assert.deepEqual(events[3]?.data, { id: tap.questionId, runId, cancelled: true, answers: {} });
  assert.equal(events[3]?.at, g.home.events(0).at(-1)?.at);
  assert.equal(events[4]?.at, events[3]?.at);
  assert.equal(g.runner.of("exec").length, 0);
  await g.close();
  const next = await f.open();
  assert.deepEqual(await f.frames("stopped"), all);
  assert.equal(await next.post(tap), 404);
  assert.equal(f.calls.length, 1);
  assert.equal(next.runner.of("exec").length, 0);
});

test("a decline restores its own label and a new turn straddles the last backlog read", async (t) => {
  const f = scratch(t);
  const { g, tap, card } = await pending(f);
  const decline = { ...tap, answers: { [card.question]: "不要" } };
  assert.equal(await g.post(decline), 202);
  const events = checked(await f.frames("done"), [message, run, ask, answered, message, run]);
  const decision = events[3];
  assert.ok(decision?.type === answered);
  assert.deepEqual(decision.data.answers, decline.answers);
  assert.equal(g.runner.of("exec").length, 0);
  await g.close();
  const next = await f.open(() => ({ kind: "answer", text: "second" }));
  const source = next.gateway.events;
  const page = source.readSince.bind(source);
  let added = false;
  t.mock.method(source, "readSince", (after: number, limit: number) => {
    const batch = page(after, limit);
    if (!added && after === events.length && batch.length === 0) {
      added = true;
      next.gateway.admit(send);
    }
    return batch;
  });
  const replay = await next.stream(5);
  const switchOver = await replay();
  assert.ok(added);
  const all = (await f.frames("done", 6)).filter((frame) => Number.isFinite(frame.id));
  checked(all, [message, run, message, run], 6);
  const last = events[5]!;
  const tail = sse([{ id: 6, type: run, data: JSON.stringify(last) }]);
  assert.equal(switchOver, ": ping\n\n" + tail + sse(all.slice(0, 1)) + caughtUp);
  const live = await replay(sse(all.slice(-2)));
  assert.ok(live.startsWith(sse(all.slice(1, 2))));
  assert.equal(f.calls.length, 3);
  assert.equal(next.runner.of("exec").length, 0);
});

test("reentrant cursor reads see each committed event once", async (t) => {
  const f = scratch(t);
  const { home, gateway } = await f.open();
  const initial = home.submit(send);
  assert.equal(initial.status, "accepted");
  assert.ok(await home.stop(initial.receipt.runId));
  const seen: number[] = [];
  const detach = gateway.events.subscribe((event) => {
    if (!("id" in event)) return;
    seen.push(event.id);
    gateway.events.lastId();
    gateway.events.readSince(event.id);
  });
  assert.equal(gateway.events.lastId(), 2);
  detach();
  assert.deepEqual(seen, [1, 2]);
  checked(await f.frames("stopped"), [message, run]);
  assert.equal(f.calls.length, 0);
});

test("an admission from a live listener cannot overtake the preceding terminal", async (t) => {
  const f = scratch(t);
  const g = await f.open(() => ({ kind: "answer", text: "Reply" }));
  const read = await g.stream();
  assert.equal(await read(), ": ping\n\n" + caughtUp);
  const { events } = g.gateway;
  let admitted: string | undefined;
  let committed: number[] = [];
  const detach = events.subscribe((event) => {
    if (event.type !== message || event.data.direction !== "out") return;
    detach();
    admitted = g.gateway.admit({ ...send, clientId: "second", text: "Follow up" });
    committed = events.readSince(event.id).map((item) => item.id);
  });
  t.after(detach);
  assert.equal(await g.post(send), 202);
  const end = (await f.frames("done", 4)).at(-1)!;
  const live = await read(sse([end]));
  const stored = live.split("\n\n").filter((block) => block.startsWith("id: "));
  const replay = await backlog(g, [message, run, message, run, message, run, message, run]);
  assert.equal(admitted, "accepted");
  assert.deepEqual(committed, [4, 5]);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(stored.map((block) => Number(block.split("\n")[0]!.slice(4))), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(stored.join("\n\n") + "\n\n", sse(replay.frames));
});

function advance(directory: string, action: (journal: InstanceType<typeof Journal>) => void) {
  const db = new DatabaseSync(join(directory, "commands.sqlite"));
  try {
    action(new Journal(db));
  } finally {
    db.close();
  }
}

for (const phase of ["accepted", "claimed", "resumed", "progress"] as const) {
  test("recovery after " + phase + " keeps the approved destination without replaying a command", async (t) => {
    const f = scratch(t);
    const textOnly = phase === "accepted" || phase === "claimed";
    if (textOnly) {
      const g = await f.open();
      t.mock.method(g.home, "drive", async () => "accepted");
      assert.equal(await g.post(send), 202);
      const id = g.home.events(0)[0]!.runId;
      assert.throws(() => homeGateway(g.home, beta), /Destination/);
      await g.close();
      if (phase === "claimed") {
        advance(f.directory, (journal) => assert.equal(journal.claim("owner", id).status, "applied"));
      }
    } else {
      const { g, card, tap, runId } = await pending(f);
      t.mock.method(g.home, "drive", async () => "waiting");
      assert.equal(await g.post({ ...tap, answers: { [card.question]: "不要" } }), 202);
      const operation = g.home.inspect(runId).operation;
      assert.equal(operation?.outcome, "declined");
      await g.close();
      advance(f.directory, (journal) => {
        assert.equal(journal.resume("owner", runId, operation.operationId).status, "applied");
        if (phase === "progress") {
          assert.equal(journal.append("owner", runId, "tool", JSON.stringify(operation)).status, "applied");
        }
      });
    }
    const resume = t.mock.method(TurnHome.prototype, "drive");
    const next = await f.open(() => ({ kind: "answer", text: "Recovered" }));
    assert.equal(resume.mock.callCount(), 1);
    assert.equal(await next.post(textOnly ? send : write), 200);
    const types = textOnly ? [message, run, message, run] : [message, run, ask, answered, message, run];
    checked(await f.frames("done"), types);
    assert.equal(f.calls.length, textOnly ? 1 : 2);
    assert.ok(f.calls.every((call) => call.provider === alpha.provider && call.model === alpha.model));
    assert.equal(next.runner.of("exec").length, 0);
    assert.equal(resume.mock.callCount(), 1);
  });
}

test("a late provider cannot answer a stopped turn and a retry during stop is still a duplicate", { timeout: 15_000 }, async (t) => {
  const f = scratch(t);
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const g = await f.open(async (_, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await release.promise;
    return { kind: "answer", text: "TOO LATE" };
  });
  const read = await g.stream();
  await read();
  assert.equal(await g.post(send), 202);
  await started.promise;
  const runId = g.home.events(0)[0]!.runId;
  const stopping = g.post({ type: "run.stop", runId });
  await aborted.promise;
  assert.equal(await g.post(send), 200);
  assert.equal(await g.post(write), 409);
  assert.equal(g.gateway.events.lastId(), 2);
  release.resolve();
  assert.equal(await stopping, 202);
  const history = await f.frames("stopped");
  checked(history, [message, run, run]);
  assert.equal(await read(sse(history.slice(-1))), sse(history));
  await g.close();
  const replay = await f.open();
  assert.deepEqual(await f.frames("stopped"), history);
  assert.equal(f.calls.length, 1);
  assert.equal(replay.runner.of("exec").length, 0);
});

test("an interrupted provider stays pending with an unresolved charge, never a free success", async (t) => {
  const f = scratch(t);
  const g = await f.open(() => { throw new Error("Interrupted provider"); });
  assert.equal(await g.post(send), 202);
  const waiting = await f.frames("running", 2);
  const [pending] = checked(waiting, [run], 2);
  assert.ok(pending?.type === run && pending.data.title.includes("Pending"));
  const runId = pending.data.id;
  const spend = g.home.inspect(runId).spend;
  assert.ok(spend.pending.length === 1 && spend.runMicros > 0n);
  assert.equal(await g.post({ type: "run.stop", runId }), 202);
  const history = await f.frames("stopped");
  const events = checked(history, [message, run, run, run]);
  const terminal = events.at(-1);
  assert.ok(terminal?.type === run);
  assert.equal(terminal.data.costUsd, Number(spend.runMicros) / 1_000_000);
  assert.match(terminal.data.error ?? "", /unresolved/i);
  await g.close();
  const db = new DatabaseSync(join(f.directory, "core.sqlite"));
  try {
    const budget = new Budget(db, policy);
    assert.equal(budget.reconcile(spend.pending[0]!, 1), "settled");
  } finally {
    db.close();
  }
  const next = await f.open();
  const settled = next.home.inspect(runId).spend;
  assert.equal(settled.runMicros, 1n);
  assert.deepEqual(settled.pending, []);
  assert.deepEqual(await f.frames("stopped"), history);
  assert.equal(f.calls.length, 1);
});

test("the verified app device is bound through the workbench and rechecked at the socket", async (t) => {
  const f = scratch(t);
  const other = f.devices.createDevice("other");
  const { g, tap, stop, runId } = await pending(f);
  const pretend = { "Alfred-Device-Id": f.owner.id, "Alfred-Device-Role": "app" };
  for (const body of [send, tap, stop]) {
    assert.equal((await request(f.socket, "POST", "/commands", body, { signal: timeout() })).status, 403);
    assert.equal((await f.post(body, timeout(), other.id)).status, 403);
    assert.equal(await g.post(body, other.token, pretend), 403);
  }
  const otherStream = await fetch(g.url + "/api/events", {
    headers: { ...pretend, Authorization: "Bearer " + other.token }, signal: timeout(),
  });
  await otherStream.body?.cancel();
  assert.equal(otherStream.status, 403);
  assert.deepEqual(g.home.inspect(runId).devices, { submit: f.owner.id });
  assert.equal(g.runner.of("exec").length, 0);
  assert.equal(await g.post(write, f.owner.token, { "Alfred-Device-Id": other.id }), 200);
  f.devices.revokeDevice(f.owner.id);
  for (const body of [send, tap, stop]) {
    assert.equal(await g.post(body), 401);
    assert.equal((await f.post(body)).status, 403);
  }
  assert.equal(f.calls.length, 1);
  assert.equal(g.runner.of("exec").length, 0);
});

for (const restart of [false, true]) {
  test("partial admission preserves attribution and model across " + (restart ? "restart" : "retry"), async (t) => {
    const f = scratch(t);
    const reply = () => ({ kind: "answer", text: "Only once." } as const);
    const first = await f.open(reply);
    const lock = new DatabaseSync(join(f.directory, "core.sqlite"));
    try {
      lock.exec("BEGIN IMMEDIATE");
      assert.equal(await first.post(send), 500);
    } finally {
      lock.close();
    }
    const [accepted] = first.home.events(0);
    assert.equal(accepted?.kind, "accepted");
    assert.equal(f.calls.length, 0);
    assert.equal(await first.post({ ...send, text: "changed" }), 409);
    assert.throws(() => homeGateway(first.home, beta), /Destination/);
    assert.equal(first.home.inspect(accepted.runId).model, undefined);
    let next = first;
    if (restart) {
      await first.close();
      next = await f.open(reply);
    }
    assert.equal(await next.post(send), 200);
    checked(await f.frames("done"), [message, run, message, run]);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.model, alpha.model);
    assert.deepEqual(next.home.inspect(accepted.runId).devices, { submit: f.owner.id });
  });
}

test("an approved card waits for the registered runner and resumes once", async (t) => {
  const f = scratch(t);
  const { g, tap, runId, before } = await pending(f);
  t.mock.method(g.home, "drive", async () => "waiting");
  assert.equal(await g.post(tap), 202);
  assert.equal(g.home.inspect(runId).operation?.outcome, "approved");
  await g.close();
  const resume = t.mock.method(TurnHome.prototype, "drive");
  const next = await f.open(undefined, undefined, false);
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(next.gateway.resume(), false);
  assert.equal(await next.post(tap), 404);
  assert.equal(await next.post(write), 200);
  assert.equal(next.home.inspect(runId).operation?.outcome, "approved");
  assert.deepEqual(await f.frames(ask), before);
  const other = f.devices.createDevice("other", "computer");
  const runner = new FakeRunner({ url: next.url, token: other.token });
  try {
    assert.equal(await runner.connect(), 200);
    assert.equal((await runner.report([])).status, 200);
    assert.equal(next.gateway.resume(), false);
    assert.equal(runner.of("exec").length, 0);
  } finally {
    runner.drop();
  }
  assert.equal(await next.runner.connect(), 200);
  assert.equal((await next.runner.report([])).status, 200);
  assert.equal(next.gateway.resume(), true);
  assert.equal(next.gateway.resume(), false);
  const job = await next.runner.nextJob();
  assert.equal((await next.runner.post([FakeRunner.exit(job)])).status, 200);
  checked(await f.frames("done"), [message, run, ask, answered, run, message, run]);
  assert.equal(next.gateway.resume(), false);
  assert.equal(next.runner.of("exec").length, 1);
  assert.equal(f.calls.length, 2);
});

test("an uncertain write is not retried on reconnect", async (t) => {
  const f = scratch(t);
  const { g, tap, runId } = await pending(f);
  assert.equal(await g.post(tap), 202);
  await g.runner.nextJob();
  g.hub.close();
  await f.frames("running", 4);
  assert.equal(g.home.inspect(runId).operation?.outcome, "uncertain");
  assert.equal(g.gateway.resume(), false);
  await g.close();
  const next = await f.open();
  assert.equal(next.gateway.resume(), false);
  assert.equal(await next.post(tap), 404);
  assert.equal(next.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
});

test("a busy rejection and a rolled-back command cannot claim an unused client id", async (t) => {
  const f = scratch(t);
  const { g, stop } = await pending(f);
  assert.equal(await g.post(send), 409);
  assert.equal(await g.post(stop), 202);
  t.mock.method(Journal.prototype, "admit", () => { throw new Error("Interrupted before commit"); }, { times: 1 });
  assert.equal(await g.post({ ...send, text: "Never admitted" }), 500);
  assert.ok(!g.home.events(0).some((event) => event.clientId === send.clientId));
  await g.close();
  const next = await f.open(() => ({ kind: "answer", text: "Only the accepted one" }));
  const accepted = { ...send, text: "Accepted" };
  assert.equal(await next.post(accepted), 202);
  const [incoming] = checked(await f.frames("done", 5), [message, run, message, run], 5);
  assert.ok(incoming?.type === message);
  assert.equal(incoming.data.text, accepted.text);
  assert.equal(incoming.data.clientId, send.clientId);
  assert.equal(f.calls.length, 2);
});

test("reconnecting after a grant change cannot execute the approved write", async (t) => {
  const f = scratch(t);
  const { g, tap, runId } = await pending(f);
  t.mock.method(g.home, "drive", async () => "waiting");
  assert.equal(await g.post(tap), 202);
  await g.close();
  const next = await f.open();
  const events = new EventLog(join(f.directory, "grants.jsonl"));
  const access = new ComputerAccess({ events });
  for (const profile of ["none", "operate"] as const) {
    assert.ok(access.record({ computerId: f.computer.id, botId: "alfred", computerName: "scratch", profile }));
  }
  assert.equal(next.gateway.resume(), false);
  assert.equal(next.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(await next.post({ type: "run.stop", runId }), 202);
});

async function backlog(g: Awaited<ReturnType<ReturnType<typeof scratch>["open"]>>, types: string[]) {
  const raw = await (await g.stream())();
  const frames = raw.split("\n\n").filter((block) => block.startsWith("id: ")).map((block) => {
    const [id, type, data] = block.split("\n");
    return { id: Number(id!.slice(4)), type: type!.slice(7), data: data!.slice(6) };
  });
  const events = checked(frames, types);
  assert.equal(raw, ": ping\n\n" + sse(frames) + caughtUp);
  return { raw, events, frames };
}

for (const change of ["none", "regrant", "expiry"] as const) {
  test("an offline tap is acknowledged once across reopen and " + change, async (t) => {
    const f = scratch(t);
    const { g, tap, stop, runId, before } = await pending(f, false);
    const read = await g.stream();
    assert.equal(await read(), ": ping\n\n" + sse(before) + caughtUp);
    assert.equal(await g.post(tap), 202);
    const types = [message, run, ask, answered, run];
    const sent = await backlog(g, types);
    assert.deepEqual(sent.events[3]?.data, { id: tap.questionId, runId, answers: tap.answers });
    const wait = sent.events[4];
    assert.ok(wait?.type === run && wait.data.status === "running");
    assert.equal(wait.data.title, "Waiting for computer " + f.computer.id);
    const delivered = sse(sent.frames.slice(3));
    assert.equal(await read(delivered), delivered);
    assert.equal(await g.post(tap), 404);
    await g.close();
    const next = await f.open(undefined, undefined, false);
    assert.equal((await backlog(next, types)).raw, sent.raw);
    assert.equal(await next.runner.connect(), 200);
    assert.equal((await next.runner.report([])).status, 200);
    if (change === "none") {
      assert.equal(next.gateway.resume(), true);
      const job = await next.runner.nextJob();
      assert.equal((await next.runner.post([FakeRunner.exit(job)])).status, 200);
      await f.frames("done");
      types.push(message, run);
      assert.equal(next.runner.of("exec").length, 1);
      assert.equal(f.calls.length, 2);
    } else {
      if (change === "regrant") {
        const access = new ComputerAccess({ events: new EventLog(join(f.directory, "grants.jsonl")) });
        for (const profile of ["none", "operate"] as const) {
          assert.ok(access.record({ computerId: f.computer.id, botId: "alfred", computerName: "scratch", profile }));
        }
      } else {
        const late = Date.now() + 660_000;
        t.mock.method(Date, "now", () => late);
      }
      assert.equal(next.gateway.resume(), false);
      assert.equal(next.gateway.resume(), false);
      types.push(run);
      const pending = (await backlog(next, types)).events.at(-1);
      assert.ok(pending?.type === run && pending.data.status === "running");
      assert.match(pending.data.title, /Pending: .*approval/i);
      assert.equal(next.runner.of("exec").length, 0);
      assert.equal(f.calls.length, 1);
    }
    const after = await backlog(next, types);
    assert.deepEqual(after.frames.slice(0, sent.frames.length), sent.frames);
    await next.close();
    const final = await f.open();
    assert.equal((await backlog(final, types)).raw, after.raw);
    assert.equal(await final.post(tap), 404);
    if (change !== "none") assert.equal(await final.post(stop), 202);
    assert.equal(final.runner.of("exec").length, 0);
  });
}

test("another device token is refused inside longer identifiers with a bounded registry read", async (t) => {
  const f = scratch(t);
  const g = await f.open();
  const list = t.mock.method(DeviceStore.prototype, "list");
  const embedded = "slot_" + f.computer.token + "_tail";
  assert.equal(g.home.containsCredential(embedded), true);
  assert.equal(await g.post({ ...send, clientId: embedded }), 400);
  assert.equal(await g.post({ ...send, text: "_".repeat(200) + embedded }), 400);
  assert.ok(list.mock.callCount() <= 3);
  assert.equal((await backlog(g, [])).events.length, 0);
  assert.deepEqual(g.home.events(0), []);
  assert.equal(f.calls.length, 0);
});

const steer = { type: "message.send", clientId: "next", text: "  Reply with「茶」.\nChange the path to other.md instead.  " } as const;
const steeredTypes = [message, run, ask, answered, run, message];

function steering(t: TestContext) {
  const targets = new Map<string, { runId: string; position: number }>();
  const reports: WindowReport[] = [];
  const window: InputWindow = {
    ...alpha, maxInputBytes: 20_000, settledTurns: [], observe: report => reports.push(report),
  };
  const f = scratch(t, targets, window);
  function bind(g: Awaited<ReturnType<typeof f.open>>) {
    const last = g.home.events(0).at(-1)!;
    const target = { runId: last.runId, position: last.id };
    targets.set(steer.clientId, target);
    return target;
  }
  return { ...f, targets, bind, reports, window };
}

test("a lost steering receipt and a restart still give both owner inputs one metered Pi answer", async t => {
  const f = steering(t);
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { g, runId, tap, before } = await pending(f, false, admit => async input => {
    const result = await admit(input);
    if (input.clientId === steer.clientId) {
      committed.resolve();
      await release.promise;
    }
    return result;
  });
  assert.equal(await g.post(tap), 202);
  const target = f.bind(g);
  const original = g.home.request(runId);
  const prior = g.home.events(0);
  const lost = new AbortController();
  const dropped = assert.rejects(f.post(steer, AbortSignal.any([lost.signal, timeout()])), /abort/i);
  try {
    await Promise.race([committed.promise, once(timeout(), "abort").then(() => assert.fail("No admission"))]);
    lost.abort();
    await dropped;
  } finally {
    release.resolve();
  }
  const facts = g.home.events(0);
  assert.deepEqual(facts.map(item => item.kind), ["accepted", "claimed", "waiting", "resumed", "progress", "steered"]);
  assert.deepEqual(facts.slice(0, -1), prior);
  const item = facts.at(-1);
  assert.ok(item?.kind === "steered");
  assert.deepEqual([item.after, item.clientId, item.text], [target.position, steer.clientId, steer.text]);
  assert.deepEqual(g.home.request(runId), original);
  const sent = await backlog(g, steeredTypes);
  assert.deepEqual(sent.frames.slice(0, 3), before);
  assert.equal(g.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
  await g.close();

  const next = await f.open(input => {
    const last = messages(input).at(-1);
    return { kind: "answer", text: last?.role === "user" && last.content === steer.text ? "茶" : "Missing direction" };
  }, undefined, false);
  assert.equal(await next.post({ ...steer, botId: "alfred", input: "text" }), 200);
  assert.equal(await next.post({ ...steer, text: "Changed" }), 409);
  assert.equal(await next.post(tap), 404);
  assert.equal(await next.post(write), 200);
  assert.equal((await backlog(next, steeredTypes)).raw, sent.raw);
  assert.equal(await next.runner.connect(), 200);
  assert.equal((await next.runner.report([])).status, 200);
  assert.ok(next.gateway.resume());
  assert.equal(next.gateway.resume(), false);
  const job = await next.runner.nextJob();
  const [exec] = next.runner.of("exec");
  assert.equal(exec?.profile, "operate");
  assert.deepEqual(exec.argv, writeArgv(path, false));
  assert.equal(exec.stdin, Buffer.from(content).toString("base64"));
  assert.equal((await next.runner.post([FakeRunner.exit(job)])).status, 200);
  const full = (await f.frames("done")).filter(frame => Number.isFinite(frame.id));
  const events = checked(full, [...steeredTypes, message, run]);
  assert.deepEqual(full.slice(0, 6), sent.frames);
  const inbound = events[5];
  const outbound = events[6];
  const terminal = events[7];
  assert.ok(inbound?.type === message && outbound?.type === message && terminal?.type === run);
  assert.deepEqual(inbound.data, {
    id: inbound.data.id, at: item.at, channel: "app", direction: "in", runId, text: steer.text, files: [], clientId: steer.clientId,
  });
  assert.equal(new Set(events.filter(e => e.type === message).map(e => e.data.id)).size, 3);
  assert.deepEqual([outbound.data.runId, outbound.data.direction, outbound.data.text], [runId, "out", "茶"]);
  const { operation, attempts, spend } = next.home.inspect(runId);
  assert.deepEqual(attempts.map(a => a?.status), ["settled", "settled"]);
  assert.deepEqual(spend.pending, []);
  assert.equal(spend.runMicros, BigInt(attempts[0]!.actualMicros! + attempts[1]!.actualMicros!));
  assert.equal(terminal.data.costUsd, Number(spend.runMicros) / 1_000_000);
  assert.deepEqual(next.home.events(0).map(fact => fact.kind), [...facts.map(fact => fact.kind), "progress", "done"]);
  assert.ok(next.home.events(0).every(fact => fact.runId === runId));
  assert.equal(f.calls.length, 2);
  const actual = messages(f.calls[1]!);
  assert.deepEqual(actual.map(part => part.role), ["system", "assistant", "user", "assistant", "toolResult", "user"]);
  assert.deepEqual(actual.filter(part => part.role === "user").map(part => part.content), [write.text, steer.text]);
  assert.deepEqual(actual[3]?.content, [{
    type: "toolCall", name: "computer_write", id: "write." + runId, arguments: { computer: f.computer.id, path, content },
  }]);
  assert.equal(actual[4]?.toolCallId, "write." + runId);
  assert.deepEqual(actual[4]?.content, [{ type: "text", text: JSON.stringify(operation) }]);
  assert.equal(f.reports.length, 2);
  assert.equal(f.reports[1]?.inputBytes, Buffer.byteLength(JSON.stringify(actual)));
  assert.deepEqual(f.reports[1]?.omitted, []);
  assert.equal(next.runner.of("exec").length, 1);
  await next.close();
  const storage = await openNodeSqliteStorage(join(f.directory, "engines", runId + ".0.sqlite"));
  try {
    const { items } = await storage.scanSubmissions({}, 3, undefined, context);
    assert.deepEqual(items.map(s => [s.type, s.status]), [["input", "done"], ["input", "done"]]);
    assert.notEqual(items[0]?.requestId, items[1]?.requestId);
    assert.equal(items[0]?.answer, items[1]?.answer);
  } finally {
    await storage.close(context);
  }
  f.targets.clear();
  const replay = await f.open();
  assert.equal(await replay.post(steer), 200);
  assert.equal(await replay.post(tap), 404);
  assert.deepEqual(await f.frames("done"), full);
  for (const after of [5, 6, 5]) assert.deepEqual(await f.frames("done", after), full.slice(after));
  assert.equal(f.calls.length, 2);
  assert.equal(replay.runner.of("exec").length, 0);
  await replay.close();
  f.window.provider = beta.provider;
  f.window.model = beta.model;
  const later = await f.open(() => ({ kind: "answer", text: "Next task" }), undefined, false, beta);
  assert.equal(await later.post(send), 202);
  await f.frames("done", full.length);
  assert.equal(f.calls[2]?.model, beta.model);
  assert.doesNotMatch(JSON.stringify(f.calls[2]), /茶|other\.md/);
  assert.ok(messages(f.calls[2]!).some(part => part.toolCallId === "write." + runId));
});

test("only a current offline target admits one message and stopping cannot turn retries into new work", async t => {
  const f = steering(t);
  const { g, tap, stop, runId, card } = await pending(f, false);
  const stale = f.bind(g);
  assert.equal(await g.post({ ...steer, text: "确认" }), 409);
  assert.deepEqual(g.home.inspect(runId).card, card);
  assert.equal(await g.post(tap), 202);
  assert.equal(await g.post(steer), 409);
  const target = f.bind(g);
  assert.notEqual(target.position, stale.position);
  const other = f.devices.createDevice("other");
  assert.equal(await g.post(steer, other.token, { "Alfred-Device-Id": f.owner.id }), 403);
  assert.equal((await f.post(steer, timeout(), other.id)).status, 403);
  assert.throws(() => homeGateway(g.home, beta, f.targets), /Destination/);
  writeFileSync(join(workspace, "inbox/steer"), "data");
  for (const changed of [
    { input: "voice" }, { files: [{ path: "inbox/steer" }] }, { text: " /stop" }, { text: "Bearer dummy" },
    { text: f.computer.token }, { text: "ghp_" + "0123456789".repeat(3) },
  ]) assert.equal(await g.post({ ...steer, ...changed }), 400);
  const wrong = { ...target, runId: runId === "222222" ? "333333" : "222222" };
  f.targets.set(steer.clientId, wrong);
  assert.equal(await g.post(steer), 409);
  f.targets.set(steer.clientId, target);
  f.targets.set(send.clientId, target);
  const statuses = await Promise.all([g.post(steer), g.post(send)]);
  assert.deepEqual([...statuses].sort(), [202, 409]);
  const winner = statuses[0] === 202 ? steer : send;
  const loser = winner === steer ? send : steer;
  f.targets.set(winner.clientId, wrong);
  assert.equal(await g.post(winner), 409);
  f.targets.set(winner.clientId, target);
  assert.equal(await g.post(stop), 202);
  assert.equal(await g.post(winner), 200);
  assert.equal(await g.post(loser), 409);
  const stopped = await backlog(g, [...steeredTypes, run]);
  assert.equal(g.home.inspect(runId).operation?.outcome, "stopped");
  await g.close();
  const next = await f.open();
  assert.equal(await next.post(winner), 200);
  assert.equal(await next.post(loser), 409);
  assert.equal(next.gateway.resume(), false);
  assert.equal((await backlog(next, [...steeredTypes, run])).raw, stopped.raw);
  assert.equal(next.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
});

for (const change of ["before", "after", "disclosure", "uncertain"] as const) {
  test("steering respects current authority and operation status: " + change, async t => {
    const f = steering(t);
    const choice = change === "disclosure" ? { ...alpha, disclose: ["text"] as const } : alpha;
    const { g, tap, stop, runId } = await pending(f, false, undefined, choice);
    assert.equal(await g.post(tap), 202);
    f.bind(g);
    if (change === "after") assert.equal(await g.post(steer), 202);
    if (change === "before" || change === "after") {
      const access = new ComputerAccess({ events: new EventLog(join(f.directory, "grants.jsonl")) });
      assert.ok(access.record({ botId: "alfred", computerId: f.computer.id, computerName: "scratch", profile: "none" }));
    }
    if (change === "uncertain") {
      assert.equal(await g.runner.connect(), 200);
      assert.equal((await g.runner.report([])).status, 200);
      assert.equal(await g.post(steer), 409);
      assert.equal(g.gateway.resume(), true);
      await g.runner.nextJob();
      assert.equal(await g.post(steer), 409);
      g.hub.close();
      await f.frames("running", 5);
      assert.equal(g.home.inspect(runId).operation?.outcome, "uncertain");
    }
    assert.equal(await g.post(steer), change === "after" ? 200 : 409);
    if (change === "after") {
      assert.equal(await g.runner.connect(), 200);
      assert.equal((await g.runner.report([])).status, 200);
      assert.equal(g.gateway.resume(), false);
      assert.match(g.home.inspect(runId).pending!.text, /approval/i);
    }
    assert.equal(await g.post(stop), 202);
    assert.equal(f.calls.length, 1);
    assert.equal(g.runner.of("exec").length, change === "uncertain" ? 1 : 0);
    assert.equal(g.home.events(0).filter(item => item.kind === "steered").length, change === "after" ? 1 : 0);
  });
}

for (const change of ["missing", "competing", "changed text", "wrong mode", "window"] as const) {
  test("incompatible steering evidence parks visibly without replay: " + change, async t => {
    const f = steering(t);
    const { g, tap, runId } = await pending(f, false);
    assert.equal(await g.post(tap), 202);
    f.bind(g);
    assert.equal(await g.post(steer), 202);
    const requestId = "steer." + runId + "." + g.home.events(0).at(-1)!.id;
    await g.close();
    const file = join(f.directory, "engines", runId + ".0.sqlite");
    if (change === "missing") renameSync(file, file + ".unavailable");
    else {
      const storage = await openNodeSqliteStorage(file);
      const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
      try {
        const root = await harness.root(context);
        const extra = await root.submit({
          type: "input", requestId: change === "competing" ? "another" : requestId,
          content: change === "changed text" ? "Unapproved" : steer.text,
          whenBusy: change === "wrong mode" ? "followUp" : "steer", whenIdle: "reject",
        }, context);
        assert.equal((await extra.status(context)).status, "queued");
      } finally {
        await harness.close(context);
      }
    }
    if (change === "window") {
      f.window.maxInputBytes = 1;
      f.window.settledTurns = [runId];
    }
    const next = await f.open();
    assert.equal(next.gateway.resume(), true);
    if (change === "window") {
      const job = await next.runner.nextJob();
      assert.equal((await next.runner.post([FakeRunner.exit(job)])).status, 200);
    }
    const [review] = checked(await f.frames("running", 6), [run], 6);
    assert.ok(review?.type === run && review.data.title.startsWith("Pending: "));
    assert.equal(await next.home.drive(runId), "waiting");
    assert.equal(next.gateway.resume(), false);
    assert.equal(await next.post(steer), 200);
    assert.equal(next.home.inspect(runId).attempts.length, 1);
    assert.equal(f.calls.length, 1);
    assert.equal(next.runner.of("exec").length, change === "window" ? 1 : 0);
    if (change === "window") {
      const report = f.reports.at(-1)!;
      assert.equal(report.status, "blocked");
      assert.deepEqual(report.omitted, []);
      assert.deepEqual(report.retained, ["verified." + runId, "request." + runId, "write." + runId, "steer." + runId]);
    }
  });
}

function automatic(t: TestContext) {
  const targets = new Map<string, { runId: string; position: number }>();
  return { ...scratch(t, targets, undefined, true), targets };
}

function batch(runner: InstanceType<typeof FakeRunner>, seq = runner.seq) {
  return { bootId: runner.bootId, seq, events: [{ type: "report", jobIds: [] }] };
}

async function away(t: TestContext, f: ReturnType<typeof automatic>, extra = false) {
  const { g, runId, tap, stop, card } = await pending(f, false);
  assert.ok(g.service);
  const attached = t.mock.method(g.hub, "attach");
  const drive = t.mock.method(g.home, "drive");
  const resume = t.mock.method(g.home, "resumeWrite");
  assert.equal(await g.runner.connect(), 200);
  assert.deepEqual(await g.runner.report([]), { status: 200, json: { ack: 1 } });
  assert.equal(await g.post({ ...steer, text: "确认" }), 409);
  assert.deepEqual(g.home.inspect(runId).card, card);
  assert.equal(drive.mock.callCount(), 0);
  assert.equal(resume.mock.callCount(), 0);
  const first = attached.mock.calls[0]!.arguments[1];
  const closed = once(first, "close", { signal: timeout() });
  g.runner.drop();
  await closed;
  assert.equal(g.hub.online(f.computer.id), false);
  assert.equal(await g.post(tap), 202);
  const wait = g.home.events(0).at(-1)!;
  assert.ok(wait.kind === "progress" && wait.key === "runner");
  assert.equal(g.home.inspect(runId).operation?.outcome, "approved");
  assert.equal(resume.mock.callCount(), 1);
  if (extra) {
    f.targets.set(steer.clientId, { runId, position: wait.id });
    assert.equal(await g.post(steer), 202);
  }
  assert.equal(drive.mock.callCount(), 0);
  resume.mock.resetCalls();
  return { g, runId, tap, stop, drive, resume, attached, channel: g.service.computers };
}

for (const extra of [false, true]) {
  test("the paired runner returns after restart and completes one approved turn, steering=" + extra, async t => {
    const f = automatic(t);
    const { g, runId, tap } = await away(t, f, extra);
    const prefix = extra ? steeredTypes : steeredTypes.slice(0, -1);
    const before = await backlog(g, prefix);
    assert.deepEqual(before.events[3]?.data, { id: tap.questionId, runId, answers: tap.answers });
    const facts = g.home.events(0);
    await g.close();
    const reply: LocalScript = request => {
      const last = messages(request).at(-1);
      return { kind: "answer", text: last?.content === steer.text ? "茶" : "Recorded." };
    };
    const next = await f.open(reply, undefined, false);
    assert.deepEqual(next.home.events(0), facts);
    assert.equal((await backlog(next, prefix)).raw, before.raw);
    const drive = t.mock.method(next.home, "drive");
    const runJob = t.mock.method(next.hub, "run");
    const { runner } = next;
    assert.equal(await runner.connect(), 200);
    assert.deepEqual(await runner.report([]), { status: 200, json: { ack: 1 } });
    assert.deepEqual(await runner.postBody(batch(runner)), { status: 200, json: { ack: 1, duplicate: true } });
    const jobId = await runner.nextJob();
    assert.deepEqual(runner.of("exec"), [{
      type: "exec", jobId, profile: "operate", argv: writeArgv(path, false), stdin: Buffer.from(content).toString("base64"),
      timeoutMs: 5000, outputCapBytes: 1024 * 1024,
    }]);
    assert.deepEqual(f.access.list(), [{ computerId: f.computer.id, computerName: "scratch", botId: "alfred", profile: "operate" }]);
    assert.equal(runJob.mock.calls[0]?.arguments[0], f.computer.id);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(await runner.report([jobId]), { status: 200, json: { ack: 2 } });
    const exit = { ...batch(runner, 3), events: [FakeRunner.output(jobId, "PRIVATE-output"), FakeRunner.exit(jobId)] };
    assert.deepEqual(await runner.postBody(exit), { status: 200, json: { ack: 3 } });
    assert.deepEqual(await runner.postBody(exit), { status: 200, json: { ack: 3, duplicate: true } });
    const all = (await f.frames("done")).filter(frame => Number.isFinite(frame.id));
    const events = checked(all, [...prefix, message, run]);
    assert.deepEqual(all.slice(0, prefix.length), before.frames);
    const answer = events.at(-2);
    const terminal = events.at(-1);
    assert.ok(answer?.type === message && terminal?.type === run);
    assert.deepEqual([answer.data.runId, answer.data.direction, answer.data.text], [runId, "out", extra ? "茶" : "Recorded."]);
    assert.deepEqual([terminal.data.id, terminal.data.model, terminal.data.status], [runId, alpha.model, "done"]);
    const { operation, attempts, spend, devices } = next.home.inspect(runId);
    assert.deepEqual(devices, { submit: f.owner.id, answer: f.owner.id });
    assert.deepEqual(operation, { operationId: "write." + runId, outcome: "written", bytes: Buffer.byteLength(content) });
    assert.deepEqual(attempts.map(attempt => attempt?.status), ["settled", "settled"]);
    assert.deepEqual(spend.pending, []);
    assert.equal(spend.runMicros, BigInt(attempts[0]!.actualMicros! + attempts[1]!.actualMicros!));
    assert.equal(terminal.data.costUsd, Number(spend.runMicros) / 1_000_000);
    assert.deepEqual(next.home.events(0).map(fact => fact.kind), [...facts.map(fact => fact.kind), "progress", "done"]);
    assert.ok(next.home.events(0).every(fact => fact.runId === runId));
    assert.deepEqual(f.calls.map(call => [call.provider, call.model]), Array(2).fill([alpha.provider, alpha.model]));
    const result = messages(f.calls[1]!);
    const inputs = result.filter(part => part.role === "user").map(part => part.content);
    assert.deepEqual(inputs, extra ? [write.text, steer.text] : [write.text]);
    assert.deepEqual(result.find(part => part.role === "toolResult")?.content, [{ type: "text", text: JSON.stringify(operation) }]);
    assert.doesNotMatch(JSON.stringify([f.calls, events]), /PRIVATE-output/);
    assert.equal(await runner.connect(), 200);
    assert.deepEqual(await runner.postBody(batch(runner, 4)), { status: 200, json: { ack: 4 } });
    assert.equal(runJob.mock.callCount(), 1);
    assert.equal(drive.mock.callCount(), 1);
    assert.equal(runner.of("exec").length, 1);
    await next.close();
    const replay = await f.open();
    assert.deepEqual(await f.frames("done"), all);
    assert.deepEqual(await f.frames("done", prefix.length), all.slice(prefix.length));
    assert.equal(await (await replay.stream())(), ": ping\n\n" + sse(all) + caughtUp);
    assert.equal(await replay.post(tap), 404);
    assert.equal(replay.runner.of("exec").length, 0);
    assert.equal(f.calls.length, 2);
  });
}

test("only the designated live computer's fresh report wakes the gateway without changing hub replies", async t => {
  const f = automatic(t);
  const { g, drive, resume } = await away(t, f);
  const { runner } = g;
  assert.deepEqual(await runner.report([]), { status: 200, json: { ack: 2 } });
  assert.equal(await runner.connect(), 200);
  assert.deepEqual(await runner.postBody(batch(runner)), { status: 200, json: { ack: 2, duplicate: true } });
  assert.deepEqual(await runner.postBody(batch(runner, 4)), { status: 409, json: { error: "expected batch 3", expectedSeq: 3 } });
  assert.equal((await runner.postBody({ ...batch(runner, 3), extra: true })).status, 400);
  assert.equal((await runner.postBody("{")).status, 400);
  assert.deepEqual(await runner.post([FakeRunner.exit("old-job")]), { status: 200, json: { ack: 3 } });
  const other = f.devices.createDevice("scratch", "computer");
  const foreign = new FakeRunner({ url: g.url, token: other.token });
  t.after(() => foreign.drop());
  assert.equal(await foreign.connect(), 200);
  assert.deepEqual(await foreign.report(["old-job"]), { status: 200, json: { ack: 1 } });
  await foreign.waitFor(item => item.type === "cancel" && item.jobId === "old-job", "the original hub cancellation");
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(drive.mock.callCount(), 0);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(await runner.report([]), { status: 200, json: { ack: 4 } });
  const job = await runner.nextJob();
  assert.deepEqual(await runner.post([FakeRunner.exit(job)]), { status: 200, json: { ack: 5 } });
  await f.frames("done");
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(drive.mock.callCount(), 1);
  assert.equal(foreign.of("exec").length, 0);
});

test("a queued report cannot move to a replacement stream", async t => {
  const f = automatic(t);
  const { g, channel, resume, drive } = await away(t, f);
  assert.equal(await g.runner.connect(), 200);
  const replacement = new FakeRunner({ url: g.url, token: f.computer.token });
  t.after(() => replacement.drop());
  const attach = channel.attach.bind(channel);
  t.mock.method(channel, "attach", (...[id, res, name]: Parameters<typeof attach>) => {
    assert.deepEqual(channel.receive(id, batch(g.runner, 2)), { status: 200, body: { ack: 2 } });
    attach(id, res, name);
  }, { times: 1 });
  assert.equal(await replacement.connect(), 200);
  assert.deepEqual(await g.runner.postBody(batch(g.runner, 2)), { status: 200, json: { ack: 2, duplicate: true } });
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(drive.mock.callCount(), 0);
  assert.deepEqual(await replacement.report([]), { status: 200, json: { ack: 1 } });
  const job = await replacement.nextJob();
  assert.equal((await replacement.post([FakeRunner.exit(job)])).status, 200);
  await f.frames("done");
  assert.equal(drive.mock.callCount(), 1);
  assert.equal(g.runner.of("exec").length, 0);
  assert.equal(replacement.of("exec").length, 1);
});

test("a return during the previous drive's cleanup survives once and preserves steering", { timeout: 15_000 }, async t => {
  const f = automatic(t);
  const { g, runId, attached, drive } = await away(t, f, true);
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  drive.mock.mockImplementationOnce(async id => {
    const stream = attached.mock.calls.at(-1)!.arguments[1];
    const closed = once(stream, "close", { signal: timeout() });
    g.runner.drop();
    await closed;
    const state = await TurnHome.prototype.drive.call(g.home, id);
    paused.resolve();
    await release.promise;
    return state;
  });
  assert.equal(await g.runner.connect(), 200);
  assert.equal((await g.runner.report([])).status, 200);
  await paused.promise;
  assert.equal(g.home.inspect(runId).operation?.outcome, "approved");
  assert.equal(g.runner.of("exec").length, 0);
  assert.equal(await g.runner.connect(), 200);
  assert.equal((await g.runner.report([])).status, 200);
  assert.deepEqual(await g.runner.postBody(batch(g.runner)), { status: 200, json: { ack: 3, duplicate: true } });
  assert.equal(drive.mock.callCount(), 1);
  release.resolve();
  const job = await g.runner.nextJob();
  assert.equal((await g.runner.post([FakeRunner.exit(job)])).status, 200);
  await f.frames("done");
  assert.equal(drive.mock.callCount(), 2);
  assert.equal(g.runner.of("exec").length, 1);
  assert.equal(f.calls.length, 2);
  assert.equal(messages(f.calls[1]!).at(-1)?.content, steer.text);
});

for (const change of ["stop", "regrant", "owner", "computer", "disconnect", "shutdown"] as const) {
  test("the queued return rechecks the current session after " + change, async t => {
    const f = automatic(t);
    const { g, runId, channel, attached, drive } = await away(t, f, true);
    const runJob = t.mock.method(g.hub, "run");
    assert.equal(await g.runner.connect(), 200);
    const receive = channel.receive.bind(channel);
    let pending: Promise<unknown> | undefined;
    t.mock.method(channel, "receive", (...[id, body]: Parameters<typeof receive>) => {
      const reply = receive(id, body);
      if (change === "stop") pending = g.gateway.handler.stopRun(runId);
      if (change === "regrant") {
        for (const profile of ["none", "operate"] as const) {
          assert.ok(f.access.record({ computerId: f.computer.id, botId: "alfred", computerName: "scratch", profile }));
        }
      }
      if (change === "owner") f.devices.revokeDevice(f.owner.id);
      if (change === "computer") f.devices.revokeDevice(f.computer.id);
      if (change === "disconnect") attached.mock.calls.at(-1)!.arguments[1].destroy();
      if (change === "shutdown") pending = g.service!.close();
      return reply;
    }, { times: 1 });
    assert.deepEqual(await g.runner.report([]), { status: 200, json: { ack: 2 } });
    await pending;
    if (change === "stop") assert.equal(g.home.inspect(runId).state, "stopped");
    if (change === "regrant") assert.match(g.home.inspect(runId).pending!.text, /approval/i);
    if (change !== "computer") {
      assert.deepEqual(await g.runner.postBody(batch(g.runner)), { status: 200, json: { ack: 2, duplicate: true } });
    }
    assert.equal(drive.mock.callCount(), 0);
    assert.equal(runJob.mock.callCount(), 0);
    assert.equal(g.runner.of("exec").length, 0);
    assert.equal(f.calls.length, 1);
  });
}

test("a failed return callback cannot lose the ack, spin, or replay the same signal", async t => {
  const f = automatic(t);
  const { g, runId, resume, drive } = await away(t, f);
  resume.mock.mockImplementationOnce(() => { throw new Error("Unavailable"); });
  assert.equal(await g.runner.connect(), 200);
  assert.deepEqual(await g.runner.report([]), { status: 200, json: { ack: 2 } });
  assert.deepEqual(await g.runner.postBody(batch(g.runner)), { status: 200, json: { ack: 2, duplicate: true } });
  assert.deepEqual(await g.runner.report([]), { status: 200, json: { ack: 3 } });
  assert.equal(g.home.inspect(runId).operation?.outcome, "approved");
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(drive.mock.callCount(), 0);
  assert.equal(g.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
});

for (const result of ["lost", "failed", "stopped"] as const) {
  test("a " + result + " job remains uncertain through another return and a restart", async t => {
    const f = automatic(t);
    const { g, runId, stop, drive } = await away(t, f);
    const { runner } = g;
    const runJob = t.mock.method(g.hub, "run");
    assert.equal(await runner.connect(), 200);
    assert.equal((await runner.report([])).status, 200);
    const jobId = await runner.nextJob();
    if (result === "lost") {
      runner.drop();
    } else if (result === "failed") {
      assert.equal((await runner.post([FakeRunner.exit(jobId, { code: 1 })])).status, 200);
    } else {
      const stopping = g.post(stop);
      await runner.waitFor(item => item.type === "cancel" && item.jobId === jobId, "cancel");
      assert.equal((await runner.post([FakeRunner.exit(jobId, { stoppedBy: "cancel" })])).status, 200);
      assert.equal(await stopping, 202);
    }
    await f.frames(result === "stopped" ? "stopped" : "running", 5);
    assert.equal(g.home.inspect(runId).operation?.outcome, "uncertain");
    assert.equal(await runner.connect(), 200);
    assert.equal((await runner.report([jobId])).status, 200);
    await runner.waitFor(item => item.type === "cancel" && item.jobId === jobId, "cancel unknown job");
    assert.equal((await runner.post([FakeRunner.exit(jobId)])).status, 200);
    assert.equal(drive.mock.callCount(), 1);
    assert.equal(runJob.mock.callCount(), 1);
    assert.equal(runner.of("exec").length, 1);
    const saved = g.home.events(0);
    await g.close();
    const next = await f.open();
    assert.deepEqual(next.home.events(0), saved);
    assert.equal(next.home.inspect(runId).operation?.outcome, "uncertain");
    assert.equal(next.runner.of("exec").length, 0);
    assert.equal(f.calls.length, 1);
  });
}

for (const extra of [false, true]) {
  test("an absent Pi checkpoint cannot cause another initial request or execution, steering=" + extra, async t => {
    const f = automatic(t);
    const { g, runId } = await away(t, f, extra);
    const cursor = g.gateway.events.lastId();
    await g.close();
    const file = join(f.directory, "engines", runId + ".0.sqlite");
    renameSync(file, file + ".missing");
    const next = await f.open();
    const [event] = checked(await f.frames("running", cursor), [run], cursor);
    assert.ok(event?.type === run && event.data.title.startsWith("Pending: "));
    assert.equal(next.home.inspect(runId).state, "waiting");
    assert.equal(next.home.inspect(runId).attempts.length, 1);
    assert.equal(await next.runner.connect(), 200);
    assert.equal((await next.runner.report([])).status, 200);
    assert.equal(next.runner.of("exec").length, 0);
    assert.equal(f.calls.length, 1);
  });
}

test("a changed assignment fails closed and releases the writer for the original service", async t => {
  const f = automatic(t);
  const { g, runId } = await away(t, f);
  const saved = g.home.events(0);
  await g.close();
  await assert.rejects(f.open(undefined, undefined, false, beta), /Destination/);
  const next = await f.open(undefined, undefined, false);
  assert.deepEqual(next.home.events(0), saved);
  assert.equal(next.home.inspect(runId).operation?.outcome, "approved");
  assert.equal(next.runner.of("exec").length, 0);
  assert.equal(f.calls.length, 1);
});

test("a report received while publishing the tap cannot overtake the committed wait", async t => {
  const f = automatic(t);
  const { g, runId, tap } = await pending(f, false);
  assert.ok(g.service);
  const { computers } = g.service;
  const attach = computers.attach.bind(computers);
  const replies: unknown[] = [];
  const published: Event[] = [];
  let decision: Promise<boolean> | undefined;
  t.mock.method(computers, "attach", (...[id, res, name]: Parameters<typeof attach>) => {
    const unsubscribe = g.gateway.events.subscribe(event => {
      if (!("id" in event)) return;
      published.push(event);
      if (event.type !== answered) return;
      attach(id, res, name);
      replies.push(computers.receive(id, batch(g.runner, 1)));
      replies.push(computers.receive(id, batch(g.runner, 1)));
    });
    t.after(unsubscribe);
    decision = g.gateway.handler.answerQuestion(tap.questionId, tap.answers);
  }, { times: 1 });
  assert.equal(await g.runner.connect(), 200);
  assert.equal(await decision, true);
  assert.deepEqual(replies, [{ status: 200, body: { ack: 1 } }, { status: 200, body: { ack: 1, duplicate: true } }]);
  const job = await g.runner.nextJob();
  assert.equal((await g.runner.postBody({ ...batch(g.runner, 2), events: [FakeRunner.exit(job)] })).status, 200);
  await f.frames("done");
  assert.deepEqual(published.map(event => event.type), [answered, run, message, run]);
  assert.deepEqual(published, g.gateway.events.readSince(3));
  assert.equal(g.home.inspect(runId).state, "done");
  assert.equal(g.runner.of("exec").length, 1);
  assert.equal(f.calls.length, 2);
});

const parentMessage = { type: "message.send", clientId: "question", text: "Ask about the route." } as const;
const fullBrief = "Which [route](https://park.example)?\n" + "Step *one*. ".repeat(60) + "Include the final turn.";
const privateAnswer = "PRIVATE-child: turn left.";
const parentAnswer = "Start with the left turn.";
const childChoice = { ...beta, disclose: ["text"] } as const;
const parentChoice = { ...alpha, disclose: ["text", "tool"] } as const;

function pairedQuestion(t: TestContext) {
  const f = scratch(t);
  const store = new BotStore({ file: join(f.directory, "bots.json"), events: new EventLog(join(f.directory, "events.jsonl")) });
  const bot = store.create({
    id: "guide", name: "Guide", description: "Local guide", instructions: "PRIVATE-role: prefer quiet paths.",
    model: "haiku", runBudgetUsd: 0.01, tools: [],
  });
  const child: LocalRequest[] = [];
  const entered = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<Response>();
  t.after(() => late.resolve({ kind: "answer", text: privateAnswer }));
  const state = {
    revision: 1, at: policy.now().getTime(), summary: parentAnswer,
    onCurrent: undefined as (() => void) | undefined,
    reply: (): Response | Promise<Response> => ({ kind: "answer", text: privateAnswer }),
  };
  const now = () => new Date(state.at);
  function rows(sql: string) {
    const db = new DatabaseSync(join(f.directory, "core.sqlite"), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  }
  function charges() {
    return rows("SELECT * FROM budget_attempts ORDER BY rowid") as unknown as BudgetCharge[];
  }
  function receipts() {
    return rows("SELECT id, runId, questionId, question, status, result FROM home_asks_v1 ORDER BY sequence");
  }
  async function open(clientId: string = parentMessage.clientId, direct?: DirectHost) {
    let active: InstanceType<typeof TurnHome> | undefined;
    const pairedAsk: PairedAskHost = {
      clientId, text: parentMessage.text, store, botId: bot.id, tier: bot.model, choice: childChoice,
      current() {
        const parent = active?.events(0).find(event => event.clientId === clientId);
        if (!parent) return;
        state.onCurrent?.();
        return {
          assignment: { principal: "owner", bot: "alfred", conversation: "alfred", turn: parent.runId, role: "primary" },
          actor: "main", kind: "chat", origin: "paired-app", attended: true, deviceId: f.owner.id,
          revision: state.revision, bot, choice: childChoice, discloseRole: true,
        };
      },
      script(request, signal) {
        child.push(request);
        entered.resolve(signal);
        return state.reply();
      },
    };
    const g = await f.open(request => {
      if (messages(request).at(-1)?.content === send.text) return { kind: "answer", text: "Follow up." };
      if (messages(request).at(-1)?.role === "toolResult") return { kind: "answer", text: state.summary };
      return { kind: "ask", input: { botId: bot.id, brief: fullBrief } };
    }, undefined, false, parentChoice, { pairedAsk, now, direct });
    active = g.home;
    return g;
  }
  async function pendingCard(
    g: Awaited<ReturnType<typeof open>>, clientId: string = parentMessage.clientId, after = 0,
  ) {
    const live = await g.stream(after);
    assert.equal(await live(), ": ping\n\n" + caughtUp);
    const count = child.length;
    assert.equal(await g.post({ ...parentMessage, clientId }), 202);
    const prefix = await live("id: " + (after + 3) + "\n") + await live("\n\n");
    const events = g.gateway.events.readSince(after);
    assert.deepEqual(events.map(event => event.type), [message, run, ask]);
    const question = events[2];
    assert.ok(question?.type === ask);
    const { id, runId } = question.data;
    const card = askCard(bot, undefined, fullBrief);
    assert.deepEqual(question.data, { id, runId, questions: [card] });
    const receipt = receipts().at(-1)!;
    assert.equal(receipt.questionId, id);
    assert.equal(receipt.runId, runId);
    assert.equal(receipt.status, "waiting");
    assert.deepEqual(JSON.parse(String(receipt.question)), question.data);
    const before = await f.frames(ask, after);
    assert.equal(prefix, sse(before));
    assert.equal(child.length, count);
    assert.equal(g.home.inspect(runId).state, "waiting");
    const tap = { type: "question.answer", questionId: id, answers: { [card.question]: "确认" } };
    return { before, live, card, tap, runId, stop: { type: "run.stop", runId } };
  }
  function checkSpend(g: Awaited<ReturnType<typeof open>>, runId: string, statuses: string[]) {
    const records = charges();
    assert.deepEqual(records.map(row => row.status), statuses);
    assert.equal(new Set(records.map(row => row.attemptId)).size, records.length);
    const { spend } = g.home.inspect(runId);
    let total = 0n;
    let parent = 0n;
    for (const row of records) {
      const cost = BigInt(row.actualMicros ?? row.maxMicros);
      assert.ok(cost > 0n);
      total += cost;
      if (row.runId === runId) parent += cost;
    }
    assert.equal(spend.dayMicros, total);
    assert.equal(spend.monthMicros, total);
    assert.equal(spend.runMicros, parent);
    assert.equal(spend.pending.length, statuses.filter(status => status === "unresolved").length);
    return records;
  }
  return { ...f, open, store, bot, child, state, entered, late, pendingCard, charges, receipts, checkSpend };
}

async function replayQuestions(g: Awaited<ReturnType<ReturnType<typeof pairedQuestion>["open"]>>, all: Frame[]) {
  assert.equal(g.gateway.events.lastId(), all.length);
  for (let i = 0; i <= all.length; i++) {
    const read = await g.stream(i);
    assert.equal(await read(), ": ping\n\n" + sse(all.slice(i)) + caughtUp);
  }
}

test("paired ask takes one exact tap through a lost command receipt and replays only the parent", async t => {
  const f = pairedQuestion(t);
  f.state.reply = () => f.late.promise;
  const g = await f.open();
  assert.equal(await g.post({ ...parentMessage, text: "Changed" }), 400);
  const { before, live, tap, card, runId } = await f.pendingCard(g);
  const other = f.devices.createDevice("tablet");
  for (const token of [other.token, f.trigger.token, f.computer.token]) {
    const headers = { "Alfred-Device-Id": f.owner.id, Authorization: "Bearer " + token };
    assert.equal(await g.post(tap, token, headers), 403);
    const stream = await fetch(g.url + "/api/events", { headers, signal: timeout() });
    await stream.body?.cancel();
    assert.equal(stream.status, 403);
  }
  assert.equal((await f.post(tap, timeout(), other.id)).status, 403);
  assert.equal(await g.post({ ...send, text: "确认" }), 409);
  assert.equal(await g.post({ ...tap, questionId: "stale" }), 404);
  for (const answers of [{ [card.question.slice(0, -1)]: "确认" }, { [card.question]: "yes" }, { ...tap.answers, extra: "确认" }]) {
    assert.equal(await g.post({ ...tap, answers }), 400);
  }
  for (const field of ["botId", "provider", "role", "scope", "confirm"]) {
    assert.equal(await g.post({ ...tap, [field]: "other" }), 400);
  }
  assert.equal(f.calls.length, 1);
  assert.equal(f.child.length, 0);
  assert.equal(f.receipts()[0]?.status, "waiting");
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answerQuestion = g.gateway.handler.answerQuestion;
  t.mock.method(g.gateway.handler, "answerQuestion", async (id: string, answers: Record<string, string>) => {
    const accepted = await answerQuestion(id, answers);
    if (accepted) {
      committed.resolve();
      await release.promise;
    }
    return accepted;
  });
  const lost = new AbortController();
  const dropped = assert.rejects(f.post(tap, AbortSignal.any([lost.signal, timeout()])), /abort/i);
  try {
    await Promise.race([committed.promise, once(timeout(), "abort").then(() => assert.fail("Tap was blocked"))]);
    lost.abort();
    await dropped;
    assert.equal(await g.post(tap), 404);
  } finally {
    release.resolve();
  }
  await f.entered.promise;
  assert.equal(f.child.length, 1);
  const answeredOnce = await f.frames(answered, before.length);
  const [decision] = checked(answeredOnce, [answered], before.length);
  assert.deepEqual(decision?.data, { id: tap.questionId, runId, answers: tap.answers });
  assert.equal(await live(sse(answeredOnce)), sse(answeredOnce));
  assert.deepEqual(getCurrentTools(messages(f.child[0]!)), []);
  assert.ok(String(messages(f.child[0]!).at(-1)?.content).endsWith("\n" + fullBrief));
  assert.equal(f.receipts()[0]?.status, "uncertain");
  f.late.resolve({ kind: "answer", text: privateAnswer });
  const all = await f.frames("done");
  const events = checked(all, [message, run, ask, answered, message, run]);
  assert.equal(await live(sse(all.slice(4))), sse(all.slice(4)));
  const out = events[4];
  assert.ok(out?.type === message && out.data.direction === "out" && out.data.text === parentAnswer);
  assert.ok(events.every(event => !("botId" in event.data)));
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE-|bot_answer|bot_ask|maple|message.delta/);
  assert.deepEqual(f.calls.map(call => call.model), [alpha.model, alpha.model]);
  assert.deepEqual(f.child.map(call => call.model), [beta.model]);
  const receipt = f.receipts()[0]!;
  const wrapped = wrappedAnswer({ kind: "done", botName: f.bot.name, botId: f.bot.id, runId: String(receipt.id), answer: privateAnswer });
  assert.deepEqual(messages(f.calls[1]!).at(-1)?.content, [{ type: "text", text: wrapped }]);
  assert.equal(receipt.status, "done");
  const charges = f.checkSpend(g, runId, ["settled", "settled", "settled"]);
  assert.deepEqual(charges.map(row => row.runId), [runId, receipt.id, runId]);
  assert.equal(g.runner.of("exec").length, 0);
  await g.close();
  const next = await f.open();
  assert.equal(await next.post(parentMessage), 200);
  assert.equal(await next.post(tap), 404);
  await replayQuestions(next, all);
  assert.deepEqual(f.charges(), charges);
  assert.equal(f.calls.length, 2);
  assert.equal(f.child.length, 1);
});

function checkpoint(directory: string) {
  const paths = ["core.sqlite", "commands.sqlite"].map(name => join(directory, name));
  for (const path of paths) {
    const db = new DatabaseSync(path);
    try { db.prepare("VACUUM INTO ?").run(path + ".saved"); } finally { db.close(); }
  }
  return () => {
    for (const path of paths) renameSync(path + ".saved", path);
  };
}

for (const action of ["decline", "stop", "stale", "changed", "restart"] as const) {
  test("paired ask closes the exact card without dispatch on " + action, async t => {
    const f = pairedQuestion(t);
    let g = await f.open();
    const { before, tap, card, runId, stop } = await f.pendingCard(g);
    const decline = { [card.question]: "不要" };
    if (action === "restart") {
      const restore = checkpoint(f.directory);
      await g.close();
      restore();
      g = await f.open();
    } else if (action === "stop") {
      assert.equal(await g.post(stop), 202);
    } else if (action === "decline") {
      assert.equal(await g.post({ ...tap, answers: decline }), 202);
    } else {
      if (action === "stale") f.state.revision++;
      if (action === "changed") f.store.update(f.bot.id, { instructions: "Another role" });
      assert.equal(await g.post(tap), 404);
    }
    const all = await f.frames("stopped");
    const events = checked(all, [message, run, ask, answered, run]);
    assert.deepEqual(all.slice(0, 3), before);
    const result = action === "decline" ? { answers: decline } : { answers: {}, cancelled: true };
    assert.deepEqual(events[3]?.data, { id: tap.questionId, runId, ...result });
    assert.equal(await g.post(tap), 404);
    assert.equal(await g.post(parentMessage), 200);
    assert.ok(["declined", "cancelled", "refused"].includes(String(f.receipts()[0]?.status)));
    const charges = f.checkSpend(g, runId, ["settled"]);
    await g.close();
    const next = await f.open();
    await replayQuestions(next, all);
    assert.equal(await next.post(tap), 404);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.child, []);
    assert.deepEqual(f.charges(), charges);
  });
}

test("paired ask denies the revoked owner at both command boundaries", async t => {
  const f = pairedQuestion(t);
  const g = await f.open();
  const { tap } = await f.pendingCard(g);
  f.devices.revokeDevice(f.owner.id);
  assert.equal(await g.post(tap), 401);
  assert.equal((await f.post(tap)).status, 403);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.child, []);
  assert.equal(f.charges().length, 1);
});

for (const action of ["stop", "restart", "expired"] as const) {
  test("paired ask never reissues a confirmed request after " + action, async t => {
    const f = pairedQuestion(t);
    f.state.reply = () => f.late.promise;
    let g = await f.open();
    const { tap, runId, stop } = await f.pendingCard(g);
    const accepted = Promise.withResolvers<() => void>();
    if (action === "expired") {
      g.gateway.events.subscribe(event => {
        if (event.type === answered) accepted.resolve(checkpoint(f.directory));
      });
    }
    assert.deepEqual((await Promise.all([g.post(tap), g.post(tap)])).sort(), [202, 404]);
    const signal = await f.entered.promise;
    const prefix = await f.frames(answered);
    if (action === "stop") {
      assert.equal(await g.post(stop), 202);
    } else {
      const restore = action === "expired" ? await accepted.promise : checkpoint(f.directory);
      await g.close();
      restore();
      f.state.at += ASK_TIMEOUT_MS;
      g = await f.open();
    }
    assert.equal(signal.aborted, true);
    f.late.resolve({ kind: "answer", text: privateAnswer });
    const all = await f.frames("stopped");
    const events = checked(all, [message, run, ask, answered, run]);
    assert.deepEqual(all.slice(0, 4), prefix);
    assert.deepEqual(events[3]?.data, { id: tap.questionId, runId, answers: tap.answers });
    const statuses = action === "expired" ? ["settled"] : ["settled", "unresolved"];
    const charges = f.checkSpend(g, runId, statuses);
    const receipt = f.receipts()[0]!;
    if (action !== "expired") assert.equal(charges[1]?.runId, receipt.id);
    assert.equal(receipt.status, action === "expired" ? "expired" : "uncertain");
    assert.equal(receipt.result, null);
    assert.doesNotMatch(JSON.stringify(all), /PRIVATE-|bot_answer|message.delta/);
    await g.close();
    const next = await f.open();
    assert.equal(await next.post(tap), 404);
    assert.equal(await next.post(parentMessage), 200);
    await replayQuestions(next, all);
    assert.deepEqual(f.charges(), charges);
    assert.equal(f.calls.length, 1);
    assert.equal(f.child.length, 1);
  });
}

test("paired ask preserves another chat between the card and the decision, then refuses a borrowed card", async t => {
  const f = pairedQuestion(t);
  const command = { type: "message.send", input: "text", botId: f.bot.id, clientId: "chat", text: "Separate chat" } as const;
  const direct: DirectHost = {
    store: f.store, botId: f.bot.id, tier: f.bot.model, choice: childChoice,
    script: () => ({ kind: "answer", text: "Separate reply" }),
    current: () => ({
      command, principal: "owner", deviceId: f.owner.id, origin: "paired-app", actor: "main",
      role: "primary", scope: "direct-text", attended: true, bot: f.bot, choice: childChoice,
    }),
  };
  const g = await f.open(parentMessage.clientId, direct);
  const { tap, runId } = await f.pendingCard(g);
  assert.equal(await g.post(command), 202);
  const interleaved = await f.frames("done");
  const chat = checked(interleaved, [message, run, ask, message, run, message, run]);
  assert.ok(chat.slice(3).every(event => "botId" in event.data && event.data.botId === f.bot.id));
  assert.equal(await g.post({ ...tap, botId: f.bot.id }), 400);
  assert.equal(await g.post(tap), 202);
  const tail = await f.frames("done", interleaved.length);
  const events = checked(tail, [answered, message, run], interleaved.length);
  assert.deepEqual(events[0]?.data, { id: tap.questionId, runId, answers: tap.answers });
  assert.ok(events.every(event => !("botId" in event.data)));
  assert.doesNotMatch(JSON.stringify([...f.child, ...f.calls]), /Separate/);
  await g.close();
  const next = await f.open("second", direct);
  const all = [...interleaved, ...tail];
  await replayQuestions(next, all);
  const second = await f.pendingCard(next, "second", all.length);
  assert.notEqual(second.tap.questionId, tap.questionId);
  assert.equal(await next.post(tap), 404);
  assert.equal(await next.post(second.stop), 202);
  const final = await f.frames("stopped", all.length);
  checked(final, [message, run, ask, answered, run], all.length);
  await replayQuestions(next, [...all, ...final]);
  assert.equal(f.child.length, 1);
  assert.equal(f.calls.length, 3);
});

test("paired ask keeps a parent echo of private evidence out of the app", async t => {
  const f = pairedQuestion(t);
  f.state.summary = "<bot_answer>" + f.bot.instructions + "</bot_answer>";
  const g = await f.open();
  const { tap, runId } = await f.pendingCard(g);
  assert.equal(await g.post(tap), 202);
  assert.equal(await g.home.drive(runId), "waiting");
  const history = await backlog(g, [message, run, ask, answered, run]);
  assert.doesNotMatch(history.raw, /PRIVATE-|bot_answer|message.delta/);
  assert.equal(f.child.length, 1);
  assert.equal(f.calls.length, 2);
  f.checkSpend(g, runId, ["settled", "settled", "settled"]);
});

for (const action of ["decline", "withdraw"] as const) {
  test("paired ask refuses a new turn while cleaning up after " + action, async t => {
    const f = pairedQuestion(t);
    const g = await f.open();
    const { tap, card } = await f.pendingCard(g);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const abort = g.runtime.abort;
    t.mock.method(g.runtime, "abort", async (...args: Parameters<typeof abort>) => {
      entered.resolve();
      await release.promise;
      return abort(...args);
    });
    const decline = { ...tap, answers: { [card.question]: "不要" } };
    if (action === "withdraw") f.state.revision++;
    const closing = g.post(action === "withdraw" ? tap : decline);
    try {
      await Promise.race([entered.promise, closing.then(() => assert.fail("Stop skipped Pi cleanup"))]);
      assert.equal(await g.post(parentMessage), 200);
      assert.equal(await g.post(tap), 404);
      assert.equal(await g.post(send), 409);
      assert.equal(g.home.events(0).at(-1)?.kind, "stopped");
      assert.equal(f.calls.length, 1);
    } finally {
      release.resolve();
      await closing;
    }
    assert.equal(await closing, action === "withdraw" ? 404 : 202);
    assert.equal(await g.post(send), 202);
    const tail = await f.frames("done", 5);
    const events = checked(tail, [message, run, message, run], 5);
    const out = events[2];
    assert.ok(out?.type === message && out.data.text === "Follow up.");
    assert.equal(f.calls.length, 2);
    assert.equal(f.child.length, 0);
    assert.equal(await g.post(send), 200);
    assert.equal(f.charges().length, 2);
  });
}

for (const phase of ["current", "answered"] as const) {
  test("paired ask tolerates synchronous stop during " + phase, async t => {
    const f = pairedQuestion(t);
    const g = await f.open();
    const { tap, runId } = await f.pendingCard(g);
    const { handler, events } = g.gateway;
    let stopped: Promise<unknown> | undefined;
    let duplicate: Promise<unknown> | undefined;
    let competing: string | undefined;
    function interrupt() {
      f.state.onCurrent = undefined;
      stopped = handler.stopRun(runId).catch(error => error);
      duplicate = handler.answerQuestion(tap.questionId, tap.answers).catch(error => error);
      competing = g.gateway.admit(send);
    }
    if (phase === "current") f.state.onCurrent = interrupt;
    else events.subscribe(event => {
      if (event.type === answered) interrupt();
    });
    const status = await g.post(tap);
    assert.equal(await stopped, true);
    assert.equal(await duplicate, false);
    assert.equal(competing, "conflict");
    assert.equal(status, phase === "current" ? 404 : 202);
    const all = await f.frames("stopped");
    const delivered = checked(all, [message, run, ask, answered, run]);
    const decision = phase === "current" ? { cancelled: true, answers: {} } : { answers: tap.answers };
    assert.deepEqual(delivered[3]?.data, { id: tap.questionId, runId, ...decision });
    assert.equal(f.calls.length, 1);
    assert.equal(f.child.length, 0);
    assert.equal(f.charges().length, 1);
    assert.equal(await g.post(tap), 404);
    await g.close();
    const next = await f.open();
    await replayQuestions(next, all);
    assert.equal(await next.post(tap), 404);
    assert.equal(f.child.length, 0);
    assert.equal(f.charges().length, 1);
  });
}

for (const change of ["device", "revision", "role"] as const) {
  test("paired ask rechecks " + change + " between the saved answer and its claim", async t => {
    const f = pairedQuestion(t);
    const g = await f.open();
    const { tap, runId, stop } = await f.pendingCard(g);
    const work = g.home.drive(runId);
    let statusBefore: unknown;
    g.gateway.events.subscribe(event => {
      if (event.type !== answered) return;
      statusBefore = f.receipts()[0]?.status;
      if (change === "device") f.devices.revokeDevice(f.owner.id);
      if (change === "revision") f.state.revision++;
      if (change === "role") f.store.update(f.bot.id, { instructions: "Another role" });
    });
    assert.equal(await g.post(tap), 202);
    assert.equal(statusBefore, "approved");
    assert.equal(await work, "waiting");
    assert.equal(f.receipts()[0]?.status, "refused");
    if (change === "device") {
      assert.equal(await g.post(tap), 401);
      assert.equal((await f.post(tap)).status, 403);
    } else {
      f.state.revision = 1;
      if (change === "role") f.store.update(f.bot.id, { instructions: f.bot.instructions });
      assert.equal(await g.post(tap), 404);
      assert.equal(await g.post(stop), 202);
      await g.close();
      const next = await f.open();
      assert.equal(await next.post(tap), 404);
      const all = await f.frames("stopped");
      const events = checked(all, [message, run, ask, answered, run, run]);
      assert.deepEqual(events[3]?.data, { id: tap.questionId, runId, answers: tap.answers });
      await replayQuestions(next, all);
    }
    assert.equal(f.calls.length, 1);
    assert.equal(f.child.length, 0);
    assert.equal(f.charges().length, 1);
  });
}
