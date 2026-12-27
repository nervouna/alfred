import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import type { HandlerOptions } from "../../workbench/server.ts";
import { Budget, type BudgetAttempt } from "./index.ts";

const tmp = mkdtempSync(join(tmpdir(), "home-spend-"));
process.env.ALFRED_STATE_DIR = join(tmp, "state");
process.env.ALFRED_WORKSPACE = join(tmp, "workspace");
after(() => rmSync(tmp, { recursive: true, force: true }));

const { MODELS_MIRROR_FILE, SETTINGS_MIRROR_FILE } = await import("../../settings/store.ts");
const { appendExternalSpend, writeSpendMirror } = await import("../../spend.ts");
const { AccessVerifier } = await import("../../workbench/access.ts");
const { localDay } = await import("../../workbench/data.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { fixture, initial } = await import("../turn/fixtures.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { openHomeWithSpend } = await import("./settings.ts");

function detail(name: string) {
  return JSON.parse(readFileSync(new URL("../../../fixtures/api/responses/settings-detail-" + name + ".json", import.meta.url), "utf8"));
}

const { settings, speechVoices } = detail("speech-voices");
const { models } = detail("models");
mkdirSync(dirname(SETTINGS_MIRROR_FILE), { recursive: true });
writeFileSync(SETTINGS_MIRROR_FILE, JSON.stringify(settings));
writeFileSync(MODELS_MIRROR_FILE, JSON.stringify(models));

const unavailable = { status: 503, body: { error: "The spend is not available." } };

async function serve(t: TestContext, options: HandlerOptions) {
  const server = createServer(createHandler(options));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return async (token: string, method = "GET") => {
    const headers = { Authorization: "Bearer " + token };
    const response = await fetch(url + "/api/settings", { headers, method, signal: AbortSignal.timeout(10_000) });
    return { status: response.status, body: await response.json() };
  };
}

function displayed(spentTodayUsd: number, spentMonthUsd = spentTodayUsd) {
  return { status: 200, body: { settings, models, speechVoices, spentTodayUsd, spentMonthUsd } };
}

test("paired settings show the settled Pi turn in both admission periods", { timeout: 20_000 }, async (t) => {
  const f = await fixture(t);
  const options = { workspace: join(f.root, "workspace"), devices: f.devices, appDeviceId: f.owner.id };
  const day = localDay(new Date().toISOString());
  writeSpendMirror({ day, month: day.slice(0, 7), dayUsd: 3, monthUsd: 7 });
  assert.ok(appendExternalSpend({
    at: new Date().toISOString(), runId: "first", server: "outside", tool: "search", units: 1, usd: 2, estimated: true,
  }));
  const original = await serve(t, options);
  assert.deepEqual(await original(f.owner.token), displayed(3, 7));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const runtime = piRuntime(async (request) => {
    f.calls.push(request);
    if (f.calls.length > 1) throw new Error("Missing provider receipt");
    started.resolve();
    await release.promise;
    return { kind: "answer", text: "Complete." };
  });
  async function open() {
    const { home, readHomeSpend } = openHomeWithSpend(f.options(runtime));
    t.after(() => home.close());
    const get = await serve(t, { ...options, readHomeSpend });
    return { home, get: () => get(f.owner.token), readHomeSpend };
  }
  const { home, get } = await open();
  assert.deepEqual(await get(), displayed(0));
  const message = { clientId: "first", text: "Hello" };
  const id = initial(home, message);
  const work = home.drive(id);
  await started.promise;
  const inFlight = home.inspect(id);
  assert.equal(inFlight.spend.pending[0]?.status, "dispatched");
  assert.equal(home.submit(message).status, "duplicate");
  assert.deepEqual(await get(), displayed(0));
  assert.deepEqual(home.inspect(id), inFlight);
  release.resolve();
  assert.equal(await work, "done");
  const before = home.inspect(id);
  const micros = before.attempts[0]?.actualMicros;
  assert.ok(micros && micros > 0);
  assert.equal(before.spend.runMicros, BigInt(micros));
  const settled = displayed(micros / 1_000_000);
  assert.deepEqual(await get(), settled);
  assert.deepEqual(home.inspect(id), before);
  assert.equal(f.calls.length, 1);
  await home.close();
  const next = await open();
  assert.deepEqual(await get(), unavailable);
  assert.equal(next.home.submit(message).status, "duplicate");
  assert.deepEqual(await next.get(), settled);
  assert.equal(f.calls.length, 1);
  const failed = initial(next.home, { clientId: "second", text: "Again" });
  assert.equal(await next.home.drive(failed), "waiting");
  assert.ok(await next.home.stop(failed));
  const stopped = next.home.inspect(failed);
  const attempt = stopped.spend.pending[0];
  assert.ok(attempt && attempt.status === "unresolved");
  const fact = next.home.events(0).at(-1)!;
  const terminal = next.home.terminalCharge(fact);
  assert.equal(terminal.unresolved, true);
  assert.deepEqual(await next.get(), unavailable);
  assert.deepEqual(next.home.inspect(failed), stopped);
  await next.home.close();
  const db = new DatabaseSync(join(f.root, "core.sqlite"));
  try {
    const ledger = new Budget(db, f.options(runtime).policy);
    assert.equal(ledger.reconcile(attempt, 23), "settled");
  } finally {
    db.close();
  }
  const reopened = await open();
  assert.deepEqual(await reopened.get(), displayed((micros + 23) / 1_000_000));
  assert.deepEqual(reopened.home.terminalCharge(fact), terminal);
  assert.deepEqual(await original(f.owner.token), displayed(3, 7));
  assert.equal(f.calls.length, 2);
  assert.equal(f.runner.of("exec").length, 0);
  const replacement = f.devices.createDevice("replacement");
  const rotated = f.devices.list().find((device) => device.id === replacement.id)!;
  writeFileSync(f.devices.file, JSON.stringify({ devices: [{ ...rotated, id: f.owner.id }] }));
  assert.equal((await reopened.get()).status, 401);
  const rotatedGet = await serve(t, { ...options, readHomeSpend: reopened.readHomeSpend });
  assert.deepEqual(await rotatedGet(replacement.token), unavailable);
  await reopened.home.close();
});

const parent: BudgetAttempt = {
  ownerId: "owner", runId: "run", attemptId: "parent", purpose: "parent", model: "test", maxMicros: 90, runCapMicros: 200,
};
const helper = { ...parent, attemptId: "helper", purpose: "helper" };

function paired() {
  const workspace = mkdtempSync(join(tmp, "paired-"));
  const devices = new DeviceStore(join(workspace, "devices"));
  const owner = devices.createDevice("app");
  return { owner, options: { workspace, devices, appDeviceId: owner.id } };
}

function start(budget: Budget, attempt: BudgetAttempt) {
  assert.ok(budget.reserve(attempt));
  assert.ok(budget.dispatch(attempt));
}

function ledger(t: TestContext) {
  const { owner, options } = paired();
  const clock = { at: "2026-12-30T15:59:59Z" };
  const limits = { timeZone: "Asia/Taipei", dayMicros: 200, monthMicros: 300 };
  const db = new DatabaseSync(join(options.workspace, "core.sqlite"));
  t.after(() => db.close());
  async function open() {
    let readHomeSpend!: NonNullable<HandlerOptions["readHomeSpend"]>;
    const budget = new Budget(db, {
      limits: () => limits, now: () => new Date(clock.at), bindOwnerSpend(read) { readHomeSpend = read; },
    });
    const get = await serve(t, { ...options, readHomeSpend });
    return {
      budget,
      async check(expected: unknown) {
        const before = db.prepare("SELECT total_changes() AS count").get();
        assert.deepEqual(await get(owner.token), expected);
        assert.deepEqual(db.prepare("SELECT total_changes() AS count").get(), before);
      },
    };
  }
  return { db, open, clock };
}

test("held funds stay reserved and late settlement retains the owner's admission buckets", async (t) => {
  const { open, clock } = ledger(t);
  const { budget, check } = await open();
  const other = { ...parent, ownerId: "other", attemptId: "other" };
  start(budget, other);
  assert.equal(budget.settle(other, 68), "settled");
  start(budget, parent);
  assert.ok(budget.reserve(helper));
  await check(displayed(0));
  assert.equal(budget.report("owner", "run").dayMicros, 180n);
  assert.ok(budget.release(helper));
  const retry = { ...helper, attemptId: "retry" };
  start(budget, retry);
  assert.equal(budget.settle(retry, 23), "settled");
  assert.equal(budget.settle(retry, 23), "settled");
  await check(displayed(0.000023));
  clock.at = "2026-12-30T16:00:00Z";
  await check(displayed(0, 0.000023));
  const wake = { ...parent, runId: "wake", attemptId: "wake" };
  start(budget, wake);
  assert.equal(budget.settle(parent, 37), "settled");
  await check(displayed(0, 0.000060));
  assert.equal(budget.settle(wake, 95), "unresolved");
  await check(unavailable);
  assert.equal(budget.reconcile(wake, 95), "settled");
  await check(displayed(0.000095, 0.000155));
  const last = { ...wake, runId: "last", attemptId: "last" };
  start(budget, last);
  assert.equal(budget.settle(last, null), "unresolved");
  await check(unavailable);
  clock.at = "2026-12-31T16:00:00Z";
  await check(displayed(0));
  const fresh = await open();
  await check(unavailable);
  await fresh.check(displayed(0));
  const january = { ...wake, attemptId: "jan" };
  assert.equal(fresh.budget.reserve(january), false);
  assert.equal(fresh.budget.reconcile(last, 29), "settled");
  start(fresh.budget, january);
  assert.equal(fresh.budget.settle(january, 40), "settled");
  await fresh.check(displayed(0.000040));
});

test("a lost write, interrupted session and unreadable ledger never fall back to the spend mirror", async (t) => {
  const { db, open } = ledger(t);
  const { budget, check } = await open();
  start(budget, parent);
  db.exec(`CREATE TEMP TRIGGER fail AFTER UPDATE ON budget_attempts BEGIN SELECT RAISE(ABORT, 'lost receipt'); END`);
  assert.throws(() => budget.settle(parent, 10), /lost receipt/);
  await check(unavailable);
  assert.ok(budget.report("owner", "run").needsRecovery);
  db.exec("DROP TRIGGER fail");
  const fresh = await open();
  await fresh.check(unavailable);
  assert.equal(fresh.budget.reserve(helper), false);
  assert.equal(fresh.budget.reconcile(parent, 10), "settled");
  await fresh.check(displayed(0.000010));
  db.exec("UPDATE budget_meta SET version = 2");
  await fresh.check(unavailable);
});

test("unrepresentable receipts and sums never produce rounded dollars", async (t) => {
  const { open } = ledger(t);
  const { budget, check } = await open();
  start(budget, parent);
  start(budget, helper);
  for (const attempt of [parent, helper]) {
    assert.equal(budget.settle(attempt, Number.MAX_SAFE_INTEGER), "unresolved");
    assert.equal(budget.reconcile(attempt, Number.MAX_SAFE_INTEGER), "settled");
    await check(unavailable);
  }
});

test("only the bound app's GET can read spend, after Access, device and settings checks", async (t) => {
  const { owner, options } = paired();
  const other = options.devices.createDevice("other");
  const trigger = options.devices.createDevice("trigger", "trigger");
  const computer = options.devices.createDevice("computer", "computer");
  const calls: string[] = [];
  const readHomeSpend = (id: string) => {
    calls.push(id);
    return { settledTodayMicros: 1n, settledMonthMicros: 2n, private: "private" };
  };
  const access = new AccessVerifier({ teamDomain: "example.invalid", aud: "test", ownerEmail: "app@example.invalid" });
  const guarded = await serve(t, { ...options, readHomeSpend, access });
  assert.equal((await guarded(owner.token)).status, 403);
  const get = await serve(t, { ...options, readHomeSpend });
  assert.equal((await get("invalid")).status, 401);
  for (const refused of [other, trigger, computer]) assert.equal((await get(refused.token)).status, 403);
  assert.equal((await get(owner.token, "POST")).status, 405);
  const unbound = await serve(t, { ...options, appDeviceId: undefined, readHomeSpend });
  assert.deepEqual(await unbound(owner.token), unavailable);
  writeFileSync(SETTINGS_MIRROR_FILE, "{}");
  try {
    assert.deepEqual(await get(owner.token), { status: 503, body: { error: "The settings are not available yet." } });
  } finally {
    writeFileSync(SETTINGS_MIRROR_FILE, JSON.stringify(settings));
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await get(owner.token), displayed(0.000001, 0.000002));
  options.devices.revokeDevice(owner.id);
  assert.equal((await get(owner.token)).status, 401);
  assert.deepEqual(calls, [owner.id]);
});

test("failed or invalid suppliers cannot expose their payload or return mirror totals", async (t) => {
  const { owner, options } = paired();
  let result: unknown;
  const get = await serve(t, {
    ...options,
    readHomeSpend() {
      if (result === undefined) throw new Error("PRIVATE-detail");
      return result as ReturnType<NonNullable<HandlerOptions["readHomeSpend"]>>;
    },
  });
  assert.deepEqual(await get(owner.token), unavailable);
  const amounts = [-1n, 2n, 0, NaN, Infinity, "1"].map(settledTodayMicros => ({ settledTodayMicros, settledMonthMicros: 1n }));
  for (const invalid of [null, {}, { settledTodayMicros: 0n }, ...amounts]) {
    result = invalid;
    assert.deepEqual(await get(owner.token), unavailable);
  }
});
