import fs from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { deliverDocument } from "../../documents/register.ts";
import { DocumentStore, readDocumentFile } from "../../documents/store.ts";
import { VERSION_MAX_BYTES, Versions } from "../../documents/versions.ts";
import { EventLog } from "../../events.ts";
import type { renderPdf } from "../../pdf.ts";
import type { PrintApproval } from "./approval.ts";
import { digest, directory, exclusive, readOrdinary, requirePrint } from "./files.ts";

function paths(state: string) {
  const workbench = join(state, "workbench");
  return {
    file: join(workbench, "documents.json"),
    gitDir: join(workbench, "versions.git"),
    events: join(state, "events", "events.jsonl"),
  };
}

export async function stageDocument(
  stage: string, approval: PrintApproval, text: string, render: typeof renderPdf, signal: AbortSignal, recheck: () => void,
) {
  const root = join(stage, "source");
  const source = join(root, "note.md");
  const rendered = join(stage, "render.pdf");
  fs.mkdirSync(root, { mode: 0o700 });
  exclusive(source, text);
  recheck();
  const { bytes } = await render(source, rendered, { root, signal });
  recheck();
  const pdf = readOrdinary(rendered, VERSION_MAX_BYTES, { rendered: true });
  requirePrint(bytes === pdf.bytes && pdf.data.subarray(0, 5).toString("latin1") === "%PDF-");
  requirePrint(/%%EOF\s*$/.test(pdf.data.subarray(-32).toString("latin1")));
  const workspace = join(stage, "history");
  const state = join(stage, "state");
  for (const folder of [workspace, join(workspace, "reports"), state, join(state, "workbench")]) {
    fs.mkdirSync(folder, { mode: 0o700 });
  }
  const { file, gitDir, events } = paths(state);
  const versions = new Versions({ workspace, gitDir });
  const initial = await versions.init();
  requirePrint((await versions.changedFiles(initial)).length === 0);
  const abs = join(workspace, approval.output);
  exclusive(abs, pdf.data);
  const store = new DocumentStore({ file, events: new EventLog(events) });
  const sent = await deliverDocument({ versions, store }, { path: approval.output, abs, size: bytes, runId: approval.runId });
  requirePrint(sent && (await versions.show(sent.version, approval.output))?.equals(pdf.data));
  requirePrint(isDeepStrictEqual(await versions.changedFiles(sent.version), [approval.output]));
  return { abs, state, ...sent, sha256: pdf.sha256, bytes };
}

export async function evidence(root: string, approval: PrintApproval, intentId: string, recheck: () => void) {
  const state = join(root, "state");
  const workspace = join(root, "workspace");
  const { file, gitDir, events } = paths(state);
  const { operationId, output } = approval;
  const folders = [state, join(state, "workbench"), gitDir, join(state, "events")].map(directory);
  const versions = new Versions({ workspace, gitDir });
  const version = await versions.head();
  requirePrint(version && isDeepStrictEqual(await versions.changedFiles(version), [output]));
  const blob = await versions.show(version, output);
  recheck();
  const pdf = readOrdinary(join(workspace, output), VERSION_MAX_BYTES);
  requirePrint(blob?.equals(pdf.data));
  const catalog = readOrdinary(file, 8192);
  const notice = readOrdinary(events, 8192);
  const { documents, annotations } = readDocumentFile(file);
  const entry = documents[0];
  requirePrint(documents.length === 1 && entry && !annotations.length && entry.versions.length === 1);
  const { document } = entry;
  const delivery = entry.versions[0];
  requirePrint(document.kind === "pdf" && document.path === output && document.version === version && !document.botId);
  requirePrint(document.title === basename(output) && !document.taskId);
  requirePrint(delivery?.version === version && delivery.runId === approval.runId && delivery.reason === "delivered");
  const log = new EventLog(events).contiguousSnapshot();
  const event = log.readSince(0, 1)[0];
  requirePrint(log.lastId() === 1 && event?.type === "document.updated" && isDeepStrictEqual(event.data, document));
  const identity = digest(JSON.stringify([folders, pdf.identity, catalog.identity, catalog.sha256, notice.identity, notice.sha256]));
  const receipt = { operationId, intentId, output, documentId: document.id, version, bytes: pdf.bytes, sha256: pdf.sha256 };
  return { receipt, identity };
}
