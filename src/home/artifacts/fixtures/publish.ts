import { parentPort, workerData } from "node:worker_threads";

import { restoreArtifacts } from "../index.ts";

const { start, snapshot, destination } = workerData;
parentPort!.postMessage("ready");
Atomics.wait(start, 0, 0, 10000);
try {
  restoreArtifacts(snapshot.bytes, snapshot.sha256, destination);
  parentPort!.postMessage("published");
} catch (error) {
  parentPort!.postMessage((error as Error).message);
}
