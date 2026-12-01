import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// store.ts reads these at import time, so set them before loading the modules under test.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "alf-access-")));
process.env.ALFRED_STATE_DIR = path.join(tmp, "state");
process.env.ALFRED_WORKSPACE = path.join(tmp, "workspace");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { EventLog } = await import("../events.ts");
const { ComputerAccess } = await import("./access.ts");

let n = 0;
const logFile = () => path.join(tmp, `events-${n++}.jsonl`);

const grant = (botId: string, computerId: string, profile: "observe" | "operate" | "none", computerName = `name of ${computerId}`) => ({ botId, computerId, computerName, profile });

test("grant, change and withdraw fold into the current grant, and a restart replays the same", () => {
  const file = logFile();
  const access = new ComputerAccess({ events: new EventLog(file) });
  assert.deepEqual(access.list(), []);

  assert.ok(access.record(grant("alfred", "c1", "observe")));
  assert.equal(access.get("alfred", "c1")?.profile, "observe");
  assert.ok(access.record(grant("alfred", "c1", "operate", "renamed")));
  assert.deepEqual(access.list(), [{ botId: "alfred", computerId: "c1", computerName: "renamed", profile: "operate" }]);

  const replayed = new ComputerAccess({ events: new EventLog(file) });
  assert.deepEqual(replayed.list(), access.list());

  assert.ok(access.record(grant("alfred", "c1", "none")));
  assert.equal(access.get("alfred", "c1"), undefined);
  assert.deepEqual(access.list(), []);
  assert.deepEqual(new ComputerAccess({ events: new EventLog(file) }).list(), [], "a withdrawal replays too");
});

test("the same computer granted to two bots is two grants that change and withdraw independently", () => {
  const file = logFile();
  const access = new ComputerAccess({ events: new EventLog(file) });
  access.record(grant("alfred", "c1", "operate"));
  access.record(grant("x", "c1", "observe"));
  access.record(grant("x", "c2", "observe"));
  assert.deepEqual(access.list().map((g) => `${g.botId}/${g.computerId}/${g.profile}`), ["alfred/c1/operate", "x/c1/observe", "x/c2/observe"]);

  access.record(grant("alfred", "c1", "none"));
  const replayed = new ComputerAccess({ events: new EventLog(file) });
  assert.deepEqual(replayed.list().map((g) => `${g.botId}/${g.computerId}/${g.profile}`), ["x/c1/observe", "x/c2/observe"]);
  assert.equal(replayed.get("alfred", "c1"), undefined);
  assert.equal(replayed.get("x", "c1")?.profile, "observe");
});

test("an event the schema refuses is not recorded and changes nothing", () => {
  const access = new ComputerAccess({ events: new EventLog(logFile()) });
  assert.equal(access.record({ ...grant("alfred", "c1", "observe"), computerName: "" }), undefined);
  assert.deepEqual(access.list(), []);
});
