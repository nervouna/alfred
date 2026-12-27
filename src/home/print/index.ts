import fs from "node:fs";
import { join } from "node:path";

import { VERSION_MAX_BYTES } from "../../documents/versions.ts";
import { renderPdf } from "../../pdf.ts";
import { authorized, type PrintHost } from "./approval.ts";
import { evidence, stageDocument } from "./document.ts";
import { absent, digest, directory, exclusive, publish, readOrdinary, requirePrint } from "./files.ts";

export { reviewNote, type PrintApproval, type PrintHost } from "./approval.ts";

type Result =
  | { outcome: "refused" | "stopped" | "uncertain" }
  | { outcome: "printed"; receipt: Awaited<ReturnType<typeof evidence>>["receipt"] };

export async function printNote(host: PrintHost, request: unknown, signal: AbortSignal): Promise<Result> {
  let uncertain = false;
  try {
    const { root } = host;
    const { text, approval } = authorized(host, request, signal);
    requirePrint(root === host.root);
    const intent = JSON.stringify(approval);
    const intentFile = join(root, "print.intent");
    const receiptFile = join(root, "print.receipt");
    const state = join(root, "state");
    const output = join(root, "workspace", approval.output);
    function recheck() {
      requirePrint(root === host.root);
      authorized(host, request, signal, approval);
      requirePrint(readOrdinary(intentFile, 4096).data.equals(Buffer.from(intent)));
    }
    if (!absent(intentFile)) {
      uncertain = true;
      recheck();
      const saved = readOrdinary(receiptFile, 8192);
      const record = await evidence(root, approval, digest(intent), recheck);
      requirePrint(saved.data.equals(Buffer.from(JSON.stringify(record))) && saved.identity === readOrdinary(receiptFile, 8192).identity);
      return { outcome: "printed", receipt: record.receipt };
    }
    requirePrint(absent(output) && absent(state) && absent(receiptFile));
    exclusive(intentFile, intent);
    const stage = fs.mkdtempSync(join(root, ".render-"));
    const stamp = directory(stage);
    try {
      function beforePublication() {
        recheck();
        requirePrint(directory(stage) === stamp && absent(output) && absent(state) && absent(receiptFile));
      }
      const staged = await stageDocument(stage, approval, text, host.render ?? renderPdf, signal, beforePublication);
      publish(staged.abs, output, () => {
        beforePublication();
        requirePrint(readOrdinary(staged.abs, VERSION_MAX_BYTES).sha256 === staged.sha256);
      });
      uncertain = true;
      fs.unlinkSync(staged.abs);
      recheck();
      requirePrint(readOrdinary(output, VERSION_MAX_BYTES).sha256 === staged.sha256);
      fs.mkdirSync(state, { mode: 0o700 });
      for (const name of ["workbench", "events"]) fs.renameSync(join(staged.state, name), join(state, name));
      const record = await evidence(root, approval, digest(intent), recheck);
      const { receipt } = record;
      requirePrint(receipt.documentId === staged.documentId && receipt.version === staged.version);
      requirePrint(receipt.sha256 === staged.sha256 && receipt.bytes === staged.bytes);
      exclusive(receiptFile, JSON.stringify(record));
      requirePrint(readOrdinary(receiptFile, 8192).data.equals(Buffer.from(JSON.stringify(record))));
      return { outcome: "printed", receipt };
    } finally {
      if (directory(stage) === stamp) fs.rmSync(stage, { recursive: true });
    }
  } catch {
    if (uncertain) return { outcome: "uncertain" };
    return { outcome: signal.aborted ? "stopped" : "refused" };
  }
}
