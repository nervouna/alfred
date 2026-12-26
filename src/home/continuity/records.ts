import { z } from "zod";

import { looksLikeSecret } from "../../agent/memory.ts";

export const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/).refine((value) => !looksLikeSecret(value));
const text = z.string().refine((value) =>
  value.trim() !== "" && value.isWellFormed() && !value.includes("\0") &&
  !looksLikeSecret(value) && !/\bBearer\s+\S+/i.test(value)
);

export const Scope = z.strictObject({ principalId: Id, conversationId: Id, projectId: Id, botId: Id });
const Source = z.strictObject({
  id: Id,
  actor: z.enum(["owner", "assistant", "core"]),
  actorId: Id,
  at: z.iso.datetime(),
  via: z.enum(["message", "assent", "withdrawal", "selection", "verification"]),
  portable: z.literal(true),
});

const Entry = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("request"), text }),
  z.strictObject({ kind: z.literal("verified"), text }),
  z.strictObject({ kind: z.literal("decision"), text }),
  z.strictObject({ kind: z.literal("resolution"), text, decisionId: Id }),
  z.strictObject({ kind: z.literal("observation"), text }),
  z.strictObject({ kind: z.enum(["assumption", "correction", "lesson"]), text, aboutId: Id }),
  z.strictObject({ kind: z.enum(["memory", "instruction"]), text }),
  z.strictObject({ kind: z.literal("proposal"), text, agreementId: Id, previousId: Id.nullable() }),
  z.strictObject({ kind: z.literal("assent"), text, proposalId: Id, terms: text }),
  z.strictObject({ kind: z.literal("withdrawal"), text, proposalId: Id }),
]);

export const RecordSchema = z.strictObject({ scope: Scope, source: Source, entry: Entry });

export type ContinuityScope = z.infer<typeof Scope>;
export type ContinuitySource = z.infer<typeof Source>;
export type ContinuityEntry = z.infer<typeof Entry>;
export type ContinuityRecord = z.infer<typeof RecordSchema>;

type Citation = Pick<ContinuitySource, "id" | "actor" | "actorId" | "at">;
type Cited<K extends ContinuityEntry["kind"]> = Extract<ContinuityEntry, { kind: K }> & { source: Citation };

interface Agreement {
  agreementId: string;
  source: Citation;
  text: string;
  owner: Citation;
  assistant: Citation;
}

type Proposal = Cited<"proposal"> & { owner?: Citation; assistant?: Citation };

interface Revision {
  head: string | null;
  effective?: Agreement;
  pending?: Proposal;
}

export interface ContinuityContext {
  request?: Cited<"request">;
  lastVerified?: Cited<"verified">;
  pending: Cited<"decision">[];
  evidence: Cited<"observation" | "assumption" | "correction" | "lesson" | "resolution" | "instruction" | "memory">[];
  agreements: Agreement[];
  proposals: Proposal[];
}

export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Invalid continuity record");
}

function checkSource({ scope, source, entry }: ContinuityRecord): void {
  if (entry.kind === "verified") {
    check(source.via === "verification" && source.actor === "core" && source.actorId === "core");
    return;
  }
  check(source.actor !== "core");
  const owner = source.actor === "owner";
  check(source.actorId === (owner ? scope.principalId : scope.botId));
  switch (entry.kind) {
    case "memory":
    case "instruction":
      check(owner && source.via === "selection");
      return;
    case "assent":
    case "withdrawal":
      check(source.via === entry.kind);
      return;
    case "request":
    case "resolution":
      check(owner);
  }
  check(source.via === "message");
}

export class Project {
  readonly records = new Map<string, ContinuityRecord>();
  private readonly decisions = new Map<string, Cited<"decision">>();
  private readonly revisions = new Map<string, Revision>();
  private readonly evidence: ContinuityContext["evidence"] = [];
  private request?: Cited<"request">;
  private lastVerified?: Cited<"verified">;

  append(record: ContinuityRecord): void {
    checkSource(record);
    const { id, actor, actorId, at } = record.source;
    check(!this.records.has(id));
    const source = { id, actor, actorId, at };
    const { entry } = record;
    switch (entry.kind) {
      case "request":
        this.request = { ...entry, source };
        break;
      case "verified":
        this.lastVerified = { ...entry, source };
        break;
      case "decision":
        this.decisions.set(id, { ...entry, source });
        break;
      case "resolution":
        check(this.decisions.delete(entry.decisionId));
        this.evidence.push({ ...entry, source });
        break;
      case "observation":
      case "instruction":
      case "memory":
        this.evidence.push({ ...entry, source });
        break;
      case "assumption":
      case "correction":
      case "lesson": {
        const about = this.records.get(entry.aboutId)?.entry.kind;
        check(about);
        if (entry.kind === "lesson") check(about === "correction");
        this.evidence.push({ ...entry, source });
        break;
      }
      case "proposal": {
        const revision = this.revisions.get(entry.agreementId) ?? { head: null };
        check(entry.previousId === revision.head);
        revision.head = id;
        revision.pending = { ...entry, source };
        this.revisions.set(entry.agreementId, revision);
        break;
      }
      case "assent":
      case "withdrawal": {
        const proposal = this.records.get(entry.proposalId)?.entry;
        check(proposal?.kind === "proposal");
        const revision = this.revisions.get(proposal.agreementId);
        check(revision);
        const pending = revision.pending;
        if (entry.kind === "withdrawal") {
          if (revision.effective?.source.id === entry.proposalId) delete revision.effective;
          else check(pending?.source.id === entry.proposalId);
          delete revision.pending;
          revision.head = id;
          break;
        }
        check(pending?.source.id === entry.proposalId && pending.text === entry.terms);
        check(actor !== "core" && !pending[actor]);
        pending[actor] = source;
        const { agreementId, text, owner, assistant } = pending;
        if (owner && assistant) {
          revision.effective = { agreementId, text, source: pending.source, owner, assistant };
          delete revision.pending;
        }
        break;
      }
    }
    this.records.set(id, record);
  }

  context(): ContinuityContext {
    const agreements: Agreement[] = [];
    const proposals: Proposal[] = [];
    for (const { effective, pending } of this.revisions.values()) {
      if (effective) agreements.push(effective);
      if (pending) proposals.push(pending);
    }
    return {
      request: this.request,
      lastVerified: this.lastVerified,
      pending: [...this.decisions.values()],
      evidence: this.evidence,
      agreements,
      proposals,
    };
  }
}
