import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { JobHub } from "../../computers/hub.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { Budget } from "../budget/index.ts";
import { Deliveries } from "../gateway/events.ts";
import { initial, policy } from "./fixtures.ts";
import { TurnHome, type HomeOptions } from "./index.ts";
import { piResponsesRuntime } from "./pi.ts";
import { responsesDestination } from "./runtime.ts";

const choice = { ...responsesDestination, disclose: ["text"] } as const;
const question = { clientId: "hours", text: "When does North Library open?" };
const domain = "library.example";
const url = "https://library.example/hours";
const title = "North Library hours";
const library = { ...question, query: question.text, domains: [domain], sources: [{ title, url }] };
const text = "North Library opens at 9 am.\n" + title + " " + url;
const citation = { type: "url_citation", title, url, start_index: text.indexOf(url), end_index: text.length };
const action = { type: "search", queries: [question.text], sources: [{ type: "url", url }] };
const search = { type: "web_search_call", id: "PRIVATE-search", status: "completed", action };
const part = { type: "output_text", text, annotations: [citation] };
const final = {
  type: "message", role: "assistant", id: "PRIVATE-final", phase: "final_answer", status: "completed", content: [part],
};
const refusal = { ...final, content: [{ type: "refusal", refusal: "PRIVATE-reason" }] };
const usage = { input_tokens: 12, output_tokens: 3, total_tokens: 15 };
const limit = 4096;
const fee = 1024;
const price = fee + usage.total_tokens;

function stream(frames: object[]) {
  const body = frames.map((event, sequence_number) => "data: " + JSON.stringify({ sequence_number, ...event }) + "\n\n");
  return new Response(body.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function frames(operation: string, call: object | null = search, message: object = final, bill: object | null = usage) {
  const identity = { id: "PRIVATE-response", model: choice.model, metadata: { operation } };
  const created = { type: "response.created", response: { ...identity, status: "in_progress", output: [] } };
  const completed = { type: "response.web_search_call.completed", item_id: search.id, output_index: 0 };
  const items = call ? [call, message] : [message];
  const done = items.map((item, output_index) => ({ type: "response.output_item.done", item, output_index }));
  const response = { ...identity, status: "completed", output: items, usage: bill };
  return { created, completed, done, response, terminal: { type: "response.completed", response } };
}

function reply(...args: Parameters<typeof frames>) {
  const { created, completed, done, terminal } = frames(...args);
  if (args[1] === null) return stream([created, ...done, terminal]);
  return stream([created, completed, ...done, terminal]);
}

type Respond = (operation: string, request: Request) => Response | Promise<Response>;

function setup(t: TestContext, respond: Respond = operation => reply(operation), approved = library) {
  const directory = mkdtempSync(join(tmpdir(), "home-search-"));
  mkdirSync(join(directory, "workspace"));
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const hub = new JobHub();
  const computer = { id: "offline", hub, unlocked: () => false };
  const selection = {
    principal: "owner", bot: "alfred", conversation: "alfred", actor: "main", role: "primary",
    deviceId: owner.id, runId: "", ...structuredClone(approved), ...responsesDestination,
  } as const;
  let current: unknown = selection;
  const host = {
    approved: structuredClone(approved),
    current: () => current,
    review: (value: string) => value === text,
  };
  const requests: { request: Request; body: Record<string, unknown>; operation: string }[] = [];
  const previews: string[] = [];
  const homes: TurnHome[] = [];
  t.after(async () => {
    for (const home of homes) await home.close();
    hub.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open(options: Partial<HomeOptions> = {}) {
    const runtime = piResponsesRuntime(async request => {
      const runId = home.events(0).at(-1)!.runId;
      const [charge] = home.inspect(runId).attempts;
      assert.ok(charge && charge.status === "dispatched" && charge.maxMicros === limit);
      const operation = charge.attemptId;
      const body = await request.json() as Record<string, unknown>;
      requests.push({ request, body, operation });
      return respond(operation, request);
    });
    const home: TurnHome = new TurnHome({
      directory, token: owner.token, computer, runtime, policy, runCapMicros: limit * 2, search: host, ...options,
    });
    homes.push(home);
    home.subscribe((_, piece) => previews.push(piece));
    return { home, runtime };
  }
  function start(home: TurnHome, message = question) {
    const id = initial(home, message, choice);
    current = { ...selection, ...message, runId: id };
    return id;
  }
  function check(home: TurnHome, id: string, calls: number, micros: number, pending: number, answers: number) {
    const { attempts, spend, operation } = home.inspect(id);
    const events = home.events(0);
    assert.equal(requests.length, calls);
    assert.equal(spend.runMicros, BigInt(micros));
    assert.equal(spend.dayMicros, BigInt(micros));
    assert.equal(spend.monthMicros, BigInt(micros));
    assert.equal(spend.pending.length, pending);
    assert.equal(events.filter(event => event.kind === "done").length, answers);
    assert.equal(operation, undefined);
    assert.deepEqual(previews, []);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|web_search_call|computer_write/);
    assert.ok(attempts.length <= 1);
    if (calls) assert.deepEqual(attempts.map(attempt => attempt?.attemptId), requests.map(item => item.operation));
    t.diagnostic("models=" + calls + " tools=" + requests.filter(item => item.body.tools).length +
      " charged=" + micros + " pending=" + pending + " deliveries=" + answers);
  }
  return { open, start, selection, host, requests, check, select(value: unknown) { current = value; } };
}

test("one metered Pi request sends only the approved question and persists a single cited delivery", async t => {
  const f = setup(t);
  const { home } = f.open({ runCapMicros: limit });
  const id = f.start(home);
  const viewer = new Deliveries(home, () => false);
  const work = home.drive(id);
  assert.equal(home.drive(id), work);
  assert.equal(home.submit(question).status, "duplicate");
  assert.equal(await work, "done");
  const { request, body, operation } = f.requests[0]!;
  assert.equal(request.url, "https://responses.invalid/responses");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.deepEqual([...request.headers.keys()], ["content-type"]);
  assert.deepEqual(body, {
    model: choice.model, store: false, stream: true, max_output_tokens: 1024,
    input: [{ role: "user", content: [{ type: "input_text", text: question.text }] }],
    metadata: { operation },
    tools: [{ type: "web_search", filters: { allowed_domains: [domain] }, external_web_access: false }],
    tool_choice: "required", max_tool_calls: 1, parallel_tool_calls: false, include: ["web_search_call.action.sources"],
  });
  const delivered = viewer.readSince(0);
  const outgoing = delivered[2];
  assert.ok(outgoing?.type === "message.created" && outgoing.data.direction === "out");
  assert.equal(outgoing.data.text, text);
  assert.equal(delivered.length, 4);
  const terminal = delivered[3];
  assert.ok(terminal?.type === "run.updated" && terminal.data.status === "done");
  assert.equal(terminal.data.costUsd, price / 1_000_000);
  f.check(home, id, 1, price, 0, 1);
  await home.close();
  f.select(undefined);
  const again = f.open().home;
  assert.equal(again.submit(question).status, "duplicate");
  assert.equal(again.submit({ ...question, text: "Different" }).status, "conflict");
  assert.equal(await again.drive(id), "done");
  assert.deepEqual(new Deliveries(again, () => false).readSince(0), delivered);
  f.check(again, id, 1, price, 0, 1);
});

test("an independently approved Chinese question uses its own site and preserves its citation after reopen", async t => {
  const message = { clientId: "museum", text: "城市博物馆周二几点开门？" };
  const source = { title: "城市博物馆参观时间", url: "https://museum.example/visit" };
  const approved = { ...message, query: message.text, domains: ["museum.example"], sources: [source] };
  const answer = "城市博物馆周二上午十点开门。\n" + source.title + " " + source.url;
  const reference = { type: "url_citation", ...source, start_index: answer.indexOf(source.url), end_index: answer.length };
  const evidence = { type: "search", queries: [message.text], sources: [{ type: "url", url: source.url }] };
  const output = { ...final, content: [{ type: "output_text", text: answer, annotations: [reference] }] };
  const tokens = { input_tokens: 37, output_tokens: 21, total_tokens: 58 };
  const f = setup(t, operation => reply(operation, { ...search, action: evidence }, output, tokens), approved);
  f.host.review = value => value === answer;
  const { home } = f.open({ runCapMicros: limit });
  const id = f.start(home, message);
  assert.equal(await home.drive(id), "done");
  const { request, body, operation } = f.requests[0]!;
  assert.equal(request.url, "https://responses.invalid/responses");
  assert.deepEqual(body, {
    model: choice.model, store: false, stream: true, max_output_tokens: 1024,
    input: [{ role: "user", content: [{ type: "input_text", text: message.text }] }],
    metadata: { operation },
    tools: [{ type: "web_search", filters: { allowed_domains: ["museum.example"] }, external_web_access: false }],
    tool_choice: "required", max_tool_calls: 1, parallel_tool_calls: false, include: ["web_search_call.action.sources"],
  });
  const delivered = new Deliveries(home, () => false).readSince(0);
  const outgoing = delivered[2];
  assert.ok(outgoing?.type === "message.created" && outgoing.data.direction === "out");
  assert.equal(outgoing.data.text, answer);
  f.check(home, id, 1, fee + tokens.total_tokens, 0, 1);
  await home.close();
  f.select(undefined);
  const again = f.open().home;
  assert.equal(again.submit(message).status, "duplicate");
  assert.equal(await again.drive(id), "done");
  assert.deepEqual(new Deliveries(again, () => false).readSince(0), delivered);
  f.check(again, id, 1, fee + tokens.total_tokens, 0, 1);
});

test("an unselected turn keeps ordinary Responses even with a different search preapproved", async t => {
  const plain = { ...final, content: [{ type: "output_text", text: "Hello." }] };
  const f = setup(t, operation => reply(operation, null, plain));
  const { home } = f.open();
  const id = initial(home, { clientId: "plain", text: "Hello" }, choice);
  f.select(undefined);
  assert.equal(await home.drive(id), "done");
  assert.doesNotMatch(JSON.stringify(f.requests[0]!.body), /tools|tool_choice|web_search|max_tool_calls/);
  f.check(home, id, 1, usage.total_tokens, 0, 1);
});

test("ordinary Responses sends no tool and rejects even a correctly cited search", async t => {
  const f = setup(t);
  const { home } = f.open({ search: undefined });
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  const { body } = f.requests[0]!;
  assert.doesNotMatch(JSON.stringify(body), /tools|tool_choice|web_search|max_tool_calls/);
  f.check(home, id, 1, usage.total_tokens, 0, 0);
});

test("only a current one-turn selection on the submitting owner's primary chat authorizes contact", async t => {
  const f = setup(t);
  for (const [index, change] of [
    undefined, { actor: "child" }, { role: "specialist" }, { bot: "other" }, { conversation: "other" },
    { principal: "other" }, { deviceId: "other" }, { runId: "other" }, { clientId: "other" },
    { provider: "other" }, { model: "other" }, { query: "Other query" }, { text: "Other question" },
    { domains: ["*.example"] }, { domains: [domain, "other.example"] }, { domains: [] },
    { sources: [{ title, url: url + "/extra" }] }, { endpoint: "https://other.invalid" },
  ].entries()) {
    const message = { ...question, clientId: "attempt-" + index };
    f.host.approved.clientId = message.clientId;
    const { home } = f.open();
    const id = f.start(home, message);
    f.select(change && { ...f.selection, ...message, runId: id, ...change });
    assert.equal(await home.drive(id), "waiting");
    f.check(home, id, 0, 0, 0, 0);
    assert.ok(await home.stop(id));
    await home.close();
  }
  f.host.approved.clientId = question.clientId;
  const { home } = f.open();
  const privateMessage = { clientId: "private", text: "Bearer PRIVATE-token" };
  assert.equal(home.submit(privateMessage).status, "unsupported");
  for (const extra of [{ botId: "other" }, { input: "voice" }, { files: [] }, { endpoint: "https://other.invalid" }]) {
    assert.equal(home.submit({ ...question, ...extra }).status, "unsupported");
  }
});

test("a mutable host cannot replace the approved page before drive or across a restart", async t => {
  for (const reopen of [false, true]) {
    const f = setup(t);
    let { home } = f.open();
    const id = f.start(home);
    f.host.approved.sources[0]!.url = "https://library.example/other";
    f.select({ ...f.selection, runId: id, ...f.host.approved });
    if (reopen) {
      await home.close();
      home = f.open().home;
    }
    assert.equal(await home.drive(id), "waiting");
    f.check(home, id, 0, 0, 0, 0);
  }
});

test("preapproval cannot make unsafe, unbounded or external source data valid", async t => {
  for (const change of [
    { domains: ["*.example"] },
    { domains: ["library.example.org"], sources: [{ title, url: "https://library.example.org/hours" }] },
    { domains: ["other.example"] },
    { sources: [{ title, url: "https://library.example@other.example/hours" }] },
    { sources: [{ title, url: url + "?redirect=other" }] },
    { sources: [{ title, url: url + "/../next" }] },
    { sources: [{ title, url: url + "a".repeat(1024) }] },
    { sources: [{ title: title + "\u2060", url }] },
    { sources: [{ title: "Hidden\nlink", url }] },
    { sources: [{ title: "[title](other)", url }] },
    { sources: [{ title: "a".repeat(1024), url }] },
    { sources: [{ title: "Bearer PRIVATE-token", url }] },
    { query: "Different query" },
  ]) {
    const f = setup(t, undefined, { ...library, ...change });
    const { home } = f.open();
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    f.check(home, id, 0, 0, 0, 0);
  }
});

test("a host cannot substitute a different question for the public fixture", async t => {
  const f = setup(t);
  const { home } = f.open();
  const id = f.start(home, { ...question, text: "Different question" });
  assert.equal(await home.drive(id), "waiting");
  f.check(home, id, 0, 0, 0, 0);
});

test("earlier text cannot join an otherwise authorized search", async t => {
  const answer = { ...final, content: [{ type: "output_text", text: "Prior answer" }] };
  const f = setup(t, operation => reply(operation, null, answer));
  const first = f.open({ search: undefined }).home;
  const previous = initial(first, { clientId: "earlier", text: "Earlier words" }, choice);
  assert.equal(await first.drive(previous), "done");
  await first.close();
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  assert.equal(f.requests.length, 1);
  assert.equal(home.inspect(id).spend.runMicros, 0n);
  assert.equal(home.inspect(id).spend.dayMicros, BigInt(usage.total_tokens));
});

test("search admission cannot downgrade to an ordinary request when reopened", async t => {
  const f = setup(t);
  const first = f.open().home;
  const id = f.start(first);
  await first.close();
  const { home } = f.open({ search: undefined });
  assert.equal(await home.drive(id), "waiting");
  f.check(home, id, 0, 0, 0, 0);
});

test("withdrawal between budget dispatch and asynchronous HTTP preparation prevents contact", async t => {
  const f = setup(t);
  const { home } = f.open();
  const id = f.start(home);
  const dispatch = Budget.prototype.dispatch;
  t.mock.method(Budget.prototype, "dispatch", function (this: Budget, ...args: Parameters<typeof dispatch>) {
    const sent = dispatch.apply(this, args);
    if (sent) queueMicrotask(() => f.select(undefined));
    return sent;
  });
  assert.equal(await home.drive(id), "waiting");
  assert.equal(home.inspect(id).attempts.length, 1);
  f.check(home, id, 0, 0, 0, 0);
});

test("withdrawal after Pi finishes prevents disclosure of its recorded answer", async t => {
  const f = setup(t);
  const { home, runtime } = f.open();
  const id = f.start(home);
  const drive = runtime.drive;
  t.mock.method(runtime, "drive", async (...args: Parameters<typeof drive>) => {
    const result = await drive(...args);
    f.select(undefined);
    return result;
  });
  assert.equal(await home.drive(id), "waiting");
  f.check(home, id, 1, price, 0, 0);
});

test("withdrawal while awaiting the fixture withholds the result and keeps the reservation", async t => {
  const f = setup(t, operation => {
    f.select(undefined);
    return reply(operation);
  });
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  f.check(home, id, 1, limit, 1, 0);
});

test("a refusal before or after a search cannot be retried on its original authority", async t => {
  for (const call of [null, search]) {
    const f = setup(t, operation => reply(operation, call, refusal));
    const { home } = f.open();
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    const pending = home.inspect(id).pending!;
    assert.equal(pending.text, "refusal");
    assert.equal(home.retry(id, pending.decisionId), false);
    await home.close();
    const again = f.open({ search: undefined }).home;
    assert.equal(again.retry(id, pending.decisionId), false);
    assert.equal(await again.drive(id), "waiting");
    f.check(again, id, 1, call ? price : usage.total_tokens, 0, 0);
  }
});

test("the full search reservation must fit all three caps before contact", async t => {
  for (const cap of ["run", "day", "month"]) {
    const f = setup(t);
    const { home } = f.open({
      runCapMicros: cap === "run" ? limit - 1 : limit,
      policy: {
        ...policy,
        limits: () => ({ timeZone: "UTC", dayMicros: cap === "day" ? limit - 1 : limit, monthMicros: cap === "month" ? limit - 1 : limit }),
      },
    });
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    f.check(home, id, 0, 0, 0, 0);
  }
});

test("stop reaches the fixture and a delayed completion leaves one unresolved reservation", { timeout: 15_000 }, async t => {
  const started = Promise.withResolvers<Request>();
  const release = Promise.withResolvers<void>();
  const f = setup(t, async (operation, request) => {
    started.resolve(request);
    await release.promise;
    return reply(operation);
  });
  const { home } = f.open();
  const id = f.start(home);
  const work = home.drive(id);
  const request = await started.promise;
  const stopping = home.stop(id);
  try {
    assert.equal(request.signal.aborted, true);
  } finally {
    release.resolve();
  }
  assert.ok(await stopping);
  assert.equal(await work, "stopped");
  await home.close();
  const again = f.open().home;
  assert.equal(await again.drive(id), "stopped");
  f.check(again, id, 1, limit, 1, 0);
});

function changedCitation(changes: object) {
  return { ...final, content: [{ ...part, annotations: [{ ...citation, ...changes }] }] };
}

function changedSource(value: string) {
  return { ...search, action: { ...action, sources: [{ type: "url", url: value }] } };
}

const invalid: [string, Respond][] = [
  ["other domain", id => reply(id, changedSource("https://other.example/hours"))],
  ["extra path", id => reply(id, changedSource(url + "/more"))],
  ["redirect query", id => reply(id, changedSource(url + "?to=elsewhere"))],
  ["missing sources", id => reply(id, { ...search, action: { ...action, sources: [] } })],
  ["ambiguous query", id => reply(id, { ...search, action: { ...action, query: "different" } })],
  ["multiple queries", id => reply(id, { ...search, action: { ...action, queries: [question.text, question.text] } })],
  ["unsupported action", id => reply(id, { ...search, action: { type: "open_page", url } })],
  ["other citation", id => reply(id, search, changedCitation({ url: url + "/other" }))],
  ["invisible title", id => reply(id, search, changedCitation({ title: title + "\u200b" }))],
  ["wrong citation range", id => reply(id, search, changedCitation({ start_index: 0 }))],
  ["no citation", id => reply(id, search, { ...final, content: [{ ...part, annotations: [] }] })],
  ["two citations", id => reply(id, search, { ...final, content: [{ ...part, annotations: [citation, citation] }] })],
  ["hidden reference", id => reply(id, search, { ...final, content: [{ ...part, text: "See the library." }] })],
  ["commentary", id => reply(id, search, { ...final, phase: "commentary" })],
  ["extra tool", id => reply(id, { type: "function_call", name: "computer_write", arguments: "{}" })],
  ["missing search", id => reply(id, null)],
  ["incomplete call", id => reply(id, { ...search, status: "incomplete" })],
  ["missing completion", id => {
    const { created, done, terminal } = frames(id);
    return stream([created, ...done, terminal]);
  }],
  ["different call", id => {
    const { created, completed, done, terminal } = frames(id);
    return stream([created, { ...completed, item_id: "other" }, ...done, terminal]);
  }],
  ["different operation", () => reply("wrong")],
  ["different response", id => {
    const { created, completed, done, response, terminal } = frames(id);
    return stream([created, completed, ...done, { ...terminal, response: { ...response, id: "different" } }]);
  }],
  ["conflicting sources", id => {
    const { created, completed, done } = frames(id, changedSource(url + "/else"));
    return stream([created, completed, ...done, frames(id).terminal]);
  }],
  ["no terminal", id => {
    const { created, completed, done } = frames(id);
    return stream([created, completed, ...done]);
  }],
  ["duplicate terminal", id => {
    const { created, completed, done, terminal } = frames(id);
    return stream([created, completed, ...done, terminal, terminal]);
  }],
  ["refusal before final", id => {
    const { created, completed, done, terminal } = frames(id);
    return stream([created, completed, { type: "response.refusal.delta", delta: "PRIVATE" }, ...done, terminal]);
  }],
  ["redirect", () => new Response(null, { status: 307, headers: { location: "https://other.invalid" } })],
  ["unavailable", () => new Response("PRIVATE", { status: 503 })],
  ["no usage", id => reply(id, search, final, null)],
  ["inconsistent usage", id => reply(id, search, final, { ...usage, total_tokens: 14 })],
  ["input beyond token allowance", id => reply(id, search, final, { ...usage, input_tokens: 2049, total_tokens: 2052 })],
  ["output beyond token allowance", id => reply(id, search, final, { ...usage, output_tokens: 1025, total_tokens: 1037 })],
];

for (const [name, respond] of invalid) {
  test("invalid search evidence holds the charge without any delivery or retry: " + name, async t => {
    const f = setup(t, respond);
    const { home } = f.open();
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    const pending = home.inspect(id).pending!;
    assert.equal(home.retry(id, pending.decisionId), false);
    assert.equal(await home.drive(id), "waiting");
    f.check(home, id, 1, limit, 1, 0);
  });
}

test("searches and higher token evidence remain charged even if a conflicting terminal follows", async t => {
  for (const count of [1, 2]) {
    const f = setup(t, operation => {
      const high = { input_tokens: 2049, output_tokens: 1024, total_tokens: 3073 };
      const { created, completed, done, terminal, response } = frames(operation, search, final, high);
      const output = count === 1 ? response.output : [search, { ...search, id: "extra" }, final];
      const reported = { ...terminal, response: { ...response, output } };
      return stream([created, completed, ...done, reported, frames(operation).terminal]);
    });
    const { home } = f.open();
    const id = f.start(home);
    assert.equal(await home.drive(id), "waiting");
    await home.close();
    const again = f.open().home;
    assert.equal(await again.drive(id), "waiting");
    const spend = 3073 + count * fee;
    assert.equal(again.inspect(id).spend.pending[0]?.actualMicros, spend);
    f.check(again, id, 1, spend, 1, 0);
  }
});

test("host review can withhold a well-formed answer without losing the known price", async t => {
  const f = setup(t);
  f.host.review = () => false;
  const { home } = f.open();
  const id = f.start(home);
  assert.equal(await home.drive(id), "waiting");
  f.check(home, id, 1, price, 0, 0);
});
