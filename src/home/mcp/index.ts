import { addAbortListener } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { DEFAULT_BOT_ID } from "../../api/schema.ts";
import { MeteredExternal, type ExternalHost, type ExternalOperation, type ExternalResult } from "../external/index.ts";
import { authority, parseOperation, prepare, validateOffer } from "../external/policy.ts";
import { catalog, checkedResponse, invocationResult, page, parseJson, requireValid } from "./protocol.ts";

const endpoint = "https://posts.invalid/mcp";
const approvalLifetimeMs = 10 * 60 * 1000;

interface McpHost extends Omit<ExternalHost, "call"> {
  syntheticFetch(request: Request): Promise<Response>;
  timeoutMs?: number;
}

function session(host: McpHost, stop: AbortSignal, current: () => boolean) {
  const client = new Client({ name: "alfred-home", version: "1" }, { enforceStrictCapabilities: true });
  const status = Promise.withResolvers<boolean>();
  let remaining = 256 * 1024;
  let approved: object | undefined;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { redirect: "error", credentials: "omit" },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    async fetch(url, init) {
      const checking = init?.method === "GET";
      const deadline = new AbortController();
      const signal = AbortSignal.any([deadline.signal, stop, ...(init?.signal ? [init.signal] : [])]);
      if (signal.aborted) {
        if (checking) status.resolve(false);
        signal.throwIfAborted();
      }
      const timer = setTimeout(() => deadline.abort(), host.timeoutMs ?? 5000);
      const stopped = Promise.withResolvers<undefined>();
      const listener = addAbortListener(signal, () => stopped.resolve(undefined));
      try {
        requireValid(String(url) === endpoint);
        let message;
        if (checking) {
          message = { method: "GET" };
        } else {
          requireValid(init?.method === "POST" && typeof init.body === "string");
          message = JSON.parse(init.body);
        }
        const { method } = message;
        requireValid(["initialize", "notifications/initialized", "GET", "tools/list", "tools/call"].includes(method));
        if (method === "tools/call") {
          requireValid(approved && isDeepStrictEqual(message.params, approved));
          approved = undefined;
        }
        let limit = remaining;
        if (method === "initialize") limit = 4096;
        if (method === "tools/call") limit = 65536;
        const request = new Request(url, { ...init, signal, redirect: "error", credentials: "omit" });
        requireValid(current());
        signal.throwIfAborted();
        const exchange = host.syntheticFetch(request).then(response => checkedResponse(response, message, limit, signal));
        const received = await Promise.race([exchange, stopped.promise]);
        requireValid(received && !signal.aborted);
        if (method === "tools/list") remaining -= received.size;
        if (checking) status.resolve(true);
        return received.response;
      } finally {
        if (checking) status.resolve(false);
        clearTimeout(timer);
        listener[Symbol.dispose]();
      }
    },
  });

  async function discover() {
    await client.connect(transport);
    requireValid(await status.promise);
    const entries = new Map<string, unknown>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 4; i++) {
      const params = cursor ? { cursor } : undefined;
      const result = await client.request({ method: "tools/list", params }, page);
      requireValid(current());
      for (const tool of result.tools) {
        requireValid(entries.size < 128 && !entries.has(tool.name));
        requireValid(Buffer.byteLength(JSON.stringify(tool)) <= 8192);
        entries.set(tool.name, tool.inputSchema);
      }
      cursor = result.nextCursor;
      if (!cursor) return entries;
      requireValid(!cursors.has(cursor));
      cursors.add(cursor);
    }
    throw new Error("Incomplete catalog");
  }

  const call: ExternalHost["call"] = async ({ operationId, intentId, name, arguments: args }) => {
    const params = { name, arguments: args, _meta: { operationId, intentId } };
    approved = params;
    const result = invocationResult.parse(await client.callTool(params));
    return parseJson(result.content[0].text);
  };
  return { discover, call, close: () => client.close() };
}

export function createMcp(db: DatabaseSync, options: McpHost) {
  const host = { ...options };
  requireValid(host.timeoutMs === undefined || (Number.isInteger(host.timeoutMs) && host.timeoutMs > 0 && host.timeoutMs <= 30000));
  if (typeof host.syntheticFetch !== "function" || host.syntheticFetch === globalThis.fetch) throw new Error("HTTP fixture required");
  const policy = validateOffer(host.offer);
  const active = new Map<string, ExternalHost["call"]>();
  const ledger = new MeteredExternal(db, {
    ...host,
    call: async (request, signal) => active.get(request.operationId)?.(request, signal),
  });

  async function run(context: ExternalOperation, choose: (tools: ReturnType<typeof catalog>) => unknown): Promise<ExternalResult> {
    const operation = parseOperation(context);
    const operationId = operation?.operationId ?? "";
    const refused = { operationId, status: "refused", count: 0 } as const;
    if (!operation || operation.signal.aborted || active.has(operationId)) return refused;
    const { assignment, signal } = operation;
    if (assignment.role !== "primary" || assignment.bot !== DEFAULT_BOT_ID) return refused;
    const { offer } = policy;
    let connection: ReturnType<typeof session> | undefined;
    try {
      const grant = structuredClone(host.current());
      const allowed = new Set<string>();
      for (const tool of offer.tools) {
        if (offer.confirm[tool] && !host.ask) continue;
        const name = "mcp__" + offer.name + "__" + tool;
        if (authority(() => grant, assignment, name)) allowed.add(name);
      }
      if (!allowed.size || ledger.inspect(operationId)) return refused;
      let approval: { intentId: string; expiresAt: number } | undefined;
      function current() {
        if (signal.aborted || !isDeepStrictEqual(host.offer, offer) || !isDeepStrictEqual(host.current(), grant)) return false;
        if (!approval) return true;
        const charge = ledger.inspect(operationId);
        return charge?.status === "dispatched" && charge.purpose === approval.intentId && host.now().getTime() < approval.expiresAt;
      }
      connection = session(host, signal, current);
      const { call } = connection;
      active.set(operationId, async (request, signal) => {
        if (request.intentId !== approval?.intentId) return;
        return call(request, signal);
      });
      const entries = await connection.discover();
      const tools = catalog(offer, entries).filter(tool => allowed.has(tool.name));
      if (!tools.length || !current()) return refused;
      const available = new Set(tools.map(tool => tool.name));
      const selected = choose(tools);
      if (!current()) return refused;
      const prepared = prepare(policy, operation, selected, host.current, Boolean(host.ask));
      if (!prepared || !available.has(prepared.attempt.model)) return refused;
      if (Buffer.byteLength(JSON.stringify(prepared.request.arguments)) > 8192) return refused;
      approval = { intentId: prepared.request.intentId, expiresAt: host.now().getTime() + approvalLifetimeMs };
      return await ledger.execute(operation, selected);
    } catch {
      return refused;
    } finally {
      if (connection) active.delete(operationId);
      await connection?.close();
    }
  }

  return {
    run, inspect: ledger.inspect.bind(ledger), report: ledger.report.bind(ledger), reconcile: ledger.reconcile.bind(ledger),
  };
}
