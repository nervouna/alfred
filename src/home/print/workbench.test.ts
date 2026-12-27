import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { DocumentDetailSchema, DocumentListSchema } from "../../api/schema.ts";

const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), "print-app-"));
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = join(root, "workspace");
const { createHandler } = await import("../../workbench/server.ts");
const { EventLog } = await import("../../events.ts");
const { fixture, hash, pdf, request } = await import("./fixture.ts");
const { printNote } = await import("./index.ts");

test("the paired workbench reads a second note as one PDF and exactly one delivered version after restart", async (t) => {
  const text = "# 笔记二\n\n茶与咖啡 Résumé";
  const f = fixture(t, root, text);
  f.approve();
  const result = await f.execute();
  assert.ok(result.outcome === "printed");
  const { receipt } = result;
  const { devices, owner, workspace } = f;

  async function open() {
    const server = createServer(createHandler({ workspace, devices, appDeviceId: owner.id }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: AbortSignal.timeout(5000) });
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";
    function get(path: string, token = owner.token) {
      return fetch(url + path, {
        signal: AbortSignal.timeout(10_000),
        headers: { Authorization: "Bearer " + token, "Alfred-Device-Id": owner.id },
      });
    }
    async function close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    return { get, close };
  }

  const { documentId, version, output } = receipt;
  const files = ["files/" + output, "files/" + output + "?version=" + version];
  for (const restart of [false, true]) {
    if (restart) assert.deepEqual(await printNote({ ...f.host }, request, f.controller.signal), result);
    const { get, close } = await open();
    try {
      for (const path of ["documents", "documents/" + documentId, ...files]) {
        const denied = await get(path, f.other.token);
        assert.equal(denied.status, 403);
        await denied.body?.cancel();
      }
      const list = DocumentListSchema.parse(await (await get("documents")).json());
      const detail = DocumentDetailSchema.parse(await (await get("documents/" + documentId)).json());
      assert.deepEqual(list.documents, [detail.document]);
      assert.equal(detail.document.id, documentId);
      assert.equal(detail.document.kind, "pdf");
      assert.equal(detail.document.path, output);
      assert.equal(detail.document.version, version);
      assert.equal(detail.versions.length, 1);
      assert.equal(detail.versions[0]?.version, version);
      assert.equal(detail.versions[0]?.runId, f.live.run.runId);
      assert.equal(detail.versions[0]?.reason, "delivered");
      assert.deepEqual(detail.annotations, []);
      for (const path of files) {
        const response = await get(path);
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^application\/pdf/);
        const data = Buffer.from(await response.arrayBuffer());
        assert.ok(data.equals(pdf));
        assert.equal(hash(data), receipt.sha256);
      }
      const events = new EventLog(join(f.state, "events", "events.jsonl")).readSince(0);
      assert.deepEqual(events.map(event => [event.type, event.data]), [["document.updated", detail.document]]);
      if (restart) {
        f.devices.revokeDevice(owner.id);
        const denied = await get(files[1]!);
        assert.equal(denied.status, 401);
        await denied.body?.cancel();
        assert.deepEqual(await f.execute(), { outcome: "refused" });
      }
    } finally {
      await close();
    }
  }
  assert.deepEqual(f.recording, [text]);
});
