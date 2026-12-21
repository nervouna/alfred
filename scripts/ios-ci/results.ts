import { z } from "zod";
import { postBuildLimitMs, sessionLimitMs } from "./host.ts";
import { liveModel, matrix, maxRequests, pushes, selections, type Inventory, type Mode, type Selection } from "./inventory.ts";
import type { Identity } from "./session.ts";

const count = z.int().nonnegative();
const status = z.enum(["Passed", "Failed", "Skipped", "Expected Failure", "unknown"]);
const counts = z.object({ passedTests: count, skippedTests: count, failedTests: count, expectedFailures: count });
const device = z.object({ deviceId: z.string().min(1) });
const deviceCounts = counts.extend({ device });
const summarySchema = counts.extend({
  result: status, totalTestCount: count, testFailures: z.array(z.unknown()),
  devicesAndConfigurations: z.union([deviceCounts, z.tuple([deviceCounts])]),
});
const treeSchema = z.object({ devices: z.tuple([device]), testNodes: z.tuple([z.unknown()]) });
const nodeSchema = z.object({
  nodeType: z.string(), name: z.string(), result: status.optional(),
  nodeIdentifier: z.string().optional(), children: z.array(z.unknown()).default([]),
});
const caseId = z.string().regex(/^(?:AlfredTests|AlfredUITests)\/\w+\/test\w+$/);
const outcome = z.strictObject({ id: caseId, result: status });
const evidence = z.strictObject({
  summary: counts.extend({ result: status, totalTestCount: count, failures: count }).strict().nullable(),
  cases: z.array(outcome),
  issue: z.enum(["summary", "device", "tree", "target", "identifier", "incomplete", "retry", "failure"]).nullable(),
});

export function bundle(tree: unknown, summary: unknown, ids: string[], udid: string): z.infer<typeof evidence> {
  const data: z.infer<typeof evidence> = { summary: null, cases: [], issue: null };
  const parsed = summarySchema.safeParse(summary);
  if (parsed.success) {
    const { devicesAndConfigurations, testFailures, ...totals } = parsed.data;
    const row = Array.isArray(devicesAndConfigurations) ? devicesAndConfigurations[0] : devicesAndConfigurations;
    data.summary = { ...totals, failures: testFailures.length };
    if (row.device.deviceId !== udid || Object.keys(counts.shape).some(key => {
      const field = key as keyof typeof counts.shape;
      return row[field] !== totals[field];
    })) data.issue = "device";
  } else data.issue = "summary";

  const nodes = treeSchema.safeParse(tree);
  if (!nodes.success) return { ...data, issue: "tree" };
  if (nodes.data.devices[0].deviceId !== udid) data.issue = "device";
  const target = ids[0]?.split("/")[0];
  const type = target === "AlfredUITests" ? "UI test bundle" : "Unit test bundle";
  let targets = 0;
  function visit(value: unknown, inTarget: boolean, suite?: string) {
    const parsed = nodeSchema.safeParse(value);
    if (!parsed.success) {
      data.issue = "tree";
      return;
    }
    const { nodeType, name, result, children, nodeIdentifier } = parsed.data;
    if (nodeType.endsWith("test bundle")) {
      targets++;
      inTarget = nodeType === type && name.replace(/\.xctest$/, "") === target;
      if (!inTarget) data.issue = "target";
    }
    if (nodeType === "Test Suite") suite = name.split(".").at(-1);
    if (nodeType === "Test Case") {
      const path = nodeIdentifier?.replace(/\(\)$/, "");
      const id = path?.startsWith(target + "/") ? path : target + "/" + path;
      if (!inTarget || !ids.includes(id) || (suite && suite !== id.split("/")[1]) ||
          name.replace(/\(\)$/, "") !== id.split("/")[2]) {
        data.issue = "identifier";
      } else {
        data.cases.push({ id, result: result ?? "unknown" });
      }
    }
    if (nodeType === "Repetition" || children.filter(child => nodeSchema.safeParse(child).data?.nodeType === "Test Case Run").length > 1) {
      data.issue = "retry";
    }
    if ((result && result !== "Passed") || ["Failure Message", "Skip Message", "Expected Failure"].includes(nodeType)) {
      data.issue ??= "failure";
    }
    for (const child of children) visit(child, inTarget, suite);
  }
  visit(nodes.data.testNodes[0], false);
  if (targets !== 1) data.issue = "target";
  if (!exactCases(data.cases, ids)) data.issue ??= "incomplete";
  return data;
}

function exactCases(cases: { id: string }[], ids: string[]): boolean {
  const actual = new Set(cases.map(row => row.id));
  return ids.length > 0 && ids.length === cases.length && actual.size === ids.length && ids.every(id => actual.has(id));
}

export function diagnostics(text: string, source: Inventory): string[] {
  const lines = new Set<string>();
  for (const match of text.matchAll(/\b([\w+.-]+\.swift)\s*:\s*(\d{1,6})\s*:\s*(?:\d+\s*:\s*)?error\s*:/gi)) {
    if (source.files.has(match[1]!)) lines.add(match[1] + ":" + Number(match[2]));
    if (lines.size >= 20) break;
  }
  return [...lines];
}

export const mediaLimitMs = 5 * 60_000;
export const validatorLimitMs = 90_000;
const exit = z.int().min(0).max(255);
export const liveEvidence = z.strictObject({
  model: z.literal(liveModel), requests: count.min(1).max(maxRequests), answers: count.min(1).max(maxRequests), stopped: count.max(1),
}).refine(value => value.requests >= value.answers + value.stopped);
const locations = z.array(z.string().regex(/^[\w+.-]+\.swift:\d{1,6}$/)).max(20);
const handoff = z.strictObject({
  phase: z.enum(["startup", "markers", "session", "payload", "send", "acknowledge", "completion"]),
  cause: z.enum(["invalid", "exit", "timeout", "cancelled", "test-exit"]),
  elapsedMs: count, exit: exit.optional(), running: z.boolean().nullable(),
});
export type PushFailure = z.infer<typeof handoff>;
const testSchema = z.strictObject({
  selector: z.string().regex(/^(?:AlfredTests|AlfredUITests\/\w+UITests(?:\/test\w+)?)$/),
  elapsedMs: count, exit: exit.nullable(), serviceExit: exit.nullable(), mediaExit: exit.nullable(), mediaMs: count.optional(),
  done: z.boolean(), pushes: z.array(exit).max(5), bundle: evidence.nullable(), locations,
  live: liveEvidence.optional(), validatorMs: count.optional(), handoff: handoff.optional(),
});
const reason = z.enum([
  "host", "account", "executor", "policy", "boundary", "session", "source", "runtime", "simulator",
  "queue-integrity", "status", "status-timeout", "list-timeout", "slot", "device", "queue-job", "evidence", "cleanup",
  "acquisition", "boot", "readiness", "shutdown", "shutdown-timeout", "shutdown-failed", "release", "extra-output",
  "post-build-read", "post-build-timeout", "post-build-cancelled",
]);
const diagnostic = z.strictObject({
  reason: reason.optional(), statusExit: exit.optional(), listTimeouts: count.max(1000).optional(),
});
export type Diagnostic = z.infer<typeof diagnostic>;
export const sessionSchema = z.strictObject({
  ...diagnostic.shape,
  phase: z.enum(["isolation", "queue", "device", "controller", "source", "generated", "derived-data",
    "generation", "build", "post-build", "reset", "fixture", "share", "push", "test", "bundle", "cleanup", "complete"]),
  queueMs: count, generateExit: exit.nullable(), buildExit: exit.nullable(), buildMs: count,
  postBuild: z.strictObject({ elapsedMs: count, verified: z.boolean() }).optional(),
  locations, tests: z.array(testSchema),
});
export const reportSchema = z.strictObject({
  ...diagnostic.shape,
  phase: z.enum(["isolation", "base", "source", "inventory", "toolchain", "xcodegen", "queue", "initialization", "session",
    "cleanup", "report", "complete"]),
  xcode: z.string().regex(/^27\.\d+(?:\.\d+)?$/).nullable(),
  sdk: z.string().regex(/^27\.\d+$/).nullable(),
  base: z.string().regex(/^[0-9a-f]{40}$/), head: z.string().regex(/^[0-9a-f]{40}$/),
  run: z.string().regex(/^\d+$/), attempt: z.string().regex(/^\d+$/),
  mode: z.enum(["full", "cold", "live"]), shard: z.string().regex(/^[a-z0-9-]+$/),
  model: z.enum(["ui-fixture", liveModel]), started: count, elapsedMs: count, minimumFreeBytes: count,
  initialization: z.strictObject({ elapsedMs: count, exit: exit.nullable(), verified: z.boolean() }).nullable(),
  setupMs: count, toolchainMs: count, queueExit: exit.nullable(), cleaned: z.boolean(), session: sessionSchema.nullable(),
});
export type Report = z.infer<typeof reportSchema>;
export type Session = z.infer<typeof sessionSchema>;
export type TestResult = z.infer<typeof testSchema>;

function passed(row: TestResult, expected: Selection[], index: number): boolean {
  const { ids, selector, live } = expected[index]!;
  if (row.selector !== selector || row.exit !== 0 || row.handoff) return false;
  if (row.live?.answers !== live?.answers || row.live?.stopped !== live?.stopped) return false;
  if (row.serviceExit !== (selector === "AlfredTests" ? null : 0)) return false;
  if (selector === "AlfredUITests/ShareUITests") {
    if (row.mediaExit !== 0 || !row.mediaMs || row.mediaMs > mediaLimitMs || row.mediaMs > row.elapsedMs) return false;
  } else if (row.mediaExit !== null || row.mediaMs !== undefined) return false;
  if (index === expected.findIndex(group => pushes.has(group.selector))) {
    if (!row.validatorMs || row.validatorMs >= validatorLimitMs || row.validatorMs > row.elapsedMs) return false;
  } else if (row.validatorMs !== undefined) return false;
  const [min, max] = pushes.get(selector) ?? [0, 0];
  if (row.done !== (min > 0) || row.pushes.length < min || row.pushes.length > max || row.pushes.some(code => code !== 0)) return false;
  const summary = row.bundle?.summary;
  if (!row.bundle || row.bundle.issue || !summary) return false;
  return summary.result === "Passed" && summary.totalTestCount === ids.length && summary.passedTests === ids.length &&
    summary.failedTests === 0 && summary.skippedTests === 0 && summary.expectedFailures === 0 && summary.failures === 0 &&
    exactCases(row.bundle.cases, ids) && row.bundle.cases.every(item => item.result === "Passed");
}

export function known(source: Inventory, expected: Selection[], session: Session | null): boolean {
  if (!session) return true;
  const lines = session.locations.concat(...session.tests.map(test => test.locations));
  if (lines.some(line => !source.files.has(line.split(":")[0]!))) return false;
  return session.tests.every((test, index) => {
    const check = expected[index];
    return check && test.selector === check.selector && !test.bundle?.cases.some(row => !check.ids.includes(row.id));
  });
}

export function checkShard(identity: Identity, source: Inventory, mode: Mode, shard: string, value: unknown): boolean {
  const report = reportSchema.safeParse(value).data;
  if (!report || report.mode !== mode || report.shard !== shard) return false;
  if (report.head !== identity.head || report.base !== identity.base || report.run !== identity.run || report.attempt !== identity.attempt) return false;
  const { session, initialization } = report;
  if (!initialization?.verified || initialization.exit !== 0 || initialization.elapsedMs === 0 || !report.toolchainMs ||
      report.toolchainMs + initialization.elapsedMs > report.setupMs || report.setupMs > report.elapsedMs) return false;
  if (report.reason || session?.reason || report.statusExit !== undefined || session?.statusExit !== undefined) return false;
  if (!report.cleaned || report.queueExit !== 0 || !session || session.buildExit !== 0 || session.generateExit !== 0) return false;
  if (!report.xcode || !report.sdk || report.phase !== "complete" || session.phase !== "complete") return false;
  const expected = selections(source, mode, shard);
  if (mode === "live" && (identity.head !== identity.base || identity.attempt !== "1")) return false;
  if (report.model !== (expected.some(group => group.live) ? liveModel : "ui-fixture")) return false;
  const { postBuild } = session;
  if (!postBuild?.verified || !postBuild.elapsedMs || postBuild.elapsedMs >= postBuildLimitMs) return false;
  const handoffMs = report.setupMs + session.queueMs + session.buildMs + postBuild.elapsedMs;
  const testsMs = session.tests.reduce((sum, row) => sum + row.elapsedMs, 0);
  if (handoffMs >= sessionLimitMs || handoffMs + testsMs > report.elapsedMs) return false;
  return known(source, expected, session) && expected.length === session.tests.length &&
    session.tests.every((row, index) => passed(row, expected, index));
}

function initializationSummary({ initialization }: Report) {
  if (!initialization) return "initialization missing";
  return `initialization ${initialization.elapsedMs}ms, exit ${initialization.exit}, verified ${initialization.verified}`;
}

function postBuildSummary({ session }: Report) {
  const stage = session?.postBuild;
  return stage ? `post-build ${stage.elapsedMs}ms, verified ${stage.verified}` : "post-build missing";
}

function startupSummary(report: Report) {
  const lines = [`toolchain ${report.toolchainMs}ms`, initializationSummary(report), postBuildSummary(report)];
  for (const row of report.session?.tests ?? []) {
    if (row.validatorMs !== undefined) lines.push(`push startup ${row.validatorMs}ms`);
  }
  return lines;
}

export function queueSummary(report: Report) {
  const { session } = report;
  const lines = [
    ...startupSummary(report),
    `stage ${report.phase}/${session?.phase ?? "missing"}, queue exit ${report.queueExit}, generation exit ${session?.generateExit ?? null}, build exit ${session?.buildExit ?? null}, cleaned ${report.cleaned}`,
    `list timeouts ${(report.listTimeouts ?? 0) + (session?.listTimeouts ?? 0)}`,
  ];
  for (const [label, item] of [["controller", report], ["session", session]] as const) {
    if (item?.reason) lines.push(label + " reason " + item.reason);
    if (item?.statusExit !== undefined) lines.push(label + " status exit " + item.statusExit);
  }
  for (const row of session?.tests ?? []) {
    if (!row.handoff) continue;
    const { phase, cause, elapsedMs, exit, running } = row.handoff;
    lines.push(`push ${phase} ${cause} ${elapsedMs}ms, exit ${exit ?? null}, test running ${running}, sends ${row.pushes.length}`);
  }
  return lines;
}

export function aggregate(identity: Identity, source: Inventory, mode: Mode, values: unknown[]) {
  const reports = values.map(value => reportSchema.safeParse(value).data);
  const profile = mode === "live" ? liveModel : "ui-fixture";
  const lines = [`${mode} ${identity.head} run ${identity.run}.${identity.attempt} / ${profile}`];
  let ok = reports.length === matrix(mode).length;
  let start = Infinity;
  let end = 0;
  for (const shard of matrix(mode)) {
    const matches = reports.filter(item => item?.shard === shard);
    const report = matches[0];
    const expected = selections(source, mode, shard);
    if (matches.length !== 1 || !report || !known(source, expected, report.session)) {
      lines.push(shard + " missing, duplicate or invalid report");
      ok = false;
      continue;
    }
    start = Math.min(start, report.started);
    end = Math.max(end, report.started + report.elapsedMs);
    const valid = checkShard(identity, source, mode, shard, report);
    if (!valid) ok = false;
    const session = report.session;
    lines.push(`${shard} ${valid ? "passed" : "failed"} ${report.elapsedMs}ms, Xcode ${report.xcode}, SDK ${report.sdk}, minimum free ${report.minimumFreeBytes} bytes`);
    lines.push(`setup ${report.setupMs}ms, queue ${session?.queueMs ?? 0}ms, build ${session?.buildMs ?? 0}ms`);
    if (!valid || report.listTimeouts || session?.listTimeouts) lines.push(...queueSummary(report));
    else lines.push(...startupSummary(report));
    const tests = session?.tests ?? [];
    const failures = tests.filter((row, index) => !passed(row, expected, index));
    if (!valid) {
      lines.push(`last ${tests.at(-1)?.selector ?? "none"}, groups passed ${tests.length - failures.length}/${expected.length}`);
      for (const row of failures) lines.push(`failed group ${row.selector}, exit ${row.exit}, service exit ${row.serviceExit}, media exit ${row.mediaExit}`);
    }
    if (session?.locations.length) lines.push(session.locations.join(" "));
    for (const [index, group] of expected.entries()) {
      const row = session?.tests[index];
      if (!row) {
        lines.push(group.selector + " missing");
        continue;
      }
      const cases = row.bundle?.cases ?? [];
      const count = cases.filter(item => item.result === "Passed").length;
      lines.push(`${group.selector} ${count}/${group.ids.length} ${row.elapsedMs}ms exit ${row.exit} ${row.bundle?.issue ?? (passed(row, expected, index) ? "passed" : "failed")}`);
      if (row.mediaMs !== undefined) lines.push(`media ${row.mediaMs}ms, exit ${row.mediaExit}`);
      if (group.live) lines.push(row.live ? `${row.live.model} answers ${row.live.answers}, stopped ${row.live.stopped}` : "missing live evidence");
      if (row.locations.length) lines.push(row.locations.join(" "));
      for (const item of cases) if (item.result !== "Passed") lines.push(item.id + " " + item.result);
    }
  }
  return { ok, lines, wallMs: Math.max(0, end - start) };
}
