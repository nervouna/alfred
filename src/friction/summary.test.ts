// `node src/cli.ts friction` prints counts and nothing of the records' text.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

process.env.TZ = "Asia/Taipei";
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-summary-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { summarize, weekOf } = await import("./summary.ts");
const { FrictionStore } = await import("./store.ts");

const PLANT = "PLANTED-记录原话-9f3";

test("a week is the Monday (local) it falls in", () => {
  assert.equal(weekOf("2026-12-03T01:00:00.000Z"), "2026-11-30");
  assert.equal(weekOf("2026-11-29T20:00:00.000Z"), "2026-11-30", "Sunday night UTC is Monday morning in Taipei");
  assert.equal(weekOf("2026-11-29T01:00:00.000Z"), "2026-11-23");
});

test("the summary counts records by signal, verdict (unmarked too), week, and those that name an earlier one", () => {
  const records = [
    { signal: "corrected", foundAt: "2026-11-24T02:00:00.000Z" },
    { signal: "corrected", foundAt: "2026-12-01T02:00:00.000Z", sameAs: "k7m2qa", verdict: { value: "right", at: "2026-12-02T02:00:00.000Z" } },
    { signal: "failed", foundAt: "2026-12-02T02:00:00.000Z", verdict: { value: "wrong", at: "2026-12-02T03:00:00.000Z" } },
    { signal: "other", foundAt: "2026-12-03T02:00:00.000Z", sameAs: "k7m2qa" },
  ] as const;
  const lines = summarize([...records]);
  assert.equal(lines[0], "records: 4");
  assert.match(lines[1] ?? "", /corrected 2, repeated 0, stopped 0, failed 1, declined 0, cancelled 0, rejected 0, cannot 0, checked 0, broken-off 0, complained 0, other 1/);
  assert.equal(lines[2], "by verdict: right 1, wrong 1, unmarked 2");
  assert.equal(lines[3], "by week (from Monday): 2026-11-23 1, 2026-11-30 3");
  assert.equal(lines[4], "naming an earlier one: 2");
  assert.deepEqual(summarize([]).slice(0, 1), ["records: 0"]);
  assert.match(summarize([])[3] ?? "", /none/);
});

test("the command prints counts only, from the file, with no Alfred running; the text of the records is nowhere in its output", () => {
  const file = path.join(tmp, "state", "friction.json");
  const store = new FrictionStore({ file });
  store.commit(
    [
      { signal: "corrected", what: `${PLANT} what`, wanted: `${PLANT} wanted`, quotes: [{ messageId: "m-plant", text: `${PLANT} quote` }], facts: ["k7m2qa"], botId: "plantbot" },
      { signal: "failed", what: `${PLANT} 第二条`, quotes: [], facts: ["n4p6rs"] },
    ],
    7,
  );
  const before = fs.readFileSync(file, "utf8");
  const env: Record<string, string | undefined> = { ...process.env, ALFRED_STATE_DIR: path.join(tmp, "state"), ALFRED_WORKSPACE: path.join(tmp, "workspace") };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "friction"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(result.stdout, /^records: 2$/m);
  assert.match(result.stdout, /^by verdict: right 0, wrong 0, unmarked 2$/m);
  for (const secret of [PLANT, "m-plant", "plantbot", "k7m2qa", "n4p6rs"]) assert.ok(!output.includes(secret), `${secret} is in the output`);
  assert.equal(fs.readFileSync(file, "utf8"), before, "and it wrote nothing");
});
