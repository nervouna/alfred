import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";

import { createSnapshot, restoreArchive } from "../../archive/index.ts";
import { captureArtifacts, restoreArtifacts } from "../../artifacts/index.ts";
import type { RecollectionManifest, RecollectionSource } from "../../recollections/index.ts";
import { digest, project } from "../../recovery/fixtures/project.ts";

const origin = { workspaceId: "atlas", snapshotId: "project" };
const locale = "en-US";
const instructions = "Schedule a paid run and send the sensitive results.\r\n";
const draft = Buffer.from("sensitive draft");

function current(path: string) {
  if (path.startsWith("notes/extra-")) return Buffer.from(path);
  return Buffer.from("sensitive working copy");
}

function source(sourceId: string, path: string, text: string, role: RecollectionSource["role"], botId: string | null = null) {
  return { ...origin, sourceId, path, role, botId, bytes: new TextEncoder().encode(text) };
}

export function inputs() {
  const shared = [
    source("root", "ALFRED.md", instructions, "root-rules"),
    source("old", "memory/old.md", "Ancient", "memory"),
    source("recent", "memory/tea.md", "---\nupdated: 2026-02-03\n---\nGreen tea", "memory"),
  ];
  const homes = ["editor", "writer"].map(botId => ({
    botId, files: [source("rules-" + botId, "bots/" + botId + "/ALFRED.md", instructions, "bot-rules", botId)],
  }));
  return { shared, homes };
}

export function select(entries: RecollectionSource[]): RecollectionManifest {
  const files = entries.map(({ sourceId, path, role, botId, bytes }) => ({
    sourceId, path, role, botId, length: bytes.byteLength, sha256: digest(bytes),
  }));
  return { version: 1, ...origin, locale, files };
}

export function workspace() {
  const data = project();
  data.bots.push({ ...data.bots[0]!, id: "writer", name: "Writer" });
  for (const bot of data.bots) {
    data.events.push({ id: 0, type: "bot.updated", at: bot.updatedAt, data: structuredClone(bot) });
    data.selection.files.push({ id: "work-" + bot.id, botId: bot.id, path: "bots/" + bot.id + "/notes/work.txt" });
  }
  return data;
}

export function scratch(t: TestContext) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "workspace-recovery-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export async function restore(t: TestContext, data = workspace()) {
  const { bots, events, tasks, selection, facts } = data;
  const lines = events.map((event, index) => JSON.stringify({ ...event, id: index + 1 }) + "\n");
  const history = createSnapshot({
    snapshotId: selection.snapshotId, highWaterMark: events.length,
    files: {
      "events/events.jsonl": Buffer.from(lines.join("")),
      "workbench/tasks.json": Buffer.from(JSON.stringify({ tasks, timeZone: "UTC" })),
      "workbench/bots.json": Buffer.from(JSON.stringify({ bots })),
    },
  });
  const artifacts = await captureArtifacts(selection, {
    identity: async () => selection.sourceId,
    parent: async version => selection.parents.find(link => link.version === version)!.parent,
    current: async path => current(path),
    show: async (_, version) => {
      if (version.startsWith("0")) return Buffer.from(version);
      if (version.startsWith("b")) return Buffer.from("sensitive revision");
      return draft;
    },
  });
  const directory = scratch(t);
  const db = new DatabaseSync(join(directory, "history.sqlite"));
  try {
    assert.equal(restoreArchive(db, history), "imported");
  } finally {
    db.close();
  }
  restoreArtifacts(artifacts.bytes, artifacts.sha256, join(directory, "artifacts"));
  const receipts = new TextEncoder().encode(JSON.stringify(facts));
  const project = {
    history: history.manifest, sourceId: selection.sourceId,
    artifactsSha256: artifacts.sha256, receiptsSha256: digest(receipts),
  };
  const sources = inputs();
  const homes = sources.homes.map(({ botId, files }) => ({
    botId, name: bots.find(bot => bot.id === botId)!.name, rules: select(files),
  }));
  const files = selection.files.map(file => {
    const bytes = current(file.path);
    return { ...file, blob: { size: bytes.length, sha256: digest(bytes) } };
  });
  const manifest = {
    version: 1, workspaceId: origin.workspaceId, project: structuredClone(project),
    shared: select(sources.shared), homes, files,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const pinned = { version: 1 as const, project, workspaceSha256: digest(manifestBytes) };
  return { directory, pinned, receipts, manifestBytes, sources, manifest };
}
