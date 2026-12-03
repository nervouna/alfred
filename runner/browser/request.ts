// The request `alfred-browse` takes as its one argument, checked strictly:
// an unknown key anywhere is an error, and so is a value outside its limits.

export const MAX_REQUEST_BYTES = 16 * 1024;
export const MAX_STEPS = 20;
export const MAX_WAIT_MS = 5000;
export const MIN_DEADLINE_MS = 5000;
export const MAX_DEADLINE_MS = 90_000;
export const DEFAULT_DEADLINE_MS = 45_000;

export type Target = { role?: string; name: string; nth?: number } | { css: string; nth?: number };

export type Step =
  | { click: Target }
  | { fill: Target; value: string }
  | { select: Target; value: string }
  | { press: "Enter" | "Escape" | "Tab" }
  | { waitFor: Target }
  | { waitMs: number }
  | { scroll: "down" | "end" };

export interface Request {
  url: string;
  steps: Step[];
  screenshot: "none" | "viewport" | "full";
  viewport: "desktop" | "phone";
  images: boolean;
  deadlineMs: number;
}

export class RequestError extends Error {}

type Obj = Record<string, unknown>;

function fail(message: string): never {
  throw new RequestError(message);
}

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(object: Obj, allowed: string[], where: string): void {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(`${where}: unknown key "${key.slice(0, 40)}"`);
}

function text(value: unknown, where: string, max: number): string {
  if (typeof value !== "string" || value.length === 0) fail(`${where} must be a non-empty string`);
  if (value.length > max) fail(`${where} is longer than ${max} characters`);
  return value;
}

function integer(value: unknown, where: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) fail(`${where} must be an integer from ${min} to ${max}`);
  return value;
}

function oneOf<T extends string>(value: unknown, where: string, options: readonly T[]): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) fail(`${where} must be ${options.map((o) => `"${o}"`).join(", ")}`);
  return value as T;
}

function target(value: unknown, where: string): Target {
  if (!isObject(value)) fail(`${where} must be an object`);
  const nth = value.nth === undefined ? undefined : integer(value.nth, `${where}.nth`, 0, 1000);
  if ("css" in value) {
    onlyKeys(value, ["css", "nth"], where);
    return { css: text(value.css, `${where}.css`, 500), ...(nth === undefined ? {} : { nth }) };
  }
  onlyKeys(value, ["role", "name", "nth"], where);
  if (value.name === undefined) fail(`${where} needs a "name" or a "css"`);
  const role = value.role === undefined ? undefined : text(value.role, `${where}.role`, 40);
  const name = text(value.name, `${where}.name`, 500);
  if (name.trim() === "") fail(`${where}.name must not be blank`);
  return { ...(role === undefined ? {} : { role }), name, ...(nth === undefined ? {} : { nth }) };
}

const ACTIONS = ["click", "fill", "select", "press", "waitFor", "waitMs", "scroll"] as const;

function step(value: unknown, where: string): Step {
  if (!isObject(value)) fail(`${where} must be an object`);
  const actions = Object.keys(value).filter((key) => (ACTIONS as readonly string[]).includes(key));
  if (actions.length !== 1) fail(`${where} must have exactly one of ${ACTIONS.join(", ")}`);
  const action = actions[0] as (typeof ACTIONS)[number];
  const withValue = action === "fill" || action === "select";
  onlyKeys(value, withValue ? [action, "value"] : [action], where);
  switch (action) {
    case "click":
      return { click: target(value.click, `${where}.click`) };
    case "waitFor":
      return { waitFor: target(value.waitFor, `${where}.waitFor`) };
    case "fill":
    case "select": {
      if (typeof value.value !== "string") fail(`${where}.value must be a string`);
      if (action === "select" && value.value === "") fail(`${where}.value must not be empty`);
      return action === "fill" ? { fill: target(value.fill, `${where}.fill`), value: value.value } : { select: target(value.select, `${where}.select`), value: value.value };
    }
    case "press":
      return { press: oneOf(value.press, `${where}.press`, ["Enter", "Escape", "Tab"] as const) };
    case "waitMs":
      return { waitMs: integer(value.waitMs, `${where}.waitMs`, 0, MAX_WAIT_MS) };
    case "scroll":
      return { scroll: oneOf(value.scroll, `${where}.scroll`, ["down", "end"] as const) };
  }
}

/** The address the request opens: `http:` or `https:`, without credentials. */
export function checkUrl(value: unknown): URL {
  if (typeof value !== "string" || value === "") fail("url must be a non-empty string");
  if (value.length > 2048) fail("url is longer than 2048 characters");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail("url is not an address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("url must be http: or https:");
  if (url.username !== "" || url.password !== "") fail("url must not carry credentials");
  if (url.hostname === "") fail("url has no host");
  return url;
}

/** `argument` is the one argument as the program received it. Throws RequestError, whose message is one line. */
export function parseRequest(argument: string): Request {
  if (Buffer.byteLength(argument) > MAX_REQUEST_BYTES) fail(`the request is longer than ${MAX_REQUEST_BYTES} bytes`);
  let raw: unknown;
  try {
    raw = JSON.parse(argument);
  } catch {
    return fail("the request is not JSON");
  }
  if (!isObject(raw)) fail("the request must be a JSON object");
  onlyKeys(raw, ["url", "steps", "screenshot", "viewport", "images", "deadlineMs"], "request");
  const url = checkUrl(raw.url).href;
  const rawSteps = raw.steps ?? [];
  if (!Array.isArray(rawSteps)) fail("steps must be an array");
  if (rawSteps.length > MAX_STEPS) fail(`steps has more than ${MAX_STEPS} entries`);
  if (raw.images !== undefined && typeof raw.images !== "boolean") fail("images must be true or false");
  return {
    url,
    steps: rawSteps.map((item, i) => step(item, `steps[${i}]`)),
    screenshot: raw.screenshot === undefined ? "viewport" : oneOf(raw.screenshot, "screenshot", ["none", "viewport", "full"] as const),
    viewport: raw.viewport === undefined ? "desktop" : oneOf(raw.viewport, "viewport", ["desktop", "phone"] as const),
    images: raw.images ?? true,
    deadlineMs: raw.deadlineMs === undefined ? DEFAULT_DEADLINE_MS : integer(raw.deadlineMs, "deadlineMs", MIN_DEADLINE_MS, MAX_DEADLINE_MS),
  };
}
