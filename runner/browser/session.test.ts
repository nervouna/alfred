import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exit } from "./exit.ts";
import type { DevTools } from "./pipe.ts";
import { parseRequest } from "./request.ts";
import { Session } from "./session.ts";

const PAGE = "http://127.0.0.1:1/page";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A browser that says only what the test says, at the moment the test says it. Page.navigate is answered by `answer`. */
async function started() {
  const handlers = new Map<string, ((p: any, sid?: string) => void)[]>();
  const emit = (event: string, p: object) => handlers.get(event)?.forEach((handler) => handler(p, "s1"));
  let answer: (result: object) => void = () => {};
  const dt = {
    on: (event: string, handler: (p: any, sid?: string) => void) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    send: async (method: string) => {
      if (method === "Target.getTargets") {
        emit("Target.attachedToTarget", { sessionId: "s1", waitingForDebugger: true, targetInfo: { targetId: "main", type: "page" } });
        return { targetInfos: [{ type: "page" }] };
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.navigate") return new Promise((resolve) => (answer = resolve));
      return {};
    },
  } as unknown as DevTools;
  const session = new Session(dt, parseRequest(JSON.stringify({ url: PAGE })), { resolve: async () => [], testPublic: new Set() }, { setMode: () => {}, failureOf: () => undefined } as unknown as Exit, Date.now() + 20_000);
  await session.start();
  let settled: string | undefined;
  return {
    emit,
    answer: (result: object) => answer(result),
    navigate: async () => {
      await session.navigate();
      void session.settle().then((how) => (settled = how));
    },
    settled: () => settled,
    /** How it settled, however late a busy machine makes it. */
    whenSettled: async () => {
      for (const end = Date.now() + 9000; settled === undefined && Date.now() < end; ) await sleep(20);
      return settled;
    },
    request: () => emit("Network.requestWillBeSent", { requestId: "r1", type: "Document", frameId: "main", request: { url: PAGE } }),
    finish: () => emit("Network.loadingFinished", { requestId: "r1" }),
    stop: () => emit("Page.frameStoppedLoading", { frameId: "main" }),
  };
}

test("a browser that is slow to begin the navigation is waited for, and the empty page's own end is not the page's", async () => {
  const b = await started();
  await sleep(600);
  await b.navigate();
  b.stop();
  await sleep(1000);
  assert.equal(b.settled(), undefined, "nothing was requested yet");
  b.emit("Page.frameStartedLoading", { frameId: "main" });
  b.request();
  b.finish();
  b.stop();
  assert.equal(await b.whenSettled(), "settled");
});

test("a page that is still loading with no request in flight is not settled after 500 ms, and is after 3 s", async () => {
  const b = await started();
  await b.navigate();
  b.request();
  b.finish();
  await sleep(1500);
  assert.equal(b.settled(), undefined);
  assert.equal(await b.whenSettled(), "settled", "a load event that never comes does not cost the whole cap");
});

test("a navigation the browser answers without a request is not waited for", async () => {
  const b = await started();
  await b.navigate();
  b.answer({ errorText: "net::ERR_ABORTED" });
  b.stop();
  assert.equal(await b.whenSettled(), "settled");
});
