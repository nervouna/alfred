// Finding a quote a model wrote in the message of the owner it names. A model copying Chinese text often writes the ASCII
// form of a mark (`,` for `，`), so a quote not found as it stands is looked for again with both sides folded by Unicode
// compatibility (NFKC), one code point at a time so that a position in the folded text maps back to the owner's own
// characters. What is returned is always the stretch of the owner's message, never the model's copy.

/** Whitespace collapsed to single spaces, at both ends trimmed: how a quote is compared with the owner's message. */
export const collapse = (text: string): string => text.replace(/\s+/g, " ").trim();

/** A text folded code point by code point, with where each folded UTF-16 unit came from: `from[k]` to `to[k]` is the code point of the original that produced unit k. */
export interface Folded {
  text: string;
  from: number[];
  to: number[];
}

export function foldCodePoints(text: string): Folded {
  let out = "";
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const cp of text) {
    const folded = cp.normalize("NFKC");
    for (let i = 0; i < folded.length; i++) {
      from.push(at);
      to.push(at + cp.length);
    }
    out += folded;
    at += cp.length;
  }
  return { text: out, from, to };
}

/** A quote that was found: the stretch of the owner's message, and whether it took the fold to find it. */
export interface FoundQuote {
  text: string;
  folded: boolean;
}

/**
 * The stretch of `message` that `quote` copies, or undefined. The quote's whitespace is collapsed (the message is
 * compared as the caller gives it). `view` is how the model was shown the message, when that changed it without
 * changing its length (a defused tag opening): what the model copied from there is found too, and the stretch comes
 * from the owner's own text. The exact comparison comes first; the fold only for what it does not find, and a fold
 * match has to start and end between two of the owner's characters.
 */
export function findQuote(message: string, quote: string, view?: (text: string) => string): FoundQuote | undefined {
  const needle = collapse(quote);
  if (needle === "") return undefined;
  const views = view === undefined ? [message] : [message, view(message)];
  for (const haystack of views) {
    const at = haystack.indexOf(needle);
    if (at >= 0) return { text: message.slice(at, at + needle.length), folded: false };
  }
  const wanted = foldCodePoints(needle).text;
  if (wanted === "") return undefined;
  for (const haystack of views) {
    const folded = foldCodePoints(haystack);
    for (let at = folded.text.indexOf(wanted); at >= 0; at = folded.text.indexOf(wanted, at + 1)) {
      const last = at + wanted.length - 1;
      const startsClean = at === 0 || folded.from[at - 1] !== folded.from[at];
      const endsClean = last === folded.text.length - 1 || folded.from[last + 1] !== folded.from[last];
      if (startsClean && endsClean) return { text: message.slice(folded.from[at], folded.to[last]), folded: true };
    }
  }
  return undefined;
}
