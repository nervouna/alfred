import { isDeepStrictEqual } from "node:util";
import { compile } from "@earendil-works/pi-schema";

import { EXTRACTION_JSON_SCHEMA } from "../../agent/memory-extraction.ts";
import type { Assignment, AuthorizedFact, PublicFact } from "../models/index.ts";
import { meteredResponse, type Simulation } from "../providers/metered.ts";
import { check } from "./index.ts";
import { prepareMemoryReview } from "./preview.ts";

const blocked = { status: "blocked" } as const;
const schema = structuredClone(EXTRACTION_JSON_SCHEMA);
const validator = compile(schema);

interface Selection {
  principalId: string;
  today: string;
  events: readonly { at: string }[];
}

interface MemorySimulation extends Simulation {
  input: unknown;
  currentSelection(): Selection | undefined;
  approved(): readonly AuthorizedFact[] | undefined;
}

function liveReview(input: unknown, selection: Selection | undefined, now: number) {
  const reading = prepareMemoryReview(input, () => selection);
  check(selection?.principalId === "synthetic" && isDeepStrictEqual(reading.schema, schema));
  check(Number.isSafeInteger(now) && now >= 0 && selection.today === new Date(now).toISOString().slice(0, 10));
  check(selection.events.every(event => Date.parse(event.at) <= now));
  return reading;
}

function disclosure(runId: string, reading: ReturnType<typeof prepareMemoryReview>) {
  const { id, prompt } = reading;
  const boundary = prompt.indexOf("\n\n<conversation>");
  check(boundary > 0);
  const assignment: Assignment = { principal: "synthetic", bot: "memory", conversation: id, role: "specialist", turn: runId };
  const facts: PublicFact[] = [
    { kind: "memory", ref: "memories", source: id, text: prompt.slice(0, boundary) },
    { kind: "text", ref: "conversation", speaker: "owner", text: prompt.slice(boundary + 2) },
  ];
  return { assignment, facts };
}

export function prepareMemory(runId: string, input: unknown, selection: Selection | undefined, now: number) {
  try {
    return disclosure(runId, liveReview(input, selection, now));
  } catch {
    return undefined;
  }
}

function parseReply(text: string): unknown {
  let members = 0;
  const output: unknown = JSON.parse(text, (_, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value)) members += Object.keys(value).length;
    return value;
  });
  const tokens = /"(?:[^"\\]|\\.)*"|:|-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?/g;
  for (const [token, whole, fraction = "", exponent = "0"] of text.matchAll(tokens)) {
    if (token === ":") members--;
    if (!whole) continue;
    const digits = (whole + fraction).replace(/^0+/, "");
    if (!digits) continue;
    const value = Math.abs(Number(token));
    check(Number.isInteger(value));
    const exact = BigInt(value).toString();
    check(digits.length - fraction.length + Number(exponent) === exact.length);
    check(digits.padEnd(exact.length, "0") === exact.padEnd(digits.length, "0"));
  }
  check(members === 0);
  return output;
}

export async function simulateMemory(options: MemorySimulation) {
  try {
    const { runId, signal, policy, budget } = options;
    const reading = liveReview(options.input, options.currentSelection(), options.now());
    const { assignment, facts } = disclosure(runId, reading);
    const approval = structuredClone(options.approved());
    if (!approval || approval.length !== facts.length) return blocked;
    let attemptId: string | undefined;
    const current = (id?: string) => {
      attemptId ??= id;
      const now = options.now();
      const approved = options.approved();
      const selection = options.currentSelection();
      const latest = liveReview(options.input, selection, now);
      if (options.signal !== signal || options.policy !== policy || options.budget !== budget) return false;
      return options.runId === runId && latest.id === reading.id && isDeepStrictEqual(approved, approval);
    };
    const answer = await meteredResponse(options, {
      purpose: "memory", assignment, facts: approval, systemPrompt: reading.systemPrompt, schema: reading.schema, current,
      content: request => isDeepStrictEqual(request.facts, facts) ? reading.prompt : undefined,
    });
    if (!current() || signal.aborted || answer === undefined || !attemptId) return blocked;
    if (budget.inspect(assignment.principal, attemptId)?.status !== "settled") return blocked;
    const output = parseReply(answer);
    if (!validator.check(output)) return blocked;
    const result = reading.review({ readingId: reading.id, output });
    if (result.rejected && !result.drafts.length) return { status: "unusable", rejected: result.rejected } as const;
    return { status: "ready", ...result } as const;
  } catch {
    return blocked;
  }
}
