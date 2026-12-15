// Turns an Anthropic Messages request into an OpenAI Responses request, and the Responses answer (streamed or whole) back
// into a Messages answer (#587, #602): OpenAI serves no Messages endpoint, so GPT reaches the Agent SDK only through this
// layer, which server.ts runs on loopback in Alfred's own process. It covers what Alfred's loop sends: text, images (in a
// message or in a tool result), client tools (deferred ones travel as an additional_tools item right after the tool result
// whose tool_reference loaded them, so the top-level tools and the cached prefix stay fixed), tool calls and results, the server-side web search, and reasoning, which goes back to OpenAI as its encrypted item carried in the thinking
// block's signature. Dropped on purpose: document blocks (the openai profile has pdfDocuments false, so a whole PDF is never
// Read), citations, cache_control, the other server tools (web fetch, code execution and the like) and their blocks in the
// history, and thinking blocks another provider signed. Caching is OpenAI's implicit mode (#622): the system text is a
// developer message, which implicit mode caches, and no prompt_cache_options or breakpoint is sent, because explicit mode
// turns the implicit breakpoints off and allows four writes a request; the 30-minute default lifetime is what the price
// rows' cacheWrite5m carries. Pure: no I/O.

type Json = Record<string, unknown>;
type Block = Json & { type: string };

const SIGNATURE_PREFIX = "oai1:";

/** The Responses request for a Messages request. */
export function toResponsesRequest(body: Json): Json {
  const system = typeof body.system === "string" ? body.system : Array.isArray(body.system) ? (body.system as Block[]).filter((b) => b.type === "text").map((b) => String(b.text)).join("\n\n") : "";
  const messages = (body.messages as { role: string; content: string | Block[] }[]) ?? [];
  const defs = new Map<string, Json>();
  for (const t of (body.tools as Json[] | undefined) ?? []) {
    if (t.input_schema && typeof t.name === "string") defs.set(t.name, { type: "function", name: t.name, description: String(t.description ?? ""), parameters: t.input_schema, strict: false });
  }
  const deferred = new Set((((body.tools as Json[] | undefined) ?? []).filter((t) => t.defer_loading === true)).map((t) => String(t.name)));
  const loaded = new Set<string>();
  // The system text goes first in `input` as a developer message: text in `instructions` is billed uncached on every request
  // and cannot carry a breakpoint, while OpenAI's implicit mode caches up to the initial developer messages.
  const input: Json[] = system ? [{ role: "developer", content: [{ type: "input_text", text: system }] }] : [];
  for (const m of messages) {
    const blocks: Block[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
    if (m.role === "assistant") {
      let text: Json[] = [];
      const flush = () => {
        if (text.length) input.push({ role: "assistant", content: text });
        text = [];
      };
      for (const b of blocks) {
        if (b.type === "text" && String(b.text)) text.push({ type: "output_text", text: String(b.text) });
        else if (b.type === "tool_use") {
          flush();
          input.push({ type: "function_call", call_id: String(b.id), name: String(b.name), arguments: JSON.stringify(b.input ?? {}) });
        } else if (b.type === "thinking" && typeof b.signature === "string" && b.signature.startsWith(SIGNATURE_PREFIX)) {
          const item = carriedReasoning(b.signature);
          if (!item) continue;
          flush();
          input.push(item);
        }
      }
      flush();
      continue;
    }
    // A user turn: tool results first (each a function_call_output), then one message with the text and every image,
    // the tool results' images included (a function_call_output takes text).
    const content: Json[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        const parts: Block[] = typeof b.content === "string" ? [{ type: "text", text: b.content }] : ((b.content as Block[] | undefined) ?? []);
        const texts: string[] = [];
        const added: Json[] = [];
        for (const p of parts) {
          if (p.type === "text") texts.push(String(p.text));
          else if (p.type === "image") {
            texts.push("[image attached below]");
            content.push(image(p));
          } else if (p.type === "tool_reference") {
            const def = defs.get(String(p.tool_name));
            if (def && deferred.has(String(p.tool_name)) && !loaded.has(String(p.tool_name))) {
              loaded.add(String(p.tool_name));
              added.push(def);
            }
            texts.push(`Tool ${String(p.tool_name)} is now loaded and can be called.`);
          }
        }
        input.push({ type: "function_call_output", call_id: String(b.tool_use_id), output: `${b.is_error ? "Error: " : ""}${texts.join("\n") || "(no output)"}` });
        if (added.length) input.push({ type: "additional_tools", role: "developer", tools: added });
      } else if (b.type === "text") content.push({ type: "input_text", text: String(b.text) });
      else if (b.type === "image") content.push(image(b));
    }
    if (content.length) input.push({ role: "user", content });
  }

  const tools: Json[] = [];
  for (const t of (body.tools as Json[] | undefined) ?? []) {
    if (typeof t.type === "string" && t.type.startsWith("web_search")) tools.push({ type: "web_search" });
    else if (t.input_schema && t.defer_loading !== true) tools.push(defs.get(String(t.name)) as Json);
  }
  const choice = body.tool_choice as Json | undefined;
  const toolChoice =
    choice?.type === "any" ? "required" : choice?.type === "none" ? "none" : choice?.type === "tool" ? { type: "function", name: String(choice.name) } : undefined;
  const thinking = body.thinking as Json | undefined;
  return {
    model: body.model,
    input,
    ...(tools.length ? { tools, ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}),
    ...(typeof body.max_tokens === "number" ? { max_output_tokens: Math.max(body.max_tokens, 16) } : {}),
    ...(thinking && thinking.type !== "disabled" ? { reasoning: { effort: "medium" } } : {}),
    include: ["reasoning.encrypted_content"],
    store: false,
    stream: body.stream === true,
  };
}

/** The reasoning item a thinking block's signature carries, rebuilt with only a reasoning item's fields; undefined when it is no such item. */
function carriedReasoning(signature: string): Json | undefined {
  try {
    const item = JSON.parse(Buffer.from(signature.slice(SIGNATURE_PREFIX.length), "base64").toString("utf8")) as Json;
    if (item.type !== "reasoning" || typeof item.encrypted_content !== "string") return undefined;
    return { type: "reasoning", ...(typeof item.id === "string" ? { id: item.id } : {}), encrypted_content: item.encrypted_content, summary: [] };
  } catch {
    return undefined;
  }
}

function image(b: Block): Json {
  const source = b.source as Json;
  return { type: "input_image", image_url: source.type === "url" ? String(source.url) : `data:${String(source.media_type)};base64,${String(source.data)}` };
}

/**
 * The Messages usage for a Responses usage. OpenAI counts every input token in input_tokens: the cached ones
 * (input_tokens_details.cached_tokens) and, from GPT-5.6 on, the ones written to the cache (cache_write_tokens, split by
 * lifetime in cache_write_tokens_details), each billed at its own rate. Messages counts the three apart, so the uncached
 * input is what is left; a 30-minute write goes where Messages has its 5-minute one and a 12-hour write where it has its
 * 1-hour one, matching the cacheWrite5m and cacheWrite1h of the openai price rows (pricing.ts).
 */
export function usageOf(u: Json | undefined, searches: number): Json {
  const details = (u?.input_tokens_details as Json | undefined) ?? {};
  const input = Number(u?.input_tokens ?? 0);
  const cached = Number(details.cached_tokens ?? 0);
  const written = Number(details.cache_write_tokens ?? 0);
  const byTtl = details.cache_write_tokens_details as Json | undefined;
  const long = Number(byTtl?.ttl_12h_tokens ?? 0);
  return {
    input_tokens: Math.max(0, input - cached - written),
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: written,
    cache_creation: { ephemeral_5m_input_tokens: written - long, ephemeral_1h_input_tokens: long },
    output_tokens: Number(u?.output_tokens ?? 0),
    ...(searches ? { server_tool_use: { web_search_requests: searches } } : {}),
  };
}

function stopReason(r: Json): string {
  const output = (r.output as Json[] | undefined) ?? [];
  if (output.some((o) => o.type === "function_call")) return "tool_use";
  if (r.status === "incomplete" && (r.incomplete_details as Json | undefined)?.reason === "max_output_tokens") return "max_tokens";
  return "end_turn";
}

function thinkingBlock(item: Json): Block {
  const summary = ((item.summary as Json[] | undefined) ?? []).map((s) => String(s.text ?? "")).join("\n");
  const carried = { type: "reasoning", id: item.id, encrypted_content: item.encrypted_content, summary: [] };
  return { type: "thinking", thinking: summary, signature: SIGNATURE_PREFIX + Buffer.from(JSON.stringify(carried)).toString("base64") };
}

/** The web search's calls and its sources, as the server tool blocks of a Messages answer. */
function searchBlocks(r: Json): Block[] {
  const output = (r.output as Json[] | undefined) ?? [];
  const calls = output.filter((o) => o.type === "web_search_call");
  if (!calls.length) return [];
  const sources = new Map<string, string>();
  for (const o of output) {
    if (o.type !== "message") continue;
    for (const c of (o.content as Json[] | undefined) ?? []) {
      for (const a of (c.annotations as Json[] | undefined) ?? []) if (a.type === "url_citation") sources.set(String(a.url), String(a.title ?? a.url));
    }
    for (const call of calls) for (const s of (((call.action as Json | undefined)?.sources as Json[] | undefined) ?? [])) if (s.url) sources.set(String(s.url), String(s.title ?? s.url));
  }
  const results = [...sources].map(([url, title]) => ({ type: "web_search_result", url, title, encrypted_content: "", page_age: null }));
  return calls.flatMap((call, i) => {
    const id = `srvtoolu_${String(call.id ?? i)}`;
    const query = String((call.action as Json | undefined)?.query ?? "");
    return [
      { type: "server_tool_use", id, name: "web_search", input: { query } },
      { type: "web_search_tool_result", tool_use_id: id, content: i === calls.length - 1 ? results : [] },
    ];
  });
}

/** The Messages answer for a whole Responses answer. */
export function toMessage(r: Json, model: string): Json {
  const content: Block[] = [];
  for (const o of (r.output as Json[] | undefined) ?? []) {
    if (o.type === "reasoning") content.push(thinkingBlock(o));
    else if (o.type === "message") {
      for (const c of (o.content as Json[] | undefined) ?? []) if (c.type === "output_text") content.push({ type: "text", text: String(c.text) });
    } else if (o.type === "function_call") content.push({ type: "tool_use", id: String(o.call_id), name: String(o.name), input: JSON.parse(String(o.arguments || "{}")) as Json });
  }
  content.push(...searchBlocks(r));
  const searches = ((r.output as Json[] | undefined) ?? []).filter((o) => o.type === "web_search_call").length;
  return { id: `msg_${String(r.id)}`, type: "message", role: "assistant", model, content, stop_reason: stopReason(r), stop_sequence: null, usage: usageOf(r.usage as Json, searches) };
}

/**
 * A stream that turns Responses events into Messages events; `write` gets each SSE frame, and `redact` each error message
 * that goes out. A stream ends with message_stop, or with an error event: when the upstream fails, and when `end()` is
 * called before the response completed (the upstream stream broke off), so the CLI never takes a cut answer for a whole one.
 */
export function streamTranslator(model: string, write: (frame: string) => void, redact: (message: string) => string = (m) => m) {
  const send = (type: string, data: Json) => write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const fail = (message: string) => {
    done = true;
    send("error", { error: { type: "api_error", message: redact(message) } });
  };
  let done = false;
  let next = 0;
  const open = new Map<string, number>();
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    send("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  };
  const block = (key: string, content: Block) => {
    const index = next++;
    open.set(key, index);
    send("content_block_start", { index, content_block: content });
    return index;
  };
  const close = (key: string) => {
    const index = open.get(key);
    if (index === undefined) return;
    send("content_block_stop", { index });
    open.delete(key);
  };
  const whole = (content: Block) => {
    const index = next++;
    const { thinking, signature, ...rest } = content;
    if (content.type === "thinking") {
      send("content_block_start", { index, content_block: { ...rest, thinking: "" } });
      if (thinking) send("content_block_delta", { index, delta: { type: "thinking_delta", thinking } });
      send("content_block_delta", { index, delta: { type: "signature_delta", signature } });
    } else send("content_block_start", { index, content_block: content });
    send("content_block_stop", { index });
  };
  return {
    /** The upstream stream is over: an error event if the response never completed. */
    end(): void {
      if (!done) fail("the upstream stream ended before the response completed");
    },
    /** One Responses event; nothing more goes out once the stream has ended. */
    event(e: Json): void {
      if (done) return;
      const type = String(e.type);
      if (type === "response.created") start();
      else if (type === "response.output_text.delta") {
        start();
        const key = `text:${String(e.item_id)}:${String(e.content_index)}`;
        const index = open.get(key) ?? block(key, { type: "text", text: "" });
        send("content_block_delta", { index, delta: { type: "text_delta", text: String(e.delta) } });
      } else if (type === "response.output_text.done") close(`text:${String(e.item_id)}:${String(e.content_index)}`);
      else if (type === "response.output_item.added" && (e.item as Json).type === "function_call") {
        start();
        const item = e.item as Json;
        block(`call:${String(item.id)}`, { type: "tool_use", id: String(item.call_id), name: String(item.name), input: {} });
      } else if (type === "response.function_call_arguments.delta") {
        const index = open.get(`call:${String(e.item_id)}`);
        if (index !== undefined) send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: String(e.delta) } });
      } else if (type === "response.output_item.done") {
        const item = e.item as Json;
        if (item.type === "function_call") close(`call:${String(item.id)}`);
        else if (item.type === "reasoning") {
          start();
          whole(thinkingBlock(item));
        }
      } else if (type === "response.completed" || type === "response.incomplete") {
        start();
        for (const key of [...open.keys()]) close(key);
        const r = e.response as Json;
        for (const b of searchBlocks(r)) whole(b);
        const searches = ((r.output as Json[] | undefined) ?? []).filter((o) => o.type === "web_search_call").length;
        send("message_delta", { delta: { stop_reason: stopReason(r), stop_sequence: null }, usage: usageOf(r.usage as Json, searches) });
        send("message_stop", {});
        done = true;
      } else if (type === "response.failed" || type === "error") {
        const err = ((e.response as Json | undefined)?.error as Json | undefined) ?? (e.error as Json | undefined) ?? e;
        fail(String(err.message ?? "upstream error"));
      }
    },
  };
}
