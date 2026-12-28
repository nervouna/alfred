import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { looksLikeSecret } from "../../agent/memory.ts";
import { DEFAULT_BOT_ID as bot } from "../../api/schema.ts";
import { ContinuityStore } from "../continuity/store.ts";
import type { JournalEvent } from "../journal/index.ts";
import type { Assignment, AuthorizedFact, Choice, PublicFact } from "../models/index.ts";
import type { OperationResult } from "../operations/index.ts";
import { writeCall } from "../operations/policy.ts";

const answer = z.strictObject({ kind: z.literal("answer"), text: z.string().min(1) });

export class PrivateAnswer extends Error {}

export function scope(principalId: string) {
  return { principalId, conversationId: bot, projectId: "scratch", botId: bot };
}

export class History {
  readonly db: DatabaseSync;
  readonly store: ContinuityStore;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.store = new ContinuityStore(db);
    db.exec(`CREATE TABLE IF NOT EXISTS turn_calls (
      id TEXT PRIMARY KEY, run TEXT NOT NULL, request TEXT NOT NULL, phase TEXT NOT NULL,
      response TEXT, UNIQUE(request, phase)
    ) STRICT`);
    db.exec(`CREATE TABLE IF NOT EXISTS turn_devices (
      run TEXT NOT NULL, action TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY (run, action)
    ) STRICT`);
  }

  readTurns() {
    const runs = new Set<string>();
    const markers = this.db.prepare(`
      SELECT run FROM turn_devices WHERE action IN ('read', 'page', 'find', 'image', 'ask')
      UNION SELECT run FROM turn_calls WHERE phase = 'initial' AND json_extract(response, '$.kind') IN ('read', 'page', 'glob', 'grep', 'ask')
    `);
    for (const row of markers.iterate()) runs.add(String(row.run));
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'turn_reads'").get()) {
      for (const row of this.db.prepare("SELECT run FROM turn_reads").iterate()) runs.add(String(row.run));
    }
    return runs;
  }

  audit(run: string, action: "submit" | "answer" | "search" | "page" | "find" | "image" | "ask", device: string) {
    this.db.prepare(`
      INSERT INTO turn_devices VALUES (?, ?, ?)
      ON CONFLICT(run, action) DO UPDATE SET device = excluded.device
    `).run(run, action, device);
  }

  selectedDevice(run: string, action: "search" | "page" | "find" | "image" | "ask") {
    return this.db.prepare("SELECT device FROM turn_devices WHERE run = ? AND action = ?").get(run, action)?.device;
  }

  devices(run: string): { submit?: string; answer?: string } {
    const rows = this.db.prepare("SELECT action, device FROM turn_devices WHERE run = ? AND action IN ('submit', 'answer')").all(run);
    return Object.fromEntries(rows.map((row) => [row.action, row.device]));
  }

  begin(id: string, run: string, request: string, phase: string) {
    const inserted = this.db.prepare(`
      INSERT INTO turn_calls(id, run, request, phase) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(id, run, request, phase);
    return inserted.changes === 1;
  }

  attempts(run: string) {
    return this.db.prepare("SELECT id FROM turn_calls WHERE run = ? ORDER BY rowid").all(run).map((row) => String(row.id));
  }

  commit(id: string, response: string) {
    const written = this.db.prepare("UPDATE turn_calls SET response = ? WHERE id = ? AND response IS NULL")
      .run(response, id);
    if (written.changes !== 1) throw new Error("Model receipt missing");
  }

  result(request: string) {
    const row = this.db.prepare("SELECT response FROM turn_calls WHERE request = ? ORDER BY rowid DESC LIMIT 1").get(request);
    if (row?.response) return answer.safeParse(JSON.parse(String(row.response))).data;
  }

  call(run: string) {
    const row = this.db.prepare("SELECT response FROM turn_calls WHERE run = ? AND phase = 'initial' ORDER BY rowid DESC LIMIT 1").get(run);
    if (!row?.response) return;
    const response = JSON.parse(String(row.response));
    if (response.kind === "write") return writeCall({ name: "computer_write", input: response.input });
  }

  request(principal: string, event: JournalEvent, text: string) {
    this.store.record(scope(principal), {
      id: "request." + event.runId, actor: "owner", actorId: principal, via: "message", portable: true, at: event.at,
    }, { kind: "request", text });
  }

  verified(principal: string, event: JournalEvent, result: OperationResult) {
    const call = this.call(event.runId);
    if (!call || result.outcome !== "written") return;
    this.store.record(scope(principal), {
      id: "verified." + event.runId, actor: "core", actorId: "core", via: "verification", portable: true, at: event.at,
    }, { kind: "verified", text: JSON.stringify({ path: call.input.path, ...result }) });
  }

  #recover(principal: string, events: JournalEvent[], inspect: (runId: string) => OperationResult | undefined) {
    const stopped = new Set<string>();
    const recorded = new Set<string>();
    const results = new Map<number, OperationResult>();
    const last = this.store.context(scope(principal)).lastVerified;
    let lastProgress = 0;
    for (const event of events) {
      if (event.kind === "replied") recorded.add(event.runId);
      const progress = event.kind === "progress" && event.key === "tool";
      if (!progress && (event.kind !== "stopped" || recorded.has(event.runId))) continue;
      const result = inspect(event.runId);
      if (result?.outcome === "uncertain") throw new Error("Write uncertain");
      if (progress && (!result || JSON.stringify(result) !== event.text)) throw new Error("Missing receipt");
      if (!result || (!progress && result.outcome !== "written" && result.outcome !== "failed")) {
        stopped.add(event.runId);
        continue;
      }
      if (last?.source.id === "verified." + event.runId) lastProgress = event.id;
      results.set(event.id, result);
      recorded.add(event.runId);
    }
    for (const event of events) {
      if (event.id <= lastProgress || (last && !lastProgress && event.at <= last.source.at)) continue;
      const result = results.get(event.id);
      if (result) this.verified(principal, event, result);
    }
    return { stopped, results };
  }

  #portable(assignment: Assignment, events: JournalEvent[], inspect: (runId: string) => OperationResult | undefined) {
    const project = scope(assignment.principal);
    const reads = this.readTurns();
    const { stopped, results } = this.#recover(assignment.principal, events, inspect);
    const context = this.store.context(project);
    const facts: PublicFact[] = [];
    const steered = new Map<string, string>();
    for (const event of events) {
      if (event.kind === "steered") steered.set(event.runId, event.text);
    }
    for (const agreement of context.agreements) {
      const { source, owner, assistant, text } = agreement;
      facts.push({ kind: "agreement", text, ref: source.id, citations: [source.id, owner.id, assistant.id] });
    }
    if (context.lastVerified) {
      const { source, text } = context.lastVerified;
      facts.push({ kind: "project", ref: source.id, text });
    }
    for (const pending of context.pending) {
      facts.push({ kind: "project", ref: pending.source.id, text: "Pending decision: " + pending.text });
    }
    for (const event of events) {
      const { runId } = event;
      if (stopped.has(runId) || (runId !== assignment.turn && reads.has(runId))) continue;
      if (event.kind === "claimed") {
        const ref = "request." + runId;
        const entry = this.store.inspect(project, ref)?.entry;
        if (entry?.kind !== "request") throw new Error("Missing request");
        facts.push({ kind: "text", ref, speaker: "owner", text: entry.text });
      }
      if (event.kind === "replied") {
        const text = steered.get(runId);
        if (!text || assignment.role !== "primary" || assignment.bot !== bot) throw new Error("Missing follow-up");
        facts.push({ kind: "text", ref: "first." + runId, speaker: "assistant", text: event.text });
        facts.push({ kind: "text", ref: "follow." + runId, speaker: "owner", text });
      }
      if (event.kind === "done" && (!steered.has(runId) || event.answer)) {
        facts.push({ kind: "text", ref: "answer." + runId, speaker: "assistant", text: event.text });
      }
      const result = results.get(event.id);
      if (result) {
        const call = this.call(runId);
        if (!call) throw new Error("Missing tool input");
        facts.push({
          kind: "tool", ref: result.operationId, name: call.name, input: { text: JSON.stringify(call.input) },
          outcome: { state: result.outcome === "written" ? "success" : "error", text: JSON.stringify(result) },
        });
        const extra = steered.get(runId);
        if (extra && runId === assignment.turn && assignment.role === "primary") {
          facts.push({ kind: "text", ref: "steer." + runId, speaker: "owner", text: extra });
        }
      }
    }
    return facts;
  }

  project(
    assignment: Assignment, choice: Choice, events: JournalEvent[], containsCredential: (value: string) => boolean,
    inspect: (runId: string) => OperationResult | undefined, read?: PublicFact,
    selected?: string | Extract<PublicFact, { kind: "text" }>[],
  ): AuthorizedFact[] {
    let facts: PublicFact[];
    if (selected === undefined) facts = this.#portable(assignment, events, inspect);
    else if (typeof selected === "string") {
      facts = [{ kind: "text", ref: "request." + assignment.turn, speaker: "owner", text: selected }];
    } else {
      if (read || assignment.bot === bot || assignment.conversation !== assignment.bot || assignment.role !== "primary") {
        throw new Error("Invalid direct assignment");
      }
      facts = selected;
    }
    if (read) facts.push(read);
    const disclosures: AuthorizedFact[] = [];
    for (const fact of facts) {
      const text = JSON.stringify(fact);
      let selected = fact;
      if (looksLikeSecret(text) || /\bBearer\s+\S+/i.test(text) || containsCredential(text)) {
        if (fact.kind !== "text" || fact.speaker !== "assistant") throw new Error("Private fact");
        const id = "exclude." + assignment.turn + "." + fact.ref;
        const excluded = events.some((item) => item.runId === assignment.turn && item.kind === "resumed" && item.decisionId === id);
        if (!excluded) throw new PrivateAnswer(fact.ref);
        selected = { ...fact, text: "Prior response " + fact.ref + " withheld by owner." };
      }
      disclosures.push({ assignment, provider: choice.provider, model: choice.model, fact: selected });
    }
    return disclosures;
  }
}
