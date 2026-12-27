import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext } from "node:test";

import { EventSchema, LiveEventSchema, SettingsDetailSchema, type Event } from "../../api/schema.ts";
import { recording } from "./recorder.ts";

const root = mkdtempSync(join(realpathSync(tmpdir()), "nar-"));
const workspace = join(root, "workspace");
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = workspace;
mkdirSync(workspace, { mode: 0o700 });
after(() => rmSync(root, { recursive: true, force: true }));

const { envSettings } = await import("../../agent/config.ts");
const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { EventLog } = await import("../../events.ts");
const { settingsCommands } = await import("../../settings/commands.ts");
const { SettingsStore } = await import("../../settings/store.ts");
const { SPEECH_VOICE, SPEECH_VOICES, createSpeech } = await import("../../speech.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { AppFeed } = await import("../feed/index.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, messages, policy } = await import("../turn/fixtures.ts");
const { TurnHome } = await import("../turn/index.ts");
const { piRuntime } = await import("../turn/pi.ts");

export const initialVoice = SPEECH_VOICE;
export const otherVoice = SPEECH_VOICES[1]!.id;
export type App = Awaited<ReturnType<ReturnType<typeof fixture>["open"]>>;
const timeout = () => AbortSignal.timeout(15_000);

interface Send {
  type: string;
  text: string;
  clientId: string;
}

export function fixture(t: TestContext, answers: string[], heldDraft?: string) {
  const directory = mkdtempSync(join(root, "h-"));
  const socket = join(directory, "api.sock");
  const dir = join(directory, "speech");
  const recorder = recording(dir);
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("owner");
  const other = devices.createDevice("other");
  const trigger = devices.createDevice("trigger", "trigger");
  const computer = devices.createDevice("computer", "computer");
  const binding = { owner: owner.id, home: "turns", store: "settings" };
  const calls: unknown[] = [];
  const errors: Error[] = [];
  const setModel = t.mock.fn(async () => { throw new Error("Unexpected model switch"); });

  async function open(mode: "create" | "resume") {
    const hub = new JobHub();
    const draftReady = Promise.withResolvers<void>();
    const pi = piRuntime(input => {
      calls.push(messages(input).at(-1)?.content);
      const text = answers[calls.length - 1];
      assert.ok(text);
      return { kind: "answer", text };
    });
    const home = new TurnHome({
      directory, token: owner.token, policy, runCapMicros: 20_000,
      computer: { id: computer.id, unlocked: () => false, hub },
      runtime: {
        ...pi,
        async drive(host) {
          const result = await pi.drive(host);
          if (result.kind === "answer" && result.text === heldDraft && !host.signal.aborted) {
            draftReady.resolve();
            await once(host.signal, "abort");
          }
          return result;
        },
      },
    });
    const server = createServer(createHandler({ workspace, devices, appDeviceId: owner.id, apiSocket: socket }));
    let stopApi: (() => Promise<void>) | undefined;
    let events: InstanceType<typeof AppFeed> | undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      recorder.release();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await stopApi?.();
      events?.close();
      hub.close();
      await home.close();
      assert.deepEqual(errors, []);
      assert.equal(setModel.mock.callCount(), 0);
    }
    t.after(close);

    const gateway = homeGateway(home, alpha);
    const changes = new EventLog(join(directory, "changes.jsonl"));
    const tier = { provider: "local", sonnet: "A", opus: "B", haiku: "C" };
    const store = new SettingsStore({
      events: changes, file: join(directory, "settings.json"),
      env: () => envSettings({ ALFRED_IDEAS_AT: "" }), models: () => ({ chat: tier, tasks: tier }),
    });
    events = new AppFeed({
      database: join(directory, "feed.sqlite"), mode, binding, home: gateway.events, store: changes,
      onError: error => { errors.push(error); },
    });
    const speech = createSpeech({
      events, dir, bin: process.execPath, run: recorder.run, voice: () => store.get().speechVoice,
    });
    stopApi = await startApi({
      socket, ...gateway, events, pageSize: 1, settings: settingsCommands(store, { setModel }), speech: recorder.observe(speech),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: timeout() });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = "http://127.0.0.1:" + address.port + "/api/";

    function api(path: string, body?: object, token = owner.token, headers = {}) {
      return fetch(url + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body), signal: timeout(),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers },
      });
    }

    async function command(body: object, status: number, expected: object) {
      const response = await api("commands", body);
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), expected);
    }

    async function settings(expected: string) {
      const response = await api("settings");
      assert.equal(response.status, 200);
      const detail = SettingsDetailSchema.parse(await response.json());
      assert.deepEqual(detail.settings, store.get());
      assert.equal(detail.settings.speechVoice, expected);
      assert.deepEqual(detail.settings.overridden, expected === initialVoice ? [] : ["speechVoice"]);
      assert.deepEqual(detail.speechVoices, SPEECH_VOICES);
    }

    async function voice(expected: string, after: number) {
      const change = expected === initialVoice ? { reset: ["speechVoice"] } : { speechVoice: expected };
      const response = await api("commands", { type: "settings.update", ...change });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { settings: store.get() });
      await settings(expected);
      const event = changes.readSince(0).at(-1);
      assert.ok(event?.type === "settings.updated");
      assert.deepEqual(event.data, store.get());
      const projected = { ...event, id: after + 1 };
      assert.deepEqual(await replay(after), [projected]);
      return projected;
    }

    async function stream(after: number) {
      const response = await api("events", undefined, owner.token, { "Last-Event-ID": String(after) });
      assert.equal(response.status, 200);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      let delta = "";
      let streamId = "";
      let cursor = after;
      async function read(until: "backlog" | "done" | "draft") {
        const stored: Event[] = [];
        for (;;) {
          while (!pending.includes("\n\n")) {
            const part = await reader.read();
            assert.ok(!part.done);
            pending += part.value;
          }
          const end = pending.indexOf("\n\n");
          const block = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (block === ": ping") continue;
          if (block === "event: caught-up\ndata: {}") {
            assert.equal(until, "backlog");
            break;
          }
          assert.doesNotMatch(block, /PRIVATE-/);
          const raw = JSON.parse(block.slice(block.indexOf("data: ") + 6));
          if (block.startsWith("event: message.delta")) {
            const live = LiveEventSchema.parse(raw);
            assert.equal(live.type, "message.delta");
            assert.notEqual(until, "backlog");
            assert.equal(block, "event: message.delta\ndata: " + JSON.stringify(live));
            streamId = live.data.streamId;
            delta += live.data.text;
            if (until === "draft" && delta === heldDraft) break;
            continue;
          }
          const event = EventSchema.parse(raw);
          assert.equal(event.id, ++cursor);
          assert.equal(block, "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event));
          stored.push(event);
          if (until === "done" && event.type === "run.updated" && event.data.status === "done") break;
        }
        return { stored, streamId, delta };
      }
      return { read, close: () => reader.cancel() };
    }

    async function replay(after = 0) {
      const client = await stream(after);
      try {
        return (await client.read("backlog")).stored;
      } finally {
        await client.close();
      }
    }

    async function chat(message: Send, after: number, draft?: string) {
      const client = await stream(after);
      try {
        assert.deepEqual((await client.read("backlog")).stored, []);
        await command(message, 202, { accepted: true });
        const { stored, streamId, delta } = await client.read(draft ? "draft" : "done");
        const [input, active, output, terminal] = stored;
        assert.equal(stored.length, draft ? 2 : 4);
        assert.ok(input?.type === "message.created" && input.data.direction === "in");
        assert.equal(input.data.text, message.text);
        assert.ok(active?.type === "run.updated" && active.data.status === "running");
        const runId = active.data.id;
        assert.equal(input.data.runId, runId);
        assert.equal(streamId, "reply-" + runId);
        assert.equal(delta, answers[calls.length - 1]);
        const id = "out-" + runId;
        if (draft) {
          assert.equal(delta, draft);
          await draftReady.promise;
        } else {
          assert.ok(output?.type === "message.created" && output.data.direction === "out");
          assert.equal(output.data.id, id);
          assert.equal(output.data.runId, runId);
          assert.equal(output.data.text, delta);
          assert.ok(terminal?.type === "run.updated" && terminal.data.id === runId && terminal.data.status === "done");
        }
        return { events: stored, streamId, runId, id, inbound: input.data.id };
      } finally {
        await client.close();
      }
    }

    return {
      home, api, chat, replay, command, settings, voice, close,
      play: (id: string) => api("speech/" + id),
      duplicate: (message: Send) => command(message, 200, { accepted: false, duplicate: true }),
    };
  }

  return { open, devices, owner, other, trigger, computer, calls, recorder };
}
