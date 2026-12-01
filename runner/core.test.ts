import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { Runner } from "./core.ts";
import type { RunnerOptions } from "./core.ts";
import type { Executor, JobCallbacks, JobSpec } from "./executor.ts";
import { MAX_RESULTS_BYTES } from "./protocol.ts";
import type { Batch } from "./protocol.ts";
import { StandIn, makeConfig } from "./standin.ts";
import type { Answer } from "./standin.ts";

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-core-")));
after(() => fs.rmSync(work, { recursive: true, force: true }));

/** An executor that runs nothing: a test says what each job prints and when it ends. */
class FakeExecutor implements Executor {
  readonly enforces = ["observe", "operate"] as const;
  readonly jobs: { spec: JobSpec; cb: JobCallbacks; stopped: boolean }[] = [];
  start(spec: JobSpec, cb: JobCallbacks) {
    const job = { spec, cb, stopped: false };
    this.jobs.push(job);
    return {
      stop: () => {
        job.stopped = true;
      },
    };
  }
  get last() {
    return this.jobs[this.jobs.length - 1] as (typeof this.jobs)[number];
  }
}

interface Rig {
  standin: StandIn;
  runner: Runner;
  fake: FakeExecutor;
  logs: string[];
}

const rigs: Rig[] = [];
after(async () => {
  for (const rig of rigs) {
    await rig.runner.stop();
    await rig.standin.close();
  }
});

async function rig(opts: { standin?: ConstructorParameters<typeof StandIn>[0]; runner?: Partial<RunnerOptions>; config?: Parameters<typeof makeConfig>[2]; fake?: boolean } = {}): Promise<Rig> {
  const standin = await new StandIn(opts.standin).start();
  const fake = new FakeExecutor();
  const logs: string[] = [];
  const runner = new Runner({
    config: makeConfig(standin.url, work, opts.config),
    ...(opts.fake === false ? {} : { executor: fake }),
    log: (line) => logs.push(line),
    backoffBaseMs: 20,
    killGraceMs: 300,
    ...opts.runner,
  });
  const made = { standin, runner, fake, logs };
  rigs.push(made);
  runner.start();
  await standin.waitFor(() => standin.streamsOpened >= 1 && standin.applied.length >= 1, "the first report");
  return made;
}

function bodies(standin: StandIn): Batch[] {
  return standin.posts.map((p) => p.body as Batch);
}

test("a job's exit code and streamed output reach the stand-in, behind a report, with the device and Access credentials", async () => {
  const { standin } = await rig({ fake: false, config: { unenforcedProfiles: true } });
  assert.deepEqual(standin.applied[0]?.events, [{ type: "report", jobIds: [] }]);
  assert.equal(standin.applied[0]?.seq, 1);
  standin.exec("j1", ["sh", "-c", "echo hi; echo err >&2; exit 3"]);
  await standin.waitFor(() => standin.exitOf("j1") !== undefined, "the exit");
  assert.equal(standin.exitOf("j1")?.code, 3);
  assert.equal(standin.exitOf("j1")?.stoppedBy, null);
  assert.equal(standin.output("j1"), "hi\n");
  assert.equal(standin.output("j1", "stderr"), "err\n");
  // Every request carried the credentials; the stand-in answers 401 to one that does not.
  assert.ok(standin.headers.length >= 3);
  const bare = await fetch(`${standin.url}/api/runner/stream`);
  assert.equal(bare.status, 401);
  // Sequence numbers grow by one from 1.
  assert.deepEqual(standin.applied.map((b) => b.seq), standin.applied.map((_, i) => i + 1));
  assert.equal(new Set(standin.applied.map((b) => b.bootId)).size, 1);
});

test("a dropped stream mid-job: output queues, and after the reconnect the report comes first, the output in order and nothing twice", async () => {
  const { standin, fake } = await rig();
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  const job = fake.last;
  job.cb.output("stdout", Buffer.from("one "));
  await standin.waitFor(() => standin.output("j1") === "one ", "the first output");

  standin.dropStream();
  await standin.waitFor(() => standin.streamsOpened === 2, "the second stream");
  // The first batch after the reconnect: the report of the job that is still live, first.
  await standin.waitFor(() => standin.applied.some((b) => b.events[0]?.type === "report" && b.seq > 1), "the report");
  job.cb.output("stdout", Buffer.from("two "));
  job.cb.output("stdout", Buffer.from("three"));
  job.cb.exit({ code: 0, signal: null });
  await standin.waitFor(() => standin.exitOf("j1") !== undefined, "the exit");
  assert.equal(standin.output("j1"), "one two three");
  const second = standin.applied.find((b) => b.seq > 1 && b.events[0]?.type === "report");
  assert.deepEqual(second?.events[0], { type: "report", jobIds: ["j1"] });
  assert.deepEqual(standin.applied.map((b) => b.seq), standin.applied.map((_, i) => i + 1));
});

test("output produced while the stream is down is held and delivered after it comes back", async () => {
  const { standin, fake, runner } = await rig({ standin: { greet: true } });
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  const job = fake.last;
  // The stand-in stops greeting, so the runner stays offline once the stream is cut.
  standin.greet = false;
  standin.dropStream();
  await standin.waitFor(() => standin.streamsOpened === 2, "the second stream");
  const before = standin.posts.length;
  job.cb.output("stdout", Buffer.from("while down "));
  job.cb.output("stdout", Buffer.from("and more"));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(standin.posts.length, before, "nothing was posted without a stream");
  assert.equal(standin.output("j1"), "");
  standin.dropStream();
  standin.greet = true;
  await standin.waitFor(() => standin.streamsOpened >= 3, "a stream with a greeting");
  job.cb.exit({ code: 0, signal: null });
  await standin.waitFor(() => standin.exitOf("j1") !== undefined, "the exit");
  assert.equal(standin.output("j1"), "while down and more");
  void runner;
});

test("an answer lost on the way: the batch is repeated, answered duplicate, and applied once", async () => {
  const { standin, fake } = await rig();
  standin.loseAcks = 1;
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  fake.last.cb.output("stdout", Buffer.from("once"));
  await standin.waitFor(() => standin.posts.length >= 3, "the repeat");
  fake.last.cb.exit({ code: 0, signal: null });
  await standin.waitFor(() => standin.exitOf("j1") !== undefined, "the exit");
  assert.equal(standin.output("j1"), "once");
  const seqs = bodies(standin).map((b) => b.seq);
  assert.equal(seqs.filter((s, i) => seqs.indexOf(s) !== i).length, 1, "one batch was posted twice");
  assert.ok(standin.posts.some((p) => p.status === 503));
  assert.ok(standin.posts.some((p) => (p.json as { duplicate?: boolean })?.duplicate === true), "Alfred answered the repeat as a duplicate");
  assert.equal(standin.events.filter((e) => e.type === "output").length, 1, "the output was applied once");
});

test("a failed post is repeated until it is acknowledged", async () => {
  const { standin, fake } = await rig();
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  standin.failPosts = true;
  fake.last.cb.output("stdout", Buffer.from("later"));
  await standin.waitFor(() => standin.posts.length >= 4, "some failed posts");
  standin.failPosts = false;
  await standin.waitFor(() => standin.output("j1") === "later", "the output");
  const failed = bodies(standin).filter((_, i) => standin.posts[i]?.status === 503);
  assert.ok(failed.length >= 2);
  assert.equal(new Set(failed.map((b) => JSON.stringify(b))).size, 1, "the same batch every time");
});

test("the outage bound: past it output is dropped, the exit says truncated, and the exit arrives", async () => {
  const { standin, fake } = await rig({ config: { outageQueueBytes: 100 } });
  standin.exec("big", ["x"]);
  standin.exec("small", ["y"]);
  await standin.waitFor(() => fake.jobs.length === 2, "the jobs");
  const [big, small] = fake.jobs as [(typeof fake.jobs)[number], (typeof fake.jobs)[number]];
  standin.failPosts = true;
  big.cb.output("stdout", Buffer.from("a".repeat(60)));
  big.cb.output("stdout", Buffer.from("b".repeat(60)));
  big.cb.output("stdout", Buffer.from("c".repeat(10)));
  small.cb.output("stdout", Buffer.from("d".repeat(10)));
  small.cb.exit({ code: 0, signal: null });
  big.cb.output("stdout", Buffer.from("e".repeat(5)));
  big.cb.exit({ code: 0, signal: null });
  await new Promise((r) => setTimeout(r, 100));
  standin.failPosts = false;
  await standin.waitFor(() => standin.exitOf("big") !== undefined && standin.exitOf("small") !== undefined, "both exits");
  // 100 bytes in all fit: 60 of big, 40 of its second chunk; nothing of big after that, so no hole; small's 10 do not.
  assert.equal(standin.output("big"), "a".repeat(60) + "b".repeat(40));
  assert.equal(standin.exitOf("big")?.truncated, true);
  assert.equal(standin.output("small"), "");
  assert.equal(standin.exitOf("small")?.truncated, true);
  assert.equal(standin.exitOf("small")?.code, 0);
});

test("a 409 is followed to expectedSeq, and one that repeats starts a new boot id", async () => {
  const { standin, fake } = await rig();
  const first = bodies(standin)[0] as Batch;
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  // Alfred acknowledges batch 2 without having applied it: the runner's next batch, 3, skips ahead of what Alfred holds.
  standin.answers = [{ status: 200, json: { ack: 2 } }];
  fake.last.cb.output("stdout", Buffer.from("lost"));
  await standin.waitFor(() => standin.posts.length >= 2, "the acknowledged batch");
  fake.last.cb.output("stdout", Buffer.from("follow"));
  await standin.waitFor(() => standin.output("j1") === "follow", "the output after the 409");
  const refused = standin.posts.find((p) => p.status === 409);
  assert.ok(refused, "a 409 was answered");
  assert.equal((refused?.body as Batch).seq, 3);
  assert.deepEqual(refused?.json, { error: "gap", expectedSeq: 2 });
  const renumbered = standin.applied.at(-1) as Batch;
  assert.equal(renumbered.seq, 2, "the batch went again under the number Alfred expects");
  assert.equal(renumbered.bootId, first.bootId);
  fake.last.cb.output("stdout", Buffer.from("+more"));
  await standin.waitFor(() => standin.output("j1") === "follow+more", "the next batch");
  assert.equal(standin.applied.at(-1)?.seq, 3, "the numbers go on from there");

  // An answer that names the number the batch already has: the runner begins again under a new boot id.
  standin.answers = [{ status: 409, json: { error: "again", expectedSeq: 4 } }];
  fake.last.cb.output("stdout", Buffer.from("!"));
  await standin.waitFor(() => standin.output("j1") === "follow+more!", "the output after the second 409");
  const last = standin.applied.at(-1) as Batch;
  assert.notEqual(last.bootId, first.bootId, "a new boot id");
  assert.equal(last.seq, 1);
});

test("a stream silent for three keep-alive intervals is dropped and dialled again", async () => {
  const { standin, logs } = await rig({ standin: { keepAliveMs: 80 } });
  assert.equal(standin.streamsOpened, 1);
  const started = Date.now();
  await standin.waitFor(() => standin.streamsOpened >= 2, "a second stream", 5000);
  assert.ok(Date.now() - started >= 200, "not before three intervals had passed");
  assert.ok(logs.some((l) => l.includes("treating the stream as dead")));
  // The new stream got its own report.
  await standin.waitFor(() => standin.applied.filter((b) => b.events[0]?.type === "report").length >= 2, "a report after the reconnect");
});

test("a line that does not parse is logged and skipped, and the stream goes on", async () => {
  const { standin, fake, logs } = await rig();
  standin.send("this is not json");
  standin.send({ type: "restart" });
  standin.send({ type: "exec", jobId: "bad id", argv: [], timeoutMs: 1, outputCapBytes: 1 });
  standin.send("");
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => fake.jobs.length === 1, "the job after the bad lines");
  assert.equal(standin.streamsOpened, 1, "the stream stayed up");
  assert.equal(logs.filter((l) => l.includes("ignored")).length, 3);
  assert.ok(!logs.some((l) => l.includes("not valid") && l.includes("this is not json")), "the line itself is not echoed");
});

test("a duplicate exec and a cancel for no job are ignored through the stream", async () => {
  const { standin, fake, logs } = await rig();
  standin.send({ type: "cancel", jobId: "nobody" });
  standin.exec("j1", ["x"]);
  standin.exec("j1", ["x"]);
  await standin.waitFor(() => logs.some((l) => l.includes("already running")), "the log of the duplicate");
  assert.equal(fake.jobs.length, 1);
  standin.send({ type: "cancel", jobId: "j1" });
  await standin.waitFor(() => fake.last.stopped, "the stop");
});

test("a timeout, cancel or cap reaches the exit as its stoppedBy, through the stream", async () => {
  const { standin } = await rig({ fake: false, config: { unenforcedProfiles: true } });
  standin.exec("t", ["sleep", "30"], { timeoutMs: 300 });
  standin.exec("c", ["sleep", "30"]);
  standin.exec("o", ["sh", "-c", "yes"], { outputCapBytes: 2000 });
  await standin.waitFor(() => standin.exitOf("t") !== undefined && standin.exitOf("o") !== undefined, "timeout and cap exits");
  standin.send({ type: "cancel", jobId: "c" });
  await standin.waitFor(() => standin.exitOf("c") !== undefined, "the cancel exit");
  assert.equal(standin.exitOf("t")?.stoppedBy, "timeout");
  assert.equal(standin.exitOf("c")?.stoppedBy, "cancel");
  assert.equal(standin.exitOf("o")?.stoppedBy, "output-cap");
  assert.equal(standin.exitOf("o")?.truncated, true);
  assert.ok(standin.output("o").length <= 2000);
});

test("a large output is split into batches under the body and event limits, and arrives whole", async () => {
  const { standin, fake } = await rig();
  standin.exec("j1", ["x"], { outputCapBytes: 4 * 1024 * 1024 });
  await standin.waitFor(() => fake.jobs.length === 1, "the job");
  const total = 3 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, "z");
  for (let sent = 0; sent < total; sent += chunk.length) fake.last.cb.output("stdout", chunk);
  fake.last.cb.exit({ code: 0, signal: null });
  await standin.waitFor(() => standin.exitOf("j1") !== undefined, "the exit", 20_000);
  assert.equal(standin.output("j1").length, total);
  for (const p of standin.posts) {
    assert.ok(Buffer.byteLength(JSON.stringify(p.body)) < MAX_RESULTS_BYTES, "under the body limit");
    assert.ok((p.body as Batch).events.length <= 1000);
  }
  assert.ok(standin.applied.length > 3, "split over several batches");
});
