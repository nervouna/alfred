// The gap links: their store, the commands that write them, the summary line and the lists. The sentences are invented.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alfred-friction-links-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

import type { Link } from "./links.ts";

const { FrictionStore } = await import("./store.ts");
const { FrictionLinks, countStates, gapsLine, listGaps, ownerGapMessage, readFrictionLinks, runLinkCommand } = await import("./links.ts");

const PLANT = "PLANTED-缺口原话-7c1";
let dirs = 0;

/** A ledger in a directory of its own: a gap marked right (one, two), an unmarked gap, a gap marked wrong, and a right record that is no gap. */
function ledger() {
  const dir = path.join(tmp, `case-${dirs++}`);
  let tick = 0;
  const store = new FrictionStore({ file: path.join(dir, "friction.json"), now: () => new Date(Date.UTC(2026, 11, 1, tick++)) });
  const own = (signal: "gap" | "corrected", what: string, wanted?: string) => store.addOwned({ signal, what, ...(wanted ? { wanted } : {}), quotes: [{ messageId: "m-1", text: PLANT }] });
  const one = own("gap", "第一个缺口。", "想要第一个能力。");
  const two = own("gap", "第二个缺口。");
  const notGap = own("corrected", "一次纠正。");
  const [unmarked] = store.commit([{ signal: "gap", what: "没标记的缺口。", quotes: [{ messageId: "m-1", text: PLANT }], facts: [] }], 1);
  const [wrong] = store.commit([{ signal: "gap", what: "标错的缺口。", quotes: [{ messageId: "m-1", text: PLANT }], facts: [] }], 1);
  assert.ok(unmarked && wrong);
  store.mark(wrong.id, "wrong");
  const linksFile = path.join(dir, "friction-links.json");
  const clock = { at: new Date("2026-12-05T01:00:00.000Z") };
  const links = () => new FrictionLinks({ file: linksFile, now: () => clock.at });
  return { dir, store, one, two, notGap, unmarked, wrong, linksFile, clock, links };
}

test("link sets filed with one or several issues; said again it replaces them and keeps the first filed instant", () => {
  const l = ledger();
  const links = l.links();
  assert.deepEqual(runLinkCommand("link", [l.one.id, "12"], l.store.records(), links), [`${l.one.id} filed #12`]);
  assert.deepEqual(links.get(l.one.id), { state: "filed", issues: [12], filedAt: "2026-12-05T01:00:00.000Z" });

  l.clock.at = new Date("2026-12-06T01:00:00.000Z");
  assert.deepEqual(runLinkCommand("link", [l.one.id, "12", "15", "18"], l.store.records(), links), [`${l.one.id} filed #12 #15 #18`]);
  const again = l.links().get(l.one.id);
  assert.deepEqual(again, { state: "filed", issues: [12, 15, 18], filedAt: "2026-12-05T01:00:00.000Z" });
  assert.equal(fs.statSync(l.linksFile).mode & 0o777, 0o600);
});

test("live follows filed and keeps its instant; ask has no issue; unlink removes the entry", () => {
  const l = ledger();
  const links = l.links();
  runLinkCommand("link", [l.one.id, "3"], l.store.records(), links);
  l.clock.at = new Date("2026-12-07T01:00:00.000Z");
  assert.deepEqual(runLinkCommand("live", [l.one.id], l.store.records(), links), [`${l.one.id} live #3`]);
  assert.deepEqual(links.get(l.one.id), { state: "live", issues: [3], filedAt: "2026-12-05T01:00:00.000Z", liveAt: "2026-12-07T01:00:00.000Z" });

  assert.deepEqual(runLinkCommand("ask", [l.two.id], l.store.records(), links), [`${l.two.id} asked`]);
  assert.deepEqual(l.links().get(l.two.id), { state: "asked", issues: [], askedAt: "2026-12-07T01:00:00.000Z" });

  assert.deepEqual(runLinkCommand("unlink", [l.one.id], l.store.records(), links), [`${l.one.id} unlinked`]);
  assert.equal(l.links().get(l.one.id), undefined);
  assert.deepEqual([...readFrictionLinks(l.linksFile).keys()], [l.two.id]);
});

test("two gaps may be covered by the same issues, and a gap that was asked may be filed later", () => {
  const l = ledger();
  const links = l.links();
  runLinkCommand("ask", [l.one.id], l.store.records(), links);
  runLinkCommand("link", [l.one.id, "5", "6"], l.store.records(), links);
  runLinkCommand("link", [l.two.id, "5", "6"], l.store.records(), links);
  const read = readFrictionLinks(l.linksFile);
  assert.deepEqual(read.get(l.one.id)?.issues, [5, 6]);
  assert.equal(read.get(l.one.id)?.askedAt, "2026-12-05T01:00:00.000Z");
  assert.deepEqual(read.get(l.two.id)?.issues, [5, 6]);
});

test("gaps lists the gaps marked right, oldest first, with their state, issues and words, and takes a state", () => {
  const l = ledger();
  const links = l.links();
  runLinkCommand("link", [l.two.id, "9", "10"], l.store.records(), links);
  const read = readFrictionLinks(l.linksFile);
  assert.deepEqual(listGaps([], l.store.records(), read), [`${l.one.id} none - 第一个缺口。 | 想要第一个能力。`, `${l.two.id} filed #9,#10 第二个缺口。`]);
  assert.deepEqual(listGaps(["filed"], l.store.records(), read), [`${l.two.id} filed #9,#10 第二个缺口。`]);
  assert.deepEqual(listGaps(["none"], l.store.records(), read), [`${l.one.id} none - 第一个缺口。 | 想要第一个能力。`]);
  assert.deepEqual(listGaps(["live"], l.store.records(), read), []);
  assert.throws(() => listGaps(["done"], l.store.records(), read), /usage/);
});

test("a command that is refused writes nothing and its message holds no text of a record", () => {
  const l = ledger();
  const links = l.links();
  const run = (sub: string, ...args: string[]) => runLinkCommand(sub, args, l.store.records(), links);
  const refused = (sub: string, args: string[], match: RegExp) => {
    assert.throws(
      () => run(sub, ...args),
      (err: Error) => {
        assert.match(err.message, match);
        assert.ok(!err.message.includes(PLANT) && !err.message.includes("缺口"), err.message);
        return true;
      },
    );
    assert.ok(!fs.existsSync(l.linksFile), `${sub} ${args.join(" ")} wrote the links file`);
  };
  refused("link", ["aaaaaa", "4"], /no record aaaaaa/);
  refused("link", [l.one.id.toUpperCase(), "4"], /not a record id/);
  refused("link", [`${l.one.id}x`, "4"], /not a record id/);
  refused("link", [l.one.id.slice(1), "4"], /not a record id/);
  refused("link", [l.notGap.id, "4"], new RegExp(`${l.notGap.id} is not a gap`));
  refused("link", [l.unmarked.id, "4"], new RegExp(`${l.unmarked.id} is not marked`));
  refused("link", [l.wrong.id, "4"], new RegExp(`${l.wrong.id} is marked wrong`));
  refused("ask", [l.wrong.id], /marked wrong/);
  refused("live", [l.notGap.id], /not a gap/);
  for (const bad of ["0", "-3", "1.5", "abc", "1e3", "007", ""]) refused("link", [l.one.id, bad], /not an issue number/);
  refused("link", [l.one.id], /usage/);
  refused("link", [l.one.id, "4", "0"], /not an issue number/);
  refused("live", [l.one.id], /record \w+ is none, not filed/);
  runLinkCommand("ask", [l.one.id], l.store.records(), links);
  const written = fs.readFileSync(l.linksFile, "utf8");
  assert.throws(() => run("live", l.one.id), /is asked, not filed/);
  assert.equal(fs.readFileSync(l.linksFile, "utf8"), written);
});

test("the summary line counts the gaps marked right by state, and an entry that counts nowhere is not counted", () => {
  const l = ledger();
  const records = l.store.records();
  assert.equal(gapsLine(records, new Map()), "gaps marked right: none 2, asked 0, filed 0, live 0");
  const entry: Link = { state: "filed", issues: [1] };
  const links = new Map<string, Link>([
    [l.one.id, { state: "live" as const, issues: [1] }],
    [l.two.id, { state: "asked" as const, issues: [] }],
    [l.notGap.id, entry],
    [l.unmarked.id, entry],
    [l.wrong.id, entry],
    ["aaaaaa", entry],
  ]);
  assert.equal(gapsLine(records, links), "gaps marked right: none 0, asked 1, filed 0, live 1");
  assert.deepEqual(countStates(records, links), { none: 0, asked: 1, filed: 0, live: 1 });
});

test("the owner's message lists asked, filed and live gaps newest first with the three labels and no issue number, and is cut at 10", () => {
  const l = ledger();
  const records = l.store.records();
  const links = new Map<string, Link>([
    [l.one.id, { state: "live" as const, issues: [4711] }],
    [l.two.id, { state: "asked" as const, issues: [] }],
  ]);
  assert.equal(ownerGapMessage(records, new Map()), undefined);
  const message = ownerGapMessage(records, links) ?? "";
  assert.deepEqual(message.split("\n"), ["第二个缺口。：等你决定", "第一个缺口。：已上线"]);
  assert.ok(!message.includes("4711"));

  const many = ledger();
  const gaps = Array.from({ length: 13 }, (_, n) => many.store.addOwned({ signal: "gap", what: `缺口 ${n}。`, quotes: [{ messageId: "m-1", text: PLANT }] }));
  const all = new Map(gaps.map((gap) => [gap.id, { state: "filed" as const, issues: [1] }]));
  const lines = (ownerGapMessage(many.store.records(), all) ?? "").split("\n");
  assert.equal(lines.length, 11);
  assert.equal(lines[0], "缺口 12。：在做");
  assert.equal(lines[10], "还有 3 条。");
});

test("a missing links file holds none; one that is not JSON or does not fit is an error for the writer and none, with a log line that holds nothing of it, for a reader", () => {
  const l = ledger();
  assert.equal(readFrictionLinks(l.linksFile).size, 0);
  const bads = [`{"links": ${JSON.stringify(PLANT)} nope`, JSON.stringify({ links: { [l.one.id]: { state: "filed", issues: [0], note: PLANT } } }), JSON.stringify({ links: { [l.one.id]: { state: "asked", issues: [3] } } }), JSON.stringify([PLANT])];
  for (const bad of bads) {
    fs.mkdirSync(l.dir, { recursive: true });
    fs.writeFileSync(l.linksFile, bad);
    assert.throws(
      () => l.links(),
      (err: Error) => !err.message.includes(PLANT),
    );
    assert.throws(() => runLinkCommand("link", [l.one.id, "4"], l.store.records(), l.links()));
    assert.equal(fs.readFileSync(l.linksFile, "utf8"), bad, "the file was changed");
    assert.equal(readFrictionLinks(l.linksFile).size, 0);
  }
});

test("a command run against a state directory leaves friction.json byte for byte, and a store opened before it saves without disturbing the links", () => {
  const state = path.join(tmp, "state");
  const ledgerFile = path.join(state, "friction.json");
  const store = new FrictionStore();
  const gap = store.addOwned({ signal: "gap", what: "又一个缺口。", quotes: [{ messageId: "m-1", text: PLANT }] });
  const other = store.addOwned({ signal: "gap", what: "另一个缺口。", quotes: [{ messageId: "m-2", text: PLANT }] });
  const before = fs.readFileSync(ledgerFile);

  const env: Record<string, string | undefined> = { ...process.env, ALFRED_STATE_DIR: state, ALFRED_WORKSPACE: path.join(tmp, "workspace") };
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "cli.ts"), "friction", ...args], { env, encoding: "utf8" });

  const linked = cli("link", gap.id, "21", "22");
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(linked.stdout.trim(), `${gap.id} filed #21 #22`);
  assert.equal(cli("ask", other.id).status, 0);
  assert.equal(cli("live", gap.id).status, 0);
  assert.deepEqual(fs.readFileSync(ledgerFile), before, "friction.json changed");
  const links = path.join(state, "friction-links.json");
  const written = fs.readFileSync(links, "utf8");

  store.mark(gap.id, "wrong");
  assert.equal(fs.readFileSync(links, "utf8"), written, "a write of the ledger changed the links file");
  assert.deepEqual(readFrictionLinks(links).get(gap.id)?.state, "live");

  const refused = cli("link", "aaaaaa", "3");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /no record aaaaaa/);
  const summary = cli();
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /^records: 2$/m);
  assert.match(summary.stdout.trimEnd().split("\n").at(-1) ?? "", /^gaps marked right: none 0, asked 1, filed 0, live 0$/);
  assert.ok(!`${summary.stdout}${summary.stderr}`.includes(PLANT));
  const gaps = cli("gaps", "asked");
  assert.equal(gaps.stdout.trim(), `${other.id} asked - 另一个缺口。`);

  // A links file that is not JSON: the write commands fail and leave it, the summary still prints its other lines.
  fs.writeFileSync(links, `not json ${PLANT}`);
  const failed = cli("link", other.id, "3");
  assert.equal(failed.status, 1);
  assert.ok(!`${failed.stdout}${failed.stderr}`.includes(PLANT));
  assert.equal(fs.readFileSync(links, "utf8"), `not json ${PLANT}`);
  const still = cli();
  assert.equal(still.status, 0, still.stderr);
  assert.match(still.stdout, /^records: 2$/m);
  assert.match(still.stdout, /^gaps marked right: none 1, asked 0, filed 0, live 0$/m);
  assert.ok(!`${still.stdout}${still.stderr}`.includes(PLANT));
  fs.rmSync(links);
});

test("a links file with a planted key gives an error and a log line that hold none of it", () => {
  const l = ledger();
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const bads = [
      JSON.stringify({ links: { [PLANT]: { state: "filed", issues: [1] } } }),
      JSON.stringify({ links: { [l.one.id]: { state: "filed", issues: [1], [PLANT]: { [PLANT]: 1 } } }, [PLANT]: 1 }),
      JSON.stringify({ links: { [l.one.id]: { state: PLANT, issues: [1] } } }),
    ];
    const failures: string[] = [];
    for (const bad of bads) {
      fs.writeFileSync(l.linksFile, bad);
      try {
        l.links();
      } catch (err) {
        failures.push((err as Error).message);
      }
      readFrictionLinks(l.linksFile);
    }
    assert.ok(failures.length >= 1, "the planted key in links must be an error");
    assert.ok(!failures.join("\n").includes(PLANT), failures.join("\n"));
    assert.ok(!logged.join("\n").includes(PLANT), logged.join("\n"));
  } finally {
    console.error = original;
  }
});

test("a link whose record was deleted is counted nowhere, and the links file is not changed by the delete", () => {
  const l = ledger();
  const links = l.links();
  runLinkCommand("link", [l.one.id, "12"], l.store.records(), links);
  runLinkCommand("ask", [l.two.id], l.store.records(), links);
  const before = fs.readFileSync(l.linksFile, "utf8");
  const records = () => l.store.records();
  const map = () => readFrictionLinks(l.linksFile);
  assert.deepEqual(countStates(records(), map()), { none: 0, asked: 1, filed: 1, live: 0 });

  l.store.remove(l.one.id);

  assert.equal(fs.readFileSync(l.linksFile, "utf8"), before, "friction-links.json is not touched");
  assert.ok(map().has(l.one.id), "the link is still there");
  assert.deepEqual(countStates(records(), map()), { none: 0, asked: 1, filed: 0, live: 0 });
  assert.equal(gapsLine(records(), map()), "gaps marked right: none 0, asked 1, filed 0, live 0");
  assert.equal(ownerGapMessage(records(), map()), `${l.two.what}：等你决定`);
  assert.ok(!listGaps([], records(), map()).some((line) => line.includes(l.one.id)));
});
