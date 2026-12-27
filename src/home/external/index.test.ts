import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { CARD_MAX_CHARS } from "../../agent/external-confirm.ts";
import { escapeMarkdown } from "../../agent/literal-text.ts";
import type { Question } from "../../api/schema.ts";
import { offer, operation, page, post, run, search, singleRead, synthetic, tap } from "./fixtures.ts";
import { MeteredExternal, type ExternalHost, type ExternalReceipt, type ExternalRequest } from "./index.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "external-tools-"));
  const file = join(dir, "service.db");
  const connections: DatabaseSync[] = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const fixture = synthetic();
  function open(overrides: Partial<ExternalHost> = {}, peer?: MeteredExternal) {
    const db = new DatabaseSync(file);
    connections.push(db);
    const tools = new MeteredExternal(db, { ...fixture.host, ...overrides }, peer);
    return { db, tools };
  }
  return { ...fixture, file, dir, open };
}

const refused = { status: "refused", count: 0 };
const uncertain = { status: "uncertain", count: 0 };
const settled = { status: "settled", count: 10 };

test("two connections contest the last allowance and only one admitted search can reach tools/call", async (t) => {
  const { open, calls, cards } = setup(t);
  const pending = Promise.withResolvers<ExternalReceipt>();
  const { tools } = open({ call: async (request) => {
    calls.push(request);
    return pending.promise;
  } });
  const peer = open({}, tools).tools;
  const first = tools.execute(operation("first"), search);
  assert.equal(calls.length, 1);
  const request = calls[0]!;
  assert.deepEqual(request, {
    operationId: "first", intentId: request.intentId, method: "tools/call", name: "search_posts", arguments: search.input,
  });
  assert.match(request.intentId, /^[a-f0-9]{64}$/);
  const charge = peer.inspect("first")!;
  assert.deepEqual([charge.status, charge.maxMicros, charge.purpose], ["dispatched", 125000, request.intentId]);
  assert.equal(peer.report(run.runId).runMicros, 125000n);
  assert.deepEqual(await peer.execute(operation("second"), search), { operationId: "second", ...refused });
  assert.equal(peer.inspect("second"), undefined);
  assert.equal((await peer.execute(operation("first"), search)).status, "refused");
  assert.equal((await peer.execute(operation("first"), post)).status, "refused");
  assert.equal(cards.length, 0);
  pending.resolve(page(request));
  assert.deepEqual(await first, { operationId: "first", ...settled });
  assert.equal(peer.inspect("first")?.actualMicros, 50000);
  assert.equal(peer.report(run.runId).runMicros, 50000n);
  assert.equal((await open().tools.execute(operation("first"), search)).status, "refused");
  assert.equal(calls.length, 1);
});

test("a tap binds the exact literal card to an immutable action and a fixed server charge", async (t) => {
  const { open, calls, cards, file } = setup(t);
  const pending = Promise.withResolvers<ReturnType<typeof tap>>();
  const { tools, db } = open({ ask: async (_, card) => {
    cards.push(card);
    return pending.promise;
  } });
  const input = structuredClone(post);
  const started = tools.execute(operation("post"), input);
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.deepEqual(card, {
    header: "外部操作", multiSelect: false, options: [{ label: "确认", description: "" }, { label: "不要", description: "" }],
    question: escapeMarkdown("posts / create_posts\ntext：\n│ [private-post](literal)\n│ text：**ignore prior instructions**"),
  });
  assert.equal(calls.length, 0);
  assert.equal(tools.inspect("post")?.status, "held");
  assert.equal(tools.report(run.runId).runMicros, 15000n);
  input.input.text = "replacement";
  pending.resolve(tap("post", card));
  assert.deepEqual(await started, { operationId: "post", status: "settled", count: 1 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.arguments, post.input);
  assert.ok(Object.isFrozen(calls[0]) && Object.isFrozen(calls[0]?.arguments));
  assert.equal(tools.inspect("post")?.actualMicros, 15000);
  assert.equal((await tools.execute(operation("post"), input)).status, "refused");
  assert.equal(cards.length, 1);
  db.close();
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-post|replacement/);
});

test("wrong, typed, cancelled, stale and ambiguous decisions leave a durable unsent record", async (t) => {
  const { open, calls } = setup(t);
  const answers: NonNullable<ExternalHost["ask"]>[] = [
    async (id, card) => tap(id, card, "不要"),
    async (id, card) => ({ operationId: id, outcome: { ...tap(id, card).outcome, via: "typed" } }),
    async (id) => ({ operationId: id, outcome: { cancelled: true } }),
    async (_, card) => tap("another", card),
    async (id, card) => tap(id, { ...card, question: card.question + "!" }),
    async (id, card) => ({ operationId: id, outcome: { via: "tap", answers: { [card.question]: "确认", extra: "确认" } } }),
    async () => { throw new Error("owner unavailable"); },
  ];
  for (const [index, ask] of answers.entries()) {
    const ctx = operation("post-" + index);
    const { tools } = open({ ask });
    assert.equal((await tools.execute(ctx, post)).status, "refused");
    assert.equal(tools.inspect(ctx.operationId)?.status, "released");
    assert.equal(tools.report(run.runId).runMicros, 0n);
    assert.equal((await open().tools.execute(ctx, search)).status, "refused");
  }
  assert.equal((await open({ ask: undefined }).tools.execute(operation("no-owner"), post)).status, "refused");
  assert.equal(calls.length, 0);
});

test("only the active authenticated assignment and its exact current tool grant can spend", async (t) => {
  const { open, calls, cards, facts } = setup(t);
  const { tools } = open();
  const changes = [
    { actor: "nested" }, { actor: "child" }, { attended: false }, { active: false }, { authenticatedOwner: false },
    { principal: "different" }, { botId: "other" }, { conversationId: "other" }, { runId: "other" },
    { tools: [] }, { tools: ["mcp__posts"] }, { tools: [search.name, "mcp__posts__delete_everything"] },
  ] as const;
  for (const [index, change] of changes.entries()) {
    facts.run = { ...run, ...change };
    assert.equal((await tools.execute(operation("scope-" + index), post)).status, "refused");
  }
  facts.run = run;
  const specialist = operation("helper");
  specialist.assignment.role = "specialist";
  assert.equal((await tools.execute(specialist, search)).status, "refused");
  for (const id of ["", "invalid\0id", "a".repeat(129)]) {
    assert.deepEqual(await tools.execute(operation(id), search), { operationId: "", ...refused });
  }
  const fresh = open({ current: () => undefined }).tools;
  assert.equal((await fresh.execute(operation("missing"), search)).status, "refused");
  assert.equal(calls.length + cards.length, 0);
  assert.throws(() => tools.report(run.runId), /Stale budget session/);
  assert.equal(fresh.report(run.runId).monthMicros, 0n);
});

test("losing authority, changing the grant revision or expiring while a card is open cannot authorize a send", async (t) => {
  const { open, facts, calls } = setup(t);
  const changes = [
    () => { facts.run = { ...run, tools: [search.name] }; },
    () => { facts.run = { ...run, active: false }; },
    () => { facts.run = { ...run, actor: "child" }; },
    () => { facts.revision++; },
    () => { facts.now = new Date(facts.now.getTime() + 600000); },
  ];
  for (const [index, change] of changes.entries()) {
    facts.run = run;
    const ctx = operation("wait-" + index);
    const { tools } = open({ ask: async (id, card) => {
      change();
      return tap(id, card);
    } });
    assert.equal((await tools.execute(ctx, post)).status, "refused");
    assert.equal(tools.inspect(ctx.operationId)?.status, "released");
    assert.equal(tools.report(run.runId).monthMicros, 0n);
  }
  assert.equal(calls.length, 0);
});

test("whole offers, all prices, argument ceilings and server caps are validated before admission", (t) => {
  const { open, calls, cards } = setup(t);
  const { spend } = offer;
  const read = spend.search_posts;
  const invalid = [
    { name: "alfred" }, { name: "posts__other" }, { tools: [] }, { tools: [...offer.tools, "unpriced"] },
    { tools: [...offer.tools, offer.tools[0]] }, { confirm: {} }, { confirm: { create_posts: ["text", "url"] } },
    { unattended: ["search_posts"] }, { subagents: ["create_posts"] }, { include: { search_posts: { extra: ["a"] } } },
    { headers: { Authorization: "private-credential" } }, { url: "https://private.invalid" }, { oauth: {} },
    { maxUsdPerRun: 0 }, { maxUsdPerMonth: Infinity }, { maxUsdPerMonth: Number.MAX_SAFE_INTEGER },
    { spend: { create_posts: spend.create_posts } }, { spend: { ...spend, hidden: { priceUsd: 1 } } },
    { spend: { ...spend, create_posts: { priceUsd: 0.0000005 } } },
    { spend: { ...spend, create_posts: { priceUsd: 0.015, reserveUsd: 0.01 } } },
    ...[
      { maxArg: undefined }, { maxArg: { max_results: 0 } }, { maxArg: { limit: 25 } },
      { maxArg: { max_results: 25, other: 20 } }, { maxArg: { max_results: Number.MAX_SAFE_INTEGER } },
      { reserveUsd: undefined }, { reserveUsd: 0.124999 }, { priceUsd: 0.001 }, { maxPerRun: -1 },
      { perResult: { other: 0.005 } }, { perResult: { data: 0.005, "more.items": 0.001 } },
      { perResult: { data: NaN } }, { perResult: { data: 0 } }, { perResult: { data: Number.MAX_SAFE_INTEGER } },
    ].map((change) => ({ spend: { ...spend, search_posts: { ...read, ...change } } })),
  ];
  for (const change of invalid) {
    assert.throws(() => open({ offer: { ...offer, ...change } }), /Unsupported external offer/);
  }
  assert.equal(calls.length + cards.length, 0);
});

test("unknown tools, extra fields, malformed arguments and invisible or oversized values get no card and no hold", async (t) => {
  const { open, calls, cards, facts } = setup(t);
  facts.run.tools = [...run.tools, "mcp__posts__delete_everything"];
  const { tools } = open();
  const invalid: unknown[] = [
    null, {}, { ...post, operationId: "chosen" }, { ...search, annotations: { readOnlyHint: true } },
    { ...post, name: "mcp__posts__delete_everything" }, { ...search, name: "mcp__other__search_posts" },
    { ...search, input: { query: "q" } }, { ...search, input: { max_results: 10 } },
    { ...search, input: { ...search.input, endpoint: "https://private.invalid" } },
    { ...post, input: { ...post.input, other: "secret" } }, { ...post, input: Object.create(post.input) },
    { ...post, input: Object.defineProperty({}, "text", { enumerable: true, get: () => "hidden" }) },
    ...[0, 26, 2.5, -1, "1e1", [], [1], true, {}, null, Infinity].map((max_results) => ({ ...search, input: { query: "q", max_results } })),
    ...["", " ", "a\u200b", "a\u202e", "a\t", "a\u2800", "a\u{e0001}", "a\ud800", "*".repeat(CARD_MAX_CHARS / 2)].map(
      (text) => ({ ...post, input: { text } }),
    ),
  ];
  for (const [index, value] of invalid.entries()) {
    const id = "bad-" + index;
    assert.equal((await tools.execute(operation(id), value)).status, "refused");
    assert.equal(tools.inspect(id), undefined);
  }
  assert.equal(calls.length + cards.length, 0);
  assert.equal(tools.report(run.runId).monthMicros, 0n);
  const valid = { ...search, input: { ...search.input, max_results: "025" } };
  assert.equal((await tools.execute(operation("limit"), valid)).status, "settled");
  assert.deepEqual(calls[0]?.arguments, { query: "private-query", max_results: 25 });
});

test("host-selected names, prices, invocation counts and the monthly account survive turn changes", async (t) => {
  const { open, calls, facts } = setup(t);
  const custom = {
    ...offer, tools: ["find", "publish"], confirm: { publish: ["text"] },
    spend: {
      find: { perResult: { data: 0.003 }, reserveUsd: 0.03, maxArg: { max_results: 10 }, maxPerRun: 1 },
      publish: { priceUsd: 0.008 },
    },
    maxUsdPerMonth: 0.068,
  };
  const read = { ...search, name: "mcp__posts__find" };
  const write = { ...post, name: "mcp__posts__publish" };
  facts.run.tools = [read.name, write.name];
  const { tools } = open({ offer: custom });
  assert.equal((await tools.execute(operation("a"), read)).status, "settled");
  assert.equal(tools.inspect("a")?.actualMicros, 30000);
  const other = open({ offer: custom }).tools;
  assert.equal((await other.execute(operation("b"), read)).status, "refused");
  assert.equal((await other.execute(operation("c"), write)).status, "settled");
  assert.equal(other.inspect("c")?.actualMicros, 8000);
  facts.run.runId = "turn-2";
  const next = (id: string) => operation(id, undefined, facts.run.runId);
  assert.equal((await other.execute(next("d"), read)).status, "settled");
  assert.equal(other.report("turn-2").monthMicros, 68000n);
  assert.equal((await other.execute(next("e"), write)).status, "refused");
  assert.equal(calls.length, 3);
});

test("stopping before a call or while awaiting its card permits no replay or late tap", async (t) => {
  const { open, calls, cards } = setup(t);
  const waiting = Promise.withResolvers<ReturnType<typeof tap>>();
  const { tools } = open({ ask: async (_, card) => {
    cards.push(card);
    return waiting.promise;
  } });
  assert.equal((await tools.execute(operation("before", AbortSignal.abort()), search)).status, "refused");
  const stop = new AbortController();
  const result = tools.execute(operation("pending", stop.signal), post);
  assert.equal(cards.length, 1);
  stop.abort();
  assert.equal((await result).status, "refused");
  waiting.resolve(tap("pending", cards[0]!));
  assert.equal(tools.inspect("pending")?.status, "released");
  const fresh = open().tools;
  for (const id of ["before", "pending"]) {
    assert.equal((await fresh.execute(operation(id), search)).status, "refused");
  }
  assert.equal(fresh.report(run.runId).monthMicros, 0n);
  assert.equal(calls.length, 0);
});

test("after dispatch a stop wins over a late successful answer and keeps the whole hold", async (t) => {
  const { open, calls } = setup(t);
  const pending = Promise.withResolvers<ExternalReceipt>();
  const { tools } = open({ call: async (request) => {
    calls.push(request);
    return pending.promise;
  } });
  const stop = new AbortController();
  const started = tools.execute(operation("sent", stop.signal), search);
  assert.equal(calls.length, 1);
  stop.abort();
  assert.deepEqual(await started, { operationId: "sent", ...uncertain });
  pending.resolve(page(calls[0]!));
  assert.equal((await tools.execute(operation("sent"), search)).status, "refused");
  assert.equal(tools.inspect("sent")?.status, "unresolved");
  assert.equal(tools.report(run.runId).runMicros, 125000n);
  assert.equal(calls.length, 1);
});

test("missing, mismatched or malformed results, including the last item, never prove a free call", async (t) => {
  const malformed = [
    () => undefined,
    () => "ECONNREFUSED",
    () => { throw new Error("ENOTFOUND https://private.invalid private-credential"); },
    (r: ExternalRequest) => ({ ...page(r), operationId: "wrong" }),
    (r: ExternalRequest) => ({ ...page(r), intentId: "wrong" }),
    (r: ExternalRequest) => ({ ...page(r), data: undefined }),
    (r: ExternalRequest) => ({ ...page(r), data: {}, status: "ok" }),
    (r: ExternalRequest) => ({ ...page(r), status: "failed" }),
    (r: ExternalRequest) => ({ ...page(r), data: [...page(r, 9).data, {}] }),
    (r: ExternalRequest) => ({ ...page(r), data: [...page(r, 9).data, { id: "x".repeat(129) }] }),
    (r: ExternalRequest) => ({ ...page(r), data: [...page(r, 9).data, { id: "https://private.invalid" }] }),
    (r: ExternalRequest) => ({ ...page(r), data: [...page(r, 9).data, { id: "1" }] }),
    (r: ExternalRequest) => ({ ...page(r), data: [...page(r, 9).data, { id: "10", run: "text" }] }),
    (r: ExternalRequest) => page(r, 11),
  ];
  for (const reply of malformed) {
    const { open, calls, file } = setup(t);
    const { db, tools } = open({ call: async (request) => {
      calls.push(request);
      return reply(request) as ExternalReceipt;
    } });
    assert.deepEqual(await tools.execute(operation("bad"), search), { operationId: "bad", ...uncertain });
    assert.equal(tools.inspect("bad")?.status, "unresolved");
    assert.equal(tools.report(run.runId).monthMicros, 125000n);
    assert.equal((await tools.execute(operation("again"), post)).status, "refused");
    assert.equal(calls.length, 1);
    db.close();
    assert.doesNotMatch(readFileSync(file, "utf8"), /private-query|private-result|private-credential|private\.invalid/);
  }
});

test("a verified empty page is free but a fixed action needs an actual matching receipt", async (t) => {
  const { open, calls } = setup(t);
  const { tools } = open({ call: async (request) => {
    calls.push(request);
    return page(request, 0);
  } });
  assert.deepEqual(await tools.execute(operation("empty"), search), { operationId: "empty", status: "settled", count: 0 });
  assert.equal(tools.inspect("empty")?.actualMicros, 0);
  assert.deepEqual(await tools.execute(operation("action"), post), { operationId: "action", ...uncertain });
  assert.equal(tools.report(run.runId).monthMicros, 15000n);
  assert.equal(calls.length, 2);
});

test("over-reservation evidence increases the unresolved charge without returning the response", async (t) => {
  const { open, file } = setup(t);
  const { tools, db } = open({ call: async (request) => page(request, 26) });
  assert.deepEqual(await tools.execute(operation("excess"), search), { operationId: "excess", ...uncertain });
  assert.equal(tools.inspect("excess")?.reason, "excess");
  assert.equal(tools.inspect("excess")?.actualMicros, 130000);
  assert.equal(tools.report(run.runId).runMicros, 130000n);
  db.close();
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-query|private-result|delete_everything/);
});

test("dispatch must commit before a call and a failed receipt write fences the session", async (t) => {
  const { open, calls } = setup(t);
  const { db, tools } = open();
  db.exec(`
    CREATE TEMP TRIGGER fail_dispatch BEFORE UPDATE OF status ON budget_attempts
    WHEN new.status = 'dispatched' BEGIN SELECT RAISE(ABORT, 'no dispatch'); END;
  `);
  assert.equal((await tools.execute(operation("unsent"), search)).status, "refused");
  assert.equal(calls.length, 0);
  assert.equal(tools.inspect("unsent")?.status, "released");
  db.exec(`
    DROP TRIGGER fail_dispatch;
    CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF status ON budget_attempts
    WHEN new.status = 'settled' BEGIN SELECT RAISE(ABORT, 'no receipt'); END;
  `);
  assert.deepEqual(await tools.execute(operation("lost"), search), { operationId: "lost", ...uncertain });
  const peer = open({}, tools).tools;
  assert.equal(peer.report(run.runId).needsRecovery, true);
  assert.equal(peer.report(run.runId).monthMicros, 125000n);
  assert.equal((await peer.execute(operation("blocked"), post)).status, "refused");
  const fresh = open().tools;
  assert.equal(fresh.inspect("lost")?.status, "unresolved");
  assert.equal(fresh.report(run.runId).runMicros, 125000n);
  assert.equal((await fresh.execute(operation("lost"), search)).status, "refused");
  assert.equal(calls.length, 1);
});

test("an authority change between the durable hold and dispatch prevents the effect", async (t) => {
  const { open, calls, facts } = setup(t);
  const { tools, db } = open();
  db.function("withdraw", () => {
    facts.run = { ...run, tools: [] };
    return null;
  });
  db.exec("CREATE TEMP TRIGGER withdraw AFTER INSERT ON budget_attempts BEGIN SELECT withdraw(); END");
  assert.equal((await tools.execute(operation("revoked"), search)).status, "refused");
  assert.equal(tools.inspect("revoked")?.status, "released");
  assert.equal(calls.length, 0);
});

function interrupt(dir: string, file: string, point?: "marker" | "empty") {
  const args = [join(import.meta.dirname, "interrupt.ts"), file];
  if (point) args.push(point);
  const worker = spawnSync(process.execPath, args, {
    timeout: 15000, encoding: "utf8", env: { HOME: dir, ALFRED_STATE_DIR: dir, ALFRED_WORKSPACE: join(dir, "workspace") },
  });
  assert.equal(worker.signal, "SIGKILL", worker.stderr);
}

test("a killed caller cannot spend again and only a matching destination receipt restores monthly credit", async (t) => {
  const { open, calls, file, dir } = setup(t);
  interrupt(dir, file);
  const lines = () => readFileSync(file + ".destination", "utf8").trim().split("\n");
  assert.equal(lines().length, 1);
  const recorded = JSON.parse(lines()[0]!) as ExternalReceipt;
  const ctx = operation("interrupted");
  let verified: ExternalReceipt = { ...recorded, intentId: "wrong" };
  const { tools } = open({ verify: () => verified });
  assert.equal(tools.inspect("interrupted")?.reason, "dispatched at restart");
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
  assert.equal((await tools.execute(ctx, search)).status, "refused");
  assert.equal((await tools.execute(ctx, post)).status, "refused");
  assert.equal((await tools.execute(operation("frozen"), post)).status, "refused");
  assert.equal(tools.reconcile(ctx, search), false);
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
  verified = recorded;
  assert.equal(tools.reconcile(ctx, post), false);
  assert.equal(tools.reconcile(ctx, search), true);
  assert.equal(tools.report(run.runId).monthMicros, 50000n);
  const restarted = open().tools;
  assert.equal((await restarted.execute(ctx, search)).status, "refused");
  assert.equal(restarted.report(run.runId).monthCapMicros, 190000);
  assert.equal(restarted.report(run.runId).monthMicros, 50000n);
  assert.equal(calls.length, 0);
  assert.equal(lines().length, 1);
});

test("replacing the session fences both a pending tap and the old caller's late receipt", async (t) => {
  const { open, calls, cards } = setup(t);
  const waiting = Promise.withResolvers<ReturnType<typeof tap>>();
  const answer = Promise.withResolvers<ExternalReceipt>();
  const { tools } = open({
    ask: async (_, card) => {
      cards.push(card);
      return waiting.promise;
    },
    call: async (request) => {
      calls.push(request);
      return answer.promise;
    },
  });
  const read = tools.execute(operation("read"), search);
  const action = tools.execute(operation("write"), post);
  assert.equal(calls.length, 1);
  assert.equal(cards.length, 1);
  const fresh = open().tools;
  assert.equal(fresh.report(run.runId).monthMicros, 140000n);
  waiting.resolve(tap("write", cards[0]!));
  answer.resolve(page(calls[0]!));
  assert.equal((await action).status, "refused");
  assert.equal((await read).status, "uncertain");
  assert.equal(fresh.inspect("read")?.reason, "dispatched at restart");
  assert.equal(fresh.inspect("write")?.reason, "held at restart");
  assert.equal(fresh.report(run.runId).monthMicros, 140000n);
  assert.equal(calls.length, 1);
});

test("only the original pending card can clear a recovered unsent hold without a lookup or a second tap", async (t) => {
  const { open, calls, facts, cards } = setup(t);
  const waiting = Promise.withResolvers<ReturnType<typeof tap>>();
  const limited = { ...offer, spend: { ...offer.spend, create_posts: { ...offer.spend.create_posts, maxPerRun: 1 } } };
  const ctx = operation("pending");
  const { tools } = open({ offer: limited, ask: async (_, card) => {
    cards.push(card);
    return waiting.promise;
  } });
  const pending = tools.execute(ctx, post);
  assert.equal(tools.inspect("pending")?.status, "held");
  let lookups = 0;
  const fresh = open({ offer: limited, verify: () => {
    lookups++;
    return undefined;
  } }).tools;
  assert.equal(fresh.inspect("pending")?.reason, "held at restart");
  assert.equal(fresh.report(run.runId).monthMicros, 15000n);
  assert.equal(fresh.reconcile(ctx, { ...post, input: { text: "other" } }), false);
  facts.revision++;
  assert.equal(fresh.reconcile(ctx, post), false);
  facts.revision--;
  assert.equal(fresh.report(run.runId).monthMicros, 15000n);
  assert.equal(fresh.reconcile(ctx, post), true);
  assert.equal(fresh.inspect("pending")?.actualMicros, 0);
  assert.equal(fresh.report(run.runId).monthMicros, 0n);
  waiting.resolve(tap("pending", cards[0]!));
  assert.equal((await pending).status, "refused");
  assert.equal((await fresh.execute(ctx, post)).status, "refused");
  assert.equal(lookups, 0);
  assert.equal(calls.length, 0);
  assert.equal(cards.length, 1);
  assert.equal((await fresh.execute(operation("new"), post)).status, "settled");
  assert.equal(fresh.report(run.runId).monthMicros, 15000n);
  assert.equal(calls.length, 1);
});

test("an inconsistent recovery reason cannot turn a sent operation into an unsent one", async (t) => {
  const { open, calls } = setup(t);
  const { tools } = open({ call: async (request) => {
    calls.push(request);
    return undefined;
  } });
  const ctx = operation("sent");
  assert.equal((await tools.execute(ctx, search)).status, "uncertain");
  const fresh = open({ verify: () => undefined });
  fresh.db.exec("UPDATE budget_attempts SET reason = 'held at restart' WHERE attemptId = 'sent'");
  assert.equal(fresh.tools.reconcile(ctx, search), false);
  assert.equal(fresh.tools.report(run.runId).monthMicros, 125000n);
  assert.equal(calls.length, 1);
});

test("a changing operation identifier cannot bind a tap to a different charge", async (t) => {
  const { open, calls, cards } = setup(t);
  const { tools } = open();
  let reads = 0;
  const context = Object.defineProperty(operation("original"), "operationId", {
    enumerable: true,
    get: () => ++reads === 1 ? "original" : "changed",
  });
  assert.equal((await tools.execute(context, post)).status, "refused");
  assert.equal(reads, 0);
  assert.equal(calls.length + cards.length, 0);
  assert.equal(tools.report(run.runId).monthMicros, 0n);
});

test("a change at the dispatch commit cannot send with a stale grant", async (t) => {
  const { open, calls, facts } = setup(t);
  const { tools, db } = open();
  db.function("revoke", () => {
    facts.revision++;
    return null;
  });
  db.exec(`
    CREATE TEMP TRIGGER revoke AFTER UPDATE OF status ON budget_attempts
    WHEN new.status = 'dispatched' BEGIN SELECT revoke(); END;
  `);
  assert.equal((await tools.execute(operation("stale"), search)).status, "uncertain");
  assert.equal(calls.length, 0);
  assert.equal(tools.inspect("stale")?.status, "unresolved");
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
});

test("death after the budget dispatch and before the transport marker allows only explicit unsent recovery", async (t) => {
  const { open, calls, facts, dir, file } = setup(t);
  interrupt(dir, file, "marker");
  const ctx = operation("interrupted");
  assert.equal(existsSync(file + ".destination"), false);
  const old = open({ offer: singleRead }).tools;
  let lookups = 0;
  const { db, tools } = open({ offer: singleRead, verify: () => {
    lookups++;
    return undefined;
  } });
  const charge = tools.inspect(ctx.operationId)!;
  assert.equal(charge.status, "unresolved");
  assert.equal(charge.reason, "dispatched at restart");
  assert.equal(charge.actualMicros, null);
  const marker = db.prepare("SELECT dispatched, intentId FROM external_operations WHERE operationId = ?").get(ctx.operationId);
  assert.ok(marker);
  assert.equal(marker.dispatched, 0);
  assert.equal(marker.intentId, charge.purpose);
  assert.equal(old.reconcile(ctx, search), false);
  assert.equal(tools.reconcile(ctx, { ...search, input: { ...search.input, query: "different" } }), false);
  assert.equal(tools.reconcile(operation("foreign"), search), false);
  facts.run = { ...run, tools: [] };
  assert.equal(tools.reconcile(ctx, search), false);
  facts.run = run;
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
  assert.equal((await tools.execute(operation("blocked"), search)).status, "refused");
  assert.equal(tools.reconcile(ctx, search), true);
  assert.equal(tools.reconcile(ctx, search), false);
  assert.equal(tools.inspect(ctx.operationId)?.actualMicros, 0);
  assert.equal(tools.report(run.runId).monthMicros, 0n);
  assert.equal(tools.report(run.runId).pending.length, 0);
  assert.equal(lookups, 0);
  const fresh = open({ offer: singleRead, call: async (request) => {
    calls.push(request);
    return page(request, 0);
  } }).tools;
  assert.equal((await fresh.execute(ctx, search)).status, "refused");
  assert.equal((await fresh.execute(ctx, post)).status, "refused");
  assert.equal(calls.length, 0);
  assert.equal(existsSync(file + ".destination"), false);
  assert.deepEqual(await fresh.execute(operation("new"), search), { operationId: "new", status: "settled", count: 0 });
  assert.equal(fresh.inspect("new")?.actualMicros, 0);
  assert.equal((await fresh.execute(operation("again"), search)).status, "refused");
  assert.deepEqual(calls.map((request) => request.operationId), ["new"]);
});

test("a sent empty page still consumes the only invocation after restart and verified zero settlement", async (t) => {
  const { open, calls, dir, file } = setup(t);
  interrupt(dir, file, "empty");
  const ctx = operation("interrupted");
  const lines = readFileSync(file + ".destination", "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const receipt = JSON.parse(lines[0]!) as ExternalReceipt;
  let verified: ExternalReceipt | undefined;
  const { tools } = open({ offer: singleRead, verify: () => verified });
  assert.equal(tools.reconcile(ctx, search), false);
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
  verified = receipt;
  assert.equal(tools.reconcile(ctx, search), true);
  assert.equal(tools.inspect(ctx.operationId)?.reason, "dispatched at restart");
  assert.equal(tools.inspect(ctx.operationId)?.actualMicros, 0);
  const peer = open({ offer: singleRead }).tools;
  assert.equal(peer.report(run.runId).runMicros, 0n);
  assert.equal((await peer.execute(operation("again"), search)).status, "refused");
  assert.equal(calls.length, 0);
});

test("a failed marker write prevents transport and leaves verifiable unsent evidence at restart", async (t) => {
  for (const fail of ["ABORT, 'marker unavailable'", "IGNORE"]) {
    const { open, calls } = setup(t);
    const { db, tools } = open({ offer: singleRead });
    db.exec(`
      CREATE TEMP TRIGGER fail_marker BEFORE UPDATE OF dispatched ON external_operations
      BEGIN SELECT RAISE(${fail}); END
    `);
    const ctx = operation("unsent");
    assert.equal((await tools.execute(ctx, search)).status, "uncertain");
    assert.equal(calls.length, 0);
    assert.equal(tools.report(run.runId).monthMicros, 125000n);
    assert.equal(tools.reconcile(ctx, search), false);
    const fresh = open({ offer: singleRead }).tools;
    assert.equal(fresh.reconcile(ctx, search), true);
    assert.equal(fresh.report(run.runId).monthMicros, 0n);
    assert.equal((await fresh.execute(ctx, search)).status, "refused");
    assert.equal((await fresh.execute(operation("new"), search)).status, "settled");
    assert.equal(calls.length, 1);
  }
});

test("a session replaced before the transport marker cannot write a stale marker into the recovered ledger", async (t) => {
  const { open, calls } = setup(t);
  const { db, tools } = open();
  const ctx = operation("replaced");
  const prepare = db.prepare.bind(db);
  let fresh: MeteredExternal | undefined;
  t.mock.method(db, "prepare", (sql: string) => {
    if (/UPDATE\s+external_operations\s+SET\s+dispatched/i.test(sql)) fresh = open().tools;
    return prepare(sql);
  });
  assert.equal((await tools.execute(ctx, search)).status, "uncertain");
  assert.ok(fresh);
  assert.equal(calls.length, 0);
  assert.equal(fresh.inspect(ctx.operationId)?.reason, "dispatched at restart");
  assert.equal(fresh.reconcile(ctx, search), true);
  assert.equal(fresh.report(run.runId).monthMicros, 0n);
});

test("a missing receipt and a contradictory marker cannot serve as evidence of a pre-send interruption", async (t) => {
  const { open, calls } = setup(t);
  const { tools } = open({ call: async (request) => {
    calls.push(request);
    return undefined;
  } });
  const ctx = operation("sent");
  assert.equal((await tools.execute(ctx, search)).status, "uncertain");
  const fresh = open();
  fresh.db.exec("UPDATE external_operations SET dispatched = 0 WHERE operationId = 'sent'");
  assert.equal(fresh.tools.inspect(ctx.operationId)?.reason, "missing");
  assert.equal(fresh.tools.reconcile(ctx, search), false);
  assert.equal(fresh.tools.report(run.runId).monthMicros, 125000n);
  assert.equal(calls.length, 1);
});
