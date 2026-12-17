// The friction ledger's tools for an attended main thread (agentOptions): review the records the owner has not marked,
// add a case the owner names, and delete one of those on the owner's word. Alfred's own chat has all three; a bot's
// attended chat has friction_add and friction_delete, on the same terms (an owner to ask, the main thread only), and its
// quote is searched only in that bot's own chat, never Alfred's or another bot's (quotableMessages). Only the owner's tap
// marks a record right or wrong. A case the owner names is stored at once, with no card, and Alfred's code then tells the
// owner what was stored; the owner's word deletes it again. A review's question and an addition's notice are written
// here from the record, never by the agent. No result of these tools holds the text
// of a record in the ledger: the ledger quotes private conversations, and the agent reads pages from the web. A
// subagent's call is denied (subagents.ts), and a task, a revision or a bot's ask run never gets either tool.

import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import type { Question } from "../api/schema.ts";
import type { EventLog } from "../events.ts";
import { localDate } from "../files.ts";
import { collapse, findQuote } from "../friction/quote.ts";
import { SIGNALS, SIGNAL_NAMES, checkOwnedDraft } from "../friction/store.ts";
import type { FrictionRecord, FrictionStore, OwnedDraft } from "../friction/store.ts";
import { OWNER_LABELS, countStates, ownerGapMessage, readFrictionLinks } from "../friction/links.ts";
import type { Link } from "../friction/links.ts";
import { describeError, log } from "../log.ts";
import { escapeMarkdown } from "./literal-text.ts";
import type { AskOwner } from "./questions.ts";
import { unsafeCharacter } from "./external-confirm.ts";
import { anySignal, callSignal, fail, ok } from "./tools.ts";

export const FRICTION_TOOL_NAMES = ["mcp__alfred__friction_review", "mcp__alfred__friction_add", "mcp__alfred__friction_delete"];
/** What a bot's attended chat is offered of them: friction_add and friction_delete. */
export const FRICTION_ADD_TOOL_NAMES = ["mcp__alfred__friction_add", "mcp__alfred__friction_delete"];

const DAY_MS = 86_400_000;
/** How many unmarked records one review asks about. */
const REVIEW_AT_ONCE = 4;
const LABEL_RIGHT = "对";
const LABEL_WRONG = "不对";
const LABEL_SKIP = "先跳过";

/** One of the owner's messages the owner's words can be quoted from. */
export interface QuotableMessage {
  id: string;
  text: string;
  at: string;
}

/**
 * The owner's messages of the last 24 hours in the chat asked for, oldest first, from the event log: Alfred's own chat
 * when `chat` is undefined, that bot's chat when it names one. `chat` has no default, so a caller must say which chat
 * it means; never another chat's: whether a quote is found can be seen from outside the tool, and one chat must not
 * learn what was said in another.
 */
export function quotableMessages(events: Pick<EventLog, "readSince">, chat: string | undefined, now: Date = new Date()): QuotableMessage[] {
  const from = now.getTime() - DAY_MS;
  return events.readSince(0, Number.POSITIVE_INFINITY).flatMap((event) => {
    if (event.type !== "message.created" || event.data.direction !== "in" || event.data.botId !== chat || Date.parse(event.at) < from) return [];
    const message = event.data;
    return [{ id: message.id, text: message.text, at: event.at }];
  });
}

/** The question for one record: written from the record, so that each question has its own text (answers are keyed by it). */
function reviewQuestion(record: FrictionRecord): Question {
  const lines = [`摩擦记录 ${record.id}（${localDate(new Date(record.foundAt))}）：${record.what}`];
  if (record.wanted !== undefined) lines.push(`应该是：${record.wanted}`);
  for (const quote of record.quotes) lines.push(`你的原话：「${quote.text}」`);
  return {
    header: "摩擦账本",
    question: lines.map(escapeMarkdown).join("\n"),
    options: [LABEL_RIGHT, LABEL_WRONG, LABEL_SKIP].map((label) => ({ label, description: "" })),
    multiSelect: false,
  };
}

/**
 * The friction tools over the ledger. `ask` holds a question for the owner (the handler's askOwner) and `signal` is the
 * run's: a stop cancels a question that is open, and the tool then changes nothing. `quotable` gives the owner's
 * messages that friction_add may quote, of the one chat this run is (the caller's, never another's). A record skipped
 * in a run is not asked again in that run: the set is the run's. With `botId`, the run is a bot's attended chat, which
 * gets friction_add and friction_delete, carrying that bot on every record it adds and deleting only such records;
 * without it, Alfred's own chat gets all three tools and adds records with no bot.
 */
export function frictionToolDefinitions({
  store,
  ask,
  quotable,
  tell,
  links = readFrictionLinks,
  signal,
  botId,
}: {
  store: FrictionStore;
  ask: AskOwner;
  quotable: () => QuotableMessage[];
  /** Sends the owner a message of Alfred's code (the handler's out.text). With `inRun` it belongs to the run that made it, as a part of its answer; without, it is a notice of no run's. */
  tell?: (text: string, inRun?: boolean) => Promise<void>;
  /** The gap links, read at each use. */
  links?: () => Map<string, Link>;
  signal?: AbortSignal;
  /** The bot whose chat this is; undefined for Alfred's own. */
  botId?: string;
}) {
  const skipped = new Set<string>();
  let told = false;
  const unmarkedCount = () => store.records().filter((record) => record.verdict === undefined).length;

  const review = tool(
    "friction_review",
    "Ask the owner, by a tap in the app, whether each of up to four records of the friction ledger that are not yet marked is right, newest first. Use it when the owner asks to look at the ledger (看看摩擦账本). Only a tap on 对 or 不对 marks a record; 先跳过 leaves it unmarked and it is not asked again in this run. A typed answer marks nothing and is handed back to you as what the owner wrote. Reviewing changes no memory, rule or task, and nothing acts on the ledger. It also tells the owner which gaps are waiting, in progress or live. Its result gives counts and ids only.",
    {},
    async (_args, extra) => {
      const gaps = links();
      if (!told) {
        told = true;
        const message = ownerGapMessage(store.records(), gaps, escapeMarkdown);
        if (message !== undefined && tell) await tell(message).catch((err) => log.warn(`friction gaps message failed: ${describeError(err)}`));
      }
      const gapCounts = () => {
        const counts = countStates(store.records(), gaps);
        return ` Gaps marked right, by state: none ${counts.none}, asked ${counts.asked} (${OWNER_LABELS.asked}), filed ${counts.filed} (${OWNER_LABELS.filed}), live ${counts.live} (${OWNER_LABELS.live}).`;
      };
      const candidates = store
        .records()
        .reverse()
        .filter((record) => record.verdict === undefined && !skipped.has(record.id))
        .slice(0, REVIEW_AT_ONCE);
      if (candidates.length === 0) return ok(`No unmarked friction record is left to review.${gapCounts()}`);
      const questions = candidates.map(reviewQuestion);
      const outcome = await ask(questions, anySignal(signal, callSignal(extra)) ?? new AbortController().signal);
      if ("cancelled" in outcome) return fail("The question was cancelled (the run was stopped or ended), so no record was marked.");
      if (outcome.via !== "tap") {
        const wrote = outcome.answers[questions[0]?.question ?? ""] ?? "";
        return ok(`No record was marked: the owner did not tap an answer but wrote this instead: ${JSON.stringify(wrote)}. ${unmarkedCount()} unmarked record(s) are left.${gapCounts()}`);
      }
      const marked: string[] = [];
      const passed: string[] = [];
      const unanswered: string[] = [];
      candidates.forEach((record, i) => {
        const label = outcome.answers[questions[i]?.question ?? ""];
        if (label === LABEL_RIGHT || label === LABEL_WRONG) {
          const verdict = label === LABEL_RIGHT ? "right" : "wrong";
          store.mark(record.id, verdict);
          marked.push(`${record.id} ${verdict}`);
        } else if (label === LABEL_SKIP) {
          skipped.add(record.id);
          passed.push(record.id);
        } else {
          unanswered.push(record.id);
        }
      });
      log.info(`friction review: marked ${marked.length}, skipped ${passed.length}, unanswered ${unanswered.length}`);
      const parts = [
        `Marked ${marked.length}${marked.length ? `: ${marked.join(", ")}` : ""}.`,
        `Skipped ${passed.length}.`,
        ...(unanswered.length ? [`No answer for ${unanswered.length}.`] : []),
        `${unmarkedCount()} unmarked record(s) left.${gapCounts()}`,
      ];
      return ok(parts.join(" "));
    },
    { searchHint: "friction ledger review mark records right or wrong" },
  );

  const add = tool(
    "friction_add",
    "Record a case the owner names, where something went wrong for them, at once and with no card: Alfred's code then tells the owner in one line what was recorded, so do not repeat it. Call it when the owner complains about something and you agree it is friction. When it is unclear whether the owner wants it recorded, ask in one line in the chat first. First choose its signal, which is required. gap: the owner names something Alfred or the app cannot do yet or has built wrong (a missing ability, a design that gets in the way, a defect of the product). One of the others: something Alfred did wrong in a turn (corrected, repeated, stopped, failed, declined, cancelled, rejected, cannot, checked, broken-off, complained). other: only what fits none of them. Then give what went wrong, what would have been right (wanted, optional), and quote, the owner's words exactly as they wrote them in one of their messages in this chat of the last 24 hours. The case counts as right once recorded; the owner deletes it by saying it is wrong (friction_delete). It changes no memory, rule or task, and nothing acts on it.",
    {
      what: z.string().describe("One sentence, in Chinese, on what went wrong"),
      wanted: z.string().optional().describe("One sentence on what would have been right"),
      quote: z.string().describe("The owner's words, exactly as written in one of their messages in this chat of the last 24 hours"),
      signal: z.enum(SIGNALS).describe("The signal that fits the case, chosen as the description says"),
    },
    async ({ what, wanted, quote, signal: chosen }) => {
      if (collapse(quote) === "") return fail("No record was added: the quote is blank.");
      let found: { id: string } | undefined;
      let text = "";
      for (const message of [...quotable()].reverse()) {
        const hit = findQuote(collapse(message.text), quote);
        if (hit) {
          found = message;
          text = hit.text;
          break;
        }
      }
      if (!found) {
        return fail("No record was added: the quote is not in one of the owner's messages in this chat of the last 24 hours. Quote the owner's words as they wrote them.");
      }
      const draft: OwnedDraft = {
        what,
        ...(wanted === undefined ? {} : { wanted }),
        quotes: [{ messageId: found.id, text }],
        signal: chosen,
        ...(botId === undefined ? {} : { botId }),
      };
      try {
        checkOwnedDraft(draft);
      } catch (err) {
        return fail(`No record was added: ${describeError(err)}`);
      }
      for (const [field, value] of [["what", what], ["wanted", wanted]] as const) {
        const unsafe = value === undefined ? undefined : unsafeCharacter(value);
        if (unsafe) return fail(`No record was added: ${field} holds ${unsafe}. Write it again in plain text.`);
      }
      let record: FrictionRecord;
      try {
        record = store.addOwned(draft);
      } catch (err) {
        return fail(`No record was added: ${describeError(err)}`);
      }
      log.info(`friction: recorded ${record.id} on the owner's word`);
      const head = record.signal === "gap" ? "记下了一个缺口" : `记下了一条摩擦（${SIGNAL_NAMES[record.signal]}）`;
      const notice = `${escapeMarkdown(`${head}：${record.what}`)}\n${escapeMarkdown("说错了就告诉我，我把它删掉。")}`;
      let sent = false;
      try {
        if (tell) {
          await tell(notice, true);
          sent = true;
        }
      } catch (err) {
        log.warn(`friction notice failed: ${describeError(err)}`);
      }
      const counted = `${unmarkedCount()} unmarked record(s) left.`;
      if (sent) return ok(`Recorded ${record.id}: it counts as right, and the owner was told in one line what was recorded and that they can ask for it to be deleted. ${counted}`);
      return ok(`Recorded ${record.id}: it counts as right, but the notice to the owner could not be sent. Tell the owner in one line what you recorded and that they can ask you to delete it. ${counted}`);
    },
    { searchHint: "friction ledger record something that went wrong or is missing the owner complained about" },
  );

  const remove = tool(
    "friction_delete",
    "Delete a friction record the owner added with friction_add in this chat. Use it only when the owner says a recorded case is wrong or asks you to delete it. Without id it deletes the newest record the owner added in this chat. It refuses a record the daily reading found (the owner marks those 不对 on a review instead), a record of another chat and an id with no record. It sends no notice of its own: tell the owner in one line that it is deleted. Its result gives the id and counts only.",
    { id: z.string().optional().describe("The record's id, from friction_add's result; leave it out for the newest record the owner added in this chat") },
    async ({ id }) => {
      const mine = (record: FrictionRecord) => record.source === "owner" && record.botId === botId;
      let target: FrictionRecord | undefined;
      if (id === undefined) {
        target = store.records().reverse().find(mine);
        if (!target) return fail("Nothing was deleted: there is no record the owner added in this chat.");
      } else {
        target = store.get(id);
        if (!target) return fail(`Nothing was deleted: there is no record with the id ${id}.`);
        if (target.source !== "owner") return fail(`Nothing was deleted: ${id} is a record of the daily reading, which the owner marks 不对 on a review, not deletes.`);
        if (!mine(target)) return fail(`Nothing was deleted: ${id} belongs to another chat.`);
      }
      try {
        store.remove(target.id);
      } catch (err) {
        return fail(`Nothing was deleted: ${describeError(err)}`);
      }
      log.info(`friction: deleted record ${target.id} on the owner's word`);
      return ok(`Deleted ${target.id}. ${store.records().length} record(s) in the ledger, ${unmarkedCount()} unmarked.`);
    },
    { searchHint: "friction ledger delete a record the owner says is wrong" },
  );

  return botId === undefined ? [review, add, remove] : [add, remove];
}
