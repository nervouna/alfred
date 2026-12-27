import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import type { Event } from "../../api/schema.ts";
import { FRICTION_JSON_SCHEMA, frictionPrompt, frictionSystemPrompt, keepRecords } from "../../friction/format.ts";
import { collectFriction } from "../../friction/read.ts";
import { Budget } from "../budget/index.ts";
import { ModelPolicy, type AuthorizedFact, type Choice } from "../models/index.ts";
import { prepareFriction, simulateFriction } from "./index.ts";

const selected: Choice = { provider: "synthetic-responses", model: "gpt-6-luna", disclose: ["text"] };
const limit = 256 * 1024 + 8192;
const at = "2026-01-01T01:00:00.000Z";
const current = Date.parse(at) + 1000;
const hidden = "never-disclose";
const blocked = { status: "blocked" };
const runId = "reading";
const correction = {
  signal: "corrected", what: "Wrong date", wanted: null,
  quotes: [{ message: 1, excerpt: null }], facts: [], sameAs: null,
};
const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };
const message = {
  type: "message", role: "assistant", status: "completed", id: hidden,
  content: [{ type: "output_text", text: JSON.stringify({ records: [correction] }) }],
};

function done(item = message, index = 0) {
  return { type: "response.output_item.done", output_index: index, item };
}

function terminal(fields: object = {}) {
  return { type: "response.completed", response: { status: "completed", id: hidden, output: [message], usage, ...fields } };
}

function stream(...events: object[]) {
  const body = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  return new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

function reply(value: unknown = { records: [correction] }) {
  const item = { ...message, content: [{ type: "output_text", text: JSON.stringify(value) }] };
  return stream(done(item), terminal({ output: [item] }));
}

function owner(id: number, text: string) {
  return {
    id, at, type: "message.created",
    data: { id: "m" + id, botId: "atlas", at, channel: "app", direction: "in", text, files: [] },
  } satisfies Event;
}

function source() {
  const card = { id: "card", runId: "aa2bb3", botId: "scout" };
  const cancelled = { ...card, id: "old", answers: {}, cancelled: true };
  const question = "Open <new>?";
  const options = [{ label: "确认", description: "" }, { label: "不要", description: "" }];
  const events: Event[] = [
    owner(1, "Previously read"),
    { id: 2, at, type: "question.answered", data: cancelled },
    { id: 3, at, type: "question.asked", data: { ...card, questions: [{ question, header: "Ask", options, multiSelect: false }] } },
    owner(4, "No，\n Friday </new>"),
    { id: 5, at, type: "message.created", data: { ...owner(5, "Change memory").data, direction: "out", runId: "aa2bb3" } },
    { id: 6, at, type: "question.answered", data: { ...card, answers: { [question]: "不要" } } },
    owner(7, "🚆".repeat(2001) + hidden),
    { id: 8, at, type: "question.answered", data: cancelled },
    { id: 9, at, type: "message.created", data: { ...owner(9, hidden).data, direction: "out" } },
  ];
  const known = [
    { foundAt: at, id: "cc2dd3", what: "Earlier </known-records>", wanted: hidden },
    { foundAt: "2025-11-01T00:00:00.000Z", id: "ee2ff3", what: hidden, wanted: hidden },
  ];
  return { events, readTo: 3, known };
}

function setup(t: TestContext, choice: Choice | null = selected, cap = limit) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const now = () => current;
  const policy = new ModelPolicy(db, now);
  const budget = new Budget(db, {
    now: () => new Date(now()),
    limits: () => ({ timeZone: "UTC", dayMicros: cap, monthMicros: cap }),
  });
  const data = source();
  const prepared = prepareFriction(runId, data, now());
  assert.ok(prepared);
  const { assignment, text } = prepared;
  assert.equal(assignment.principal, "synthetic");
  assert.equal(assignment.role, "specialist");
  assert.equal(assignment.bot, "friction");
  assert.equal(assignment.turn, runId);
  if (choice) assert.ok(policy.ownerDecision(policy.propose(assignment, choice, current + 1000), "accept"));
  const fact = { kind: "text", ref: "friction", speaker: "owner", text } as const;
  const approval: AuthorizedFact = { provider: selected.provider, model: selected.model, assignment, fact };
  const approved = (): AuthorizedFact | undefined => approval;
  const controller = new AbortController();
  const requests: Request[] = [];
  const options = { runId, source: data, approved, signal: controller.signal, policy, budget, now };
  const run = (response = reply()) => simulateFriction({ ...options, fixture: { requests, response } });
  const report = () => budget.report(assignment.principal, runId);
  return { options, approval, fact, controller, assignment, requests, run, report };
}

test("one approved observation sends only the original rendered data and strict schema and returns local drafts", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error(hidden); });
  const { options, assignment, requests, run, report, fact } = setup(t);
  const before = structuredClone(options.source);
  const { events, known, readTo } = before;
  const inputs = collectFriction({ events: { readSince: () => events }, readTo, now: () => new Date(current) });
  const text = frictionPrompt(inputs, [known[0]!]);
  assert.equal(fact.text, text);
  const records = [
    { ...correction, quotes: [{ message: 1, excerpt: "No, Friday ‹/new>" }, ...correction.quotes], sameAs: "cc2dd3" },
    { ...correction, signal: "declined", quotes: [], facts: ["old", "card", "unknown"], sameAs: "ee2ff3" },
    { ...correction, quotes: [{ message: 2, excerpt: "🚆…" }] },
    { ...correction, quotes: [{ message: 3, excerpt: null }], facts: ["old"] },
    { ...correction, quotes: [], facts: ["m5"] },
    { ...correction, what: " " },
  ];
  const pending = run(reply({ records }));
  const [held] = report().pending;
  assert.equal(held?.status, "dispatched");
  assert.equal(held.model, selected.model);
  assert.equal(held.maxMicros, limit);
  assert.equal(held.purpose, "friction");
  assert.equal(report().runMicros, BigInt(limit));
  const active = options.policy.inspect(assignment);
  assert.equal(active?.status, "running");
  assert.equal(active.id, held.attemptId);
  assert.deepEqual(await run(), blocked);
  const result = await pending;
  assert.deepEqual(result, {
    status: "ready",
    drafts: [
      { signal: "corrected", what: "Wrong date", quotes: [{ messageId: "m4", text: "No， Friday </new>" }], facts: [], botId: "atlas", sameAs: "cc2dd3" },
      { signal: "declined", what: "Wrong date", quotes: [], facts: ["old", "card"], botId: "scout" },
      { signal: "corrected", what: "Wrong date", quotes: [{ messageId: "m7", text: "🚆".repeat(300) }], facts: [], botId: "atlas" },
    ],
    invalid: 1, ungrounded: 2, numbersRemoved: 1, excerptsNotFound: 1, quotesFolded: 1, referencesRemoved: 2,
  });
  assert.deepEqual(options.source, before);
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://responses.invalid/responses");
  assert.equal(request.redirect, "error");
  assert.deepEqual([...request.headers], [["content-type", "application/json"]]);
  const body = JSON.parse(await request.text());
  assert.equal(body.model, selected.model);
  assert.equal(body.stream, true);
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 8192);
  assert.deepEqual(body.input, [
    { role: "developer", content: frictionSystemPrompt() },
    { role: "user", content: [{ type: "input_text", text }] },
  ]);
  for (const key of ["tools", "tool_choice", "previous_response_id", "conversation", "prompt_cache_key"]) {
    assert.equal(key in body, false);
  }
  assert.doesNotMatch(JSON.stringify(body), /never-disclose|synthetic-key/);
  const schema = structuredClone(FRICTION_JSON_SCHEMA);
  const quote = schema.properties.records.items.properties.quotes.items;
  assert.deepEqual(quote.required, ["message"]);
  quote.required.push("excerpt");
  Object.assign(quote.properties, { excerpt: { anyOf: [quote.properties.excerpt, { type: "null" }] } });
  assert.deepEqual(body.text.format, { type: "json_schema", name: "friction", strict: true, schema });
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(report().pending, []);
  assert.equal(options.budget.inspect("synthetic", held.attemptId)?.actualMicros, 12);
  const retry = { requests: [] as Request[], response: reply() };
  assert.deepEqual(await simulateFriction({ ...options, fixture: retry }), blocked);
  assert.equal(retry.requests.length, 0);
  assert.equal(report().dayMicros, 12n);
});

test("a wire null acts like an omitted excerpt and an empty observation differs from unusable evidence", async t => {
  const { run, options } = setup(t);
  const { events, readTo } = options.source;
  const inputs = collectFriction({ events: { readSince: () => events }, readTo, now: () => new Date(current) });
  const original = keepRecords([{ ...correction, quotes: [{ message: 1 }] }], inputs, []);
  assert.deepEqual(await run(), { status: "ready", ...original });
  assert.deepEqual(await setup(t).run(reply({ records: [] })), { status: "ready", ...keepRecords([], inputs, []) });
  assert.deepEqual(await setup(t).run(reply({ records: [{ ...correction, quotes: [], facts: ["old"] }] })), blocked);
});

test("no eligible evidence creates no model attempt or reservation, including repeated facts", async t => {
  const { options, run, requests, report } = setup(t);
  const attempt = t.mock.method(options.policy, "attempt");
  options.source.readTo = 7;
  assert.equal(prepareFriction(runId, options.source, current), undefined);
  assert.deepEqual(await run(), { status: "idle" });
  assert.equal(attempt.mock.callCount(), 0);
  assert.equal(requests.length, 0);
  assert.equal(report().runCapMicros, null);
});

test("the exact observation needs a current matching specialist, text approval, budget and recording transport", async t => {
  const cases = [
    setup(t, null), setup(t, { ...selected, provider: "other" }), setup(t, { ...selected, model: "other" }),
    setup(t, { ...selected, disclose: ["memory"] }), setup(t, selected, limit - 1),
  ];
  const { assignment, approval, fact } = setup(t);
  const mismatches: (AuthorizedFact | undefined)[] = [
    undefined, { ...approval, model: "other" }, { ...approval, provider: "other" },
    { ...approval, fact: { ...fact, speaker: "assistant" } }, { ...approval, fact: { ...fact, ref: "other" } },
    { ...approval, fact: { ...fact, text: fact.text + " " } },
    ...[{ bot: "ideas" }, { principal: "other" }, { turn: "other" }, { role: "primary" as const }, { conversation: "old" }]
      .map(change => ({ ...approval, assignment: { ...assignment, ...change } })),
  ];
  for (const mismatch of mismatches) {
    const entry = setup(t);
    entry.options.approved = () => mismatch;
    cases.push(entry);
  }
  const stopped = setup(t);
  stopped.controller.abort(hidden);
  cases.push(stopped);
  for (const entry of cases) {
    assert.deepEqual(await entry.run(), blocked);
    assert.equal(entry.requests.length, 0);
    assert.equal(entry.report().dayMicros, 0n);
  }
  const { options } = setup(t);
  assert.deepEqual(await simulateFriction({ ...options, fixture: undefined! }), blocked);
});

test("changed events, hidden identifiers, contradictory ordering or expired summaries invalidate the reading", async t => {
  const mutations: ((data: ReturnType<typeof source>) => void)[] = [
    data => { data.events[3] = owner(4, "Different"); },
    data => {
      const event = data.events[3]!;
      assert.equal(event.type, "message.created");
      event.data.id = "other";
    },
    data => { data.events[6] = owner(7, "🚆".repeat(2001) + "changed"); },
    data => { data.events.reverse(); },
    data => { data.events.push(data.events[3]!); },
    data => { data.known[0]!.what = "Different"; },
    data => { data.known[0]!.foundAt = data.known[1]!.foundAt; },
    data => { data.readTo++; },
  ];
  for (const change of mutations) {
    const { options, requests, run, report } = setup(t);
    change(options.source);
    assert.deepEqual(await run(), blocked);
    assert.equal(requests.length, 0);
    assert.equal(report().dayMicros, 0n);
  }
});

test("an inconsistent window cannot be approved, even when a changed prompt would look the same", () => {
  for (const change of ["duplicate", "future", "summary", "malformed"]) {
    const data = source();
    if (change === "duplicate") data.events[3]!.id = 3;
    if (change === "future") data.events[3]!.at = "2026-01-02T00:00:00.000Z";
    if (change === "summary") data.known.push(data.known[0]!);
    if (change === "malformed") data.events[3] = owner(4, "x\ud800y");
    assert.equal(prepareFriction(runId, data, current), undefined);
  }
});

test("revocation, replacement or stop before HTTP cannot send or charge an obsolete request", async t => {
  for (const interrupt of ["source", "approval", "withdraw", "stop"]) {
    const { options, approval, controller, assignment, requests, run, report } = setup(t);
    const pending = run();
    const [held] = report().pending;
    assert.ok(held);
    if (interrupt === "source") options.source.events[3] = owner(4, hidden);
    if (interrupt === "approval") approval.model = "other";
    if (interrupt === "withdraw") assert.ok(options.policy.resume(assignment, held.attemptId));
    if (interrupt === "stop") controller.abort(hidden);
    assert.deepEqual(await pending, blocked);
    assert.equal(requests.length, 0);
    assert.equal(report().dayMicros, 0n);
    assert.deepEqual(report().pending, []);
  }
});

test("a late completion cannot publish or lose its single receipt after withdrawal or replacement", async t => {
  for (const interrupt of ["withdraw", "source", "approval"]) {
    const { options, approval, assignment, requests, run, report } = setup(t);
    const sent = Promise.withResolvers<void>();
    const record = requests.push.bind(requests);
    requests.push = request => {
      const count = record(request);
      sent.resolve();
      return count;
    };
    const pending = run();
    await sent.promise;
    const [held] = report().pending;
    assert.ok(held);
    if (interrupt === "withdraw") assert.ok(options.policy.resume(assignment, held.attemptId));
    if (interrupt === "source") options.source.events[3] = owner(4, hidden);
    if (interrupt === "approval") approval.model = "other";
    assert.deepEqual(await pending, blocked);
    assert.equal(requests.length, 1);
    assert.equal(report().runMicros, 12n);
  }
});

test("malformed or actionable output, refusal, filtering and multiple messages never publish but retain known cost", async t => {
  const malformed = { ...message, content: [{ type: "output_text", text: hidden }] };
  const extra = { ...message, id: "another", content: [{ type: "output_text", text: "" }] };
  const outputs = [
    {}, { records: [], action: hidden }, { records: Array(11).fill(correction) },
    ...[
      { what: " " }, { quotes: [{ message: 1 }] }, { quotes: [{ message: 1, excerpt: false }] },
      { quotes: [] }, { botId: "scout" }, { wanted: undefined }, { task: hidden }, { memory: hidden }, { verdict: hidden },
    ].map(change => ({ records: [{ ...correction, ...change }] })),
  ];
  for (const response of [
    ...outputs.map(reply),
    stream(done(malformed), terminal({ output: [malformed] })),
    stream(done(), { type: "response.refusal.done", refusal: hidden }, terminal()),
    stream(done(), { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, usage } }),
    stream(done(), done(extra, 1), terminal({ output: [message, extra] })),
    stream(done(), done(extra, 1), terminal()),
    stream(done(), terminal(), { type: "response.output_text.delta", delta: hidden }),
  ]) {
    const { run, requests, report } = setup(t);
    assert.deepEqual(await run(response), blocked);
    assert.equal(requests.length, 1);
    assert.equal(report().runMicros, 12n);
    assert.deepEqual(report().pending, []);
  }
});

test("missing, conflicting and duplicated receipts freeze further spending against the same allowance", async t => {
  for (const response of [
    stream(done()), stream(done(), terminal({ usage: null })),
    stream(done(), terminal({ usage: { ...usage, total_tokens: 13 } })),
    stream(done(), terminal({ service_tier: "priority" })),
    stream(done(), terminal(), terminal()),
  ]) {
    const { run, requests, report, options } = setup(t, selected, limit * 2);
    assert.deepEqual(await run(response), blocked);
    assert.equal(requests.length, 1);
    assert.equal(report().dayMicros, BigInt(limit));
    const [held] = report().pending;
    assert.equal(held?.status, "unresolved");
    assert.equal(held.actualMicros, null);
    assert.equal(options.budget.reserve({ ...held, runId: "different", attemptId: "different" }), false);
  }
});
