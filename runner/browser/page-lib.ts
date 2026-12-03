// What runs inside the page, in an isolated world (page scripts cannot reach it
// or change it). Each function is plain JavaScript under its types and calls
// the others by name, so `PAGE_LIB` can be built from their source text. Only a
// real browser runs these (runner/browser/check.ts); the matching they share
// with the unit tests is in target.ts.

import { choose, normalize, pickMatches } from "./target.ts";

declare const document: any;
declare const window: any;
declare const getComputedStyle: any;
declare const Event: any;

export const MAX_ELEMENTS = 150;
export const MAX_NAME_CHARS = 120;

const ELEMENT_ROLES = ["link", "button", "textbox", "searchbox", "spinbutton", "checkbox", "radio", "switch", "slider", "combobox", "listbox", "menuitem", "tab"];
const TEXT_TYPES = ["", "text", "search", "email", "url", "tel", "password", "number"];

function clean(text: any): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}

function textOf(node: any): string {
  return node.innerText || node.textContent || "";
}

function roleOf(el: any): string {
  const explicit = String(clean(el.getAttribute("role")).split(" ")[0] ?? "").toLowerCase();
  if (explicit && explicit !== "presentation" && explicit !== "none" && explicit !== "generic") return explicit;
  const tag = el.localName;
  if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : "";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "select") return el.multiple || el.size > 1 ? "listbox" : "combobox";
  if (tag === "textarea") return "textbox";
  if (tag === "img") return el.getAttribute("alt") === "" ? "" : "img";
  if (/^h[1-6]$/.test(tag)) return "heading";
  if (tag === "input") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "hidden") return "";
    if (["button", "submit", "reset", "image", "file", "color"].includes(type)) return "button";
    if (type === "checkbox" || type === "radio") return type;
    if (type === "range") return "slider";
    if (type === "number") return "spinbutton";
    if (type === "search") return "searchbox";
    return "textbox";
  }
  const editable = el.getAttribute("contenteditable");
  if (editable === "" || editable === "true" || editable === "plaintext-only") return "textbox";
  return "";
}

function nameOf(el: any): string {
  let name = "";
  const by = el.getAttribute("aria-labelledby");
  if (by) {
    name = by
      .split(/\s+/)
      .map((id: string) => {
        const ref = document.getElementById(id);
        return ref ? textOf(ref) : "";
      })
      .join(" ");
  }
  if (!clean(name)) name = el.getAttribute("aria-label") || "";
  if (!clean(name)) {
    const tag = el.localName;
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (el.labels && el.labels.length > 0) name = Array.from(el.labels).map(textOf).join(" ");
      if (!clean(name) && tag === "input" && (type === "button" || type === "submit" || type === "reset")) name = el.value || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
      if (!clean(name) && type === "image") name = el.getAttribute("alt") || "";
      if (!clean(name)) name = el.getAttribute("placeholder") || "";
    } else if (tag === "img") {
      name = el.getAttribute("alt") || "";
    } else {
      name = textOf(el);
      if (!clean(name)) {
        const image = el.querySelector("img[alt]");
        name = image ? image.getAttribute("alt") : "";
      }
    }
  }
  if (!clean(name)) name = el.getAttribute("title") || "";
  return clean(name);
}

function isVisible(el: any): boolean {
  const box = el.getBoundingClientRect();
  if (box.width < 1 || box.height < 1) return false;
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
  return getComputedStyle(el).visibility !== "hidden";
}

/** Every element of the document in order, open shadow roots included. */
function allElements(): any[] {
  const out: any[] = [];
  const visit = (root: any) => {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  visit(document);
  return out;
}

function collectRoled(): any[] {
  const items: any[] = [];
  for (const el of allElements()) {
    const role = roleOf(el);
    if (role === "") continue;
    const name = nameOf(el);
    if (name === "" || !isVisible(el)) continue;
    items.push({ role, name, el });
  }
  return items;
}

/** Visible elements with no element inside them and some text: what a page says, for waiting on it or pointing at it. */
function collectText(): any[] {
  const items: any[] = [];
  for (const el of allElements()) {
    if (el.children.length > 0 || ["script", "style", "noscript", "template", "option", "title"].includes(el.localName)) continue;
    const name = clean(textOf(el));
    if (name === "" || !isVisible(el)) continue;
    items.push({ role: "text", name, el });
  }
  return items;
}

function describeItem(item: any): string {
  return `${item.role} "${cut(item.name, 60)}"`;
}

function findAll(target: any): any[] {
  if (target.css !== undefined) {
    let found: any[];
    try {
      found = Array.from(document.querySelectorAll(target.css));
    } catch {
      throw new Error("the selector is not valid");
    }
    return found.filter(isVisible).map((el: any) => ({ role: el.localName, name: clean(textOf(el)) || clean(nameOf(el)), el }));
  }
  const matches = pickMatches(collectRoled(), target.role, target.name);
  if (matches.length > 0 || !(target.role === undefined || String(target.role).toLowerCase() === "text")) return matches;
  return pickMatches(collectText(), target.role, target.name);
}

function locate(target: any): any {
  let matches: any[];
  try {
    matches = findAll(target);
  } catch (err: any) {
    return { error: String(err && err.message) };
  }
  const choice: any = choose(matches, target.nth, describeItem);
  return choice.error === undefined ? { el: choice.item.el } : choice;
}

function opClick(target: any): any {
  const found = locate(target);
  if (found.error !== undefined) return found;
  found.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const box = found.el.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function opFill(target: any): any {
  const found = locate(target);
  if (found.error !== undefined) return found;
  const el = found.el;
  const tag = el.localName;
  const typed = tag === "textarea" || (tag === "input" && TEXT_TYPES.includes((el.getAttribute("type") || "").toLowerCase()));
  if (!typed && !el.isContentEditable) return { error: "it is not a text field" };
  if (el.disabled || el.readOnly) return { error: "the field is disabled or read-only" };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  el.focus();
  if (typed) el.select();
  else window.getSelection().selectAllChildren(el);
  return { ok: true };
}

function opSelect(target: any, text: string): any {
  const found = locate(target);
  if (found.error !== undefined) return found;
  const el = found.el;
  if (el.localName !== "select") return { error: "it is not a select" };
  if (el.disabled) return { error: "the select is disabled" };
  const options: any[] = Array.from(el.options);
  const want = normalize(text);
  const exact = options.filter((option) => clean(option.text) === clean(text));
  const wanted = exact.length > 0 ? exact : options.filter((option) => normalize(option.text) === want);
  const chosen = wanted[0];
  if (!chosen) return { error: `no option reads that; the options start with ${options.slice(0, 5).map((option) => `"${cut(clean(option.text), 40)}"`).join(", ")}` };
  if (chosen.disabled) return { error: "that option is disabled" };
  el.value = chosen.value;
  chosen.selected = true;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true };
}

/** Whether the target is on the page now (an ambiguous one is). */
function opExists(target: any): any {
  try {
    const matches = findAll(target);
    return { found: target.nth === undefined ? matches.length > 0 : matches.length > target.nth };
  } catch (err: any) {
    return { error: String(err && err.message) };
  }
}

function valueFor(el: any, role: string): string | undefined {
  if (el.localName === "input" && (el.getAttribute("type") || "").toLowerCase() === "password") return undefined;
  if (role === "checkbox" || role === "radio" || role === "switch") {
    if (el.localName === "input") return el.checked ? "checked" : "unchecked";
    const state = el.getAttribute("aria-checked");
    return state === "true" ? "checked" : state === "mixed" ? "mixed" : "unchecked";
  }
  if (el.localName === "select") return Array.from(el.selectedOptions).map((option: any) => clean(option.text)).join(", ");
  if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "slider") {
    const value = el.localName === "input" || el.localName === "textarea" ? el.value : el.isContentEditable ? textOf(el) : undefined;
    return value === undefined || value === "" ? undefined : cut(clean(value), MAX_NAME_CHARS);
  }
  return undefined;
}

/**
 * The visible text of a page that has open shadow roots, in reading order: a short walk over the
 * composed tree, where `innerText` stops at a shadow boundary. A host shows its shadow root and not its
 * light children; a slot shows what is assigned to it, or its own children when nothing is. Block
 * elements break lines (a paragraph leaves a blank line), `<br>` ends one, `pre` keeps its spaces,
 * and what has no box on the page stays out (`display: none`, `visibility: hidden`, a closed `details`, a canvas's fallback). It stops after a count of characters or
 * a time, and says so (`cut`).
 */
function shadowText(root: any): any {
  const END = Date.now() + 1500;
  const LIMIT = 200000;
  let out = "";
  let pending = 0;
  let cutShort = false;
  let steps = 0;
  const endsWith = (chars: string) => out === "" || chars.includes(out.charAt(out.length - 1));
  const flush = () => {
    if (pending > 0 && out !== "") {
      out = out.replace(/ +$/, "");
      let have = 0;
      while (have < out.length && out[out.length - 1 - have] === "\n") have++;
      if (pending > have) out += "\n".repeat(pending - have);
    }
    pending = 0;
  };
  const addText = (node: any, style: any) => {
    if (style.visibility !== "visible") return;
    const space = style.whiteSpace;
    let text = String(node.data);
    if (space === "pre" || space === "pre-wrap" || space === "break-spaces") {
      text = text.replace(/\r\n?/g, "\n");
    } else {
      text = space === "pre-line" ? text.replace(/[ \t\f\r]+/g, " ") : text.replace(/[ \t\n\r\f]+/g, " ");
      if (pending > 0 || endsWith(" \n\t")) text = text.replace(/^ /, "");
    }
    if (text === "") return;
    if (text.trim() !== "" && node.parentNode.localName !== "option") {
      // Text without a box is not on the page: what is inside a canvas, a video or a text area, for one.
      const range = document.createRange();
      range.selectNodeContents(node);
      if (range.getClientRects().length === 0) return;
    }
    if (style.textTransform === "uppercase") text = text.toUpperCase();
    if (style.textTransform === "lowercase") text = text.toLowerCase();
    flush();
    out += text;
  };
  const visit = (node: any, parent: any) => {
    if (cutShort) return;
    if (out.length > LIMIT || ((++steps & 255) === 0 && Date.now() > END)) {
      cutShort = true;
      return;
    }
    if (node.nodeType === 3) return addText(node, parent);
    if (node.nodeType !== 1) return;
    const style = getComputedStyle(node);
    const display = style.display;
    if (display === "none") return;
    // No box (a fallback, an SVG's title), or inside something that skips its content (a closed `details`). An option has no
    // box in a closed select, but a person can read it there; `display: contents` has none, but its children do.
    const option = node.localName === "option" || node.localName === "optgroup";
    if (display !== "contents" && !option && node.localName !== "br" && !node.checkVisibility()) return;
    if (node.localName === "br") {
      out = out.replace(/ +$/, "") + "\n";
      return;
    }
    // Like `innerText`, an element that is not visible leaves no line breaks, though its children may show.
    const shown = style.visibility === "visible";
    const cell = shown && display === "table-cell";
    const block = shown && display !== "table-cell" && display !== "contents" && !display.startsWith("inline") && !display.startsWith("ruby");
    const gap = node.localName === "p" ? 2 : 1;
    if (block) pending = Math.max(pending, gap);
    if (cell && node.previousElementSibling) {
      flush();
      out = out.replace(/ +$/, "") + "\t";
    }
    let kids = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
    if (node.localName === "slot") {
      const assigned = node.assignedNodes();
      if (assigned.length > 0) kids = assigned;
    }
    if (style.contentVisibility === "hidden") kids = [];
    if (node.localName === "details" && !node.open) kids = Array.from(node.children).filter((kid: any) => kid.localName === "summary").slice(0, 1);
    for (const kid of Array.from(kids)) visit(kid, style);
    if (block) pending = Math.max(pending, gap);
  };
  const style = getComputedStyle(root);
  for (const kid of Array.from(root.childNodes)) visit(kid, style);
  return { text: out.replace(/[ \t]+$/, ""), cut: cutShort };
}

function opRead(): any {
  const elements: any[] = [];
  let elementsCut = false;
  const all = allElements();
  for (const el of all) {
    const role = roleOf(el);
    if (!ELEMENT_ROLES.includes(role) || !isVisible(el)) continue;
    if (elements.length === MAX_ELEMENTS) {
      elementsCut = true;
      break;
    }
    const item: any = { role, name: cut(nameOf(el), MAX_NAME_CHARS) };
    const value = valueFor(el, role);
    if (value !== undefined && value !== "") item.value = value;
    if (el.disabled === true || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    elements.push(item);
  }
  const body = document.body || document.documentElement;
  // A page without an open shadow root reads as `innerText` does; with one, `innerText` leaves its content out.
  let text = body ? body.innerText || "" : "";
  let textCut = false;
  if (body && all.some((el: any) => el.shadowRoot)) {
    try {
      const read = shadowText(body);
      text = read.text;
      textCut = read.cut;
    } catch {
      // A tree too deep to walk keeps what `innerText` gives.
    }
  }
  return { title: document.title || "", text, textCut, elements, elementsCut };
}

function opScroll(how: string): any {
  if (how === "down") window.scrollBy({ top: window.innerHeight, behavior: "instant" });
  else window.scrollTo({ top: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0), behavior: "instant" });
  return { ok: true };
}

const FUNCTIONS = [
  normalize, pickMatches, choose, clean, cut, textOf, roleOf, nameOf, isVisible, allElements, shadowText, collectRoled, collectText, describeItem,
  findAll, locate, opClick, opFill, opSelect, opExists, valueFor, opRead, opScroll,
];

/** The source text of everything above, to be evaluated before a call. */
export const PAGE_LIB = [
  `var MAX_ELEMENTS = ${MAX_ELEMENTS}, MAX_NAME_CHARS = ${MAX_NAME_CHARS};`,
  `var ELEMENT_ROLES = ${JSON.stringify(ELEMENT_ROLES)}, TEXT_TYPES = ${JSON.stringify(TEXT_TYPES)};`,
  ...FUNCTIONS.map((fn) => fn.toString()),
].join("\n");
