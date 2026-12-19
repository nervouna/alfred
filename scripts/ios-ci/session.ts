import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { IOSReviewRunner } from "../review-ios.ts";
import type { Mode } from "./inventory.ts";
import type { Diagnostic } from "./results.ts";

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const repo = z.object({ full_name: z.literal("nervouna/alfred"), private: z.literal(false) });
const revision = z.object({ sha, repo });
const pullRequest = z.object({ pull_request: z.object({ head: revision, base: revision.extend({ ref: z.literal("main") }) }) });
const number = z.string().regex(/^[1-9]\d*$/);

export interface Identity {
  head: string;
  base: string;
  run: string;
  attempt: string;
}

export function eventIdentity(env: NodeJS.ProcessEnv, event: unknown, mode: Mode = "full"): Identity {
  if (env.GITHUB_REPOSITORY !== "nervouna/alfred") throw new Error("Unexpected repository");
  const run = number.parse(env.GITHUB_RUN_ID);
  const attempt = number.parse(env.GITHUB_RUN_ATTEMPT);
  if (mode === "live") {
    const workflow = "nervouna/alfred/.github/workflows/ui-live.yml@refs/heads/main";
    if (attempt !== "1" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_ACTIONS !== "true" ||
        env.RUNNER_ENVIRONMENT !== "github-hosted" || env.GITHUB_WORKFLOW_REF !== workflow ||
        env.GITHUB_WORKFLOW_SHA !== env.GITHUB_SHA) throw new Error("Invalid manual run");
    z.object({
      ref: z.enum(["main", "refs/heads/main"]), repository: repo, inputs: z.strictObject({ mode: z.literal("live") }),
    }).parse(event);
  }
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    const { head, base } = pullRequest.parse(event).pull_request;
    return { head: head.sha, base: base.sha, run, attempt };
  }
  if (env.GITHUB_REF !== "refs/heads/main" || !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "")) {
    throw new Error("Unsupported event");
  }
  const head = sha.parse(env.GITHUB_SHA);
  return { head, base: head, run, attempt };
}

export interface Facts extends Identity {
  session: string;
  udid: string;
  source: string;
  controller: string;
  boundary: string;
  queue: boolean;
  isolated: boolean;
  scratch: boolean;
}

export function hostedRunner(
  initial: Facts,
  inspect: () => Promise<Facts>,
  execute: (argv: string[], env: Record<string, string>) => Promise<number>,
  progress: Diagnostic = {},
): IOSReviewRunner {
  const expected = { ...initial };
  async function check() {
    const actual = await inspect();
    if (!actual.isolated || !actual.scratch || !actual.queue || !actual.source || !actual.controller || !actual.boundary ||
        !isDeepStrictEqual(expected, actual)) {
      progress.reason = actual.source !== expected.source ? "source" : "session";
      throw new Error("Session changed");
    }
  }
  return {
    async verify(commit, kind) {
      if (kind !== "hosted" || commit !== expected.head) return;
      await check();
      return { commit, session: expected.session, udid: expected.udid, queued: expected.queue, isolated: expected.isolated, scratch: expected.scratch };
    },
    async run(session, argv, env) {
      if (!session || session !== expected.session) throw new Error("Session changed");
      await check();
      return execute(argv, env);
    },
  };
}
