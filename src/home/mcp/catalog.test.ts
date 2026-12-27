import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { operation, post, run, search } from "../external/fixtures.ts";
import { fixture, hello, normal, ok, read, unrelated, write, type Message } from "./fixtures.ts";

test("a denied role, absent owner or inactive grant receives zero bytes and makes no contact", async (t) => {
  const f = fixture(t);
  const { tools } = f.open();
  let bytes = 0;
  const choose = (catalog: unknown) => {
    bytes += Buffer.byteLength(JSON.stringify(catalog));
    return search;
  };
  const helper = operation("helper");
  helper.assignment.role = "specialist";
  assert.equal((await tools.run(helper, choose)).status, "refused");
  assert.equal((await tools.run(operation("cancelled", AbortSignal.abort()), choose)).status, "refused");
  const denied = [
    { authenticatedOwner: false }, { actor: "child" }, { attended: false }, { active: false },
    { tools: ["mcp__posts"] }, { principal: "other" }, { botId: "other" }, { runId: "other" },
  ] as const;
  for (const [i, change] of denied.entries()) {
    f.facts.run = { ...run, ...change };
    assert.equal((await tools.run(operation("denied-" + i), choose)).status, "refused");
  }
  f.facts.run = { ...run, tools: [post.name] };
  const silent = f.open({ ask: undefined }).tools;
  assert.equal((await silent.run(operation("no-card"), choose)).status, "refused");
  assert.equal(bytes, 0);
  assert.deepEqual(f.wire, []);
});

test("a host grant does not substitute for discovery and discovery does not grant a tool", async (t) => {
  const f = fixture(t, (message) => {
    if (message.method !== "tools/list") return normal(message);
    return Response.json(ok(message, { tools: [read, ...unrelated(2)] }));
  });
  const { tools } = f.open();
  const deliveries: string[][] = [];
  const result = await tools.run(operation("not-listed"), (catalog) => {
    deliveries.push(catalog.map(item => item.name));
    return post;
  });
  assert.equal(result.status, "refused");
  assert.deepEqual(deliveries, [[search.name]]);
  f.facts.run.tools = [post.name];
  assert.equal((await tools.run(operation("no-match"), (catalog) => {
    deliveries.push(catalog.map(item => item.name));
    return post;
  })).status, "refused");
  assert.deepEqual(deliveries, [[search.name]]);
  assert.equal(f.cards.length + f.charged().length, 0);
  assert.equal(tools.report(run.runId).monthMicros, 0n);
});

test("the entire catalog must be bounded, unambiguous and compatible before any exposure", async (t) => {
  const cache = t.mock.method(Client.prototype, "listTools");
  const badPages = [
    [{ tools: [read], nextCursor: "last" }, { tools: [read] }],
    [{ tools: [read, ...unrelated(1), ...unrelated(1)] }],
    [{ tools: [read], nextCursor: "cycle" }, { tools: [write], nextCursor: "cycle" }],
    [{ tools: [read], nextCursor: "x".repeat(257) }],
    [{ tools: [read, { ...write, execution: { taskSupport: "required" } }] }],
    [{ tools: [read, { ...write, inputSchema: read.inputSchema }] }],
    [{ tools: [read, { ...write, inputSchema: { ...write.inputSchema, required: ["text", "extra"] } }] }],
    [{ tools: [read, { ...write, inputSchema: { ...write.inputSchema, $ref: "https://other.invalid" } }] }],
    [{ tools: [read, { ...write, name: "unused", outputSchema: { type: "object" } }] }],
    [{ tools: [read, { ...write, name: "unused", description: "界".repeat(3000) }] }],
    [{ tools: [read, ...unrelated(64, 8)], nextCursor: "more" }, { tools: unrelated(64, 8, 64) }],
    [{ tools: [read, ...unrelated(40, 3600)], nextCursor: "more" }, { tools: unrelated(40, 3600, 40) }],
    Array.from({ length: 5 }, (_, i) => ({ tools: unrelated(1, 1, i), nextCursor: "cursor-" + i })),
  ];
  for (const [i, pages] of badPages.entries()) {
    let requests = 0;
    const f = fixture(t, (message) => {
      if (message.method !== "tools/list") return normal(message);
      return Response.json(ok(message, pages[requests++]));
    });
    const { tools } = f.open();
    let delivered = false;
    const result = await tools.run(operation("catalog-" + i), () => {
      delivered = true;
      return search;
    });
    assert.equal(result.status, "refused", "catalog " + i);
    assert.equal(delivered, false);
    assert.equal(requests, Math.min(4, pages.length));
    assert.equal(f.charged().length, 0);
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
  }
  assert.equal(cache.mock.callCount(), 0);
});

test("revocation during pagination or selection invalidates the whole offer", async (t) => {
  const f = fixture(t, (message) => {
    if (message.method !== "tools/list") return normal(message);
    f.facts.revision++;
    return Response.json(ok(message, { tools: [read], nextCursor: "second" }));
  });
  const { tools } = f.open();
  let deliveries = 0;
  const result = await tools.run(operation("changed"), () => {
    deliveries++;
    return search;
  });
  assert.equal(result.status, "refused");
  assert.equal(deliveries, 0);
  assert.equal(f.wire.length, 4);
  const g = fixture(t);
  const other = g.open().tools;
  const stale = await other.run(operation("changed"), () => {
    g.facts.revision++;
    return search;
  });
  assert.equal(stale.status, "refused");
  assert.equal(g.charged().length, 0);
  assert.equal(other.report(run.runId).runMicros, 0n);
});

test("a parsed catalog must preserve every input field, including those on unused tools", async (t) => {
  const extra = { ["__proto__"]: { type: "string", description: "界".repeat(3000) } };
  const properties = { ...write.inputSchema.properties, ...extra };
  const entries = [
    { ...write, name: "unused", inputSchema: { ...write.inputSchema, ...extra } },
    { ...write, name: "unused", inputSchema: { ...write.inputSchema, properties } },
    { ...write, inputSchema: { ...write.inputSchema, properties } },
  ];
  const deliveries: unknown[] = [];
  for (const entry of entries) {
    assert.ok(Buffer.byteLength(JSON.stringify(entry)) > 8192);
    const f = fixture(t, (message) => {
      if (message.method !== "tools/list") return normal(message);
      return Response.json(ok(message, { tools: [read, entry] }));
    });
    const { tools } = f.open();
    const result = await tools.run(operation("catalog"), (catalog) => {
      deliveries.push(catalog);
      return search;
    });
    assert.equal(deliveries.length, 0);
    assert.equal(result.status, "refused");
    assert.equal(f.charged().length, 0);
    assert.equal(tools.report(run.runId).monthMicros, 0n);
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
  }
});

test("a dynamic capability, session, redirect, challenge or unsupported status stream stops discovery", async (t) => {
  const failures: [string, (message: Message) => Response][] = [
    ["initialize", (m) => Response.json(ok(m, { ...hello, protocolVersion: "2025-06-18" }))],
    ["initialize", (m) => Response.json(ok(m, { ...hello, capabilities: { tools: { listChanged: true } } }))],
    ["initialize", (m) => Response.json(ok(m, { ...hello, capabilities: { tools: {}, prompts: {} } }))],
    ["initialize", (m) => Response.json(ok(m, hello), { headers: { "mcp-session-id": "private-session" } })],
    ["initialize", () => new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } })],
    ["initialize", () => Response.redirect("https://posts.invalid/elsewhere", 307)],
    ["notifications/initialized", () => new Response("private-body", { status: 202 })],
    ["GET", () => new Response("data: unsupported\n\n", { headers: { "content-type": "text/event-stream" } })],
    ["GET", () => Response.redirect("https://posts.invalid/elsewhere", 307)],
    ["tools/list", (m) => Response.json(ok(m, { tools: [read] }), { status: 201 })],
  ];
  const sequence = ["initialize", "notifications/initialized", "GET", "tools/list"];
  for (const [method, reply] of failures) {
    const f = fixture(t, (message) => message.method === method ? reply(message) : normal(message));
    const { tools } = f.open();
    let delivered = false;
    const result = await tools.run(operation("unsupported"), () => {
      delivered = true;
      return search;
    });
    assert.equal(result.status, "refused");
    assert.equal(delivered, false);
    assert.deepEqual(f.methods(), sequence.slice(0, sequence.indexOf(method) + 1));
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
  }
});
