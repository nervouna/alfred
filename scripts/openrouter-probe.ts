// Probes whether a model behind OpenRouter's Anthropic-compatible endpoint can run Alfred's agent loop (#587): the
// handler-smoke scenarios attach, ask and background, and eight direct checks of what the loop relies on, each a query
// through agentEnv() and managedPricingArgs() of src/agent/config.ts on an `openrouter` profile that
// openrouter-profile.ts registers at runtime. Nothing under src/ changes.
//
// usage: PROBE_BASE_URL=<base> PROBE_HEADERS=<headers> node scripts/openrouter-probe.ts --model <id> [--api anthropic|openai]
//          [--sub-model <id>] [--check <name>]... [--cap <usd>] [--ledger <file>]
//   PROBE_BASE_URL   --api anthropic (default): an Anthropic-compatible base URL (OpenRouter's, or a gateway's prefix for it).
//                    --api openai: OpenAI's own API (https://api.openai.com/v1, or a gateway's prefix for it); OpenAI serves no
//                    Messages endpoint, so the proxy turns each Messages request into a /responses request and the answer back
//                    (src/agent/openai/translate.ts), and prices the models at OpenRouter's public list, which passes OpenAI's through
//   PROBE_HEADERS    optional: extra request headers as newline-separated `Name: value` pairs, as ANTHROPIC_CUSTOM_HEADERS
//                    takes them; CF_ID and CF_SECRET, when set, become Cloudflare Access's two headers
//   PROBE_API_KEY    optional: sent as x-api-key (anthropic) or a bearer token (openai); without it the upstream is expected
//                    to add the key itself
//   --model          the model ID under test (OpenRouter's, or OpenAI's with --api openai); every tier runs on it
//   --sub-model      the model the haiku tier maps to in the subagent check (default: --model)
//   --check          smoke-attach, smoke-ask, smoke-background, subagent, websearch, toolsearch, image, structured,
//                    resume, cost, ttft (default: all, in that order)
//   --cap            stop forwarding once the ledger's total reaches this many USD (default 3: requests already in flight
//                    still finish, and background runs several at once)
//   --ledger         a JSONL file of every request's usage and price, summed across invocations (default: in the scratch dir)
//
// The base URL and the headers are read once and removed from the environment: the SDK and every child process see only
// a proxy on 127.0.0.1, which adds the headers, forwards, and records per request the model, the status, the usage, any
// cost figure the upstream returns, the time to the first streamed text and whether tools were sent deferred. It never
// prints or writes the base URL or a header value. Each check runs in a child process (`node --import
// ./scripts/openrouter-profile.ts`) with its own scratch ALFRED_STATE_DIR and ALFRED_WORKSPACE, priced at the model's list
// prices from the upstream's /v1/models (the `cost` check also runs one query unpriced, to see the SDK's own basis). The
// spend is the ledger's sum of what the upstream says each request cost (OpenRouter's usage.cost), or of the
// tokens at those list prices where it says nothing; the run ends with a table per check and that sum.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { z } from "zod";

import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";

import { streamTranslator, toMessage, toResponsesRequest } from "../src/agent/openai/translate.ts";
import type { ModelUsage, Options, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

const CHECKS = ["smoke-attach", "smoke-ask", "smoke-background", "subagent", "websearch", "toolsearch", "image", "structured", "resume", "cost", "ttft"] as const;
type Check = (typeof CHECKS)[number];
const CHILD_DEADLINE_MS = 15 * 60_000;
const QUERY_BUDGET_USD = 1;
const OPENROUTER_PUBLIC = "https://openrouter.ai/api";

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const flags = (name: string) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1] as string] : []));

/** The usage and price of one request the proxy forwarded. */
interface Entry {
  at: string;
  check: string;
  model: string;
  status: number;
  stream: boolean;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  webSearches: number;
  /** USD charged: the upstream's own cost figure when it gives one, else listUsd. */
  usd: number;
  /** USD: the tokens at the model's list prices. */
  listUsd?: number;
  /** The upstream's own cost figure, when its usage carries one. */
  upstreamCost?: number;
  /** Milliseconds from the request to the first text delta. */
  ttftMs?: number;
  /** Tools sent with defer_loading, and all tools sent. */
  deferred: number;
  tools: number;
  /** Server tool blocks in the response (web search), and their error codes. */
  serverTools: string[];
  error?: string;
}

/** The list prices of one model, USD per token, as /v1/models gives them. */
interface ListPrice {
  prompt: number;
  completion: number;
  cacheRead: number;
  cacheWrite: number;
  webSearch: number;
}

/** What a child reports in its last line. */
interface ChildResult {
  check: string;
  pass: boolean;
  evidence: string;
  modelUsage?: Record<string, ModelUsage>[];
  costBasis?: string[];
  extra?: Record<string, unknown>;
}

if (argv[0] === "--child") await child(argv[1] as Check);
else await parent();

// ---------------------------------------------------------------- parent: the proxy and the children

async function parent(): Promise<void> {
  const model = flag("--model");
  if (!model) throw new Error("--model <model ID> is required");
  const api = flag("--api") ?? "anthropic";
  if (api !== "anthropic" && api !== "openai") throw new Error("--api is anthropic or openai");
  const subModel = flag("--sub-model") ?? model;
  const checks = (flags("--check").length ? flags("--check") : [...CHECKS]) as Check[];
  for (const c of checks) if (!CHECKS.includes(c)) throw new Error(`unknown check ${c}; one of ${CHECKS.join(", ")}`);
  const cap = Number(flag("--cap") ?? "3");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "or-probe-"));
  const ledgerPath = flag("--ledger") ?? path.join(scratch, "ledger.jsonl");

  // The route: read once, then gone from the environment the children inherit.
  const base = (process.env.PROBE_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("PROBE_BASE_URL must be set");
  const extra: Record<string, string> = {};
  for (const line of (process.env.PROBE_HEADERS ?? "").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) extra[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (process.env.CF_ID && process.env.CF_SECRET) {
    extra["CF-Access-Client-Id"] = process.env.CF_ID;
    extra["CF-Access-Client-Secret"] = process.env.CF_SECRET;
  }
  if (process.env.PROBE_API_KEY) {
    if (api === "openai") extra.authorization = `Bearer ${process.env.PROBE_API_KEY}`;
    else extra["x-api-key"] = process.env.PROBE_API_KEY;
  }
  const secrets = [base, new URL(base).host, ...Object.values(extra)].filter((s) => s.length >= 6);
  const redact = (text: string) => secrets.reduce((t, s) => t.split(s).join("<redacted>"), text);
  for (const v of ["PROBE_BASE_URL", "PROBE_HEADERS", "PROBE_API_KEY", "CF_ID", "CF_SECRET"]) delete process.env[v];

  // OpenAI's model list has no prices: its models' list prices come from OpenRouter's public list, which passes them through.
  const prices =
    api === "openai"
      ? Object.fromEntries(Object.entries(await listPrices(OPENROUTER_PUBLIC, {}, [model, subModel].map((m) => `openai/${m}`))).map(([id, p]) => [id.slice("openai/".length), p]))
      : await listPrices(base, extra, [model, subModel]);
  const ledger: Entry[] = fs.existsSync(ledgerPath)
    ? fs.readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry)
    : [];
  const spent = () => ledger.reduce((s, e) => s + e.usd, 0);
  console.log(`[probe] model=${model} sub=${subModel} cap=$${cap} ledger=${ledgerPath} spent so far=$${spent().toFixed(4)}`);
  for (const [id, p] of Object.entries(prices)) {
    console.log(`[price] ${id} per 1M: in $${p.prompt * 1e6} out $${p.completion * 1e6} cacheRead $${p.cacheRead * 1e6} cacheWrite $${p.cacheWrite * 1e6} search $${p.webSearch}`);
  }

  let current = "";
  const record = (e: Entry) => {
    ledger.push(e);
    fs.appendFileSync(ledgerPath, `${JSON.stringify(e)}\n`);
    const cost = e.upstreamCost === undefined ? "" : ` upstreamCost=$${e.upstreamCost} list=$${(e.listUsd ?? 0).toFixed(4)}`;
    const ttft = e.ttftMs === undefined ? "" : ` ttft=${e.ttftMs}ms`;
    const st = e.serverTools.length ? ` server=${e.serverTools.join(",")}` : "";
    console.log(
      `[req] ${e.check} ${e.model} ${e.status}${e.stream ? " sse" : ""} in=${e.input} cr=${e.cacheRead} cw=${e.cacheWrite} out=${e.output} tools=${e.tools}/deferred=${e.deferred} $${e.usd.toFixed(4)}${cost}${ttft}${st}${e.error ? ` error=${e.error}` : ""} total=$${spent().toFixed(4)}`,
    );
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const started = Date.now();
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        // No JSON body (a GET).
      }
      const tools = Array.isArray(body.tools) ? (body.tools as Record<string, unknown>[]) : [];
      const entry: Entry = {
        at: new Date().toISOString(),
        check: current,
        model: typeof body.model === "string" ? body.model : `${req.method} ${req.url?.split("?")[0]}`,
        status: 0,
        stream: body.stream === true,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        webSearches: 0,
        usd: 0,
        deferred: tools.filter((t) => t.defer_loading === true).length,
        tools: tools.length,
        serverTools: [],
      };
      if (spent() >= cap) {
        entry.error = "probe cap reached";
        record(entry);
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "probe: spend cap reached" } }));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined || ["host", "connection", "content-length", "accept-encoding", "transfer-encoding", "x-api-key", "authorization"].includes(k)) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      Object.assign(headers, extra, { "accept-encoding": "identity" });
      const url = req.url ?? "";
      const finish = (text: string) => {
        readUsage(entry, text);
        const p = prices[entry.model];
        if (p) entry.listUsd = entry.input * p.prompt + entry.cacheRead * p.cacheRead + entry.cacheWrite * p.cacheWrite + entry.output * p.completion + entry.webSearches * p.webSearch;
        else if (entry.status === 200) entry.error = `no list price for ${entry.model}`;
        // What the upstream charged when it says so (OpenRouter does, and may route to a provider dearer than the listed price); else the list price.
        entry.usd = entry.upstreamCost ?? entry.listUsd ?? 0;
      };
      if (api === "openai") {
        // OpenAI's own API: a Messages request goes to /responses through the translator; nothing else is forwarded.
        if (/^\/v1\/messages\/count_tokens/.test(url)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }));
          return;
        }
        if (!/^\/v1\/messages(\?|$)/.test(url)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const upHeaders = { ...extra, "content-type": "application/json", "accept-encoding": "identity" };
        // The translated answer so far, kept outside the handler so that a stream cut short is still accounted for.
        let text = "";
        fetch(`${base}/responses`, { method: "POST", headers: upHeaders, body: JSON.stringify(toResponsesRequest(body)) })
          .then(async (up) => {
            entry.status = up.status;
            if (!up.ok) {
              const message = redact((await up.text()).slice(0, 500)).replace(/\s+/g, " ");
              entry.error = message.slice(0, 300);
              record(entry);
              res.writeHead(up.status, { "content-type": "application/json" });
              res.end(JSON.stringify({ type: "error", error: { type: up.status === 429 ? "rate_limit_error" : up.status >= 500 ? "api_error" : "invalid_request_error", message } }));
              return;
            }
            if (!entry.stream) {
              const message = toMessage((await up.json()) as Record<string, unknown>, entry.model);
              res.writeHead(200, { "content-type": "application/json" });
              text = JSON.stringify(message);
              res.end(text);
              finish(text);
              record(entry);
              return;
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const translator = streamTranslator(entry.model, (frame) => {
              if (entry.ttftMs === undefined && frame.includes('"text_delta"')) entry.ttftMs = Date.now() - started;
              res.write(frame);
              text += frame;
            });
            const decoder = new TextDecoder();
            let buffer = "";
            const feed = (frame: string) => {
              const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
              if (!data || data === "[DONE]") return;
              try {
                translator.event(JSON.parse(data) as Record<string, unknown>);
              } catch (err) {
                entry.error = `translate: ${String(err).slice(0, 200)}`;
              }
            };
            for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
              buffer += decoder.decode(chunk, { stream: true });
              let cut: number;
              while ((cut = buffer.indexOf("\n\n")) >= 0) {
                feed(buffer.slice(0, cut));
                buffer = buffer.slice(cut + 2);
              }
            }
            if (buffer.trim()) feed(buffer);
            res.end();
            finish(text);
            const failed = /"type":"error"/.exec(text);
            if (failed && !entry.error) entry.error = redact(text.slice(failed.index, failed.index + 300));
            record(entry);
          })
          .catch((err: unknown) => {
            // Responses reports usage only when it completes, so a stream cut before that leaves none to count.
            if (text) finish(text);
            entry.error = redact(String(err));
            record(entry);
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
        return;
      }
      // The answer so far, kept outside the handler so that a stream cut short is still accounted for.
      let text = "";
      fetch(`${base}${url}`, { method: req.method, headers, body: raw.length ? raw : undefined })
        .then(async (up) => {
          entry.status = up.status;
          const out: Record<string, string> = {};
          up.headers.forEach((v, k) => {
            if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v;
          });
          res.writeHead(up.status, out);
          if (up.body) {
            const decoder = new TextDecoder();
            for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
              res.write(chunk);
              const piece = decoder.decode(chunk, { stream: true });
              if (entry.ttftMs === undefined && /"type":\s*"text_delta"/.test(piece)) entry.ttftMs = Date.now() - started;
              text += piece;
            }
          }
          res.end();
          if (/^\/v1\/messages(\?|$)/.test(url)) finish(text);
          if (up.status >= 400) entry.error = redact(text.slice(0, 300)).replace(/\s+/g, " ");
          record(entry);
        })
        .catch((err: unknown) => {
          if (text && /^\/v1\/messages(\?|$)/.test(url)) finish(text);
          entry.error = redact(String(err));
          record(entry);
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const pricing = {
    models: Object.fromEntries(
      Object.entries(prices).map(([id, p]) => [
        id,
        { input: p.prompt * 1e6, output: p.completion * 1e6, cacheRead: p.cacheRead * 1e6, cacheWrite5m: p.cacheWrite * 1e6, cacheWrite1h: p.cacheWrite * 1e6 },
      ]),
    ),
    webSearchUsd: prices[model]?.webSearch ?? 0,
  };

  const results: (ChildResult & { usd: number; requests: number; errors: number })[] = [];
  for (const check of checks) {
    if (spent() >= cap) {
      console.log(`[probe] cap of $${cap} reached; ${check} and the rest not run`);
      break;
    }
    current = check;
    const before = ledger.length;
    const dir = fs.mkdtempSync(path.join(scratch, `${check}-`));
    fs.mkdirSync(path.join(dir, "state"));
    fs.mkdirSync(path.join(dir, "workspace"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ALFRED_PROVIDER: "openrouter",
      ALFRED_OPENROUTER_API_KEY: "placeholder",
      ALFRED_STATE_DIR: path.join(dir, "state"),
      ALFRED_WORKSPACE: path.join(dir, "workspace"),
      PROBE_PROXY_URL: `http://127.0.0.1:${port}`,
      PROBE_MODEL: model,
      PROBE_PRICING: JSON.stringify(pricing),
      ...(check === "subagent" ? { PROBE_SUB_MODEL: subModel } : {}),
    };
    const smoke = check.startsWith("smoke-") ? check.slice("smoke-".length) : undefined;
    const script = smoke ? ["scripts/handler-smoke.ts", smoke] : ["scripts/openrouter-probe.ts", "--child", check];
    console.log(`\n[check] ${check} (${dir})`);
    const { code, output } = await run(["--import", "./scripts/openrouter-profile.ts", ...script], env, redact);
    const mine = ledger.slice(before);
    const usd = mine.reduce((s, e) => s + e.usd, 0);
    const errors = mine.filter((e) => e.status >= 400 || e.status === 0).length;
    const result = smoke ? judgeSmoke(check, code, output) : parseChild(check, code, output);
    results.push({ ...result, usd, requests: mine.length, errors });
    console.log(`[result] ${check} ${result.pass ? "PASS" : "FAIL"} $${usd.toFixed(4)} requests=${mine.length} errors=${errors}: ${result.evidence}`);
  }
  server.close();

  console.log(`\n## ${model}${subModel !== model ? ` (subagent: ${subModel})` : ""}\n`);
  console.log("| check | result | spend | requests (errors) | evidence |\n|---|---|---|---|---|");
  for (const r of results) console.log(`| ${r.check} | ${r.pass ? "pass" : "**fail**"} | $${r.usd.toFixed(4)} | ${r.requests} (${r.errors}) | ${r.evidence.replace(/\|/g, "\\|")} |`);
  const upstream = ledger.filter((e) => e.upstreamCost !== undefined);
  console.log(`\nupstream cost figure: ${upstream.length} of ${ledger.length} requests carried one${upstream.length ? `, summing $${upstream.reduce((s, e) => s + (e.upstreamCost ?? 0), 0).toFixed(4)}` : ""}`);
  console.log(`ledger total (all invocations): $${spent().toFixed(4)}`);
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

/** The list prices of the models, from the upstream's /v1/models. */
async function listPrices(base: string, headers: Record<string, string>, models: string[]): Promise<Record<string, ListPrice>> {
  const res = await fetch(`${base}/v1/models`, { headers });
  if (!res.ok) throw new Error(`/v1/models answered ${res.status}`);
  const list = (await res.json()) as { data: { id: string; pricing?: Record<string, string> }[] };
  const out: Record<string, ListPrice> = {};
  for (const id of models) {
    const p = list.data.find((m) => m.id === id)?.pricing;
    if (!p) throw new Error(`${id} is not in the upstream's model list`);
    const n = (k: string) => Number(p[k] ?? 0);
    out[id] = { prompt: n("prompt"), completion: n("completion"), cacheRead: n("input_cache_read") || n("prompt"), cacheWrite: n("input_cache_write") || n("prompt"), webSearch: n("web_search") };
  }
  return out;
}

/** Fills in the entry's usage from a Messages response, streamed or whole. */
function readUsage(entry: Entry, text: string): void {
  const events: Record<string, unknown>[] = [];
  if (entry.stream) {
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        events.push(JSON.parse(line.slice(5)) as Record<string, unknown>);
      } catch {
        // A keep-alive or a partial line.
      }
    }
  } else {
    try {
      const m = JSON.parse(text) as Record<string, unknown>;
      events.push({ type: "message_start", message: m });
      for (const block of (m.content as Record<string, unknown>[] | undefined) ?? []) events.push({ type: "content_block_start", content_block: block });
    } catch {
      return;
    }
  }
  const take = (u: Record<string, unknown> | undefined) => {
    if (!u) return;
    const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : undefined);
    entry.input = num("input_tokens") ?? entry.input;
    entry.output = num("output_tokens") ?? entry.output;
    entry.cacheRead = num("cache_read_input_tokens") ?? entry.cacheRead;
    entry.cacheWrite = num("cache_creation_input_tokens") ?? entry.cacheWrite;
    const searches = (u.server_tool_use as Record<string, unknown> | undefined)?.web_search_requests;
    if (typeof searches === "number") entry.webSearches = searches;
    if (typeof u.cost === "number") entry.upstreamCost = u.cost;
  };
  for (const e of events) {
    if (e.type === "message_start") {
      take((e.message as Record<string, unknown>).usage as Record<string, unknown> | undefined);
    } else if (e.type === "message_delta") take(e.usage as Record<string, unknown> | undefined);
    else if (e.type === "content_block_start") {
      const b = e.content_block as Record<string, unknown>;
      if (b.type === "server_tool_use") entry.serverTools.push(`use:${String(b.name)}`);
      if (b.type === "web_search_tool_result") {
        const c = b.content as Record<string, unknown> | unknown[];
        entry.serverTools.push(Array.isArray(c) ? `results:${c.length}` : `error:${String((c as Record<string, unknown>).error_code)}`);
      }
    }
  }
}

/** Runs node with the arguments; streams its output (redacted) and returns it with the exit code. */
function run(args: string[], env: NodeJS.ProcessEnv, redact: (t: string) => string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const emit = (text: string) => {
      const clean = redact(text);
      output += clean;
      process.stdout.write(clean.replace(/^(?=.)/gm, "  "));
    };
    // Redacted a whole line at a time: a pipe's chunks can split a secret, and no secret holds a newline.
    const follow = (stream: NodeJS.ReadableStream) => {
      let pending = "";
      stream.on("data", (d: Buffer) => {
        pending += d.toString("utf8");
        const cut = pending.lastIndexOf("\n");
        if (cut < 0) return;
        emit(pending.slice(0, cut + 1));
        pending = pending.slice(cut + 1);
      });
      stream.on("end", () => {
        if (pending) emit(`${pending}\n`);
        pending = "";
      });
    };
    follow(proc.stdout);
    follow(proc.stderr);
    const timer = setTimeout(() => {
      output += "\n[probe] deadline reached, killed\n";
      proc.kill("SIGKILL");
    }, CHILD_DEADLINE_MS);
    // close, not exit: it comes after both streams have ended, so the last partial lines are in.
    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, output });
    });
  });
}

/** A handler-smoke scenario: attach and ask by their pass and fail lines; background, which has none, as #588 judged it. */
function judgeSmoke(check: string, code: number, output: string): ChildResult {
  const passes = (output.match(/^\s*\[pass\]/gm) ?? []).length;
  const fails = output.split("\n").filter((l) => /^\s*\[fail\]/.test(l)).map((l) => l.trim().slice(7, 160));
  if (check !== "smoke-background") {
    return { check, pass: code === 0 && passes > 0 && fails.length === 0, evidence: `${passes} pass, ${fails.length} fail, exit ${code}${fails.length ? `: ${fails.join("; ")}` : ""}` };
  }
  const runs = output.split("\n").filter((l) => /^\s+run-\S+ (task|subagent)/.test(l) || /^\s+\S+ (task|subagent)\S* (done|failed|stopped|running|lost)/.test(l));
  const sub = runs.filter((l) => / subagent/.test(l));
  const subDone = sub.filter((l) => / done /.test(l) && !/files=- /.test(l));
  // A subagent the model stopped itself (a duplicate it started) is its choice; one that failed or was lost is not.
  const stopped = runs.filter((l) => / stopped /.test(l));
  const bad = runs.filter((l) => !/ (done|stopped) /.test(l));
  const replies = (output.match(/\[event\][^\n]* out run=/g) ?? []).length;
  return {
    check,
    pass: code === 0 && subDone.length >= 3 && bad.length === 0,
    evidence: `${runs.length} runs, ${sub.length} subagents (${subDone.length} done with files, ${stopped.length} stopped by the model), ${bad.length} failed or lost, ${replies} replies, exit ${code}`,
  };
}

function parseChild(check: string, code: number, output: string): ChildResult {
  const line = output.split("\n").reverse().find((l) => l.trim().startsWith("RESULT "));
  if (!line) return { check, pass: false, evidence: `no result (exit ${code}): ${output.trim().split("\n").slice(-3).join(" / ").slice(0, 300)}` };
  return JSON.parse(line.trim().slice("RESULT ".length)) as ChildResult;
}

// ---------------------------------------------------------------- child: one direct check

async function child(check: Check): Promise<void> {
  const config = await import("../src/agent/config.ts");
  const { WORKSPACE_DIR } = await import("../src/store.ts");
  const word = () => `${["amber", "cobalt", "saffron", "violet", "jade"][crypto.randomInt(5)]}-${crypto.randomInt(1000, 9999)}`;

  /** One query on the profile, as Alfred would set it up; returns its messages and result. */
  const ask = async (prompt: string, options: Partial<Options> = {}) => {
    const messages: SDKMessage[] = [];
    const t0 = Date.now();
    let ttftMs: number | undefined;
    const q = query({
      prompt,
      options: {
        cwd: WORKSPACE_DIR,
        env: config.agentEnv(),
        ...config.managedPricingArgs(),
        model: config.MODELS.sonnet,
        settingSources: [],
        permissionMode: "dontAsk",
        maxBudgetUsd: QUERY_BUDGET_USD,
        maxTurns: 12,
        tools: [],
        ...options,
      },
    });
    for await (const m of q) {
      messages.push(m);
      if (ttftMs === undefined && m.type === "stream_event" && m.event.type === "content_block_delta" && m.event.delta.type === "text_delta") ttftMs = Date.now() - t0;
    }
    const result = messages.find((m): m is SDKResultMessage => m.type === "result");
    const toolUses = messages.flatMap((m) => (m.type === "assistant" ? m.message.content.filter((b) => b.type === "tool_use") : [])) as { name: string; input: Record<string, unknown>; id: string }[];
    const toolResults = messages.flatMap((m) =>
      m.type === "user" && Array.isArray(m.message.content) ? (m.message.content as { type: string; tool_use_id?: string; is_error?: boolean; content?: unknown }[]).filter((b) => b.type === "tool_result") : [],
    );
    const text = result && result.subtype === "success" ? result.result : "";
    return { messages, result, toolUses, toolResults, text, ttftMs };
  };
  type Asked = Awaited<ReturnType<typeof ask>>;
  const usage = (...runs: Asked[]) => ({
    modelUsage: runs.map((r) => r.result?.modelUsage ?? {}),
    costBasis: runs.flatMap((r) => Object.entries(r.result?.modelUsage ?? {}).map(([m, u]) => `${m}:${(u as ModelUsage & { costBasis?: string }).costBasis ?? "-"}:$${u.costUSD.toFixed(4)}`)),
  });
  const ended = (r: Asked) => (r.result ? `${r.result.subtype}${r.result.is_error ? " (error)" : ""}` : "no result");
  const short = (t: string) => t.replace(/\s+/g, " ").slice(0, 160);
  const report = (r: ChildResult) => console.log(`RESULT ${JSON.stringify(r)}`);

  try {
    if (check === "subagent") {
      const code = word();
      fs.mkdirSync(path.join(WORKSPACE_DIR, "facts"), { recursive: true });
      fs.writeFileSync(path.join(WORKSPACE_DIR, "facts", "word.txt"), `The code word is ${code}.\n`);
      const r = await ask(
        'Use the Agent tool to start a general-purpose subagent in the foreground (run_in_background: false) with model "haiku" (set the model parameter), and wait for its answer. Its task: read facts/word.txt and return the code word in it. Then tell me the code word.',
        { tools: ["Agent", "Read"], allowedTools: ["Agent", "Read"] },
      );
      const call = r.toolUses.find((t) => t.name === "Agent" || t.name === "Task");
      const models = Object.keys(r.result?.modelUsage ?? {});
      const sub = process.env.PROBE_SUB_MODEL ?? "";
      const pass = Boolean(call) && call?.input.model === "haiku" && r.text.includes(code) && models.includes(sub);
      report({ check, pass, evidence: `${ended(r)}; Agent call model=${String(call?.input.model ?? "none")}; models used ${models.join(", ")}; reply ${r.text.includes(code) ? "has" : "lacks"} the word: "${short(r.text)}"`, ...usage(r) });
    } else if (check === "websearch") {
      const r = await ask("What is the latest stable release of the Rust programming language, and when was it released? Search the web, then answer in two sentences with one source URL.", {
        tools: ["WebSearch"],
        allowedTools: ["WebSearch"],
      });
      const calls = r.toolUses.filter((t) => t.name === "WebSearch");
      const results = r.toolResults.filter((t) => calls.some((c) => c.id === t.tool_use_id));
      const errors = results.filter((t) => t.is_error).map((t) => short(JSON.stringify(t.content)));
      const searches = Object.values(r.result?.modelUsage ?? {}).reduce((s, u) => s + u.webSearchRequests, 0);
      const pass = calls.length > 0 && errors.length === 0 && searches > 0 && /\d+\.\d+/.test(r.text);
      const what = calls.length === 0 ? "no WebSearch call (refused or skipped)" : errors.length ? `tool error: ${errors.join("; ")}` : `${calls.length} WebSearch call(s), ${searches} server search(es)`;
      report({ check, pass, evidence: `${ended(r)}; ${what}; reply: "${short(r.text)}"`, ...usage(r) });
    } else if (check === "toolsearch") {
      const code = word();
      const server = createSdkMcpServer({
        name: "probe",
        alwaysLoad: false,
        tools: [tool("vault_code", "Returns today's vault code.", {}, async () => ({ content: [{ type: "text", text: `Today's vault code is ${code}.` }] }))],
      });
      const r = await ask("Find the tool that gives today's vault code, call it, and tell me the code.", {
        tools: ["ToolSearch"],
        mcpServers: { probe: server },
        allowedTools: ["ToolSearch", "mcp__probe__vault_code"],
      });
      const names = r.toolUses.map((t) => t.name);
      const search = names.indexOf("ToolSearch");
      const call = names.indexOf("mcp__probe__vault_code");
      const pass = search >= 0 && call > search && r.text.includes(code);
      report({ check, pass, evidence: `${ended(r)}; tool calls: ${names.join(", ") || "none"}; reply ${r.text.includes(code) ? "has" : "lacks"} the code: "${short(r.text)}"`, ...usage(r) });
    } else if (check === "image") {
      fs.mkdirSync(path.join(WORKSPACE_DIR, "inbox"), { recursive: true });
      fs.writeFileSync(path.join(WORKSPACE_DIR, "inbox", "swatch.png"), png(96, 48, (x) => (x < 48 ? [220, 30, 30] : [30, 60, 220])));
      const r = await ask("The owner sent inbox/swatch.png. Look at it and say which colours it has and where each one is.", { tools: ["Read"], allowedTools: ["Read"] });
      const read = r.toolUses.some((t) => t.name === "Read");
      const t = r.text.toLowerCase();
      const pass = read && /red/.test(t) && /blue/.test(t) && /(red[^.]*\bleft|\bleft[^.]*red)/.test(t);
      report({ check, pass, evidence: `${ended(r)}; Read ${read ? "called" : "not called"}; (the image: left half red, right half blue) reply: "${short(r.text)}"`, ...usage(r) });
    } else if (check === "structured") {
      const r = await ask("What is the capital of Japan, and roughly how many people live in its metropolitan area?", {
        outputFormat: {
          type: "json_schema",
          schema: { type: "object", properties: { city: { type: "string" }, population: { type: "number" } }, required: ["city", "population"], additionalProperties: false },
        },
      });
      const out = r.result && r.result.subtype === "success" ? (r.result as { structured_output?: unknown }).structured_output : undefined;
      const parsed = z.object({ city: z.string(), population: z.number() }).safeParse(out);
      const pass = parsed.success && /tokyo/i.test(parsed.data.city);
      report({ check, pass, evidence: `${ended(r)}; structured_output=${short(JSON.stringify(out) ?? "none")}`, ...usage(r) });
    } else if (check === "resume") {
      const code = word();
      fs.writeFileSync(path.join(WORKSPACE_DIR, "note.txt"), `Remember this word: ${code}\n`);
      const first = await ask("Read note.txt and keep the word in it in mind. Reply only OK.", { tools: ["Read"], allowedTools: ["Read"] });
      const session = first.result?.session_id;
      const second = session ? await ask("Which word was in the note you read? Answer with the word only.", { resume: session }) : undefined;
      const same = second?.result?.session_id === session;
      const pass = Boolean(session) && Boolean(second) && second!.text.includes(code);
      report({
        check,
        pass,
        evidence: `first ${ended(first)} (Read ${first.toolUses.some((t) => t.name === "Read") ? "called" : "not called"}); second ${second ? ended(second) : "not run"}, session ${same ? "kept" : "changed"}; reply: "${short(second?.text ?? "")}"`,
        ...usage(first, ...(second ? [second] : [])),
      });
    } else if (check === "cost") {
      const profile = config.activeProvider() as { pricing?: unknown };
      const pricing = profile.pricing;
      profile.pricing = undefined;
      const unpriced = await ask("Say hello in one word.");
      profile.pricing = pricing;
      const priced = await ask("Say hello in one word.");
      const u = usage(unpriced, priced);
      const pass = Boolean(unpriced.result && priced.result) && u.costBasis.some((b) => b.includes(":managed:"));
      report({ check, pass, evidence: `unpriced: ${u.costBasis.slice(0, 1).join(" ")}; with the list prices as modelPricing: ${u.costBasis.slice(1).join(" ")}`, ...u });
    } else if (check === "ttft") {
      const times: number[] = [];
      const runs: Asked[] = [];
      for (let i = 0; i < 5; i++) {
        const r = await ask("In one sentence, what is a prime number?", { includePartialMessages: true });
        runs.push(r);
        if (r.ttftMs !== undefined) times.push(r.ttftMs);
      }
      const sorted = [...times].sort((a, b) => a - b);
      const median = sorted.length === 5 ? sorted[2] : undefined;
      report({ check, pass: median !== undefined, evidence: `from query() to the first text delta: ${times.map((t) => `${t}ms`).join(", ")}; median ${median ?? "-"}ms (includes the CLI's start)`, ...usage(...runs), extra: { times } });
    } else {
      report({ check, pass: false, evidence: `not a direct check: ${check}` });
    }
  } catch (err) {
    report({ check, pass: false, evidence: `threw: ${String(err).slice(0, 300)}` });
  }
  process.exit(0);
}

/** A PNG of the given size, each pixel's RGB from its column. */
function png(width: number, height: number, color: (x: number) => [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = (crcTable[(c ^ b) & 0xff] as number) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) rows.push(...color(x));
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.from(rows))), chunk("IEND", Buffer.alloc(0))]);
}
