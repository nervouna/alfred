import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { Runner } from "./core.ts";
import type { Executor } from "./executor.ts";
import { StandIn, makeConfig } from "./standin.ts";

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-prepare-")));
after(() => fs.rmSync(work, { recursive: true, force: true }));

test("the runner prepares its executor before it dials out, so no job arrives before the leftovers of an earlier run are cleared", async () => {
  const standin = await new StandIn().start();
  let release = () => {};
  const prepared = new Promise<void>((resolve) => {
    release = resolve;
  });
  const executor: Executor = { enforces: ["observe"], start: () => ({ stop() {} }), prepare: () => prepared };
  const runner = new Runner({ config: makeConfig(standin.url, work), executor, log: () => {}, backoffBaseMs: 20 });
  try {
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(standin.streamsOpened, 0, "dialled out before the executor was ready");
    release();
    await standin.waitFor(() => standin.streamsOpened >= 1, "the stream");
  } finally {
    release();
    await runner.stop();
    await standin.close();
  }
});
