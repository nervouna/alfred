// x_following: reads who the owner follows on X, in place of the hosted X server's `get_users_me_following`, which X refuses to this app.
//
// A run gets it when the owner's file prices the account lookup and offers the hosted tool to the run's main thread (external.ts:
// `standInServer`). It is governed
// by that entry: external.ts resolves a call of it to the hosted tool, so who is offered it, its `maxArg`, `maxPerRun`, the caps, the
// reservation and the entry in the external spend log are the hosted tool's. This file makes the two requests, and keeps the books of
// the first: the account lookup is held from before it is sent until it is recorded (see `me`), apart from the call that sent it.
//
// The run's token (the Authorization header of the X server in the run's list, read once at the run's start; this file never reads the
// token file) is sent only to `https://api.x.com/2/users/me` and `https://api.x.com/2/users/<id>/following`. No argument of the agent
// is part of the host, the path or a header, and a redirect is never followed. Nothing of a token, header or body is logged or returned.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { appendExternalSpend, holdLookup, isHeld, releaseReservation, settleReservation } from "../spend.ts";
import type { Reservation } from "../spend.ts";
import { X_FOLLOWING_HOSTED, X_FOLLOWING_LOOKUP, X_FOLLOWING_MAX_RESULTS, X_FOLLOWING_TOOL, X_FOLLOWING_UNREADABLE, followingPageSize, lookupPrice, standInServer } from "./external.ts";
import type { ExternalServer } from "./external.ts";
import { anySignal, callSignal, fail, ok } from "./tools.ts";

const ORIGIN = "https://api.x.com";
const ME_TOOL = X_FOLLOWING_LOOKUP;
const ID = /^[0-9]{1,20}$/;
const PAGINATION_TOKEN = /^[A-Za-z0-9_-]{1,200}$/;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_TITLE_CHARS = 100;
const MAX_RESULTS_LIMIT = X_FOLLOWING_MAX_RESULTS;

/** The only addresses the token is sent to; a request for any other is a bug and is refused before it is made. */
const ALLOWED_URL = /^https:\/\/api\.x\.com\/2\/users\/(?:me|[0-9]{1,20}\/following(?:\?[A-Za-z0-9_=&-]*)?)$/;

export interface XFollowingDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** What agentOptions takes from the stand-in: its tool definitions (none when the run has none), the names to allow, and whether it is there. */
export interface XFollowing {
  on: boolean;
  tools: SdkMcpToolDefinition<any>[];
  /** The run's allowed external tool names with the hosted tool taken out and the stand-in put in; the list itself when the run has no stand-in. */
  allowed(external: string[]): string[];
}

/** The stand-in for a run: only for the X server of the run's list that has a token in its Authorization header and whose hosted tool the file offers the main thread. */
export function xFollowingForRun(
  servers: readonly ExternalServer[],
  run: { unattended: boolean; canAsk: boolean; runId: string; signal?: AbortSignal },
  deps: XFollowingDeps = {},
): XFollowing {
  const server = standInServer(servers, run.unattended, run.canAsk);
  const authorization = server?.headers.Authorization;
  if (!server || !authorization) return { on: false, tools: [], allowed: (external) => external };
  const hosted = `mcp__${server.name}__${X_FOLLOWING_HOSTED}`;
  return {
    on: true,
    tools: [xFollowingTool(server, authorization, run, deps)],
    allowed: (external) => [...external.filter((name) => name !== hosted), X_FOLLOWING_TOOL],
  };
}

type Got = { status: number; body: string | undefined };

/** Reads at most MAX_BODY_BYTES of a body, counted as it arrives; undefined when there is more. */
async function readBody(res: Response): Promise<string | undefined> {
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text) > MAX_BODY_BYTES ? undefined : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** "X answered 429: Too Many Requests": the status and X's `title` cut short, and nothing else of the body. */
function refusal(got: Got): string {
  const title = parseObject(got.body)?.title;
  const text = typeof title === "string" ? title.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim().slice(0, MAX_TITLE_CHARS) : "";
  return `X answered ${got.status}${text ? `: ${text}` : ""}.`;
}

function xFollowingTool(server: ExternalServer, authorization: string, run: { runId: string; signal?: AbortSignal }, deps: XFollowingDeps) {
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let userId: string | undefined;
  let lookup: Promise<{ id: string } | { error: string }> | undefined;
  let lookups = 0;
  /** Lookups whose entry could not be written: held against the caps, and written again at every call and at the run's end (`settleRun`). */
  let unwritten: Reservation[] = [];

  function writeAgain(): void {
    for (const r of unwritten) if (isHeld(r)) settleReservation(r);
    unwritten = unwritten.filter(isHeld);
  }

  /** One GET of an allowed address with the run's token: no redirect, a timeout, the run's stop, and a limit on the body. */
  async function get(url: string, signal: AbortSignal | undefined): Promise<Got> {
    if (!ALLOWED_URL.test(url)) throw new Error("refused address");
    const res = await doFetch(url, {
      method: "GET",
      headers: { Authorization: authorization, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    return { status: res.status, body: res.status === 200 || res.status >= 400 ? await readBody(res) : undefined };
  }

  /**
   * The owner's id, asked for once and kept for the run; calls at the same time share the one request. The lookup's cost is kept here,
   * where what happened to the request is known, and never by the calls that wait for it: it is held at the file's price before it is
   * sent (taking over what a call reserved for it), then given back when X refuses it, recorded at its price when X answers, recorded at
   * its price as a reserve when no answer comes, and left held, to be written again, when the entry cannot be written. A run that ended
   * meanwhile has settled it, and a late answer adds nothing.
   */
  function me(): Promise<{ id: string } | { error: string }> {
    writeAgain();
    if (userId) return Promise.resolve({ id: userId });
    lookup ??= (async () => {
      const price = lookupPrice(server);
      // The stand-in exists only for a file that prices the lookup (standInServer); without a price nothing is sent.
      if (price === undefined) return { error: "The owner's configuration gives the account lookup no price, so nothing was read." };
      const hold: Reservation = { runId: run.runId, toolUseId: `x_following lookup ${++lookups}`, server: server.name, tool: ME_TOOL, usd: price, record: true, pending: false };
      holdLookup(hold);
      const keep = (): void => {
        if (isHeld(hold)) unwritten.push(hold);
      };
      let got: Got;
      try {
        got = await get(`${ORIGIN}/2/users/me`, run.signal);
      } catch {
        // The request may have reached X, which may have charged it.
        if (isHeld(hold)) settleReservation(hold);
        keep();
        return { error: "No answer came back for the owner's account, so nothing was read. That lookup may have been charged, and is counted." };
      }
      if (got.status !== 200) {
        releaseReservation(hold);
        return { error: refusal(got) };
      }
      // X answered, so the lookup is recorded at the price the file gives it, whatever the answer holds.
      if (isHeld(hold)) {
        const entry = { at: new Date().toISOString(), runId: run.runId, server: server.name, tool: ME_TOOL, units: 1, usd: price, estimated: true as const };
        if (appendExternalSpend(entry)) releaseReservation(hold);
        else hold.unwritten = entry;
        keep();
      }
      const id = (parseObject(got.body)?.data as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string" || !ID.test(id)) return { error: "X's answer for the owner's account was not what was expected, so nothing was read." };
      userId = id;
      return { id };
    })().finally(() => {
      lookup = undefined;
    });
    return lookup;
  }

  return tool(
    "x_following",
    "Read who the owner follows on X, one page a call: max_results accounts (1 to 1000), each with id, name and username. The answer's meta.next_token goes in pagination_token for the next page. Each account returned costs money.",
    {
      max_results: z.number().int().min(1).max(MAX_RESULTS_LIMIT).optional().describe("Accounts to return, 1 to 1000; the owner's configuration may set a lower ceiling"),
      pagination_token: z.string().regex(PAGINATION_TOKEN).optional().describe("meta.next_token of the previous page"),
    },
    async ({ max_results, pagination_token }, extra) => {
      const signal = anySignal(run.signal, callSignal(extra));
      if (signal?.aborted) return fail("The run was stopped; nothing was read.");
      // The number the guard held for (external.ts), read from the same input in the same way.
      const max = followingPageSize(server, { max_results });
      if (max === undefined) {
        const ceiling = server.spend[X_FOLLOWING_HOSTED]?.maxArg?.max_results;
        return fail(`max_results must be a whole number from 1 to ${Math.min(ceiling ?? MAX_RESULTS_LIMIT, MAX_RESULTS_LIMIT)}.`);
      }
      if (pagination_token !== undefined && !PAGINATION_TOKEN.test(pagination_token)) return fail("pagination_token is not a token X gives.");
      const owner = await me();
      if ("error" in owner) return fail(owner.error);
      if (signal?.aborted) return fail("The run was stopped; nothing was read.");
      let got: Got;
      try {
        got = await get(`${ORIGIN}/2/users/${owner.id}/following?max_results=${max}${pagination_token === undefined ? "" : `&pagination_token=${pagination_token}`}`, signal);
      } catch (err) {
        // The request may have reached X, which may have charged it: this text is how the spend hook knows to count it.
        const why = signal?.aborted ? "the run was stopped" : err instanceof DOMException && err.name === "TimeoutError" ? "it timed out" : "the request failed";
        return fail(`${X_FOLLOWING_UNREADABLE}no answer came back (${why}). The call may have been charged.`);
      }
      if (got.status !== 200) return fail(refusal(got));
      const body = parseObject(got.body);
      const rows = body?.data === undefined && isRecord(body?.meta) && body.meta.result_count === 0 ? [] : body?.data;
      // More accounts than asked for would cost more than the call held: it is recorded at the hold, like any answer that cannot be read.
      if (!body || !Array.isArray(rows) || rows.length > max || !rows.every((a) => isRecord(a) && typeof a.id === "string" && typeof a.username === "string")) {
        return fail(`${X_FOLLOWING_UNREADABLE}the answer was not the JSON expected, or was over ${MAX_BODY_BYTES / 1024} KiB. The call may have been charged.`);
      }
      const meta = isRecord(body.meta) ? body.meta : {};
      const next = meta.next_token;
      const data = rows.map((a: Record<string, unknown>) => ({ id: a.id, name: typeof a.name === "string" ? a.name : "", username: a.username }));
      return ok(JSON.stringify({ data, meta: { result_count: typeof meta.result_count === "number" ? meta.result_count : data.length, ...(typeof next === "string" && PAGINATION_TOKEN.test(next) ? { next_token: next } : {}) } }));
    },
  );
}
