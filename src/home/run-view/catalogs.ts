import { isDeepStrictEqual } from "node:util";

import {
  BotListSchema, EventSchema, IdeaListSchema, TaskListSchema, type BotList, type Event, type Idea, type IdeaList, type Task, type TaskList,
} from "../../api/schema.ts";
import { nextOccurrence } from "../../tasks/schedule.ts";
import { safe } from "../turn/search.ts";

export interface Catalogs {
  tasks: TaskList;
  ideas: IdeaList;
  history: Event[];
  bots?: BotList;
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Inconsistent synthetic catalogs");
}

function displayable(text: string) {
  return safe(text) && !/[\\/@]/.test(text);
}

function pause(created: Task, task: Task) {
  const { nextRunAt, ...original } = created;
  check(created.status === "active" && created.updatedAt === created.createdAt && nextRunAt);
  check(nextOccurrence(created.schedule, new Date(created.createdAt))?.toISOString() === nextRunAt);
  check(Date.parse(task.updatedAt) >= Date.parse(created.createdAt));
  check(isDeepStrictEqual(task, { ...original, status: "paused", updatedAt: task.updatedAt }));
}

export function selectCatalogs(selection: Catalogs, botId: string | undefined): Catalogs {
  const bots = BotListSchema.optional().parse(selection.bots);
  if (botId === undefined) check(bots?.bots.length === 0);
  else check(!bots);
  const tasks = TaskListSchema.parse(selection.tasks);
  const ideas = IdeaListSchema.parse(selection.ideas);
  const history = EventSchema.array().parse(selection.history);
  check(tasks.timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone && !ideas.generatingRunId);
  const byTask = new Map<string, Task>();
  const byIdea = new Map<string, Idea>();
  for (const [offset, event] of history.entries()) {
    check(event.id === offset + 1);
    if (event.type === "task.updated") {
      const task = event.data;
      const prior = byTask.get(task.id);
      if (prior) pause(prior, task);
      else {
        check(task.status === "active" && task.origin === "manual" && (!task.botId || task.botId === botId));
        check(!task.webhook && !task.lastRunId && !task.lastRunAt && !task.skips.length);
        check(displayable(task.title) && displayable(task.brief));
      }
      byTask.set(task.id, task);
    } else {
      check(event.type === "idea.updated");
      const idea = event.data;
      check(!byIdea.has(idea.id) && idea.state === "open" && idea.updatedAt === idea.createdAt);
      check([idea.title, idea.brief, idea.why].every(displayable));
      byIdea.set(idea.id, idea);
    }
  }
  check(tasks.tasks.every(task => task.status === "paused"));
  check(isDeepStrictEqual(tasks.tasks, [...byTask.values()].reverse()));
  check(isDeepStrictEqual(ideas.ideas, [...byIdea.values()]));
  const last = ideas.lastGeneration;
  if (last) {
    check(last.status === "done" && last.note && displayable(last.note) && last.added === ideas.ideas.length);
    check(last.added > 0 || last.trigger === "daily");
    for (const idea of ideas.ideas) {
      check(idea.runId === last.runId && Date.parse(idea.createdAt) <= Date.parse(last.endedAt));
    }
  }
  return { tasks, ideas, history, ...(bots && { bots }) };
}
