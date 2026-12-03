// One call of the program: start the browser, open the page, do the steps, read
// the page, print. Everything is bounded by the request's deadline, which no
// page can stall: waiting for the browser races the deadline, and when it
// passes, what there is gets printed.

import { systemResolver, type Resolver, type Rules } from "./address.ts";
import { Exit } from "./exit.ts";
import { launch, newProfile, removeProfile, type Browser } from "./launch.ts";
import type { Request } from "./request.ts";
import { describeFailure, fit, cutText, type ElementInfo, type Result, type StepResult } from "./result.ts";
import { Session } from "./session.ts";

export interface Config {
  browser: string;
  /** For the check only: `host:port` pairs on loopback that count as public pages. */
  testPublic?: string[];
  /** For the check only: names that go to a server of its own. */
  testNames?: Record<string, { address: string; port: number }>;
  /** For the check only: more arguments for the browser. */
  chromeArgs?: string[];
  resolver?: Resolver;
}

export type Outcome = { code: 0; stdout: string } | { code: 3; stderr: string };

/** Ends the browser and removes the profile of the run in progress; safe to call twice. */
let activeCleanup: (() => Promise<void>) | undefined;
export async function cleanupNow(): Promise<void> {
  await activeCleanup?.();
}

function cachingResolver(resolve: Resolver): Resolver {
  const known = new Map<string, Promise<string[]>>();
  return (host) => {
    let answer = known.get(host);
    if (!answer) known.set(host, (answer = resolve(host)));
    return answer;
  };
}

interface PageRead {
  title: string;
  text: string;
  textCut?: boolean;
  elements: ElementInfo[];
  elementsCut: boolean;
}

export async function browse(request: Request, config: Config): Promise<Outcome> {
  const began = Date.now();
  const profile = newProfile();
  const rules: Rules = {
    resolve: cachingResolver(config.resolver ?? systemResolver),
    testPublic: new Set(config.testPublic ?? []),
    ...(config.testNames ? { testNames: new Map(Object.entries(config.testNames)) } : {}),
  };
  const exit = new Exit(rules);
  let browser: Browser | undefined;
  let cleaning: Promise<void> | undefined;
  // Whoever asks for the cleanup, a signal or the end of the run, waits for the same one.
  activeCleanup = () =>
    (cleaning ??= (async () => {
      await browser?.kill();
      exit.close();
      removeProfile(profile);
    })());
  try {
    try {
      browser = await launch(profile, { browser: config.browser, images: request.images, exitPort: await exit.listen(), ...(config.chromeArgs ? { extraArgs: config.chromeArgs } : {}) });
    } catch {
      return { code: 3, stderr: "alfred-browse: the browser could not be started" };
    }
    const dt = browser.devtools;
    const died = new Promise<"died">((resolve) => dt.onClose(() => resolve("died")));

    const hardEnd = began + request.deadlineMs - 500;
    const stepsEnd = hardEnd - Math.min(3000, request.deadlineMs * 0.3);
    const session = new Session(dt, request, rules, exit, stepsEnd);
    const steps: StepResult[] = [];
    let timedOut = false;
    let page: PageRead | undefined;

    const snapshot = (): Result => {
      const tab = session.current;
      // The page of a failed navigation is the browser's own error page: what it says is not the page's.
      const shown = tab?.failure ? undefined : page;
      const text = cutText(shown?.text ?? "");
      return {
        url: tab?.url ?? "",
        status: tab?.status ?? 0,
        title: shown?.title ?? "",
        text: text.text,
        textCut: text.cut || (shown?.textCut ?? false),
        elements: shown?.elements ?? [],
        elementsCut: shown?.elementsCut ?? false,
        steps,
        refused: session.refused,
        timedOut,
        ...(tab?.failure ? { url: tab.failure.url, error: describeFailure(tab.failure.errorText) } : {}),
      };
    };

    const readPage = async (): Promise<PageRead | undefined> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const left = Math.max(500, hardEnd - Date.now() - 600);
        try {
          return (await session.page("opRead()", Math.min(attempt === 0 ? 2500 : 6000, left))) as PageRead;
        } catch (err) {
          if (/no answer in/.test(String((err as Error).message))) {
            // The page's script holds it: end the script and try again.
            timedOut = true;
            await session.interrupt();
          } else {
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
      }
      return undefined;
    };

    const work = (async (): Promise<string> => {
      await session.start();
      await session.navigate();
      if ((await session.settle()) === "deadline") timedOut = true;
      for (const step of request.steps) {
        if (timedOut || Date.now() >= stepsEnd) {
          timedOut = true;
          break;
        }
        const done = await session.run(step);
        steps.push(done.result);
        if (done.deadline) timedOut = true;
        if (!done.result.ok) break;
      }
      if (timedOut) await session.interrupt();
      page = await readPage();
      const capture =
        request.screenshot === "none"
          ? undefined
          : (quality: number) => session.picture(quality, request.screenshot as "viewport" | "full", Math.max(300, Math.min(5000, hardEnd - Date.now())));
      return fit(snapshot(), capture);
    })();
    work.catch(() => {});

    let hardTimer: NodeJS.Timeout | undefined;
    const hard = new Promise<"hard">((resolve) => (hardTimer = setTimeout(() => resolve("hard"), Math.max(0, hardEnd - Date.now()))));
    let outcome: string;
    try {
      outcome = await Promise.race([work, hard, died]);
    } catch {
      return { code: 3, stderr: "alfred-browse: the browser failed" };
    } finally {
      clearTimeout(hardTimer);
    }
    if (outcome === "died") return { code: 3, stderr: "alfred-browse: the browser died" };
    if (outcome === "hard") {
      timedOut = true;
      return { code: 0, stdout: await fit({ ...snapshot(), ...(request.screenshot === "none" ? {} : { screenshotLeftOut: "the deadline passed" }) }, undefined) };
    }
    return { code: 0, stdout: outcome };
  } finally {
    await activeCleanup?.();
  }
}
