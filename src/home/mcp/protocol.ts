import { addAbortListener } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { JSONRPCResultResponseSchema, ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { Policy } from "../external/policy.ts";

const hello = z.strictObject({
  protocolVersion: z.literal("2025-11-25"),
  capabilities: z.strictObject({ tools: z.strictObject({}) }),
  serverInfo: z.strictObject({ name: z.string().min(1), version: z.string().min(1) }),
  instructions: z.string().optional(),
});
export const invocationResult = z.strictObject({
  content: z.tuple([z.strictObject({ type: z.literal("text"), text: z.string() })]),
  isError: z.literal(false).optional(),
});
const definition = ToolSchema.pick({ name: true, description: true, inputSchema: true }).strict();
export const page = z.strictObject({
  tools: z.array(definition).max(128),
  nextCursor: z.string().regex(/^[a-zA-Z0-9_.:-]{1,256}$/).optional(),
});

export function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unsupported synthetic MCP exchange");
}

export function parseJson(text: string) {
  const value = JSON.parse(text);
  requireValid(JSON.stringify(value) === text);
  return value;
}

interface Definition {
  name: string;
  inputSchema: Record<string, unknown>;
}

export function catalog(offer: Policy["offer"], entries: Map<string, unknown>) {
  const tools: Definition[] = [];
  for (const tool of offer.tools) {
    if (!entries.has(tool)) continue;
    const name = "mcp__" + offer.name + "__" + tool;
    const price = offer.spend[tool]!;
    const schema = entries.get(tool);
    const text = { type: "string" };
    const action = { type: "object", properties: { text }, required: ["text"] };
    const read = { type: "object", properties: { query: text, max_results: { type: "integer" } }, required: ["query"] };
    const required = ["query", "max_results"];
    if ("priceUsd" in price) {
      requireValid(isDeepStrictEqual(schema, action));
      tools.push({ name, inputSchema: { ...action, additionalProperties: false } });
      continue;
    }
    requireValid(isDeepStrictEqual(schema, read) || isDeepStrictEqual(schema, { ...read, required }));
    const limit = { type: "integer", minimum: 1, maximum: price.maxArg.max_results };
    const properties = { query: text, max_results: limit };
    tools.push({ name, inputSchema: { type: "object", properties, required, additionalProperties: false } });
  }
  return tools;
}

async function readBytes(response: Response, limit: number, signal: AbortSignal) {
  const reader = response.body?.getReader();
  requireValid(reader);
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const abort = addAbortListener(signal, cancel);
  try {
    const bytes = Buffer.alloc(limit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      requireValid(value instanceof Uint8Array && value.byteLength && size + value.byteLength <= limit);
      bytes.set(value, size);
      size += value.byteLength;
    }
    const length = response.headers.get("content-length");
    requireValid(length === null || length === String(size));
    return bytes.subarray(0, size);
  } catch (error) {
    cancel();
    throw error;
  } finally {
    abort[Symbol.dispose]();
    reader.releaseLock();
  }
}

export async function checkedResponse(response: Response, request: { method: string; id: number }, limit: number, signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    requireValid(!response.redirected);
    for (const field of response.headers.keys()) requireValid(field === "content-type" || field === "content-length");
    if (request.method === "GET" || request.method === "notifications/initialized") {
      requireValid(response.status === (request.method === "GET" ? 405 : 202));
      requireValid(!response.body && (response.headers.get("content-length") ?? "0") === "0");
      return { response, size: 0 };
    }
    const type = response.headers.get("content-type") ?? "";
    requireValid(response.status === 200 && /^application\/json(?:;\s*charset=utf-8)?$/i.test(type));
    const bytes = await readBytes(response, limit, signal);
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const raw = parseJson(decoded);
    const message = JSONRPCResultResponseSchema.parse(raw);
    requireValid(message.id === request.id && isDeepStrictEqual(message, raw));
    if (request.method === "initialize") {
      const { protocolVersion, capabilities, serverInfo } = hello.parse(message.result);
      message.result = { protocolVersion, capabilities, serverInfo };
    }
    if (request.method === "tools/list") requireValid(isDeepStrictEqual(page.parse(message.result), message.result));
    if (request.method === "tools/call") invocationResult.parse(message.result);
    return { response: Response.json(message), size: bytes.length };
  } catch (error) {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    throw error;
  }
}
