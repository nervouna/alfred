import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { operation, receipt, search, synthetic } from "./fixtures.ts";
import { MeteredExternal } from "./index.ts";

const file = process.argv[2];
assert.ok(file);
const { host } = synthetic();
const db = new DatabaseSync(file);
const tools = new MeteredExternal(db, {
  ...host,
  call: async (request) => {
    const answer = receipt(request);
    appendFileSync(file + ".destination", JSON.stringify(answer) + "\n", { flush: true });
    process.kill(process.pid, "SIGKILL");
    return answer;
  },
});
await tools.execute(operation("interrupted"), search);
