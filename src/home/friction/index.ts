import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compile } from "@earendil-works/pi-schema";
import { z } from "zod";

import { EventSchema } from "../../api/schema.ts";
import { WhatSchema } from "../../friction/fields.ts";
import { AnswerSchema, FRICTION_JSON_SCHEMA, KNOWN_DAYS, frictionPrompt, frictionSystemPrompt, keepRecords } from "../../friction/format.ts";
import { collectFriction, hasNews } from "../../friction/read.ts";
import type { Assignment, AuthorizedFact } from "../models/index.ts";
import { meteredResponse, type Simulation } from "../providers/metered.ts";

const blocked = { status: "blocked" } as const;
const SourceSchema = z.object({
  events: z.array(EventSchema),
  readTo: z.int().nonnegative().optional(),
  known: z.array(z.object({
    id: z.string().regex(/^[2-9a-hjkmnp-z]{6}$/),
    foundAt: z.iso.datetime(),
    what: WhatSchema,
  })),
});
type Source = z.infer<typeof SourceSchema>;

interface Observation extends Simulation {
  source: Source;
  approved(): AuthorizedFact | undefined;
}

function strictSchema() {
  const schema = structuredClone(FRICTION_JSON_SCHEMA);
  const quote = schema.properties.records.items.properties.quotes.items;
  quote.required.push("excerpt");
  Object.assign(quote.properties, { excerpt: { anyOf: [quote.properties.excerpt, { type: "null" }] } });
  return schema;
}

const schema = strictSchema();
const validator = compile(schema);

function reading(runId: string, source: Source, now: number) {
  const { events, readTo, known } = SourceSchema.parse(source);
  if (!Number.isSafeInteger(now) || now < 0 || (readTo !== undefined && readTo > events.length)) {
    throw new Error("Invalid reading window");
  }
  const messages = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (event.id !== index + 1 || Date.parse(event.at) > now) throw new Error("Invalid event sequence");
    if (event.type !== "message.created") continue;
    const { id } = event.data;
    if (messages.has(id) || /[\s<>\[\]]/.test(id)) throw new Error("Invalid message reference");
    messages.add(id);
  }
  const inputs = collectFriction({ events: { readSince: () => events }, readTo, now: () => new Date(now) });
  if (!hasNews(inputs)) return;
  const seen = new Set<string>();
  const recent = known.filter(record => {
    const found = Date.parse(record.foundAt);
    if (seen.has(record.id) || found > now) throw new Error("Invalid prior summary");
    seen.add(record.id);
    return found >= now - KNOWN_DAYS * 86_400_000;
  });
  const text = frictionPrompt(inputs, recent);
  if (!text.isWellFormed()) throw new Error("Invalid prompt");
  const binding = JSON.stringify([events, readTo, known, text]);
  const conversation = createHash("sha256").update(binding).digest("hex");
  const assignment: Assignment = { principal: "synthetic", bot: "friction", conversation, role: "specialist", turn: runId };
  return { assignment, text, inputs, recent };
}

export function prepareFriction(runId: string, source: Source, now: number) {
  try {
    const prepared = reading(runId, source, now);
    if (prepared) return { assignment: prepared.assignment, text: prepared.text };
  } catch {
    return undefined;
  }
}

export async function simulateFriction(options: Observation) {
  try {
    const { runId, source, now } = options;
    const prepared = reading(runId, source, now());
    if (!prepared) return { status: "idle" } as const;
    const { assignment, text, inputs, recent } = prepared;
    const approval = structuredClone(options.approved());
    if (!approval || !isDeepStrictEqual(approval.assignment, assignment)) return blocked;
    const current = () => {
      const timestamp = now();
      if (!isDeepStrictEqual(options.approved(), approval)) return false;
      const latest = prepareFriction(options.runId, options.source, timestamp);
      return isDeepStrictEqual(latest?.assignment, assignment);
    };
    const answer = await meteredResponse(options, {
      purpose: "friction", assignment, facts: [approval], systemPrompt: frictionSystemPrompt(), schema, current,
      content(request) {
        const [fact] = request.facts;
        if (request.facts.length !== 1 || fact?.kind !== "text" || fact.speaker !== "owner" || fact.ref !== "friction") return;
        if (fact.text === text) return fact.text;
      },
    });
    if (answer === undefined || !current() || options.signal.aborted) return blocked;
    const value: unknown = JSON.parse(answer);
    if (!validator.check(value)) return blocked;
    const { records } = AnswerSchema.parse(value);
    const kept = keepRecords(records, inputs, recent);
    if (records.length > 0 && kept.drafts.length === 0) return blocked;
    return { status: "ready", ...kept } as const;
  } catch {
    return blocked;
  }
}
