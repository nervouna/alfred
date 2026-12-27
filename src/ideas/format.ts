import { z } from "zod";

import {
  IdeaKindSchema, IdeaSchema, type IdeaTrigger, MAX_IDEA_WHY_CHARS, MAX_NEW_IDEAS,
  ModelSchema, type Schedule, ScheduleSchema,
} from "../api/schema.ts";
import type { IdeaDraft } from "./store.ts";

/** A provenance is cut to this many characters in the log. */
const MAX_LOGGED_PROVENANCE_CHARS = 500;

/** The text on one line, its whitespace collapsed and cut to `max` characters, the last of them an ellipsis when it was cut. */
export function oneLine(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** A function that defuses text that would open or close one of the tags: the `<` of a tag-like opening becomes `‹`. */
export function tagEscaper(tags: string[]): (text: string) => string {
  const re = new RegExp(`<(/?)(${tags.join("|")})\\b`, "gi");
  return (text) => text.replace(re, "‹$1$2");
}

/** The JSON schema of the answer. A recurring idea gives a schedule of one of three kinds; a once idea gives null. */
const IDEAS_JSON_SCHEMA = {
  type: "object",
  properties: {
    ideas: {
      type: "array",
      maxItems: MAX_NEW_IDEAS,
      items: {
        type: "object",
        properties: {
          title: { type: "string", description: "short title of the work" },
          why: { type: "string", description: "one sentence: why now, and why for this owner" },
          brief: { type: "string", description: "self-contained brief for an unattended run, saying what to deliver" },
          kind: { type: "string", enum: ["once", "recurring"] },
          schedule: {
            description: "when a recurring idea runs, in the owner's time zone; null for a once idea",
            anyOf: [
              {
                type: "object",
                properties: { kind: { type: "string", enum: ["daily"] }, time: { type: "string", description: "24-hour time as HH:MM with two digits each, such as 09:00" } },
                required: ["kind", "time"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: {
                  kind: { type: "string", enum: ["weekly"] },
                  days: { type: "array", items: { type: "integer", enum: [1, 2, 3, 4, 5, 6, 7] }, description: "ISO weekdays, Monday is 1, in ascending order" },
                  time: { type: "string", description: "24-hour time as HH:MM with two digits each, such as 09:00" },
                },
                required: ["kind", "days", "time"],
                additionalProperties: false,
              },
              {
                type: "object",
                properties: { kind: { type: "string", enum: ["interval"] }, hours: { type: "integer", description: "hours between runs, 1 to 168" } },
                required: ["kind", "hours"],
                additionalProperties: false,
              },
              { type: "null" },
            ],
          },
          model: { type: "string", enum: ["haiku", "sonnet", "opus"] },
          estimateUsd: { type: "number", description: "estimated cost of one run in USD" },
          provenance: { type: "string", description: "what the idea came from: memories, conversation dates, tasks, documents" },
        },
        required: ["title", "why", "brief", "kind", "schedule", "model", "estimateUsd", "provenance"],
        additionalProperties: false,
      },
    },
    note: { type: "string", description: "one sentence in Simplified Chinese for the owner on what this generation found; when it suggests nothing, why" },
  },
  required: ["ideas", "note"],
  additionalProperties: false,
};

/** The schema of a generation's answer: a requested one must give at least one idea, a daily one may give none. */
export function ideasJsonSchema(trigger: IdeaTrigger) {
  if (trigger === "daily") return IDEAS_JSON_SCHEMA;
  const { ideas } = IDEAS_JSON_SCHEMA.properties;
  return { ...IDEAS_JSON_SCHEMA, properties: { ...IDEAS_JSON_SCHEMA.properties, ideas: { ...ideas, minItems: 1 } } };
}

/** An idea of the model's answer, before it is checked against the contract. */
const GeneratedIdeaSchema = z.object({
  title: z.string(),
  why: z.string(),
  brief: z.string(),
  kind: IdeaKindSchema,
  schedule: z.unknown().nullish(),
  model: ModelSchema,
  estimateUsd: z.number(),
  provenance: z.string().default(""),
});
const GenerationSchema = z.object({ ideas: z.array(z.unknown()), note: z.string().refine((note) => note.trim() !== "", "must not be blank") });

/** An idea the model proposed, and what it came from: the provenance is for the log only. */
export interface GeneratedIdea {
  draft: IdeaDraft;
  provenance: string;
}

// An idea as it would stand in the store, to ask the contract whether a draft is one. Only the draft's own fields are looked at.
const PLACEHOLDER = { id: "aaaaa2", state: "open", runId: "aaaaa2", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } as const;

/** The first problem of a failed check, as a path and a message. */
function problem(error: z.ZodError, subject: string): string {
  const [issue] = error.issues;
  const where = [subject, ...(issue?.path.map(String) ?? [])].filter(Boolean).join(".");
  return `${where} ${issue?.message ?? "is invalid"}`.trim();
}

/** The draft an idea of the answer makes, or why it is not one. */
export function toDraft(value: unknown, refuse?: (schedule: Schedule) => string | undefined): { ok: true; idea: GeneratedIdea } | { ok: false; reason: string } {
  const parsed = GeneratedIdeaSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: problem(parsed.error, "") };
  const { schedule: given, provenance, ...fields } = parsed.data;
  let schedule: IdeaDraft["schedule"];
  if (given !== undefined && given !== null) {
    const checked = ScheduleSchema.safeParse(given);
    if (!checked.success) return { ok: false, reason: problem(checked.error, "schedule") };
    if (checked.data.kind === "once") return { ok: false, reason: "schedule is a once schedule" };
    const refused = refuse?.(checked.data);
    if (refused) return { ok: false, reason: `schedule: ${refused}` };
    schedule = checked.data;
  }
  if (fields.kind === "recurring" && schedule === undefined) return { ok: false, reason: "a recurring idea has no schedule" };
  const draft: IdeaDraft = { ...fields, title: fields.title.trim(), why: fields.why.trim(), brief: fields.brief.trim(), ...(schedule === undefined ? {} : { schedule }) };
  const refused = IdeaSchema.safeParse({ ...draft, ...PLACEHOLDER });
  if (!refused.success) return { ok: false, reason: problem(refused.error, "") };
  return { ok: true, idea: { draft, provenance: oneLine(provenance, MAX_LOGGED_PROVENANCE_CHARS) } };
}

export function decodeAnswer(value: unknown) {
  const answer = GenerationSchema.safeParse(value);
  if (!answer.success) return { ok: false, reason: problem(answer.error, "") } as const;
  return { ok: true, ideas: answer.data.ideas, note: oneLine(answer.data.note, MAX_IDEA_WHY_CHARS) } as const;
}
