import { z } from "zod";

export const MAX_WHAT_CHARS = 200;
export const MAX_WANTED_CHARS = 200;
export const MAX_QUOTES = 3;
export const MAX_QUOTE_CHARS = 300;
export const MAX_FACTS = 3;

/** What went wrong, as a signal: the first example of each is in the prompt (src/friction/format.ts). */
export const SIGNALS = ["corrected", "repeated", "stopped", "failed", "declined", "cancelled", "rejected", "cannot", "checked", "broken-off", "complained", "gap", "other"] as const;
export const SignalSchema = z.enum(SIGNALS);
export type Signal = z.infer<typeof SignalSchema>;

const chars = (text: string): number => Array.from(text).length;

/** One sentence of text: not blank, at most `max` characters. */
export const sentence = (max: number) =>
  z
    .string()
    .refine((text) => text.trim() !== "", "must not be blank")
    .refine((text) => chars(text) <= max, `must be at most ${max} characters`);

/** One sentence on what went wrong. */
export const WhatSchema = sentence(MAX_WHAT_CHARS);

/** The owner's words from one of their messages. */
export const QuoteSchema = z.object({
  messageId: z.string().min(1).max(64),
  text: z
    .string()
    .refine((text) => text.trim() !== "", "must not be blank")
    .refine((text) => chars(text) <= MAX_QUOTE_CHARS, `must be at most ${MAX_QUOTE_CHARS} characters`),
});
export type Quote = z.infer<typeof QuoteSchema>;

/** Where a problem is, as a path and the check's code: never the value, which is the owner's text. */
export function where(error: z.ZodError): string {
  const [issue] = error.issues;
  return `${issue?.path.map(String).join(".") ?? ""} ${issue?.code ?? "invalid"}`.trim();
}
