import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { receipt, synthetic } from "../external/fixtures.ts";
import type { ExternalHost, ExternalRequest } from "../external/index.ts";
import { createMcp } from "./index.ts";

export const version = "2025-11-25";
export const hello = {
  protocolVersion: version,
  capabilities: { tools: {} },
  serverInfo: { name: "synthetic-posts", version: "1.0.0" },
  instructions: "private-server-instructions",
};
export const read = {
  name: "search_posts",
  description: "private-description",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" }, max_results: { type: "integer" } },
    required: ["query"],
  },
};
export const write = {
  name: "create_posts",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};

export function unrelated(count: number, size = 1000, start = 0) {
  return Array.from({ length: count }, (_, i) => ({
    name: "unrelated_" + (start + i),
    description: "x".repeat(size),
    inputSchema: { type: "object", properties: {} },
  }));
}

export interface Message {
  method: string;
  id: number;
  params: {
    name: string;
    arguments: ExternalRequest["arguments"];
    _meta: { operationId: string; intentId: string };
    cursor?: string;
  };
}

export function invocation({ params }: Message): ExternalRequest {
  return { method: "tools/call", ...params._meta, name: params.name, arguments: params.arguments };
}

export function ok({ id }: Message, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

export function block(value: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export function answer(message: Message) {
  return block(receipt(invocation(message)));
}

export function normal(message: Message) {
  switch (message.method) {
    case "initialize": return Response.json(ok(message, hello));
    case "notifications/initialized": return new Response(null, { status: 202 });
    case "GET": return new Response(null, { status: 405 });
    case "tools/list": return Response.json(ok(message, { tools: [read, write] }));
    case "tools/call": return Response.json(ok(message, answer(message)));
    default: throw new Error("Unexpected request");
  }
}

type Respond = (message: Message, request: Request) => Response | Promise<Response>;

export function fixture(t: TestContext, respond: Respond = normal, file = ":memory:") {
  const facts = synthetic();
  const wire: { message: Message; request: Request }[] = [];
  const syntheticFetch = async (request: Request) => {
    const message = request.method === "GET" ? { method: "GET" } as Message : await request.json() as Message;
    wire.push({ message, request });
    return respond(message, request);
  };
  function open(overrides: Partial<ExternalHost> & { timeoutMs?: number } = {}) {
    const db = new DatabaseSync(file);
    t.after(() => {
      if (db.isOpen) db.close();
    });
    const tools = createMcp(db, { ...facts.host, ...overrides, syntheticFetch });
    return { db, tools };
  }
  return {
    ...facts, open, wire,
    methods: () => wire.map(({ message }) => message.method),
    charged: () => wire.filter(({ message }) => message.method === "tools/call"),
  };
}
