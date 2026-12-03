// One browser run: the pages (tabs) it has, what it refuses, and the steps it
// does. It judges documents, so that a refusal has a reason the agent can read.
// Where anything may connect to is decided in exit.ts.

import type { DevTools } from "./pipe.ts";
import { classify, isXHost, type Rules } from "./address.ts";
import type { Exit } from "./exit.ts";
import { PAGE_LIB } from "./page-lib.ts";
import { MAX_REFUSED, type Refused, type StepResult } from "./result.ts";
import type { Request, Step } from "./request.ts";

const SETTLE_CAP_MS = 10_000;
const SETTLE_MIN_MS = 300;
const QUIET_MS = 500;
/** The same for a page that has not finished loading: its scripts may still be at work after the last request. */
const LOADING_QUIET_MS = 3000;
const WAIT_FOR_MS = 10_000;
/** The tallest picture of a full page, in pixels. */
const MAX_PICTURE_HEIGHT = 5000;

const VIEWPORTS = {
  desktop: { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
} as const;

/** What a request type is not counted as "the network is busy": long-lived connections. */
const NOT_BUSY = new Set(["WebSocket", "EventSource", "Ping", "CSPViolationReport", "Prefetch"]);

export interface Tab {
  targetId: string;
  sessionId: string;
  frameId: string;
  url: string;
  status: number;
  loading: boolean;
  /** Told to open the request's address, and nothing of it has begun: what the tab reports meanwhile is of the empty page before. */
  opening: boolean;
  loadedAt: number;
  lastNet: number;
  inflight: Set<string>;
  /** A window that is not followed (opened without a click, or a click's second one): it runs only to be closed, and may request nothing. */
  doomed: boolean;
  /** Main-document requests in flight: id to address, so that a failure can say which address. */
  documents: Map<string, string>;
  /** Why the main document's last navigation did not load, when it did not. */
  failure?: { url: string; errorText: string };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    url = parsed.href;
  } catch {
    // Not an address: shown as it is, cut.
  }
  return url.length > 200 ? `${url.slice(0, 199)}…` : url;
}

function withoutFragment(href: string): string {
  const at = href.indexOf("#");
  return at < 0 ? href : href.slice(0, at);
}

export class Session {
  readonly refused: Refused[] = [];
  current: Tab | undefined;
  /** Public while the page the browser is on, or any it was on, has a public address. */
  mode: "public" | "local" = "public";

  #dt: DevTools;
  #request: Request;
  #rules: Rules;
  #exit: Exit;
  #tabs = new Map<string, Tab>();
  #popupAllowed = false;
  #firstTab: ((tab: Tab) => void) | undefined;
  #startUrl: string;
  #startPending = true;
  #firstSeen = false;
  /** Ends the steps' time: a wait never goes beyond it. */
  stepsEnd: number;

  constructor(dt: DevTools, request: Request, rules: Rules, exit: Exit, stepsEnd: number) {
    this.#dt = dt;
    this.#request = request;
    this.#rules = rules;
    this.#exit = exit;
    this.#startUrl = withoutFragment(request.url);
    this.stepsEnd = stepsEnd;
    dt.on("Target.attachedToTarget", (p) => void this.#attached(p));
    dt.on("Fetch.requestPaused", (p, sid) => void this.#paused(p, sid));
    dt.on("Page.frameStartedLoading", (p, sid) => {
      const tab = this.#tab(sid);
      if (tab && p.frameId === tab.frameId) {
        tab.loading = true;
        tab.loadedAt = 0;
      }
    });
    dt.on("Page.frameStoppedLoading", (p, sid) => {
      const tab = this.#tab(sid);
      if (tab && !tab.opening && p.frameId === tab.frameId) {
        tab.loading = false;
        tab.loadedAt = Date.now();
      }
    });
    dt.on("Page.frameNavigated", (p, sid) => void this.#navigated(p.frame, sid));
    dt.on("Page.navigatedWithinDocument", (p, sid) => {
      const tab = this.#tab(sid);
      if (tab && p.frameId === tab.frameId) tab.url = p.url;
    });
    dt.on("Network.requestWillBeSent", (p, sid) => {
      const tab = this.#tab(sid);
      if (!tab) return;
      tab.lastNet = Date.now();
      if (!NOT_BUSY.has(p.type)) tab.inflight.add(p.requestId);
      if (p.type === "Document" && p.frameId === tab.frameId) {
        tab.opening = false;
        tab.documents.set(p.requestId, p.request.url);
      }
    });
    const finished = (p: { requestId: string }, sid: string | undefined) => {
      const tab = this.#tab(sid);
      if (!tab) return;
      tab.lastNet = Date.now();
      tab.inflight.delete(p.requestId);
    };
    dt.on("Network.loadingFinished", (p, sid) => {
      finished(p, sid);
      this.#tab(sid)?.documents.delete(p.requestId);
    });
    dt.on("Network.loadingFailed", (p, sid) => {
      finished(p, sid);
      const tab = this.#tab(sid);
      const url = tab?.documents.get(p.requestId);
      if (!tab || url === undefined) return;
      tab.documents.delete(p.requestId);
      // A navigation that the program refused, or that another one replaced, is aborted: not a page that failed.
      // An empty answer with an error status is no failure of the document: the status says it, and the browser shows a page of its own.
      if (p.canceled || p.blockedReason !== undefined || p.errorText === "net::ERR_ABORTED" || p.errorText === "net::ERR_HTTP_RESPONSE_CODE_FAILURE") return;
      let errorText = String(p.errorText ?? "");
      // The browser's only way out is the exit, and it sees every failure there as one proxy error: the exit knows the real one.
      if (/^net::ERR_(SOCKS|PROXY|TUNNEL)_/.test(errorText)) {
        const why = this.#exitFailure(url);
        if (why === "denied") return;
        if (why !== undefined) errorText = why;
      }
      tab.failure = { url, errorText };
      // It failed before an answer: the status still held is that of the page before.
      tab.status = 0;
    });
    dt.on("Network.responseReceived", (p, sid) => {
      const tab = this.#tab(sid);
      if (tab && p.type === "Document" && p.frameId === tab.frameId) {
        tab.status = p.response.status;
        tab.failure = undefined;
        // Answered: if the rest of it breaks off, the browser shows what came, and the result has that.
        tab.documents.delete(p.requestId);
      }
    });
    dt.on("Page.javascriptDialogOpening", (p, sid) => {
      // A dialog is dismissed, except the one a page asks before it is left: that one lets the page go.
      void this.#dt.send("Page.handleJavaScriptDialog", { accept: p.type === "beforeunload" }, sid).catch(() => {});
    });
    dt.on("Browser.downloadWillBegin", (p) => this.#refuse({ kind: "download", url: shortUrl(p.url ?? ""), reason: "downloads are not kept" }));
  }

  /** What the exit says about the last connection for `url`: a `net::ERR_…` name, "denied" when the rules refused it, or undefined. */
  #exitFailure(url: string): string | undefined {
    try {
      const parsed = new URL(url);
      if (parsed.hostname.startsWith("[")) return undefined;
      return this.#exit.failureOf(parsed.hostname.toLowerCase().replace(/\.+$/, ""), Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)));
    } catch {
      return undefined;
    }
  }

  #tab(sessionId: string | undefined): Tab | undefined {
    return sessionId === undefined ? undefined : this.#tabs.get(sessionId);
  }

  #setMode(mode: "public" | "local"): void {
    this.mode = mode;
    this.#exit.setMode(mode);
  }

  #refuse(entry: Refused): void {
    if (this.refused.length >= MAX_REFUSED) return;
    if (this.refused.some((other) => other.kind === entry.kind && other.url === entry.url && other.reason === entry.reason)) return;
    this.refused.push(entry);
  }

  /** Decides the mode from the request's own address, opens the first page, and returns when it is ready. */
  async start(): Promise<void> {
    const verdict = await classify(new URL(this.#request.url), this.#rules);
    this.#setMode(verdict === "local" ? "local" : "public");
    await this.#dt.send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
    await this.#dt.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const ready = new Promise<Tab>((resolve) => (this.#firstTab = resolve));
    // Chrome opens a page of its own; a headless shell does not.
    const { targetInfos } = await this.#dt.send("Target.getTargets");
    if (!targetInfos.some((info: { type: string }) => info.type === "page")) await this.#dt.send("Target.createTarget", { url: "about:blank" });
    await ready;
  }

  async #attached(p: { sessionId: string; waitingForDebugger: boolean; targetInfo: { targetId: string; type: string } }): Promise<void> {
    const { sessionId, targetInfo } = p;
    const release = () => this.#dt.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    if (targetInfo.type !== "page") {
      // Workers and the like: let them run, they are not pages.
      if (p.waitingForDebugger) await release();
      return;
    }
    // Every page after the first is a window some page opened (a link with target=_blank has no opener).
    const popup = this.current !== undefined || this.#firstSeen;
    this.#firstSeen = true;
    const doomed = popup && !this.#popupAllowed;
    // Taken before the first await: a click that opens two windows is followed into one.
    if (popup) this.#popupAllowed = false;
    const tab: Tab = { targetId: targetInfo.targetId, sessionId, frameId: targetInfo.targetId, url: "", status: 0, loading: false, opening: false, loadedAt: 0, lastNet: Date.now(), inflight: new Set(), doomed, documents: new Map() };
    this.#tabs.set(sessionId, tab);
    const view = VIEWPORTS[this.#request.viewport];
    const send = (method: string, params: Record<string, unknown> = {}) => this.#dt.send(method, params, sessionId);
    try {
      // The document filter is on before the page runs. The others are sent together with the release: a popup answers them only once it runs.
      const patterns = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }];
      // The browser's own setting does not stop every kind of image from being asked for, so they are stopped here too.
      if (!this.#request.images) patterns.push({ urlPattern: "*", resourceType: "Image", requestStage: "Request" });
      await send("Fetch.enable", { patterns });
      await Promise.all([
        send("Page.enable"),
        send("Network.enable"),
        send("Emulation.setDeviceMetricsOverride", { ...view, screenWidth: view.width, screenHeight: view.height }),
        send("Emulation.setFocusEmulationEnabled", { enabled: true }),
        release(),
      ]);
      const tree = await send("Page.getFrameTree");
      tab.frameId = tree.frameTree.frame.id;
    } catch {
      // The tab went away while it was being set up.
    }
    if (doomed) {
      // It has to run before it can be closed, which the page that opened it may be waiting for.
      this.#refuse({ kind: "popup", reason: "a page opened a window without a click, or more than one with it; it was closed" });
      await this.#dt.send("Target.closeTarget", { targetId: targetInfo.targetId }).catch(() => {});
      this.#tabs.delete(sessionId);
    } else if (popup) {
      this.current = tab;
    } else if (this.current === undefined) {
      this.current = tab;
      this.#firstTab?.(tab);
    }
  }

  /** Why a document may not be opened, or undefined when it may. */
  async #judge(urlText: string, main: boolean): Promise<string | undefined> {
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      return "not an address";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "only http and https documents are opened";
    if (isXHost(url.hostname)) return "X is not opened in the browser: it goes through its own tools";
    if (this.#startPending && withoutFragment(url.href) === this.#startUrl) {
      this.#startPending = false;
      return undefined;
    }
    const verdict = await classify(url, this.#rules);
    if (this.mode === "public") {
      if (verdict === "unknown") return "the name does not resolve, so it cannot be checked";
      if (verdict !== "public") return "a page at a public address may not open a local one";
      return undefined;
    }
    // From a local page to a public one: the page it lands on is public, and so is every page after it.
    if (verdict === "public" || verdict === "mixed") {
      // A frame from a public address would be a public page that may reach local ones.
      if (!main) return "a page at a local address may not hold a frame from a public one";
      this.#setMode("public");
    }
    return undefined;
  }

  async #paused(p: { requestId: string; frameId: string; resourceType?: string; request: { url: string } }, sessionId: string | undefined): Promise<void> {
    if (p.resourceType === "Image") {
      await this.#dt.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
      return;
    }
    const tab = this.#tab(sessionId);
    let reason: string | undefined;
    try {
      if (tab?.doomed) reason = "a window that is not followed may not load anything";
      else reason = await this.#judge(p.request.url, tab !== undefined && p.frameId === tab.frameId);
    } catch {
      reason = "the address could not be checked";
    }
    if (reason === undefined) {
      await this.#dt.send("Fetch.continueRequest", { requestId: p.requestId }, sessionId).catch(() => {});
      return;
    }
    const main = tab !== undefined && p.frameId === tab.frameId;
    if (!tab?.doomed) this.#refuse({ kind: main ? "navigation" : "frame", url: shortUrl(p.request.url), reason });
    await this.#dt.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Aborted" }, sessionId).catch(() => {});
  }

  async #navigated(frame: { id: string; parentId?: string; url: string }, sessionId: string | undefined): Promise<void> {
    const tab = this.#tab(sessionId);
    if (!tab) return;
    if (frame.parentId === undefined) tab.url = frame.url;
    // Documents that no request carries (data:, blob:, ...) are not opened either; the browser's own error pages and the empty ones are not documents of the web.
    const scheme = frame.url.slice(0, frame.url.indexOf(":") + 1).toLowerCase();
    if (scheme === "http:" || scheme === "https:" || scheme === "about:" || scheme === "chrome-error:" || frame.url === "") return;
    this.#refuse({ kind: frame.parentId === undefined ? "navigation" : "frame", url: shortUrl(frame.url), reason: "only http and https documents are opened" });
    await this.#dt.send("Page.navigate", { url: "about:blank", frameId: frame.id }, sessionId).catch(() => {});
  }

  // --- Doing things on the current page -------------------------------------------

  #budget(max = 15_000): number {
    return Math.max(500, Math.min(max, this.stepsEnd - Date.now()));
  }

  /** Runs one of the page library's functions in the isolated world of the current page; `call` is its source text. */
  async page(call: string, timeoutMs = this.#budget()): Promise<any> {
    const tab = this.current as Tab;
    const world = await this.#dt.send("Page.createIsolatedWorld", { frameId: tab.frameId, worldName: "alfred" }, tab.sessionId, timeoutMs);
    const answer = await this.#dt.send(
      "Runtime.evaluate",
      { contextId: world.executionContextId, expression: `(() => {\n${PAGE_LIB}\nreturn ${call};\n})()`, returnByValue: true },
      tab.sessionId,
      timeoutMs,
    );
    if (answer.exceptionDetails) throw new Error(String(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text).split("\n")[0]?.slice(0, 200));
    return answer.result.value;
  }

  async navigate(): Promise<void> {
    const tab = this.current as Tab;
    tab.loading = true;
    tab.opening = true;
    tab.loadedAt = 0;
    // The answer comes with the response headers, which a stalled server never sends; settle() is what waits.
    const answered = () => {
      if (!tab.opening) return;
      // Answered without a request: nothing is being loaded.
      tab.opening = false;
      tab.loading = false;
      tab.loadedAt = Date.now();
    };
    void this.#dt.send("Page.navigate", { url: this.#request.url }, tab.sessionId, 60_000).then(answered, answered);
  }

  /**
   * Waits for the page to settle: loaded, and no request in flight for 500 ms or 500 ms since the load event; or still
   * loading, and no request in flight for 3 s.
   * Returns "deadline" when the steps' time ran out first.
   */
  async settle(): Promise<"settled" | "capped" | "deadline"> {
    const began = Date.now();
    for (;;) {
      await sleep(50);
      const now = Date.now();
      if (now >= this.stepsEnd) return "deadline";
      const tab = this.current as Tab;
      if (now - began >= SETTLE_CAP_MS) return "capped";
      if (now - began < SETTLE_MIN_MS) continue;
      if (tab.opening) continue;
      const quiet = tab.inflight.size === 0 && now - tab.lastNet >= (tab.loading ? LOADING_QUIET_MS : QUIET_MS);
      const loaded = !tab.loading && tab.loadedAt > 0 && now - tab.loadedAt >= QUIET_MS;
      if (quiet || loaded) return "settled";
    }
  }

  async #key(key: "Enter" | "Escape" | "Tab"): Promise<void> {
    const tab = this.current as Tab;
    const codes = { Enter: 13, Escape: 27, Tab: 9 } as const;
    const base = { key, code: key, windowsVirtualKeyCode: codes[key], nativeVirtualKeyCode: codes[key] };
    await this.#dt.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) }, tab.sessionId, this.#budget());
    await this.#dt.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, tab.sessionId, this.#budget());
  }

  async #backspace(): Promise<void> {
    const tab = this.current as Tab;
    const base = { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
    await this.#dt.send("Input.dispatchKeyEvent", { type: "keyDown", ...base }, tab.sessionId, this.#budget());
    await this.#dt.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, tab.sessionId, this.#budget());
  }

  /** Does one step. Never throws: a failure is the step's result. */
  async run(step: Step): Promise<{ result: StepResult; deadline?: boolean }> {
    const name = Object.keys(step).find((key) => key !== "value") as string;
    const failed = (reason: string, candidates?: string[]): { result: StepResult } => ({ result: { step: name, ok: false, reason, ...(candidates && candidates.length > 0 ? { candidates } : {}) } });
    const outcome = (answer: { error?: string; candidates?: string[] }): { result: StepResult } | undefined => (answer.error === undefined ? undefined : failed(answer.error, answer.candidates));
    const ok = { result: { step: name, ok: true } as StepResult };
    try {
      const arg = JSON.stringify((step as Record<string, unknown>)[name]);
      if ("click" in step) {
        const spot = await this.page(`opClick(${arg})`);
        const refused = outcome(spot);
        if (refused) return refused;
        const end = await this.#withPopups(async () => {
          const tab = this.current as Tab;
          const mouse = (type: string) => this.#dt.send("Input.dispatchMouseEvent", { type, x: spot.x, y: spot.y, button: "left", clickCount: 1 }, tab.sessionId, this.#budget());
          await this.#dt.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: spot.x, y: spot.y }, tab.sessionId, this.#budget());
          await mouse("mousePressed");
          await mouse("mouseReleased");
        });
        if (end === "deadline") return { ...ok, deadline: true };
      } else if ("fill" in step) {
        const answer = await this.page(`opFill(${arg})`);
        const refused = outcome(answer);
        if (refused) return refused;
        if (step.value === "") await this.#backspace();
        else await this.#dt.send("Input.insertText", { text: step.value }, (this.current as Tab).sessionId, this.#budget());
      } else if ("select" in step) {
        const refused = outcome(await this.page(`opSelect(${arg}, ${JSON.stringify(step.value)})`));
        if (refused) return refused;
      } else if ("press" in step) {
        if ((await this.#withPopups(() => this.#key(step.press))) === "deadline") return { ...ok, deadline: true };
      } else if ("waitFor" in step) {
        const until = Math.min(Date.now() + WAIT_FOR_MS, this.stepsEnd);
        for (;;) {
          const answer = await this.page(`opExists(${arg})`);
          if (answer.error !== undefined) return failed(answer.error);
          if (answer.found) break;
          if (Date.now() >= until) return Date.now() >= this.stepsEnd ? { result: { step: name, ok: false, reason: "the time ran out" }, deadline: true } : failed(`it did not appear within ${WAIT_FOR_MS / 1000} s`);
          await sleep(150);
        }
      } else if ("waitMs" in step) {
        const end = Date.now() + step.waitMs;
        await sleep(Math.min(step.waitMs, Math.max(0, this.stepsEnd - Date.now())));
        if (end > this.stepsEnd) return { result: { step: name, ok: false, reason: "the time ran out" }, deadline: true };
      } else {
        await this.page(`opScroll(${JSON.stringify(step.scroll)})`);
        if ((await this.settle()) === "deadline") return { ...ok, deadline: true };
      }
    } catch (err) {
      const late = Date.now() >= this.stepsEnd;
      return { result: { step: name, ok: false, reason: late ? "the time ran out" : String((err as Error).message).slice(0, 200) }, ...(late ? { deadline: true } : {}) };
    }
    return ok;
  }

  /** `act` may open a window; the first one it opens is followed. The page is then settled. */
  async #withPopups(act: () => Promise<void>): Promise<"settled" | "capped" | "deadline"> {
    this.#popupAllowed = true;
    try {
      await act();
      return await this.settle();
    } finally {
      this.#popupAllowed = false;
    }
  }

  /** Ends a script that holds the page, and the loading that is not going to end. */
  async interrupt(): Promise<void> {
    const tab = this.current;
    if (!tab) return;
    await Promise.allSettled([
      this.#dt.send("Runtime.terminateExecution", {}, tab.sessionId, 1000),
      this.#dt.send("Page.stopLoading", {}, tab.sessionId, 1000),
    ]);
  }

  /** The picture of the page as base64 JPEG, or undefined. */
  async picture(quality: number, mode: "viewport" | "full", timeoutMs: number): Promise<string | undefined> {
    const tab = this.current;
    if (!tab) return undefined;
    try {
      const view = VIEWPORTS[this.#request.viewport];
      const params: Record<string, unknown> = { format: "jpeg", quality };
      if (mode === "full") {
        const metrics = await this.#dt.send("Page.getLayoutMetrics", {}, tab.sessionId, timeoutMs);
        const height = Math.max(1, Math.min(Math.ceil(metrics.cssContentSize.height), Math.floor(MAX_PICTURE_HEIGHT / view.deviceScaleFactor)));
        params.captureBeyondViewport = true;
        params.clip = { x: 0, y: 0, width: view.width, height, scale: 1 };
      }
      const shot = await this.#dt.send("Page.captureScreenshot", params, tab.sessionId, timeoutMs);
      return typeof shot.data === "string" ? shot.data : undefined;
    } catch {
      return undefined;
    }
  }
}
