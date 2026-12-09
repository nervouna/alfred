// The friction ledger's store, in a state directory of its own: no model, no event log.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { after, afterEach, mock, test } from "node:test";
import { z } from "zod";

// store.ts reads this at import time (through runs.ts), so set it before loading the module under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-store-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => mock.restoreAll());

const { FRICTION_FILE, FrictionRecordSchema, FrictionStore } = await import("./store.ts");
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

  const record = store.addOwned({ what: "我说的是周五，你订成了周四。", wanted: "订周五。", quotes: [{ messageId: "m9", text: "不是周四，是周五" }], signal: "corrected" });

  assert.match(record.id, /^[2-9a-hjkmnp-z]{6}$/);
  assert.equal(record.source, "owner");
  assert.equal(record.signal, "corrected");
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
    () => store.addOwned({ what: "很长".repeat(120), quotes: [{ messageId: "m1", text: "原话" }], signal: "other" }),
    (err: Error) => /what/.test(err.message) && !err.message.includes("很长"),
  );
  assert.throws(() => store.addOwned({ what: "  ", quotes: [{ messageId: "m1", text: "原话" }], signal: "other" }));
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

const { SIGNALS, SIGNAL_NAMES, checkOwnedDraft } = await import("./store.ts");

const ownedDraft = { what: "日期选择器每次都要重选。", quotes: [{ messageId: "m1", text: "每次都要重选日期" }] };

test("addOwned stores the signal of the draft, other included, and refuses a draft without one", () => {
  const store = new FrictionStore({ file: fileOf() });
  assert.equal(store.addOwned({ ...ownedDraft, signal: "gap" }).signal, "gap");
  assert.equal(store.addOwned({ ...ownedDraft, signal: "other" }).signal, "other");
  const file = fileOf();
  assert.throws(
    () => new FrictionStore({ file }).addOwned(ownedDraft as never),
    (err: Error) => /signal/.test(err.message) && !err.message.includes("日期"),
  );
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => checkOwnedDraft(ownedDraft as never), /signal/);
});

test("checkOwnedDraft refuses a signal outside the list, with where and never the text", () => {
  assert.doesNotThrow(() => checkOwnedDraft({ ...ownedDraft, signal: "gap" }));
  assert.throws(
    () => checkOwnedDraft({ ...ownedDraft, signal: "annoyed" as never }),
    (err: Error) => /signal/.test(err.message) && !err.message.includes("日期") && !err.message.includes("annoyed"),
  );
  const file = fileOf();
  assert.throws(() => new FrictionStore({ file }).addOwned({ ...ownedDraft, signal: "annoyed" as never }));
  assert.equal(fs.existsSync(file), false);
});

test("gap comes just before other, and every signal has a Chinese name", () => {
  assert.deepEqual(SIGNALS.slice(-2), ["gap", "other"]);
  assert.equal(SIGNAL_NAMES.gap, "缺口");
  assert.equal(SIGNAL_NAMES.other, "其他");
  for (const signal of SIGNALS) assert.match(SIGNAL_NAMES[signal], /^\p{Script=Han}+$/u, signal);
});

/** A ledger file written by hand: owner additions before and after the instant, a reading's other, an owner addition with another signal. */
function earlyLedger() {
  const base = { what: "一条。", quotes: [{ messageId: "m1", text: "原话" }], facts: [] as string[] };
  const records = [
    { ...base, id: "aaaaab", foundAt: "2026-12-02T01:00:00.000Z", source: "owner", signal: "other", wanted: "应该这样。", verdict: { value: "right", at: "2026-12-02T01:00:00.000Z" } },
    { ...base, id: "aaaaac", foundAt: "2026-12-04T11:59:59.999Z", source: "owner", signal: "other", verdict: { value: "wrong", at: "2026-12-05T01:00:00.000Z" }, sameAs: "aaaaab", botId: "scout" },
    { ...base, id: "aaaaad", foundAt: "2026-12-04T12:00:00.000Z", source: "owner", signal: "other", verdict: { value: "right", at: "2026-12-04T12:00:00.000Z" } },
    { ...base, id: "aaaaae", foundAt: "2026-12-01T01:00:00.000Z", source: "reading", signal: "other" },
    { ...base, id: "aaaaaf", foundAt: "2026-12-01T01:00:00.000Z", source: "owner", signal: "corrected", verdict: { value: "right", at: "2026-12-01T01:00:00.000Z" } },
  ];
  const file = fileOf();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ readTo: 9, records }, null, 2), { mode: 0o600 });
  return { file, records };
}

test("the one-off step makes early owner additions gaps and changes nothing else, and a second call writes nothing", () => {
  const { file, records } = earlyLedger();
  const said = mock.method(console, "log", () => {});
  const store = new FrictionStore({ file });

  assert.equal(store.relabelEarlyAdditions(), 2);

  const [first, second, atInstant, reading, other] = records;
  const expected = [{ ...first, signal: "gap" }, { ...second, signal: "gap" }, atInstant, reading, other];
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { readTo: 9, records: expected });
  assert.deepEqual(new FrictionStore({ file }).records(), expected);
  const lines = said.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("friction:"));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.endsWith(" friction: re-labelled 2 early additions as gap"), lines[0]);

  const bytes = fs.readFileSync(file);
  said.mock.resetCalls();
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.equal(store.relabelEarlyAdditions(), 0);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.statSync(file).mtimeMs, 0, "not rewritten");
  assert.equal(said.mock.callCount(), 0, "and it logs nothing");
});

test("with nothing to re-label the step writes nothing and logs nothing, even without a file", () => {
  const said = mock.method(console, "log", () => {});
  const file = fileOf();
  const store = new FrictionStore({ file });
  assert.equal(store.relabelEarlyAdditions(), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(said.mock.callCount(), 0);
});

test("constructing the store and running the friction command leave a ledger with early additions byte for byte as it was", () => {
  const { file } = earlyLedger();
  const before = fs.readFileSync(file);
  new FrictionStore({ file });
  assert.deepEqual(fs.readFileSync(file), before);
  const env: Record<string, string | undefined> = { ...process.env, ALFRED_STATE_DIR: path.dirname(file), ALFRED_WORKSPACE: path.join(tmp, "workspace") };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "friction"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /complained 0, gap 0, other 4/);
  assert.deepEqual(fs.readFileSync(file), before);
});

test("a ledger without any gap summarizes as before, with gap just before other in the signal line", async () => {
  const { summarize } = await import("./summary.ts");
  const { file } = earlyLedger();
  const line = summarize(new FrictionStore({ file }).records())[1];
  assert.equal(line, "by signal: corrected 1, repeated 0, stopped 0, failed 0, declined 0, cancelled 0, rejected 0, cannot 0, checked 0, broken-off 0, complained 0, gap 0, other 4");
});

const owned = { signal: "other" as const, what: "要删的记录。", quotes: [{ messageId: "m1", text: "原话" }] };

test("remove writes the record to friction-deleted.json (mode 600) before the ledger loses it, and the ledger keeps its format", () => {
  const file = fileOf();
  const deletedFile = path.join(path.dirname(file), "friction-deleted.json");
  const store = new FrictionStore({ file, now: () => new Date("2026-12-03T01:00:00.000Z") });
  const keep = store.addOwned(owned);
  const gone = store.addOwned(owned);
  const writes: string[] = [];
  const realWrite = fs.writeFileSync;
  mock.method(fs, "writeFileSync", ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    writes.push(String(target));
    return (realWrite as (...args: unknown[]) => void)(target, ...rest);
  }) as typeof fs.writeFileSync);

  const removed = store.remove(gone.id);
  mock.restoreAll();

  assert.equal(removed?.id, gone.id);
  assert.deepEqual(writes.map((w) => path.basename(w).replace(/\.\d+\.tmp$/, "")), ["friction-deleted.json", "friction.json"], "the deleted file first");
  assert.equal(fs.statSync(deletedFile).mode & 0o777, 0o600);
  const kept = JSON.parse(fs.readFileSync(deletedFile, "utf8")) as { records: Record<string, unknown>[] };
  assert.deepEqual(kept.records, [{ ...gone, deletedAt: "2026-12-03T01:00:00.000Z" }]);
  assert.deepEqual(new FrictionStore({ file }).records(), [keep]);
  assert.equal(store.remove(gone.id), undefined, "nothing to remove the second time");
});

test("invariant 4: when the deleted file cannot be written the ledger is unchanged, in memory and in the file", () => {
  const file = fileOf();
  const store = new FrictionStore({ file, deletedFile: path.join(path.dirname(file), "blocked", "friction-deleted.json") });
  const record = store.addOwned(owned);
  const before = fs.readFileSync(file, "utf8");
  fs.writeFileSync(path.join(path.dirname(file), "blocked"), "a file where the folder should be");

  assert.throws(() => store.remove(record.id));

  assert.deepEqual(store.records(), [record]);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("invariant 4: a new record never takes the id of a deleted record, by addOwned or by commit", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  const gone = store.addOwned(owned);
  store.remove(gone.id);
  // The id source gives the deleted id first and then a fresh one, whichever method asks.
  const fresh = ["aaaaa2", "aaaaa3"];
  for (const method of ["addOwned", "commit"] as const) {
    const calls: string[] = [];
    mock.method(crypto, "randomBytes", ((length: number) => {
      const id = calls.length % 2 === 0 ? gone.id : (fresh[calls.length >> 1] ?? "aaaaa4");
      calls.push(id);
      return Buffer.from(Array.from(id, (ch) => "23456789abcdefghjkmnpqrstuvwxyz".indexOf(ch) + 31 * 3).slice(0, length));
    }) as typeof crypto.randomBytes);
    const added = method === "addOwned" ? store.addOwned(owned) : store.commit([draft()], 1)[0];
    mock.restoreAll();
    assert.ok(added);
    assert.notEqual(added.id, gone.id, method);
    assert.ok(calls.length >= 2, `${method} asked for another id`);
  }
});

test("invariant 4: the store of a later start still avoids the deleted ids, and a bad deleted file stops it rather than being written over", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  const gone = store.addOwned(owned);
  store.remove(gone.id);
  const again = new FrictionStore({ file });
  assert.deepEqual(again.records(), []);
  const deletedFile = path.join(path.dirname(file), "friction-deleted.json");
  assert.equal(JSON.parse(fs.readFileSync(deletedFile, "utf8")).records[0].id, gone.id);

  fs.writeFileSync(deletedFile, '{"records": "PLANTED-坏文件"');
  assert.throws(() => new FrictionStore({ file }), /not valid JSON/);
  fs.writeFileSync(deletedFile, '{"records": "PLANTED-坏文件"}');
  assert.throws(
    () => new FrictionStore({ file }),
    (err: Error) => /not a file of deleted friction records/.test(err.message) && !err.message.includes("PLANTED"),
  );
});

test("invariant 5: friction.json after a delete parses with the ledger schema of main, and has no key besides readTo and records", () => {
  const file = fileOf();
  const store = new FrictionStore({ file });
  store.commit([draft()], 7);
  const gone = store.addOwned(owned);
  store.addOwned(owned);
  store.remove(gone.id);

  const onMain = z.strictObject({ readTo: z.number().int().nonnegative().optional(), records: z.array(FrictionRecordSchema.strict()) });
  const parsed = onMain.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  assert.equal(parsed.readTo, 7);
  assert.equal(parsed.records.length, 2);
  assert.ok(!parsed.records.some((record) => record.id === gone.id));
});
