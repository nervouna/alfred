import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { JobHub } from "../../computers/hub.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { Deliveries } from "../gateway/events.ts";
import { policy } from "./fixtures.ts";
import type { ImageDecision, ImageHost } from "./image.ts";
import { TurnHome, type HomeOptions } from "./index.ts";
import { piResponsesRuntime } from "./pi.ts";
import { responsesDestination } from "./runtime.ts";

export const choice = { ...responsesDestination, disclose: ["text", "media"] } as const;
export const usage = { input_tokens: 317, output_tokens: 12, total_tokens: 329 };
export const bound = 4096;

export function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function reply(operation: string, answer: string, bill: object | null = usage) {
  const identity = { id: "PRIVATE-response", model: choice.model, metadata: { operation } };
  const content = [{ type: "output_text", text: answer, annotations: [] }];
  const message = { type: "message", role: "assistant", status: "completed", phase: "final_answer", id: "PRIVATE-msg", content };
  const response = { ...identity, output: [message], status: "completed", usage: bill };
  return [
    { type: "response.created", response: { ...identity, status: "in_progress", output: [] } },
    { type: "response.output_item.done", item: message, output_index: 0 },
    { type: "response.completed", response },
  ];
}

export function stream(frames: object[]) {
  const events = frames.map((frame, sequence_number) => "data: " + JSON.stringify({ sequence_number, ...frame }) + "\n\n");
  return new Response(events.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

interface Sample {
  approved: ImageHost["approved"];
  png: Buffer;
  answer: string;
}

export function page(png: Buffer, sourceSha256: string, page: number, pages: number, width: number, height: number): Sample {
  const file = { path: "inbox/2026-01-02/synthetic.pdf", kind: "file" } as const;
  return {
    png, answer: "这是第二页。",
    approved: {
      clientId: "page", text: "这是第几页？", expiresAt: policy.now().getTime() + 60_000,
      source: { file, sha256: sourceSha256, page, pages },
      raster: { bytes: png.length, width, height, sha256: digest(png) },
    },
  };
}

type Respond = (operation: string, request: Request) => Response | Promise<Response>;

export function setup(t: TestContext, sample: Sample, respond?: Respond) {
  const directory = mkdtempSync(join(tmpdir(), "synthetic-image-"));
  mkdirSync(join(directory, "workspace"));
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("app");
  const hub = new JobHub();
  const computer = { id: "offline", hub, unlocked: () => false };
  const { approved, png, answer } = sample;
  const { clientId, text, source, raster } = approved;
  const intent = { type: "message.send" as const, clientId, text, files: [source.file] };
  const grant = {
    ...structuredClone(approved), ...choice, runId: "", principal: "owner", conversation: "alfred", bot: "alfred",
    role: "primary", actor: "main", deviceId: owner.id, attended: true, scope: "single-image",
  } satisfies ImageDecision;
  let current: ImageDecision | undefined = grant;
  const host: ImageHost = {
    approved: structuredClone(approved),
    current: () => current,
    render: () => ({ source, raster, content: png }),
    review: value => value === answer,
  };
  const homes: TurnHome[] = [];
  const calls: string[] = [];
  const previews: string[] = [];
  t.after(async () => {
    for (const home of homes) await home.close();
    hub.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open(options: Partial<HomeOptions> = {}) {
    const runtime = piResponsesRuntime(async request => {
      const [charge] = home.inspect(grant.runId).attempts;
      calls.push(charge?.attemptId ?? "no-attempt");
      assert.ok(charge?.status === "dispatched" && charge.maxMicros === bound && charge.model === choice.model);
      const operation = charge.attemptId;
      const expected = {
        model: choice.model, store: false, stream: true, max_output_tokens: 1024, metadata: { operation },
        input: [{ role: "user", content: [
          { type: "input_text", text },
          { type: "input_image", detail: "auto", image_url: "data:image/png;base64," + png.toString("base64") },
        ] }],
      };
      assert.equal(request.url, "https://responses.invalid/responses");
      assert.equal(request.method, "POST");
      assert.equal(request.redirect, "error");
      assert.deepEqual([...request.headers.keys()], ["content-type"]);
      assert.ok(isDeepStrictEqual(await request.json(), expected), "unexpected image wire body");
      return respond ? respond(operation, request) : stream(reply(operation, answer));
    });
    const home: TurnHome = new TurnHome({
      directory, token: owner.token, policy, computer, runtime, runCapMicros: bound, image: host, ...options,
    });
    homes.push(home);
    home.subscribe((_, text) => previews.push(text));
    return { home, runtime };
  }
  function start(home: TurnHome) {
    const result = home.submit(intent, choice);
    assert.equal(result.status, "accepted");
    grant.runId = result.receipt.runId;
    home.bindDestination(grant.runId, choice);
    return grant.runId;
  }
  function check(home: TurnHome, count: number, micros: number, held: number, delivered: number) {
    const { attempts, spend, operation } = home.inspect(grant.runId);
    assert.equal(operation, undefined);
    assert.equal(calls.length, count);
    assert.ok(attempts.length <= 1);
    if (count) assert.deepEqual(attempts.map(row => row?.attemptId), calls);
    assert.equal(spend.runMicros, BigInt(micros));
    assert.equal(spend.dayMicros, BigInt(micros));
    assert.equal(spend.monthMicros, BigInt(micros));
    assert.equal(spend.pending.length, held);
    assert.equal(home.events(0).filter(event => event.kind === "done").length, delivered);
    assert.deepEqual(previews, []);
    const events = new Deliveries(home, () => false).readSince(0);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes(png.toString("base64")));
    assert.doesNotMatch(serialized, /input_image|data:image|PRIVATE|sha256/);
    if (!delivered) assert.ok(!serialized.includes(answer));
    t.diagnostic("requests=" + count + " deliveries=" + delivered + " micros=" + micros + " unresolved=" + held);
    return events;
  }
  function checkStorage() {
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const bytes = readFileSync(join(entry.parentPath, entry.name));
      assert.ok(!bytes.includes(png) && !bytes.includes(png.toString("base64")));
      assert.ok(!bytes.includes("data:image") && !bytes.includes("PRIVATE"));
    }
  }
  return {
    open, start, check, checkStorage, intent, grant, host, devices, calls,
    select(value?: ImageDecision) { current = value; },
  };
}

export async function exercise(t: TestContext, sample: Sample) {
  const f = setup(t, sample);
  const { home } = f.open();
  const id = f.start(home);
  const work = home.drive(id);
  assert.equal(home.drive(id), work);
  assert.equal(home.submit(f.intent, choice).status, "duplicate");
  assert.equal(await work, "done");
  const records = f.check(home, 1, usage.total_tokens, 0, 1);
  const [incoming, , outgoing, terminal] = records;
  assert.equal(records.length, 4);
  assert.ok(incoming?.type === "message.created" && incoming.data.direction === "in");
  assert.deepEqual(incoming.data.files, f.intent.files);
  assert.equal(incoming.data.text, f.intent.text);
  assert.ok(outgoing?.type === "message.created" && outgoing.data.direction === "out");
  assert.equal(outgoing.data.text, sample.answer);
  assert.ok(terminal?.type === "run.updated" && terminal.data.status === "done");
  assert.equal(terminal.data.costUsd, usage.total_tokens / 1_000_000);
  await home.close();
  f.checkStorage();
  f.select();
  const reopened = f.open({ image: undefined }).home;
  assert.equal(await reopened.drive(id), "done");
  assert.deepEqual(f.check(reopened, 1, usage.total_tokens, 0, 1), records);
}
