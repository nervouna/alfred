import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";

import { AssignmentSchema, ChoiceSchema, Gap, projectHistory } from "./history.ts";
import type { Adapter, Assignment, AuthorizedFact, Choice, ModelRequest, Outcome } from "./history.ts";

export { projectHistory };
export type { Adapter, Assignment, AuthorizedFact, Choice, ModelRequest, Outcome, PublicFact } from "./history.ts";

const ProposalSchema = z.object({
  id: z.uuid(), assignment: AssignmentSchema, choice: ChoiceSchema, expiresAt: z.int().nonnegative(),
});
export type Proposal = z.infer<typeof ProposalSchema>;

const Decision = z.enum(["pending", "accept", "reject", "superseded"]);
const Trial = z.enum(["untried", "running", "passed", "unexpected", "timeout", "transport", "refusal"]);
const Status = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready") }),
  z.object({ status: z.literal("running"), id: z.uuid() }),
  z.object({
    status: z.literal("blocked"), id: z.uuid(),
    reason: z.enum(["missing-selection", "unavailable", "unauthorized", "invalid", "gaps", "timeout", "refusal", "transport"]),
    gaps: z.array(Gap).optional(),
  }),
]);
export type TurnState = z.infer<typeof Status> & { choice: Choice | null };

export type AttemptResult =
  | (TurnState & { answer?: never; attemptId?: never })
  | { status: "ready"; choice: Choice; answer: string; attemptId: string };

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid model record");
  return parsed.data;
}

function stored<T>(schema: z.ZodType<T>, value: SQLOutputValue | undefined): T {
  try {
    if (typeof value === "string") return checked(schema, JSON.parse(value));
  } catch {
    throw new Error("Invalid model record");
  }
  throw new Error("Missing model record");
}

function scope({ principal, bot, conversation, role }: Assignment) {
  return JSON.stringify([principal, bot, conversation, role]);
}

async function invoke(adapter: Adapter, request: ModelRequest, id: string): Promise<Outcome> {
  try {
    const result = await adapter.invoke(request, id);
    if (result.kind === "answer") {
      const text = result.text;
      if (typeof text === "string") return { kind: "answer", text };
    }
    if (result.kind === "refusal") return { kind: "refusal", text: result.text };
    if (result.kind === "timeout") return { kind: "timeout" };
  } catch {
    return { kind: "transport" };
  }
  return { kind: "transport" };
}

export class ModelPolicy {
  readonly #db: DatabaseSync;
  readonly #clock: () => number;

  constructor(db: DatabaseSync, clock: () => number = Date.now) {
    this.#db = db;
    this.#clock = clock;
    this.#write(() => {
      db.exec("CREATE TABLE IF NOT EXISTS model_version(version INTEGER NOT NULL) STRICT");
      const rows = db.prepare("SELECT version FROM model_version").all();
      if (rows.length === 1 && rows[0]?.version === 1) return;
      if (rows.length > 0) throw new Error("Unsupported model version");
      db.exec(`
        CREATE TABLE model_proposals(
          sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, card TEXT NOT NULL,
          decision TEXT NOT NULL DEFAULT 'pending', trial TEXT NOT NULL DEFAULT 'untried'
        ) STRICT;
        CREATE INDEX model_choices ON model_proposals(scope, decision);
        CREATE TABLE model_turns(
          scope TEXT NOT NULL, turn TEXT NOT NULL, proposal TEXT REFERENCES model_proposals(id),
          state TEXT NOT NULL, PRIMARY KEY(scope, turn)
        ) STRICT;
        INSERT INTO model_version VALUES (1);
      `);
    });
  }

  #write<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  propose(assignment: Assignment, choice: Choice, expiresAt: number): Proposal {
    const card = checked(ProposalSchema, { id: randomUUID(), assignment, choice, expiresAt });
    return this.#write(() => {
      const key = scope(card.assignment);
      this.#db.prepare("UPDATE model_proposals SET decision = 'superseded' WHERE scope = ? AND decision = 'pending'").run(key);
      this.#db.prepare("INSERT INTO model_proposals(id, scope, card) VALUES (?, ?, ?)").run(card.id, key, JSON.stringify(card));
      return card;
    });
  }

  proposal(assignment: Assignment, id: string) {
    const target = checked(AssignmentSchema, assignment);
    const row = this.#db.prepare("SELECT card, decision, trial FROM model_proposals WHERE id = ? AND scope = ?").get(id, scope(target));
    if (!row) return undefined;
    const proposal = stored(ProposalSchema, row.card);
    if (proposal.assignment.turn !== target.turn) return undefined;
    return { proposal, decision: checked(Decision, row.decision), trial: checked(Trial, row.trial) };
  }

  #pending(card: Proposal) {
    const parsed = ProposalSchema.safeParse(card);
    if (!parsed.success) return undefined;
    const { assignment, id, expiresAt } = parsed.data;
    const current = this.proposal(assignment, id);
    if (current?.decision !== "pending" || JSON.stringify(current.proposal) !== JSON.stringify(parsed.data)) return undefined;
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0 || now >= expiresAt) return undefined;
    return current;
  }

  async ownerTrial(card: Proposal, adapter: Adapter): Promise<boolean> {
    const proposal = this.#write(() => {
      const current = this.#pending(card);
      if (current?.trial !== "untried") return undefined;
      const { provider, model } = current.proposal.choice;
      if (provider !== adapter.provider || model !== adapter.model || !adapter.capabilities.includes("text")) return undefined;
      this.#db.prepare("UPDATE model_proposals SET trial = 'running' WHERE id = ?").run(current.proposal.id);
      return current.proposal;
    });
    if (!proposal) return false;
    const { provider, model } = proposal.choice;
    const result = await invoke(adapter, {
      provider, model, maxOutputTokens: 16,
      facts: [{ kind: "text", ref: "trial", speaker: "owner", text: "Reply with READY." }],
    }, proposal.id);
    let outcome: z.infer<typeof Trial>;
    if (result.kind === "answer") outcome = result.text === "READY" ? "passed" : "unexpected";
    else outcome = result.kind;
    this.#write(() => this.#db.prepare("UPDATE model_proposals SET trial = ? WHERE id = ?").run(outcome, proposal.id));
    return true;
  }

  ownerDecision(card: Proposal, decision: "accept" | "reject"): boolean {
    return this.#write(() => {
      const current = this.#pending(card);
      if (!current || (decision !== "accept" && decision !== "reject")) return false;
      const { id, assignment } = current.proposal;
      if (decision === "accept" && (current.trial === "running" || this.inspect(assignment)?.choice)) return false;
      this.#db.prepare("UPDATE model_proposals SET decision = ? WHERE id = ?").run(decision, id);
      if (decision === "accept") this.#bind(assignment, id);
      return true;
    });
  }

  #bind(assignment: Assignment, id: string | undefined): void {
    const state = id ? { status: "ready" } : { status: "blocked", reason: "missing-selection", id: randomUUID() };
    this.#db.prepare(`
      INSERT INTO model_turns(scope, turn, proposal, state) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, turn) DO UPDATE SET proposal = excluded.proposal WHERE model_turns.proposal IS NULL
    `).run(scope(assignment), assignment.turn, id ?? null, JSON.stringify(state));
  }

  inspect(assignment: Assignment): TurnState | undefined {
    const target = checked(AssignmentSchema, assignment);
    const row = this.#db.prepare(`
      SELECT t.state, t.proposal, p.card FROM model_turns t
      LEFT JOIN model_proposals p ON p.id = t.proposal AND p.scope = t.scope AND p.decision = 'accept'
      WHERE t.scope = ? AND t.turn = ?
    `).get(scope(target), target.turn);
    if (!row) return undefined;
    const choice = row.proposal === null ? null : stored(ProposalSchema, row.card).choice;
    return { choice, ...stored(Status, row.state) };
  }

  #pin(assignment: Assignment): TurnState {
    const existing = this.inspect(assignment);
    if (existing) return existing;
    let selection;
    if (assignment.role === "primary") {
      selection = this.#db.prepare(`
        SELECT id FROM model_proposals WHERE scope = ? AND decision = 'accept' ORDER BY sequence DESC LIMIT 1
      `).get(scope(assignment));
    }
    this.#bind(assignment, selection ? checked(z.uuid(), selection.id) : undefined);
    return this.inspect(assignment)!;
  }

  pin(assignment: Assignment): TurnState {
    return this.#write(() => this.#pin(checked(AssignmentSchema, assignment)));
  }

  #save(assignment: Assignment, state: z.infer<typeof Status>): TurnState {
    this.#db.prepare("UPDATE model_turns SET state = ? WHERE scope = ? AND turn = ?")
      .run(JSON.stringify(state), scope(assignment), assignment.turn);
    return this.inspect(assignment)!;
  }

  resume(assignment: Assignment, id: string): boolean {
    const target = checked(AssignmentSchema, assignment);
    return this.#write(() => {
      const current = this.inspect(target);
      if (!current?.choice || current.status === "ready" || current.id !== id) return false;
      this.#save(target, { status: "ready" });
      return true;
    });
  }

  async attempt(assignment: Assignment, facts: readonly AuthorizedFact[], adapter: Adapter): Promise<AttemptResult> {
    const target = checked(AssignmentSchema, assignment);
    const id = randomUUID();
    const start = this.#write(() => {
      const current = this.#pin(target);
      if (current.status !== "ready" || !current.choice) return current;
      const projection = projectHistory(target, current.choice, facts, adapter);
      if (projection.status === "blocked") return this.#save(target, { ...projection, id });
      this.#save(target, { status: "running", id });
      return projection;
    });
    if (!("request" in start)) return start;
    const result = await invoke(adapter, start.request, id);
    return this.#write(() => {
      const current = this.inspect(target)!;
      if (current.status !== "running" || current.id !== id) return current;
      if (result.kind !== "answer") return this.#save(target, { status: "blocked", id, reason: result.kind });
      const saved = this.#save(target, { status: "ready" });
      if (saved.status !== "ready" || !saved.choice) return saved;
      return { status: "ready", choice: saved.choice, answer: result.text, attemptId: id };
    });
  }
}
