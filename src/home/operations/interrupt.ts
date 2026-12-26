import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";

import { call, run, written } from "./fixtures.ts";
import { HomeOperations } from "./index.ts";

const [, , file, point] = process.argv;
assert.ok(file && point);
const db = new DatabaseSync(file, { timeout: 5000 });

function interrupt(at: string) {
  if (point === at) process.kill(process.pid, "SIGKILL");
}

const ops = new HomeOperations(db, {
  workspace: path.join(path.dirname(file), "workspace"),
  current: () => run,
  now: () => 1000,
  dispatch: async (request) => {
    fs.appendFileSync(file + ".calls", "1");
    interrupt("sent");
    fs.writeFileSync(file + ".effect", JSON.stringify(written(request)));
    interrupt("effect");
    return written(request);
  },
});
db.function("interrupt", () => {
  interrupt("inserting");
  return null;
});
db.exec("CREATE TEMP TRIGGER interrupt_insert AFTER INSERT ON operation_writes BEGIN SELECT interrupt(); END");
const card = ops.propose("op-1", call).card;
assert.ok(card);
interrupt("intent");
if (parentPort) {
  parentPort.postMessage("ready");
  await once(parentPort, "message");
}
ops.answer("op-1", call, { via: "tap", answers: { [card.question]: "确认" } });
interrupt("decision");
const result = await ops.execute("op-1", call);
if (!parentPort) assert.equal(result.outcome, "written");
interrupt("receipt");
db.close();
