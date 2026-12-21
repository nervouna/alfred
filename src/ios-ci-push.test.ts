import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { drivePush, validatorStartup } from "../scripts/ios-ci/driver.ts";
import { output, start } from "../scripts/ios-ci/process.ts";
import { dispatchTest } from "../scripts/ios-ci/slot.ts";
import type { TestResult } from "../scripts/ios-ci/results.ts";

const foreground = "AlfredUITests/PushUITests/testNotificationsFollowTheForegroundRuleAndATapOpensTheChatAtItsMessage";
const question = "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = (name: string) => writeFileSync(join(dir, name), "", { flag: "wx" });
  const has = (name: string) => existsSync(join(dir, name));
  const exits: number[] = [];
  writeFileSync(join(dir, "payload.json"), "{}");
  marker("ready-1");
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(10_000)]);
  const events: string[] = [];
  const failures: unknown[] = [];
  const host = {
    uid: process.getuid!(),
    active: true,
    failed(failure: unknown) { failures.push(failure); },
    async verify() {
      events.push("verify");
      await setTimeout(5, undefined, { signal });
    },
    async send(file: string) {
      assert.equal(file, join(dir, "payload.json"));
      events.push("send");
      await setTimeout(5, undefined, { signal });
      assert.equal(has("sent-" + (exits.length + 1)), false);
      return 0;
    },
    async execute(argv: string[]) {
      assert.deepEqual(argv.slice(0, 4), ["/usr/bin/python3", "-I", "-S", "-c"]);
      assert.equal(argv.includes("{}"), false);
      const result = await output(argv, { cwd: "/", env: {}, signal, timeout: 2000 });
      const last = argv.at(-1)!;
      if (last.startsWith("sent-")) {
        assert.equal(lstatSync(join(dir, last)).mode & 0o777, 0o600);
        assert.equal(last, "sent-" + exits.length);
        assert.equal(exits.at(-1), 0);
        events.push(last);
        host.advance();
      }
      return result;
    },
    advance() { marker("done"); },
  };
  const drive = (selector = question) => drivePush(selector, dir, exits, host.send, () => host.active, signal, 1, host);
  return { dir, marker, has, exits, events, host, drive, cancel, failures };
}

test("the first unconfirmed push step survives cancellation, early exit and a host stop", async t => {
  for (const [phase, cause, running] of [
    ["markers", "invalid", true],
    ["session", "invalid", true],
    ["payload", "exit", true],
    ["payload", "timeout", true],
    ["send", "exit", true],
    ["acknowledge", "cancelled", true],
    ["completion", "test-exit", false],
  ] as const) {
    const { host, drive, marker, cancel, exits, failures } = setup(t);
    if (phase === "markers") marker("sent-1");
    if (phase === "session") host.verify = async () => { throw new Error("private"); };
    if (phase === "payload") {
      host.execute = () => output(["/bin/sh", "-c", cause === "timeout" ? "exec sleep 5" : "exit 124"],
        { cwd: "/", env: {}, timeout: cause === "timeout" ? 50 : 2000 });
    }
    if (phase === "send") host.send = async () => 65;
    if (phase === "acknowledge") host.send = async () => {
      cancel.abort();
      return 0;
    };
    if (phase === "completion") host.advance = () => { host.active = false; };
    await assert.rejects(drive());
    assert.equal(failures.length, 1);
    assert.partialDeepStrictEqual(failures[0], { phase, cause, running });
    if (phase === "payload") assert.partialDeepStrictEqual(failures[0], { exit: 124 });
    assert.doesNotMatch(JSON.stringify(failures), /private|payload\.json|sleep/);
    const expected = ["acknowledge", "completion"].includes(phase) ? [0] : [];
    assert.deepEqual(exits, phase === "send" ? [65] : expected);
  }
});

test("a successful startup never consumes a marker or replaces a real payload check", async t => {
  for (const cause of ["exit", "timeout"]) {
    const { host, drive, dir, has, exits, failures, events } = setup(t);
    const startup = validatorStartup();
    const opts = { cwd: "/", env: {}, timeout: 2000, raw: true };
    assert.equal(await output(startup, opts), "ready");
    assert.equal(has("ready-1"), true);
    assert.equal(has("sent-1"), false);
    assert.deepEqual(exits, []);
    writeFileSync(join(dir, "payload.json"), "invalid");
    host.execute = async argv => {
      assert.deepEqual(argv.slice(0, 4), startup.slice(0, 4));
      assert.equal(argv.at(-1), "verify");
      if (cause === "timeout") return output(["/bin/sleep", "5"], { ...opts, timeout: 50 });
      return output(argv, opts);
    };
    await assert.rejects(drive(), /Command failed/);
    assert.deepEqual(events, ["verify"]);
    assert.deepEqual(exits, []);
    assert.equal(has("sent-1"), false);
    assert.partialDeepStrictEqual(failures[0], { phase: "payload", cause, running: true });
  }
});

test("a cancelled helper cannot publish a send or a successful acknowledgement", async t => {
  const { host, drive, cancel, failures, exits, has } = setup(t);
  host.execute = () => {
    const pending = output(["/bin/sleep", "5"], { cwd: "/", env: {}, timeout: 2000, signal: cancel.signal });
    cancel.abort();
    return pending;
  };
  await assert.rejects(drive());
  assert.deepEqual(exits, []);
  assert.equal(has("sent-1"), false);
  assert.partialDeepStrictEqual(failures[0], { phase: "payload", cause: "cancelled", exit: 143 });
});

test("a send preserves its first exit, timeout or cancellation when the test is stopped", async t => {
  for (const cause of ["exit", "timeout", "cancelled"]) {
    const { host, dir, exits, events, cancel, failures, has } = setup(t);
    const exit = cause === "cancelled" ? 143 : 124;
    const send = async (file: string, onTimeout: () => void) => {
      await host.send(file);
      const command = cause === "exit" ? ["/bin/sh", "-c", "exit 124"] : ["/bin/sleep", "5"];
      const child = start(command, {
        cwd: "/", env: {}, signal: cancel.signal, timeout: cause === "timeout" ? 50 : 2000, onTimeout,
      });
      if (cause === "cancelled") cancel.abort();
      return child.finished;
    };
    await assert.rejects(async () => {
      try {
        await drivePush(question, dir, exits, send, () => host.active, cancel.signal, 1, host);
      } finally {
        host.active = false;
        cancel.abort();
      }
    }, /Push failed/);
    assert.deepEqual(events, ["verify", "send"]);
    assert.deepEqual(exits, [exit]);
    assert.equal(has("sent-1"), false);
    assert.equal(failures.length, 1);
    assert.partialDeepStrictEqual(failures[0], { phase: "send", cause, exit, running: true });
  }
});

test("an unexpected helper response never confirms validation or delivery", async t => {
  for (const action of ["verify", "sent-1"]) {
    const { host, drive, failures, exits, has } = setup(t);
    const execute = host.execute;
    host.execute = async argv => argv.at(-1) === action ? "private" : execute(argv);
    await assert.rejects(drive());
    assert.deepEqual(exits, action === "verify" ? [] : [0]);
    assert.equal(has("sent-1"), false);
    assert.partialDeepStrictEqual(failures[0], { phase: action === "verify" ? "payload" : "acknowledge", cause: "invalid" });
    assert.doesNotMatch(JSON.stringify(failures), /private/);
  }
});

test("a stale acknowledgement blocks the first delivery", async t => {
  const { dir, marker, exits } = setup(t);
  marker("sent-1");
  await assert.rejects(drivePush(question, dir, exits, async () => {
    marker("done");
    return 0;
  }, () => true, AbortSignal.timeout(2000), 1));
  assert.deepEqual(exits, []);
});

test("a missing ready marker cannot complete a five-send history", async t => {
  const { dir, marker, exits } = setup(t);
  await assert.rejects(drivePush(foreground, dir, exits, async () => {
    if (exits.length < 4) marker("ready-" + (exits.length + 2));
    else {
      rmSync(join(dir, "ready-5"));
      marker("done");
    }
    return 0;
  }, () => true, AbortSignal.timeout(2000), 1));
  assert.deepEqual(exits, [0, 0, 0, 0, 0]);
});

test("the UI can advance as soon as each verified delivery is acknowledged", async t => {
  for (const count of [5, 1, 4]) {
    const { drive, host, events, exits, marker } = setup(t);
    host.advance = () => marker(exits.length === count ? "done" : "ready-" + (exits.length + 1));
    await drive(count === 5 ? foreground : question);
    assert.deepEqual(exits, Array(count).fill(0));
    const expected = [];
    for (let n = 1; n <= count; n++) expected.push("verify", "send", "sent-" + n);
    assert.deepEqual(events, expected);
  }
});

test("four acknowledgements still block the next group when XCTest succeeds", async t => {
  const { drive, host, marker, exits } = setup(t);
  const row: TestResult = {
    selector: foreground, exit: 0, done: false, serviceExit: 0, elapsedMs: 0, mediaExit: null,
    pushes: exits, bundle: null, locations: [],
  };
  host.advance = () => marker(exits.length === 4 ? "done" : "ready-" + (exits.length + 1));
  await assert.rejects(dispatchTest(row, async () => {
    await drive(foreground);
    row.done = true;
  }), /Incomplete push/);
  assert.deepEqual(exits, [0, 0, 0, 0]);
  assert.equal(row.done, false);
  assert.equal(row.exit, 0);
});

test("delivery and acknowledgement failures keep the original exit and never retry", async t => {
  for (const code of [65, 0]) {
    const { host, drive, has, events, exits } = setup(t);
    const execute = host.execute;
    host.execute = async argv => {
      if (argv.at(-1) === "sent-1") throw new Error("Acknowledgement failed");
      return execute(argv);
    };
    const send = host.send;
    host.send = async file => {
      await send(file);
      return code;
    };
    await assert.rejects(drive(), code ? /Push failed/ : /Acknowledgement failed/);
    assert.deepEqual(exits, [code]);
    assert.deepEqual(events, ["verify", "send"]);
    assert.equal(has("sent-1"), false);
  }
});

test("premature markers during verification or delivery block the handoff", async t => {
  for (const name of ["ready-2", "done", "sent-1"]) {
    for (const stage of ["verify", "send"]) {
      const { drive, host, marker, exits, events } = setup(t);
      if (stage === "verify") host.verify = async () => marker(name);
      else host.send = async () => {
        marker(name);
        return 0;
      };
      await assert.rejects(drive());
      assert.deepEqual(exits, stage === "verify" ? [] : [0]);
      assert.equal(events.includes("sent-1"), false);
    }
  }
});

test("replacement, missing or linked markers cannot finish an acknowledged history", async t => {
  for (const change of ["replace", "missing", "link"]) {
    const { drive, host, marker, dir, exits } = setup(t);
    host.advance = () => {
      const sent = join(dir, "sent-1");
      renameSync(sent, join(dir, "old"));
      if (change === "replace") marker("sent-1");
      if (change === "link") symlinkSync("old", sent);
      marker("done");
    };
    await assert.rejects(drive());
    assert.deepEqual(exits, [0]);
  }
});

test("a different owner or linked destination cannot receive an acknowledgement", async t => {
  const wrong = setup(t);
  wrong.host.uid++;
  await assert.rejects(wrong.drive(), /Invalid push directory/);
  assert.deepEqual(wrong.events, []);

  const { host, drive, dir, exits, has } = setup(t);
  const execute = host.execute;
  host.execute = async argv => {
    if (argv.at(-1) === "sent-1") symlinkSync("target", join(dir, "sent-1"));
    return execute(argv);
  };
  await assert.rejects(drive(), /Command failed/);
  assert.equal(has("target"), false);
  assert.deepEqual(exits, [0]);
});

test("validation keeps malformed payloads out of the command line and diagnostics", async t => {
  const { dir, host, drive, exits, has } = setup(t);
  const synthetic = "synthetic-invalid-payload";
  writeFileSync(join(dir, "payload.json"), synthetic);
  const execute = host.execute;
  host.execute = async argv => {
    assert.equal(argv.join(" ").includes(synthetic), false);
    return execute(argv);
  };
  await assert.rejects(drive(), { message: "Command failed" });
  assert.deepEqual(exits, []);
  assert.equal(has("sent-1"), false);
});

test("session loss, cancellation and test exit stop pending work", async t => {
  for (const stage of ["session", "cancel", "exit", "missing done"]) {
    const { drive, host, exits, has, cancel } = setup(t);
    if (stage === "session") host.verify = async () => { throw new Error("Session changed"); };
    if (stage === "cancel") host.send = async () => {
      cancel.abort();
      return 0;
    };
    if (stage === "exit") host.verify = async () => { host.active = false; };
    if (stage === "missing done") host.advance = () => { host.active = false; };
    await assert.rejects(drive());
    assert.deepEqual(exits, ["cancel", "missing done"].includes(stage) ? [0] : []);
    assert.equal(has("sent-1"), stage === "missing done");
  }
});
