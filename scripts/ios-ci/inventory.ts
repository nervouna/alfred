import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

export type Mode = "full" | "cold" | "live";
export type Inventory = { groups: Record<string, string[]>; files: Set<string> };
export type LivePlan = { answers: number; stopped: number };
export type Selection = { selector: string; ids: string[]; seeds: string[]; live?: LivePlan };
export const liveModel = "gpt-6-luna";
export const maxRequests = 32;
export const maxServices = 8;

const plans: Record<string, Record<string, string[]>> = {
  unit: { AlfredTests: [] },
  settings: { SettingsUITests: [] },
  chat: { ChatUITests: [] },
  memory: { MemoryUITests: ["--seed-memories"] },
  ideas: { IdeasUITests: ["--seed-ideas"], TasksUITests: [] },
  header: { ChatHeaderUITests: [], DraftReopenUITests: ["--seed-draft"], ChatScrollLongChatUITests: ["--seed-long-chat"] },
  search: { ChatScrollUITests: [], ChatSearchUITests: ["--seed-bot", "--seed-chat"], WholeMessageUITests: ["--seed-long-message"] },
  documents: { ShareUITests: [], DocumentsUITests: ["--seed-documents"], AnnotationsUITests: ["--seed-documents"] },
  commands: { RunsUITests: [], QuestionsUITests: [], BotsUITests: ["--seed-bot"] },
  notifications: { PushUITests: [], ProfileUITests: [] },
};
const groups = Object.keys(Object.assign({}, ...Object.values(plans)));

const questionPush = "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground";
export const pushes = new Map<string, [number, number]>([
  ["AlfredUITests/PushUITests/testNotificationsFollowTheForegroundRuleAndATapOpensTheChatAtItsMessage", [5, 5]],
  [questionPush, [1, 4]],
]);

const liveGroups = new Map<string, LivePlan>([
  ["AlfredUITests/ChatUITests", { answers: 2, stopped: 0 }],
  ["AlfredUITests/TasksUITests", { answers: 1, stopped: 0 }],
  ["AlfredUITests/AnnotationsUITests", { answers: 2, stopped: 0 }],
  ["AlfredUITests/ShareUITests", { answers: 1, stopped: 0 }],
  ["AlfredUITests/RunsUITests", { answers: 2, stopped: 0 }],
  ["AlfredUITests/QuestionsUITests", { answers: 2, stopped: 1 }],
  ["AlfredUITests/BotsUITests", { answers: 2, stopped: 0 }],
  [questionPush, { answers: 1, stopped: 0 }],
]);

export function matrix(mode: Mode): string[] {
  return mode === "cold" ? ["cold-1", "cold-2", "cold-3"] : Object.keys(plans);
}

export function liveMatrix(source: Inventory) {
  const seen = new Set<string>();
  const jobs = matrix("live").map(shard => {
    const groups = selections(source, "live", shard).filter(group => group.live);
    for (const { selector } of groups) {
      if (seen.has(selector)) throw new Error("Duplicate paid group");
      seen.add(selector);
    }
    return { shard, live: groups.length > 0 };
  });
  if (seen.size !== liveGroups.size || seen.size > maxServices) throw new Error("Invalid paid groups");
  return jobs;
}

export function selections(source: Inventory, mode: Mode, shard: string): Selection[] {
  if (!matrix(mode).includes(shard)) throw new Error("Unknown shard");
  const plan = mode === "cold" ? { ...plans.unit, ...plans.settings } : plans[shard]!;
  const result: Selection[] = Object.entries(plan).flatMap(([group, seeds]) => {
    const ids = source.groups[group];
    if (!ids?.length) throw new Error("Missing test group");
    if (group === "PushUITests") {
      return ids.map(selector => ({ selector, ids: [selector], seeds }));
    }
    const selector = group === "AlfredTests" ? group : "AlfredUITests/" + group;
    return [{ selector, ids, seeds }];
  });
  if (mode === "live") {
    for (const item of result) item.live = liveGroups.get(item.selector);
  }
  return result;
}

export function swiftCases(target: "AlfredTests" | "AlfredUITests", text: string): string[] {
  const ids: string[] = [];
  let suite: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("//")) continue;
    if (/@Test\b|\/\*|^#if\b|^func$/.test(line)) throw new Error("Unsupported test declaration");
    const header = /^final class (\w+): XCTestCase \{$/.exec(line);
    if (header) {
      suite = header[1]!;
      if (target === "AlfredUITests" && (!groups.includes(suite) || suite === "AlfredTests")) {
        throw new Error("Unknown UI group");
      }
    } else if (/\bclass\b.*\bXCTestCase\b/.test(line)) {
      throw new Error("Unsupported test class");
    }
    if (raw.startsWith("}")) suite = undefined;
    if (!/\bfunc\s+`?test/.test(line)) continue;
    const method = /^func (test\w+)\(\)(?: async)?(?: throws)? \{/.exec(line);
    if (!suite || !method) throw new Error("Unsupported test method");
    ids.push([target, suite, method[1]].join("/"));
  }
  return ids;
}

export function inventory(root: string): Inventory {
  const cases: Inventory["groups"] = {};
  const ios = join(root, "ios");
  for (const [path, target] of [
    ["AlfredTests", "AlfredTests"],
    ["AlfredKit/Tests/AlfredAppCoreTests/Support", "AlfredTests"],
    ["AlfredUITests", "AlfredUITests"],
  ] as const) {
    const dir = join(ios, path);
    for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
      if (/\.(?:m|mm)$/.test(file)) throw new Error("Unsupported test language");
      if (!file.endsWith(".swift")) continue;
      const ids = swiftCases(target, readFileSync(join(dir, file), "utf8"));
      for (const id of ids) {
        const group = target === "AlfredTests" ? target : id.split("/")[1]!;
        (cases[group] ??= []).push(id);
      }
    }
  }
  for (const group of groups) {
    const ids = cases[group]?.sort();
    if (!ids?.length || new Set(ids).size !== ids.length) throw new Error("Missing or duplicate cases");
  }
  if (cases.PushUITests!.join() !== [...pushes.keys()].sort().join()) throw new Error("Unsupported push inventory");
  const files = new Set<string>();
  for (const file of readdirSync(ios, { recursive: true, encoding: "utf8" })) {
    const name = basename(file);
    if (/^[\w+.-]+\.swift$/.test(name)) files.add(name);
  }
  return { groups: cases, files };
}
