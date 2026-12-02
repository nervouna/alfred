// OAuth 2.0 sign-in for an external MCP server (authorization code with PKCE, S256), and keeping its token fresh.
//
// The owner signs in once from a terminal (`mcp-login`); the token lives in $STATE_DIR/mcp-oauth/<server>.json, outside the
// workspace, mode 600 in a folder of mode 700. Alfred's process refreshes it in the background and a run reads whatever is
// current when it starts, so no token is ever read from, or written to, the configuration. Refresh tokens may be single-use, so
// the order of a refresh is fixed: the endpoint answers, the answer is written, and only then is the new token used.
//
// Nothing here puts a token, an authorization code, a client secret or a response body in a log line, an error or the terminal:
// what is reported is the HTTP status and the `error` code when that is a plain word.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { describeError, log } from "../log.ts";
import { STATE_DIR, readJson, writeJson } from "../store.ts";
import type { ExternalServer, OAuthConfig } from "./external.ts";
import { loadExternalServers } from "./external.ts";

export const OAUTH_DIR = path.join(STATE_DIR, "mcp-oauth");

/** A token with less than this left is refreshed. */
export const REFRESH_WITHIN_MS = 45 * 60_000;
/** A run is not given a token that is about to lapse. */
const USABLE_MARGIN_MS = 60_000;
const CHECK_EVERY_MS = 60_000;
const BACKOFF_FIRST_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

/** What the module touches outside itself, so a test can replace it. */
export interface OAuthDeps {
  dir: string;
  fetch: typeof fetch;
  now: () => number;
  write: (file: string, data: unknown) => void;
  timeoutMs: number;
}

const defaults = (): OAuthDeps => ({ dir: OAUTH_DIR, fetch: (...args) => fetch(...args), now: Date.now, write: writeJson, timeoutMs: REQUEST_TIMEOUT_MS });
const withDeps = (deps?: Partial<OAuthDeps>): OAuthDeps => ({ ...defaults(), ...deps });

/** The token file of a server. It belongs to one server URL, client and token endpoint, and is used for no other. */
export interface TokenFile {
  url: string;
  clientId: string;
  tokenUrl: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  scopes: string[];
}

const tokenPath = (server: string, d: OAuthDeps) => path.join(d.dir, `${server}.json`);

function parseTokenFile(raw: unknown): TokenFile | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const t = raw as Record<string, unknown>;
  const strings = ["url", "clientId", "tokenUrl", "accessToken", "refreshToken"] as const;
  if (strings.some((k) => typeof t[k] !== "string" || !t[k])) return undefined;
  if (typeof t.expiresAt !== "number" || !Number.isFinite(t.expiresAt)) return undefined;
  if (!Array.isArray(t.scopes) || t.scopes.some((s) => typeof s !== "string")) return undefined;
  return t as unknown as TokenFile;
}

/** The file as stored, whatever it belongs to; undefined when absent or unreadable. */
function readFileOf(server: string, d: OAuthDeps): TokenFile | undefined {
  try {
    return parseTokenFile(readJson<unknown>(tokenPath(server, d)));
  } catch {
    return undefined;
  }
}

/** The server's token when the file is for this very URL, client and token endpoint; otherwise the server counts as not signed in. */
export function readToken(server: ExternalServer, deps?: Partial<OAuthDeps>): TokenFile | undefined {
  if (!server.oauth) return undefined;
  const token = readFileOf(server.name, withDeps(deps));
  if (!token) return undefined;
  return token.url === server.url && token.clientId === server.oauth.clientId && token.tokenUrl === server.oauth.tokenUrl ? token : undefined;
}

function saveToken(server: string, token: TokenFile, d: OAuthDeps): void {
  fs.mkdirSync(d.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(d.dir, 0o700);
  d.write(tokenPath(server, d), token);
}

// --- The token endpoint -------------------------------------------------------------------------------------------------

type Answer =
  | { ok: true; accessToken: string; refreshToken?: string; expiresInMs: number; scopes?: string[] }
  | {
      ok: false;
      /** A later try with the same token may succeed. */
      retry: boolean;
      /** Safe to log: a status and a plain-word error code, or a kind of failure. */
      why: string;
    };

const PLAIN_WORD = /^[A-Za-z_]{1,40}$/;
/** application/x-www-form-urlencoded encoding of one value, as client_secret_basic asks for the id and the secret. */
const formEncode = (value: string) => new URLSearchParams([["", value]]).toString().slice(1);

async function requestToken(oauth: OAuthConfig, params: Record<string, string>, d: OAuthDeps): Promise<Answer> {
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (oauth.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${formEncode(oauth.clientId)}:${formEncode(oauth.clientSecret)}`).toString("base64")}`;
  else body.set("client_id", oauth.clientId);
  let res: Response;
  try {
    // A redirect would carry the request, and with it the token, to a host the owner did not name.
    res = await d.fetch(oauth.tokenUrl, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(d.timeoutMs) });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const code = ((err as { cause?: { code?: unknown } } | null)?.cause?.code ?? (err as { code?: unknown } | null)?.code) as unknown;
    return { ok: false, retry: true, why: name === "TimeoutError" ? "timeout" : `network error${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` ${code}` : ""}` };
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, retry: true, why: `HTTP ${res.status} (redirects are refused)` };
  }
  let json: unknown;
  try {
    json = JSON.parse(await res.text());
  } catch {
    json = undefined;
  }
  const record = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
  if (!res.ok) {
    const code = typeof record.error === "string" && PLAIN_WORD.test(record.error) ? record.error : undefined;
    return { ok: false, retry: res.status !== 400 && res.status !== 401, why: `HTTP ${res.status}${code ? `, ${code}` : ""}` };
  }
  const { access_token: access, refresh_token: refresh, expires_in: expiresIn, scope } = record;
  if (typeof access !== "string" || !access || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { ok: false, retry: true, why: `HTTP ${res.status}, an answer without a usable token` };
  }
  return {
    ok: true,
    accessToken: access,
    ...(typeof refresh === "string" && refresh ? { refreshToken: refresh } : {}),
    expiresInMs: expiresIn * 1000,
    ...(typeof scope === "string" && scope.trim() ? { scopes: scope.trim().split(/\s+/) } : {}),
  };
}

// --- Signing in -----------------------------------------------------------------------------------------------------------

export interface PendingLogin {
  url: string;
  verifier: string;
  state: string;
}

const b64url = (buf: Buffer) => buf.toString("base64url");

/** The authorization URL to open, and what is needed to finish: a PKCE verifier (S256) and a random `state`. */
export function startLogin(server: ExternalServer): PendingLogin {
  const oauth = server.oauth;
  if (!oauth) throw new Error(`"${server.name}" has no oauth entry`);
  const verifier = b64url(crypto.randomBytes(32));
  const state = b64url(crypto.randomBytes(16));
  const url = new URL(oauth.authorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", oauth.clientId);
  url.searchParams.set("redirect_uri", oauth.redirectUri);
  url.searchParams.set("scope", oauth.scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", b64url(crypto.createHash("sha256").update(verifier).digest()));
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.href, verifier, state };
}

export interface LoginResult {
  server: string;
  scopes: string[];
  expiresAt: number;
}

/**
 * Finishes a sign-in from the address the browser ended on. Checks `state`, reports an `error` in the address, exchanges the code,
 * requires a refresh token and only then writes the file. Every failure leaves the file as it was, and no message holds the code.
 */
export async function completeLogin(server: ExternalServer, pending: PendingLogin, pasted: string, deps?: Partial<OAuthDeps>): Promise<LoginResult> {
  const d = withDeps(deps);
  const oauth = server.oauth;
  if (!oauth) throw new Error(`"${server.name}" has no oauth entry`);
  let address: URL;
  try {
    address = new URL(pasted.trim());
  } catch {
    throw new Error("that is not an address: paste the whole address the browser ended on");
  }
  const got = Buffer.from(address.searchParams.get("state") ?? "");
  const want = Buffer.from(pending.state);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new Error("the address does not belong to this sign-in (its state differs): start again");
  const error = address.searchParams.get("error");
  if (error) throw new Error(`the server refused the sign-in: ${PLAIN_WORD.test(error) ? error : "an error"}`);
  const code = address.searchParams.get("code");
  if (!code) throw new Error("the address holds no code");
  const answer = await requestToken(oauth, { grant_type: "authorization_code", code, redirect_uri: oauth.redirectUri, code_verifier: pending.verifier }, d);
  if (!answer.ok) throw new Error(`the token endpoint refused the code: ${answer.why}`);
  if (!answer.refreshToken) throw new Error("the token endpoint gave no refresh token, so the sign-in could not be kept fresh (is offline access in the scopes?)");
  const expiresAt = d.now() + answer.expiresInMs;
  const scopes = answer.scopes ?? [...oauth.scopes];
  saveToken(server.name, { url: server.url, clientId: oauth.clientId, tokenUrl: oauth.tokenUrl, accessToken: answer.accessToken, refreshToken: answer.refreshToken, expiresAt, scopes }, d);
  return { server: server.name, scopes, expiresAt };
}

/** The sign-in as a terminal conversation: prints the URL, asks for the address, reports the outcome. `ask` reads one line. */
export async function runLogin(server: ExternalServer, io: { ask: (prompt: string) => Promise<string>; print: (line: string) => void }, deps?: Partial<OAuthDeps>): Promise<void> {
  const pending = startLogin(server);
  io.print(`Open this address in a browser and sign in:\n\n${pending.url}\n`);
  const pasted = await io.ask("Then paste the address the browser ended on: ");
  const done = await completeLogin(server, pending, pasted, deps);
  io.print(`Signed in to ${done.server}. Scopes: ${done.scopes.join(" ")}. Access token until ${new Date(done.expiresAt).toISOString()} (Alfred refreshes it while it runs).`);
}

/** One line per configured server with `oauth`: whether it is signed in and until when its access token lasts. */
export function describeLogins(servers: readonly ExternalServer[], deps?: Partial<OAuthDeps>): string[] {
  const d = withDeps(deps);
  return servers
    .filter((s) => s.oauth)
    .map((s) => {
      const token = readToken(s, d);
      if (!token) return `${s.name}: not signed in`;
      return `${s.name}: signed in, access token ${token.expiresAt > d.now() ? "until" : "lapsed at"} ${new Date(token.expiresAt).toISOString()}`;
    });
}

// --- Using the token in a run ---------------------------------------------------------------------------------------------

const warnedSignedOut = new Set<string>();

/**
 * The servers of a run with their current token: a server with `oauth` gets `Authorization: Bearer …` beside its other headers,
 * and one with no token that is still valid is left out (one warning in the log until it is signed in again). Servers without
 * `oauth` are returned as they are.
 */
export function withOAuthTokens(servers: readonly ExternalServer[], deps?: Partial<OAuthDeps>): ExternalServer[] {
  const d = withDeps(deps);
  const out: ExternalServer[] = [];
  for (const server of servers) {
    if (!server.oauth) {
      out.push(server);
      continue;
    }
    const token = readToken(server, d);
    if (!token || token.expiresAt - d.now() < USABLE_MARGIN_MS) {
      if (!warnedSignedOut.has(server.name)) {
        warnedSignedOut.add(server.name);
        log.warn(`external MCP server "${server.name}" is left out of runs: it has no valid sign-in (run: node src/cli.ts mcp-login ${server.name})`);
      }
      continue;
    }
    warnedSignedOut.delete(server.name);
    out.push({ ...server, headers: { ...server.headers, Authorization: `Bearer ${token.accessToken}` } });
  }
  return out;
}

// --- Keeping it fresh -----------------------------------------------------------------------------------------------------

interface Upkeep {
  inflight?: Promise<void>;
  /** The refresh token the endpoint refused for good: it is not tried again, but a new file starts over. */
  refused?: string;
  /** The refresh token the backoff below belongs to: a new sign-in does not inherit it. */
  waiting?: string;
  retryAt: number;
  backoffMs: number;
}

export interface OAuthRefresher {
  /** One check of every server now; resolves when the refreshes it started are done. */
  check(): Promise<void>;
  /** Stops the checks and waits for a refresh under way (bounded by the request's timeout). */
  stop(): Promise<void>;
}

/**
 * Alfred's process owns the refresh: the caller checks at start, and this checks once a minute (`every`); a token with under 45
 * minutes left is refreshed, one request per server at a time. `servers` is read at each check, so a changed configuration
 * applies without a restart and a token is never refreshed at an endpoint it was not issued for.
 */
export function startOAuthRefresh(options: { servers?: () => ExternalServer[]; deps?: Partial<OAuthDeps>; every?: number } = {}): OAuthRefresher {
  const d = withDeps(options.deps);
  const servers = options.servers ?? (() => loadExternalServers());
  const upkeep = new Map<string, Upkeep>();
  let lastLoadError: string | undefined;

  const stateOf = (name: string): Upkeep => {
    let s = upkeep.get(name);
    if (!s) upkeep.set(name, (s = { retryAt: 0, backoffMs: 0 }));
    return s;
  };

  async function refresh(server: ExternalServer, token: TokenFile, state: Upkeep): Promise<void> {
    const answer = await requestToken(server.oauth!, { grant_type: "refresh_token", refresh_token: token.refreshToken }, d);
    if (!answer.ok) {
      if (!answer.retry) {
        state.refused = token.refreshToken;
        log.error(`external MCP server "${server.name}": the sign-in ended (${answer.why}); run: node src/cli.ts mcp-login ${server.name}`);
        return;
      }
      if (state.waiting !== token.refreshToken) state.backoffMs = 0;
      state.waiting = token.refreshToken;
      state.backoffMs = Math.min(Math.max(state.backoffMs * 2, BACKOFF_FIRST_MS), BACKOFF_MAX_MS);
      state.retryAt = d.now() + state.backoffMs;
      log.warn(`external MCP server "${server.name}": refreshing the token failed (${answer.why}); trying again in ${Math.round(state.backoffMs / 60_000)} min`);
      return;
    }
    state.backoffMs = 0;
    state.retryAt = 0;
    // The owner may have signed in again while the request was out: that file is newer than this answer, so it stays.
    // The read and the write follow each other with nothing between them.
    const current = readFileOf(server.name, d);
    if (!current || current.refreshToken !== token.refreshToken) {
      log.info(`external MCP server "${server.name}": the sign-in changed during a refresh; the new one is kept`);
      return;
    }
    try {
      saveToken(server.name, { ...token, accessToken: answer.accessToken, refreshToken: answer.refreshToken ?? token.refreshToken, expiresAt: d.now() + answer.expiresInMs, scopes: answer.scopes ?? token.scopes }, d);
    } catch (err) {
      // The new token is not used: a run reads only the file, and a token that is not saved is not one a later refresh could follow.
      log.error(`external MCP server "${server.name}": saving the refreshed token failed, so it is not used: ${describeError(err)}`);
    }
  }

  function refreshOne(server: ExternalServer): Promise<void> {
    const state = stateOf(server.name);
    if (state.inflight) return state.inflight;
    const token = readToken(server, d);
    if (!token || token.expiresAt - d.now() >= REFRESH_WITHIN_MS) return Promise.resolve();
    if (state.refused === token.refreshToken || (state.waiting === token.refreshToken && state.retryAt > d.now())) return Promise.resolve();
    const run = refresh(server, token, state)
      .catch((err) => log.error(`external MCP server "${server.name}": refreshing the token failed: ${describeError(err)}`))
      .finally(() => {
        state.inflight = undefined;
      });
    state.inflight = run;
    return run;
  }

  const check = async (): Promise<void> => {
    let list: ExternalServer[];
    try {
      list = servers();
      lastLoadError = undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : "unreadable";
      if (message !== lastLoadError) log.warn(`token refresh skipped, the external MCP servers cannot be read: ${message}`);
      lastLoadError = message;
      return;
    }
    await Promise.all(list.filter((s) => s.oauth).map(refreshOne));
  };

  const timer = setInterval(() => void check(), options.every ?? CHECK_EVERY_MS);
  timer.unref();
  return {
    check,
    async stop() {
      clearInterval(timer);
      await Promise.allSettled([...upkeep.values()].map((s) => s.inflight));
    },
  };
}
