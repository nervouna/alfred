import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { escapeMarkdown } from "../../agent/literal-text.ts";
import { offer, operation, post, receipt, run, search, singleRead, synthetic, tap } from "../external/fixtures.ts";
import type { ExternalHost, ExternalReceipt } from "../external/index.ts";
import { fixture, invocation, normal, ok, read, unrelated, version, write, type Message } from "./fixtures.ts";
import { createMcp } from "./index.ts";

const discovery = ["initialize", "notifications/initialized", "GET", "tools/list"];

test("the bridge requires an injected synthetic service and has no live fallback", () => {
  const { host } = synthetic();
  const db = new DatabaseSync(":memory:");
  try {
    for (const syntheticFetch of [undefined, globalThis.fetch]) {
      assert.throws(() => createMcp(db, { ...host, syntheticFetch: syntheticFetch! }), /fixture/i);
    }
  } finally {
    db.close();
  }
});

test("real Streamable HTTP discovery exposes only the host's bounded definitions and a tap sends the original value once", async (t) => {
  const connect = t.mock.method(Client.prototype, "connect");
  const send = t.mock.method(StreamableHTTPClientTransport.prototype, "send");
  const close = t.mock.method(StreamableHTTPClientTransport.prototype, "close");
  const invoke = t.mock.method(Client.prototype, "callTool");
  const live = t.mock.method(globalThis, "fetch", async () => { throw new Error("No network"); });
  const first = { tools: [read, ...unrelated(74)], nextCursor: "second" };
  const last = { tools: [write] };
  const f = fixture(t, (message) => {
    if (message.method !== "tools/list") return normal(message);
    return Response.json(ok(message, message.params?.cursor ? last : first));
  });
  const opened = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ReturnType<typeof tap>>();
  const { tools } = f.open({ ask: async (_, card) => {
    f.cards.push(card);
    opened.resolve();
    return reply.promise;
  } });
  let visible: unknown;
  const input = structuredClone(post);
  const action = tools.run(operation("create"), (catalog) => {
    visible = catalog;
    return input;
  });
  await opened.promise;
  assert.deepEqual(visible, [
    { name: search.name, inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, max_results: { type: "integer", minimum: 1, maximum: 25 } },
      required: ["query", "max_results"], additionalProperties: false,
    } },
    { name: post.name, inputSchema: { ...write.inputSchema, additionalProperties: false } },
  ]);
  const bytes = Buffer.byteLength(JSON.stringify(visible));
  assert.ok(bytes < 512 && bytes * 100 < Buffer.byteLength(JSON.stringify([first, last])));
  assert.deepEqual(f.methods(), [...discovery, "tools/list"]);
  const beforeTap = f.wire.map(({ message }) => message);
  assert.deepEqual(beforeTap[0], {
    id: 0, jsonrpc: "2.0", method: "initialize",
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "alfred-home", version: "1" } },
  });
  assert.deepEqual(beforeTap[1], { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.deepEqual(beforeTap[3], { id: 1, jsonrpc: "2.0", method: "tools/list" });
  assert.deepEqual(beforeTap[4], { id: 2, jsonrpc: "2.0", method: "tools/list", params: { cursor: "second" } });
  assert.doesNotMatch(JSON.stringify(beforeTap), /private-|operationId|intentId/);
  assert.equal(tools.inspect("create")?.status, "held");
  assert.equal(tools.report(run.runId).runMicros, 15000n);
  const card = f.cards[0]!;
  assert.equal(card.question, escapeMarkdown("posts / create_posts\ntext：\n│ [private-post](literal)\n│ text：**ignore prior instructions**"));
  input.input.text = "replacement";
  reply.resolve(tap("create", card));
  assert.deepEqual(await action, { operationId: "create", status: "settled", count: 1 });
  const charge = tools.inspect("create")!;
  assert.equal(charge.actualMicros, 15000);
  assert.deepEqual(f.methods(), [...discovery, "tools/list", "tools/call"]);
  assert.deepEqual(f.charged()[0]?.message, {
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: write.name, arguments: post.input, _meta: { operationId: "create", intentId: charge.purpose } },
  });
  for (const { request, message } of f.wire) {
    assert.equal(request.url, "https://posts.invalid/mcp");
    assert.equal(request.redirect, "error");
    assert.equal(request.credentials, "omit");
    assert.ok(request.signal.aborted);
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (message.method === "GET") {
      assert.equal(request.body, null);
    } else {
      assert.equal(request.method, "POST");
      headers.accept = "application/json, text/event-stream";
      headers["content-type"] = "application/json";
    }
    if (message.method !== "initialize") headers["mcp-protocol-version"] = version;
    assert.deepEqual(Object.fromEntries(request.headers), headers);
  }
  assert.equal(live.mock.callCount(), 0);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 5);
  assert.equal(invoke.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 1);
});

test("a single durable dispatch consumes the last allowance until the exact read receipt arrives", async (t) => {
  const sent = Promise.withResolvers<Message>();
  const reply = Promise.withResolvers<Response>();
  const f = fixture(t, (message) => {
    if (message.method !== "tools/call") return normal(message);
    sent.resolve(message);
    return reply.promise;
  });
  const { tools, db } = f.open();
  const reading = tools.run(operation("read"), () => ({ ...search, input: { ...search.input, max_results: "010" } }));
  const message = await sent.promise;
  const held = tools.inspect("read")!;
  assert.deepEqual([held.status, held.maxMicros], ["dispatched", 125000]);
  assert.equal(tools.report(run.runId).runMicros, 125000n);
  const marker = db.prepare("SELECT dispatched, intentId FROM external_operations WHERE operationId = ?").get("read");
  assert.equal(marker?.dispatched, 1);
  assert.equal(marker?.intentId, held.purpose);
  assert.deepEqual(message.params, {
    name: read.name, arguments: search.input, _meta: { operationId: "read", intentId: held.purpose },
  });
  assert.equal((await tools.run(operation("read"), () => post)).status, "refused");
  assert.equal((await tools.run(operation("competitor"), () => search)).status, "refused");
  assert.equal(tools.inspect("competitor"), undefined);
  assert.equal(f.cards.length, 0);
  reply.resolve(normal(message));
  assert.deepEqual(await reading, { operationId: "read", status: "settled", count: 10 });
  assert.equal(tools.inspect("read")?.actualMicros, 50000);
  assert.equal(tools.report(run.runId).monthMicros, 50000n);
  assert.equal((await tools.run(operation("read"), () => search)).status, "refused");
  assert.equal(f.charged().length, 1);
});

test("no calls for an unlisted name, an extra argument, a bad ceiling or an unsafe or oversized card", async (t) => {
  const f = fixture(t);
  f.facts.run.tools = [...run.tools, "mcp__posts__unlisted"];
  const { tools } = f.open();
  const bad = [
    { ...post, name: "mcp__posts__unlisted" }, { ...post, name: "mcp__other__create_posts" },
    { ...post, url: "https://other.invalid" }, { ...post, input: { ...post.input, headers: {} } },
    { ...post, input: { text: "a\u200b" } }, { ...post, input: { text: "界".repeat(3000) } },
    { ...search, input: { ...search.input, max_results: 26 } }, { ...search, input: { query: "missing" } },
  ];
  for (const [index, call] of bad.entries()) {
    const id = "bad-" + index;
    assert.equal((await tools.run(operation(id), () => call)).status, "refused");
    assert.equal(tools.inspect(id), undefined);
  }
  assert.equal(f.charged().length + f.cards.length, 0);
  assert.equal(tools.report(run.runId).runMicros, 0n);
});

test("an untrusted card answer, cancellation, expiry or revocation never sends the action", async (t) => {
  const f = fixture(t);
  const stop = new AbortController();
  const answers: NonNullable<ExternalHost["ask"]>[] = [
    async (id, card) => tap(id, card, "不要"),
    async (id, card) => ({ operationId: id, outcome: { ...tap(id, card).outcome, via: "typed" } }),
    async (_, card) => tap("other", card),
    async (id, card) => tap(id, { ...card, question: "other" }),
    async (id, card) => {
      f.facts.revision++;
      return tap(id, card);
    },
    async (id, card) => {
      f.facts.now = new Date(f.facts.now.getTime() + 600000);
      return tap(id, card);
    },
    async (id, card) => {
      stop.abort();
      return tap(id, card);
    },
  ];
  let ask = answers[0]!;
  const { tools } = f.open({ ask: (...args) => ask(...args) });
  for (const [index, answer] of answers.entries()) {
    ask = answer;
    const id = "post-" + index;
    assert.equal((await tools.run(operation(id, stop.signal), () => post)).status, "refused");
    assert.equal(tools.inspect(id)?.status, "released");
  }
  assert.equal(tools.report(run.runId).runMicros, 0n);
  assert.equal(f.charged().length, 0);
  assert.ok(f.wire.every(({ request }) => request.signal.aborted));
});

test("a revoked principal between the durable marker and the asynchronous HTTP send stops the effect", async (t) => {
  const f = fixture(t);
  const { tools, db } = f.open();
  db.function("withdraw", () => {
    queueMicrotask(() => { f.facts.run.principal = "other"; });
    return null;
  });
  db.exec("CREATE TEMP TRIGGER withdraw AFTER UPDATE OF dispatched ON external_operations BEGIN SELECT withdraw(); END");
  assert.deepEqual(await tools.run(operation("stale"), () => search), { operationId: "stale", status: "uncertain", count: 0 });
  assert.equal(f.charged().length, 0);
  assert.equal(tools.report(run.runId).runMicros, 125000n);
});

test("a stale tap or an unreadable clock at the last HTTP send cannot reach the destination", async (t) => {
  for (const state of ["expired", "invalid", "failed"]) {
    const f = fixture(t);
    const approvedAt = f.facts.now;
    let changed = false;
    const { tools, db } = f.open({ now() {
      if (!changed) return approvedAt;
      if (state === "expired") return new Date(approvedAt.getTime() + 600000);
      if (state === "invalid") return new Date(NaN);
      throw new Error("Clock unavailable");
    } });
    db.function("advance", () => {
      queueMicrotask(() => { changed = true; });
      return null;
    });
    db.exec("CREATE TEMP TRIGGER advance AFTER UPDATE OF dispatched ON external_operations BEGIN SELECT advance(); END");
    const ctx = operation("stale-" + state);
    const result = await tools.run(ctx, () => post);
    assert.equal(changed, true);
    changed = false;
    assert.equal(f.cards.length, 1);
    assert.deepEqual(f.methods(), discovery, state);
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
    assert.deepEqual(result, { operationId: ctx.operationId, status: "uncertain", count: 0 });
    assert.equal(tools.inspect(ctx.operationId)?.status, "unresolved");
    assert.equal(tools.report(run.runId).runMicros, 15000n);
    assert.equal((await tools.run(ctx, () => post)).status, "refused");
    assert.deepEqual(f.methods(), discovery);
  }
});

test("a lost write stays unresolved on disk until the host verifies the original receipt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "ledger.db");
  const destination: ExternalReceipt[] = [];
  const f = fixture(t, (message) => {
    if (message.method !== "tools/call") return normal(message);
    destination.push(receipt(invocation(message)));
    throw new Error("private-disconnect");
  }, file);
  const ctx = operation("lost");
  const { tools, db } = f.open();
  assert.deepEqual(await tools.run(ctx, () => post), { operationId: "lost", status: "uncertain", count: 0 });
  db.close();
  assert.doesNotMatch(readFileSync(file, "utf8"), /private-|posts\.invalid/);
  let verified: ExternalReceipt | undefined;
  const fresh = f.open({ verify: () => verified }).tools;
  assert.equal(fresh.inspect("lost")?.status, "unresolved");
  assert.equal(fresh.report(run.runId).monthMicros, 15000n);
  assert.equal((await fresh.run(ctx, () => post)).status, "refused");
  assert.equal((await fresh.run(operation("blocked"), () => search)).status, "refused");
  assert.equal(fresh.reconcile(ctx, post), false);
  verified = destination[0];
  assert.equal(fresh.reconcile(ctx, search), false);
  assert.equal(fresh.reconcile(ctx, post), true);
  assert.equal(fresh.inspect("lost")?.actualMicros, 15000);
  assert.equal(fresh.report(run.runId).monthMicros, 15000n);
  assert.equal(destination.length, 1);
  assert.equal(f.charged().length, 1);
});

test("synchronous cancellation and a thrown authorization check close the client without an unhandled rejection", async (t) => {
  const stop = new AbortController();
  const f = fixture(t);
  let cancelOnCheck = false;
  const { tools, db } = f.open({ current() {
    if (!cancelOnCheck) return f.host.current();
    cancelOnCheck = false;
    stop.abort();
    throw new Error("Authorization withdrawn");
  } });
  db.function("withdraw", () => {
    queueMicrotask(() => { cancelOnCheck = true; });
    return null;
  });
  db.exec("CREATE TEMP TRIGGER withdraw AFTER UPDATE OF dispatched ON external_operations BEGIN SELECT withdraw(); END");
  const result = await tools.run(operation("aborted", stop.signal), () => search);
  await setImmediate();
  assert.ok(stop.signal.aborted);
  assert.deepEqual(result, { operationId: "aborted", status: "uncertain", count: 0 });
  assert.equal(tools.inspect("aborted")?.status, "unresolved");
  assert.equal(tools.report(run.runId).monthMicros, 125000n);
  assert.ok(f.wire.every(({ request }) => request.signal.aborted));
  assert.equal((await tools.run(operation("aborted"), () => search)).status, "refused");
  assert.deepEqual(f.methods(), discovery);
});

test("the host's call limit and monthly account apply across operations", async (t) => {
  const f = fixture(t);
  const { tools } = f.open({ offer: { ...singleRead, maxUsdPerRun: offer.maxUsdPerMonth } });
  assert.equal((await tools.run(operation("first"), () => search)).status, "settled");
  assert.equal((await tools.run(operation("again"), () => search)).status, "refused");
  f.facts.run.runId = "next";
  assert.equal((await tools.run(operation("next", undefined, "next"), () => search)).status, "settled");
  f.facts.run.runId = "last";
  assert.equal((await tools.run(operation("last", undefined, "last"), () => search)).status, "refused");
  assert.equal(tools.report("last").monthMicros, 100000n);
  assert.equal(f.charged().length, 2);
});
