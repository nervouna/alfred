// Matching a step's target against what is on the page. These functions are
// plain JavaScript under their types, self-contained, and are also sent into the
// page as source text (page-lib.ts), so a unit test and the page run the same code.

export interface Item {
  role: string;
  name: string;
}

/** Case and runs of white space do not count. */
export function normalize(text: string): string {
  return String(text).replace(/\s+/g, " ").trim().toLowerCase();
}

/** The items of the given role (any, when none) whose name equals `name` whole; when none does, those that contain it. In their order. */
export function pickMatches<T extends Item>(items: T[], role: string | undefined, name: string): T[] {
  const want = normalize(name);
  const wantRole = role === undefined ? undefined : String(role).toLowerCase();
  const pool = items.filter((item) => wantRole === undefined || item.role.toLowerCase() === wantRole);
  const whole = pool.filter((item) => normalize(item.name) === want);
  if (whole.length > 0) return whole;
  return pool.filter((item) => normalize(item.name).includes(want));
}

export type Choice<T> = { item: T } | { error: string; candidates?: string[] };

/** One of `matches`: the one at `nth` when given, the only one otherwise; several without `nth` is an error that lists up to 5. */
export function choose<T>(matches: T[], nth: number | undefined, describe: (item: T) => string): Choice<T> {
  if (nth !== undefined) {
    const item = matches[nth];
    if (item === undefined) return { error: matches.length === 0 ? "no visible element fits" : `nth ${nth} is out of range: ${matches.length} visible elements fit` };
    return { item };
  }
  if (matches.length === 0) return { error: "no visible element fits" };
  if (matches.length > 1) return { error: `${matches.length} visible elements fit; give an nth (from 0) or a narrower target`, candidates: matches.slice(0, 5).map(describe) };
  return { item: matches[0] as T };
}
