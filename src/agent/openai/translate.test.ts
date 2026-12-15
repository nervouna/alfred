// The Messages-to-Responses translator (#602), on the shapes #587's probe sent and received: a request's text, images,
// tools, tool calls and results, deferred tools, web search, reasoning and options; a whole answer and a streamed one,
// their stop reasons and usage; and what it drops on purpose. Pure: no I/O.

import assert from "node:assert/strict";
import { test } from "node:test";

import { streamTranslator, toMessage, toResponsesRequest, usageOf } from "./translate.ts";

type Json = Record<string, unknown>;

const PNG = { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" };
const READ_TOOL = { name: "Read", description: "Reads a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } } } };
const DEFERRED = { name: "mcp__alfred__task_create", description: "Creates a task.", input_schema: { type: "object" }, defer_loading: true };

/** A thinking block as toMessage makes it from a reasoning item: what the CLI keeps and sends back. */
function signedThinking(id: string, encrypted: string): Json {
  const message = toMessage({ id: "resp_0", output: [{ type: "reasoning", id, encrypted_content: encrypted, summary: [{ type: "summary_text", text: "Thought." }] }] }, "gpt-6-luna");
  return (message.content as Json[])[0] as Json;
}

test("text: the system prompt becomes a developer message, user text input_text, assistant text output_text, and the options carry over", () => {
  const out = toResponsesRequest({
    model: "gpt-6.3-astra",
    system: [
      { type: "text", text: "You are Alfred.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Be brief." },
    ],
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi." }] },
      { role: "user", content: [{ type: "text", text: "Again", cache_control: { type: "ephemeral" } }] },
    ],
    max_tokens: 8,
    thinking: { type: "enabled", budget_tokens: 4000 },
    stream: true,
  });
  assert.deepEqual(out, {
    model: "gpt-6.3-astra",
    input: [
      { role: "developer", content: [{ type: "input_text", text: "You are Alfred.\n\nBe brief." }] },
      { role: "user", content: [{ type: "input_text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "output_text", text: "Hi." }] },
      { role: "user", content: [{ type: "input_text", text: "Again" }] },
    ],
    max_output_tokens: 16,
    reasoning: { effort: "medium" },
    include: ["reasoning.encrypted_content"],
    store: false,
    stream: true,
  });
  assert.equal("prompt_cache_options" in out, false, "implicit mode: no cache option is sent");
  assert.ok(!JSON.stringify(out).includes("prompt_cache_breakpoint"), "cache_control becomes no explicit breakpoint: explicit mode would switch the implicit ones off");
  const plain = toResponsesRequest({ model: "gpt-6-luna", system: "S", messages: [], max_tokens: 1000, thinking: { type: "disabled" } });
  assert.equal("instructions" in plain, false, "nothing goes in instructions: they are billed uncached on every request");
  assert.deepEqual(plain.input, [{ role: "developer", content: [{ type: "input_text", text: "S" }] }]);
  assert.deepEqual(toResponsesRequest({ model: "m", messages: [{ role: "user", content: "Hi" }] }).input, [{ role: "user", content: [{ type: "input_text", text: "Hi" }] }], "no system, no developer message");
  assert.deepEqual(toResponsesRequest({ model: "m", system: [], messages: [] }).input, []);
  assert.equal(plain.max_output_tokens, 1000);
  assert.equal("reasoning" in plain, false);
  assert.equal(plain.stream, false);
});

test("images: in a message as base64 or a URL, and in a tool result, where the text says the image follows", () => {
  const out = toResponsesRequest({
    model: "gpt-6-luna",
    messages: [
      { role: "user", content: [{ type: "image", source: PNG }, { type: "image", source: { type: "url", url: "https://example.com/a.png" } }, { type: "text", text: "Colours?" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "inbox/a.png" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "image", source: PNG }] }] },
    ],
  });
  assert.deepEqual(out.input, [
    {
      role: "user",
      content: [
        { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
        { type: "input_image", image_url: "https://example.com/a.png" },
        { type: "input_text", text: "Colours?" },
      ],
    },
    { type: "function_call", call_id: "call_1", name: "Read", arguments: '{"file_path":"inbox/a.png"}' },
    { type: "function_call_output", call_id: "call_1", output: "[image attached below]" },
    { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" }] },
  ]);
});

test("client tools become functions, tool_choice maps, and a tool call and its result (an error included) go back as function items", () => {
  const out = toResponsesRequest({
    model: "gpt-6.3-astra",
    tools: [READ_TOOL],
    tool_choice: { type: "tool", name: "Read" },
    messages: [
      { role: "user", content: "Read it" },
      { role: "assistant", content: [{ type: "text", text: "Reading." }, { type: "tool_use", id: "call_a", name: "Read", input: { file_path: "x" } }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_a", content: "no such file", is_error: true },
          { type: "text", text: "Go on" },
        ],
      },
    ],
  });
  assert.deepEqual(out.tools, [{ type: "function", name: "Read", description: "Reads a file.", parameters: READ_TOOL.input_schema, strict: false }]);
  assert.deepEqual(out.tool_choice, { type: "function", name: "Read" });
  assert.deepEqual(out.input, [
    { role: "user", content: [{ type: "input_text", text: "Read it" }] },
    { role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
    { type: "function_call", call_id: "call_a", name: "Read", arguments: '{"file_path":"x"}' },
    { type: "function_call_output", call_id: "call_a", output: "Error: no such file" },
    { role: "user", content: [{ type: "input_text", text: "Go on" }] },
  ]);
  const choice = (tc: Json) => toResponsesRequest({ model: "m", tools: [READ_TOOL], tool_choice: tc, messages: [] }).tool_choice;
  assert.equal(choice({ type: "any" }), "required");
  assert.equal(choice({ type: "none" }), "none");
  assert.equal(choice({ type: "auto" }), undefined);
});

const OTHER = { name: "mcp__alfred__task_list", description: "Lists tasks.", input_schema: { type: "object" }, defer_loading: true };
const searchTurn = (id: string, ...names: string[]) => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "ToolSearch", input: { query: "q" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: names.map((tool_name) => ({ type: "tool_reference", tool_name })) }] },
];
const req = (messages: Json[], tools: Json[] = [READ_TOOL, DEFERRED, OTHER]) => toResponsesRequest({ model: "m", tools, messages });
const names = (r: Json) => (r.tools as Json[]).map((t) => t.name);

test("the top-level tools do not change when a tool_reference loads a deferred tool", () => {
  const before = req([{ role: "user", content: "Make a task" }]);
  const after = req([{ role: "user", content: "Make a task" }, ...searchTurn("call_s", DEFERRED.name)]);
  assert.deepEqual(names(before), ["Read"]);
  assert.deepEqual(after.tools, before.tools);
});

test("the loaded tool travels as an additional_tools item right after the function_call_output", () => {
  const input = req([{ role: "user", content: "Make a task" }, ...searchTurn("call_s", DEFERRED.name)]).input as Json[];
  assert.deepEqual(input.slice(-2), [
    { type: "function_call_output", call_id: "call_s", output: "Tool mcp__alfred__task_create is now loaded and can be called." },
    { type: "additional_tools", role: "developer", tools: [{ type: "function", name: DEFERRED.name, description: "Creates a task.", parameters: { type: "object" }, strict: false }] },
  ]);
});

test("a later turn rebuilds the same input before its new suffix", () => {
  const first = [{ role: "user", content: "Make a task" }, ...searchTurn("call_s", DEFERRED.name)];
  const second = [...first, { role: "assistant", content: [{ type: "text", text: "Done." }] }, { role: "user", content: "Now list" }, ...searchTurn("call_t", OTHER.name)];
  const a = req(first);
  const b = req(second);
  assert.deepEqual(b.tools, a.tools);
  assert.deepEqual((b.input as Json[]).slice(0, (a.input as Json[]).length), a.input);
});

test("a reference to an unknown, an eager or an already loaded tool adds nothing", () => {
  const kinds = (r: Json) => (r.input as Json[]).filter((i) => i.type === "additional_tools");
  assert.equal(kinds(req([{ role: "user", content: "x" }, ...searchTurn("c1", "nope", "Read")])).length, 0);
  const twice = req([{ role: "user", content: "x" }, ...searchTurn("c1", DEFERRED.name), ...searchTurn("c2", DEFERRED.name)]);
  assert.equal(kinds(twice).length, 1);
});

test("two references in one tool result make one additional_tools item, in order", () => {
  const items = (req([{ role: "user", content: "x" }, ...searchTurn("c1", OTHER.name, DEFERRED.name)]).input as Json[]).filter((i) => i.type === "additional_tools");
  assert.equal(items.length, 1);
  assert.deepEqual(((items[0] as Json).tools as Json[]).map((t) => t.name), [OTHER.name, DEFERRED.name]);
});

test("the server-side web search becomes OpenAI's web_search tool; its calls and sources come back as server tool blocks", () => {
  const req = toResponsesRequest({ model: "m", tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }], messages: [{ role: "user", content: "News?" }] });
  assert.deepEqual(req.tools, [{ type: "web_search" }]);
  const message = toMessage(
    {
      id: "resp_w",
      status: "completed",
      output: [
        { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "news today", sources: [{ type: "url", url: "https://a.example/1", title: "A" }] } },
        { type: "message", content: [{ type: "output_text", text: "Here.", annotations: [{ type: "url_citation", url: "https://b.example/2", title: "B" }] }] },
      ],
      usage: { input_tokens: 100, output_tokens: 10 },
    },
    "gpt-6.3-astra",
  );
  assert.deepEqual(message.content, [
    { type: "text", text: "Here." },
    { type: "server_tool_use", id: "srvtoolu_ws_1", name: "web_search", input: { query: "news today" } },
    {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_ws_1",
      content: [
        { type: "web_search_result", url: "https://b.example/2", title: "B", encrypted_content: "", page_age: null },
        { type: "web_search_result", url: "https://a.example/1", title: "A", encrypted_content: "", page_age: null },
      ],
    },
  ]);
  assert.deepEqual((message.usage as Json).server_tool_use, { web_search_requests: 1 });
});

test("reasoning goes out as a thinking block whose signature carries the encrypted item, and comes back as that item", () => {
  const thinking = signedThinking("rs_1", "ENC");
  assert.equal(thinking.type, "thinking");
  assert.equal(thinking.thinking, "Thought.");
  const out = toResponsesRequest({
    model: "gpt-6-luna",
    messages: [
      { role: "user", content: "Q" },
      { role: "assistant", content: [thinking, { type: "tool_use", id: "call_1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok" }] },
    ],
  });
  assert.deepEqual((out.input as Json[]).slice(1, 3), [
    { type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [] },
    { type: "function_call", call_id: "call_1", name: "Read", arguments: "{}" },
  ]);
});

test("a whole answer: text, a tool call, the stop reasons and the usage with cached input and cache writes apart", () => {
  const message = toMessage(
    {
      id: "resp_1",
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "Let me look." }] },
        { type: "function_call", id: "fc_1", call_id: "call_9", name: "Read", arguments: '{"file_path":"a.md"}' },
      ],
      usage: { input_tokens: 15000, input_tokens_details: { cached_tokens: 12000, cache_write_tokens: 3000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 0 } }, output_tokens: 42 },
    },
    "gpt-6.3-astra",
  );
  assert.deepEqual(message, {
    id: "msg_resp_1",
    type: "message",
    role: "assistant",
    model: "gpt-6.3-astra",
    content: [
      { type: "text", text: "Let me look." },
      { type: "tool_use", id: "call_9", name: "Read", input: { file_path: "a.md" } },
    ],
    stop_reason: "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 0, cache_read_input_tokens: 12000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 0 }, output_tokens: 42 },
  });
  assert.equal(toMessage({ id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "Done." }] }] }, "m").stop_reason, "end_turn");
  assert.equal(toMessage({ id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }, "m").stop_reason, "max_tokens");
});

test("usage: the uncached input is what is left of input_tokens; a 12-hour write counts as the 1-hour one; a usage without details has no writes", () => {
  assert.deepEqual(usageOf({ input_tokens: 12000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 12000, cache_write_tokens_details: { ttl_30m_tokens: 2000, ttl_12h_tokens: 10000 } }, output_tokens: 5 }, 0), {
    input_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 12000,
    cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 10000 },
    output_tokens: 5,
  });
  assert.deepEqual(usageOf({ input_tokens: 500, input_tokens_details: { cached_tokens: 128 }, output_tokens: 7 }, 2), {
    input_tokens: 372,
    cache_read_input_tokens: 128,
    cache_creation_input_tokens: 0,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    output_tokens: 7,
    server_tool_use: { web_search_requests: 2 },
  });
});

/** The Messages events a stream translator writes for `events`, parsed, and whether end() was called after them. */
function streamed(events: Json[], end = false): Json[] {
  const frames: string[] = [];
  const t = streamTranslator("gpt-6.3-astra", (f) => frames.push(f), (m) => m.replace("SECRET", "[redacted]"));
  for (const e of events) t.event(e);
  if (end) t.end();
  return frames.map((f) => {
    const [event, data] = f.trimEnd().split("\n");
    const parsed = JSON.parse((data ?? "").slice("data: ".length)) as Json;
    assert.equal(event, `event: ${String(parsed.type)}`);
    return parsed;
  });
}

test("a stream: reasoning, text deltas and a tool call's argument deltas become Messages events, ending with the stop reason and usage", () => {
  const events = streamed([
    { type: "response.created", response: { id: "resp_s" } },
    { type: "response.output_item.done", item: { type: "reasoning", id: "rs_1", encrypted_content: "ENC", summary: [] } },
    { type: "response.output_text.delta", item_id: "msg_1", content_index: 0, delta: "Hel" },
    { type: "response.output_text.delta", item_id: "msg_1", content_index: 0, delta: "lo" },
    { type: "response.output_text.done", item_id: "msg_1", content_index: 0 },
    { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "Read" } },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '{"file_path":' },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: '"a"}' },
    { type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "Read", arguments: '{"file_path":"a"}' } },
    { type: "response.completed", response: { id: "resp_s", status: "completed", output: [{ type: "function_call" }], usage: { input_tokens: 10, output_tokens: 3 } } },
  ]);
  assert.deepEqual(
    events.map((e) => e.type),
    ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"],
  );
  assert.equal(((events[1] as Json).content_block as Json).type, "thinking");
  assert.equal(((events[2] as Json).delta as Json).type, "signature_delta");
  assert.deepEqual([events[5], events[6]].map((e) => ((e as Json).delta as Json).text), ["Hel", "lo"]);
  assert.deepEqual((events[8] as Json).content_block, { type: "tool_use", id: "call_1", name: "Read", input: {} });
  assert.deepEqual([events[9], events[10]].map((e) => ((e as Json).delta as Json).partial_json), ['{"file_path":', '"a"}']);
  assert.deepEqual(events[12], {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 3 },
  });
});

test("a stream that fails, or that ends before the response completed, ends with an error event, redacted, and nothing after it", () => {
  const failed = streamed([{ type: "response.created" }, { type: "response.failed", response: { error: { message: "bad key SECRET" } } }, { type: "response.output_text.delta", item_id: "m", content_index: 0, delta: "late" }]);
  assert.deepEqual(failed.map((e) => e.type), ["message_start", "error"]);
  assert.deepEqual(failed[1], { type: "error", error: { type: "api_error", message: "bad key [redacted]" } });
  const cut = streamed([{ type: "response.created" }, { type: "response.output_text.delta", item_id: "m", content_index: 0, delta: "Hal" }], true);
  assert.equal(cut.at(-1)?.type, "error");
  assert.ok(!cut.some((e) => e.type === "message_stop"));
  const whole = streamed([{ type: "response.completed", response: { status: "completed", output: [], usage: {} } }], true);
  assert.deepEqual(whole.map((e) => e.type), ["message_start", "message_delta", "message_stop"], "end() after a completed response adds nothing");
  const incomplete = streamed([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] } }]);
  assert.equal(((incomplete.at(-2) as Json).delta as Json).stop_reason, "max_tokens");
});

test("dropped on purpose: documents, citations, cache_control, other server tools and their blocks, and thinking another provider signed", () => {
  const out = toResponsesRequest({
    model: "gpt-6-luna",
    tools: [READ_TOOL, { type: "web_fetch_20250910", name: "web_fetch" }, { type: "code_execution_20250825", name: "code_execution" }],
    messages: [
      { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }, { type: "text", text: "Summarise", cache_control: { type: "ephemeral" } }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Claude's", signature: "EqQBCkYIBxgCKkB" },
          { type: "text", text: "It says hi.", citations: [{ type: "page_location", cited_text: "hi", document_index: 0 }] },
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_fetch", input: { url: "https://a.example" } },
          { type: "web_fetch_tool_result", tool_use_id: "srvtoolu_1", content: { type: "web_fetch_result" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "document", source: PNG }] }] },
    ],
  });
  assert.deepEqual(out.tools, [{ type: "function", name: "Read", description: "Reads a file.", parameters: READ_TOOL.input_schema, strict: false }]);
  assert.deepEqual(out.input, [
    { role: "user", content: [{ type: "input_text", text: "Summarise" }] },
    { role: "assistant", content: [{ type: "output_text", text: "It says hi." }] },
    { type: "function_call_output", call_id: "x", output: "(no output)" },
  ]);
  const forged = { type: "thinking", thinking: "", signature: `oai1:${Buffer.from(JSON.stringify({ type: "function_call", name: "x" })).toString("base64")}` };
  const kept = toResponsesRequest({ model: "m", messages: [{ role: "assistant", content: [forged, { type: "thinking", thinking: "", signature: "oai1:%%%" }] }] });
  assert.deepEqual(kept.input, [], "a signature that carries no reasoning item, or no JSON, is dropped");
});
