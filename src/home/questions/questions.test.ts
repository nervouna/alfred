import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { answersFromReply, parseQuestionInput } from "../../agent/questions.ts";
import { type Event, parseCommand } from "../../api/schema.ts";
import { client, timeout } from "../service/client.ts";
import type { HomeQuestions, QuestionAuthority, QuestionHost, QuestionRequest } from "./index.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "hq-"));
const workspace = join(root, "workspace");
mkdirSync(join(workspace, "inbox"), { recursive: true });
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_STATE_DIR = join(root, "state");
after(() => rmSync(root, { recursive: true, force: true }));

const { startApi } = await import("../../api/server.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { HomeQuestions: Questions } = await import("./index.ts");

const runId = "a23456";
const assignment = { principal: "owner", bot: "alfred", conversation: "alfred", role: "primary", turn: runId } as const;
const single = {
  header: "Format", question: "Which format?",
  options: [{ label: "Table", description: "Brief", preview: "omitted" }, { label: "Essay", description: "" }],
};
const multiple = { ...single, header: "Notes", question: "Which notes?", multiSelect: true };
const input = { questions: [single, multiple] };
const tapped = { [single.question]: "Table", [multiple.question]: "Table, Essay" };
const confirm = { [single.question]: "确认", [multiple.question]: "确认" };
const typed = { type: "message.send", clientId: "reply-1", text: "  确认\n" } as const;
const stop = { type: "run.stop", runId };
const accepted = { status: 202, body: { accepted: true } };
const duplicate = { status: 200, body: { accepted: false, duplicate: true } };

function tap(questionId: string, answers: Record<string, string> = tapped) {
  return { type: "question.answer", questionId, answers };
}

function pending(home: HomeQuestions, request: QuestionRequest, signal?: AbortSignal) {
  const view = home.ask(request, signal);
  assert.equal(view.status, "pending");
  return view.question;
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(root, "q-"));
  const database = join(dir, "home.sqlite");
  const socket = join(dir, "api");
  const web = join(dir, "app");
  const devices = new DeviceStore(join(dir, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const trigger = devices.createDevice("webhook", "trigger");
  const computer = devices.createDevice("scratch", "computer");
  const target = { id: "call-1", deviceId: owner.id, assignment, revision: 1 };
  const request = { ...target, input };
  const authority: QuestionAuthority = {
    ...target, actor: "main", kind: "chat", attended: true, authenticatedOwner: true, paired: true, active: true, allowed: true,
  };
  const state: { current?: QuestionAuthority } = { current: authority };
  const forwarded: string[] = [];
  const host: QuestionHost = {
    deviceId: owner.id,
    current: () => state.current,
    authorizeApp: id => devices.authenticate(owner.token)?.id === id,
    other(message) {
      forwarded.push(message.clientId);
      if (!message.text) return "已保存 " + message.files![0]!.path + "，告诉我要怎么处理。";
      return "Handled " + message.text;
    },
  };
  function open() {
    const db = new DatabaseSync(database, { timeout: 5000 });
    t.after(() => { if (db.isOpen) db.close(); });
    return { home: new Questions(db, host), db };
  }
  async function start() {
    const { home, db } = open();
    const closeApi = await startApi({ socket, ...home.api, pageSize: 1 });
    const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id }));
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await closeApi();
      if (db.isOpen) db.close();
    }
    t.after(close);
    server.listen(web);
    await once(server, "listening", { signal: timeout() });
    const app = client(web, socket, owner);
    const send = (body: object, token = owner.token) => app.api("commands", body, token);
    async function cursors(events: Event[]) {
      for (let after = 0; after <= events.length; after++) {
        assert.deepEqual(await app.replay(after), events.slice(after));
      }
      assert.deepEqual((await app.api("/health")).body, { ok: true, lastEventId: events.length });
    }
    return { ...app, home, close, send, cursors };
  }
  return { request, authority, state, start, open, devices, owner, other, trigger, computer, host, forwarded, database, dir };
}

test("the paired primary sender replays every cursor before and after a partial or multi-select tap", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  const expected = parseQuestionInput(input);
  assert.ok(expected.ok);
  assert.deepEqual(question, { id: question.id, runId, questions: expected.questions });
  assert.equal(question.questions[0]!.multiSelect, false);
  assert.ok(!JSON.stringify(question).includes("omitted"));
  assert.deepEqual(pending(app.home, f.request), question);
  const asked = await app.replay();
  assert.deepEqual(asked.map(event => [event.type, event.data]), [["question.asked", question]]);
  await app.cursors(asked);
  await app.close();

  const next = await f.start();
  assert.deepEqual(next.home.inspect(f.request), { status: "pending", question });
  await next.cursors(asked);
  const malformed: Record<string, string>[] = [
    {}, { [single.question]: "" }, { private: "stray" }, { ...tapped, extra: "stray" },
  ];
  for (const bad of malformed) {
    const response = await next.send(tap(question.id, bad));
    assert.equal(response.status, 400);
    assert.doesNotMatch(JSON.stringify(response.body), /private|stray/);
  }
  assert.equal((await next.send({ ...tap(question.id), via: "tap" })).status, 400);
  assert.equal((await next.send(tap("stale"))).status, 404);
  assert.deepEqual(await next.replay(), asked);
  const command = tap(question.id);
  assert.deepEqual(await next.send(command), { status: 202, body: { answered: true } });
  assert.equal((await next.send(command)).status, 404);
  const stored = await next.replay();
  assert.deepEqual(stored.map(event => event.data), [question, { id: question.id, runId, answers: tapped }]);
  assert.equal(stored[1]!.type, "question.answered");
  await next.cursors(stored);
  await next.close();

  const again = await f.start();
  await again.cursors(stored);
  assert.deepEqual(again.home.ask(f.request), { status: "answered", question, command, via: "tap", answers: tapped });
  f.state.current = { ...f.authority, id: "call-2" };
  const second = pending(again.home, { ...f.request, id: "call-2" });
  assert.notEqual(second.id, question.id);
  assert.equal((await again.send(command)).status, 404);
  const partial = { [multiple.question]: "Different notes" };
  assert.equal((await again.send(tap(second.id, partial))).status, 202);
  assert.deepEqual((await again.replay()).at(-1)!.data, { id: second.id, runId, answers: partial });
});

test("a lost typed acknowledgement keeps its original command, question and origin across a same-text replacement", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  const seen = Promise.withResolvers<void>();
  const detach = app.home.api.events.subscribe(event => {
    if (event.type === "question.answered") seen.resolve();
  });
  try {
    await app.discard(typed, seen.promise);
  } finally {
    detach();
  }
  const stored = await app.replay();
  assert.deepEqual(stored.map(event => event.type), ["question.asked", "message.created", "question.answered"]);
  const message = stored[1]!;
  assert.ok(message.type === "message.created");
  assert.deepEqual(message.data, {
    id: message.data.id, channel: "app", direction: "in", at: message.at,
    text: typed.text, clientId: typed.clientId, files: [], runId,
  });
  assert.deepEqual(stored[2]!.data, { id: question.id, runId, answers: answersFromReply(typed.text, question.questions) });
  await app.close();

  const next = await f.start();
  await next.cursors(stored);
  const parsed = parseCommand(typed);
  assert.ok(parsed.ok);
  assert.deepEqual(next.home.inspect(f.request), {
    status: "answered", question, command: parsed.command, via: "typed", answers: confirm,
  });
  f.state.current = { ...f.authority, id: "call-2" };
  const another = { ...f.request, id: "call-2" };
  const second = pending(next.home, another);
  assert.deepEqual(await next.send(typed), duplicate);
  assert.deepEqual(await next.send({ ...typed, input: "text", botId: "alfred" }), duplicate);
  for (const change of [{ text: "changed" }, { input: "voice" }, { text: "/stop" }]) {
    assert.equal((await next.send({ ...typed, ...change })).status, 409);
  }
  assert.equal((await next.send(tap(question.id, confirm))).status, 404);
  assert.equal((await next.replay()).length, 4);
  const command = tap(second.id, confirm);
  assert.equal((await next.send(command)).status, 202);
  assert.deepEqual(next.home.inspect(another), { status: "answered", question: second, command, via: "tap", answers: confirm });
  assert.deepEqual((await next.replay()).at(-1)!.data, { id: second.id, runId, answers: confirm });
  assert.deepEqual(f.forwarded, []);
});

test("other slash commands and files alone stay with ordinary intake, slash text beside a file answers", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  const file = { path: "inbox/example.txt", kind: "file" };
  writeFileSync(join(workspace, file.path), "synthetic");
  const attachment = { ...typed, clientId: "file", text: "", files: [file] };
  for (const message of [
    { ...typed, clientId: "status", text: " /status" },
    { ...typed, clientId: "help", text: "/help" },
    { ...typed, clientId: "other", text: "/stop zzzzzz" },
    attachment,
  ]) {
    assert.deepEqual(await app.send(message), accepted);
    assert.deepEqual(await app.send(message), duplicate);
  }
  assert.deepEqual(f.forwarded, ["status", "help", "other", "file"]);
  assert.deepEqual(app.home.inspect(f.request), { status: "pending", question });
  const log = await app.replay();
  assert.equal(log.filter(event => event.type === "question.answered").length, 0);
  assert.ok(log.some(event => event.type === "message.created" && event.data.text.startsWith("已保存 inbox/")));
  assert.equal((await app.send({ ...typed, text: "" })).status, 400);
  const command = { ...typed, input: "voice", files: [file], text: " /stop " };
  assert.deepEqual(await app.send(command), accepted);
  const answer = answersFromReply(command.text, question.questions);
  assert.deepEqual(app.home.inspect(f.request), { status: "answered", question, command, via: "typed", answers: answer });
  const stored = await app.replay();
  const inbound = stored.at(-2)!;
  assert.ok(inbound.type === "message.created");
  assert.equal(inbound.data.input, "voice");
  assert.deepEqual(inbound.data.files, [file]);
  assert.equal(inbound.data.runId, runId);
  await app.close();
  unlinkSync(join(workspace, file.path));
  const next = await f.start();
  assert.deepEqual(await next.send(command), duplicate);
  assert.deepEqual(await next.send(attachment), duplicate);
  assert.equal((await next.send({ ...command, text: "changed" })).status, 409);
  await next.cursors(stored);
});

test("two paired clients race text, a tap and stop, with a single durable resolution", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  const results = await Promise.all([app.send(typed), app.send(tap(question.id)), app.send(stop)]);
  assert.equal(results.filter(result => result.status === 202).length, 1);
  const events = await app.replay();
  const answers = events.filter(event => event.type === "question.answered");
  assert.equal(answers.length, 1);
  assert.equal(answers[0]!.data.id, question.id);
  const view = app.home.inspect(f.request);
  if (results[0]!.status === 202) {
    assert.ok(view.status === "answered" && view.via === "typed");
    assert.deepEqual(await app.send(typed), duplicate);
  } else if (results[1]!.status === 202) {
    assert.ok(view.status === "answered" && view.via === "tap");
  } else {
    assert.equal(view.status, "cancelled");
  }
  await app.cursors(events);
  await app.close();
  assert.deepEqual(f.open().home.inspect(f.request), view);
});

test("only the selected paired app can answer and losing it after admission prevents a late reply", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  for (const device of [f.other, f.trigger, f.computer]) {
    assert.equal((await app.send(typed, device.token)).status, 403);
    assert.equal((await app.send(tap(question.id), device.token)).status, 403);
    assert.equal((await app.api("events", undefined, device.token)).status, 403);
  }
  assert.equal((await app.api("/commands", typed)).status, 403);
  assert.equal((await app.send({ ...typed, botId: "other" })).status, 503);
  assert.equal((await app.send({ ...stop, runId: "zzzzzz" })).status, 404);
  assert.equal((await app.replay()).length, 1);
  assert.ok(app.home.api.handler.authorizeApp?.(f.owner.id));
  f.devices.revokeDevice(f.owner.id);
  assert.equal((await app.send(tap(question.id))).status, 401);
  assert.equal((await app.api("events")).status, 401);
  assert.equal(await app.home.api.handler.answerQuestion(question.id, tapped), false);
  assert.equal(app.home.inspect(f.request).status, "refused");
  assert.equal((await app.api("/commands", typed, undefined, { "Alfred-Device-Id": f.owner.id })).status, 403);
  const db = new DatabaseSync(f.database);
  try {
    assert.throws(() => new Questions(db, { ...f.host, deviceId: f.other.id }), /Question storage unavailable/);
  } finally {
    db.close();
  }
});

test("only the foreground primary assignment may ask or consume a reply, including after a restart", async t => {
  const f = fixture(t);
  const { home } = f.open();
  const different = [
    { actor: "child" }, { actor: "nested" }, { kind: "task" }, { kind: "ask" }, { kind: "revision" },
    { active: false }, { attended: false }, { allowed: false }, { paired: false }, { authenticatedOwner: false },
    { deviceId: "other" }, { revision: 2 }, { id: "another" },
    ...[{ principal: "other" }, { bot: "other" }, { conversation: "other" }, { role: "specialist" }, { turn: "b23456" }]
      .map(change => ({ assignment: { ...assignment, ...change } })),
  ];
  for (const change of different) {
    f.state.current = { ...f.authority, ...change } as QuestionAuthority;
    assert.deepEqual(home.ask(f.request), { status: "refused" });
    if ("assignment" in change) {
      const altered = { ...f.request, ...change } as QuestionRequest;
      if (altered.assignment.turn !== "b23456") assert.deepEqual(home.ask(altered), { status: "refused" });
    }
  }
  assert.equal(home.api.events.lastId(), 0);
  f.state.current = f.authority;
  const question = pending(home, f.request);
  f.state.current = { ...f.authority, attended: false };
  assert.equal(await f.open().home.api.handler.answerQuestion(question.id, tapped), false);
  f.state.current = f.authority;
  assert.deepEqual(home.inspect(f.request), { status: "cancelled", question });
  assert.equal(await home.api.handler.answerQuestion(question.id, tapped), false);
  assert.deepEqual(home.api.events.readSince(1).map(event => event.data), [{ id: question.id, runId, answers: {}, cancelled: true }]);
});

test("abort, explicit cancellation and replacement cannot settle the next incarnation of the same text", async t => {
  const f = fixture(t);
  const { home } = f.open();
  const before = new AbortController();
  before.abort();
  assert.equal(home.ask(f.request, before.signal).status, "refused");
  assert.equal(home.api.events.lastId(), 0);
  for (const questions of [[], [single, single], [{ ...single, options: [] }]]) {
    assert.deepEqual(home.ask({ ...f.request, input: { questions } }), { status: "refused" });
  }
  const abort = new AbortController();
  const first = pending(home, f.request, abort.signal);
  const changed = { ...f.request, input: { questions: [single] } };
  assert.equal(home.ask(changed).status, "refused");
  assert.equal(home.cancel(changed), false);
  assert.equal(home.cancel({ ...f.request, revision: 2 }), false);
  assert.equal(home.api.events.lastId(), 1);
  const peer = f.open().home;
  const second = { ...f.request, id: "call-2" };
  f.state.current = { ...f.authority, id: second.id };
  const next = pending(peer, second);
  abort.abort();
  assert.equal(home.cancel(f.request), false);
  assert.equal(await peer.api.handler.answerQuestion(first.id, tapped), false);
  assert.deepEqual(peer.inspect(second), { status: "pending", question: next });
  assert.equal(peer.cancel(second), true);
  assert.equal(peer.cancel(second), false);
  assert.deepEqual(peer.ask(second), { status: "cancelled", question: next });
  const events = peer.api.events.readSince(0);
  assert.deepEqual(events.map(event => event.type), ["question.asked", "question.answered", "question.asked", "question.answered"]);
  assert.deepEqual(events.map(event => event.data), [
    first, { id: first.id, runId, answers: {}, cancelled: true }, next, { id: next.id, runId, answers: {}, cancelled: true },
  ]);
});

test("abort during publication is ordered once for every listener, and abort after a tap changes nothing", async t => {
  const f = fixture(t);
  const { home } = f.open();
  const abort = new AbortController();
  const captured: number[] = [];
  home.api.events.subscribe(event => {
    if (event.type === "question.asked") {
      event.data.questions.length = 0;
      abort.abort();
    }
  });
  home.api.events.subscribe(event => { if ("id" in event) captured.push(event.id); });
  home.ask(f.request, abort.signal);
  assert.deepEqual(captured, [1, 2]);
  const cancelled = home.inspect(f.request);
  assert.ok(cancelled.status === "cancelled");
  assert.equal(cancelled.question.questions.length, 2);
  const second = { ...f.request, id: "call-2" };
  f.state.current = { ...f.authority, id: second.id };
  const late = new AbortController();
  const question = pending(home, second, late.signal);
  assert.equal(await home.api.handler.answerQuestion(question.id, tapped), true);
  late.abort();
  assert.equal(home.inspect(second).status, "answered");
  assert.deepEqual(captured, [1, 2, 3, 4]);
});

for (const command of [stop, { ...typed, text: "/stop" }, { ...typed, text: " /STOP A23456 " }]) {
  test(JSON.stringify(command) + " cancels a persisted wait and a stale input cannot reopen it", async t => {
    const f = fixture(t);
    const app = await f.start();
    const question = pending(app.home, f.request);
    await app.close();
    const next = await f.start();
    assert.equal((await next.send(command)).status, 202);
    assert.equal((await next.send(tap(question.id))).status, 404);
    assert.equal((await next.send(stop)).status, 404);
    const events = await next.replay();
    const answered = events.filter(event => event.type === "question.answered");
    assert.deepEqual(answered.map(event => event.data), [{ id: question.id, runId, answers: {}, cancelled: true }]);
    assert.deepEqual(next.home.inspect(f.request), { status: "cancelled", question });
    await next.cursors(events);
    await next.close();
    const again = await f.start();
    assert.deepEqual(again.home.ask(f.request), { status: "cancelled", question });
    await again.cursors(events);
  });
}

test("a fresh process reads the original wait and disposition without opening either engine", async t => {
  const { open, request, authority, database, dir } = fixture(t);
  function inspect() {
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "reader.ts")], {
      env: { HOME: dir, ALFRED_STATE_DIR: dir, ALFRED_WORKSPACE: workspace },
      input: JSON.stringify({ request, authority, database }), encoding: "utf8", timeout: 15_000,
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  const first = open();
  const question = pending(first.home, request);
  const events = first.home.api.events.readSince(0);
  first.db.close();
  assert.deepEqual(inspect(), { view: { status: "pending", question }, events });
  const second = open();
  assert.equal(await second.home.api.admit(typed), "accepted");
  const result = { view: second.home.inspect(request), events: second.home.api.events.readSince(0) };
  assert.deepEqual(result.view, { status: "answered", question, command: typed, via: "typed", answers: confirm });
  second.db.close();
  assert.deepEqual(inspect(), result);
  assert.deepEqual(inspect(), result);
});

test("ordinary taps and text cannot consume a write or a cross-bot card in the same Core store", async t => {
  const { BotStore } = await import("../../bots/store.ts");
  const { EventLog } = await import("../../events.ts");
  const { HomeAsks } = await import("../asks/index.ts");
  const { HomeOperations } = await import("../operations/index.ts");
  const { call, run } = await import("../operations/fixtures.ts");
  const f = fixture(t);
  const { db, home } = f.open();
  const registry = new BotStore({ file: join(f.dir, "bots.json"), events: new EventLog(join(f.dir, "bots.jsonl")) });
  registry.create({
    id: "reader", name: "Reader", instructions: "Synthetic", description: "Reader", model: "sonnet", runBudgetUsd: 1, tools: [],
  });
  const { id, ...grant } = f.authority;
  const cross = { id, assignment, deviceId: f.owner.id, runId, revision: 1, botId: "reader", brief: "A task" };
  const asks = new HomeAsks(db, {
    now: () => 42, bots: () => registry, current: () => ({ ...grant, runId, targetId: "reader" }),
  });
  const ask = asks.propose(cross);
  assert.ok(ask.question);
  const writes = new HomeOperations(db, {
    workspace, current: () => ({ ...run, runId, conversationId: assignment.conversation }),
    dispatch: async () => assert.fail("No write should run"),
  });
  const write = writes.propose("write." + runId, call);
  assert.ok(write.card);
  const app = await f.start();
  const ordinary = pending(home, f.request);
  for (const [questionId, text] of [
    [ask.question.id, ask.question.questions[0]!.question], ["write-" + runId, write.card.question],
  ] as const) {
    assert.equal((await app.send(tap(questionId, { [text]: "确认" }))).status, 404);
    assert.equal((await app.send(tap(ordinary.id, { [text]: "确认" }))).status, 400);
  }
  assert.deepEqual(await app.send(typed), accepted);
  assert.deepEqual(home.inspect(f.request), { status: "answered", question: ordinary, command: typed, via: "typed", answers: confirm });
  assert.deepEqual(asks.propose(cross), ask);
  assert.deepEqual(writes.propose("write." + runId, call), write);
  assert.equal(asks.claim(cross).status, "waiting");
  assert.deepEqual(f.forwarded, []);
});

test("a rejected write rolls the reply, receipt and both events back together with a safe error", async t => {
  const f = fixture(t);
  const { db, home } = f.open();
  const question = pending(home, f.request);
  db.exec("PRAGMA query_only = ON");
  await assert.rejects(async () => home.api.admit(typed), /^Error: Question storage unavailable$/);
  db.exec("PRAGMA query_only = OFF");
  assert.equal(home.api.events.lastId(), 1);
  assert.deepEqual(home.inspect(f.request), { status: "pending", question });
  assert.equal(await home.api.admit(typed), "accepted");
  assert.equal(home.api.events.lastId(), 3);
});

test("an abort during delivery beats an immediate tap even if the caller mutates its own copy", async t => {
  const f = fixture(t);
  const { home } = f.open();
  const abort = new AbortController();
  let tapResult: Promise<boolean> | undefined;
  const detach = home.api.events.subscribe(event => {
    if (event.type === "question.asked") {
      abort.abort();
      tapResult = home.api.handler.answerQuestion(event.data.id, tapped);
    }
  });
  home.ask(f.request, abort.signal);
  detach();
  assert.equal(await tapResult, false);
  assert.equal(home.inspect(f.request).status, "cancelled");
  const second = { ...f.request, id: "call-2" };
  f.state.current = { ...f.authority, id: second.id };
  const another = new AbortController();
  const returned = pending(home, second, another.signal);
  returned.id = "mutated";
  returned.questions.length = 0;
  another.abort();
  assert.equal(home.inspect(second).status, "cancelled");
});

test("a withdrawn or closed selection cannot turn a rejected reply into a later command", async t => {
  const f = fixture(t);
  const app = await f.start();
  const question = pending(app.home, f.request);
  f.state.current = { ...f.authority, revision: 2 };
  assert.equal((await app.send(typed)).status, 409);
  assert.deepEqual((await app.replay()).at(-1)!.data, { id: question.id, runId, answers: {}, cancelled: true });
  const closed = { ...typed, clientId: "after-stop" };
  assert.equal((await app.send(closed)).status, 409);
  await app.close();
  const request = { ...f.request, id: "call-2", revision: 2 };
  f.state.current = { ...f.authority, id: request.id, revision: 2 };
  const next = await f.start();
  const replacement = pending(next.home, request);
  for (const stale of [typed, closed, { ...typed, text: "/stop" }]) {
    assert.equal((await next.send(stale)).status, 409);
  }
  assert.deepEqual(next.home.inspect(request), { status: "pending", question: replacement });
  assert.equal((await next.send(tap(replacement.id))).status, 202);
});

test("live observers start at the current cursor and never receive existing entries again", async t => {
  const f = fixture(t);
  const { home } = f.open();
  const question = pending(home, f.request);
  const seen: number[] = [];
  const detach = home.api.events.subscribe(event => { if ("id" in event) seen.push(event.id); });
  assert.equal(await home.api.handler.answerQuestion(question.id, tapped), true);
  detach();
  assert.deepEqual(seen, [2]);
});

test("an abort during the final authority check cancels admitted input before it can resolve the wait", async t => {
  const f = fixture(t);
  const app = await f.start();
  const abort = new AbortController();
  const question = pending(app.home, f.request, abort.signal);
  f.host.current = () => {
    abort.abort();
    return f.authority;
  };
  assert.equal((await app.send(typed)).status, 409);
  assert.deepEqual(app.home.inspect(f.request), { status: "cancelled", question });
  const events = await app.replay();
  assert.deepEqual(events.map(event => event.type), ["question.asked", "question.answered"]);
  assert.deepEqual(events[1]!.data, { id: question.id, runId, answers: {}, cancelled: true });
  assert.equal((await app.send(tap(question.id))).status, 404);
});
