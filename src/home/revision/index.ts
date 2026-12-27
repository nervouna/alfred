import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";

import { RunSchema, type Annotation, type Document, type DocumentRevise, type DocumentUndo, type RevisionAccepted } from "../../api/schema.ts";
import type { DocumentReply } from "../../api/server.ts";
import { documentCommands } from "../../documents/commands.ts";
import { DocumentRefused, DocumentStore, documentKind, readDocumentFile } from "../../documents/store.ts";
import { Versions, VERSIONS_GIT_DIR } from "../../documents/versions.ts";
import type { EventLog } from "../../events.ts";
import { newRunId, readRunFile, readRunLog, runFileIds, RunRecorder } from "../../runs.ts";
import { STATE_DIR, WORKSPACE_DIR } from "../../store.ts";
import type { TurnHome } from "../turn/index.ts";
import { approval, type Correction, correction, readNote, replaceNote, requireRevision, scratch, stateRoot } from "./note.ts";

export type { Correction };

interface Host {
  directory: string;
  home: TurnHome;
  events: EventLog;
  approved: Correction;
  current(): Correction | undefined;
}

interface Batch {
  run: RunRecorder;
  annotation: Annotation;
  binding: string;
  original: ReturnType<typeof readNote>;
  edited: string;
  status: "queued" | "running" | "uncertain" | "done" | "failed" | "stopped" | "undone";
  revised?: { version: string; note: ReturnType<typeof readNote>; answer: Annotation };
}

const refused = { ok: false, status: 409, error: "Revision unavailable" } as const;
const interrupted = { ok: false, status: 500, error: "Revision interrupted. Check its records before proceeding." } as const;
const bindingFile = join(STATE_DIR, "revision.json");
const pendingFile = join(STATE_DIR, "pending-revision.json");
const completedFile = join(STATE_DIR, "revision-completed");

function evidenceText(file: string, limit: number) {
  const stat = fs.lstatSync(file);
  requireRevision(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o177) && stat.size > 0 && stat.size <= limit);
  return fs.readFileSync(file, "utf8");
}

export function openRevision({ directory, home, events, approved, current }: Host) {
  const state = stateRoot(directory);
  const root = scratch();
  const proposal = approval(approved);
  const { command, path, reply, deviceId } = proposal;
  const { documentId, version } = command;
  const store = new DocumentStore({ events });
  const selected = structuredClone(store.get(documentId));
  const history = store.versions(documentId);
  let batch: Batch | undefined;
  let pinned: ReturnType<typeof readNote> | undefined;

  function unresolved() {
    if (stateRoot(directory) !== state || fs.existsSync(pendingFile)) return true;
    const latest = store.versions(documentId)?.[0];
    if (latest?.reason === "revised" && !fs.existsSync(completedFile)) return true;
    if (batch) return batch.status === "uncertain";
    return readDocumentFile().annotations.some(item => item.state === "submitted") || readRunLog().some(run => run.status === "lost");
  }

  function authorize() {
    requireRevision(same(current(), proposal) && Date.now() < proposal.expiresAt);
    requireRevision(home.authorizeApp(deviceId) && stateRoot(directory) === state && scratch() === root);
  }

  function publishing(runId: string, action: "revise" | "undo") {
    const pending = JSON.stringify({ action, runId, documentId });
    fs.writeFileSync(pendingFile, pending, { mode: 0o600, flag: "wx", flush: true });
    if (batch) batch.status = "uncertain";
  }

  function settle(runId: string, action: "revise" | "undo") {
    requireRevision(evidenceText(pendingFile, 256) === JSON.stringify({ action, runId, documentId }));
    fs.unlinkSync(pendingFile);
  }

  function checkStore(document: Document, annotations: Annotation[]) {
    const persisted = readDocumentFile();
    requireRevision(persisted.documents.length === 1 && same(persisted.annotations, annotations));
    requireRevision(same(persisted.documents[0], { document, versions: store.versions(documentId) }));
    requireRevision(same(store.get(documentId), document) && same(store.annotations(documentId), annotations));
  }

  function checkOriginal(annotations: Annotation[]) {
    requireRevision(selected && selected.version === version && selected.path === path && selected.kind === documentKind(path));
    requireRevision(!selected.botId && !selected.taskId && history?.length === 1 && history[0]?.reason === "delivered");
    requireRevision(history[0].version === version && same(history, store.versions(documentId)));
    checkStore(selected, annotations);
  }

  function evidence(item: Batch) {
    requireRevision(stateRoot(directory) === state);
    requireRevision(evidenceText(bindingFile, 64 * 1024) === item.binding);
    const saved = readRunFile(item.run.id);
    requireRevision(saved && JSON.stringify(saved) === JSON.stringify(item.run.record));
    const trail = events.readSince(0);
    const submitted = trail[1];
    requireRevision(submitted?.type === "annotation.updated" && same(submitted.data, item.annotation));
    const latest = trail.findLast(event => event.type === "run.updated");
    requireRevision(latest?.type === "run.updated" && same(latest.data, RunSchema.parse(saved)));
    const queued = trail[2];
    requireRevision(queued?.type === "run.updated" && queued.data.id === item.run.id && queued.data.status === "queued");
    if (saved.status !== "queued") {
      const running = trail[3];
      requireRevision(running?.type === "run.updated" && running.data.id === item.run.id && running.data.status === "running");
    }
    const records = readRunLog().filter(run => run.id === item.run.id);
    if (item.run.record.status === "done") {
      const { steps, updatedAt, ...record } = item.run.record;
      requireRevision(records.length === 1 && JSON.stringify(records[0]) === JSON.stringify(record));
    } else {
      requireRevision(records.length === 0);
    }
    return trail;
  }

  function checkPending(item: Batch) {
    evidence(item);
    checkOriginal([item.annotation]);
  }

  function checkRevised(item: Batch) {
    const trail = evidence(item);
    const { revised } = item;
    const document = store.get(documentId);
    const [latest, ...previous] = store.versions(documentId) ?? [];
    requireRevision(revised && selected && document && latest && same(history, previous));
    requireRevision(latest.version === revised.version && latest.reason === "revised" && latest.runId === item.run.id);
    const changed = trail[4];
    const resolved = trail[5];
    requireRevision(changed?.type === "document.updated" && same(changed.data, document));
    requireRevision(resolved?.type === "annotation.updated" && same(resolved.data, revised.answer));
    checkStore({ ...selected, version: revised.version, updatedAt: latest.at }, [revised.answer]);
    requireRevision(same(readNote(path), revised.note));
  }

  function fingerprint(runId: string, note: ReturnType<typeof readNote>) {
    const evidence = {
      proposal, root, state, note, binding: evidenceText(bindingFile, 64 * 1024),
      run: readRunFile(runId), log: readRunLog(), documents: readDocumentFile(), trail: events.readSince(0),
    };
    return createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
  }

  function completed() {
    authorize();
    const [revision, delivery] = store.versions(documentId) ?? [];
    requireRevision(revision?.reason === "revised" && revision.runId && !unresolved());
    requireRevision(delivery?.reason === "delivered" && delivery.version === version);
    const note = readNote(path);
    requireRevision(evidenceText(completedFile, 64) === fingerprint(revision.runId, note));
    return { note, runId: revision.runId, version: revision.version };
  }

  class UndoHistory extends Versions {
    override async restore(parent: string, paths: string[]) {
      requireRevision(parent === version && same(paths, [path]));
      const bytes = await this.show(parent, path);
      const head = await this.head();
      const { note, runId, version: revised } = completed();
      requireRevision(bytes && bytes.length <= 4096 && head === revised);
      const original = bytes.toString("utf8");
      requireRevision(bytes.equals(Buffer.from(original)));
      requireRevision(correction(original, proposal, value => home.containsCredential(value)) === note.text);
      replaceNote(path, note, original, completed, () => publishing(runId, "undo"));
    }
  }

  const versions = new UndoHistory({ workspace: WORKSPACE_DIR, gitDir: VERSIONS_GIT_DIR });

  function recorder(id: string) {
    return new RunRecorder({ id, documentId, kind: "revision", title: "Revise note", queued: true, events });
  }

  function releaseAdmission(runId: string, run?: RunRecorder) {
    requireRevision(stateRoot(directory) === state);
    const fresh = new DocumentStore({ events });
    if (fresh.revisionOf(documentId) !== runId) return;
    const [annotation] = fresh.annotations(documentId);
    requireRevision(annotation?.version === version && annotation.runId === runId);
    requireRevision(same({ target: annotation.target, comment: annotation.comment }, command.annotations[0]));
    fresh.finishRevision(runId, "failed");
    (run ?? recorder(runId)).finish("failed");
  }

  function reviseDocument(request: DocumentRevise): DocumentReply<RevisionAccepted> {
    let id: string | undefined;
    let run: RunRecorder | undefined;
    try {
      authorize();
      requireRevision(!batch && same(request, command) && !fs.existsSync(bindingFile) && !unresolved());
      checkOriginal([]);
      const delivered = events.readSince(0)[0];
      requireRevision(delivered?.type === "document.updated" && same(delivered.data, selected) && events.lastId() === 1);
      requireRevision(readRunLog().length === 0 && runFileIds().length === 0);
      const original = readNote(path);
      requireRevision(same(pinned, original));
      const edited = correction(original.text, proposal, value => home.containsCredential(value));
      id = newRunId();
      const [annotation] = store.submit({ ...command, runId: id });
      requireRevision(annotation);
      run = recorder(id);
      const binding = JSON.stringify({ proposal, annotation, root, state, identity: original.identity });
      fs.writeFileSync(bindingFile, binding, { mode: 0o600, flag: "wx", flush: true });
      const queued: Batch = { run, annotation, binding, original, edited, status: "queued" };
      checkPending(queued);
      batch = queued;
      return { ok: true, body: { runId: id, annotations: [structuredClone(annotation)] } };
    } catch (error) {
      if (error instanceof DocumentRefused) return { ok: false, status: error.status, error: error.message };
      if (!id) return refused;
      try {
        releaseAdmission(id, run);
      } catch {
        return interrupted;
      }
      return interrupted;
    }
  }

  const lane = documentCommands({ reviseDocument }, { store, versions });

  async function revise(request: DocumentRevise) {
    try {
      authorize();
      requireRevision(!batch && same(request, command) && !fs.existsSync(bindingFile) && !unresolved());
      checkOriginal([]);
      const original = readNote(path);
      pinned ??= original;
      requireRevision(same(pinned, original));
      const bytes = await versions.show(version, path);
      requireRevision(bytes?.equals(Buffer.from(original.text)) && await versions.head() === version);
      requireRevision(same(readNote(path), original));
      return lane.revise(request);
    } catch {
      return refused;
    }
  }

  function finish(item: Batch, status: "failed" | "stopped") {
    try {
      checkPending(item);
      item.status = status;
      store.finishRevision(item.run.id, status);
      item.run.finish(status);
      return status;
    } catch {
      item.status = "uncertain";
      if (stateRoot(directory) !== state) return item.status;
      item.run.finish("lost");
      try {
        checkOriginal([item.annotation]);
        store.finishRevision(item.run.id, status);
      } catch {
        return item.status;
      }
      return item.status;
    }
  }

  function stop(runId: string) {
    const item = batch;
    if (!item || item.run.id !== runId || (item.status !== "queued" && item.status !== "running")) return false;
    return finish(item, "stopped") === "stopped";
  }

  async function apply(runId: string) {
    const item = batch;
    if (!item || item.status !== "queued" || item.run.id !== runId) return "refused";
    const status = () => item.status;
    try {
      checkPending(item);
      item.status = "running";
      item.run.start();
      requireRevision(await versions.head() === version);
      replaceNote(path, item.original, item.edited, () => {
        authorize();
        checkPending(item);
        requireRevision(item.status === "running");
      }, () => publishing(runId, "revise"));
      const note = readNote(path);
      requireRevision(note.text === item.edited);
      const commit = await versions.commit("Run " + runId + ": revise note", { paths: [path] });
      requireRevision(commit && same(commit.files, [path]));
      requireRevision(await versions.parent(commit.version) === version);
      requireRevision((await versions.show(commit.version, path))?.equals(Buffer.from(item.edited)));
      requireRevision(await versions.head() === commit.version);
      authorize();
      checkPending(item);
      requireRevision(same(readNote(path), note));
      store.recordVersion({ paths: [path], version: commit.version, at: new Date(commit.at), reason: "revised", runId });
      const answer = store.reply(item.annotation.id, runId, reply);
      requireRevision(!("refused" in answer) && answer.reply === reply && answer.state === "resolved");
      item.revised = { version: commit.version, note, answer };
      checkRevised(item);
      item.run.wrote(path, "Edit");
      item.run.finish("done");
      checkRevised(item);
      fs.writeFileSync(completedFile, fingerprint(runId, note), { mode: 0o600, flag: "wx", flush: true });
      settle(runId, "revise");
      item.status = "done";
      return item.status;
    } catch {
      const phase = status();
      if (phase === "stopped") return phase;
      if (phase !== "uncertain") return finish(item, "failed");
      item.run.finish("lost");
      return item.status;
    }
  }

  async function undo(request: DocumentUndo) {
    try {
      const { runId, version: revised } = completed();
      const expected = { type: "document.undo" as const, documentId, runId };
      requireRevision(same(request, expected));
      requireRevision(await versions.head() === revised);
      requireRevision(same(request, expected));
      const result = await lane.undo!(expected);
      if (!result.ok) return result;
      const restored = result.body.document.version;
      requireRevision(await versions.parent(restored) === revised && await versions.head() === restored);
      const original = await versions.show(version, path);
      requireRevision(original && (await versions.show(restored, path))?.equals(original));
      requireRevision(original.equals(Buffer.from(readNote(path).text)));
      const [annotation] = store.annotations(documentId);
      const trail = events.readSince(0);
      const submitted = trail[1];
      requireRevision(submitted?.type === "annotation.updated" && submitted.data.runId === runId);
      requireRevision(annotation?.id === submitted.data.id && annotation.returnReason === "undone" && annotation.reply === reply);
      checkStore(result.body.document, [annotation]);
      const changed = trail[7];
      const returned = trail[8];
      requireRevision(changed?.type === "document.updated" && same(changed.data, result.body.document));
      requireRevision(returned?.type === "annotation.updated" && same(returned.data, annotation));
      settle(runId, "undo");
      if (batch) batch.status = "undone";
      return result;
    } catch {
      return unresolved() ? interrupted : refused;
    }
  }

  return { documents: { revise, undo }, apply, stop, unresolved };
}
