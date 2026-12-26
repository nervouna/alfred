import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { createSnapshot, readArchive, restoreArchive, type ArchiveSnapshot } from "./index.ts";

interface Race {
  path: string;
  barrier: Int32Array;
  snapshot: ArchiveSnapshot;
}

function signal(barrier: Int32Array, step: number) {
  Atomics.store(barrier, 0, step);
  Atomics.notify(barrier, 0);
}

function race({ path, barrier, snapshot }: Race) {
  const db = new DatabaseSync(path);
  try {
    assert.notEqual(Atomics.wait(barrier, 0, 0, 15000), "timed-out");
    db.setAuthorizer((action, operation) => {
      if (action === constants.SQLITE_TRANSACTION && operation === "BEGIN") signal(barrier, 2);
      return constants.SQLITE_OK;
    });
    const result = restoreArchive(db, snapshot);
    parentPort?.postMessage({ result, snapshot: readArchive(db, "race").snapshot });
  } finally {
    db.close();
  }
}

if (!isMainThread) {
  race(workerData);
} else {
  test("a second connection begins during publication and recovers exactly one snapshot", async t => {
    const dir = mkdtempSync(join(tmpdir(), "race-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "archive.sqlite");
    const db = new DatabaseSync(path);
    t.after(() => db.close());
    const snapshot = createSnapshot({
      snapshotId: "race", highWaterMark: 0,
      files: {
        "events/events.jsonl": new Uint8Array(),
        "workbench/bots.json": Buffer.from('{"bots":[]}'),
        "workbench/tasks.json": Buffer.from('{"timeZone":"UTC","tasks":[]}'),
      },
    });
    const barrier = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(import.meta.filename, { workerData: { path, barrier, snapshot } });
    t.after(async () => { await worker.terminate(); });
    const answer = once(worker, "message");
    const exit = once(worker, "exit");
    db.setAuthorizer((action, table) => {
      if (action === constants.SQLITE_INSERT && table === "archive_files_v1") {
        signal(barrier, 1);
        assert.notEqual(Atomics.wait(barrier, 0, 1, 15000), "timed-out");
      }
      return constants.SQLITE_OK;
    });
    assert.equal(restoreArchive(db, snapshot), "imported");
    assert.equal(Atomics.load(barrier, 0), 2);
    assert.deepEqual(await answer, [{ result: "unchanged", snapshot }]);
    assert.deepEqual(await exit, [0]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM archive_snapshots_v1").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM archive_files_v1").get()?.n, 3);
  });
}
