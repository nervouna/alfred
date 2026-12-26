import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import type { Question } from "../../api/schema.ts";
import { startApi } from "../../api/server.ts";
import { ComputerAccess } from "../../computers/access.ts";
import { FakeRunner } from "../../computers/fake-runner.ts";
import { JobHub } from "../../computers/hub.ts";
import { EventLog } from "../../events.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { createHandler } from "../../workbench/server.ts";
import { ContinuityStore, type ContinuitySource } from "../continuity/store.ts";
import type { Choice, PublicFact } from "../models/index.ts";
import { scope } from "./history.ts";
import { type HomeOptions, TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";
import { destinations, type LocalRequest, type LocalScript } from "./runtime.ts";

const disclose = ["text", "agreement", "project", "tool"] as const;
export const alpha = { ...destinations[0], disclose };
export const beta = { ...destinations[1], disclose };
export const command = { clientId: "write", text: "Save both lines of my note unchanged." };
export const followUp = { clientId: "follow", text: "What have we saved? What remains open?" };
export const content = "正文 [one](notes)\n第二行 *two*";
export const path = "notes/my-file.md";
export const policy = {
  now: () => new Date("2026-01-02T00:00:00Z"),
  limits: () => ({ timeZone: "UTC", dayMicros: 50_000, monthMicros: 100_000 }),
};

interface Message {
  role: string;
  content: string | { type: string; text: string; id?: string; arguments?: unknown; name?: string }[];
  toolCallId?: string;
  isError?: boolean;
}

export function messages(request: LocalRequest) {
  return request.messages as Message[];
}

export function references(request: LocalRequest): PublicFact[] {
  const entry = messages(request).find((item) => item.role === "assistant");
  assert.ok(entry && Array.isArray(entry.content));
  return JSON.parse(entry.content[0]!.text).references;
}

export function model(computer: string, calls: LocalRequest[]): LocalScript {
  return (request) => {
    calls.push(request);
    const input = messages(request).at(-1);
    if (input?.role === "toolResult" && Array.isArray(input.content)) {
      const result = JSON.parse(input.content[0]!.text);
      if (result.outcome !== "written") return { kind: "answer", text: "No change." };
      return { kind: "answer", text: "Recorded " + result.bytes + " bytes." };
    }
    if (input?.content === followUp.text) {
      const verified = references(request).find((fact) => fact.kind === "project" && fact.ref.startsWith("verified."));
      const open = references(request).find((fact) => fact.kind === "project" && fact.ref === "open");
      assert.ok(verified && "text" in verified && open && "text" in open);
      return { kind: "answer", text: [JSON.parse(verified.text).path, open.text].join(", ") };
    }
    assert.equal(input?.content, command.text);
    return { kind: "write", input: { computer, path, content } };
  };
}

function seed(root: string) {
  const owner = "owner";
  const db = new DatabaseSync(join(root, "core.sqlite"));
  try {
    const store = new ContinuityStore(db);
    const project = scope(owner);
    function source(id: string, actor: "owner" | "assistant", via: "message" | "assent" = "message"): ContinuitySource {
      return { id, actor, actorId: actor === "owner" ? owner : project.botId, via, at: policy.now().toISOString(), portable: true };
    }
    const terms = "Preserve line breaks.";
    store.record(project, source("terms", "assistant"), { kind: "proposal", agreementId: "layout", previousId: null, text: terms });
    for (const actor of ["owner", "assistant"] as const) {
      store.record(project, source(actor + "-yes", actor, "assent"), { kind: "assent", text: "Yes", terms, proposalId: "terms" });
    }
    store.record(project, source("open", "assistant"), { kind: "decision", text: "Which edition?" });
    store.record(project, source("ignored", "assistant"), { kind: "observation", text: "PRIVATE-observation" });
  } finally {
    db.close();
  }
}

export function initial(home: TurnHome, message = command, choice: Choice = alpha) {
  const admission = home.submit(message);
  assert.equal(admission.status, "accepted");
  const { runId } = admission.receipt;
  assert.equal(home.approve(home.offer(runId, choice)), true);
  return runId;
}

export async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "turn-"));
  const workspace = join(root, "workspace");
  mkdirSync(join(workspace, "notes"), { recursive: true });
  const devices = new DeviceStore(join(root, "devices"));
  const owner = devices.createDevice("phone");
  const computer = devices.createDevice("scratch", "computer");
  seed(root);
  const events = new EventLog(join(root, "grants.jsonl"));
  const access = new ComputerAccess({ events });
  function grant(profile: "observe" | "operate" | "none") {
    assert.ok(access.record({ botId: "alfred", computerId: computer.id, computerName: "scratch", profile }));
  }
  grant("operate");
  const hub = new JobHub({ cancelGraceMs: 250 });
  const socket = join(root, "api.sock");
  const closeApi = await startApi({
    socket, computers: hub, events,
    handler: { submit: async () => {}, stopRun: async () => false, answerQuestion: async () => false },
  });
  const server = createServer(createHandler({ workspace, devices, apiSocket: socket }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const runner = new FakeRunner({ url, token: computer.token });
  const homes: TurnHome[] = [];
  t.after(async () => {
    runner.drop();
    hub.close();
    for (const home of homes) await home.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeApi();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal(await runner.connect(), 200);
  assert.equal((await runner.report([])).status, 200);
  const calls: LocalRequest[] = [];
  const connected = t.mock.method(hub, "connected");
  const observed = { writes: 0, calls: 0 };
  let unlocked = true;
  function options(runtime = piRuntime(model(computer.id, calls)), runCapMicros = 20_000, note?: HomeOptions["note"]) {
    return {
      directory: root, token: owner.token, policy, runCapMicros, runtime, note,
      computer: { id: computer.id, unlocked: () => unlocked, hub },
    };
  }
  function open(...args: Parameters<typeof options>) {
    const home = new TurnHome(options(...args));
    homes.push(home);
    return home;
  }
  function tap(card: Question, answer = "确认"): { via: "typed" | "tap"; answers: Record<string, string> } {
    return { via: "tap", answers: { [card.question]: answer } };
  }
  return {
    root, devices, owner, computer, hub, runner, grant, calls, options, open, tap, observed,
    operation: (id: string) => "write." + id,
    lookups: () => connected.mock.callCount(),
    lock: () => { unlocked = false; },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function parkedChild(
  t: TestContext, f: Fixture, at: "card" | "dispatch" | "answer" | "verification" | "responses" | "configured" = "card",
) {
  const process = fork(join(import.meta.dirname, "crash.ts"), [], {
    env: {
      HOME: f.root, ALFRED_STATE_DIR: join(f.root, "state"), ALFRED_WORKSPACE: join(f.root, "workspace"),
      OPENAI_CUSTOM_HEADERS: at === "configured" ? "synthetic: PRIVATE-header" : undefined,
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    timeout: 20_000, killSignal: "SIGKILL",
  });
  const signal = AbortSignal.timeout(15_000);
  const exit = once(process, "exit");
  async function kill() {
    process.kill("SIGKILL");
    const [, code] = await exit;
    assert.equal(code, "SIGKILL");
  }
  t.after(async () => {
    if (process.exitCode === null && process.signalCode === null) await kill();
  });
  const observed = once(process, "message", { signal });
  process.send({ directory: f.root, token: f.owner.token, computer: f.computer.id, at });
  const [message] = await Promise.race([observed, exit.then(() => { throw new Error("Writer exited before parking"); })]);
  return { process, kill, message: message as { runId: string; card: Question; calls: number } };
}

export function totals(home: TurnHome, id: string, calls: number, writes: number, answers: number, f: Fixture, t: TestContext, offset = 0) {
  const { spend, attempts } = home.inspect(id);
  assert.equal(f.calls.length - f.observed.calls + offset, calls);
  f.observed.calls = f.calls.length;
  assert.equal(attempts.filter((attempt) => attempt !== undefined).length, calls);
  const delivered = f.runner.of("exec").length;
  assert.equal(delivered - f.observed.writes, writes);
  f.observed.writes = delivered;
  assert.equal(home.events(0).filter((event) => event.runId === id && event.kind === "done").length, answers);
  const used = attempts.reduce((sum, attempt) => sum + (attempt?.actualMicros ?? attempt?.maxMicros ?? 0), 0);
  assert.equal(spend.runMicros, BigInt(used));
  assert.equal(used > 0, calls > 0);
  t.diagnostic(`calls=${calls} writes=${writes} answers=${answers} spend=${used} micros pending=${spend.pending.length}`);
}
