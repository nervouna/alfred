import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { answersFromReply, parseQuestionInput } from "../../agent/questions.ts";
import { looksLikeSecret } from "../../agent/secret.ts";
import {
  DEFAULT_BOT_ID, QuestionAnswerSchema, QuestionAskedSchema, type Question, type QuestionAsked,
} from "../../api/schema.ts";
import { type MessageSend } from "../journal/records.ts";
import { AssignmentSchema } from "../models/history.ts";
import { Id, plain } from "../operations/records.ts";

export const Target = z.strictObject({
  id: Id, assignment: AssignmentSchema.strict(), deviceId: Id, revision: z.int().positive(),
});
export type Target = z.infer<typeof Target>;
export type QuestionRequest = Target & { input: unknown };

export interface QuestionAuthority extends Target {
  actor: "main" | "child" | "nested";
  kind: "chat" | "task" | "revision" | "ask";
  authenticatedOwner: boolean;
  attended: boolean;
  active: boolean;
  paired: boolean;
  allowed: boolean;
}

export interface QuestionHost {
  deviceId: string;
  current(): QuestionAuthority | undefined;
  authorizeApp(id: string): boolean;
  other?(message: MessageSend): string | undefined;
}

export interface Open {
  target: Target;
  question: QuestionAsked;
}

type Tap = z.infer<typeof QuestionAnswerSchema>;

export type QuestionView =
  | { status: "refused" }
  | { status: "pending" | "cancelled"; question: QuestionAsked }
  | { status: "answered"; question: QuestionAsked; command: Tap | MessageSend; via: "tap" | "typed"; answers: Record<string, string> };

export const refused = { status: "refused" } as const;

export function safe(text: string) {
  return text.isWellFormed() && !text.includes("\0") && !looksLikeSecret(text) && !/\bBearer\s+\S+/i.test(text);
}

function valid(question: Question) {
  return question.question !== "__proto__" && safe(question.question) && safe(question.header) &&
    question.options.every(option => safe(option.label) && safe(option.description));
}

export function parse(request: QuestionRequest) {
  if (!plain(request) || !plain(request.assignment) || !plain(request.input)) return;
  const { input, ...selection } = request;
  const target = Target.safeParse(selection).data;
  if (!target) return;
  const { principal, role, bot, conversation, turn } = target.assignment;
  if (principal !== "owner" || role !== "primary" || bot !== DEFAULT_BOT_ID || conversation !== bot) return;
  if (!QuestionAskedSchema.shape.runId.safeParse(turn).success) return;
  const parsed = parseQuestionInput(input);
  if (parsed.ok && parsed.questions.every(valid)) return { target, questions: parsed.questions };
}

export function current(host: QuestionHost, target: Target) {
  try {
    const grant = host.current();
    return plain(grant) && plain(grant.assignment) && isDeepStrictEqual(grant, {
      ...target, actor: "main", kind: "chat", authenticatedOwner: true, paired: true, active: true, attended: true, allowed: true,
    });
  } catch {
    return false;
  }
}

export function route(message: MessageSend, runId: string) {
  const text = message.text.trim();
  if (!text) return "other";
  if (!text.startsWith("/") || message.files?.length) return "typed";
  const [name, ...args] = text.toLowerCase().split(/\s+/);
  if (name === "/stop" && (!args.length || args.join(" ") === runId)) return "stop";
  return "other";
}

export function reply(question: QuestionAsked, command: Tap | MessageSend) {
  if (command.type === "message.send") {
    if (route(command, question.runId) !== "typed") return;
    const answers = answersFromReply(command.text, question.questions);
    return { status: "answered", question, command, via: "typed", answers } as const;
  }
  const { answers, questionId } = command;
  if (question.id !== questionId) return;
  const texts = new Set(question.questions.map(item => item.question));
  if (!Object.keys(answers).every(key => texts.has(key) && safe(answers[key]!))) return;
  return { status: "answered", question, command, via: "tap", answers } as const;
}
