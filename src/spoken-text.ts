// The text a reply is read as: a port of SpokenText.utterance(markdown:) in
// ios/AlfredKit/Sources/AlfredAppCore/Speech.swift. The two are held together by
// fixtures/speech/spoken-text.json, which both sides test against; change a rule
// on both sides and regenerate the fixture from the Swift one.
//
// The bubble's plain text block by block (paragraphs and headings, a numbered list
// item with its number and a bullet without one, table rows joined with a
// fullwidth comma), a link read as its text unless the text is the address, bare
// addresses left out, emoji removed, each code block said as skipped, nothing when
// only punctuation is left, cut at SPOKEN_TEXT_LIMIT characters.

import { marked } from "marked";
import type { Token, Tokens } from "marked";

export const SPOKEN_TEXT_LIMIT = 2000;

const BARE_URL = /(?:https?:\/\/|www\.)\S+/giu;
/** Words that tell English text from other Latin-script text. */
const ENGLISH_WORDS = new Set(["the", "and", "is", "are", "to", "of", "in", "this", "that", "for", "you", "it", "with", "on", "as", "was", "be", "not", "have"]);

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (part) => part.segment);

/**
 * English when the Latin letters outnumber the Han characters two to one (and, with no Han character, the text holds an English word), otherwise Chinese. The app asks the
 * system's language recognizer; this stands in for it and agrees with it on the fixture.
 */
export function languageOf(text: string): "english" | "chinese" {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (latin === 0 || latin <= han * 2) return "chinese";
  // Chinese around the Latin letters settles it; Latin letters alone could be another language, so they need an English word.
  if (han > 0) return "english";
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  return words.some((word) => ENGLISH_WORDS.has(word)) ? "english" : "chinese";
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED_ENTITIES[name] ?? whole;
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex ?? "", 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Whether a link's text is the address itself: the text has a scheme or starts with www., or repeats the address. */
function isAddress(text: string, href: string): boolean {
  const trimmed = text.replace(/^[ \t]+|[ \t]+$/g, "");
  if (trimmed.includes("://") || trimmed.toLowerCase().startsWith("www.")) return true;
  return href === trimmed || href.endsWith(`//${trimmed}`) || href === `mailto:${trimmed}`;
}

function isEmoji(grapheme: string): boolean {
  if (/\p{Emoji_Presentation}/u.test(grapheme)) return true;
  if (grapheme.includes("⃣")) return true;
  return grapheme.includes("️") && /\p{Emoji}/u.test(grapheme);
}

/** The text without its emoji; the space before an emoji goes too when it would leave two spaces, or one before punctuation or at the end. */
function removeEmoji(text: string): string {
  const characters = graphemes(text);
  const out: string[] = [];
  characters.forEach((character, index) => {
    if (!isEmoji(character)) {
      out.push(character);
      return;
    }
    const last = out[out.length - 1];
    if (last !== undefined && /^\s+$/u.test(last)) {
      const following = characters[index + 1];
      if (following === undefined || /^\s+$/u.test(following) || /^\p{P}+$/u.test(following)) out.pop();
    }
  });
  return out.join("");
}

/** A run of inline text: what Apple's parser makes one attribute run of, the unit the link and address rules apply to. */
interface Run {
  key: string;
  text: string;
  href?: string;
}

/** The inline tokens as runs: adjacent plain pieces under the same wrapper are one run. */
function runsOf(tokens: Token[]): Run[] {
  const runs: Run[] = [];
  let wrappers = 0;
  const add = (text: string, key: string, href: string | undefined) => {
    const last = runs[runs.length - 1];
    if (last && last.key === key && last.href === href) last.text += text;
    else runs.push({ key, text, ...(href === undefined ? {} : { href }) });
  };
  const walk = (list: Token[], key: string, href: string | undefined) => {
    for (const token of list) {
      switch (token.type) {
        case "text": {
          const text = token as Tokens.Text;
          if (text.tokens?.length) walk(text.tokens, key, href);
          else add(decodeEntities(text.text), key, href);
          break;
        }
        case "escape":
          add((token as Tokens.Escape).text, key, href);
          break;
        case "br":
          add("\n", key, href);
          break;
        case "html":
          add((token as Tokens.HTML).raw, key, href);
          break;
        case "codespan":
          add((token as Tokens.Codespan).text, `${key}/c${wrappers++}`, href);
          break;
        case "image":
          add((token as Tokens.Image).text, `${key}/i${wrappers++}`, href);
          break;
        case "strong":
        case "em":
        case "del":
          walk((token as Tokens.Strong).tokens, `${key}/${token.type}${wrappers++}`, href);
          break;
        case "link": {
          const link = token as Tokens.Link;
          // Only [text](address) and <address> are links to the app's parser; a bare address is plain text.
          if (link.raw.startsWith("[") || link.raw.startsWith("<")) walk(link.tokens, `${key}/a${wrappers++}`, link.href);
          else add(link.raw, key, href);
          break;
        }
        default:
          add((token as { raw?: string }).raw ?? "", key, href);
      }
    }
  };
  walk(tokens, "", undefined);
  return runs;
}

/** Inline tokens as they are read: a link's text unless it is the address, no bare address, no emoji. */
function spoken(tokens: Token[]): string {
  let out = "";
  for (const run of runsOf(tokens)) {
    if (run.href !== undefined && isAddress(run.text, run.href)) continue;
    out += run.text.replace(BARE_URL, "");
  }
  return removeEmoji(out);
}

type Piece = { kind: "text"; text: string } | { kind: "code" };

/** The pieces of a document's blocks, in order; the same blocks the app's MarkdownDocument.blocks yields. */
function piecesOf(markdown: string): Piece[] {
  const pieces: Piece[] = [];
  /** The list item a block sits directly in: its marker is spoken before the item's first block. */
  interface Item {
    marker: string | undefined;
    used: boolean;
  }
  const take = (item: Item | undefined): string => {
    if (!item || item.used) return "";
    item.used = true;
    // A number reads as the item it counts; a bullet is not read.
    return item.marker ? `${item.marker} ` : "";
  };
  const text = (tokens: Token[], item: Item | undefined) => {
    const marker = take(item);
    const body = spoken(tokens);
    if (body !== "") pieces.push({ kind: "text", text: marker + body });
  };
  const walk = (list: Token[], item: Item | undefined) => {
    for (const token of list) {
      switch (token.type) {
        case "paragraph":
        case "heading":
        case "text":
          text((token as Tokens.Paragraph).tokens ?? [{ type: "text", raw: token.raw, text: (token as Tokens.Text).text } as Token], item);
          break;
        case "html": {
          // The app's parser keeps a block of HTML as the text it is.
          take(item);
          pieces.push({ kind: "text", text: removeEmoji((token as Tokens.HTML).text) });
          break;
        }
        case "code":
          take(item);
          pieces.push({ kind: "code" });
          break;
        case "table": {
          const table = token as Tokens.Table;
          const rows = [table.header, ...table.rows]
            .filter((row) => row.length > 0)
            .map((row) => row.map((cell) => spoken(cell.tokens)).filter((cell) => cell !== "").join("，"))
            .filter((row) => row !== "");
          pieces.push({ kind: "text", text: rows.join("\n") });
          break;
        }
        case "blockquote":
          walk((token as Tokens.Blockquote).tokens, item);
          break;
        case "list": {
          const listToken = token as Tokens.List;
          const first = typeof listToken.start === "number" ? listToken.start : 1;
          listToken.items.forEach((entry, index) => {
            const nested: Item = { marker: listToken.ordered ? `${first + index}.` : undefined, used: false };
            walk(entry.task ? withBox(entry.tokens, entry.checked === true) : entry.tokens, nested);
          });
          break;
        }
        default:
          // space, hr, def and anything else make no block of text.
          break;
      }
    }
  };
  walk(marked.lexer(markdown, { gfm: true }), undefined);
  return pieces;
}

/** A task item's box is text in front of the item's own first text, as the app's parser leaves it. */
function withBox(tokens: Token[], checked: boolean): Token[] {
  const rest = tokens.filter((token) => token.type !== "checkbox");
  const [first, ...others] = rest;
  const box = { type: "text", raw: "", text: checked ? "[x] " : "[ ] " } as Token;
  if (first && (first.type === "text" || first.type === "paragraph")) {
    const inline = (first as Tokens.Text).tokens ?? [{ type: "text", raw: first.raw, text: (first as Tokens.Text).text } as Token];
    return [{ ...first, tokens: [box, ...inline] } as Token, ...others];
  }
  return [{ type: "paragraph", raw: "", text: "", tokens: [box] } as Token, ...rest];
}

/**
 * What a reply is read as, or null when there is nothing to read. The same text as
 * SpokenText.utterance(markdown:) gives in the app for the same Markdown.
 */
export function spokenText(markdown: string): string | null {
  const pieces = piecesOf(markdown);
  const prose = pieces.flatMap((piece) => (piece.kind === "text" ? [piece.text] : []));
  const skipped = languageOf(prose.join("\n")) === "english" ? "code skipped" : "代码略过";
  const text = pieces
    .map((piece) => (piece.kind === "text" ? piece.text.trim() : skipped))
    .filter((piece) => piece !== "")
    .join("\n");
  // Nothing to say when only punctuation and whitespace are left, as after an emoji-only reply.
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return graphemes(text).slice(0, SPOKEN_TEXT_LIMIT).join("");
}
