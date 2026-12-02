import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { JobCallbacks } from "../executor.ts";
import { JobManager } from "../jobs.ts";
import type { Exit } from "../protocol.ts";
import { SystemdExecutor } from "./executor.ts";
import { LineSplitter, MAX_JOB_LINE_BYTES, encode, parseToHost } from "./frames.ts";
import type { FromHost, ToHost } from "./frames.ts";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sd-exec-")));
const work = path.join(root, "work");
fs.mkdirSync(path.join(work, "sub"), { recursive: true });
const outside = path.join(root, "outside");
fs.mkdirSync(outside);
after(() => fs.rmSync(root, { recursive: true, force: true }));

let counter = 0;

/** A fake job host: a Unix socket whose connections are handed to `onConnection` with the frames the executor sends. */
class FakeHost {
  readonly path = path.join(root, `host-${(counter += 1)}.sock`);
  readonly received: ToHost[] = [];
  readonly sockets: net.Socket[] = [];
  private readonly server: net.Server;

  constructor(onFrame: (frame: ToHost, socket: net.Socket) => void = () => {}, onConnect: (socket: net.Socket) => void = () => {}) {
    this.server = net.createServer((socket) => {
      this.sockets.push(socket);
      const lines = new LineSplitter(MAX_JOB_LINE_BYTES);
      socket.on("error", () => {});
      socket.on("data", (chunk: Buffer) => {
        for (const piece of lines.push(chunk)) {
          const frame = "line" in piece ? parseToHost(piece.line) : undefined;
          if (!frame) continue;
          this.received.push(frame);
          onFrame(frame, socket);
        }
      });
      onConnect(socket);
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(this.path, resolve));
    return this;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

function send(socket: net.Socket, ...frames: FromHost[]): void {
  for (const frame of frames) socket.write(encode(frame));
}

interface Collected {
  out: string[];
  err: string[];
  exits: { code: number | null; signal: string | null }[];
  /** Resolves with the first exit. */
  done: Promise<{ code: number | null; signal: string | null }>;
  callbacks: JobCallbacks;
}

function collect(): Collected {
  const c: Collected = { out: [], err: [], exits: [], done: undefined as never, callbacks: undefined as never };
  c.done = new Promise((resolve) => {
    c.callbacks = {
      output: (stream, data) => (stream === "stdout" ? c.out : c.err).push(data.toString()),
      exit: (result) => {
        c.exits.push(result);
        resolve(result);
      },
    };
  });
  return c;
}

const executorFor = (host: FakeHost, over: { stopWaitMs?: number } = {}) => new SystemdExecutor({ workRoot: work, sockets: { observe: host.path }, ...over });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a job is sent with its argv, resolved directory, home and stdin, and what the host reports comes back in order", async () => {
  const host = await new FakeHost((frame, socket) => {
    if (frame.type === "job") send(socket, { type: "started" }, { type: "out", stream: "stdout", data: Buffer.from("one ") }, { type: "out", stream: "stderr", data: Buffer.from("warn") }, { type: "out", stream: "stdout", data: Buffer.from("two") }, { type: "exit", code: 3, signal: null });
  }).listen();
  try {
    const c = collect();
    executorFor(host).start({ profile: "observe", argv: ["cat", "a b"], cwd: "sub", stdin: Buffer.from("input") }, c.callbacks);
    assert.deepEqual(await c.done, { code: 3, signal: null });
    assert.deepEqual(c.out, ["one ", "two"]);
    assert.deepEqual(c.err, ["warn"]);
    assert.deepEqual(host.received, [{ type: "job", argv: ["cat", "a b"], cwd: path.join(work, "sub"), home: work, stdin: Buffer.from("input") }]);
  } finally {
    await host.close();
  }
});

test("enforces lists the profiles whose socket exists, read at each use", async () => {
  const host = new FakeHost();
  const executor = executorFor(host);
  assert.deepEqual(executor.enforces, []);
  await host.listen();
  try {
    assert.deepEqual(executor.enforces, ["observe"]);
  } finally {
    await host.close();
  }
  fs.rmSync(host.path, { force: true });
  assert.deepEqual(executor.enforces, []);
});

test("through the job manager, a job with no socket is refused by the runner and one under a profile with no unit is too", async () => {
  const host = new FakeHost();
  const executor = executorFor(host);
  const exits: Exit[] = [];
  const err: string[] = [];
  const manager = new JobManager(executor, { output: (_id, _s, data) => (err.push(data.toString()), true), exit: (e) => exits.push(e) }, () => {});
  const exec = { type: "exec" as const, timeoutMs: 1000, outputCapBytes: 1000, argv: ["true"] };
  manager.exec({ ...exec, jobId: "a", profile: "observe" });
  manager.exec({ ...exec, jobId: "b", profile: "operate" });
  await pause(20);
  assert.deepEqual(exits.map((e) => [e.jobId, e.code]), [["a", 126], ["b", 126]]);
  assert.match(err.join(""), /observe profile is not enforced/);
  assert.match(err.join(""), /operate profile is not enforced/);
});

test("a directory outside the work root, a missing socket and a program-less job are 126 with one line, and nothing throws", async () => {
  const host = new FakeHost();
  const executor = executorFor(host);
  const cases = [
    { spec: { profile: "observe", argv: ["true"], cwd: outside } as const, line: /outside the work root/ },
    { spec: { profile: "observe", argv: ["true"], cwd: "nowhere" } as const, line: /does not exist/ },
    { spec: { profile: "observe", argv: [] } as const, line: /no program/ },
    { spec: { profile: "observe", argv: ["true"] } as const, line: /not started: the job socket failed \(ENOENT\)/ },
    { spec: { profile: "operate", argv: ["true"] } as const, line: /no job socket for the operate profile/ },
  ];
  for (const { spec, line } of cases) {
    const c = collect();
    executor.start({ ...spec, argv: [...spec.argv] }, c.callbacks);
    assert.deepEqual(await c.done, { code: 126, signal: null });
    assert.match(c.err.join(""), line);
    assert.equal(c.exits.length, 1);
  }
});

test("a connection the socket closes at once is 126; one that ends after the host started without an exit is SIGKILL, never success", async () => {
  const refusing = await new FakeHost(() => {}, (socket) => socket.destroy()).listen();
  const dying = await new FakeHost((frame, socket) => {
    if (frame.type === "job") {
      send(socket, { type: "started" }, { type: "out", stream: "stdout", data: Buffer.from("partial") });
      setTimeout(() => socket.destroy(), 10);
    }
  }).listen();
  try {
    const refused = collect();
    executorFor(refusing).start({ profile: "observe", argv: ["true"] }, refused.callbacks);
    assert.deepEqual(await refused.done, { code: 126, signal: null });
    assert.match(refused.err.join(""), /not started/);

    const lost = collect();
    executorFor(dying).start({ profile: "observe", argv: ["true"] }, lost.callbacks);
    assert.deepEqual(await lost.done, { code: null, signal: "SIGKILL" });
    assert.deepEqual(lost.out, ["partial"]);
    assert.match(lost.err.join(""), /ended without reporting an exit/);
  } finally {
    await refusing.close();
    await dying.close();
  }
});

test("a malformed, oversized or unknown frame from the host ends the job as SIGKILL and hangs up on the host", async () => {
  for (const garbage of ["not json\n", `${JSON.stringify({ type: "mystery" })}\n`, `${"x".repeat(300 * 1024)}\n`]) {
    let hungUp = false;
    const host = await new FakeHost(
      (frame, socket) => {
        if (frame.type === "job") {
          socket.on("close", () => (hungUp = true));
          send(socket, { type: "started" });
          socket.write(garbage);
        }
      },
    ).listen();
    try {
      const c = collect();
      executorFor(host).start({ profile: "observe", argv: ["true"] }, c.callbacks);
      assert.deepEqual(await c.done, { code: null, signal: "SIGKILL" });
      assert.match(c.err.join(""), /not a frame/);
      await pause(20);
      assert.ok(hungUp);
    } finally {
      await host.close();
    }
  }
});

test("a partial frame is joined, and output after the exit is never delivered", async () => {
  const host = await new FakeHost((frame, socket) => {
    if (frame.type !== "job") return;
    const out = encode({ type: "out", stream: "stdout", data: Buffer.from("whole") }).toString();
    socket.write(out.slice(0, 10));
    setTimeout(() => {
      socket.write(out.slice(10));
      // The exit, then more of everything in the same write: none of it counts.
      socket.write(Buffer.concat([encode({ type: "exit", code: 0, signal: null }), encode({ type: "out", stream: "stdout", data: Buffer.from("late") }), encode({ type: "exit", code: 9, signal: null })]));
    }, 10);
  }).listen();
  try {
    const c = collect();
    executorFor(host).start({ profile: "observe", argv: ["true"] }, c.callbacks);
    assert.deepEqual(await c.done, { code: 0, signal: null });
    await pause(30);
    assert.deepEqual(c.out, ["whole"]);
    assert.equal(c.exits.length, 1);
  } finally {
    await host.close();
  }
});

test("stop sends one stop frame, however often it is called, and the host's exit follows", async () => {
  const host = await new FakeHost((frame, socket) => {
    if (frame.type === "job") send(socket, { type: "started" });
    if (frame.type === "stop") send(socket, { type: "exit", code: null, signal: "SIGTERM" });
  }).listen();
  try {
    const c = collect();
    const running = executorFor(host).start({ profile: "observe", argv: ["sleep", "9"] }, c.callbacks);
    running.stop();
    running.stop();
    assert.deepEqual(await c.done, { code: null, signal: "SIGTERM" });
    running.stop();
    assert.deepEqual(host.received.map((f) => f.type), ["job", "stop"]);
  } finally {
    await host.close();
  }
});

test("a host that does not answer a stop is cut off after the wait, and the job is reported ended as SIGKILL", async () => {
  let closedByUs = false;
  const host = await new FakeHost((frame, socket) => {
    if (frame.type === "job") {
      socket.on("close", () => (closedByUs = true));
      send(socket, { type: "started" });
    }
  }).listen();
  try {
    const c = collect();
    const running = executorFor(host, { stopWaitMs: 50 }).start({ profile: "observe", argv: ["sleep", "9"] }, c.callbacks);
    running.stop();
    assert.deepEqual(await c.done, { code: null, signal: "SIGKILL" });
    await pause(20);
    assert.ok(closedByUs);
  } finally {
    await host.close();
  }
});

test("the connection is kept open until the exit: the executor never half-closes", async () => {
  let ended = false;
  const host = await new FakeHost((frame, socket) => {
    if (frame.type !== "job") return;
    socket.on("end", () => (ended = true));
    send(socket, { type: "started" });
    setTimeout(() => send(socket, { type: "exit", code: 0, signal: null }), 60);
  }).listen();
  try {
    const c = collect();
    executorFor(host).start({ profile: "observe", argv: ["true"] }, c.callbacks);
    await pause(40);
    assert.equal(ended, false);
    assert.deepEqual(await c.done, { code: 0, signal: null });
  } finally {
    await host.close();
  }
});
