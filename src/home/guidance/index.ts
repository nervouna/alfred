import { AssignmentSchema } from "../models/history.ts";
import type { Assignment, AuthorizedFact, ModelPolicy } from "../models/index.ts";
import { check, maxEntries, Sources, type Roots } from "./sources.ts";

interface Touch {
  assignment: Assignment;
  path: string;
  completed: boolean;
  permitted: boolean;
}

export interface GuidanceAccess {
  assignment: Assignment;
  provider: string;
  model: string;
  active: boolean;
  authenticatedOwner: boolean;
  revision: number;
  skills: readonly string[];
  touches: Touch[];
  selected?: Selection;
}

interface Options extends Roots {
  policy: ModelPolicy;
  current: () => GuidanceAccess | undefined;
}

export type Skill = Readonly<{ name: string; description: string }>;
export type Selection = Readonly<{ name: string; version: string }>;

function bounded(items: readonly unknown[], bytes: number) {
  check(items.length <= maxEntries && Buffer.byteLength(JSON.stringify(items)) <= bytes);
}

export class Guidance {
  readonly #roots: Roots;
  readonly #policy: ModelPolicy;
  readonly #current: Options["current"];
  #listing?: { scope: string; versions: Map<Skill, string> };
  #selection?: { scope: string; handle: Selection };

  constructor({ bakedSkills, workspace, policy, current }: Options) {
    this.#roots = { bakedSkills, workspace };
    this.#policy = policy;
    this.#current = current;
  }

  #access(expectedScope?: string, approved?: Selection) {
    const access = this.#current();
    check(access?.active === true && access.authenticatedOwner === true);
    const assignment = Object.freeze(AssignmentSchema.parse(access.assignment));
    check(assignment.role === "primary");
    const { provider, model, revision, skills, touches, selected } = access;
    const turn = this.#policy.inspect(assignment);
    check(turn?.status === "ready" && turn.choice && turn.choice.disclose.includes("project"));
    check(turn.choice.provider === provider && turn.choice.model === model);
    check(Number.isSafeInteger(revision) && revision > 0);
    check(Array.isArray(skills) && skills.length <= maxEntries && new Set(skills).size === skills.length);
    for (const name of skills) check(typeof name === "string" && name.length <= 74);
    check(Array.isArray(touches) && touches.length <= 64);
    const paths: string[] = [];
    for (const touch of touches) {
      if (touch.permitted !== true || touch.completed !== true) continue;
      const actor = AssignmentSchema.parse(touch.assignment);
      if (JSON.stringify(actor) !== JSON.stringify(assignment)) continue;
      check(typeof touch.path === "string" && touch.path.length <= 1024);
      paths.push(touch.path);
    }
    const scope = JSON.stringify([assignment, provider, model, revision, skills, paths]);
    if (expectedScope !== undefined) check(scope === expectedScope);
    if (approved) check(selected === approved);
    return { assignment, provider, model, skills, paths, scope };
  }

  list(): readonly Skill[] | undefined {
    this.#listing = undefined;
    this.#selection = undefined;
    try {
      const { skills, scope } = this.#access();
      const sources = new Sources(this.#roots);
      const versions = new Map<Skill, string>();
      for (const name of skills) {
        const { description, version } = sources.skill(name);
        versions.set(Object.freeze({ name, description }), version);
      }
      const entries = [...versions.keys()];
      bounded(entries, 8192);
      this.#access(scope);
      sources.finish();
      this.#listing = { scope, versions };
      return Object.freeze(entries);
    } catch {
      return undefined;
    }
  }

  #load(name: string, scope: string, approved?: Selection) {
    const { assignment, provider, model, paths } = this.#access(scope, approved);
    const sources = new Sources(this.#roots);
    const skill = sources.skill(name);
    const items = sources.rules(paths, assignment.bot);
    items.push({ ref: name, text: skill.body });
    const facts = items.map(({ ref, text }): AuthorizedFact => {
      const fact = Object.freeze({ kind: "project", ref, text } as const);
      return Object.freeze({ assignment, provider, model, fact });
    });
    bounded(facts, 32 * 1024);
    this.#access(scope, approved);
    return { facts: Object.freeze(facts), version: sources.finish(), skillVersion: skill.version };
  }

  select(item: Skill): Selection | undefined {
    const listing = this.#listing;
    this.#listing = undefined;
    this.#selection = undefined;
    try {
      const listed = listing?.versions.get(item);
      check(listing && listed);
      const { version, skillVersion } = this.#load(item.name, listing.scope);
      check(skillVersion === listed);
      const handle = Object.freeze({ name: item.name, version });
      this.#selection = { scope: listing.scope, handle };
      return handle;
    } catch {
      return undefined;
    }
  }

  facts(selection: Selection): readonly AuthorizedFact[] | undefined {
    const current = this.#selection;
    this.#selection = undefined;
    if (!current || current.handle !== selection) return;
    try {
      const { facts, version } = this.#load(selection.name, current.scope, selection);
      if (selection.version === version) return facts;
    } catch {
      return undefined;
    }
  }
}
