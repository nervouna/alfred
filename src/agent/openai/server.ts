// The loopback server that lets the Claude Code subprocess talk to OpenAI (#602). It speaks the Messages API on
// 127.0.0.1, on a port the system picks, and answers each request by translating it (translate.ts) into one request to
// OpenAI's Responses endpoint, the fixed OPENAI_RESPONSES_URL, with the real key, which only this process holds. The CLI
// gets the server's URL and a per-process token as its key; a request without that token, to any other path, or for a model
// the server was not started with gets an error and reaches nobody. Nothing in a request chooses where it goes: no header,
// path or body field is forwarded upstream except the translated body. config.ts starts it (ensureProvider) when the
// active provider is openai and stops it when Alfred stops.

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { log } from "../../log.ts";
import { streamTranslator, toMessage, toResponsesRequest } from "./translate.ts";

/** Where every translated request goes. Production never names another: only a test passes `upstream` to startTranslator. */
export const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

/** The largest request body the server reads (a long session with images stays far below it). */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

type Json = Record<string, unknown>;

export interface TranslatorOptions {
  /** The OpenAI key, sent upstream as a bearer token and never anywhere else. */
  apiKey: string;
  /** The model IDs a request may name: the openai profile's tiers. Any other is refused before anything goes upstream. */
  models: readonly string[];
  /** For tests only: a stand-in for OPENAI_RESPONSES_URL. The production call site (config.ts) never passes it. */
  upstream?: string;
}

export interface Translator {
  /** The base URL for ANTHROPIC_BASE_URL: http://127.0.0.1:<port>. */
  url: string;
  /** What the CLI sends as its key (x-api-key or a bearer token): a placeholder that only this server accepts. */
  token: string;
  close(): Promise<void>;
}

/** `text` with the key, and anything shaped like an OpenAI key, taken out: upstream error messages can echo part of one. */
export function redactKey(text: string, apiKey: string): string {
  return (apiKey ? text.split(apiKey).join("[redacted]") : text).replace(/sk-[A-Za-z0-9_*.-]{4,}/g, "[redacted]");
}

/** A Messages error body. */
function errorBody(type: string, message: string): string {
  return JSON.stringify({ type: "error", error: { type, message } });
}

function errorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status === 529 || status === 503) return "overloaded_error";
  return status >= 500 ? "api_error" : "invalid_request_error";
}

/** Whether the request carries the token, as x-api-key or as a bearer token; compared in constant time. */
function authorized(req: http.IncomingMessage, token: string): boolean {
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const given = (typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : undefined) ?? bearer ?? "";
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** The route of a request: its path as sent, query aside. An absolute-form target (`http://host/...`) is no route. */
function routeOf(req: http.IncomingMessage): string | undefined {
  const target = req.url ?? "";
  if (!target.startsWith("/")) return undefined;
  return target.split("?")[0];
}

async function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Starts the server on 127.0.0.1 and an ephemeral port. It does not keep the process alive by itself. */
export async function startTranslator(options: TranslatorOptions): Promise<Translator> {
  const { apiKey, upstream = OPENAI_RESPONSES_URL } = options;
  const models = new Set(options.models);
  const token = `alfred-local-${crypto.randomBytes(24).toString("hex")}`;
  const redact = (text: string) => redactKey(text, apiKey);

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      log.warn(`openai translator: ${redact(String(err)).slice(0, 300)}`);
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(errorBody("api_error", "the translator failed"));
      } else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const route = routeOf(req);
    const reply = (status: number, message: string) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(errorBody(errorType(status), message));
    };
    if (req.method !== "POST" || (route !== "/v1/messages" && route !== "/v1/messages/count_tokens")) return reply(404, "not found");
    if (!authorized(req, token)) return reply(401, "invalid x-api-key");
    const raw = await readBody(req);
    if (!raw) return reply(413, "request too large");
    let body: Json;
    try {
      body = JSON.parse(raw.toString("utf8")) as Json;
    } catch {
      return reply(400, "the body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return reply(400, "the body is not a JSON object");
    if (route === "/v1/messages/count_tokens") {
      // Responses has no count: an estimate at four bytes a token, as the probe answered, and nothing goes upstream.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }));
      return;
    }
    const model = typeof body.model === "string" ? body.model : "";
    if (!models.has(model)) return reply(400, `model ${JSON.stringify(model.slice(0, 100))} is not served here`);
    const stream = body.stream === true;

    // A request the CLI gives up on (a stop) stops the upstream one, which would go on billing.
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    const up = await fetch(upstream, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "accept-encoding": "identity" },
      body: JSON.stringify(toResponsesRequest(body)),
      signal: abort.signal,
      // A redirect would send the body, and with it the key, to whatever host it names: it fails instead.
      redirect: "error",
    });
    if (!up.ok) {
      const text = redact((await up.text()).slice(0, 2000));
      let message = text;
      try {
        message = String(((JSON.parse(text) as Json).error as Json | undefined)?.message ?? text);
      } catch {
        // Not JSON: the text as it is.
      }
      message = message.replace(/\s+/g, " ").slice(0, 500);
      log.warn(`openai translator: ${up.status} from the Responses endpoint for ${model}: ${message}`);
      return reply(up.status, message);
    }
    if (!stream) {
      const message = toMessage((await up.json()) as Json, model);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const translator = streamTranslator(model, (frame) => res.write(frame), redact);
    const feed = (frame: string) => {
      const data = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("");
      if (!data || data === "[DONE]") return;
      translator.event(JSON.parse(data) as Json);
    };
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          feed(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 2);
        }
      }
      if (buffer.trim()) feed(buffer);
    } catch (err) {
      // A frame that would not translate, or the upstream broke off: stop reading, and the CLI gets an error event.
      if (!abort.signal.aborted) log.warn(`openai translator: the stream for ${model} broke off: ${redact(String(err)).slice(0, 300)}`);
      abort.abort();
    }
    translator.end();
    res.end();
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
