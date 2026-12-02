// What an external tool costs by what it returned, and the ceiling of an argument that sets how much it returns (the `perResult`,
// `reserveUsd` and `maxArg` of a `spend` entry in mcp-servers.json, see external.ts).

/** A dotted path into a JSON answer: names joined by dots, no index and no empty name. */
export const RESULT_PATH = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The text of an external tool's answer as a PostToolUse hook gets it in `tool_response`: the content array itself (the text blocks of
 * an ordinary answer, and of a `structuredContent` one the server also sent as text), or a plain string (the CLI's own error text
 * for an answer over its size limit). An object with a `content` array is read the same way.
 */
export function answerText(response: unknown): string | undefined {
  if (typeof response === "string") return response;
  const blocks = Array.isArray(response) ? response : isRecord(response) && Array.isArray(response.content) ? response.content : undefined;
  if (!blocks) return undefined;
  const texts = blocks.flatMap((b: unknown) => (isRecord(b) && b.type === "text" && typeof b.text === "string" ? [b.text] : []));
  return texts.length ? texts.join("") : undefined;
}

/** The answer as a JSON object, or undefined when it cannot be read as one: text that is not JSON, or JSON that is not an object. */
export function answerObject(response: unknown): Record<string, unknown> | undefined {
  const text = answerText(response);
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** How many results sit at `path`: the length of an array, one for an object, zero for anything else or nothing. */
function countAt(answer: Record<string, unknown>, path: string): number {
  let node: unknown = answer;
  for (const name of path.split(".")) {
    if (!isRecord(node) || !Object.hasOwn(node, name)) return 0;
    node = node[name];
  }
  if (Array.isArray(node)) return node.length;
  return isRecord(node) ? 1 : 0;
}

/** The results of an answer counted by each path, and what they cost at the prices of `perResult`. */
export function priceResults(answer: Record<string, unknown>, perResult: Readonly<Record<string, number>>): { units: number; usd: number } {
  let units = 0;
  let usd = 0;
  for (const [path, price] of Object.entries(perResult)) {
    const n = countAt(answer, path);
    units += n;
    usd += n * price;
  }
  return { units, usd };
}

/** The failures of a call that never reached the server. */
const NOT_SENT = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/;
/** The texts Claude Code writes itself for a call it sent and got no answer to: a timeout, a connection that broke, an HTTP error. */
const NO_ANSWER = /^(MCP server ".*" tool ".*" timed out after |Error POSTing to endpoint|E[A-Z]{3,}\b)/;

/**
 * Whether a failed call may have been carried out, and so charged, although its answer is missing. A `PostToolUseFailure` input has no
 * status and no code, only `error`: the server's own text when the server refused the call (an `isError` result, a JSON-RPC error),
 * Claude Code's text when there was no answer. A server that imitates the latter only makes its refusal count. An HTTP 4xx cannot
 * be told from a 5xx, so both count.
 */
export function outcomeUnknown(error: string, interrupted: boolean): boolean {
  return interrupted || (NO_ANSWER.test(error) && !NOT_SENT.test(error));
}

/** Whether `value` is a whole number from 1 to `max`, or a string of digits that is one, or a list of 1 to `max` items. */
function fitsCeiling(value: unknown, max: number): boolean {
  if (typeof value === "number") return Number.isInteger(value) && value >= 1 && value <= max;
  if (typeof value === "string") return /^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= max;
  return Array.isArray(value) && value.length >= 1 && value.length <= max;
}

/** A refusal reason when a call's input breaks a `maxArg` ceiling, else undefined. The reason names the ceiling. */
export function checkMaxArg(toolName: string, maxArg: Readonly<Record<string, number>> | undefined, input: unknown): string | undefined {
  if (!maxArg) return undefined;
  const given = isRecord(input) ? input : {};
  for (const [name, max] of Object.entries(maxArg)) {
    if (Object.hasOwn(given, name) && fitsCeiling(given[name], max)) continue;
    return `${toolName} was not called: the argument ${name} is required and must be a whole number from 1 to ${max}, or a list of 1 to ${max} items, because each result costs money. Call it again with ${name} within that ceiling.`;
  }
  return undefined;
}
