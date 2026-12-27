// The confirmation card of an external tool's call (the `confirm` entry of mcp-servers.json, see external.ts): what the owner
// reads before the call is made, the refusals that come before any card, and how the answer is read.
//
// The card is Alfred's: the server and tool names from the owner's file, then each argument by name with its whole value. Nothing the
// agent writes outside the arguments is on it, and nothing in a value may make the card show something else than what is sent: a
// value that could is refused instead of shown, and each line of a long value carries a prefix so that it cannot pass for a line of
// the card. What the owner saw is a copy of the input made before the question is asked, and that copy is what is allowed through.

import type { Question } from "../api/schema.ts";
import { confirmation, readConfirmation } from "./confirmation.ts";
import type { AskOwner } from "./questions.ts";

/** The longest card, in characters, as it is sent: a call that would need more is refused and not cut, since the owner must read all of it. */
export const CARD_MAX_CHARS = 8000;
/** In front of every line of a value that has more than one line. */
const VALUE_LINE_PREFIX = "│ ";

// Character classes are built from code points, so that no invisible character stands in this file's own source.
type CodePoints = readonly (number | readonly [number, number])[];
const BACKSLASH = String.fromCharCode(92);
const point = (code: number) => `${BACKSLASH}u{${code.toString(16)}}`;
const members = (codes: CodePoints) => codes.map((c) => (typeof c === "number" ? point(c) : `${point(c[0])}-${point(c[1])}`)).join("");
const classOf = (codes: CodePoints) => new RegExp(`[${members(codes)}]`, "u");

// Control characters except the line break (10) and the tab (9), the carriage return and the C1 controls included, and the line and
// paragraph separators (8232, 8233): a screen may take them for a line break.
const CONTROL = classOf([[0, 8], [11, 31], [127, 159], 8232, 8233]);
// Bidirectional formatting, which reorders what is shown.
const BIDI = classOf([0x61c, 0x200e, 0x200f, [0x202a, 0x202e], [0x2066, 0x2069]]);
// Characters of no width, which hide what is there, and the tag characters.
const INVISIBLE = classOf([0xad, 0x34f, 0x180e, [0x200b, 0x200c], [0x2060, 0x2064], 0xfeff, [0xe0000, 0xe007f]]);
// A zero-width joiner (0x200d) only inside an emoji sequence: after a pictographic character (and its variation selector or skin tone) and before one.
const JOINER = point(0x200d);
const STRAY_JOINER = new RegExp(`(?<![${BACKSLASH}p{Extended_Pictographic}${members([0xfe0f, [0x1f3fb, 0x1f3ff]])}])${JOINER}|${JOINER}(?!${BACKSLASH}p{Extended_Pictographic})`, "u");

/** What is wrong with a text a card would show, or undefined: a character the owner could not see, or one that changes what the screen shows. Also the check of a bot_ask brief (handler.ts). */
export function unsafeCharacter(text: string): string | undefined {
  if (!text.isWellFormed()) return "a character that is not valid text";
  if (CONTROL.test(text)) return "a control character";
  if (BIDI.test(text)) return "a text-direction control character";
  if (INVISIBLE.test(text) || STRAY_JOINER.test(text)) return "a zero-width or invisible character";
  return undefined;
}

/** An argument's value as the card shows it: a string as it is, anything else as JSON. Undefined when it has no JSON form. */
function valueText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

/** The lines of one argument: `name：value` for one line, and for several the name and then every line behind a prefix. */
function argumentLines(name: string, text: string): string[] {
  const lines = text.split("\n");
  return lines.length === 1 ? [`${name}：${text}`] : [`${name}：`, ...lines.map((line) => VALUE_LINE_PREFIX + line)];
}

export type CheckedCall = { ok: true; input: Record<string, unknown>; card: Question } | { ok: false; reason: string };

/**
 * Checks a call of `tool` on `server` against the arguments the file lists for it and builds its card. The refusals have no card;
 * each says what to change. `input` is copied first: the copy is the input the card shows and the one to allow.
 */
export function checkCall(server: string, tool: string, args: readonly string[], input: unknown): CheckedCall {
  const refuse = (why: string): CheckedCall => ({ ok: false, reason: `${tool} was not called, and the owner was not asked: ${why}` });
  if (typeof input !== "object" || input === null || Array.isArray(input)) return refuse("its input must be an object of named arguments.");
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(input) as Record<string, unknown>;
  } catch {
    return refuse("its input could not be copied; give plain values only.");
  }
  const extra = Object.keys(copy).find((key) => !args.includes(key));
  if (extra !== undefined) {
    return refuse(`it has an argument the owner's configuration does not allow, ${JSON.stringify(extra.slice(0, 40))}. ${args.length ? `Call it with only ${args.join(", ")}.` : "It takes no arguments."}`);
  }
  const lines = [`${server} / ${tool}`];
  for (const name of args) {
    if (!Object.hasOwn(copy, name)) continue;
    const text = valueText(copy[name]);
    if (text === undefined) return refuse(`the value of ${name} is not plain data; give text, numbers, booleans, lists or objects.`);
    const unsafe = unsafeCharacter(text);
    if (unsafe) return refuse(`the value of ${name} holds ${unsafe}, which the owner could not see on the card. Remove it.`);
    lines.push(...argumentLines(name, text));
  }
  const card = confirmation("外部操作", lines);
  const chars = Array.from(card.question).length;
  if (chars > CARD_MAX_CHARS) return refuse(`the owner would have to read ${chars} characters, and a card may hold ${CARD_MAX_CHARS}. Shorten the arguments or split the call.`);
  return { ok: true, input: copy, card };
}

/** Holds the card for the owner. Either they tapped 确认, or `message` is what the agent is told, which includes not to call again unless asked. */
export async function askAndReadCall(ask: AskOwner, signal: AbortSignal, card: Question): Promise<{ confirmed: true } | { confirmed: false; message: string }> {
  const reading = readConfirmation(await ask([card], signal), card, "the call was not made");
  if (reading.confirmed) return reading;
  return { confirmed: false, message: `${reading.message} Do not call it again unless the owner asks.` };
}
