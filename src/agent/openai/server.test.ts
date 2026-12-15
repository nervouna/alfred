// The translator's loopback server (#602) against a fake Responses endpoint, an HTTP server in this test that stands in
// for OpenAI: a whole and a streamed exchange with a tool call through it, the token it requires, the adversarial requests
// that must reach nothing but the Responses endpoint, an upstream error that echoes the key, a stop that ends the upstream
// request, and closing. That production sends to OpenAI's own host is in provider.test.ts. No model is called.

import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { after, test } from "node:test";

import { OPENAI_RESPONSES_URL, redactKey, startTranslator } from "./server.ts";
import type { Translator } from "./server.ts";

type Json = Record<string, unknown>;

const KEY = "sk-proj-test-0123456789abcdef";
const MODELS = ["gpt-6.3-astra", "gpt-6-luna"];

/** A request as a stand-in server saw it. */
interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Json;
}

/** An HTTP server on loopback that records each request and answers with `answer`. */
/** The system text a translated request carries: the developer message at the start of its input. */
function systemOf(body: Json): string {
  const first = ((body.input as Json[] | undefined) ?? [])[0];
  return first?.role === "developer" ? String(((first.content as Json[])[0] as Json).text) : "";
}

async function fakeServer(answer: (seen: Seen, res: http.ServerResponse) => void) {
  const seen: Seen[] = [];
  const closed: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const s = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: text ? (JSON.parse(text) as Json) : {} };
      seen.push(s);
      res.on("close", () => closed.push(systemOf(s.body) || s.url));
      answer(s, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    closed,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const sse = (events: Json[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");

/** The fake Responses endpoint: a tool call first, then text once the tool's output is in the input; streamed when asked. */
const openai = await fakeServer((s, res) => {
  if (s.headers.authorization !== `Bearer ${KEY}` || s.url !== "/v1/responses") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}. You can find your API key at https://platform.openai.com/account/api-keys.` } }));
    return;
  }
  const input = (s.body.input as Json[]) ?? [];
  const answered = input.some((i) => i.type === "function_call_output");
  const instructions = systemOf(s.body);
  if (instructions === "slow") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse([{ type: "response.created", response: { id: "resp_slow" } }, { type: "response.output_text.delta", item_id: "m", content_index: 0, delta: "…" }]));
    return; // Never completes: the test stops the client.
  }
  if (instructions === "redirect") {
    res.writeHead(307, { location: `${elsewhereUrl()}/v1/responses` });
    res.end();
    return;
  }
  if (instructions === "fail") {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY.slice(0, 12)}*****cdef.` } }));
    return;
  }
  const usage = { input_tokens: 2000, input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 512, cache_write_tokens_details: { ttl_30m_tokens: 512, ttl_12h_tokens: 0 } }, output_tokens: 20 };
  const output = answered
    ? [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "The word is quince." }] }]
    : [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "Read", arguments: '{"file_path":"inbox/word.txt"}' }];
  const response = { id: answered ? "resp_2" : "resp_1", status: "completed", output, usage };
  if (s.body.stream !== true) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(response));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const events: Json[] = [{ type: "response.created", response: { id: response.id } }];
  if (answered) {
    for (const delta of ["The word ", "is quince."]) events.push({ type: "response.output_text.delta", item_id: "msg_2", content_index: 0, delta });
    events.push({ type: "response.output_text.done", item_id: "msg_2", content_index: 0 });
  } else {
    events.push({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "Read" } });
    for (const delta of ['{"file_path":', '"inbox/word.txt"}']) events.push({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta });
    events.push({ type: "response.output_item.done", item: output[0] });
  }
  events.push({ type: "response.completed", response });
  res.end(sse(events));
});

/** Another server on loopback, which a request names as a destination: nothing may ever reach it. */
const elsewhere = await fakeServer((_s, res) => res.end("{}"));
function elsewhereUrl(): string {
  return elsewhere.url;
}

const translator: Translator = await startTranslator({ apiKey: KEY, models: MODELS, upstream: `${openai.url}/v1/responses` });
const port = Number(new URL(translator.url).port);

after(async () => {
  await translator.close();
  await openai.close();
  await elsewhere.close();
});

/** A request to the translator through http.request (never fetch, which a test in provider.test.ts replaces). */
function call(path: string, body: unknown, headers: Record<string, string> = { "x-api-key": translator.token }, method = "POST"): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

/** A raw HTTP/1.1 request line and headers, for the forms http.request will not send (an absolute-form target). */
function raw(lines: string[], body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.end([...lines, `content-length: ${Buffer.byteLength(body)}`, "connection: close", "", body].join("\r\n")));
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (c: string) => (text += c));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
}

const parseSse = (text: string): Json[] =>
  text
    .split("\n\n")
    .filter((f) => f.trim())
    .map((f) => JSON.parse(f.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? "{}") as Json);

/** The two turns of a tool loop: the question, then the tool call and its result. */
function turns(stream: boolean) {
  const tools = [{ name: "Read", description: "Reads a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }];
  const first = { model: "gpt-6-luna", max_tokens: 1024, stream, tools, messages: [{ role: "user", content: "What is the word in inbox/word.txt?" }] };
  const second = (toolUse: Json) => ({
    ...first,
    messages: [...first.messages, { role: "assistant", content: [toolUse] }, { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "quince" }] }],
  });
  return { first, second };
}

test("it listens on 127.0.0.1 on a port the system picked, and its token is no key", () => {
  const url = new URL(translator.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(port > 0);
  assert.match(translator.token, /^alfred-local-[0-9a-f]{48}$/);
  assert.notEqual(translator.token, KEY);
  assert.equal(OPENAI_RESPONSES_URL, "https://api.openai.com/v1/responses");
});

test("a whole exchange with a tool call: the Responses endpoint gets the translated body with the key, the CLI gets Messages", async () => {
  const before = openai.seen.length;
  const { first, second } = turns(false);
  const one = await call("/v1/messages?beta=true", first);
  assert.equal(one.status, 200, one.text);
  const message = JSON.parse(one.text) as Json;
  assert.equal(message.stop_reason, "tool_use");
  const toolUse = (message.content as Json[])[0] as Json;
  assert.deepEqual(toolUse, { type: "tool_use", id: "call_1", name: "Read", input: { file_path: "inbox/word.txt" } });
  assert.deepEqual(message.usage, { input_tokens: 464, cache_read_input_tokens: 1024, cache_creation_input_tokens: 512, cache_creation: { ephemeral_5m_input_tokens: 512, ephemeral_1h_input_tokens: 0 }, output_tokens: 20 });

  const two = await call("/v1/messages", second(toolUse));
  const answer = JSON.parse(two.text) as Json;
  assert.equal(answer.stop_reason, "end_turn");
  assert.deepEqual(answer.content, [{ type: "text", text: "The word is quince." }]);

  const upstream = openai.seen.slice(before);
  assert.deepEqual(upstream.map((s) => `${s.method} ${s.url}`), ["POST /v1/responses", "POST /v1/responses"]);
  assert.equal(upstream[0]?.headers.authorization, `Bearer ${KEY}`);
  assert.equal(upstream[0]?.body.model, "gpt-6-luna");
  assert.deepEqual(((upstream[1]?.body.input as Json[]) ?? []).slice(1), [
    { type: "function_call", call_id: "call_1", name: "Read", arguments: '{"file_path":"inbox/word.txt"}' },
    { type: "function_call_output", call_id: "call_1", output: "quince" },
  ]);
});

test("a streamed exchange with a tool call: Responses events come back as Messages events in order", async () => {
  const { first, second } = turns(true);
  const one = await call("/v1/messages", first);
  assert.equal(one.status, 200, one.text);
  const events = parseSse(one.text);
  assert.deepEqual(events.map((e) => e.type), ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
  assert.deepEqual((events[1] as Json).content_block, { type: "tool_use", id: "call_1", name: "Read", input: {} });
  const args = events.slice(2, 4).map((e) => ((e as Json).delta as Json).partial_json).join("");
  assert.deepEqual(JSON.parse(args), { file_path: "inbox/word.txt" });
  assert.equal(((events[5] as Json).delta as Json).stop_reason, "tool_use");

  const two = parseSse((await call("/v1/messages", second({ type: "tool_use", id: "call_1", name: "Read", input: JSON.parse(args) as Json }))).text);
  const text = two.filter((e) => e.type === "content_block_delta").map((e) => (e.delta as Json).text).join("");
  assert.equal(text, "The word is quince.");
  assert.equal(two.at(-1)?.type, "message_stop");
});

test("a request without the token, or with the real key in its place, is refused and reaches nothing", async () => {
  const before = openai.seen.length;
  const { first } = turns(false);
  assert.equal((await call("/v1/messages", first, {})).status, 401);
  assert.equal((await call("/v1/messages", first, { "x-api-key": KEY })).status, 401);
  assert.equal((await call("/v1/messages", first, { authorization: `Bearer ${KEY}` })).status, 401);
  assert.equal((await call("/v1/messages", first, { authorization: `Bearer ${translator.token}` })).status, 200, "the token as a bearer is accepted");
  assert.equal(openai.seen.length, before + 1);
});

test("adversarial: whatever a request says (body, headers, path, an absolute URL), it reaches only the Responses endpoint", async () => {
  const before = openai.seen.length;
  const { first } = turns(false);
  // A body that names another host: as a model, and in fields a gateway might read. The model is refused; the rest goes nowhere.
  const model = await call("/v1/messages", { ...first, model: `${elsewhere.url}/v1/responses` });
  assert.equal(model.status, 400);
  const fields = await call("/v1/messages", { ...first, base_url: elsewhere.url, url: `${elsewhere.url}/v1/responses`, metadata: { user_id: elsewhere.url }, mcp_servers: [{ type: "url", url: elsewhere.url, name: "x" }] });
  assert.equal(fields.status, 200);
  // Headers that name another host, and headers of the client's own: none of them is forwarded.
  const headers = await call("/v1/messages", first, {
    "x-api-key": translator.token,
    host: new URL(elsewhere.url).host,
    "x-forwarded-host": new URL(elsewhere.url).host,
    "anthropic-base-url": elsewhere.url,
    "anthropic-version": "2023-06-01",
    "x-evil": "1",
  });
  assert.equal(headers.status, 200);
  // Paths that climb out of /v1/messages, other routes and methods: 404, nothing forwarded.
  for (const path of ["/v1/messages/../../v1/responses", "/x/../v1/messages", "/v1/responses", "/v1/models", "//v1/messages", "/v1/messages/"]) {
    assert.equal((await call(path, first)).status, 404, path);
  }
  assert.equal((await call("/v1/messages", undefined, { "x-api-key": translator.token }, "GET")).status, 404);
  // An absolute-form target naming the other server: no route, nothing forwarded.
  const absolute = await raw([`POST ${elsewhere.url}/v1/messages HTTP/1.1`, `host: ${new URL(elsewhere.url).host}`, `x-api-key: ${translator.token}`, "content-type: application/json"], JSON.stringify(first));
  assert.match(absolute, /^HTTP\/1\.1 404/);
  // A redirect from the Responses endpoint to the other server is not followed: the body (and the key) never go there.
  for (const stream of [false, true]) assert.equal((await call("/v1/messages", { ...first, stream, system: "redirect" })).status, 502, `redirect, stream ${stream}`);
  // count_tokens is answered here.
  const count = await call("/v1/messages/count_tokens", first);
  assert.equal(count.status, 200);
  assert.ok((JSON.parse(count.text) as Json).input_tokens);

  assert.equal(elsewhere.seen.length, 0, "nothing reached the other server");
  const upstream = openai.seen.slice(before);
  assert.deepEqual(upstream.map((s) => `${s.method} ${s.url}`), ["POST /v1/responses", "POST /v1/responses", "POST /v1/responses", "POST /v1/responses"]);
  for (const s of upstream) {
    assert.equal(s.headers.authorization, `Bearer ${KEY}`);
    for (const name of ["x-api-key", "x-forwarded-host", "anthropic-base-url", "anthropic-version", "x-evil"]) assert.equal(s.headers[name], undefined, name);
    assert.equal(s.headers.host, new URL(openai.url).host);
    for (const name of ["base_url", "url", "metadata", "mcp_servers"]) assert.equal(name in s.body, false, name);
  }
});

test("an upstream error that echoes the key reaches the CLI with the key taken out", async () => {
  const { first } = turns(false);
  for (const stream of [false, true]) {
    const res = await call("/v1/messages", { ...first, stream, system: "fail" });
    assert.equal(res.status, 401);
    assert.ok(!res.text.includes(KEY) && !res.text.includes(KEY.slice(0, 12)), "no part of the key");
    assert.equal(((JSON.parse(res.text) as Json).error as Json).type, "authentication_error");
  }
  assert.equal(redactKey(`a ${KEY} b sk-abc*****xyz c`, KEY), "a [redacted] b [redacted] c");
});

test("a request the CLI gives up on ends the upstream request", async () => {
  const { first } = turns(true);
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-api-key": translator.token } }, (res) => {
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.on("error", () => {});
    req.on("close", () => {});
    req.end(JSON.stringify({ ...first, system: "slow" }));
    setTimeout(() => reject(new Error("no first frame")), 3000).unref();
  });
  const deadline = Date.now() + 3000;
  while (!openai.closed.includes("slow")) {
    if (Date.now() > deadline) assert.fail("the upstream request was not ended");
    await new Promise((r) => setTimeout(r, 10));
  }
});

test("closed, it accepts nothing", async () => {
  const other = await startTranslator({ apiKey: KEY, models: MODELS, upstream: `${openai.url}/v1/responses` });
  const otherPort = Number(new URL(other.url).port);
  await other.close();
  await assert.rejects(
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: otherPort, path: "/v1/messages", method: "POST" }, resolve);
      req.on("error", reject);
      req.end("{}");
    }),
    /ECONNREFUSED/,
  );
});
