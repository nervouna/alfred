import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { OperationRun } from "../home/operations/index.ts";
import type { QuestionOutcome } from "./questions.ts";

async function checkRoles(workspace: string) {
  const { checkSubagentTool, checkSubagentWrite, writeScope } = await import("./subagents.ts");
  const { checkToolInput } = await import("./guard.ts");
  const names = await import("./tool-names.ts");
  assert.deepEqual({ ...names }, {
    TASK_TOOL_NAMES: ["mcp__alfred__task_list", "mcp__alfred__task_create", "mcp__alfred__task_update"],
    FRICTION_TOOL_NAMES: ["mcp__alfred__friction_review", "mcp__alfred__friction_add", "mcp__alfred__friction_delete"],
    BOT_ASK_TOOL_NAMES: ["mcp__alfred__bot_ask"],
    BOT_PROPOSAL_TOOL_NAMES: ["mcp__alfred__bot_list", "mcp__alfred__bot_propose"],
    COMPUTER_ACCESS_TOOL_NAMES: ["mcp__alfred__computer_access_list", "mcp__alfred__computer_access_propose"],
    COMPUTER_EXEC_TOOL_NAMES: [
      "mcp__alfred__computer_list", "mcp__alfred__computer_exec", "mcp__alfred__computer_read", "mcp__alfred__computer_write",
      "mcp__alfred__computer_start", "mcp__alfred__computer_status", "mcp__alfred__computer_cancel", "mcp__alfred__computer_browse",
    ],
    QUIET_TOOL_NAMES: ["mcp__alfred__end_quietly"],
    SPEND_TOOL_NAMES: ["mcp__alfred__spend_query"],
  });
  for (const name of ["mcp__alfred__deliver", "mcp__alfred__reply_annotation", ...Object.values(names).flat()]) {
    assert.match(checkSubagentTool(name) ?? "", /^Subagents may not /, name);
  }
  assert.equal(checkSubagentTool("Read"), undefined);
  for (const file_path of ["memory/user.md", "skills/example/SKILL.md", "notes/ALFRED.md"]) {
    assert.match(checkSubagentWrite(workspace, "Write", { file_path }) ?? "", /only Alfred changes/);
    assert.match(checkToolInput(workspace, "Write", { file_path }, writeScope({ unattended: true })) ?? "", /read-only/);
  }
}

async function checkCards() {
  const { decision } = await import("../home/operations/policy.ts");
  const { askAndReadCall, checkCall } = await import("./external-confirm.ts");
  const { confirmationTap, readConfirmation } = await import("./confirmation.ts");
  const input = { text: "[x](https://example.org)\n*message*" };
  const checked = checkCall("example", "send", ["text"], input);
  assert.ok(checked.ok);
  const { card } = checked;
  input.text = "changed";
  assert.equal(checked.input.text, "[x](https://example.org)\n*message*");
  assert.deepEqual(card, {
    header: "外部操作",
    question: "example / send\ntext：\n│ \\[x\\]\\(https\\://example\\.org\\)\n│ \\*message\\*",
    options: [{ label: "确认", description: "" }, { label: "不要", description: "" }],
    multiSelect: false,
  });
  const answers = { [card.question]: "确认" };
  const cases: [QuestionOutcome, string][] = [
    [{ via: "tap", answers }, "confirm"],
    [{ via: "tap", answers: { [card.question]: "不要" } }, "decline"],
    [{ via: "typed", answers }, "other"],
    [{ cancelled: true }, "other"],
    [{ via: "tap", answers: { other: "确认" } }, "other"],
  ];
  for (const [outcome, expected] of cases) {
    assert.equal(decision(card, outcome), expected);
    assert.equal(confirmationTap(outcome, card), expected);
    assert.equal(readConfirmation(outcome, card, "nothing changed").confirmed, expected === "confirm");
    const result = await askAndReadCall(async () => outcome, new AbortController().signal, card);
    assert.equal(result.confirmed, expected === "confirm");
  }
  for (const text of ["a\u200bb", "*".repeat(4000)]) {
    assert.equal(checkCall("example", "send", ["text"], { text }).ok, false);
  }
}

async function checkOperations(workspace: string) {
  const { DatabaseSync } = await import("node:sqlite");
  const { HomeOperations } = await import("../home/operations/index.ts");
  const { run, call } = await import("../home/operations/fixtures.ts");
  let current: OperationRun = run;
  let sent = 0;
  const db = new DatabaseSync(":memory:");
  const ops = new HomeOperations(db, {
    workspace,
    current: () => current,
    dispatch: async () => {
      sent++;
      return undefined;
    },
  });
  const { card } = ops.propose("one", call);
  assert.ok(card);
  const tap = { via: "tap", answers: { [card.question]: "确认" } } as const;
  for (const actor of ["child", "nested"] as const) {
    current = { ...run, actor };
    assert.equal(ops.checkRead({ name: "Read", input: { file_path: "notes/book.txt" } }), true);
    assert.equal(ops.checkRead({ name: "Read", input: { file_path: ".git/config" } }), false);
    assert.equal(ops.answer("one", call, tap).outcome, "refused");
    assert.equal((await ops.execute("one", call)).outcome, "refused");
  }
  current = run;
  assert.equal(ops.answer("one", call, tap).outcome, "approved");
  current = { ...run, computer: { ...run.computer, unlocked: false } };
  assert.equal((await ops.execute("one", call)).outcome, "refused");
  current = run;
  const next = ops.propose("two", call).card;
  assert.ok(next);
  ops.stop("two");
  assert.equal(ops.answer("two", call, { via: "tap", answers: { [next.question]: "确认" } }).outcome, "stopped");
  assert.equal(sent, 0);
  db.close();
}

async function isolated() {
  const runtimes = ["@anthropic-ai/claude-agent-sdk", "@earendil-works/pi-ai", "@earendil-works/pi-durable"];
  const blocked: string[] = [];
  const loaded: string[] = [];
  registerHooks({
    resolve(name, context, next) {
      if (name.startsWith("@anthropic-ai/claude-agent-sdk") || name.startsWith("@earendil-works/") || /^(pi-|chord-1-7)/.test(name)) {
        blocked.push(name);
        throw new Error("Blocked runtime: " + name + " from " + context.parentURL);
      }
      return next(name, context);
    },
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
  for (const name of runtimes) {
    await assert.rejects(import(name), { message: "Blocked runtime: " + name + " from " + import.meta.url });
  }
  await import("../home/operations/policy.ts");
  const workspace = process.env.ALFRED_WORKSPACE!;
  await checkRoles(workspace);
  await checkCards();
  await checkOperations(workspace);
  assert.deepEqual(blocked, runtimes);
  assert.ok(loaded.includes(new URL("../home/operations/policy.ts", import.meta.url).href));
  for (const url of loaded) {
    assert.doesNotMatch(url, /src\/(agent\/(handler|tools|[^/]+-tools?)|settings\/store|home\/turn\/(index|pi|runtime))\.ts/);
  }
}

if (process.argv[2] === "--isolated") {
  await isolated();
} else {
  test("home and shared role and confirmation checks work without either agent runtime", t => {
    const root = mkdtempSync(join(tmpdir(), "alf-role-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const result = spawnSync(process.execPath, [import.meta.filename, "--isolated"], {
      env: { HOME: root, ALFRED_STATE_DIR: join(root, "state"), ALFRED_WORKSPACE: workspace },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
  });

  test("the SDK wrappers expose the same lists and confirmation helpers", async () => {
    const tasks = await import("./task-tools.ts");
    const tools = await import("./tools.ts");
    const names = await import("./tool-names.ts");
    const cards = await import("./confirmation.ts");
    assert.equal(tasks.TASK_TOOL_NAMES, names.TASK_TOOL_NAMES);
    assert.equal((await import("./friction-tools.ts")).FRICTION_TOOL_NAMES, names.FRICTION_TOOL_NAMES);
    assert.equal((await import("./bot-ask-tool.ts")).BOT_ASK_TOOL_NAMES, names.BOT_ASK_TOOL_NAMES);
    assert.equal((await import("./bot-proposal-tools.ts")).BOT_PROPOSAL_TOOL_NAMES, names.BOT_PROPOSAL_TOOL_NAMES);
    assert.equal((await import("./computer-access-tools.ts")).COMPUTER_ACCESS_TOOL_NAMES, names.COMPUTER_ACCESS_TOOL_NAMES);
    assert.equal((await import("./computer-exec-tools.ts")).COMPUTER_EXEC_TOOL_NAMES, names.COMPUTER_EXEC_TOOL_NAMES);
    assert.equal(tools.QUIET_TOOL_NAMES, names.QUIET_TOOL_NAMES);
    assert.equal(tools.SPEND_TOOL_NAMES, names.SPEND_TOOL_NAMES);
    assert.equal(tasks.CONFIRM, cards.CONFIRM);
    assert.equal(tasks.DECLINE, cards.DECLINE);
    assert.equal(tasks.confirmation, cards.confirmation);
    assert.equal(tasks.confirmationTap, cards.confirmationTap);
    assert.equal(tasks.readConfirmation, cards.readConfirmation);
  });
}
