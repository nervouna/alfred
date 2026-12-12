// External MCP servers: attached only by the owner's file, and each tool only as far as that file offers it.
//
// $STATE_DIR/mcp-servers.json is read at every run start and never written by Alfred; it lives outside the workspace, so
// nothing the agent can write reaches it. It maps a server name to its entry:
//   { "name": { "type": "http", "url": "https://…", "headers": { "Authorization": "env:SOME_VARIABLE" },
//               "tools": [...], "unattended": [...], "subagents": [...], "confirm": { "tool": ["argument"] }, "timeoutMs": 30000,
//               "spend": { "tool": { "priceUsd": 0.04, "maxPerRun": 5 } }, "maxUsdPerRun": 2, "maxUsdPerMonth": 20,
//               "mediaOrigins": ["https://…/media/"] } }
// An entry may also have `oauth` ({ clientId, authorizeUrl, tokenUrl, redirectUri, scopes, clientSecret?: "env:VARIABLE" }) for a
// server that wants an OAuth 2.0 user token: the owner signs in with `mcp-login`, Alfred keeps the token fresh and a run sends it as
// the Authorization header (src/agent/mcp-oauth.ts). The entry then may not set an Authorization header itself.
// A header value names an environment variable, so no secret is in the file. `tools` is what chat offers, `unattended`
// what task and revision runs also get, `subagents` what subagents may call; the last two default to none and may only
// name tools of `tools`. A subagent of an unattended run needs a name in both. Policy lives in `externalToolGuard`.
// `confirm` names tools whose every call waits for the owner's tap on a card that shows the whole call (external-confirm.ts): a
// map from the tool to the argument names a call may carry. Such a tool is in `tools` and in neither `unattended` nor `subagents`,
// and is offered only to a run that has an owner to ask.
// `include` names, for a tool of `tools`, a map from an argument to a non-empty list of non-empty strings the owner's file always
// adds to that argument of every call (docs/agent.md, "Always sending a field the hosted answer otherwise leaves out"): a tool whose
// default answer leaves something out unless a field is asked for. A tool under `confirm` cannot also have `include` (a card never
// shows a call other than the one the agent wrote), and an argument of `include` cannot also be in that tool's `maxArg`. It is never
// applied to the stand-in's own call: `x_following` is Alfred's own tool, not an entry's, even though every other check in this file
// resolves it to the hosted tool it stands in for.
// `spend` is about a tool that costs money outside model calls: `priceUsd` is the owner's estimate per call, recorded in the
// external spend log (src/spend.ts) for each call that succeeds, and `maxPerRun` caps its calls in one run. A tool that is paid by
// what it returns has `perResult` (a dotted path in the JSON answer to a price, on top of `priceUsd`) and then `reserveUsd`, what one
// call is assumed to cost at most; `maxArg` gives an argument a ceiling (a number, a string of digits or a list), see external-price.ts.
// `maxUsdPerRun` and `maxUsdPerMonth` cap what the server may spend; every tool of such a server has a price.
// `mediaOrigins` marks a server whose tools return files as URLs: the URL prefixes whose files save_media may download
// (src/agent/media.ts). A tool offered from such a server is a media tool; save_media is offered to a run or a subagent exactly
// when it has one, and only for the prefixes of the servers that offer it something.

import path from "node:path";

import type { HookCallbackMatcher, McpServerConfig } from "@anthropic-ai/claude-agent-sdk";

import { log } from "../log.ts";
import { localDate, localMonth } from "../files.ts";
import { appendExternalSpend, heldUsd, holdCall, releaseCall, releaseReservation, reservationOf, reserveCall, serverSpend, settleReservation, settledByRunEnd } from "../spend.ts";
import type { ExternalSpend, Reservation } from "../spend.ts";
import { STATE_DIR, readJson } from "../store.ts";
import { askAndReadCall, checkCall } from "./external-confirm.ts";
import { RESULT_PATH, answerObject, answerText, checkMaxArg, outcomeUnknown, priceResults } from "./external-price.ts";
import { QUESTION_HOOK_TIMEOUT_SECONDS } from "./questions.ts";
import type { AskOwner } from "./questions.ts";

export const EXTERNAL_SERVERS_FILE = path.join(STATE_DIR, "mcp-servers.json");

/** Alfred's own in-process server, which every run has and the owner's file cannot name. */
export const OWN_SERVER = "alfred";

/**
 * The stand-in for the hosted X server's `get_users_me_following` (x-following.ts): the server that hosts it, the stand-in's name, the
 * hosted tool it takes the place of, and the start of the text of an error whose request may have been charged.
 */
export const X_MCP_URL = "https://api.x.com/mcp";
export const X_FOLLOWING_TOOL = `mcp__${OWN_SERVER}__x_following`;
export const X_FOLLOWING_HOSTED = "get_users_me_following";
export const X_FOLLOWING_UNREADABLE = "X answered, but ";
/** The hosted tool whose price the stand-in's account lookup (`GET /2/users/me`) is recorded at, and reserved at on every call. */
export const X_FOLLOWING_LOOKUP = "get_users_me";
/** What a call of the stand-in is read as when `max_results` is left out: the file's ceiling, else this. */
const X_FOLLOWING_DEFAULT = 50;
/** The most accounts one call of the stand-in may ask X for, whatever the file says. */
export const X_FOLLOWING_MAX_RESULTS = 1000;

/** What the owner's file says a tool costs: the estimated price of a call, and how many calls one run may make. Either may be absent. */
export interface ToolSpend {
  priceUsd?: number;
  maxPerRun?: number;
  /** Dotted path in the JSON answer to the price of each result there, on top of `priceUsd`; needs `reserveUsd`. */
  perResult?: Readonly<Record<string, number>>;
  /** What one call is assumed to cost at most: held while the call is under way, and what it is recorded at when its answer cannot be read. */
  reserveUsd?: number;
  /** Argument name to its ceiling: a whole number or digit string from 1 to it, or a list of 1 to that many items. */
  maxArg?: Readonly<Record<string, number>>;
}

/** How an external server is signed in to with OAuth 2.0 (authorization code with PKCE). */
export interface OAuthConfig {
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  redirectUri: string;
  scopes: readonly string[];
  /** Read from the environment, as a header is; its presence means client_secret_basic. Never log it. */
  clientSecret?: string;
}

export interface ExternalServer {
  name: string;
  url: string;
  oauth?: OAuthConfig;
  /** Header values as read from the environment: never log them or put them in an error. */
  headers: Record<string, string>;
  tools: readonly string[];
  unattended: readonly string[];
  subagents: readonly string[];
  /** The tools whose calls wait for the owner's tap, each with the argument names a call may carry; only tools of `tools`, none of `unattended` or `subagents`. */
  confirm?: Readonly<Record<string, readonly string[]>>;
  /** For a tool of `tools`, the argument names whose list the owner's file always adds its values to; none of a tool's own in `confirm`, and none in that tool's `maxArg`. */
  include?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  /** By tool name; only tools of `tools`. */
  spend: Readonly<Record<string, ToolSpend>>;
  /** What the server may spend in one run and in one local month, in dollars; a server with either prices every tool of `tools`. */
  maxUsdPerRun?: number;
  maxUsdPerMonth?: number;
  /** URL prefixes (https, ending in "/") whose files save_media may save; empty for a server that returns no files. */
  mediaOrigins: readonly string[];
  timeoutMs?: number;
}

/** The file or one of its entries is not valid. The message names the entry and never a header value. */
export class InvalidExternalServers extends Error {}

type Env = Record<string, string | undefined>;

/** Sums of prices are floats: what fits exactly must not be refused for the last bit. */
const EPSILON = 1e-9;
const NAME = /^[A-Za-z0-9_-]+$/;
const ENV_REF = /^env:([A-Za-z_][A-Za-z0-9_]*)$/;
/** An argument name on a `confirm` list: it is printed on the card, so it holds nothing but name characters. */
const ARGUMENT_NAME = /^[A-Za-z0-9_.-]+$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const OAUTH_KNOWN = ["clientId", "authorizeUrl", "tokenUrl", "redirectUri", "scopes", "clientSecret"];
const KNOWN = ["type", "url", "headers", "tools", "unattended", "subagents", "confirm", "include", "spend", "maxUsdPerRun", "maxUsdPerMonth", "mediaOrigins", "timeoutMs", "oauth"];
/** A value `include` may add: a non-empty string holding no comma and no white space (it is read back out of a comma-separated string). */
const INCLUDE_VALUE = /^[^,\s]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolList(name: string, key: string, value: unknown, required: boolean): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.some((t) => typeof t !== "string" || !NAME.test(t))) {
    throw new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": ${key} must be a list of tool names`);
  }
  if (required && !value.length) throw new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": ${key} must name at least one tool`);
  return [...new Set(value as string[])];
}

/** The `confirm` entry of a server: for each tool, the list of argument names a call may carry (it may be empty). */
function confirmMap(name: string, value: unknown, tools: readonly string[], unattended: readonly string[], subagents: readonly string[]): Record<string, string[]> {
  const bad = (why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": confirm ${why}`);
  if (value === undefined) return {};
  if (!isRecord(value)) throw bad("must be an object with one entry per tool");
  const confirm: [string, string[]][] = [];
  for (const [tool, args] of Object.entries(value)) {
    if (!tools.includes(tool)) throw bad(`names ${tool}, which tools does not offer`);
    if (unattended.includes(tool)) throw bad(`names ${tool}, which unattended offers: nobody is there to tap`);
    if (subagents.includes(tool)) throw bad(`names ${tool}, which subagents offers: only Alfred talks to the owner`);
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || !ARGUMENT_NAME.test(a))) throw bad(`for ${tool} must be a list of argument names`);
    confirm.push([tool, [...new Set(args as string[])]]);
  }
  // fromEntries makes an own property of every name, `__proto__` included, which an assignment would not.
  return Object.fromEntries(confirm);
}

/** The `spend` entry of a server: for each tool it offers, a price and a limit that are numbers fit for them. */
function spendMap(name: string, value: unknown, tools: readonly string[]): Record<string, ToolSpend> {
  const bad = (why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": spend ${why}`);
  if (value === undefined) return {};
  if (!isRecord(value)) throw bad("must be an object with one entry per tool");
  const spend: Record<string, ToolSpend> = {};
  for (const [tool, entry] of Object.entries(value)) {
    if (!tools.includes(tool)) throw bad(`names ${tool}, which tools does not offer`);
    if (!isRecord(entry)) throw bad(`for ${tool} must be an object`);
    const unknown = Object.keys(entry).find((key) => !["priceUsd", "maxPerRun", "perResult", "reserveUsd", "maxArg"].includes(key));
    if (unknown) throw bad(`for ${tool} has an unknown field ${unknown}`);
    const { priceUsd, maxPerRun, perResult, reserveUsd, maxArg } = entry;
    if (priceUsd !== undefined && (typeof priceUsd !== "number" || !Number.isFinite(priceUsd) || priceUsd < 0)) {
      throw bad(`priceUsd for ${tool} must be a number of at least 0`);
    }
    if (maxPerRun !== undefined && (typeof maxPerRun !== "number" || !Number.isInteger(maxPerRun) || maxPerRun < 1)) {
      throw bad(`maxPerRun for ${tool} must be a whole number of at least 1`);
    }
    if (reserveUsd !== undefined && (typeof reserveUsd !== "number" || !Number.isFinite(reserveUsd) || reserveUsd < 0)) {
      throw bad(`reserveUsd for ${tool} must be a number of at least 0`);
    }
    if (perResult !== undefined) {
      if (!isRecord(perResult) || !Object.keys(perResult).length) throw bad(`perResult for ${tool} must be an object from a path to a price`);
      for (const [path, price] of Object.entries(perResult)) {
        if (!RESULT_PATH.test(path)) throw bad(`perResult for ${tool} has the path ${JSON.stringify(path.slice(0, 40))}, which is not names joined by dots`);
        if (typeof price !== "number" || !Number.isFinite(price) || price < 0) throw bad(`perResult for ${tool} must price ${path} at a number of at least 0`);
      }
      if (reserveUsd === undefined || reserveUsd === 0) throw bad(`perResult for ${tool} needs reserveUsd above 0, what one call is assumed to cost at most`);
    }
    // A reserve below the fixed price would let a call pass a cap it does not fit under.
    if (reserveUsd !== undefined && priceUsd !== undefined && reserveUsd < priceUsd) throw bad(`reserveUsd for ${tool} must be at least its priceUsd`);
    if (maxArg !== undefined) {
      if (!isRecord(maxArg) || !Object.keys(maxArg).length) throw bad(`maxArg for ${tool} must be an object from an argument name to its ceiling`);
      for (const [argument, ceiling] of Object.entries(maxArg)) {
        if (!ARGUMENT_NAME.test(argument)) throw bad(`maxArg for ${tool} has an argument name that is not a name`);
        if (typeof ceiling !== "number" || !Number.isInteger(ceiling) || ceiling < 1) throw bad(`maxArg for ${tool} must give ${argument} a whole number of at least 1`);
      }
    }
    if (perResult !== undefined && maxArg !== undefined) {
      // A full page at every path is known beforehand, so a reserve below it would let one call pass the cap. An answer can still hold
      // more than a page at a path that expands each result: that is the owner's to add, and it is recorded at its count all the same.
      const page = (priceUsd ?? 0) + Object.values(perResult as Record<string, number>).reduce((sum, price) => sum + price, 0) * Math.max(...Object.values(maxArg as Record<string, number>));
      if ((reserveUsd ?? 0) + EPSILON < page) throw bad(`reserveUsd for ${tool} must be at least ${Number(page.toFixed(6))}, what a full page of maxArg costs at every path`);
    }
    spend[tool] = {
      ...(priceUsd === undefined ? {} : { priceUsd }),
      ...(maxPerRun === undefined ? {} : { maxPerRun }),
      ...(perResult === undefined ? {} : { perResult: Object.fromEntries(Object.entries(perResult as Record<string, number>)) }),
      ...(reserveUsd === undefined ? {} : { reserveUsd }),
      ...(maxArg === undefined ? {} : { maxArg: Object.fromEntries(Object.entries(maxArg as Record<string, number>)) }),
    };
  }
  return spend;
}

/**
 * The `include` entry of a server: for each tool it offers, a map from an argument name to the non-empty list of non-empty strings
 * the owner's file always adds to that argument. A tool under `confirm` cannot have `include` (a card never shows a call other than
 * the one the agent wrote), and an argument of `include` cannot also be in that tool's `maxArg` (a ceiling on a list the file itself
 * lengthens has no clear meaning).
 */
function includeMap(name: string, value: unknown, tools: readonly string[], confirm: Readonly<Record<string, readonly string[]>>, spend: Readonly<Record<string, ToolSpend>>): Record<string, Record<string, string[]>> {
  const bad = (why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": include ${why}`);
  if (value === undefined) return {};
  if (!isRecord(value)) throw bad("must be an object with one entry per tool");
  const include: [string, Record<string, string[]>][] = [];
  for (const [tool, args] of Object.entries(value)) {
    if (!tools.includes(tool)) throw bad(`names ${tool}, which tools does not offer`);
    if (Object.hasOwn(confirm, tool)) throw bad(`names ${tool}, which confirm also names: a card must never show a call other than the one the agent wrote`);
    if (!isRecord(args) || !Object.keys(args).length) throw bad(`for ${tool} must be an object from an argument name to a list of values`);
    const argEntries: [string, string[]][] = [];
    for (const [argument, list] of Object.entries(args)) {
      if (!ARGUMENT_NAME.test(argument)) throw bad(`for ${tool} has an argument name that is not a name`);
      if (Object.hasOwn(spend[tool]?.maxArg ?? {}, argument)) throw bad(`for ${tool} names ${argument}, which maxArg also limits: a ceiling on a list the file itself lengthens has no clear meaning`);
      if (!Array.isArray(list) || !list.length || list.some((v) => typeof v !== "string" || !INCLUDE_VALUE.test(v))) {
        throw bad(`for ${tool} must give ${argument} a non-empty list of non-empty strings, none holding a comma or white space`);
      }
      argEntries.push([argument, [...new Set(list as string[])]]);
    }
    include.push([tool, Object.fromEntries(argEntries)]);
  }
  // fromEntries makes an own property of every name, a tool or an argument called `__proto__` included, which an assignment would not.
  return Object.fromEntries(include);
}

/**
 * The `mediaOrigins` entry of a server: a list of https URL prefixes. Each is kept as a directory prefix (its path ends in "/"), so
 * a path matches at a segment boundary only, and holds no credentials, query or fragment.
 */
function mediaOriginList(name: string, value: unknown): string[] {
  const bad = (why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": mediaOrigins ${why}`);
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) throw bad("must be a list of URLs");
  const origins = new Set<string>();
  for (const item of value) {
    let url: URL | undefined;
    try {
      url = typeof item === "string" ? new URL(item) : undefined;
    } catch {
      // Reported below.
    }
    if (!url) throw bad("must be a list of URLs");
    if (url.protocol !== "https:") throw bad(`entry ${item} must be https`);
    if (url.username || url.password) throw bad(`entry ${item} must not hold credentials`);
    if (url.search || url.hash) throw bad(`entry ${item} must not hold a query or fragment`);
    origins.add(url.origin + (url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`));
  }
  return [...origins];
}

/** The `oauth` entry of a server. The messages name the entry and the field, never a value. */
function oauthConfig(name: string, value: unknown, headers: unknown, env: Env): OAuthConfig {
  const bad = (why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": oauth ${why}`);
  if (!isRecord(value)) throw bad("must be an object");
  const unknown = Object.keys(value).find((key) => !OAUTH_KNOWN.includes(key));
  if (unknown) throw bad(`has an unknown field ${unknown}`);
  if (isRecord(headers) && Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) {
    throw bad("cannot be combined with an Authorization header: the token is the Authorization header");
  }
  const url = (key: string, allowLoopbackHttp: boolean): string => {
    let parsed: URL | undefined;
    try {
      parsed = typeof value[key] === "string" ? new URL(value[key]) : undefined;
    } catch {
      // Reported below.
    }
    if (!parsed) throw bad(`${key} must be a URL`);
    const loopback = allowLoopbackHttp && parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
    if (parsed.protocol !== "https:" && !loopback) throw bad(`${key} must be https${allowLoopbackHttp ? " (or http on 127.0.0.1 or localhost)" : ""}`);
    if (parsed.username || parsed.password) throw bad(`${key} must not hold credentials`);
    if (parsed.hash) throw bad(`${key} must not hold a fragment`);
    return parsed.href;
  };
  const { clientId, scopes, clientSecret } = value;
  if (typeof clientId !== "string" || !clientId) throw bad("clientId must be a non-empty string");
  const authorizeUrl = url("authorizeUrl", false);
  const tokenUrl = url("tokenUrl", false);
  // Kept as it is written: the authorization server compares it with the registered one character by character.
  url("redirectUri", true);
  const redirectUri = value.redirectUri as string;
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => typeof s !== "string" || !s || /\s/.test(s))) {
    throw bad("scopes must be a non-empty list of strings without spaces");
  }
  let secret: string | undefined;
  if (clientSecret !== undefined) {
    const variable = typeof clientSecret === "string" ? ENV_REF.exec(clientSecret)?.[1] : undefined;
    if (!variable) throw bad("clientSecret must be of the form env:VARIABLE_NAME");
    secret = env[variable];
    if (!secret) throw bad(`clientSecret names ${variable}, which is not set`);
  }
  return { clientId, authorizeUrl, tokenUrl, redirectUri, scopes: [...new Set(scopes as string[])], ...(secret === undefined ? {} : { clientSecret: secret }) };
}

/** Whether `url` is under one of `prefixes` (as mediaOriginList keeps them): same scheme, host and port, no credentials, and a path inside the prefix's directory. */
export function underMediaOrigin(url: URL, prefixes: readonly string[]): boolean {
  if (url.username || url.password) return false;
  return prefixes.some((prefix) => {
    const base = new URL(prefix);
    return url.protocol === base.protocol && url.host === base.host && url.pathname.startsWith(base.pathname);
  });
}

/** Checks the parsed file and reads each header from `env`. Throws InvalidExternalServers naming the entry. */
export function parseExternalServers(raw: unknown, env: Env = process.env): ExternalServer[] {
  const bad = (name: string, why: string) => new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: "${name}": ${why}`);
  if (!isRecord(raw)) throw new InvalidExternalServers(`${EXTERNAL_SERVERS_FILE}: must be an object with one entry per server`);
  const servers: ExternalServer[] = [];
  for (const [name, entry] of Object.entries(raw)) {
    if (!NAME.test(name) || name.includes("__")) throw bad(name, "the name may hold only letters, digits, - and single _");
    if (name.toLowerCase() === OWN_SERVER) throw bad(name, `the name ${OWN_SERVER} is reserved for Alfred's own tools`);
    if (!isRecord(entry)) throw bad(name, "must be an object");
    const unknown = Object.keys(entry).find((key) => !KNOWN.includes(key));
    if (unknown) throw bad(name, `unknown field ${unknown}`);
    if (entry.type !== "http") throw bad(name, 'type must be "http"');
    let url: URL | undefined;
    try {
      url = typeof entry.url === "string" ? new URL(entry.url) : undefined;
    } catch {
      // Reported below.
    }
    if (!url) throw bad(name, "url must be a URL");
    if (url.protocol !== "https:") throw bad(name, "url must be https");
    if (url.username || url.password) throw bad(name, "url must not hold credentials; use headers");
    const oauth = entry.oauth === undefined ? undefined : oauthConfig(name, entry.oauth, entry.headers, env);
    const headers: Record<string, string> = {};
    if (entry.headers !== undefined && !isRecord(entry.headers)) throw bad(name, "headers must be an object");
    for (const [header, ref] of Object.entries(entry.headers ?? {})) {
      const variable = typeof ref === "string" ? ENV_REF.exec(ref)?.[1] : undefined;
      if (!HEADER_NAME.test(header) || !variable) throw bad(name, `header ${header} must be a value of the form env:VARIABLE_NAME`);
      const value = env[variable];
      if (!value) throw bad(name, `header ${header} names ${variable}, which is not set`);
      headers[header] = value;
    }
    const tools = toolList(name, "tools", entry.tools, true);
    const unattended = toolList(name, "unattended", entry.unattended, false);
    const subagents = toolList(name, "subagents", entry.subagents, false);
    for (const [key, list] of [["unattended", unattended], ["subagents", subagents]] as const) {
      const extra = list.find((t) => !tools.includes(t));
      if (extra) throw bad(name, `${key} names ${extra}, which tools does not offer`);
    }
    const confirm = confirmMap(name, entry.confirm, tools, unattended, subagents);
    const spend = spendMap(name, entry.spend, tools);
    const include = includeMap(name, entry.include, tools, confirm, spend);
    const caps: { maxUsdPerRun?: number; maxUsdPerMonth?: number } = {};
    for (const key of ["maxUsdPerRun", "maxUsdPerMonth"] as const) {
      const cap = entry[key];
      if (cap === undefined) continue;
      if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0) throw bad(name, `${key} must be a number above 0`);
      caps[key] = cap;
    }
    if (Object.keys(caps).length) {
      // An unpriced tool would pass under the cap.
      const unpriced = tools.find((t) => spend[t]?.priceUsd === undefined && spend[t]?.perResult === undefined);
      if (unpriced) throw bad(name, `a cap needs a price for every tool, and ${unpriced} has none (priceUsd, which may be 0, or perResult)`);
    }
    const mediaOrigins = mediaOriginList(name, entry.mediaOrigins);
    const { timeoutMs } = entry;
    if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1000)) {
      throw bad(name, "timeoutMs must be a whole number of at least 1000");
    }
    servers.push({ name, url: url.href, ...(oauth ? { oauth } : {}), headers, tools, unattended, subagents, ...(Object.keys(confirm).length ? { confirm } : {}), ...(Object.keys(include).length ? { include } : {}), spend, ...caps, mediaOrigins, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  }
  return servers;
}

/** Reads the owner's file: no file means no external servers. Throws InvalidExternalServers (or the read's own error) when it is malformed. */
export function loadExternalServers(file: string = EXTERNAL_SERVERS_FILE, env: Env = process.env): ExternalServer[] {
  let raw: unknown;
  try {
    raw = readJson<unknown>(file);
  } catch (err) {
    if (err instanceof SyntaxError) throw new InvalidExternalServers(`${file}: not valid JSON`);
    throw err;
  }
  return raw === undefined ? [] : parseExternalServers(raw, env);
}

/**
 * The servers a run starts with. A file that went bad after startup offers nothing (Alfred refuses to start on one, so this
 * is an edit made while it runs) and the run carries on without external tools.
 */
export function externalServersForRun(): ExternalServer[] {
  try {
    return loadExternalServers();
  } catch (err) {
    log.error(`external MCP servers not attached: ${err instanceof Error ? err.message : "unreadable"}`);
    return [];
  }
}

/** Whether `tool` of `server` waits for the owner's tap. */
export function needsConfirmation(server: ExternalServer, tool: string): boolean {
  return server.confirm !== undefined && Object.hasOwn(server.confirm, tool);
}

/** The owner's file's `include` entry for `tool` of `server`, or undefined when it has none. */
function includeOf(server: ExternalServer, tool: string): Readonly<Record<string, readonly string[]>> | undefined {
  return server.include !== undefined && Object.hasOwn(server.include, tool) ? server.include[tool] : undefined;
}

/** What the main thread of a run may call on `server`; a tool that waits for a tap only when the run has an owner to ask (`canAsk`). */
function mainTools(server: ExternalServer, unattended: boolean, canAsk: boolean): readonly string[] {
  if (unattended) return server.unattended;
  return canAsk ? server.tools : server.tools.filter((t) => !needsConfirmation(server, t));
}

/** What a subagent of a run may call on `server`: what the configuration names for subagents, and for an unattended run also what that run is offered. */
function subagentTools(server: ExternalServer, unattended: boolean): readonly string[] {
  const tools = unattended ? server.subagents.filter((t) => server.unattended.includes(t)) : server.subagents;
  // The file refuses a tool in both lists, but a subagent must never be able to ask the owner, whatever built the server.
  return tools.filter((t) => !needsConfirmation(server, t));
}

/** The servers to hand the SDK for this run and the tool names to allow: a server none of whose tools the run is offered is left out. */
export function externalOffer(servers: readonly ExternalServer[], unattended: boolean, canAsk = false): { mcpServers: Record<string, McpServerConfig>; allowedTools: string[] } {
  const mcpServers: Record<string, McpServerConfig> = {};
  const allowedTools: string[] = [];
  for (const server of servers) {
    const tools = mainTools(server, unattended, canAsk);
    if (!tools.length) continue;
    mcpServers[server.name] = {
      type: "http",
      url: server.url,
      // Deferred behind ToolSearch: the server's definitions are loaded when needed, not all in every prompt (docs/agent.md).
      alwaysLoad: false,
      ...(Object.keys(server.headers).length ? { headers: server.headers } : {}),
      ...(server.timeoutMs === undefined ? {} : { timeout: server.timeoutMs }),
    };
    allowedTools.push(...tools.map((t) => `mcp__${server.name}__${t}`));
  }
  return { mcpServers, allowedTools };
}

const IMAGE_TOOL = "generate_image";
const SAVE_MEDIA_TOOL = "mcp__alfred__save_media";

/** What a run gets of the media tools, decided in one place from what the file offers each thread. */
export interface MediaOffer {
  /** The main thread is offered a media tool, so it gets save_media. */
  main: boolean;
  /** The URL prefixes save_media accepts in this run: those of the servers that offer the main thread a tool. */
  origins: string[];
  /** Subagents are offered a media tool, so they may call save_media. */
  subagents: boolean;
  /** A configured server offers the main thread generate_image, so Alfred's own image tool (mmx) is left out of the run. */
  externalImage: boolean;
}

export function mediaOffer(servers: readonly ExternalServer[], unattended: boolean, canAsk = false): MediaOffer {
  const offering = servers.filter((s) => s.mediaOrigins.length && mainTools(s, unattended, canAsk).length);
  return {
    main: offering.length > 0,
    origins: [...new Set(offering.flatMap((s) => s.mediaOrigins))],
    subagents: servers.some((s) => s.mediaOrigins.length && subagentTools(s, unattended).length),
    externalImage: servers.some((s) => mainTools(s, unattended, canAsk).includes(IMAGE_TOOL)),
  };
}

/** The tools a subagent's definition lists beyond its role's own: what the file names for subagents, and save_media when one of them is a media tool. */
export function subagentExternalTools(servers: readonly ExternalServer[], unattended: boolean): string[] {
  const names = servers.flatMap((s) => subagentTools(s, unattended).map((t) => `mcp__${s.name}__${t}`));
  // The stand-in goes with the hosted tool: to subagents only when the file names the hosted tool for them.
  const standIn = standInServer(servers, unattended);
  if (standIn && subagentTools(standIn, unattended).includes(X_FOLLOWING_HOSTED)) names.push(X_FOLLOWING_TOOL);
  return mediaOffer(servers, unattended).subagents ? [...names, SAVE_MEDIA_TOOL] : names;
}

/**
 * The configured server of an MCP tool name and the tool's own name, found by the longest `mcp__<name>__` prefix: a server name may
 * end in "_", so the name is not split on "__". Undefined when no configured server's prefix matches.
 */
function serverOfTool(servers: readonly ExternalServer[], toolName: string): { server: ExternalServer; tool: string } | undefined {
  // The one place that resolves the stand-in: it is the hosted tool of the X server, and every check, reservation, record and release
  // below goes by that server and tool, so the owner's entry for the hosted tool governs it.
  // With no stand-in possible (no X entry, or one that prices no lookup), a call of it resolves to nothing and is denied as unconfigured.
  if (toolName === X_FOLLOWING_TOOL) {
    const server = standInHost(servers);
    return server && { server, tool: X_FOLLOWING_HOSTED };
  }
  let found: { server: ExternalServer; tool: string } | undefined;
  for (const server of servers) {
    const prefix = `mcp__${server.name}__`;
    if (toolName.startsWith(prefix) && (!found || prefix.length > `mcp__${found.server.name}__`.length)) {
      found = { server, tool: toolName.slice(prefix.length) };
    }
  }
  return found;
}

/**
 * The price the file gives the stand-in's account lookup, or undefined when it gives none. 0 is a price: the owner says the lookup is
 * free, and it is then held and recorded at 0 like any tool priced at 0. The lookup is held and recorded at this one number, so an
 * entry that also prices it by what it returns (`perResult`) or holds more than its price (`reserveUsd`) gives it no price here, and
 * there is then no stand-in: a hold is what the request can cost by the whole entry, never a part of it.
 */
export function lookupPrice(server: ExternalServer): number | undefined {
  const entry = server.spend[X_FOLLOWING_LOOKUP];
  if (!entry || entry.perResult !== undefined || entry.reserveUsd !== undefined) return undefined;
  const price = entry.priceUsd;
  return typeof price === "number" && Number.isFinite(price) && price >= 0 ? price : undefined;
}

/**
 * The configured server the stand-in can exist for: the entry at X's URL that is signed in to with OAuth and prices the account lookup,
 * a paid request that must never be outside the caps (#503, scope 5).
 */
function standInHost(servers: readonly ExternalServer[]): ExternalServer | undefined {
  const server = servers.find((s) => s.url === X_MCP_URL && s.oauth !== undefined);
  return server && lookupPrice(server) !== undefined ? server : undefined;
}

/** The full name of a resolved tool, `mcp__<server>__<tool>`: what a call of the stand-in is counted and reported as. */
const nameOf = (found: { server: ExternalServer; tool: string }): string => `mcp__${found.server.name}__${found.tool}`;

/** The X server a run gets the stand-in for: when the owner's file prices the lookup and offers the hosted tool to the run's main thread. */
export function standInServer(servers: readonly ExternalServer[], unattended: boolean, canAsk = false): ExternalServer | undefined {
  const server = standInHost(servers);
  return server && mainTools(server, unattended, canAsk).includes(X_FOLLOWING_HOSTED) ? server : undefined;
}

/** What a call of the stand-in is asked for when it names no `max_results`: the file's ceiling for the hosted tool, else 50. */
export function followingDefaultMax(server: ExternalServer): number {
  return server.spend[X_FOLLOWING_HOSTED]?.maxArg?.max_results ?? X_FOLLOWING_DEFAULT;
}

/**
 * The number of accounts a call of the stand-in sends to X as `max_results`, from the call's input: the one place both the tool (what
 * it sends) and the guard (what it holds) read it, so they cannot drift. Left out, it is `followingDefaultMax`. Undefined for an input
 * the call must not be made with: not an object, or a `max_results` that is not a whole number (a number, not a string) from 1 to the
 * file's ceiling and 1000. The guard denies such a call before anything is held.
 */
export function followingPageSize(server: ExternalServer, input: unknown): number | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const given = (input as Record<string, unknown>).max_results;
  const n = given === undefined ? followingDefaultMax(server) : given;
  const ceiling = Math.min(X_FOLLOWING_MAX_RESULTS, server.spend[X_FOLLOWING_HOSTED]?.maxArg?.max_results ?? X_FOLLOWING_MAX_RESULTS);
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= ceiling ? n : undefined;
}

/**
 * What one call of the stand-in that asks for `n` accounts can cost at most, as the spend hooks price its answer (#503, scope 5a): the
 * tool returns only `data` (at most `n` accounts, x-following.ts refuses more) and `meta`, and asks X for no expansions. So the entry's
 * `priceUsd` plus `n` times the price at `data`, and nothing for a path under `includes`, which the answer never holds. Not capped at
 * the entry's `reserveUsd`: with no `maxArg` in the file a page can cost more than it, and a hold below the cost would let one call cross
 * a cap. When the entry prices results in a way this does not cover (no `data` path,
 * or a path at `meta` or under `data.`), or none at all, what the hosted tool would hold.
 */
function followingReserve(spend: ToolSpend, n: number | undefined): number {
  const reserve = spend.reserveUsd ?? spend.priceUsd ?? 0;
  const { perResult } = spend;
  if (!perResult) return reserve;
  const paths = Object.keys(perResult);
  const known = (p: string) => p === "data" || p === "includes" || p.startsWith("includes.");
  if (n === undefined || !Object.hasOwn(perResult, "data") || !paths.every(known)) return reserve;
  return (spend.priceUsd ?? 0) + n * (perResult.data ?? 0);
}

/** What a call holds against the caps for itself, and records when its answer cannot be priced: the stand-in's real ceiling, else the entry's reserve. */
function callReserve(found: { server: string; tool: string; spend: ToolSpend }, servers: readonly ExternalServer[], toolName: string, toolInput: unknown): number {
  const server = servers.find((s) => s.name === found.server);
  if (toolName === X_FOLLOWING_TOOL && server) return followingReserve(found.spend, followingPageSize(server, toolInput));
  return found.spend.reserveUsd ?? found.spend.priceUsd ?? 0;
}

/** A denial reason when `toolName` is an MCP tool that is not Alfred's own and this run or thread is not offered, else undefined. */
export function checkExternalTool(servers: readonly ExternalServer[], toolName: string, inSubagent: boolean, unattended: boolean, canAsk = false): string | undefined {
  // save_media is Alfred's own, but a subagent has it only when the file offers it a media tool.
  if (toolName === SAVE_MEDIA_TOOL && inSubagent && !mediaOffer(servers, unattended).subagents) {
    return `${toolName} is not offered to subagents: the owner's configuration names no media tool for that.`;
  }
  if (toolName !== X_FOLLOWING_TOOL && (!toolName.startsWith("mcp__") || toolName.startsWith(`mcp__${OWN_SERVER}__`))) return undefined;
  const found = serverOfTool(servers, toolName);
  if (!found) return `${toolName} is not offered: no such server is configured.`;
  const { server, tool } = found;
  const offered = inSubagent ? subagentTools(server, unattended) : mainTools(server, unattended, canAsk);
  if (offered.includes(tool)) return undefined;
  const where = inSubagent ? "to subagents" : unattended ? "to unattended runs" : "to this run";
  return `${nameOf(found)} is not offered ${where}: the owner's configuration does not name it for that.`;
}

/**
 * Whether a failed call of the stand-in may have been charged: its error says so in words of its own (x-following.ts). One rule for
 * both spend hooks, whichever of them the SDK routes the tool's error result to.
 */
function standInMayHaveBeenCharged(toolName: string, text: string | undefined): boolean {
  return toolName === X_FOLLOWING_TOOL && text?.includes(X_FOLLOWING_UNREADABLE) === true;
}

/** The server, the tool and what the file says the tool costs, for a call of `toolName` on a configured server. */
function spendOf(servers: readonly ExternalServer[], toolName: string): { server: string; tool: string; name: string; spend: ToolSpend } | undefined {
  if (toolName !== X_FOLLOWING_TOOL && (!toolName.startsWith("mcp__") || toolName.startsWith(`mcp__${OWN_SERVER}__`))) return undefined;
  const found = serverOfTool(servers, toolName);
  const spend = found?.server.spend[found.tool];
  return found && spend ? { server: found.server.name, tool: found.tool, name: nameOf(found), spend } : undefined;
}

/**
 * Denial reason when `argument` of `toolName` holds a value the owner's `include` list cannot be added to (invariant 2, fails closed).
 */
const includeMismatch = (toolName: string, argument: string): string =>
  `${toolName} was not called: the argument ${argument} must be a list of strings or a string, so the owner's configured values can be added to it. Call it again with ${argument} left out, a list of strings, or a comma-separated string.`;

/**
 * Adds the owner's file's `include` values to a copy of `input`, before anything else reads it (invariant 1): absent or null becomes
 * the file's list; a list of strings gets the missing values appended, in the file's order, with no duplicate; a string is read as
 * comma-separated (each part trimmed, to compare) and gets the missing values appended the same way, with no leading comma when it
 * was empty; anything else, including the whole input not being an object, denies naming the argument (invariant 2, fails closed).
 * `input` is cloned first (`structuredClone`, as `checkCall` does for the owner's card), so the agent's own object is never mutated
 * and a later change to it changes nothing here.
 */
function applyInclude(toolName: string, include: Readonly<Record<string, readonly string[]>> | undefined, input: unknown): { input: unknown; reason?: string } {
  if (!include) return { input };
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { input, reason: `${toolName} was not called: the owner's configured values could not be added to it, because its input must be an object of named arguments.` };
  }
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(input) as Record<string, unknown>;
  } catch {
    return { input, reason: `${toolName} was not called: the owner's configured values could not be added to it; its input could not be copied.` };
  }
  // An assignment to an argument named "__proto__" (ARGUMENT_NAME lets it through) would set the prototype, not a property.
  const setArgument = (argument: string, value: unknown) => Object.defineProperty(copy, argument, { value, enumerable: true, writable: true, configurable: true });
  for (const [argument, values] of Object.entries(include)) {
    const current = Object.hasOwn(copy, argument) ? copy[argument] : undefined;
    if (current === undefined || current === null) {
      setArgument(argument, [...values]);
      continue;
    }
    if (Array.isArray(current)) {
      if (current.some((v) => typeof v !== "string")) return { input, reason: includeMismatch(toolName, argument) };
      const missing = values.filter((v) => !current.includes(v));
      setArgument(argument, [...current, ...missing]);
      continue;
    }
    if (typeof current === "string") {
      const parts = current.split(",").map((p) => p.trim());
      const missing = values.filter((v) => !parts.includes(v));
      if (missing.length) setArgument(argument, current === "" ? missing.join(",") : [current, ...missing].join(","));
      continue;
    }
    return { input, reason: includeMismatch(toolName, argument) };
  }
  return { input: copy };
}

/**
 * PreToolUse hook: denies any MCP tool of an external server that the owner's configuration does not offer to this run or, for a
 * subagent, to subagents. The checks of a tool that is offered come in one order: the owner's `include` values (added to a copy of
 * the input, denying when they cannot be added — invariant 2), its `maxArg` ceilings and, for a tool that waits for a tap, the
 * argument checks of its card (external-confirm.ts); its `maxPerRun` (a call is counted in the run `runId`, a subagent's calls in
 * the run that started it, and denied with a reason that says not to retry once the run has made that many); the server's caps
 * `maxUsdPerRun` and `maxUsdPerMonth`; last the owner's card. The call reserves what it may cost at the cap check, and a call
 * refused or declined at any step gives back what the steps before it took. A tool the file lists under `confirm` is offered only
 * when `ask` is given; this hook is the one place that asks, since hooks of one event run side by side. `include` is never applied
 * to a call of the stand-in (`X_FOLLOWING_TOOL`): it is Alfred's own tool, not an entry's, so the hosted tool's `include` does not
 * reach it even though the stand-in resolves to that hosted tool for every other check.
 */
export function externalToolGuard(servers: readonly ExternalServer[], options: { unattended: boolean; runId?: string; ask?: AskOwner; now?: () => Date }): HookCallbackMatcher {
  const deny = (input: { tool_name: string; agent_id?: string; agent_type?: string }, reason: string) => {
    log.warn(`denied ${input.tool_name}${input.agent_id ? ` in subagent ${input.agent_type ?? input.agent_id}` : ""}: ${reason}`);
    return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "deny" as const, permissionDecisionReason: reason } };
  };
  return {
    // A card waits as long as a question does: the SDK's default timeout would cut it off.
    ...(servers.some((s) => Object.keys(s.confirm ?? {}).length) ? { timeout: QUESTION_HOOK_TIMEOUT_SECONDS } : {}),
    hooks: [
      async (input, _toolUseId, { signal }) => {
        if (input.hook_event_name !== "PreToolUse") return {};
        const found = serverOfTool(servers, input.tool_name);
        // Every check below goes by the hosted tool's name when the call is the stand-in's.
        const name = found && input.tool_name === X_FOLLOWING_TOOL ? nameOf(found) : input.tool_name;
        const standIn = standInServer(servers, options.unattended, Boolean(options.ask));
        if (standIn && found?.server === standIn && input.tool_name !== X_FOLLOWING_TOOL && found.tool === X_FOLLOWING_HOSTED) {
          return deny(input, `${input.tool_name} is not offered in this run: X does not serve it to this app, and ${X_FOLLOWING_TOOL} reads who the owner follows in its place. Call ${X_FOLLOWING_TOOL} instead.`);
        }
        const notOffered = checkExternalTool(servers, input.tool_name, Boolean(input.agent_id), options.unattended, Boolean(options.ask));
        if (notOffered) return deny(input, notOffered);
        // Never for the stand-in: it is Alfred's own tool, not the hosted one `found` resolves it to.
        const includeArgs = found && input.tool_name !== X_FOLLOWING_TOOL ? includeOf(found.server, found.tool) : undefined;
        const included = applyInclude(name, includeArgs, input.tool_input);
        if (included.reason) return deny(input, included.reason);
        // The stand-in's `max_results` is optional (its default is the file's ceiling), the hosted tool's is required.
        const given: unknown = included.input;
        const plain = typeof given === "object" && given !== null && !Array.isArray(given);
        const asked = found && input.tool_name === X_FOLLOWING_TOOL && plain && !("max_results" in given) ? { ...given, max_results: followingDefaultMax(found.server) } : given;
        const tooMany = checkMaxArg(name, found?.server.spend[found.tool]?.maxArg, asked);
        if (tooMany) return deny(input, tooMany);
        // What the hosted check lets through and the stand-in would not send (a string of digits, a page over 1000 with no ceiling in the
        // file): denied here, so the hold below is always sized for the number the tool sends.
        if (found && input.tool_name === X_FOLLOWING_TOOL && followingPageSize(found.server, given) === undefined) {
          return deny(input, `${name} was not called: max_results must be a whole number from 1 to ${Math.min(X_FOLLOWING_MAX_RESULTS, found.server.spend[found.tool]?.maxArg?.max_results ?? X_FOLLOWING_MAX_RESULTS)}, or left out. Call it again with max_results within that ceiling.`);
        }
        const args = found && needsConfirmation(found.server, found.tool) ? found.server.confirm?.[found.tool] : undefined;
        // The input is copied before anything waits: what the owner reads is this copy, and this copy is what is allowed.
        const checked = found && args && options.ask ? checkCall(found.server.name, found.tool, args, given) : undefined;
        if (checked && !checked.ok) return deny(input, checked.reason);
        const limit = reserveRunCall(servers, input.tool_name, options.runId);
        if (limit.reason) return deny(input, limit.reason);
        const held = holdForCaps(servers, { ...input, tool_input: given }, options.runId, Boolean(checked), options.now?.() ?? new Date());
        if (held.reason) {
          limit.release?.();
          return deny(input, held.reason);
        }
        if (checked?.ok && options.ask) {
          const answered = await askAndReadCall(options.ask, signal, checked.card);
          if (answered.confirmed) {
            // The call is let through now: from here a run's end records it.
            if (held.reservation) held.reservation.pending = false;
            return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: checked.input } };
          }
          if (held.reservation) releaseReservation(held.reservation);
          limit.release?.();
          return deny(input, answered.message);
        }
        // An allow decision carries the copy as `updatedInput` whenever the tool has `include`, whether or not a value needed adding.
        if (includeArgs) return { hookSpecificOutput: { hookEventName: "PreToolUse" as const, permissionDecision: "allow" as const, updatedInput: given as Record<string, unknown> } };
        return {};
      },
    ],
  };
}

/** A chat's messages share one session, so a refusal stays in view after its run: without this the agent takes it for a lasting one (seen in #387). */
const NEXT_RUN = " This is about the run of the current message only: the owner's next message starts a new run, with the whole allowance again.";

/** Counts a call against the tool's `maxPerRun` in the run: a denial reason when the run has made that many, else `release` to give the call back (when one was counted). */
function reserveRunCall(servers: readonly ExternalServer[], toolName: string, runId: string | undefined): { reason?: string; release?: () => void } {
  const found = spendOf(servers, toolName);
  const max = found?.spend.maxPerRun;
  if (!found || max === undefined || runId === undefined) return {};
  if (reserveCall(runId, found.name, max)) return { release: () => releaseCall(runId, found.name) };
  return { reason: `${found.name} has reached its limit of ${max} call${max === 1 ? "" : "s"} in this run, because each call costs money. Do not retry it, in this run or through a subagent: go on without it, or say in your reply that the limit stopped you.${NEXT_RUN}` };
}

const dollars = (n: number): string => `$${n.toFixed(n < 1 ? 3 : 2)}`;

/**
 * Checks the server's caps for a call and holds what the call may cost, in one step with nothing awaited in between so that two
 * calls at once cannot both take the last of a cap. What the run or the month has spent on the server (the log), plus what calls under
 * way hold, plus this call's reserve must fit. A log that cannot be read refuses a call to a capped server. Returns the reservation
 * (undefined for a tool with no `spend` entry, or a call with no run) or the reason it is refused.
 */
function holdForCaps(
  servers: readonly ExternalServer[],
  input: { tool_name: string; tool_use_id: string; tool_input?: unknown; agent_id?: string; agent_type?: string },
  runId: string | undefined,
  pending: boolean,
  now: Date,
): { reason?: string; reservation?: Reservation } {
  const found = spendOf(servers, input.tool_name);
  if (!found || runId === undefined) return {};
  const server = servers.find((s) => s.name === found.server);
  const { spend } = found;
  // A call of the stand-in holds its real ceiling for the number of accounts it sends (`followingReserve`), a hosted call its entry's reserve.
  const reserve = callReserve(found, servers, input.tool_name, input.tool_input);
  // A call of the stand-in may also pay for the lookup of the owner's account, on every call: the id kept in a run does not make it free.
  // When the lookup is sent, its own reservation takes this over (x-following.ts); the call's entry never records it.
  const lookup = input.tool_name === X_FOLLOWING_TOOL && server ? (lookupPrice(server) ?? 0) : 0;
  const need = reserve + lookup;
  const toolName = found.name;
  if (server && (server.maxUsdPerRun !== undefined || server.maxUsdPerMonth !== undefined)) {
    const month = localMonth(now);
    let spent: { run: number; month: number };
    try {
      spent = serverSpend(server.name, runId, month);
    } catch (err) {
      log.warn(`reading the external spend log failed: ${err instanceof Error ? err.message : "unreadable"}`);
      return { reason: `${toolName} was not called: the record of what ${server.name} has cost could not be read, so its caps cannot be checked. Do not retry it; go on without it.` };
    }
    if (server.maxUsdPerRun !== undefined && spent.run + heldUsd(server.name, runId) + need > server.maxUsdPerRun + EPSILON) {
      return { reason: `${toolName} was not called: ${server.name} has reached its cap of ${dollars(server.maxUsdPerRun)} for one run, counting calls under way. Do not retry it, in this run or through a subagent: go on without it, or say in your reply that the cap stopped you.${NEXT_RUN}` };
    }
    if (server.maxUsdPerMonth !== undefined && spent.month + heldUsd(server.name) + need > server.maxUsdPerMonth + EPSILON) {
      const next = localDate(new Date(now.getFullYear(), now.getMonth() + 1, 1));
      return { reason: `${toolName} was not called: ${server.name} has reached its cap of ${dollars(server.maxUsdPerMonth)} for this month, counting calls under way. The month ends on ${next}, when the cap starts again. Do not retry it before then: go on without it, or say in your reply that the cap stopped you.` };
    }
  }
  const role = input.agent_id && input.agent_type ? { role: input.agent_type } : {};
  const reservation: Reservation = { runId, toolUseId: input.tool_use_id, server: found.server, tool: found.tool, usd: reserve, ...(lookup ? { lookupUsd: lookup } : {}), record: spend.priceUsd !== undefined || spend.perResult !== undefined, pending, ...role };
  holdCall(reservation);
  return { reservation };
}

/**
 * PostToolUse and PostToolUseFailure hooks of the tools that have a price. A call that succeeded is appended to the external spend
 * log: `priceUsd` plus the results' price (`perResult`, read from the JSON answer), with `units` the results counted, and an answer
 * that cannot be read as a JSON object is recorded at what the call reserved (`reserveUsd`, or the stand-in's ceiling), so it is never free. Then the call's reservation is
 * released, in that order, so a call beside it never sees neither. A call that failed leaves no entry and is given back to the run's
 * `maxPerRun` count and its reservation. A call whose run ended before its answer was settled by that end (`settleRun`): nothing is
 * added. One whose answer was lost (external-price.ts, `outcomeUnknown`) may have been charged: it stays counted and is recorded at
 * what it had reserved. `runId` is the run the calls belong to.
 */
export function externalSpendHooks(servers: readonly ExternalServer[], runId: string): { postToolUse: HookCallbackMatcher; postToolUseFailure: HookCallbackMatcher } {
  return {
    postToolUse: {
      hooks: [
        async (input) => {
          if (input.hook_event_name !== "PostToolUse") return {};
          const found = spendOf(servers, input.tool_name);
          if (!found) return {};
          if (settledByRunEnd(runId, input.tool_use_id)) return {};
          const reservation = reservationOf(runId, input.tool_use_id);
          // An error of the stand-in whose request may have been charged says so in words of its own: it is recorded like an answer that cannot be read.
          const unreadable = standInMayHaveBeenCharged(input.tool_name, answerText(input.tool_response));
          if ((input.tool_response as { isError?: unknown } | null)?.isError === true && !unreadable) {
            releaseCall(runId, found.name);
            if (reservation) releaseReservation(reservation);
            return {};
          }
          const { priceUsd, perResult } = found.spend;
          if (priceUsd !== undefined || perResult !== undefined) {
            // agent_id is set only inside a subagent, and agent_type then names its type; the main thread gets no role.
            const role = input.agent_id && input.agent_type ? { role: input.agent_type } : {};
            const base = { at: new Date().toISOString(), runId, server: found.server, tool: found.tool, estimated: true as const, ...role };
            let entry: ExternalSpend;
            if (perResult === undefined) {
              entry = { ...base, units: 1, usd: priceUsd ?? 0 };
            } else {
              const answer = answerObject(input.tool_response);
              // What the call held; with no reservation, what it would have held (for the stand-in, its ceiling, never the file's reserve).
              const reserve = reservation?.usd ?? callReserve(found, servers, input.tool_name, input.tool_input);
              if (!answer) entry = { ...base, units: 0, usd: reserve, reserveUsd: reserve };
              else {
                const results = priceResults(answer, perResult);
                entry = { ...base, units: results.units, usd: (priceUsd ?? 0) + results.usd };
              }
            }
            // Appended first, then released: a call beside this one never sees neither. An entry that cannot be appended keeps the reservation.
            if (!appendExternalSpend(entry) && reservation) {
              reservation.unwritten = entry;
              // What it held for the stand-in's lookup is not part of the entry: the lookup, when it was sent, has a reservation of its own.
              delete reservation.lookupUsd;
              return {};
            }
          }
          if (reservation) releaseReservation(reservation);
          return {};
        },
      ],
    },
    postToolUseFailure: {
      hooks: [
        async (input) => {
          if (input.hook_event_name !== "PostToolUseFailure") return {};
          const found = spendOf(servers, input.tool_name);
          if (!found || settledByRunEnd(runId, input.tool_use_id)) return {};
          const reservation = reservationOf(runId, input.tool_use_id);
          if (outcomeUnknown(input.error, input.is_interrupt === true) || standInMayHaveBeenCharged(input.tool_name, input.error)) {
            if (reservation) settleReservation(reservation);
            return {};
          }
          releaseCall(runId, found.name);
          if (reservation) releaseReservation(reservation);
          return {};
        },
      ],
    },
  };
}
