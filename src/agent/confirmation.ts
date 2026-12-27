import type { Question } from "../api/schema.ts";
import { type ConfirmationHeader, escapeMarkdown } from "./literal-text.ts";
import type { QuestionOutcome } from "./questions.ts";

/** The two answers of a confirmation; only the first changes anything. */
export const CONFIRM = "确认";
export const DECLINE = "不要";

/** The confirmation: one single-select question with the two answers and the text that says what will happen. Its lines are shown literally (literal-text.ts). */
export function confirmation(header: ConfirmationHeader, lines: string[]): Question {
  return {
    header,
    question: lines.map(escapeMarkdown).join("\n"),
    options: [
      { label: CONFIRM, description: "" },
      { label: DECLINE, description: "" },
    ],
    multiSelect: false,
  };
}

/** How the owner answered a confirmation: they confirmed, or `message` says what happened and the agent is told it. `failed` marks a cancelled question, which the agent sees as an error. */
export type ConfirmReading = { confirmed: true } | { confirmed: false; message: string; failed: boolean };

/**
 * How the owner answered a confirmation card: a tap on 确认 or 不要, or anything else (a typed answer, a typed 确认 too, or a
 * cancelled card). Only a tap confirms or declines: a typed message that reads 确认 may be meant for the conversation, and the card
 * is the one place the owner sees what will be written. readConfirmation and the auto mode decisions log (auto-mode.ts) both read it.
 */
export function confirmationTap(outcome: QuestionOutcome, question: Question): "confirm" | "decline" | "other" {
  if ("cancelled" in outcome || outcome.via !== "tap") return "other";
  const answer = outcome.answers[question.question];
  return answer === CONFIRM ? "confirm" : answer === DECLINE ? "decline" : "other";
}

/** Reads the outcome of a confirmation card; `unchanged` says what did not happen when it was not confirmed. */
export function readConfirmation(outcome: QuestionOutcome, question: Question, unchanged: string): ConfirmReading {
  if ("cancelled" in outcome) return { confirmed: false, failed: true, message: `The question was cancelled (the run was stopped or ended), so ${unchanged}.` };
  const answer = outcome.answers[question.question];
  const tap = confirmationTap(outcome, question);
  if (tap === "confirm") return { confirmed: true };
  if (tap === "decline") return { confirmed: false, failed: false, message: `The owner declined (${DECLINE}), so ${unchanged}.` };
  return { confirmed: false, failed: false, message: `The owner did not tap ${CONFIRM}, so ${unchanged}. They wrote this instead: ${JSON.stringify(answer ?? "")}` };
}
