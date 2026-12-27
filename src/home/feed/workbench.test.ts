import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { request } from "../../api/client.ts";
import { EventSchema, LiveEventSchema, SettingsDetailSchema, type Event } from "../../api/schema.ts";

const directory = mkdtempSync(join(realpathSync(tmpdir()), "feed-"));
const workspace = join(directory, "workspace");
const socket = join(directory, "api.sock");
process.env.ALFRED_STATE_DIR = join(directory, "state");
process.env.ALFRED_WORKSPACE = workspace;
mkdirSync(workspace, { mode: 0o700 });
after(() => rmSync(directory, { recursive: true, force: true }));

const { envSettings } = await import("../../agent/config.ts");
const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { settingsCommands } = await import("../../settings/commands.ts");
const { SettingsStore } = await import("../../settings/store.ts");
const { SPEECH_VOICE, SPEECH_VOICES } = await import("../../speech.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");
const { AppFeed } = await import("./index.ts");

const timeout = () => AbortSignal.timeout(15_000);
const update = { type: "settings.update", speechVoice: SPEECH_VOICES[1]!.id };
const reset = { type: "settings.update", reset: ["speechVoice"] };
const chat = ["message.created", "run.updated", "message.created", "run.updated"];

function fixture(t: TestContext) {
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("other");
  const trigger = devices.createDevice("trigger", "trigger");
  const computer = devices.createDevice("computer", "computer");
  const calls: unknown[] = [];
  const errors: Error[] = [];
  const setModel = t.mock.fn(async () => { throw new Error("Unexpected model switch"); });

  async function open(mode: "create" | "resume") {
    const hub = new JobHub();
    const runtime = piRuntime((input) => {
      calls.push(messages(input).at(-1)?.content);
      return { kind: "answer", text: "Answer " + calls.length };
    });
    const home = new TurnHome({
      directory, token: owner.token, policy, runtime, runCapMicros: 20_000,
      computer: { id: computer.id, hub, unlocked: () => false },
    });
    const server = createServer(createHandler({ workspace, devices, appDeviceId: owner.id, apiSocket: socket }));
    let closeApi: (() => Promise<void>) | undefined;
    let feed: InstanceType<typeof AppFeed> | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeApi?.();
      feed?.close();
      hub.close();
      await home.close();
    }
    t.after(close);
    const gateway = homeGateway(home, alpha);
    const changes = new EventLog(join(directory, "changes.jsonl"));
    const tier = { provider: "local", sonnet: "A", opus: "B", haiku: "C" };
    const store = new SettingsStore({
      events: changes, env: () => envSettings({ ALFRED_IDEAS_AT: "" }), models: () => ({ chat: tier, tasks: tier }),
    });
    const settings = settingsCommands(store, { setModel });
    feed = new AppFeed({
      database: join(directory, "feed.sqlite"), mode, binding: { owner: owner.id, home: "turns", store: "changes" },
      home: gateway.events, store: changes, onError: error => { errors.push(error); },
    });
    closeApi = await startApi({ socket, ...gateway, events: feed, settings, pageSize: 1 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";

    function api(path: string, body?: unknown, token = owner.token, headers = {}) {
      return fetch(url + path, {
        method: body ? "POST" : "GET", signal: timeout(), body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      });
    }

    async function voice(command: unknown, expected: string) {
      const result = await api("commands", command);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), { settings: store.get() });
      const detail = await api("settings");
      assert.equal(detail.status, 200);
      const current = SettingsDetailSchema.parse(await detail.json());
      assert.deepEqual(current.settings, store.get());
      assert.equal(current.settings.speechVoice, expected);
      assert.equal(current.spentTodayUsd, 0);
      assert.equal(current.spentMonthUsd, 0);
      return current.settings;
    }

    async function stream(after = 0) {
      const response = await api("events?after=999", undefined, owner.token, { "Last-Event-ID": String(after) });
      assert.equal(response.status, 200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      const deltas: string[] = [];
      async function read(end: "backlog" | "turn") {
        const stored: Event[] = [];
        for (;;) {
          while (!pending.includes("\n\n")) {
            const part = await reader.read();
            assert.ok(!part.done);
            pending += part.value;
          }
          const at = pending.indexOf("\n\n");
          const block = pending.slice(0, at);
          pending = pending.slice(at + 2);
          if (block === ": ping") continue;
          if (block === "event: caught-up\ndata: {}") {
            assert.equal(end, "backlog");
            return stored;
          }
          assert.doesNotMatch(block, /PRIVATE-/);
          const raw = JSON.parse(block.slice(block.indexOf("data: ") + 6));
          if (!block.startsWith("id: ")) {
            const live = LiveEventSchema.parse(raw);
            assert.equal(end, "turn");
            assert.equal(live.type, "message.delta");
            assert.deepEqual(raw, live);
            assert.equal(block, "event: message.delta\ndata: " + JSON.stringify(live));
            deltas.push(live.data.text);
            continue;
          }
          const event = EventSchema.parse(raw);
          assert.equal(block, "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event));
          stored.push(event);
          if (end === "turn" && event.type === "run.updated" && event.data.status === "done") return stored;
        }
      }
      return { read, deltas, stop: () => reader.cancel() };
    }

    async function replay(after = 0) {
      const client = await stream(after);
      try {
        return await client.read("backlog");
      } finally {
        await client.stop();
      }
    }

    async function send(text: string) {
      const result = await api("commands", { type: "message.send", text, clientId: text });
      await result.body?.cancel();
      assert.equal(result.status, 202);
    }
    return { api, voice, stream, replay, send, changes, deliveries: gateway.events, close };
  }

  return { devices, owner, other, computer, trigger, calls, setModel, errors, open };
}

test("one paired stream orders both Pi chats around one effective voice change across restart", async (t) => {
  const f = fixture(t);
  const first = await f.open("create");
  for (const device of [f.other, f.computer, f.trigger]) {
    for (const path of ["events", "settings", "commands"]) {
      const result = await first.api(path, path === "commands" ? update : undefined, device.token, { "Alfred-Device-Id": f.owner.id });
      await result.body?.cancel();
      assert.equal(result.status, 403);
    }
  }
  const client = await first.stream();
  let live: Event[];
  try {
    assert.deepEqual(await client.read("backlog"), []);
    await first.send("First");
    live = await client.read("turn");
    const changed = await first.voice(update, update.speechVoice);
    assert.deepEqual(await first.voice(update, update.speechVoice), changed);
    assert.equal(first.changes.lastId(), 1);
    assert.deepEqual(first.changes.readSince(0)[0]?.data, changed);
    await first.send("Second");
    live.push(...await client.read("turn"));
  } finally {
    await client.stop();
  }
  const replay = await first.replay();
  assert.equal(replay.length, 9);
  assert.deepEqual(replay.map(event => event.type), [...chat, "settings.updated", ...chat]);
  const home = first.deliveries.readSince(0);
  assert.equal(home.length, 8);
  const original = [...home.slice(0, 4), ...first.changes.readSince(0), ...home.slice(4)];
  assert.deepEqual(replay, original.map((event, index) => ({ ...event, id: index + 1 })));
  assert.deepEqual(live, replay);
  assert.equal(client.deltas.join(""), "Answer 1Answer 2");
  assert.deepEqual(await first.replay(4), replay.slice(4));
  assert.deepEqual(await first.replay(5), replay.slice(5));
  await first.close();

  const second = await f.open("resume");
  assert.deepEqual(await second.replay(), replay);
  assert.deepEqual(await second.replay(4), replay.slice(4));
  const restored = await second.voice(reset, SPEECH_VOICE);
  assert.deepEqual(restored.overridden, []);
  const tail = second.changes.readSince(1);
  assert.equal(tail.length, 1);
  assert.deepEqual(await second.replay(9), [{ ...tail[0], id: 10 }]);
  const health = await request(socket, "GET", "/health", undefined, { signal: timeout() });
  assert.deepEqual(JSON.parse(health.body), { ok: true, lastEventId: 10 });
  f.devices.revokeDevice(f.owner.id);
  const denied = await second.api("events");
  await denied.body?.cancel();
  assert.equal(denied.status, 401);
  assert.deepEqual(f.calls, ["First", "Second"]);
  assert.equal(f.setModel.mock.callCount(), 0);
  assert.deepEqual(f.errors, []);
});
