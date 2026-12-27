import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import type { DocumentRevise } from "../../api/schema.ts";
import type { Correction } from "./index.ts";

const directory = realpathSync(mkdtempSync(join(tmpdir(), "revision-")));
const workspace = join(directory, "workspace");
process.env.ALFRED_STATE_DIR = join(directory, "state");
process.env.ALFRED_WORKSPACE = workspace;
after(() => rmSync(directory, { recursive: true, force: true }));

const { RevisionAcceptedSchema, DocumentDetailSchema } = await import("../../api/schema.ts");
const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { deliverDocument } = await import("../../documents/register.ts");
const { DocumentStore } = await import("../../documents/store.ts");
const { Versions, VERSIONS_GIT_DIR } = await import("../../documents/versions.ts");
const { EventLog } = await import("../../events.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { openRevision } = await import("./index.ts");

async function paired(t: TestContext, stop: boolean) {
  const events = new EventLog();
  const store = new DocumentStore({ events });
  const versions = new Versions({ workspace, gitDir: VERSIONS_GIT_DIR });
  mkdirSync(join(workspace, "notes"), { recursive: true, mode: 0o700 });
  await versions.init();
  const path = "notes/field.md";
  const abs = join(workspace, path);
  const original = Buffer.from("# 观察\r\n☕ 温度：九十度。\r\n");
  const corrected = Buffer.from("# 观察\r\n☕ 温度：九十二度。\r\n");
  writeFileSync(abs, original, { mode: 0o600 });
  const delivery = await deliverDocument({ store, versions }, { path, abs, size: original.length });
  assert.ok(delivery);
  const { documentId, version } = delivery;
  const target = { kind: "passage" as const, prefix: "温度：", quote: "九十", suffix: "度。" };
  const command: DocumentRevise = {
    type: "document.revise", documentId, version, annotations: [{ target, comment: "请改为九十二。" }],
  };
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("second");
  const computer = devices.createDevice("scratch", "computer");
  const trigger = devices.createDevice("trigger", "trigger");
  const socket = join(directory, "api.sock");
  const hub = new JobHub();
  let calls = 0;
  const home = new TurnHome({
    directory, token: owner.token, policy, runCapMicros: 20_000,
    computer: { id: computer.id, unlocked: () => false, hub },
    runtime: piRuntime(async () => {
      calls++;
      throw new Error("Unexpected model request");
    }),
  });
  const gateway = homeGateway(home, alpha);
  const approved: Correction = {
    id: "change-1", approved: true, scope: "synthetic-revision", actor: "main", owner: "owner",
    botId: "alfred", role: "app", deviceId: owner.id, workspace, path, command, expiresAt: Date.now() + 60_000,
    oldText: "九十", newText: "九十二", reply: "已更正温度。",
  };
  const revision = openRevision({ directory, home, events, approved, current: () => approved });
  const handler = {
    ...gateway.handler,
    async stopRun(id: string) {
      return revision.stop(id) || gateway.handler.stopRun(id);
    },
  };
  const close = await startApi({ socket, ...gateway, events, documents: revision.documents, handler });
  const server = createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: owner.id }));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await close();
    await home.close();
    hub.close();
    rmSync(workspace, { recursive: true });
    rmSync(join(directory, "state"), { recursive: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port + "/api/";
  async function request(route: string, token = owner.token, body?: object) {
    return fetch(url + route, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
  }
  async function post(body: object, status: number, token = owner.token) {
    const response = await request("commands", token, body);
    const receipt = await response.json();
    assert.equal(response.status, status, JSON.stringify(receipt));
    return receipt;
  }
  async function detail() {
    const response = await request("documents/" + documentId);
    assert.equal(response.status, 200);
    return DocumentDetailSchema.parse(await response.json());
  }
  for (const device of [other, trigger, computer]) await post(command, 403, device.token);
  await post({ ...command, version: "0".repeat(40) }, 409);
  await post({ ...command, annotations: [...command.annotations, ...command.annotations] }, 409);
  await post({ ...command, annotations: [{ target: { ...target, prefix: "" }, comment: "请改为九十二。" }] }, 409);
  await post({ ...command, extra: "unexpected" }, 400);
  assert.deepEqual((await detail()).annotations, []);
  assert.deepEqual((await detail()).runs, []);
  assert.equal(events.lastId(), 1);
  const accepted = RevisionAcceptedSchema.parse(await post(command, 202));
  assert.deepEqual(accepted.annotations[0]?.target, target);
  assert.equal(accepted.annotations[0]?.state, "submitted");
  await post(command, 409);
  assert.deepEqual(readFileSync(abs), original);
  assert.deepEqual((await detail()).annotations, accepted.annotations);
  const cancel = { type: "run.stop", runId: accepted.runId };
  await post(cancel, 403, other.token);
  if (stop) {
    await post(cancel, 202);
    await post(cancel, 404);
    assert.equal(await revision.apply(accepted.runId), "refused");
    assert.equal((await detail()).annotations[0]?.returnReason, "stopped");
    assert.equal((await detail()).runs[0]?.status, "stopped");
    assert.deepEqual(readFileSync(abs), original);
    assert.equal(await versions.head(), version);
    assert.equal(calls, 0);
    return;
  }
  assert.equal(await revision.apply(accepted.runId), "done");
  await post(command, 409);
  assert.deepEqual(readFileSync(abs), corrected);
  const revised = await detail();
  assert.equal(revised.annotations[0]?.state, "resolved");
  assert.equal(revised.annotations[0]?.reply, "已更正温度。");
  assert.equal(revised.versions[0]?.runId, accepted.runId);
  assert.deepEqual(revised.runs.map(run => [run.id, run.status]), [[accepted.runId, "done"]]);
  const undo = { type: "document.undo", documentId, runId: accepted.runId };
  await post(undo, 403, other.token);
  await post(undo, 200);
  await post(undo, 409);
  assert.deepEqual(readFileSync(abs), original);
  const undone = await detail();
  assert.deepEqual(undone.versions.map(item => item.reason), ["undone", "revised", "delivered"]);
  assert.deepEqual(undone.versions, new DocumentStore({ events }).versions(documentId));
  assert.equal(undone.annotations[0]?.returnReason, "undone");
  assert.equal(undone.annotations[0]?.reply, "已更正温度。");
  assert.equal(undone.annotations[0]?.version, version);
  for (const [id, bytes] of [[version, original], [revised.document.version, corrected], [undone.document.version, original]] as const) {
    const response = await request("files/" + path + "?version=" + id);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.equal(calls, 0);
  assert.deepEqual(new EventLog().readSince(0).map(event => {
    if (event.type === "annotation.updated") return [event.data.state, event.data.id];
    if (event.type === "run.updated") return [event.data.status, event.data.id];
    if (event.type === "document.updated") return event.data.version;
    return event.type;
  }), [
    version, ["submitted", accepted.annotations[0]?.id], ["queued", accepted.runId], ["running", accepted.runId],
    revised.document.version, ["resolved", accepted.annotations[0]?.id], ["done", accepted.runId],
    undone.document.version, ["returned", accepted.annotations[0]?.id],
  ]);
}

test("a paired owner corrects one passage through the home gateway and undoes it without a model", t => paired(t, false));
test("only the original paired owner can stop a queued revision", t => paired(t, true));
