// x_following: the stand-in for the hosted X server's following list. Every request goes through a fake fetch; nothing reaches X.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

import { z } from "zod";

import type { Bot } from "../api/schema.ts";
import { appOutbound } from "../channels.ts";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-x-following-")));
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_ANTHROPIC_API_KEY = "sk-test";
process.env.ALFRED_WORKBENCH = "";
process.env.ALFRED_WORKBENCH_URL = "";
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EXTERNAL_SERVERS_FILE, X_FOLLOWING_TOOL, checkExternalTool, externalSpendHooks, externalToolGuard, parseExternalServers, subagentExternalTools } = await import("./external.ts");
const { checkMaxArg } = await import("./external-price.ts");
const { xFollowingForRun } = await import("./x-following.ts");
const { agentOptions, prepareWorkspace } = await import("./handler.ts");
const { SEARCH_TOOL } = await import("./config.ts");
const { botToolOffer } = await import("./bot-tools.ts");
const { EXTERNAL_SPEND_LOG, heldUsd, readExternalSpend, settleRun } = await import("../spend.ts");
const { OAUTH_DIR } = await import("./mcp-oauth.ts");

const TOKEN = "tok-9f8e7d6c5b4a-secret";
const MARKER = "BODY-MARKER-31337";
const HOSTED = "mcp__x__get_users_me_following";
const FILE = JSON.parse(fs.readFileSync(new URL("../../deploy/mcp-servers.x.json", import.meta.url), "utf8")).x as Record<string, unknown>;

/** The X entry of deploy/, changed by `patch`, as a run's list has it: signed in, with the token as its Authorization header. */
function xServers(patch: Record<string, unknown> = {}, signedIn = true, name = "x") {
  const servers = parseExternalServers({ [name]: { ...FILE, ...patch } }, {});
  return signedIn ? servers.map((s) => ({ ...s, headers: { ...s.headers, Authorization: `Bearer ${TOKEN}` } })) : servers;
}
/** The entry's own spend, with the following list changed. */
const following = (more: Record<string, unknown>) => ({ spend: { ...(FILE.spend as object), get_users_me_following: { ...(FILE.spend as Record<string, object>).get_users_me_following, ...more } } });

type Reply = { status?: number; body?: unknown };
interface Call {
  url: string;
  init: RequestInit;
}
/** A fetch that answers from `reply` and records what was asked; a body that is a string is sent as it is. */
function fakeFetch(reply: (url: string, n: number) => Reply) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const { status = 200, body = {} } = reply(url, calls.length);
    return new Response(status === 302 ? null : typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, impl };
}
const accounts = (n: number, extra: object = {}) => ({ data: Array.from({ length: n }, (_, i) => ({ id: String(100 + i), name: `N${i}`, username: `u${i}`, [MARKER]: "x" })), meta: { result_count: n, next_token: "NEXT_1" }, ...extra });
const ok = (url: string): Reply => (url.endsWith("/users/me") ? { body: { data: { id: "42", name: "me", username: "me" } } } : { body: accounts(3) });

function standIn(servers = xServers(), runId = "run-x", impl: typeof fetch = fakeFetch(ok).impl, extra: { unattended?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}) {
  const offer = xFollowingForRun(servers, { unattended: extra.unattended ?? false, canAsk: true, runId, signal: extra.signal }, { fetch: impl, timeoutMs: extra.timeoutMs });
  return { offer, def: offer.tools[0]! };
}
const call = (def: ReturnType<typeof standIn>["def"], args: Record<string, unknown> = {}) => def.handler(args as never, {}) as Promise<{ content: { text: string }[]; isError?: boolean }>;
const near = (a: number, b: number, message?: string) => assert.ok(Math.abs(a - b) < 1e-9, `${message ?? ""} ${a} is not ${b}`);
const textOf = (r: { content: { text: string }[] }) => r.content.map((c) => c.text).join("");

function pre(servers: ReturnType<typeof xServers>, runId: string, tool_name: string, tool_input: object = {}, extra: object = {}, options: { unattended?: boolean } = {}) {
  const hook = externalToolGuard(servers, { unattended: options.unattended ?? false, runId }).hooks[0]!;
  return hook({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "u1", session_id: "s", transcript_path: "", cwd: "", ...extra } as never, "u1", { signal: new AbortController().signal });
}
const decision = (out: unknown) => (out as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }).hookSpecificOutput;
const denied = (out: unknown) => decision(out)?.permissionDecision === "deny";
function post(hooks: ReturnType<typeof externalSpendHooks>, ok: boolean, response: unknown, toolUseId = "u1", error = "boom") {
  const input = ok
    ? { hook_event_name: "PostToolUse", tool_name: X_FOLLOWING_TOOL, tool_input: {}, tool_response: response, tool_use_id: toolUseId }
    : { hook_event_name: "PostToolUseFailure", tool_name: X_FOLLOWING_TOOL, tool_input: {}, error, tool_use_id: toolUseId };
  return (ok ? hooks.postToolUse : hooks.postToolUseFailure).hooks[0]!({ session_id: "s", transcript_path: "", cwd: "", ...input } as never, toolUseId, { signal: new AbortController().signal });
}

afterEach(() => {
  fs.rmSync(EXTERNAL_SERVERS_FILE, { force: true });
  fs.rmSync(EXTERNAL_SPEND_LOG, { force: true });
  fs.rmSync(OAUTH_DIR, { recursive: true, force: true });
});

// Invariant 1: where the token goes.

test("the token is sent only to the two addresses, for any page size and pagination token the schema lets through", async () => {
  const schema = z.object(standIn().def.inputSchema);
  const noCeiling = xServers(following({ maxArg: undefined }));
  const pages: Array<Record<string, unknown>> = [{}, { max_results: 1 }, { max_results: 50 }, { max_results: 1000, pagination_token: "a" }, { max_results: 7, pagination_token: "A-z_9".repeat(40) }];
  for (const args of pages) {
    const fake = fakeFetch(ok);
    const { def } = standIn(noCeiling, "run-urls", fake.impl);
    assert.equal(schema.safeParse(args).success, true, JSON.stringify(args).slice(0, 40));
    const result = await call(def, args);
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[0]!.url, "https://api.x.com/2/users/me");
    const second = new URL(fake.calls[1]!.url);
    assert.equal(`${second.origin}${second.pathname}`, "https://api.x.com/2/users/42/following");
    assert.deepEqual([...second.searchParams.keys()], args.pagination_token ? ["max_results", "pagination_token"] : ["max_results"]);
    for (const c of fake.calls) {
      const headers = c.init.headers as Record<string, string>;
      assert.equal(headers.Authorization, `Bearer ${TOKEN}`);
      assert.equal(c.init.redirect, "error");
      assert.ok(c.init.signal, "a timeout and the run's stop");
      assert.equal(c.init.method, "GET");
    }
  }
  // What the schema refuses never reaches a request.
  for (const args of [{ max_results: 0 }, { max_results: 1001 }, { max_results: 1.5 }, { pagination_token: "a/b" }, { pagination_token: "" }, { pagination_token: "x".repeat(201) }, { pagination_token: "a&host=evil" }]) {
    assert.equal(schema.safeParse(args).success, false, JSON.stringify(args).slice(0, 40));
    const fake = fakeFetch(ok);
    const result = await call(standIn(noCeiling, "run-urls", fake.impl).def, args);
    assert.equal(result.isError, true);
    assert.equal(fake.calls.length, 0, `${JSON.stringify(args).slice(0, 40)} requests nothing`);
  }
});

test("an id that is not digits sends no second request, and a redirect is a failure that requests nothing more", async () => {
  for (const id of ["1/../2", "1?x=y", "", "12345678901234567890123", "1\n", 5, null]) {
    const fake = fakeFetch(() => ({ body: { data: { id } } }));
    const result = await call(standIn(xServers(), "run-id", fake.impl).def, { max_results: 5 });
    assert.equal(result.isError, true, JSON.stringify(id));
    assert.equal(fake.calls.length, 1, JSON.stringify(id));
  }
  const noBody = fakeFetch(() => ({ body: "not json" }));
  assert.equal((await call(standIn(xServers(), "run-id", noBody.impl).def, { max_results: 5 })).isError, true);
  assert.equal(noBody.calls.length, 1);
  // A 302 from either address.
  const first = fakeFetch(() => ({ status: 302 }));
  assert.equal((await call(standIn(xServers(), "run-302", first.impl).def, { max_results: 5 })).isError, true);
  assert.equal(first.calls.length, 1);
  const second = fakeFetch((url) => (url.endsWith("/me") ? ok(url) : { status: 302 }));
  assert.equal((await call(standIn(xServers(), "run-302", second.impl).def, { max_results: 5 })).isError, true);
  assert.equal(second.calls.length, 2);
  // A fetch that refuses the redirect itself (redirect: "error") throws.
  const throwing = (async () => {
    throw new TypeError("redirect mode is set to error");
  }) as typeof fetch;
  assert.equal((await call(standIn(xServers(), "run-302", throwing).def, { max_results: 5 })).isError, true);
});

test("the owner's id is asked for once per run, and calls at once share the request", async () => {
  const fake = fakeFetch(ok);
  const { def } = standIn(xServers(), "run-once", fake.impl);
  await Promise.all([call(def, { max_results: 2 }), call(def, { max_results: 2 })]);
  await call(def, { max_results: 2, pagination_token: "NEXT_1" });
  assert.equal(fake.calls.filter((c) => c.url.endsWith("/users/me")).length, 1);
  assert.equal(fake.calls.length, 4);
});

test("the answer is reduced to id, name and username, with the count and the next token", async () => {
  const result = await call(standIn().def, { max_results: 3 });
  assert.deepEqual(JSON.parse(textOf(result)), { data: [0, 1, 2].map((i) => ({ id: String(100 + i), name: `N${i}`, username: `u${i}` })), meta: { result_count: 3, next_token: "NEXT_1" } });
  // X leaves `data` out of an empty page.
  const empty = fakeFetch((url) => (url.endsWith("/me") ? ok(url) : { body: { meta: { result_count: 0 } } }));
  assert.deepEqual(JSON.parse(textOf(await call(standIn(xServers(), "run-empty", empty.impl).def, { max_results: 3 }))), { data: [], meta: { result_count: 0 } });
});

test("a status other than 200 names the status and X's title cut short, and nothing else of the body", async () => {
  const fake = fakeFetch((url) => (url.endsWith("/me") ? ok(url) : { status: 429, body: { title: `Too Many Requests${"!".repeat(200)}`, detail: MARKER, extra: MARKER } }));
  const result = await call(standIn(xServers(), "run-429", fake.impl).def, { max_results: 3 });
  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.match(text, /^X answered 429: Too Many Requests!+\.$/);
  assert.ok(text.length < 160 && !text.includes(MARKER));
});

test("a body over 256 KiB is refused, counted as it is read", async () => {
  const fake = fakeFetch((url) => (url.endsWith("/me") ? ok(url) : { body: `{"data":[],"pad":"${"a".repeat(300 * 1024)}"}` }));
  const result = await call(standIn(xServers(), "run-big", fake.impl).def, { max_results: 3 });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^X answered, but /);
});

// Invariant 5: nothing secret in a log line or in a result.

test("no token and no body marker reaches a log line or a tool result, whatever fails", async () => {
  const lines: string[] = [];
  const real = { error: console.error, log: console.log, warn: console.warn };
  console.error = console.log = console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
  const results: string[] = [];
  try {
    const cases: Array<(url: string) => Reply | "throw"> = [
      () => ({ status: 500, body: { title: "Oops", detail: `${MARKER} ${TOKEN}` } }),
      (url) => (url.endsWith("/me") ? ok(url) : { status: 403, body: { title: "Forbidden", detail: MARKER } }),
      (url) => (url.endsWith("/me") ? ok(url) : { body: `${MARKER} not json` }),
      () => ({ body: { data: { id: `${MARKER}/x` } } }),
      (url) => (url.endsWith("/me") ? ok(url) : { body: { data: [{ id: 1, [MARKER]: MARKER }] } }),
      (url) => (url.endsWith("/me") ? ok(url) : "throw"),
      () => "throw",
    ];
    for (const reply of cases) {
      const impl = (async (input: string | URL | Request) => {
        const r = reply(String(input));
        if (r === "throw") throw new Error(`${TOKEN} ${MARKER} Authorization: Bearer ${TOKEN}`);
        return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
      }) as typeof fetch;
      const result = await call(standIn(xServers(), "run-secret", impl).def, { max_results: 3 });
      assert.equal(result.isError, true);
      results.push(textOf(result));
      await post(externalSpendHooks(xServers(), "run-secret"), true, result);
    }
  } finally {
    Object.assign(console, real);
  }
  assert.equal(results.length, 7);
  for (const text of [...results, ...lines]) assert.ok(!text.includes(TOKEN) && !text.includes(MARKER), text.slice(0, 80));
});

// Invariant 2: only for the X entry with a sign-in.

function writeFile(content: unknown): void {
  fs.mkdirSync(path.dirname(EXTERNAL_SERVERS_FILE), { recursive: true });
  fs.writeFileSync(EXTERNAL_SERVERS_FILE, JSON.stringify(content));
}
function signIn(): void {
  const oauth = FILE.oauth as { clientId: string; tokenUrl: string; scopes: string[] };
  fs.mkdirSync(OAUTH_DIR, { recursive: true });
  fs.writeFileSync(path.join(OAUTH_DIR, "x.json"), JSON.stringify({ url: FILE.url, clientId: oauth.clientId, tokenUrl: new URL(oauth.tokenUrl).href, accessToken: TOKEN, refreshToken: "r", expiresAt: Date.now() + 2 * 3600_000, scopes: oauth.scopes }));
}
const base = () => ({ out: appOutbound(), model: "sonnet" as const, ask: async () => ({ cancelled: true }) as never });
const registered = (options: ReturnType<typeof agentOptions>): string[] => Object.keys((options.mcpServers!.alfred as unknown as { instance: { _registeredTools: object } }).instance._registeredTools);

test("with another URL, no oauth or no sign-in, a run's options are what they were without the stand-in", () => {
  prepareWorkspace();
  const none = agentOptions(base());
  const hostedTools = (FILE.tools as string[]).map((t) => `mcp__x__${t}`);
  const withEntry = { ...FILE, url: "https://api.x.com/mcp" };
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ["another URL", { ...withEntry, url: "https://mcp.example.com/mcp", oauth: undefined }, false],
    ["the URL with a trailing path", { ...withEntry, url: "https://api.x.com/mcp/", oauth: undefined }, false],
    ["no oauth", { ...withEntry, oauth: undefined }, false],
    ["no valid sign-in", withEntry, false],
  ];
  for (const [name, entry, signed] of cases) {
    writeFile({ x: entry });
    if (signed) signIn();
    const options = agentOptions(base());
    if (name === "no valid sign-in") {
      // The server is left out of the run altogether.
      assert.deepEqual(options.allowedTools, none.allowedTools, name);
      assert.deepEqual(options.tools, none.tools, name);
    } else {
      assert.deepEqual(options.allowedTools, [...none.allowedTools!, SEARCH_TOOL, ...hostedTools], name);
    }
    assert.ok(!registered(options).includes("x_following") && !options.allowedTools!.includes(X_FOLLOWING_TOOL), name);
    assert.doesNotMatch(String(options.systemPrompt), /x_following/, name);
    fs.rmSync(OAUTH_DIR, { recursive: true, force: true });
  }
});

test("with the X entry signed in, the run has the stand-in in its tools and its prompt, and not the hosted tool in allowedTools", () => {
  prepareWorkspace();
  writeFile({ x: FILE });
  signIn();
  const chat = agentOptions(base());
  assert.ok(registered(chat).includes("x_following"));
  assert.ok(chat.allowedTools!.includes(X_FOLLOWING_TOOL));
  assert.ok(!chat.allowedTools!.includes(HOSTED));
  assert.ok(chat.allowedTools!.includes("mcp__x__get_users_me"), "the rest of the hosted tools are as they were");
  assert.match(String(chat.systemPrompt), /read with x_following/);
  // An unattended run gets it too, since the file offers the hosted tool to it.
  const task = agentOptions({ ...base(), task: { budgetUsd: 1 } });
  assert.ok(task.allowedTools!.includes(X_FOLLOWING_TOOL) && !task.allowedTools!.includes(HOSTED));
  // A file that does not offer the hosted tool to unattended runs does not offer it there.
  writeFile({ x: { ...FILE, unattended: (FILE.unattended as string[]).filter((t) => t !== "get_users_me_following") } });
  const without = agentOptions({ ...base(), task: { budgetUsd: 1 } });
  assert.ok(!without.allowedTools!.includes(X_FOLLOWING_TOOL) && !registered(without).includes("x_following"));
  assert.doesNotMatch(String(without.systemPrompt), /x_following/);
});

// Invariant 3: the hosted tool's entry governs it.

test("a file that does not offer the hosted tool offers no stand-in, and denies a call of it", async () => {
  const strip = (list: unknown) => (list as string[]).filter((t) => t !== "get_users_me_following");
  const spend = { ...(FILE.spend as Record<string, unknown>) };
  delete spend.get_users_me_following;
  const noTool = xServers({ tools: strip(FILE.tools), unattended: strip(FILE.unattended), subagents: [], spend });
  assert.equal(standIn(noTool).offer.on, false);
  assert.equal(standIn(noTool).def, undefined);
  assert.match(checkExternalTool(noTool, X_FOLLOWING_TOOL, false, false) ?? "", /not offered to this run/);
  assert.ok(denied(await pre(noTool, "run-3a", X_FOLLOWING_TOOL, { max_results: 5 })));
  // Unattended: named in tools, not in unattended.
  const notUnattended = xServers({ unattended: strip(FILE.unattended) });
  assert.equal(standIn(notUnattended, "r", undefined, { unattended: true }).offer.on, false);
  assert.equal(standIn(notUnattended).offer.on, true);
  assert.ok(denied(await pre(notUnattended, "run-3b", X_FOLLOWING_TOOL, { max_results: 5 }, {}, { unattended: true })));
  assert.ok(!denied(await pre(notUnattended, "run-3b", X_FOLLOWING_TOOL, { max_results: 5 })));
  // A subagent needs the hosted tool in `subagents`.
  const named = xServers({ subagents: ["get_users_me_following"] });
  assert.ok(subagentExternalTools(named, false).includes(X_FOLLOWING_TOOL));
  assert.ok(!subagentExternalTools(xServers({ subagents: [] }), false).includes(X_FOLLOWING_TOOL));
  assert.ok(denied(await pre(xServers({ subagents: [] }), "run-3c", X_FOLLOWING_TOOL, { max_results: 5 }, { agent_id: "a", agent_type: "researcher" })));
  assert.ok(!denied(await pre(named, "run-3c", X_FOLLOWING_TOOL, { max_results: 5 }, { agent_id: "a", agent_type: "researcher" })));
  // A subagent of an unattended run needs both lists.
  assert.ok(!subagentExternalTools(xServers({ subagents: ["get_users_me_following"], unattended: strip(FILE.unattended) }), true).includes(X_FOLLOWING_TOOL));
  // A bot gets it only when its tools name the hosted tool (or the whole server).
  const bot = (tools: string[]) => botToolOffer({ tools } as Pick<Bot, "tools">, parseExternalServers({ x: FILE }, {})).servers.map((s) => ({ ...s, headers: { Authorization: `Bearer ${TOKEN}` } }));
  assert.equal(standIn(bot([])).offer.on, false);
  assert.equal(standIn(bot(["mcp__x__get_users_me"])).offer.on, false);
  assert.equal(standIn(bot([HOSTED])).offer.on, true);
  assert.equal(standIn(bot(["mcp__x"])).offer.on, true);
  assert.ok(denied(await pre(bot(["mcp__x__get_users_me"]), "run-3d", X_FOLLOWING_TOOL, { max_results: 5 })));
});

test("max_results above maxArg is denied with the hosted tool's reason, and a call that names none takes the ceiling", async () => {
  const servers = xServers();
  const over = decision(await pre(servers, "run-max", X_FOLLOWING_TOOL, { max_results: 51 }));
  assert.equal(over?.permissionDecision, "deny");
  assert.equal(over?.permissionDecisionReason, checkMaxArg(HOSTED, { max_results: 50 }, { max_results: 51 }));
  assert.ok(denied(await pre(servers, "run-max", X_FOLLOWING_TOOL, { max_results: 0 })));
  assert.ok(!denied(await pre(servers, "run-max", X_FOLLOWING_TOOL, { max_results: 50 })));
  assert.ok(!denied(await pre(servers, "run-max", X_FOLLOWING_TOOL, {}, { tool_use_id: "u2" })));
  // The tool itself keeps the ceiling too.
  const fake = fakeFetch(ok);
  assert.equal((await call(standIn(servers, "run-max", fake.impl).def, { max_results: 51 })).isError, true);
  assert.equal(fake.calls.length, 0);
  await call(standIn(servers, "run-max", fake.impl).def, {});
  assert.match(fake.calls[1]!.url, /max_results=50$/);
});

test("maxPerRun, maxUsdPerRun and maxUsdPerMonth each deny the stand-in, counting the hosted tool's calls and spend", async () => {
  // The run's count is the hosted tool's: a call of either counts.
  const perRun = xServers(following({ maxPerRun: 2 }));
  assert.ok(!denied(await pre(perRun, "run-cap-a", X_FOLLOWING_TOOL, { max_results: 5 })));
  assert.ok(!denied(await pre(perRun, "run-cap-a", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "u2" })));
  const third = decision(await pre(perRun, "run-cap-a", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "u3" }));
  assert.equal(third?.permissionDecision, "deny");
  assert.match(third?.permissionDecisionReason ?? "", new RegExp(`${HOSTED} has reached its limit of 2 calls`));
  // The server's caps: one reserve (0.55) fits, a second does not.
  for (const [cap, run, pattern] of [["maxUsdPerRun", "run-cap-b", /cap of \$0\.600 for one run/], ["maxUsdPerMonth", "run-cap-c", /cap of \$0\.600 for this month/]] as const) {
    // The month's cap counts what every run holds on the server, so this one has a name of its own.
    const servers = xServers({ [cap]: 0.6 }, true, cap === "maxUsdPerRun" ? "x" : "xm");
    const reserved = decision(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 5 }));
    assert.equal(reserved?.permissionDecision, undefined, cap);
    near(heldUsd(servers[0]!.name, run), 0.56);
    const refused = decision(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "u2" }));
    assert.equal(refused?.permissionDecision, "deny", cap);
    assert.match(refused?.permissionDecisionReason ?? "", pattern);
    assert.match(refused?.permissionDecisionReason ?? "", new RegExp(`mcp__${servers[0]!.name}__get_users_me_following`));
    near(heldUsd(servers[0]!.name, run), 0.56, "a refused call holds nothing");
  }
});

test("in a run with the stand-in, a call of the hosted tool is denied with a reason that names x_following", async () => {
  for (const extra of [{}, { agent_id: "a", agent_type: "researcher" }]) {
    const out = decision(await pre(xServers({ subagents: ["get_users_me_following"] }), "run-hosted", HOSTED, { max_results: 5 }, extra));
    assert.equal(out?.permissionDecision, "deny");
    assert.match(out?.permissionDecisionReason ?? "", /x_following/);
  }
  // The other hosted tools are untouched, and a run without the stand-in leaves the hosted tool as it was.
  assert.ok(!denied(await pre(xServers(), "run-hosted", "mcp__x__get_users_me", {})));
  assert.ok(!denied(await pre(xServers({}, false).map((s) => ({ ...s, url: "https://elsewhere.example.com/mcp" })), "run-hosted", HOSTED, { max_results: 5 })));
});

// Invariant 4: reserved before, recorded after, given back on a failure.

test("a page of 3 accounts is recorded as one entry of the hosted tool and its reservation is released", async () => {
  const servers = xServers();
  const hooks = externalSpendHooks(servers, "run-rec");
  assert.ok(!denied(await pre(servers, "run-rec", X_FOLLOWING_TOOL, { max_results: 3 })));
  near(heldUsd("x", "run-rec"), 0.56, "reserved before it is sent, with the lookup");
  const fake = fakeFetch(ok);
  const result = await call(standIn(servers, "run-rec", fake.impl).def, { max_results: 3 });
  await post(hooks, true, result);
  const entries = readExternalSpend();
  const [me, page] = [entries.find((e) => e.tool === "get_users_me"), entries.find((e) => e.tool === "get_users_me_following")];
  assert.deepEqual({ ...page, at: "" }, { at: "", runId: "run-rec", server: "x", tool: "get_users_me_following", units: 3, usd: 0.003, estimated: true });
  assert.deepEqual({ ...me, at: "" }, { at: "", runId: "run-rec", server: "x", tool: "get_users_me", units: 1, usd: 0.01, estimated: true });
  assert.equal(heldUsd("x", "run-rec"), 0, "released");
});

test("an answer that cannot be read, or whose request may have been charged, is recorded at the reserve", async () => {
  const servers = xServers();
  const hooks = externalSpendHooks(servers, "run-unread");
  await pre(servers, "run-unread", X_FOLLOWING_TOOL, { max_results: 3 });
  await post(hooks, true, [{ type: "text", text: "not json" }]);
  // The tool's own text for a 200 it could not read, and for a request that got no answer.
  for (const [i, reply] of [{ body: "<html>" }, "throw"].entries()) {
    const id = `u${i + 2}`;
    await pre(servers, "run-unread", X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: id });
    const impl = (async (url: string) => {
      if (reply === "throw" && !url.endsWith("/me")) throw new TypeError("fetch failed");
      return new Response(url.endsWith("/me") ? '{"data":{"id":"42"}}' : (reply as { body: string }).body, { status: 200 });
    }) as unknown as typeof fetch;
    const result = await call(standIn(servers, "run-unread", impl).def, { max_results: 3 });
    assert.equal(result.isError, true);
    await post(hooks, true, result, id);
  }
  const page = readExternalSpend().filter((e) => e.tool === "get_users_me_following");
  assert.equal(page.length, 3);
  for (const e of page) assert.deepEqual({ units: e.units, usd: e.usd, reserveUsd: e.reserveUsd }, { units: 0, usd: 0.55, reserveUsd: 0.55 });
  assert.equal(heldUsd("x", "run-unread"), 0);
});

test("a call that fails before any request records nothing and gives the call and the reservation back", async () => {
  const servers = xServers(following({ maxPerRun: 1 }));
  const hooks = externalSpendHooks(servers, "run-fail");
  await pre(servers, "run-fail", X_FOLLOWING_TOOL, { max_results: 3 });
  // The lookup answers 500: no second request, an error result.
  const fake = fakeFetch(() => ({ status: 500 }));
  const result = await call(standIn(servers, "run-fail", fake.impl).def, { max_results: 3 });
  assert.equal(result.isError, true);
  assert.equal(fake.calls.length, 1);
  await post(hooks, true, result);
  assert.deepEqual(readExternalSpend(), [], "no entry, and no lookup entry either");
  assert.equal(heldUsd("x", "run-fail"), 0);
  assert.ok(!denied(await pre(servers, "run-fail", X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u2" })), "the call was given back to maxPerRun");
  // A failure the SDK reports.
  await post(hooks, false, undefined, "u2");
  assert.deepEqual(readExternalSpend(), []);
  assert.equal(heldUsd("x", "run-fail"), 0);
  // An X error after the lookup (429) is an answer: nothing is charged for it.
  await pre(servers, "run-fail", X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u3" });
  const refused = await call(standIn(servers, "run-fail", fakeFetch((url) => (url.endsWith("/me") ? ok(url) : { status: 429 })).impl).def, { max_results: 3 });
  await post(hooks, true, refused, "u3");
  assert.deepEqual(readExternalSpend().map((e) => e.tool), ["get_users_me"]);
  assert.equal(heldUsd("x", "run-fail"), 0);
});

test("a lost answer stays counted, and a run that ends while a call is under way settles it as for a hosted call", async () => {
  const servers = xServers();
  const hooks = externalSpendHooks(servers, "run-lost");
  await pre(servers, "run-lost", X_FOLLOWING_TOOL, { max_results: 3 });
  await post(hooks, false, undefined, "u1", "MCP server \"alfred\" tool \"x_following\" timed out after 30000ms");
  assert.deepEqual(readExternalSpend().map((e) => [e.tool, e.usd]), [["get_users_me_following", 0.55]]);
  assert.equal(heldUsd("x", "run-lost"), 0);
  // The run ends with a call under way: recorded at the reserve, and a late answer adds nothing.
  await pre(servers, "run-end", X_FOLLOWING_TOOL, { max_results: 3 });
  near(heldUsd("x", "run-end"), 0.56);
  settleRun("run-end");
  assert.equal(heldUsd("x", "run-end"), 0);
  const hooksEnd = externalSpendHooks(servers, "run-end");
  await post(hooksEnd, true, [{ type: "text", text: JSON.stringify(accounts(3)) }]);
  assert.deepEqual(readExternalSpend().filter((e) => e.runId === "run-end").map((e) => [e.server, e.tool, e.usd]), [["x", "get_users_me_following", 0.55]]);
});

test("a call reserves the page and the lookup of the account: a cap that fits only the page denies it, and sends no request", async () => {
  // The hosted reserve is 0.55 and the file prices get_users_me at 0.01.
  for (const [cap, name] of [["maxUsdPerRun", "xl1"], ["maxUsdPerMonth", "xl2"]] as const) {
    const fake = fakeFetch(ok);
    const tight = xServers({ [cap]: 0.555 }, true, name);
    const out = decision(await pre(tight, `run-lk-${name}`, X_FOLLOWING_TOOL, { max_results: 5 }));
    assert.equal(out?.permissionDecision, "deny", cap);
    assert.match(out?.permissionDecisionReason ?? "", new RegExp(`mcp__${name}__get_users_me_following was not called`));
    assert.equal(heldUsd(name, `run-lk-${name}`), 0);
    assert.equal(fake.calls.length, 0);
    // A cap that fits both admits it, and holds both, whether or not the id is already known in the run.
    const roomy = xServers({ [cap]: 0.56 }, true, `${name}b`);
    assert.ok(!denied(await pre(roomy, `run-lk-${name}b`, X_FOLLOWING_TOOL, { max_results: 5 })), cap);
    near(heldUsd(`${name}b`, `run-lk-${name}b`), 0.56);
  }
  const known = xServers({}, true, "xl3");
  const hooks = externalSpendHooks(known, "run-lk-known");
  const impl = fakeFetch(ok).impl;
  const { def } = standIn(known, "run-lk-known", impl);
  await pre(known, "run-lk-known", X_FOLLOWING_TOOL, { max_results: 2 });
  await post(hooks, true, await call(def, { max_results: 2 }));
  await pre(known, "run-lk-known", X_FOLLOWING_TOOL, { max_results: 2 }, { tool_use_id: "u2" });
  near(heldUsd("xl3", "run-lk-known"), 0.56, "the id is known, the lookup is reserved all the same");
  // No lookup request is made, so what the call held for it is simply released with the call.
  await post(hooks, true, await call(def, { max_results: 2 }), "u2");
  assert.equal(heldUsd("xl3", "run-lk-known"), 0);
  assert.equal(ofRun("run-lk-known", "get_users_me").length, 1);
  // A file that gives the lookup no price reserves the page alone.
  const spend = { ...(FILE.spend as Record<string, unknown>) };
  delete spend.get_users_me;
  const free = xServers({ spend, maxUsdPerRun: undefined, maxUsdPerMonth: undefined }, true, "xl4");
  await pre(free, "run-lk-free", X_FOLLOWING_TOOL, { max_results: 2 });
  near(heldUsd("xl4", "run-lk-free"), 0.55);
});

test("two calls started together against a cap that fits one page and one lookup: one is denied", async () => {
  const servers = xServers({ maxUsdPerRun: 1.1 }, true, "xl5");
  const [a, b] = await Promise.all([
    pre(servers, "run-lk-race", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "a" }),
    pre(servers, "run-lk-race", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "b" }),
  ]);
  assert.deepEqual([denied(a), denied(b)].sort(), [false, true]);
  const month = xServers({ maxUsdPerMonth: 1.1 }, true, "xl6");
  const [c, d] = await Promise.all([
    pre(month, "run-lk-race-a", X_FOLLOWING_TOOL, { max_results: 5 }),
    pre(month, "run-lk-race-b", X_FOLLOWING_TOOL, { max_results: 5 }),
  ]);
  assert.deepEqual([denied(c), denied(d)].sort(), [false, true]);
});

test("the failure hook counts the stand-in's errors that may have been charged, and gives a plain refusal back", async () => {
  const lost = (url: string): Response => {
    if (url.endsWith("/me")) return new Response('{"data":{"id":"42"}}', { status: 200 });
    throw new TypeError("fetch failed");
  };
  const cases: Array<[string, (url: string) => Response | Reply]> = [
    ["a malformed 200", (url) => (url.endsWith("/me") ? { body: { data: { id: "42" } } } : { body: "<html>" })],
    ["no answer to the page", lost],
  ];
  for (const [i, [label, reply]] of cases.entries()) {
    const run = `run-fh-${i}`;
    const servers = xServers(following({ maxPerRun: 1 }), true, `xf${i}`);
    const hooks = externalSpendHooks(servers, run);
    assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 })), label);
    const impl = (async (url: string) => {
      const r = reply(url);
      return r instanceof Response ? r : new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
    }) as unknown as typeof fetch;
    const result = await call(standIn(servers, run, impl).def, { max_results: 3 });
    assert.equal(result.isError, true, label);
    // The failure hook gets the error text the SDK reports for the tool's error result.
    await post(hooks, false, undefined, "u1", textOf(result));
    const page = readExternalSpend().filter((e) => e.runId === run && e.tool === "get_users_me_following");
    assert.deepEqual(page.map((e) => e.usd), [0.55], label);
    assert.equal(heldUsd(`xf${i}`, run), 0, label);
    assert.ok(denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u2" })), `${label}: the call stays counted`);
  }
  // A plain refusal of X (a 403 for the lookup, a 429 for the page) is not charged: nothing is recorded for it and the call is given back.
  for (const [label, reply, lookups] of [
    ["a 403 for the lookup", () => ({ status: 403, body: { title: "Forbidden" } }), []],
    ["a 429 for the page", (url: string) => (url.endsWith("/me") ? ok(url) : { status: 429, body: { title: "Too Many Requests" } }), [0.01]],
  ] as Array<[string, (url: string) => Reply, number[]]>) {
    const run = `run-fh-${label}`;
    const servers = xServers(following({ maxPerRun: 1 }), true, "xf-refused");
    const hooks = externalSpendHooks(servers, run);
    await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 });
    const refused = await call(standIn(servers, run, fakeFetch(reply).impl).def, { max_results: 3 });
    assert.equal(refused.isError, true, label);
    await post(hooks, false, undefined, "u1", textOf(refused));
    assert.deepEqual(ofRun(run, "get_users_me_following"), [], label);
    assert.deepEqual(ofRun(run, "get_users_me").map((e) => e.usd), lookups, label);
    assert.equal(heldUsd("xf-refused", run), 0, label);
    assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u2" })), `${label}: given back to maxPerRun`);
  }
});

test("two calls at once against a cap that fits one: one is denied", async () => {
  const servers = xServers({ maxUsdPerRun: 0.6 });
  const [a, b] = await Promise.all([
    pre(servers, "run-race", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "a" }),
    pre(servers, "run-race", X_FOLLOWING_TOOL, { max_results: 5 }, { tool_use_id: "b" }),
  ]);
  assert.deepEqual([denied(a), denied(b)].sort(), [false, true]);
});

test("the lookup of the owner's account is recorded once per run, however many pages are read, and not when it failed", async () => {
  const fake = fakeFetch(ok);
  const { def } = standIn(xServers(), "run-me", fake.impl);
  for (const args of [{ max_results: 2 }, { max_results: 2, pagination_token: "NEXT_1" }, { max_results: 2, pagination_token: "NEXT_2" }]) await call(def, args);
  assert.equal(readExternalSpend().filter((e) => e.tool === "get_users_me" && e.runId === "run-me").length, 1);
  const failing = fakeFetch(() => ({ status: 500 }));
  await call(standIn(xServers(), "run-me-failed", failing.impl).def, { max_results: 2 });
  assert.equal(readExternalSpend().filter((e) => e.runId === "run-me-failed").length, 0);
  // A file that gives the lookup no price gets no entry.
  const spend = { ...(FILE.spend as Record<string, unknown>) };
  delete spend.get_users_me;
  await call(standIn(xServers({ spend, maxUsdPerRun: undefined, maxUsdPerMonth: undefined }), "run-me-free").def, { max_results: 2 });
  assert.equal(readExternalSpend().filter((e) => e.runId === "run-me-free").length, 0);
});

// Invariant 4 for the lookup of the owner's account: the tool holds and records it itself, at the moment it knows what happened to it.

const lookupLost = (async () => {
  throw new TypeError("fetch failed");
}) as typeof fetch;
/** Makes appending entries of the given tool to the external spend log fail, as a full disk would, until `mock.restoreAll()`. */
function failAppendsOf(tool: string): void {
  const real = fs.appendFileSync;
  mock.method(fs, "appendFileSync", (...args: Parameters<typeof fs.appendFileSync>) => {
    if (args[0] === EXTERNAL_SPEND_LOG && String(args[1]).includes(`"tool":"${tool}"`)) throw new Error("disk full");
    real(...args);
  });
}
const ofRun = (run: string, tool: string) => readExternalSpend().filter((e) => e.runId === run && e.tool === tool);

test("a lookup that gets no answer is recorded at its price whichever hook settles the call, even when the page reserves less", async () => {
  for (const [i, via] of (["PostToolUse", "PostToolUseFailure", "the run's end"] as const).entries()) {
    const name = `xg${i}`;
    const run = `run-lost-lookup-${i}`;
    const servers = xServers(following({ perResult: { data: 0.001 }, reserveUsd: 0.005, maxArg: { max_results: 5 }, maxPerRun: 1 }), true, name);
    const hooks = externalSpendHooks(servers, run);
    assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 })), via);
    const result = await call(standIn(servers, run, lookupLost).def, { max_results: 3 });
    assert.equal(result.isError, true, via);
    if (via === "PostToolUse") await post(hooks, true, result);
    else if (via === "PostToolUseFailure") await post(hooks, false, undefined, "u1", textOf(result));
    else settleRun(run);
    const all = readExternalSpend().filter((e) => e.runId === run);
    assert.ok(all.reduce((sum, e) => sum + e.usd, 0) >= 0.01 - 1e-9, `${via}: ${JSON.stringify(all)}`);
    assert.deepEqual(ofRun(run, "get_users_me").map((e) => [e.usd, e.reserveUsd]), [[0.01, 0.01]], via);
    // The page was never sent: a hook that knows it records nothing for it; the run's end, told nothing, records its reserve.
    assert.deepEqual(ofRun(run, "get_users_me_following").map((e) => e.usd), via === "the run's end" ? [0.005] : [], via);
    assert.equal(heldUsd(name, run), 0, via);
    // The lookup's cost is its own entry, so a call whose page was never sent is given back to maxPerRun like any refused call.
    if (via !== "the run's end") assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u2" })), via);
    settleRun(run);
    assert.equal(ofRun(run, "get_users_me").length, 1, `${via}: the run's end adds nothing more`);
  }
});

test("a lookup whose entry cannot be written stays held after the page settled, counts against the caps, and is written once later", async () => {
  for (const [i, later] of (["the next page", "the run's end"] as const).entries()) {
    const name = `xw${i}`;
    const run = `run-unwritten-${i}`;
    // The page costs 0.003 and the next call reserves 0.56: 0.57 fits them without the lookup's 0.01, and not with it.
    const servers = xServers({ maxUsdPerRun: 0.57 }, true, name);
    const hooks = externalSpendHooks(servers, run);
    const { def } = standIn(servers, run);
    assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 })), later);
    failAppendsOf("get_users_me");
    try {
      await post(hooks, true, await call(def, { max_results: 3 }));
      assert.deepEqual(ofRun(run, "get_users_me_following").map((e) => e.usd), [0.003], later);
      assert.deepEqual(ofRun(run, "get_users_me"), [], later);
      near(heldUsd(name, run), 0.01, `${later}: the lookup stays held after the page settled`);
      const next = decision(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: "u2" }));
      assert.equal(next?.permissionDecision, "deny", later);
      assert.match(next?.permissionDecisionReason ?? "", /cap of \$0\.570 for one run/, later);
    } finally {
      mock.restoreAll();
    }
    if (later === "the next page") await call(def, { max_results: 3, pagination_token: "NEXT_1" });
    else settleRun(run);
    assert.deepEqual(ofRun(run, "get_users_me").map((e) => [e.usd, e.reserveUsd]), [[0.01, undefined]], later);
    assert.equal(heldUsd(name, run), 0, later);
    await call(def, { max_results: 3, pagination_token: "NEXT_2" });
    settleRun(run);
    assert.equal(ofRun(run, "get_users_me").length, 1, `${later}: written exactly once`);
  }
});

test("a lookup that gets no answer and whose entry cannot be written stays held, and is written once later at its price as a reserve", async () => {
  for (const [i, later] of (["the next page", "the run's end"] as const).entries()) {
    const name = `xn${i}`;
    const run = `run-lost-unwritten-${i}`;
    const servers = xServers({}, true, name);
    const hooks = externalSpendHooks(servers, run);
    let lost = true;
    const fake = fakeFetch(ok);
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (lost && String(input).endsWith("/users/me")) throw new TypeError("fetch failed");
      return fake.impl(input, init);
    }) as typeof fetch;
    const { def } = standIn(servers, run, impl);
    await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 });
    failAppendsOf("get_users_me");
    try {
      await post(hooks, true, await call(def, { max_results: 3 }));
      assert.deepEqual(readExternalSpend().filter((e) => e.runId === run), [], later);
      near(heldUsd(name, run), 0.01, `${later}: the lost lookup stays held after the call settled`);
    } finally {
      mock.restoreAll();
    }
    lost = false;
    if (later === "the next page") await call(def, { max_results: 3 });
    else settleRun(run);
    settleRun(run);
    // The next page asks for the id again, and that answered lookup is an entry of its own.
    const lookups = ofRun(run, "get_users_me").map((e) => [e.usd, e.reserveUsd]);
    assert.deepEqual(lookups, later === "the next page" ? [[0.01, 0.01], [0.01, undefined]] : [[0.01, 0.01]], later);
    assert.equal(heldUsd(name, run), 0, later);
  }
});

test("two calls that share one lookup record its price once, when its answer is lost and when its entry cannot be written", async () => {
  for (const [i, how] of (["lost", "unwritten"] as const).entries()) {
    const name = `xs${i}`;
    const run = `run-shared-${i}`;
    const servers = xServers({}, true, name);
    const hooks = externalSpendHooks(servers, run);
    for (const id of ["a", "b"]) assert.ok(!denied(await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 }, { tool_use_id: id })), how);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fake = fakeFetch(ok);
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/users/me")) await gate;
      if (how === "lost" && String(input).endsWith("/users/me")) throw new TypeError("fetch failed");
      return fake.impl(input, init);
    }) as typeof fetch;
    const { def } = standIn(servers, run, impl);
    if (how === "unwritten") failAppendsOf("get_users_me");
    try {
      const both = Promise.all([call(def, { max_results: 3 }), call(def, { max_results: 3 })]);
      open();
      const [a, b] = await both;
      await post(hooks, true, a, "a");
      await post(hooks, false, undefined, "b", textOf(b));
      if (how === "unwritten") near(heldUsd(name, run), 0.01, "held once after both calls settled");
    } finally {
      mock.restoreAll();
    }
    settleRun(run);
    assert.deepEqual(ofRun(run, "get_users_me").map((e) => e.usd), [0.01], how);
    assert.equal(heldUsd(name, run), 0, how);
  }
});

test("a run that ends while the lookup is under way records it once, and its late answer adds nothing", async () => {
  const servers = xServers({}, true, "xe");
  const run = "run-end-lookup";
  const hooks = externalSpendHooks(servers, run);
  await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 });
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const fake = fakeFetch(ok);
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/users/me")) await gate;
    return fake.impl(input, init);
  }) as typeof fetch;
  const pending = call(standIn(servers, run, impl).def, { max_results: 3 });
  await new Promise((resolve) => setImmediate(resolve));
  settleRun(run);
  assert.equal(heldUsd("xe", run), 0);
  open();
  await post(hooks, true, await pending);
  assert.deepEqual(ofRun(run, "get_users_me").map((e) => e.usd), [0.01]);
  assert.deepEqual(ofRun(run, "get_users_me_following").map((e) => e.usd), [0.55]);
  assert.equal(heldUsd("xe", run), 0);
});

test("a lookup answered with an id that is not one is recorded at its price, and the page that was never sent records nothing", async () => {
  const servers = xServers({}, true, "xb");
  const run = "run-bad-id";
  const hooks = externalSpendHooks(servers, run);
  await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 });
  const result = await call(standIn(servers, run, fakeFetch(() => ({ body: { data: { id: "1/../2" } } })).impl).def, { max_results: 3 });
  assert.equal(result.isError, true);
  await post(hooks, true, result);
  assert.deepEqual(readExternalSpend().filter((e) => e.runId === run).map((e) => [e.tool, e.usd]), [["get_users_me", 0.01]]);
  assert.equal(heldUsd("xb", run), 0);
});

test("a page whose entry cannot be written stays held at what it records, and the run's end writes it once", async () => {
  const cases: Array<[string, (url: string) => Reply, boolean, number]> = [
    ["a priced page, PostToolUse", ok, true, 0.003],
    ["an unreadable page, PostToolUseFailure", (url) => (url.endsWith("/me") ? ok(url) : { body: "<html>" }), false, 0.55],
    ["a priced page with the id already known, PostToolUse", ok, true, 0.003],
  ];
  for (const [i, [label, reply, viaPost, usd]] of cases.entries()) {
    const name = `xp${i}`;
    const run = `run-page-unwritten-${i}`;
    const servers = xServers({}, true, name);
    const hooks = externalSpendHooks(servers, run);
    const { def } = standIn(servers, run, fakeFetch(reply).impl);
    // With the id known, the call sends no lookup, and what it reserved for one must not stay held with its unwritten page.
    if (label.includes("already known")) await call(def, { max_results: 3 });
    await pre(servers, run, X_FOLLOWING_TOOL, { max_results: 3 });
    const result = await call(def, { max_results: 3 });
    failAppendsOf("get_users_me_following");
    try {
      await (viaPost ? post(hooks, true, result) : post(hooks, false, undefined, "u1", textOf(result)));
      near(heldUsd(name, run), 0.55, label);
    } finally {
      mock.restoreAll();
    }
    settleRun(run);
    assert.deepEqual(ofRun(run, "get_users_me_following").map((e) => e.usd), [usd], label);
    assert.equal(heldUsd(name, run), 0, label);
  }
});

test("a stopped run reads nothing", async () => {
  const stop = new AbortController();
  stop.abort();
  const fake = fakeFetch(ok);
  const result = await call(standIn(xServers(), "run-stop", fake.impl, { signal: stop.signal }).def, { max_results: 2 });
  assert.equal(result.isError, true);
  assert.equal(fake.calls.length, 0);
});
