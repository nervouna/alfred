import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { MmxResult, MmxRunner } from "./agent/image.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EventLog } = await import("./events.ts");
const { SPEECH_CACHE_FILES, SPEECH_VOICE, SPEECH_VOICES, createSpeech } = await import("./speech.ts");

let scratch = 0;
const fresh = () => path.join(tmp, `s${scratch++}`);

/** An event log holding replies; the id is the message id the app asks for. */
function logWith(messages: { id: string; direction?: "in" | "out"; text: string; error?: string }[]) {
  const events = new EventLog(path.join(fresh(), "events.jsonl"));
  for (const m of messages) {
    const stored = events.append("message.created", {
      id: m.id,
      channel: "app",
      direction: m.direction ?? "out",
      text: m.text,
      files: [],
      at: new Date().toISOString(),
      ...(m.error === undefined ? {} : { error: m.error }),
    });
    assert.ok(stored, `appended ${m.id}`);
  }
  return events;
}

/** A fake mmx that counts its calls, writes the file named by --out, and can be held or made to fail. */
function fakeRunner(opts: { fail?: Partial<MmxResult>; writes?: boolean; hold?: Promise<void> } = {}) {
  const calls: string[][] = [];
  let clock = 1_700_000_000;
  const run: MmxRunner = async (_bin, args) => {
    const n = calls.push(args);
    await opts.hold;
    if (opts.fail) return { exitCode: 1, stdout: "", stderr: "", ...opts.fail };
    const out = args[args.indexOf("--out") + 1] ?? "";
    if (opts.writes !== false) {
      fs.writeFileSync(out, Buffer.from(`ID3 audio ${n}`));
      // Each file is a second newer than the one before, whatever the clock's resolution.
      fs.utimesSync(out, ++clock, clock);
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  };
  return { calls, run };
}

const setup = (messages: Parameters<typeof logWith>[0], runner = fakeRunner(), extra: { dir?: string; maxFiles?: number; bin?: string; voice?: () => string } = {}) => {
  const dir = extra.dir ?? fresh();
  const speech = createSpeech({ events: logWith(messages), dir, bin: extra.bin ?? process.execPath, run: runner.run, ...(extra.maxFiles === undefined ? {} : { maxFiles: extra.maxFiles }), ...(extra.voice === undefined ? {} : { voice: extra.voice }) });
  return { dir, speech, runner };
};

test("an unknown id, an inbound message, a reply with an error and a reply with nothing to read start no mmx", async () => {
  const { speech, runner } = setup([
    { id: "in-1", direction: "in", text: "你好" },
    { id: "bad", text: "出错了", error: "boom" },
    { id: "emoji", text: "👌" },
    { id: "code", text: "```\nonly\n```" },
  ]);
  assert.equal((await speech("nope")).status, 404);
  assert.equal((await speech("in-1")).status, 404);
  assert.equal((await speech("bad")).status, 422);
  assert.equal((await speech("emoji")).status, 422);
  // A code block alone is read as "skipped", which is something to read.
  assert.equal((await speech("code")).status, 200);
  assert.equal(runner.calls.length, 1, "only the last one called mmx");
});

test("the text sent is the stored reply's spoken text, whatever the request holds", async () => {
  const { speech, runner } = setup([{ id: "m1", text: "详情见[这篇文章](https://example.com/a)，`ls` 之后 done 👌" }]);
  await speech("m1");
  assert.equal(runner.calls[0]?.includes("--text=详情见这篇文章，ls 之后 done"), true);
  assert.equal(runner.calls[0]?.[runner.calls[0].indexOf("--voice") + 1], SPEECH_VOICE);
});

test("replies are read in the voice the owner chose", async () => {
  const { speech, runner } = setup([{ id: "m1", text: "好的，已经处理。" }]);
  await speech("m1");
  assert.equal(SPEECH_VOICE, "Chinese (Mandarin)_Radio_Host");
  assert.equal(runner.calls[0]?.[runner.calls[0].indexOf("--voice") + 1], "Chinese (Mandarin)_Radio_Host");
});

test("a text that starts with a dash is not read as a flag", async () => {
  const { speech, runner } = setup([{ id: "m1", text: "-5 度，注意保暖" }]);
  await speech("m1");
  assert.ok(runner.calls[0]?.includes("--text=-5 度，注意保暖"));
});

test("two concurrent requests for one id share one mmx call", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  const { speech, runner } = setup([{ id: "m1", text: "你好 hello" }], fakeRunner({ hold }));
  const first = speech("m1");
  const second = speech("m1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const third = speech("m1");
  release();
  const replies = await Promise.all([first, second, third]);
  assert.equal(runner.calls.length, 1);
  for (const reply of replies) {
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.status === 200 && reply.audio, Buffer.from("ID3 audio 1"));
  }
});

test("different ids do not share a call", async () => {
  const { speech, runner } = setup([
    { id: "a", text: "甲" },
    { id: "b", text: "乙" },
  ]);
  await Promise.all([speech("a"), speech("b")]);
  assert.equal(runner.calls.length, 2);
});

test("a second request after success reads the cache file, also after a restart", async () => {
  const dir = fresh();
  const messages = [{ id: "m1", text: "你好" }];
  const one = setup(messages, fakeRunner(), { dir });
  const first = await one.speech("m1");
  assert.equal((await one.speech("m1")).status, 200);
  assert.equal(one.runner.calls.length, 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).length, 1);
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".part")).length, 0);
  // A restart: a new service on the same directory.
  const two = setup(messages, fakeRunner(), { dir });
  const again = await two.speech("m1");
  assert.equal(two.runner.calls.length, 0);
  assert.deepEqual(again, first);
});

test("the cache is not a way around the checks: an id that is not a reply gets no audio from it", async () => {
  const dir = fresh();
  const messages = [{ id: "m1", text: "你好" }];
  const one = setup(messages, fakeRunner(), { dir });
  await one.speech("m1");
  // The same directory, where that id is now an inbound message.
  const two = setup([{ id: "m1", direction: "in", text: "你好" }], fakeRunner(), { dir });
  assert.equal((await two.speech("m1")).status, 404);
});

test("a failed call is 503, caches nothing, is not retried by the server, and a later request asks again", async () => {
  const dir = fresh();
  const runner = fakeRunner({ fail: { exitCode: 2, stderr: "quota 你好 used" } });
  const { speech } = setup([{ id: "m1", text: "你好" }], runner, { dir });
  const reply = await speech("m1");
  assert.equal(reply.status, 503);
  assert.ok(reply.status === 503 && !reply.error.includes("你好"), "the body does not carry the reply's text");
  assert.equal(runner.calls.length, 1, "one failure, no retry");
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await speech("m1")).status, 503);
  assert.equal(runner.calls.length, 2, "the next request is a new call");
});

test("a request during a failing call shares it and is not cached either", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  const runner = fakeRunner({ fail: { exitCode: 1 }, hold });
  const { speech, dir } = setup([{ id: "m1", text: "你好" }], runner);
  const first = speech("m1");
  const second = speech("m1");
  release();
  assert.deepEqual((await Promise.all([first, second])).map((r) => r.status), [503, 503]);
  assert.equal(runner.calls.length, 1);
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test("a timeout, a call that writes no audio and a missing mmx are 503, and only the first two reach mmx", async () => {
  const timed = fakeRunner({ fail: { exitCode: null, killed: "timeout" } });
  assert.equal((await setup([{ id: "m1", text: "你好" }], timed).speech("m1")).status, 503);
  assert.equal(timed.calls.length, 1);
  const empty = fakeRunner({ writes: false });
  const { speech, dir } = setup([{ id: "m1", text: "你好" }], empty);
  assert.equal((await speech("m1")).status, 503);
  assert.deepEqual(fs.readdirSync(dir), []);
  const missing = fakeRunner();
  const reply = await setup([{ id: "m1", text: "你好" }], missing, { bin: path.join(tmp, "no-such-mmx") }).speech("m1");
  assert.equal(reply.status, 503);
  assert.ok(reply.status === 503 && /not set up/.test(reply.error));
  assert.equal(missing.calls.length, 0);
});

test("the cache keeps at most the cap, oldest first", async () => {
  assert.equal(SPEECH_CACHE_FILES, 200);
  const { speech, dir } = setup([1, 2, 3, 4].map((n) => ({ id: `m${n}`, text: `第${n}条` })), fakeRunner(), { maxFiles: 3 });
  for (const n of [1, 2, 3, 4]) await speech(`m${n}`);
  assert.equal(fs.readdirSync(dir).length, 3);
  // m1 was the oldest, so it is synthesized again and m4 is still cached.
  const again = fakeRunner();
  const restarted = createSpeech({ events: logWith([1, 4].map((n) => ({ id: `m${n}`, text: `第${n}条` }))), dir, bin: process.execPath, run: again.run, maxFiles: 3 });
  await restarted("m4");
  assert.equal(again.calls.length, 0);
  await restarted("m1");
  assert.equal(again.calls.length, 1);
});

/** The voice of a call, as it was sent to mmx. */
const voiceOf = (args: string[] | undefined) => args?.[args.indexOf("--voice") + 1];
const [FIRST, SECOND] = [SPEECH_VOICES[0]?.id ?? "", SPEECH_VOICES[1]?.id ?? ""];

test("the offered voices are the fixed ten, each once, the default first and the voice before the default last", () => {
  assert.equal(SPEECH_VOICES.length, 10);
  assert.equal(new Set(SPEECH_VOICES.map((v) => v.id)).size, 10);
  assert.equal(SPEECH_VOICES[0]?.id, SPEECH_VOICE);
  assert.equal(SPEECH_VOICES[9]?.id, "Chinese (Mandarin)_News_Anchor");
  for (const { id, label } of SPEECH_VOICES) assert.ok(id.startsWith("Chinese (Mandarin)_") && label.length > 0, id);
});

test("a reply is read in the voice set at the time of the request, and a reply cached in another voice is not played for it", async () => {
  let voice = FIRST;
  const { speech, runner } = setup([{ id: "m1", text: "你好" }], fakeRunner(), { voice: () => voice });
  const first = await speech("m1");
  assert.equal(voiceOf(runner.calls[0]), FIRST);
  voice = SECOND;
  const second = await speech("m1");
  assert.equal(runner.calls.length, 2, "the old reply is synthesized again in the new voice");
  assert.equal(voiceOf(runner.calls[1]), SECOND);
  assert.notDeepEqual(second, first);
  // Each voice has its file: asking again in either makes no call.
  assert.deepEqual(await speech("m1"), second);
  voice = FIRST;
  assert.deepEqual(await speech("m1"), first);
  assert.equal(runner.calls.length, 2);
});

test("a voice chosen before a restart is read from the cache of that voice", async () => {
  const dir = fresh();
  const messages = [{ id: "m1", text: "你好" }];
  const one = setup(messages, fakeRunner(), { dir, voice: () => SECOND });
  const first = await one.speech("m1");
  const two = setup(messages, fakeRunner(), { dir, voice: () => SECOND });
  assert.deepEqual(await two.speech("m1"), first);
  assert.equal(two.runner.calls.length, 0);
  const other = setup(messages, fakeRunner(), { dir, voice: () => FIRST });
  await other.speech("m1");
  assert.equal(other.runner.calls.length, 1, "another voice is another file");
});

test("requests that interleave with a change of voice: one call per message and voice, each answered in its own voice", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  let voice = FIRST;
  const { speech, runner } = setup([{ id: "m1", text: "你好 hello" }], fakeRunner({ hold }), { voice: () => voice });
  const a1 = speech("m1");
  const a2 = speech("m1");
  voice = SECOND;
  const b1 = speech("m1");
  await new Promise((resolve) => setTimeout(resolve, 20));
  voice = FIRST;
  const a3 = speech("m1");
  voice = SECOND;
  const b2 = speech("m1");
  release();
  const [r1, r2, r3, s1, s2] = await Promise.all([a1, a2, a3, b1, b2]);
  assert.equal(runner.calls.length, 2, "one call per voice");
  assert.deepEqual(runner.calls.map(voiceOf).sort(), [FIRST, SECOND].sort());
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, r3);
  assert.deepEqual(s1, s2);
  assert.notDeepEqual(r1, s1);
  const audioOf = (v: string) => `ID3 audio ${runner.calls.findIndex((args) => voiceOf(args) === v) + 1}`;
  assert.deepEqual(r1.status === 200 && r1.audio, Buffer.from(audioOf(FIRST)));
  assert.deepEqual(s1.status === 200 && s1.audio, Buffer.from(audioOf(SECOND)));
});

test("a failed call in one voice is not cached and does not fail the other voice, and is not retried by the server", async () => {
  let voice = FIRST;
  const failing = fakeRunner({ fail: { exitCode: 1, stderr: "boom" } });
  const { speech, runner, dir } = setup([{ id: "m1", text: "你好" }], failing, { voice: () => voice });
  assert.equal((await speech("m1")).status, 503);
  assert.equal(runner.calls.length, 1, "not retried");
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).length, 0, "nothing cached");
  voice = SECOND;
  assert.equal((await speech("m1")).status, 503);
  assert.equal(runner.calls.length, 2, "the other voice is asked on its own");
});

test("the cap on cached files counts every voice's files together, oldest first", async () => {
  let voice = FIRST;
  const { speech, dir } = setup([{ id: "m1", text: "一" }, { id: "m2", text: "二" }], fakeRunner(), { maxFiles: 3, voice: () => voice });
  await speech("m1");
  voice = SECOND;
  await speech("m1");
  voice = FIRST;
  await speech("m2");
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).length, 3);
  voice = SECOND;
  await speech("m2");
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".mp3")).length, 3, "the oldest file went");
});
