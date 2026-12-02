import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import type { Bot } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-mcp-oauth-")));
const workspace = path.join(tmp, "workspace");
process.env.ALFRED_WORKSPACE = workspace;
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
process.env.ALFRED_WORKBENCH = "";
process.env.ALFRED_WORKBENCH_URL = "";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EXTERNAL_SERVERS_FILE, InvalidExternalServers, parseExternalServers } = await import("./external.ts");
const { OAUTH_DIR, completeLogin, describeLogins, readToken, startLogin, startOAuthRefresh, withOAuthTokens } = await import("./mcp-oauth.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { ensureBotHome } = await import("../bots/home.ts");
import type { ExternalServer } from "./external.ts";
import type { OAuthDeps, TokenFile } from "./mcp-oauth.ts";

// What must never show up in a log line or on the terminal.
const SECRETS = { access: "AT-secret-one", refresh: "RT-secret-one", code: "CODE-secret-xyz", client: "CLIENT-secret-value", body: "BODY-marker-xyz" };
const logged: string[] = [];
const realLog = console.log;
const realError = console.error;
before(() => {
  console.log = (...args: unknown[]) => void logged.push(args.join(" "));
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
});
after(() => {
  console.log = realLog;
  console.error = realError;
});

// --- A token endpoint on loopback ---------------------------------------------------------------------------------------

interface Seen {
  headers: http.IncomingHttpHeaders;
  form: URLSearchParams;
}
interface Reply {
  status?: number;
  body?: unknown;
  location?: string;
  /** Runs before the answer, e.g. the owner signing in meanwhile. */
  during?: () => void;
}
let seen: Seen[] = [];
let reply: (seen: Seen, n: number) => Reply = () => ({ status: 500 });
let endpoint: http.Server;
let base = "";
let otherCount = 0;
let otherServer: http.Server;
let otherBase = "";

before(async () => {
  endpoint = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const one: Seen = { headers: req.headers, form: new URLSearchParams(raw) };
      seen.push(one);
      const r = reply(one, seen.length);
      r.during?.();
      if (r.location) {
        res.writeHead(r.status ?? 302, { Location: r.location });
        res.end();
        return;
      }
      res.writeHead(r.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  otherServer = http.createServer((_req, res) => {
    otherCount++;
    res.end("{}");
  });
  await Promise.all([new Promise<void>((r) => endpoint.listen(0, "127.0.0.1", r)), new Promise<void>((r) => otherServer.listen(0, "127.0.0.1", r))]);
  base = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
  otherBase = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
});
after(() => {
  endpoint.closeAllConnections();
  otherServer.closeAllConnections();
  endpoint.close();
  otherServer.close();
});

let dir = "";
let clock = Date.parse("2026-12-02T10:00:00Z");
let counter = 0;
const MIN = 60_000;
const deps = (more: Partial<OAuthDeps> = {}): Partial<OAuthDeps> => ({ dir, now: () => clock, ...more });

afterEach(() => {
  seen = [];
  reply = () => ({ status: 500 });
  otherCount = 0;
  fs.rmSync(EXTERNAL_SERVERS_FILE, { force: true });
});

function fresh(): void {
  dir = path.join(tmp, `tokens-${counter++}`);
  clock = Date.parse("2026-12-02T10:00:00Z");
}

function server(more: Partial<ExternalServer> = {}, oauth: Partial<NonNullable<ExternalServer["oauth"]>> = {}): ExternalServer {
  return {
    name: "x",
    url: "https://mcp.example/mcp",
    headers: {},
    tools: ["search"],
    unattended: [],
    subagents: [],
    spend: {},
    mediaOrigins: [],
    oauth: { clientId: "client-1", authorizeUrl: "https://auth.example/authorize", tokenUrl: `${base}/token`, redirectUri: "http://127.0.0.1:8123/cb", scopes: ["tweet.read", "offline.access"], ...oauth },
    ...more,
  };
}

function tokenFile(s: ExternalServer, more: Partial<TokenFile> = {}): TokenFile {
  return { url: s.url, clientId: s.oauth!.clientId, tokenUrl: s.oauth!.tokenUrl, accessToken: SECRETS.access, refreshToken: SECRETS.refresh, expiresAt: clock + 10 * MIN, scopes: ["tweet.read"], ...more };
}

function put(s: ExternalServer, more: Partial<TokenFile> = {}, where = dir): void {
  fs.mkdirSync(where, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(where, `${s.name}.json`), JSON.stringify(tokenFile(s, more)), { mode: 0o600 });
}

const get = (s: ExternalServer, where = dir): TokenFile => JSON.parse(fs.readFileSync(path.join(where, `${s.name}.json`), "utf-8")) as TokenFile;
const exists = (s: ExternalServer) => fs.existsSync(path.join(dir, `${s.name}.json`));

const ok = (access: string, refresh: string | undefined, expiresIn = 7200) => ({ body: { access_token: access, ...(refresh ? { refresh_token: refresh } : {}), expires_in: expiresIn, token_type: "bearer", scope: "tweet.read offline.access" } });
const mode = (p: string) => fs.statSync(p).mode & 0o777;

// --- The configuration ---------------------------------------------------------------------------------------------------

const cfg = {
  clientId: "client-1",
  authorizeUrl: "https://auth.example/authorize",
  tokenUrl: "https://auth.example/token",
  redirectUri: "https://app.example/cb",
  scopes: ["tweet.read", "offline.access"],
};
const entry = (oauth: unknown, more: object = {}) => ({ x: { type: "http", url: "https://mcp.example/mcp", tools: ["search"], oauth, ...more } });

test("an oauth entry is read, with a secret taken from the environment", () => {
  const [plain] = parseExternalServers(entry(cfg));
  assert.deepEqual(plain?.oauth, cfg);
  const [secret] = parseExternalServers(entry({ ...cfg, clientSecret: "env:OAUTH_TEST_SECRET", redirectUri: "http://localhost:3000/cb" }), { OAUTH_TEST_SECRET: SECRETS.client });
  assert.equal(secret?.oauth?.clientSecret, SECRETS.client);
  assert.equal(secret?.oauth?.redirectUri, "http://localhost:3000/cb");
  assert.equal(parseExternalServers(entry({ ...cfg, redirectUri: "https://app.example" }))[0]?.oauth?.redirectUri, "https://app.example", "as written, with no slash added");
});

test("a malformed oauth entry is refused naming the entry and no secret", () => {
  const env = { OAUTH_TEST_SECRET: SECRETS.client };
  const cases: [unknown, object, RegExp][] = [
    [{ ...cfg, extra: 1 }, {}, /unknown field extra/],
    [{ ...cfg, clientId: "" }, {}, /clientId/],
    [{ ...cfg, tokenUrl: "http://auth.example/token" }, {}, /tokenUrl must be https/],
    [{ ...cfg, authorizeUrl: "https://u:p@auth.example/a" }, {}, /authorizeUrl must not hold credentials/],
    [{ ...cfg, authorizeUrl: "nope" }, {}, /authorizeUrl must be a URL/],
    [{ ...cfg, redirectUri: "http://evil.example/cb" }, {}, /redirectUri must be https/],
    [{ ...cfg, redirectUri: "http://user:pw@127.0.0.1/cb" }, {}, /redirectUri must not hold credentials/],
    [{ ...cfg, scopes: [] }, {}, /scopes/],
    [{ ...cfg, scopes: ["a b"] }, {}, /scopes/],
    [{ ...cfg, scopes: "a" }, {}, /scopes/],
    [{ ...cfg, clientSecret: "plain-secret-value" }, {}, /clientSecret must be of the form env/],
    [{ ...cfg, clientSecret: "env:OAUTH_TEST_MISSING" }, {}, /OAUTH_TEST_MISSING, which is not set/],
    [cfg, { headers: { authorization: "env:OAUTH_TEST_SECRET" } }, /Authorization header/],
    [cfg, { headers: { AUTHORIZATION: "env:OAUTH_TEST_SECRET" } }, /Authorization header/],
    ["text", {}, /must be an object/],
  ];
  for (const [oauth, more, message] of cases) {
    assert.throws(() => parseExternalServers(entry(oauth, more), env), (err) => err instanceof InvalidExternalServers && message.test(err.message) && err.message.includes('"x"') && !err.message.includes(SECRETS.client) && !err.message.includes("plain-secret-value"), JSON.stringify(oauth));
  }
  // Another header beside oauth is fine.
  assert.equal(parseExternalServers(entry(cfg, { headers: { "X-Other": "env:OAUTH_TEST_SECRET" } }), env)[0]?.headers["X-Other"], SECRETS.client);
});

// --- Signing in ----------------------------------------------------------------------------------------------------------

const answerFor = (pendingState: string, code = SECRETS.code) => `http://127.0.0.1:8123/cb?code=${code}&state=${pendingState}`;

test("a sign-in sends the PKCE parameters, exchanges the code with the verifier and writes a private file", async () => {
  fresh();
  const s = server();
  const pending = startLogin(s);
  const url = new URL(pending.url);
  assert.equal(`${url.origin}${url.pathname}`, "https://auth.example/authorize");
  const p = url.searchParams;
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("client_id"), "client-1");
  assert.equal(p.get("redirect_uri"), "http://127.0.0.1:8123/cb");
  assert.equal(p.get("scope"), "tweet.read offline.access");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("state"), pending.state);
  assert.ok(pending.state.length >= 16);
  assert.notEqual(startLogin(s).state, pending.state);

  reply = () => ok(SECRETS.access, SECRETS.refresh);
  const done = await completeLogin(s, pending, answerFor(pending.state), deps());
  assert.deepEqual(done, { server: "x", scopes: ["tweet.read", "offline.access"], expiresAt: clock + 7200_000 });
  const form = seen[0]!.form;
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("code"), SECRETS.code);
  assert.equal(form.get("redirect_uri"), "http://127.0.0.1:8123/cb");
  const verifier = form.get("code_verifier")!;
  assert.equal(crypto.createHash("sha256").update(verifier).digest("base64url"), p.get("code_challenge"), "the verifier matches the challenge");

  const file = path.join(dir, "x.json");
  assert.equal(mode(file), 0o600);
  assert.equal(mode(dir), 0o700);
  assert.deepEqual(get(s), { url: s.url, clientId: "client-1", tokenUrl: s.oauth!.tokenUrl, accessToken: SECRETS.access, refreshToken: SECRETS.refresh, expiresAt: clock + 7200_000, scopes: ["tweet.read", "offline.access"] });
});

test("a wrong state, an error in the address and an answer without a refresh token each write nothing", async () => {
  fresh();
  const s = server();
  reply = () => ok(SECRETS.access, SECRETS.refresh);
  const pending = startLogin(s);
  await assert.rejects(completeLogin(s, pending, answerFor("not-the-state"), deps()), /state/);
  await assert.rejects(completeLogin(s, pending, `http://127.0.0.1:8123/cb?error=access_denied&state=${pending.state}`, deps()), /access_denied/);
  await assert.rejects(completeLogin(s, pending, `http://127.0.0.1:8123/cb?error=${SECRETS.body}%20odd&state=${pending.state}`, deps()), (err: Error) => !err.message.includes(SECRETS.body));
  await assert.rejects(completeLogin(s, pending, "not an address", deps()), /not an address/);
  await assert.rejects(completeLogin(s, pending, `http://127.0.0.1:8123/cb?state=${pending.state}`, deps()), /no code/);
  assert.equal(seen.length, 0, "no request went out for any of them");
  assert.equal(exists(s), false);

  reply = () => ok(SECRETS.access, undefined);
  await assert.rejects(completeLogin(s, pending, answerFor(pending.state), deps()), (err: Error) => /refresh token/.test(err.message) && !err.message.includes(SECRETS.code));
  assert.equal(exists(s), false);

  reply = () => ({ status: 400, body: { error: "invalid_grant", error_description: SECRETS.body } });
  await assert.rejects(completeLogin(s, pending, answerFor(pending.state), deps()), (err: Error) => /400, invalid_grant/.test(err.message) && !err.message.includes(SECRETS.body));
  assert.equal(exists(s), false);
});

test("a public client sends its id in the body, a confidential one Basic with the id and secret form-encoded", async () => {
  fresh();
  put(server(), { expiresAt: clock + MIN });
  reply = () => ok("AT-new", "RT-new", 600);
  await startOAuthRefresh({ servers: () => [server()], deps: deps(), every: 1e9 }).check();
  assert.equal(seen[0]!.headers.authorization, undefined);
  assert.equal(seen[0]!.form.get("client_id"), "client-1");
  assert.equal(seen[0]!.form.get("client_secret"), null);

  fresh();
  const secret = "se cret/+&=é";
  const conf = server({}, { clientId: "id:1 x", clientSecret: secret });
  put(conf, { expiresAt: clock + MIN });
  seen = [];
  await startOAuthRefresh({ servers: () => [conf], deps: deps(), every: 1e9 }).check();
  const basic = Buffer.from(seen[0]!.headers.authorization!.replace(/^Basic /, ""), "base64").toString("utf-8");
  const enc = (v: string) => new URLSearchParams([["", v]]).toString().slice(1);
  assert.equal(basic, `${enc("id:1 x")}:${enc(secret)}`);
  assert.equal(seen[0]!.form.get("client_id"), null, "the id is in the Basic header only");
});

// --- Keeping it fresh ----------------------------------------------------------------------------------------------------

test("a token with more than 45 minutes left is left alone, and a refresh sends the stored refresh token", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + 46 * MIN });
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await refresher.check();
  assert.equal(seen.length, 0);
  clock += 2 * MIN;
  reply = () => ok("AT-new", "RT-new", 7200);
  await refresher.check();
  assert.equal(seen[0]!.form.get("grant_type"), "refresh_token");
  assert.equal(seen[0]!.form.get("refresh_token"), SECRETS.refresh);
  assert.deepEqual(get(s), tokenFile(s, { accessToken: "AT-new", refreshToken: "RT-new", expiresAt: clock + 7200_000, scopes: ["tweet.read", "offline.access"] }));
  assert.equal(mode(path.join(dir, "x.json")), 0o600);
  await refresher.stop();
});

test("rotation: the second refresh sends the refresh token of the first answer, and two checks at once make one request", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = (_seen, n) => ok(`AT-${n}`, `RT-${n}`, 600);
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await Promise.all([refresher.check(), refresher.check()]);
  assert.equal(seen.length, 1);
  await refresher.check();
  assert.equal(seen.length, 2, "the answer lasts 10 minutes, so it is due again");
  assert.equal(seen[0]!.form.get("refresh_token"), SECRETS.refresh);
  assert.equal(seen[1]!.form.get("refresh_token"), "RT-1");
  assert.equal(get(s).refreshToken, "RT-2");
  await refresher.stop();
});

test("the write comes first: when the file cannot be written the new token is not used and the failure is logged", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ok("AT-new", "RT-new", 7200);
  const before = logged.length;
  const refresher = startOAuthRefresh({
    servers: () => [s],
    deps: deps({
      write: () => {
        throw new Error("disk full");
      },
    }),
    every: 1e9,
  });
  await refresher.check();
  assert.equal(seen.length, 1);
  assert.equal(get(s).accessToken, SECRETS.access, "the file is as it was");
  assert.deepEqual(
    withOAuthTokens([s], deps()).map((x) => x.headers.Authorization),
    [`Bearer ${SECRETS.access}`],
    "a run still sees only what is in the file",
  );
  assert.match(logged.slice(before).join("\n"), /saving the refreshed token failed, so it is not used: disk full/);
  await refresher.stop();
});

test("when the owner signs in during a refresh, the file of that sign-in survives", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ({ ...ok("AT-late", "RT-late", 7200), during: () => put(s, { accessToken: "AT-owner", refreshToken: "RT-owner", expiresAt: clock + 7200_000 }) });
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await refresher.check();
  assert.equal(get(s).accessToken, "AT-owner");
  assert.equal(get(s).refreshToken, "RT-owner");
  await refresher.stop();
});

test("invalid_grant ends the tries for that token, and a new file starts them again", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ({ status: 400, body: { error: "invalid_grant", error_description: SECRETS.body } });
  const before = logged.length;
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await refresher.check();
  clock += 60 * MIN;
  await refresher.check();
  await refresher.check();
  assert.equal(seen.length, 1, "no more tries with that refresh token");
  const errors = logged.slice(before).filter((l) => / ERROR /.test(l));
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /"x".*400, invalid_grant.*mcp-login x/);

  put(s, { accessToken: "AT-2", refreshToken: "RT-2", expiresAt: clock + MIN });
  reply = () => ok("AT-3", "RT-3", 7200);
  await refresher.check();
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.form.get("refresh_token"), "RT-2");
  assert.equal(get(s).accessToken, "AT-3");
  await refresher.stop();
});

test("a 503, a 429, a timeout and a network error are tried again after a backoff of 1 to 15 minutes", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ({ status: 503, body: { error: "temporarily_unavailable" } });
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await refresher.check();
  assert.equal(seen.length, 1);
  clock += 59_000;
  await refresher.check();
  assert.equal(seen.length, 1, "not before the first minute");
  clock += 2_000;
  reply = () => ({ status: 429 });
  await refresher.check();
  assert.equal(seen.length, 2);
  clock += 60_000;
  await refresher.check();
  assert.equal(seen.length, 2, "the second wait is longer");
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    const start = clock;
    while (true) {
      const n = seen.length;
      clock += 30_000;
      await refresher.check();
      if (seen.length > n) break;
    }
    waits.push(clock - start);
  }
  assert.ok(waits.every((w) => w <= 15 * MIN + 30_000), `waits stay within 15 minutes: ${waits.join(",")}`);
  assert.ok(waits.at(-1)! >= 14 * MIN);
  clock += 15 * MIN;
  reply = () => ok("AT-ok", "RT-ok", 7200);
  await refresher.check();
  assert.equal(get(s).accessToken, "AT-ok");

  // A network error and a timeout are retried the same way.
  put(s, { expiresAt: clock + MIN });
  const down = startOAuthRefresh({ servers: () => [s], deps: deps({ fetch: () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })) }), every: 1e9 });
  const mark = logged.length;
  await down.check();
  assert.match(logged.slice(mark).join("\n"), /network error ECONNREFUSED.*trying again in 1 min/);
  const slow = startOAuthRefresh({ servers: () => [s], deps: deps({ timeoutMs: 20, fetch: (_u, init) => new Promise((_res, rej) => init!.signal!.addEventListener("abort", () => rej(init!.signal!.reason))) }), every: 1e9 });
  const mark2 = logged.length;
  await slow.check();
  assert.match(logged.slice(mark2).join("\n"), /timeout.*trying again/);
  await Promise.all([refresher.stop(), down.stop(), slow.stop()]);
});

test("a new sign-in does not wait out the backoff of the one before", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ({ status: 503 });
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  for (const wait of [0, 1, 2, 4, 8]) {
    clock += wait * MIN;
    await refresher.check();
  }
  assert.equal(seen.length, 5, "the next try is 15 minutes away");
  put(s, { refreshToken: "RT-again", expiresAt: clock + 5 * MIN });
  await refresher.check();
  assert.equal(seen.length, 6);
  clock += MIN;
  reply = () => ok("AT-again", "RT-next", 7200);
  await refresher.check();
  assert.equal(get(s).accessToken, "AT-again", "its own backoff starts at a minute");
  await refresher.stop();
});

test("a token is neither refreshed at, nor sent to, an endpoint, client or server URL it was not issued for", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  const variants = [server({}, { tokenUrl: `${otherBase}/token` }), server({}, { clientId: "client-2" }), server({ url: "https://other.example/mcp" })];
  const refresher = startOAuthRefresh({ servers: () => variants, deps: deps(), every: 1e9 });
  await refresher.check();
  assert.equal(seen.length, 0);
  assert.equal(otherCount, 0);
  for (const v of variants) {
    assert.equal(readToken(v, deps()), undefined);
    assert.deepEqual(withOAuthTokens([v], deps()), [], "the old token is not sent");
  }
  assert.equal(readToken(s, deps())?.accessToken, SECRETS.access);
  await refresher.stop();
});

test("a redirect from the token endpoint is not followed", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  reply = () => ({ status: 307, location: `${otherBase}/steal` });
  const mark = logged.length;
  const refresher = startOAuthRefresh({ servers: () => [s], deps: deps(), every: 1e9 });
  await refresher.check();
  assert.equal(seen.length, 1);
  assert.equal(otherCount, 0, "the second server saw no request");
  assert.match(logged.slice(mark).join("\n"), /redirects are refused/);
  assert.equal(get(s).accessToken, SECRETS.access);
  await refresher.stop();
});

test("a configuration that cannot be read skips the check, once in the log, and a stop waits for a refresh under way", async () => {
  fresh();
  const s = server();
  put(s, { expiresAt: clock + MIN });
  let broken = true;
  const mark = logged.length;
  let release: () => void = () => {};
  reply = () => ok("AT-new", "RT-new", 7200);
  const refresher = startOAuthRefresh({
    servers: () => {
      if (broken) throw new InvalidExternalServers("the file is bad");
      return [s];
    },
    deps: deps({ fetch: async (...args) => (await new Promise<void>((r) => (release = r)), fetch(...args)) }),
    every: 1e9,
  });
  await refresher.check();
  await refresher.check();
  assert.equal(logged.slice(mark).filter((l) => /cannot be read/.test(l)).length, 1);
  broken = false;
  const running = refresher.check();
  let stopped = false;
  const stopping = refresher.stop().then(() => (stopped = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(stopped, false, "the stop waits");
  release();
  await Promise.all([running, stopping]);
  assert.equal(get(s).accessToken, "AT-new");
});

// --- A run's options -----------------------------------------------------------------------------------------------------

const BOT: Bot = {
  id: "poster",
  name: "Poster",
  description: "Posts",
  instructions: "Post things.",
  model: "haiku",
  runBudgetUsd: 0.5,
  tools: [],
  createdAt: "2026-11-28T08:00:00.000Z",
  updatedAt: "2026-11-28T08:00:00.000Z",
};
const ask = async () => ({ cancelled: true as const });

function writeConfig(): ExternalServer {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  const raw = {
    ext: {
      type: "http",
      url: "https://mcp.example/mcp",
      headers: { "X-Other": "env:OAUTH_TEST_OTHER" },
      tools: ["search", "generate_image"],
      unattended: [],
      subagents: ["search", "generate_image"],
      mediaOrigins: ["https://mcp.example/media/"],
      oauth: cfg,
    },
  };
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, JSON.stringify(raw));
  process.env.OAUTH_TEST_OTHER = "other-value";
  return parseExternalServers(raw)[0]!;
}

function options(tools: string[] | undefined, ignored: string[][] = []) {
  prepareWorkspace();
  ensureBotHome(workspace, BOT.id);
  return agentOptions({ out: appOutbound(), model: "opus", ask, ...(tools ? { bot: { ...BOT, tools }, onIgnoredTools: (n: string[]) => ignored.push(n) } : {}) });
}

test("a run has the current token as the Authorization header, beside the entry's other headers", () => {
  const s = writeConfig();
  fs.rmSync(OAUTH_DIR, { recursive: true, force: true });
  fs.mkdirSync(OAUTH_DIR, { recursive: true, mode: 0o700 });
  const file = tokenFile(s, { expiresAt: Date.now() + 3600_000, tokenUrl: s.oauth!.tokenUrl });
  fs.writeFileSync(path.join(OAUTH_DIR, "ext.json"), JSON.stringify({ ...file, accessToken: "AT-run-1" }));
  const ext = options(undefined).mcpServers?.ext as { headers?: Record<string, string> } | undefined;
  assert.deepEqual(ext?.headers, { "X-Other": "other-value", Authorization: "Bearer AT-run-1" });
  fs.writeFileSync(path.join(OAUTH_DIR, "ext.json"), JSON.stringify({ ...file, accessToken: "AT-run-2" }));
  assert.equal((options(undefined).mcpServers?.ext as { headers?: Record<string, string> }).headers?.Authorization, "Bearer AT-run-2", "a run started later has the newer token");
});

test("a signed-out or expired server is left out with its media and subagent tools, but its bot is not told the tools match nothing", () => {
  const s = writeConfig();
  fs.rmSync(OAUTH_DIR, { recursive: true, force: true });
  const mark = logged.length;
  for (const state of ["signed out", "expired", "signed in"]) {
    fs.rmSync(OAUTH_DIR, { recursive: true, force: true });
    if (state !== "signed out") {
      fs.mkdirSync(OAUTH_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(OAUTH_DIR, "ext.json"), JSON.stringify(tokenFile(s, { expiresAt: Date.now() + (state === "expired" ? -1000 : 3600_000) })));
    }
    for (const tools of [undefined, ["mcp__ext__search", "mcp__ext__generate_image", "Agent"]]) {
      const ignored: string[][] = [];
      const o = options(tools, ignored);
      const names = JSON.stringify(o.allowedTools);
      const attached = Object.keys(o.mcpServers ?? {}).includes("ext");
      assert.equal(attached, state === "signed in", `${state}: server`);
      assert.equal(names.includes("mcp__ext__"), state === "signed in", `${state}: tools`);
      assert.equal(names.includes("mcp__alfred__save_media"), state === "signed in", `${state}: media offer`);
      assert.equal(names.includes("mcp__alfred__generate_image"), state !== "signed in" && !tools, `${state}: Alfred's own image tool is back when the server's is out`);
      assert.equal(JSON.stringify(o.agents ?? {}).includes("mcp__ext__"), state === "signed in",`${state}: subagent tools`);
      assert.deepEqual(ignored, [], `${state}: nothing the bot names is reported as matching nothing`);
    }
  }
  const warnings = logged.slice(mark).filter((l) => /left out of runs/.test(l));
  assert.ok(warnings.length >= 1 && warnings.length <= 2, `one warning per spell signed out, saw ${warnings.length}`);
});

test("the files, the listing and the tokens stay out of everything logged or printed", () => {
  fresh();
  const s = server();
  assert.deepEqual(describeLogins([s], deps()), ["x: not signed in"]);
  put(s, { expiresAt: clock + 3600_000 });
  assert.match(describeLogins([s], deps())[0]!, /^x: signed in, access token until 2026-12-02T11:00:00\.000Z$/);
  assert.deepEqual(describeLogins([{ ...s, oauth: undefined }], deps()), [], "a server without oauth is not listed");
  const text = logged.join("\n");
  for (const [what, value] of Object.entries(SECRETS)) assert.ok(!text.includes(value), `${what} appears in the log or the terminal`);
  assert.ok(!text.includes("AT-new") && !text.includes("RT-new") && !text.includes("AT-owner"));
});
