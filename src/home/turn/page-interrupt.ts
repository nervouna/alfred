import { parentPort, workerData } from "node:worker_threads";

import { JobHub } from "../../computers/hub.ts";
import { initial, policy } from "./fixtures.ts";
import { TurnHome } from "./index.ts";
import { piRuntime } from "./pi.ts";

const { directory, owner, approved, selection, body, message, choice } = workerData;
const { url, prompt } = approved;
const engine = piRuntime(() => {
  parentPort!.postMessage("model");
  return { kind: "page", input: { url, prompt } };
});
const home = new TurnHome({
  directory, token: owner.token, policy, runCapMicros: 8192,
  computer: { id: "offline", hub: new JobHub(), unlocked: () => false },
  page: {
    approved, current: () => selection, review: () => false,
    async transport() {
      parentPort!.postMessage("read");
      return { url, status: 200, redirected: false, contentType: "text/plain", body: Buffer.from(body) };
    },
  },
  runtime: {
    ...engine,
    drive: host => engine.drive({
      ...host,
      async page(input, actor, ref) {
        if (!await host.page!(input, actor, ref)) throw new Error("Page receipt unavailable");
        parentPort!.postMessage(selection.runId);
        return new Promise<boolean>(() => {});
      },
    }),
  },
});
selection.runId = initial(home, message, choice);
await home.drive(selection.runId);
throw new Error("Page receipt was not committed");
