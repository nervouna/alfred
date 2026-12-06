// What `node src/cli.ts replies` prints: counts of the replies Alfred sent in its chat and in its scheduled tasks, by length,
// messages and shape, and nothing of their text. The functions take what the event log and runs.jsonl hold; the command
// only reads them and writes nothing, so it works while Alfred runs.

import type { Message } from "./api/schema.ts";
import { localDate } from "./files.ts";
import { isChatRun, type RunRecord } from "./runs.ts";

export type ReplyMessage = Pick<Message, "direction" | "text" | "runId" | "error">;
export type ReplyRun = Pick<RunRecord, "id" | "kind" | "taskId" | "botId" | "startedAt">;

/** A line a run appended to its last message: the two forms of the run footer sent before #475, and the lines of backgroundFooter (handler.ts). */
const FOOTER_LINE = /^(工作台：\S+|（运行 \S+）|后台运行 .+|来自运行 .+)$/;
/** A line that starts a list: a dash, a star or a bullet and a space, or a number and `.`, `、` or `)`. */
const LIST_LINE = /^(?:[-*•] |\d+[.、)])/;
/** Days in the period when no --since is given: today and the 13 days before it. */
const DEFAULT_DAYS = 14;
const REPLY_LONG = 300;
const MESSAGE_LONG = 100;
const MESSAGES_MANY = 3;

/** The text without the footer a run appends to its last message: the paragraphs at its end whose lines are all footer lines. */
export function withoutFooter(text: string): string {
  const paragraphs = text.split("\n\n");
  while (paragraphs.length > 1 && (paragraphs[paragraphs.length - 1] ?? "").split("\n").every((line) => FOOTER_LINE.test(line))) paragraphs.pop();
  return paragraphs.join("\n\n");
}

/** A local day (YYYY-MM-DD) as a Date at local noon, which stays on that day when days are added. */
function dayDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12);
}

/** The first local day of the period: --since <YYYY-MM-DD>, else the last 14 days. Anything else is a usage error. */
export function sinceOf(args: string[], now: Date): string {
  if (args.length === 0) {
    const date = dayDate(localDate(now));
    date.setDate(date.getDate() - (DEFAULT_DAYS - 1));
    return localDate(date);
  }
  const day = args[0] === "--since" && args.length === 2 ? args[1] : undefined;
  if (day === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(day) || localDate(dayDate(day)) !== day) throw new Error("usage: replies [--since <YYYY-MM-DD>]");
  return day;
}

/** The messages of a reply as they count: trimmed, the footer off the last one, empty ones dropped. */
function countedMessages(texts: string[]): string[] {
  return texts.map((text, i) => (i === texts.length - 1 ? withoutFooter(text) : text).trim()).filter((text) => text !== "");
}

const chars = (text: string): number => [...text].length;
const replyChars = (messages: string[]): number => messages.reduce((sum, text) => sum + chars(text), 0);

/** The median, p90 and max of the sorted values at index round(p x (n - 1)); "-" for none. */
function spread(values: number[]): { median: string; p90: string; max: string } {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number): string => {
    if (!sorted.length) return "-";
    return String(sorted[Math.round(p * (sorted.length - 1))]);
  };
  return { median: at(0.5), p90: at(0.9), max: at(1) };
}

/** The counts of a group of replies, each reply being its counted messages. */
function statLine(replies: string[][]): string {
  const messages = replies.flat();
  const reply = spread(replies.map(replyChars));
  const perReply = spread(replies.map((ms) => ms.length));
  const message = spread(messages.map(chars));
  const shown = [
    `replies ${replies.length}`,
    `characters a reply median ${reply.median}, p90 ${reply.p90}, max ${reply.max}`,
    `messages a reply median ${perReply.median}, max ${perReply.max}`,
    `characters a message median ${message.median}, p90 ${message.p90}, max ${message.max}`,
    `replies over ${REPLY_LONG} characters ${replies.filter((ms) => replyChars(ms) > REPLY_LONG).length}`,
    `replies of more than ${MESSAGES_MANY} messages ${replies.filter((ms) => ms.length > MESSAGES_MANY).length}`,
    `messages over ${MESSAGE_LONG} characters ${messages.filter((text) => chars(text) > MESSAGE_LONG).length}`,
    `messages with a line break ${messages.filter((text) => text.includes("\n")).length}`,
    `messages with a list ${messages.filter((text) => text.split("\n").some((line) => LIST_LINE.test(line.trimStart()))).length}`,
  ];
  return shown.join("; ");
}

/**
 * The lines of the replies since the local day `since`. A reply is the messages one run sent out, in order, without an error;
 * Alfred's chat runs group by the local day they started, and Alfred's scheduled tasks (kind task with a taskId, no botId)
 * over the whole period. Bots' runs, scans and the rest are left out.
 */
export function replyLines(input: { messages: ReplyMessage[]; runs: ReplyRun[]; since: string }): string[] {
  const runs = new Map(input.runs.map((run) => [run.id, run]));
  const texts = new Map<string, string[]>();
  for (const message of input.messages) {
    if (message.direction !== "out" || message.runId === undefined || message.error !== undefined) continue;
    texts.set(message.runId, [...(texts.get(message.runId) ?? []), message.text]);
  }
  const chatByDay = new Map<string, string[][]>();
  const chatAll: string[][] = [];
  const scheduled: string[][] = [];
  for (const [runId, sent] of texts) {
    const run = runs.get(runId);
    if (!run || Number.isNaN(Date.parse(run.startedAt))) continue;
    const day = localDate(new Date(run.startedAt));
    if (day < input.since) continue;
    const counted = countedMessages(sent);
    if (!counted.length) continue;
    if (isChatRun(run)) {
      chatAll.push(counted);
      chatByDay.set(day, [...(chatByDay.get(day) ?? []), counted]);
    } else if (run.kind === "task" && run.taskId !== undefined && run.botId === undefined) {
      scheduled.push(counted);
    }
  }
  if (!chatAll.length && !scheduled.length) return [`no replies since ${input.since}`];
  const days = [...chatByDay.keys()].sort();
  return [
    ...days.map((day) => `${day}: ${statLine(chatByDay.get(day) ?? [])}`),
    `total, Alfred's chat: ${statLine(chatAll)}`,
    `scheduled tasks: ${statLine(scheduled)}`,
  ];
}
