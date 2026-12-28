import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const ref = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,255}$/);
const text = z.string().min(1);

export const AssignmentSchema = z.object({
  principal: ref, bot: ref, conversation: ref, role: z.enum(["primary", "specialist"]), turn: ref,
});
export type Assignment = z.infer<typeof AssignmentSchema>;

const Destination = z.object({ provider: ref, model: ref });
export const ChoiceSchema = Destination.extend({
  disclose: z.array(z.enum(["text", "tool", "agreement", "memory", "project", "media"])).min(1).readonly(),
});
export type Choice = z.infer<typeof ChoiceSchema>;

const Fact = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), ref, speaker: z.enum(["owner", "assistant"]), text }),
  z.object({
    kind: z.literal("tool"), ref, name: ref,
    input: z.object({ text }),
    outcome: z.discriminatedUnion("state", [
      z.object({ state: z.enum(["success", "error"]), text: z.string() }),
      z.object({ state: z.literal("uncertain") }),
    ]),
  }),
  z.object({ kind: z.literal("agreement"), ref, text, citations: z.array(ref).min(1).readonly() }),
  z.object({ kind: z.literal("memory"), ref, text, source: ref }),
  z.object({ kind: z.literal("project"), ref, text }),
  z.object({ kind: z.literal("media"), ref }),
]);
export type PublicFact = z.infer<typeof Fact>;

const Disclosure = Destination.extend({ assignment: AssignmentSchema, fact: Fact });
export type AuthorizedFact = z.infer<typeof Disclosure>;

export interface ModelRequest {
  provider: string;
  model: string;
  imageRef?: string;
  maxOutputTokens?: number;
  facts: Exclude<PublicFact, { kind: "media" }>[];
}

export type Outcome =
  | { kind: "answer"; text: string }
  | { kind: "refusal"; text: string }
  | { kind: "timeout" }
  | { kind: "transport" };

export interface Adapter {
  provider: string;
  model: string;
  capabilities: readonly ("text" | "tool" | "image")[];
  image?: { text: string; ref: string };
  invoke(request: ModelRequest, attemptId: string): Promise<Outcome>;
}

export const Gap = z.object({ ref, reason: z.enum(["unsupported", "uncertain"]) });

type Projection =
  | { status: "ready"; request: ModelRequest }
  | { status: "blocked"; reason: "gaps"; gaps: z.infer<typeof Gap>[] }
  | { status: "blocked"; reason: "unavailable" | "unauthorized" | "invalid" };

export function projectHistory(
  assignment: Assignment, choice: Choice, facts: readonly AuthorizedFact[], adapter: Adapter,
): Projection {
  const selected = ChoiceSchema.safeParse(choice);
  if (!selected.success) return { status: "blocked", reason: "invalid" };
  const { provider, model, disclose } = selected.data;
  if (provider !== adapter.provider || model !== adapter.model) return { status: "blocked", reason: "unavailable" };
  const target = AssignmentSchema.safeParse(assignment);
  if (!target.success || !Array.isArray(facts) || facts.length === 0) return { status: "blocked", reason: "invalid" };

  const audience = JSON.stringify(target.data);
  const request: ModelRequest = { provider, model, facts: [] };
  if (adapter.image) {
    const { principal, role, bot, conversation, turn } = target.data;
    const { text, ref } = adapter.image;
    const recipient = { assignment: target.data, provider, model };
    const expected = [
      { ...recipient, fact: { kind: "text", ref: "request." + turn, speaker: "owner", text } },
      { ...recipient, fact: { kind: "media", ref } },
    ];
    if (principal !== "owner" || role !== "primary" || bot !== "alfred" || conversation !== bot ||
        ref !== "image." + turn || !isDeepStrictEqual(disclose, ["text", "media"]) || !isDeepStrictEqual(facts, expected)) {
      return { status: "blocked", reason: "unauthorized" };
    }
  }
  const gaps: z.infer<typeof Gap>[] = [];
  const seen = new Set<string>();
  for (const source of facts) {
    const parsed = Disclosure.safeParse(source);
    if (!parsed.success) return { status: "blocked", reason: "invalid" };
    const item = parsed.data;
    const fact = item.fact;
    if (item.provider !== provider || item.model !== model || !disclose.includes(fact.kind)
      || JSON.stringify(item.assignment) !== audience) {
      return { status: "blocked", reason: "unauthorized" };
    }
    if (seen.has(fact.ref)) return { status: "blocked", reason: "invalid" };
    seen.add(fact.ref);
    if (fact.kind === "tool" && fact.outcome.state === "uncertain") {
      gaps.push({ ref: fact.ref, reason: "uncertain" });
    } else if (fact.kind === "media" && adapter.image && adapter.capabilities.includes("image")) {
      request.imageRef = fact.ref;
    } else if (fact.kind === "media" || !adapter.capabilities.includes(fact.kind === "tool" ? "tool" : "text")) {
      gaps.push({ ref: fact.ref, reason: "unsupported" });
    } else {
      request.facts.push(fact);
    }
  }
  if (gaps.length > 0) return { status: "blocked", reason: "gaps", gaps };
  return { status: "ready", request };
}
