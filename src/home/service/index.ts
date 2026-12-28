import { once } from "node:events";
import fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { startApi, type ApiEvents } from "../../api/server.ts";
import { BOTS_FILE } from "../../bots/store.ts";
import { JobHub } from "../../computers/hub.ts";
import { EventLog } from "../../events.ts";
import { IDEAS_FILE } from "../../ideas/store.ts";
import { TASKS_FILE } from "../../runs.ts";
import { createHandler } from "../../workbench/server.ts";
import { openHomeWithSpend } from "../budget/settings.ts";
import { AppFeed } from "../feed/index.ts";
import { homeGateway } from "../gateway/index.ts";
import { openAppRunView } from "../run-view/index.ts";
import type { DirectHost } from "../turn/direct.ts";
import type { TurnHome } from "../turn/index.ts";
import { piRuntime } from "../turn/pi.ts";
import type { LocalRequest } from "../turn/runtime.ts";
import { cap, choice, mirrors, policy, recordedSpeech } from "./profile.ts";
import { check, provision, Resources, type Scratch } from "./scratch.ts";

export interface PrivateHomeOptions extends Scratch {
  answer(request: LocalRequest, signal: AbortSignal): string | Promise<string>;
}

const routes = /^\/api\/(ping|commands|settings|events|runs(?:\/[a-z0-9]{6})?)$/;
const speechRoute = /^\/api\/speech\/[a-zA-Z0-9_-]+$/;

async function interruptible<T>(signal: AbortSignal, invoke: () => T | Promise<T>) {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(new Error("Interrupted"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([invoke(), cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function recover(home: TurnHome, device: string, busyText?: true) {
  const direct = home.direct;
  if (direct) {
    const facts = home.pairedEvents(0);
    const last = facts.findLast(fact => fact.conversationId === direct.botId);
    if (last?.kind === "accepted") check(await direct.stop(last.runId));
  }
  const gateway = busyText && homeGateway(home, choice, undefined, { busyText: "current" });
  const history = home.events(0);
  const last = history.at(-1);
  if (!last || last.kind === "done" || last.kind === "failed" || last.kind === "stopped") return gateway;
  const { model, operation, devices, attempts, spend } = home.inspect(last.runId);
  if (!gateway && last.kind === "accepted" && !model) {
    const prior = history.at(-2);
    check(!prior || prior.kind === "done" || prior.kind === "failed" || prior.kind === "stopped");
    check(home.authorizeApp(device) && !operation && !attempts.length && spend.runCapMicros === null);
    check(home.unboundTextMatches(last.runId, choice));
    check(await home.stop(last.runId));
    return;
  }
  check(!operation && devices.submit === device && isDeepStrictEqual(model?.choice, choice));
  if (!gateway) home.bindDestination(last.runId, choice);
  if (last.kind !== "waiting") check(await home.drive(last.runId) === "waiting");
  return gateway;
}

export async function openPrivateHome(options: PrivateHomeOptions) {
  const { answer, directory, mode, state, transport } = options;
  check(typeof answer === "function");
  const {
    owner, direct, speech, busyText, devices, sources, database, workspace, verify, verifyResponse, profile, listedBot, catalogs,
  } = provision(options);
  const bots = listedBot ? { bots: [listedBot] } : catalogs?.selected.bots;
  const listing = bots && JSON.stringify(bots);
  const pairedSpeech: true | undefined = speech ? true : undefined;
  const closingSpeech = new AbortController();
  let playback: ReturnType<typeof recordedSpeech> | undefined;
  const resources = new Resources();
  const rememberMirror = resources.remember.bind(resources);
  const hub = new JobHub();
  const streams = new Set<ServerResponse>();
  const server = createServer();
  let home: TurnHome | undefined;
  let feed: AppFeed | undefined;
  let view: Awaited<ReturnType<typeof openAppRunView>> | undefined;
  let stopApi: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  let failed = false;

  function invalidate() {
    failed = true;
    for (const stream of streams) stream.destroy();
  }

  function close() {
    ready = false;
    closing ??= shutdown();
    return closing;
  }

  async function shutdown() {
    closingSpeech.abort();
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    try {
      await Promise.all([closed, stopApi?.(), playback?.drain()]);
    } finally {
      try {
        view?.refresh(rememberMirror);
        view?.close();
        feed?.close();
        hub.close();
        await home?.close();
      } finally {
        resources.clear();
      }
    }
  }

  const viewRoot = join(state, "workbench");
  const live = join(transport, "live");
  const command = join(live, "alfred.sock");
  const workbench = join(live, "workbench.sock");

  function verifyBot() {
    if (catalogs) check(home && !home.containsCredential(catalogs.text));
    if (!listedBot || !listing) return;
    check(home && isDeepStrictEqual(home.direct?.bot(listedBot.id), listedBot));
    check(!home.containsCredential(listing) && !listing.includes(owner.id) && !listing.includes(options.binding));
  }

  function refresh() {
    try {
      check(!failed && !closing);
      verify();
      profile?.verifyCommands();
      verifyBot();
      if (listing) check(resources.current(BOTS_FILE));
      if (catalogs) check(resources.current(TASKS_FILE) && resources.current(IDEAS_FILE));
      if (ready) check(resources.current(command) && resources.current(workbench));
      check(home?.authorizeApp(owner.id) && view && !view.error && view.refresh(rememberMirror));
    } catch (error) {
      invalidate();
      throw error;
    }
  }

  function current(list?: "bots" | "catalogs") {
    if (!ready || failed) return false;
    try {
      refresh();
      if (list && catalogs) {
        verifyResponse();
        check(resources.current(BOTS_FILE) && resources.current(TASKS_FILE) && resources.current(IDEAS_FILE));
      }
      return true;
    } catch {
      if (!failed) invalidate();
      return false;
    }
  }

  function verifyCatalog(expected: object) {
    const approved = JSON.stringify(expected);
    return (body: string) => {
      if (body !== approved) invalidate();
      return current("catalogs");
    };
  }

  const runtime = piRuntime(async (request, signal) => {
    check(current() && request.provider === choice.provider && request.model === choice.model);
    const text = await interruptible(signal, () => answer(request, signal));
    check(typeof text === "string" && text.trim() && current() && !home?.containsCredential(text));
    return { kind: "answer", text };
  });
  const drive = runtime.drive;
  runtime.drive = host => ready ? drive(host) : Promise.resolve({ kind: "interrupted" });

  const selected: DirectHost | undefined = direct && {
    store: direct.store, botId: direct.botId, tier: direct.tier, choice: structuredClone(direct.choice),
    current(clientId) {
      if (!current()) return;
      const decision = direct.current(clientId);
      verify();
      return decision;
    },
    async script(request, signal) {
      check(current() && request.provider === direct.choice.provider && request.model === direct.choice.model);
      const response = await interruptible(signal, () => direct.script(request, signal));
      check(current());
      return response;
    },
  };

  try {
    const session = openHomeWithSpend({
      directory, token: owner.token, runCapMicros: cap, policy, runtime, direct: selected, dictation: pairedSpeech,
      computer: { id: "locked", hub, unlocked: () => false },
    });
    home = session.home;
    verifyBot();
    const textGateway = await recover(home, owner.id, busyText);
    verify();
    const gateway = textGateway ?? homeGateway(home, choice, undefined, selected && { direct: true });
    const changes = new EventLog(join(directory, "changes.jsonl"));
    const cursor = new AppFeed({
      database, mode, binding: sources, home: gateway.events, store: changes, onError: invalidate,
    });
    feed = cursor;
    view = await openAppRunView(state, cursor, selected && { directBotId: selected.botId });
    try {
      check(!view.error);
      resources.remember(viewRoot);
      check(view.refresh(rememberMirror));
      const { stores, voices } = mirrors(changes, transport, resources, refresh, catalogs);
      for (const name of ["settings.json", "models.json", "tasks.json"]) {
        if (catalogs && name === "tasks.json") continue;
        resources.remember(join(viewRoot, name));
      }
      if (listing) {
        verify();
        verifyBot();
        check(BOTS_FILE === join(viewRoot, "bots.json"));
        resources.create(BOTS_FILE, listing);
        if (catalogs) {
          check(TASKS_FILE === join(viewRoot, "tasks.json") && IDEAS_FILE === join(viewRoot, "ideas.json"));
          resources.create(TASKS_FILE, JSON.stringify(catalogs.selected.tasks, null, 2));
          resources.create(IDEAS_FILE, JSON.stringify(catalogs.selected.ideas, null, 2));
        }
      }
      check(view.bindStores({ ...stores, listedBot }));
      const events: ApiEvents = {
        lastId() { refresh(); return cursor.lastId(); },
        readSince(after, limit) { refresh(); return cursor.readSince(after, limit); },
        subscribe(listener) {
          refresh();
          return cursor.subscribe(event => {
            if (current()) listener(event);
          });
        },
      };

      const stage = fs.mkdtempSync(join(transport, "."));
      resources.remember(stage);
      if (speech) {
        playback = recordedSpeech(home, events, stores.settings, changes, transport, resources, {
          observe: speech.observe,
          record: request => interruptible(closingSpeech.signal, () => speech.record(request)),
        });
      }
      stopApi = await startApi({
        socket: join(stage, "alfred.sock"), events, settings: voices,
        pairedSpeech, speech: playback?.speech,
        handler: {
          ...gateway.handler,
          authorizeApp: id => id === owner.id && current(),
          async answerQuestion() { return false; },
        },
        async admit(message) {
          try {
            return await gateway.admit(message);
          } catch (error) {
            invalidate();
            throw error;
          }
        },
        bots: gateway.bots,
        uploads: { maxBytes: 4096, publish: () => ({ status: 403, body: { error: "No uploads" } }) },
      });
      const handle = createHandler({
        workspace, devices, streams, apiSocket: command, appDeviceId: owner.id, pairedSpeech, readHomeSpend: session.readHomeSpend,
        verifyBotList: listing ? body => body === listing && current("bots") : undefined,
        verifyTaskList: catalogs && verifyCatalog(catalogs.selected.tasks),
        verifyIdeaList: catalogs && verifyCatalog(catalogs.selected.ideas),
      });
      server.on("request", (req, res) => {
        const path = req.url?.split("?")[0] ?? "";
        const catalog = catalogs && (path === "/api/tasks" || path === "/api/ideas");
        if (!routes.test(path) && !catalog && !(listing && path === "/api/bots") && !(pairedSpeech && speechRoute.test(path))) {
          res.writeHead(404, { Connection: "close" }).end();
          return;
        }
        if (!current()) {
          res.writeHead(503, { Connection: "close" }).end();
          return;
        }
        if (catalogs && req.method === "GET" && (catalog || path === "/api/bots")) {
          res.once("finish", () => {
            if (res.statusCode === 503) invalidate();
          });
        }
        void handle(req, res);
      });
      server.listen(join(stage, "workbench.sock"));
      await once(server, "listening");
      fs.chmodSync(join(stage, "workbench.sock"), 0o600);
      refresh();
      fs.renameSync(stage, live);
      resources.remember(live);
      resources.remember(command);
      resources.remember(workbench);
      ready = true;
      return { command, workbench, close };
    } finally {
      if (!ready) view.refresh(rememberMirror);
    }
  } catch (error) {
    await close();
    throw error;
  }
}
