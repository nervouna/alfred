import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { renderPdf } from "../../pdf.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import type { OperationRun } from "../operations/policy.ts";
import { printNote, reviewNote, type PrintApproval, type PrintHost } from "./index.ts";

export const request = { operationId: "print-1", source: "notes/entry.md", output: "reports/entry.pdf" };
export const note = "# 草稿\n\nCafé 墨水\n\n![Remote](https://example.invalid/link.png)\n";
export const pdf = Buffer.from("%PDF-1.7\nsynthetic recorded page\n%%EOF\n");

export function hash(content: string | Buffer) {
  return createHash("sha256").update(content).digest("hex");
}

export function scratch() {
  return fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), "home-print-"));
}

export function fixture(t: TestContext, root = scratch(), text = note) {
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const source = join(workspace, request.source);
  const output = join(workspace, request.output);
  const state = join(root, "state");
  for (const dir of [workspace, join(workspace, "notes"), join(workspace, "reports")]) {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  fs.writeFileSync(source, text, { mode: 0o600 });
  const devices = new DeviceStore(join(root, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("tablet");
  const run: OperationRun = {
    principal: "owner", runId: "k7m2qa", conversationId: "chat-1", botId: "alfred", actor: "main",
    active: true, attended: true, authenticatedOwner: true, pdfDocuments: false,
    tools: ["Read", "mcp__alfred__render_pdf", "mcp__alfred__deliver"],
  };
  const live = { deviceId: owner.id, run, revision: 1 };
  const recording: string[] = [];
  const controller = new AbortController();
  let approval: PrintApproval | undefined;
  let now = 1000;
  const host: PrintHost & { render: typeof renderPdf } = {
    root,
    now: () => now,
    current: () => live,
    approved: () => approval,
    authorizeApp: (id) => {
      const device = new DeviceStore(join(root, "devices")).authenticate(owner.token);
      return device?.id === id && !device.role;
    },
    containsCredential: (value) => [owner, other].some(device => value.includes(device.token)),
    render: async (selected, file, { root: renderRoot, signal }) => {
      assert.equal(signal, controller.signal);
      assert.equal(fs.existsSync(output), false);
      assert.ok(!renderRoot.startsWith(workspace));
      assert.deepEqual(fs.readdirSync(renderRoot), ["note.md"]);
      assert.equal(selected, join(renderRoot, "note.md"));
      assert.ok(!file.startsWith(renderRoot));
      recording.push(fs.readFileSync(selected, "utf8"));
      fs.writeFileSync(file, pdf, { mode: 0o600 });
      return { bytes: pdf.length };
    },
  };
  function approve() {
    const review = reviewNote(host, request);
    assert.ok(review);
    assert.equal(review.text, text);
    approval = structuredClone(review.approval);
    return review.approval;
  }
  function execute(value: unknown = request) {
    return printNote(host, value, controller.signal);
  }
  return {
    root, workspace, state, source, output, host, live, controller, devices, owner, other, recording, approve, execute,
    expire: () => { now += 60 * 60 * 1000; },
    revoke: () => { approval = undefined; },
  };
}
