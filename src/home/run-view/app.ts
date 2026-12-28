import {
  BotSchema, type Bot,
  SettingsModelsSchema, SettingsSchema, TaskSchema, type Event, type Run, type Settings, type SettingsModels, type Task,
} from "../../api/schema.ts";
import { SettingsStore } from "../../settings/store.ts";
import { TaskStore } from "../../tasks/store.ts";
import { AppFeed } from "../feed/index.ts";
import { selectCatalogs, type Catalogs } from "./catalogs.ts";

export interface Stores {
  settings: SettingsStore;
  models: SettingsModels;
  tasks: TaskStore;
  listedBot?: Bot;
  catalogs?: Catalogs;
}

interface BoundStores extends Stores {
  startupCursor: number;
  startupSettings: Settings;
}

export interface Mirror {
  name: string;
  text: string;
  version: number;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Inconsistent app run view");
}

export type AppProfile = { directBotId: string } | { askedBotId: string };

export function appSource(feed: AppFeed, options?: AppProfile) {
  check(feed instanceof AppFeed);
  let directBotId: string | undefined;
  let askedBotId: string | undefined;
  if (options !== undefined) {
    check(Reflect.ownKeys(options).length === 1);
    if ("askedBotId" in options) {
      check(Object.hasOwn(options, "askedBotId"));
      askedBotId = BotSchema.shape.id.parse(options.askedBotId);
    } else directBotId = BotSchema.shape.id.parse(options.directBotId);
  }
  check(askedBotId === AppFeed.askedBotId(feed));
  const { lastId, readSince, subscribe } = AppFeed.prototype;
  const startupCursor = lastId.call(feed);
  const events = {
    lastId: lastId.bind(feed),
    readSince: readSince.bind(feed),
    subscribe: subscribe.bind(feed),
  };
  let stores: BoundStores | undefined;

  function bindStores({ tasks, settings, models, listedBot, catalogs }: Stores) {
    check(!stores && tasks instanceof TaskStore && settings instanceof SettingsStore);
    const bot = BotSchema.optional().parse(listedBot);
    if (bot) check(bot.id === directBotId && !bot.tools.length);
    if (catalogs !== undefined) check(bot || (!paired && catalogs.bots));
    const startupSettings = SettingsSchema.parse(settings.get());
    stores = {
      tasks, settings, models: SettingsModelsSchema.parse(models), startupCursor, startupSettings, listedBot: bot,
      catalogs: catalogs && selectCatalogs(catalogs, bot?.id),
    };
  }

  const paired = directBotId !== undefined || askedBotId !== undefined;
  return { events, bindStores, directBotId, askedBotId, paired, history: () => new AppHistory(stores, paired) };
}

class AppHistory {
  readonly #stores?: BoundStores;
  readonly #paired: boolean;
  readonly #tasks = new Map<string, Task>();
  #settings?: Settings;
  #taskVersion = 0;
  #catalogVersion = 0;
  #settingsVersion = 0;
  #delivery?: Run;

  constructor(stores: BoundStores | undefined, paired: boolean) {
    this.#stores = stores;
    this.#paired = paired;
  }

  accept(event: Event, admitted: ReadonlySet<string>, records: Map<string, Run>) {
    const catalogs = this.#stores?.catalogs;
    if (catalogs && (event.type === "task.updated" || event.type === "idea.updated")) {
      check(JSON.stringify(event) === JSON.stringify(catalogs.history[this.#catalogVersion]));
      this.#catalogVersion++;
    }
    const delivery = this.#delivery;
    this.#delivery = undefined;
    if (delivery && event.type === "message.created" && event.data.runId === delivery.id) {
      const message = event.data;
      check(message.direction === "out" && message.channel === "app" && message.id === "out-" + delivery.id);
      check(message.botId === delivery.botId && message.taskId === delivery.taskId);
      check(event.at === delivery.endedAt && message.at === event.at && message.text.trim());
      check(!message.files.length && !message.clientId && !message.input && !message.error);
      return true;
    }
    check(!delivery?.taskId);
    switch (event.type) {
      case "task.updated": {
        const task = event.data;
        const previous = this.#tasks.get(task.id);
        check(!previous || previous.botId === task.botId);
        this.#tasks.set(task.id, task);
        this.#taskVersion = event.id;
        return true;
      }
      case "settings.updated":
        this.#settings = event.data;
        this.#settingsVersion = event.id;
        return true;
      case "document.updated":
      case "document.removed":
      case "annotation.updated":
      case "idea.updated":
      case "bot.updated":
        return true;
      case "run.updated": {
        const run = event.data;
        if (admitted.has(run.id)) return false;
        check(!records.has(run.id) && run.kind === "task" && run.status === "done");
        if (this.#paired) {
          check(!run.botId && run.title === (run.taskId ? "task" : "wake"));
          check(Date.parse(run.startedAt) <= Date.parse(event.at));
        }
        check(run.endedAt === event.at && run.model && run.costUsd >= 0);
        check(!run.error && !run.documentId && !run.parentRunId && !run.files.length);
        if (run.taskId) {
          const task = this.#tasks.get(run.taskId);
          check(task && task.botId === run.botId);
        }
        records.set(run.id, run);
        if (!run.quietNote) this.#delivery = run;
        return true;
      }
      default:
        return false;
    }
  }

  finish(): Mirror[] {
    check(!this.#delivery?.taskId);
    if (!this.#stores) return [];
    const { settings, tasks, models, listedBot, catalogs, startupCursor, startupSettings } = this.#stores;
    const current = settings.get();
    const expected = this.#settingsVersion > startupCursor ? this.#settings : startupSettings;
    check(JSON.stringify(SettingsSchema.parse(current)) === JSON.stringify(expected));
    const list = tasks.list();
    check(list.length === this.#tasks.size);
    for (const task of list) {
      check(JSON.stringify(TaskSchema.parse(task)) === JSON.stringify(this.#tasks.get(task.id)));
      this.#tasks.delete(task.id);
    }
    const timeZone = catalogs?.tasks.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const mirrors = [
      { name: "tasks.json", text: JSON.stringify({ timeZone, tasks: list }, null, 2), version: this.#taskVersion },
      { name: "settings.json", text: JSON.stringify(current, null, 2), version: this.#settingsVersion },
      { name: "models.json", text: JSON.stringify(models, null, 2), version: 0 },
    ];
    const bots = listedBot ? { bots: [listedBot] } : catalogs?.bots;
    if (bots) mirrors.push({ name: "bots.json", text: JSON.stringify(bots), version: 0 });
    if (catalogs) {
      check(this.#catalogVersion === catalogs.history.length);
      mirrors.push({ name: "ideas.json", text: JSON.stringify(catalogs.ideas, null, 2), version: 0 });
    }
    return mirrors;
  }
}
