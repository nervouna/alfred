// The friction ledger's store, in a state directory of its own: no model, no event log.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";

// store.ts reads this at import time (through runs.ts), so set it before loading the module under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-store-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

const { FRICTION_FILE, FrictionStore } = await import("./store.ts");
const { STATE_DIR, WORKSPACE_DIR } = await import("../store.ts");
type Draft = Parameters<InstanceType<typeof FrictionStore>["commit"]>[0][number];

let opened = 0;
const fileOf = () => path.join(tmp, `case-${opened++}`, "friction.json");
const draft = (extra: Partial<Draft> = {}): Draft => ({
  signal: "corrected",
  what: "你纠正了 Alfred 对出发日期的理解。",
  quotes: [{ messageId: "m1", text: "不对，是周五" }],
  facts: [],
  ...extra,
});

test("the ledger is friction.json in the state directory, outside the workspace and outside workbench/", () => {
  assert.equal(FRICTION_FILE, path.join(STATE_DIR, "friction.json"));
  assert.ok(!FRICTION_FILE.startsWith(WORKSPACE_DIR + path.sep));
  assert.ok(!FRICTION_FILE.includes(`${path.sep}workbench${path.sep}`));
});

test("a record and how far the log was read make a round trip through the file, which is mode 600", () => {
  const file = fileOf();
  const store = new FrictionStore({ file, now: () => new Date("2026-12-03T01:00:00.000Z") });
  assert.deepEqual(store.records(), []);
  assert.equal(store.readTo(), undefined);

  const [record] = store.commit([draft({ wanted: "按周五订。", facts: ["k7m2qa"], botId: "scout" })], 42);

  assert.ok(record);
  assert.match(record.id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.equal(record.foundAt, "2026-12-03T01:00:00.000Z");
  assert.equal(record.source, "reading");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = new FrictionStore({ file });
  assert.deepEqual(again.records(), [record]);
  assert.equal(again.readTo(), 42);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { readTo: 42, records: [record] });
});

test("the constructor writes nothing, so a second process can read the file while Alfred runs", () => {
  const file = fileOf();
  new FrictionStore({ file });
  assert.equal(fs.existsSync(file), false);
});

test("sameAs is stored as the first record of that friction: a reference to a later one points at its first", () => {
  const store = new FrictionStore({ file: fileOf() });
  const [first] = store.commit([draft()], 1);
  const [second] = store.commit([draft({ sameAs: first?.id })], 2);
  const [third] = store.commit([draft({ sameAs: second?.id })], 3);
  assert.equal(first?.sameAs, undefined);
  assert.equal(second?.sameAs, first?.id);
  assert.equal(third?.sameAs, first?.id, "not the second");
  assert.equal(store.get(third?.id ?? "")?.sameAs, first?.id);
});

test("a sameAs that names no record is dropped, and a draft that does not fit the schema is left out while the others are kept", () => {
  const store = new FrictionStore({ file: fileOf() });
  const lines = mock.method(console, "error", () => {});
  const added = store.commit([draft({ sameAs: "zzzzzz" }), draft({ what: "字".repeat(201) }), draft({ quotes: [] })], 5);
  assert.equal(added.length, 2);
  assert.equal(added[0]?.sameAs, undefined);
  assert.equal(store.records().length, 2);
  const said = lines.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(said.some((line) => /not adding a friction record: what too_big|what custom/.test(line)), said.join("\n"));
  assert.ok(said.every((line) => !line.includes("字字字")), "the log names the place, not the text");
});

test("the records and readTo are written in one file write, and readTo never moves back", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  store.commit([draft()], 10);
  store.commit([], 4);
  assert.equal(store.readTo(), 10);
  store.advance(12);
  assert.equal(new FrictionStore({ file }).readTo(), 12);
  assert.equal(new FrictionStore({ file }).records().length, 1);
});

test("a failed write changes nothing in memory", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  store.commit([draft()], 3);
  // A directory where the temporary file goes makes the write fail.
  fs.mkdirSync(`${file}.${process.pid}.tmp`);
  assert.throws(() => store.commit([draft()], 9));
  assert.equal(store.records().length, 1);
  assert.equal(store.readTo(), 3);
});

test("the verdict is set with the time, and a record that does not exist has none to set", () => {
  const file = fileOf();
  const store = new FrictionStore({ file, now: () => new Date("2026-12-04T02:00:00.000Z") });
  const [record] = store.commit([draft()], 1);
  assert.equal(store.mark("zzzzzz", "right"), undefined);
  const marked = store.mark(record?.id ?? "", "wrong");
  assert.deepEqual(marked?.verdict, { value: "wrong", at: "2026-12-04T02:00:00.000Z" });
  assert.deepEqual(new FrictionStore({ file }).get(record?.id ?? "")?.verdict, marked?.verdict);
  assert.equal(new FrictionStore({ file }).readTo(), 1, "readTo is kept");
});

test("since gives the records of the last days, oldest first", () => {
  const clock = { now: new Date("2026-10-01T00:00:00.000Z") };
  const store = new FrictionStore({ file: fileOf(), now: () => clock.now });
  store.commit([draft({ what: "旧的。" })], 1);
  clock.now = new Date("2026-11-15T00:00:00.000Z");
  store.commit([draft({ what: "新的一。" }), draft({ what: "新的二。" })], 2);
  clock.now = new Date("2026-12-03T00:00:00.000Z");
  assert.deepEqual(
    store.since(30).map((record) => record.what),
    ["新的一。", "新的二。"],
  );
});

test("a case the owner names is stored as the owner's, counted as right, and moves nothing: how far the log was read stays", () => {
  const file = fileOf();
  const store = new FrictionStore({ file, now: () => new Date("2026-12-03T02:00:00.000Z") });
  store.commit([draft({ what: "读出的一条。" })], 42);

  const record = store.addOwned({ what: "我说的是周五，你订成了周四。", wanted: "订周五。", quotes: [{ messageId: "m9", text: "不是周四，是周五" }], botId: "scout" });

  assert.match(record.id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.equal(record.source, "owner");
  assert.equal(record.signal, "other");
  assert.deepEqual(record.verdict, { value: "right", at: "2026-12-03T02:00:00.000Z" });
  assert.deepEqual(record.facts, []);
  assert.equal(store.readTo(), 42, "readTo does not move");
  const again = new FrictionStore({ file });
  assert.deepEqual(again.get(record.id), record);
  assert.equal(again.readTo(), 42);
  assert.equal(again.records().length, 2);
});

test("a case the owner names that does not fit the schema is refused, with where and not what, and nothing is written", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  assert.throws(
    () => store.addOwned({ what: "很长".repeat(120), quotes: [{ messageId: "m1", text: "原话" }] }),
    (err: Error) => /what/.test(err.message) && !err.message.includes("很长"),
  );
  assert.throws(() => store.addOwned({ what: "  ", quotes: [{ messageId: "m1", text: "原话" }] }));
  assert.equal(fs.existsSync(file), false);
});

test("an unreadable file is an error that names the file and the place, not what the file holds: starting over would lose the records", () => {
  const broken = fileOf();
  fs.mkdirSync(path.dirname(broken), { recursive: true });
  fs.writeFileSync(broken, '{"records": [{"what": "秘密的原话 SECRET-PLANT" ');
  assert.throws(
    () => new FrictionStore({ file: broken }),
    (err: Error) => err.message.includes(broken) && /not valid JSON/.test(err.message) && !err.message.includes("SECRET-PLANT"),
  );

  const wrong = fileOf();
  fs.mkdirSync(path.dirname(wrong), { recursive: true });
  fs.writeFileSync(wrong, JSON.stringify({ records: [{ id: "SECRET-PLANT", what: "x" }] }));
  assert.throws(
    () => new FrictionStore({ file: wrong }),
    (err: Error) => /not a friction ledger: records\.0\./.test(err.message) && !err.message.includes("SECRET-PLANT"),
  );
  assert.equal(fs.readFileSync(wrong, "utf8").includes("SECRET-PLANT"), true, "and the file is left as it was");
});
