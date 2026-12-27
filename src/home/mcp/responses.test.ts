import assert from "node:assert/strict";
import { test } from "node:test";

import { operation, page, run, search } from "../external/fixtures.ts";
import { answer, block, fixture, invocation, normal, ok, type Message } from "./fixtures.ts";

const json = { "content-type": "application/json" };

test("ambiguous or incomplete replies leave one charged read with no raw result and no retry", async (t) => {
  const replies: ((m: Message) => Response)[] = [
    () => Response.redirect("https://posts.invalid/other", 307),
    () => new Response(null, { status: 202 }),
    () => new Response("ECONNREFUSED", { status: 401 }),
    () => new Response("private-error", { status: 500 }),
    (m) => Response.json(ok(m, answer(m)), { status: 201 }),
    (m) => new Response(JSON.stringify(ok(m, answer(m))), { headers: { "content-type": "text/plain" } }),
    (m) => new Response(JSON.stringify(ok(m, answer(m))), { headers: { ...json, "content-length": "2" } }),
    (m) => new Response("id: 1\ndata: " + JSON.stringify(ok(m, answer(m))) + "\n\n", { headers: { "content-type": "text/event-stream" } }),
    (m) => new Response(JSON.stringify(ok(m, answer(m))) + "{}", { headers: json }),
    (m) => new Response(JSON.stringify(ok(m, answer(m))).replace('{"jsonrpc"', '{"id":0,"jsonrpc"'), { headers: json }),
    (m) => Response.json([ok(m, answer(m)), ok(m, answer(m))]),
    (m) => Response.json({ ...ok(m, answer(m)), id: String(m.id) }),
    (m) => Response.json({ ...ok(m, answer(m)), jsonrpc: "1.0" }),
    (m) => Response.json({ ...ok(m, answer(m)), error: { code: 1, message: "not sent" } }),
    (m) => Response.json({ jsonrpc: "2.0", id: m.id, method: "sampling/createMessage", params: {} }),
    (m) => Response.json(ok(m, { ...answer(m), isError: true })),
    (m) => Response.json(ok(m, { ...answer(m), structuredContent: { data: [] } })),
    (m) => Response.json(ok(m, { content: [...answer(m).content, { type: "text", text: "private" }] })),
    (m) => Response.json(ok(m, block({ ...page(invocation(m)), operationId: "wrong" }))),
    (m) => Response.json(ok(m, block({ ...page(invocation(m)), intentId: "0".repeat(64) }))),
    (m) => Response.json(ok(m, block({ ...page(invocation(m)), data: [{ id: "1" }, { id: "1" }] }))),
    (m) => Response.json(ok(m, block(page(invocation(m), 11)))),
    (m) => Response.json(ok(m, { content: [{ type: "text", text: "ECONNREFUSED" }] })),
    (m) => Response.json(ok(m, { content: [{ type: "text", text: JSON.stringify(page(invocation(m))).replace('{"operationId"', '{"data":[],"operationId"') }] })),
    (m) => Response.json(ok(m, block({ ...page(invocation(m)), data: Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: "界".repeat(4000) })) }))),
  ];
  for (const [index, reply] of replies.entries()) {
    const f = fixture(t, (message) => message.method === "tools/call" ? reply(message) : normal(message));
    const { tools } = f.open();
    const ctx = operation("bad-" + index);
    const result = await tools.run(ctx, () => search);
    assert.deepEqual(result, { operationId: ctx.operationId, status: "uncertain", count: 0 });
    assert.equal(tools.inspect(ctx.operationId)?.status, "unresolved");
    assert.equal(tools.report(run.runId).runMicros, 125000n);
    assert.equal((await tools.run(ctx, () => search)).status, "refused");
    assert.deepEqual(f.methods(), ["initialize", "notifications/initialized", "GET", "tools/list", "tools/call"]);
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
  }
});

test("a stream exceeding the byte budget is cancelled before it can finish", async (t) => {
  let cancelled = 0;
  const f = fixture(t, (message) => {
    if (message.method !== "tools/call") return normal(message);
    const bytes = Buffer.from(JSON.stringify(ok(message, answer(message))));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.enqueue(new Uint8Array(65536));
      },
      cancel() { cancelled++; },
    });
    return new Response(stream, { headers: json });
  });
  const { tools } = f.open();
  assert.equal((await tools.run(operation("excess"), () => search)).status, "uncertain");
  assert.equal(cancelled, 1);
  assert.equal(f.charged().length, 1);
  assert.equal(tools.report(run.runId).runMicros, 125000n);
});

test("both timeouts and owner cancellation close an outstanding transport before a late answer", async (t) => {
  for (const cancel of [true, false]) {
    const stop = new AbortController();
    const pending = Promise.withResolvers<Response>();
    const sent = Promise.withResolvers<Message>();
    const f = fixture(t, (message) => {
      if (message.method !== "tools/call") return normal(message);
      sent.resolve(message);
      return pending.promise;
    });
    const { tools } = f.open({ timeoutMs: 100 });
    const ctx = operation("stopped", stop.signal);
    const result = tools.run(ctx, () => search);
    const message = await sent.promise;
    if (cancel) stop.abort("private-cancellation");
    assert.deepEqual(await result, { operationId: "stopped", status: "uncertain", count: 0 });
    assert.ok(f.wire.every(({ request }) => request.signal.aborted));
    pending.resolve(normal(message));
    assert.equal((await tools.run(operation("stopped"), () => search)).status, "refused");
    assert.equal(tools.inspect("stopped")?.status, "unresolved");
    assert.equal(tools.report(run.runId).runMicros, 125000n);
    assert.deepEqual(f.methods(), ["initialize", "notifications/initialized", "GET", "tools/list", "tools/call"]);
  }
});
