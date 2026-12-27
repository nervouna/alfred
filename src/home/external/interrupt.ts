import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { operation, page, receipt, search, singleRead, synthetic } from "./fixtures.ts";
import { MeteredExternal } from "./index.ts";

const [, , file, point] = process.argv;
assert.ok(file);
const { host } = synthetic();
const db = new DatabaseSync(file);
const tools = new MeteredExternal(db, {
  ...host,
  offer: point ? singleRead : host.offer,
  call: async (request) => {
    const answer = point === "empty" ? page(request, 0) : receipt(request);
    appendFileSync(file + ".destination", JSON.stringify(answer) + "\n", { flush: true });
    process.kill(process.pid, "SIGKILL");
    return answer;
  },
});
if (point === "marker") {
  db.function("interrupt", () => {
    process.kill(process.pid, "SIGKILL");
    return null;
  });
  db.exec(`
    CREATE TEMP TRIGGER interrupt BEFORE UPDATE OF dispatched ON external_operations
    WHEN new.dispatched = 1 BEGIN SELECT interrupt(); END
  `);
}
await tools.execute(operation("interrupted"), search);
