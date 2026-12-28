import fs from "node:fs";
import { mock } from "node:test";
import { parentPort, workerData } from "node:worker_threads";

import { JobHub } from "../../computers/hub.ts";
import { initial, policy } from "./fixtures.ts";
import { TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";

const { directory, owner, approved, selection, message, choice } = workerData;
const reads = mock.method(fs, "readSync");
const engine = piRuntime(() => {
  parentPort!.postMessage("model");
  return approved.call;
});
const home = new TurnHome({
  directory, token: owner.token, policy, runCapMicros: 8192,
  computer: { id: "offline", hub: new JobHub(), unlocked: () => false },
  find: { approved, current: () => selection, review: () => false },
  runtime: {
    ...engine,
    drive: host => engine.drive({
      ...host,
      find: {
        ...host.find!,
        async execute(input, actor, ref) {
          if (!await host.find!.execute(input, actor, ref)) throw new Error("Find receipt unavailable");
          for (const { arguments: [, buffer] } of reads.mock.calls) {
            if (buffer.byteLength === 4097) parentPort!.postMessage("read");
          }
          parentPort!.postMessage(selection.runId);
          return new Promise<boolean>(() => {});
        },
      },
    }),
  },
});
selection.runId = initial(home, message, choice);
await home.drive(selection.runId);
throw new Error("Find receipt was not committed");
