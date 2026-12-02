import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { BatchSchema, CancelSchema, DownMessageSchema, ExecSchema, ExitSchema, HelloSchema, OutputSchema, PingSchema, ReportSchema } from "./protocol.ts";

const FIXTURES = new URL("../../fixtures/runner/", import.meta.url);

function names(dir: string): string[] {
  return fs.readdirSync(new URL(`${dir}/`, FIXTURES)).filter((n) => n.endsWith(".json"));
}

function read(dir: string, name: string): unknown {
  return JSON.parse(fs.readFileSync(new URL(`${dir}/${name}`, FIXTURES), "utf8"));
}

test("every down fixture parses as a down message, and as the kind its file names", () => {
  const kinds = { hello: HelloSchema, exec: ExecSchema, cancel: CancelSchema, ping: PingSchema } as const;
  const seen = new Set<string>();
  for (const name of names("down")) {
    const json = read("down", name);
    assert.ok(DownMessageSchema.safeParse(json).success, name);
    const kind = name.replace(/\.json$/, "").split("-")[0] as keyof typeof kinds;
    assert.ok(kinds[kind].safeParse(json).success, name);
    seen.add(kind);
  }
  assert.deepEqual([...seen].sort(), ["cancel", "exec", "hello", "ping"], "every down message kind has a fixture");
});

test("every up fixture parses as a batch, and every event kind and stop reason has one", () => {
  const kinds = new Set<string>();
  const stops = new Set<unknown>();
  for (const name of names("up")) {
    const parsed = BatchSchema.safeParse(read("up", name));
    assert.ok(parsed.success, `${name}: ${parsed.error?.issues[0]?.message ?? ""}`);
    for (const event of parsed.data.events) {
      kinds.add(event.type);
      if (event.type === "exit") stops.add(event.stoppedBy);
    }
  }
  assert.deepEqual([...kinds].sort(), ["exit", "output", "report"]);
  assert.deepEqual([...stops].map(String).sort(), ["cancel", "null", "output-cap", "timeout"]);
});

test("every invalid fixture is refused by the parser of the direction its name starts with", () => {
  const files = names("invalid");
  assert.ok(files.length >= 20);
  for (const name of files) {
    const json = read("invalid", name);
    if (name.startsWith("down-")) assert.equal(DownMessageSchema.safeParse(json).success, false, name);
    else if (name.startsWith("up-")) assert.equal(BatchSchema.safeParse(json).success, false, name);
    else assert.fail(`${name} does not start with down- or up-`);
  }
});

test("an invalid fixture is refused for the reason its name gives", () => {
  const event = (name: string) => (read("invalid", name) as { events: unknown[] }).events[0];
  const why = (result: { error?: { issues: unknown[] } }) => JSON.stringify(result.error?.issues);
  assert.match(why(ExitSchema.safeParse(event("up-exit-code-and-signal.json"))), /exactly one of code and signal/);
  assert.match(why(OutputSchema.safeParse(event("up-output-bad-base64.json"))), /data/);
  assert.match(why(ReportSchema.safeParse(event("up-report-job-ids-not-array.json"))), /jobIds/);
  assert.match(why(ExecSchema.safeParse(read("invalid", "down-exec-empty-argv.json"))), /argv/);
  assert.match(why(ExecSchema.safeParse(read("invalid", "down-exec-cap-too-large.json"))), /outputCapBytes/);
  for (const name of ["down-exec-missing-profile.json", "down-exec-profile-unknown.json", "down-exec-profile-none.json"]) assert.match(why(ExecSchema.safeParse(read("invalid", name))), /profile/, name);
  assert.match(why(BatchSchema.safeParse(read("invalid", "up-seq-zero.json"))), /seq/);
  assert.match(why(ExecSchema.safeParse(read("invalid", "down-exec-stdin-not-base64.json"))), /stdin/);
  assert.match(why(ExecSchema.safeParse(read("invalid", "down-exec-stdin-over-cap.json"))), /stdin/);
  assert.match(why(ExecSchema.safeParse(read("invalid", "down-exec-timeout-over-six-hours.json"))), /timeoutMs/);
});

test("an exec carries an optional stdin of at most 1 MiB decoded, and a timeout of at most 6 hours", () => {
  const exec = { type: "exec", jobId: "j-1", profile: "operate", argv: ["cat"], timeoutMs: 1000, outputCapBytes: 1024 };
  const withStdin = ExecSchema.parse(read("down", "exec-with-stdin.json"));
  assert.equal(Buffer.from(withStdin.stdin ?? "", "base64").toString(), "hello, notes\n");
  assert.equal(ExecSchema.parse(read("down", "exec-long.json")).timeoutMs, 6 * 60 * 60 * 1000);
  assert.equal(ExecSchema.safeParse(exec).success, true, "stdin is optional");
  assert.equal(ExecSchema.safeParse({ ...exec, stdin: "" }).success, true, "an empty stdin is a closed pipe");
  // The cap is on the decoded bytes, not the characters: 1 MiB and one byte encode to the same length as 1 MiB.
  assert.equal(ExecSchema.safeParse({ ...exec, stdin: Buffer.alloc(1024 * 1024).toString("base64") }).success, true);
  assert.equal(ExecSchema.safeParse({ ...exec, stdin: Buffer.alloc(1024 * 1024 + 1).toString("base64") }).success, false);
  assert.equal(Buffer.alloc(1024 * 1024).toString("base64").length, Buffer.alloc(1024 * 1024 + 1).toString("base64").length);
  assert.equal(ExecSchema.safeParse({ ...exec, stdin: Buffer.alloc(3 * 1024 * 1024).toString("base64") }).success, false);
  for (const bad of ["not base64!", "abc", "ab=c", "a b c d", 12, null]) assert.equal(ExecSchema.safeParse({ ...exec, stdin: bad }).success, false, String(bad));
  assert.equal(ExecSchema.safeParse({ ...exec, timeoutMs: 6 * 60 * 60 * 1000 }).success, true);
  assert.equal(ExecSchema.safeParse({ ...exec, timeoutMs: 6 * 60 * 60 * 1000 + 1 }).success, false);
});
