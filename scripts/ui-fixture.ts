import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Options, query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

if (process.argv.slice(2).includes("--ui-fixture")) {
  const { PATH, HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE } = process.env;
  process.env = { PATH, HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE, ALFRED_LOG: "error", ALFRED_ANTHROPIC_API_KEY: "synthetic-unused" };
}

const markdown = "## 标题\n- 甲\n- 乙\n\n> 引用\n\n`代码` 和 [链接](https://example.com)\n\n| 列 | 值 |\n|---|---|\n| a | 1 |\n\n第一行\n第二行";
const question = "你喜欢红色还是蓝色？";
const fruit = /^用 Write 在 notes\/fruit-(\d{1,5})\.md 里写下这份 Markdown：第一行是 # 水果清单 \1，空一行，下一行是 苹果很甜。，再空一行，最后一行是 香蕉很软。 写好后用 deliver 把它发给我，然后只回复“发了”$/;
const unsupported = "ui-fixture: unsupported request";

interface Turn {
  options: Options;
  session: string;
  signal: AbortSignal;
  workspace: string;
}

type Tool = "Write" | "AskUserQuestion" | "mcp__alfred__deliver" | "mcp__alfred__reply_annotation";

async function* tool(turn: Turn, name: Tool, input: Record<string, string | object>) {
  const { options, session, signal, workspace } = turn;
  const id = randomUUID();
  const block = { type: "tool_use", id, name, input };
  yield { type: "assistant", session_id: session, parent_tool_use_id: null, message: { content: [block] } };
  const event = { session_id: session, cwd: workspace, transcript_path: "/dev/null", tool_use_id: id, tool_name: name, tool_input: input };
  const before = { ...event, hook_event_name: "PreToolUse" as const };
  const hooks = options.hooks?.PreToolUse?.flatMap((matcher) => matcher.hooks);
  if (!hooks?.length) throw new Error("ui-fixture: missing tool guards");
  const decisions = await Promise.all(hooks.map((hook) => hook(before, id, { signal })));
  let answer: string | undefined;
  for (const decision of decisions) {
    if (!("hookSpecificOutput" in decision)) continue;
    const result = decision.hookSpecificOutput;
    if (result?.hookEventName !== "PreToolUse") continue;
    if (result.permissionDecision === "deny") throw new Error("ui-fixture: tool denied");
    if (name === "AskUserQuestion" && result.permissionDecision === "allow") {
      const answers = result.updatedInput?.answers as Record<string, string> | undefined;
      answer = answers?.[question];
    }
  }
  signal.throwIfAborted();
  if (name === "AskUserQuestion") {
    if (answer === "红色" || answer === "蓝色") return answer;
    if (answer === "都不喜欢，我要绿色") return "绿色";
    throw new Error(unsupported);
  }
  if (name === "Write") {
    const file = String(input.file_path);
    if (!/^notes\/(?:hi|chip|fruit-\d{1,5})\.md$/.test(file)) throw new Error(unsupported);
    if (!fs.lstatSync(path.join(workspace, "notes")).isDirectory()) throw new Error(unsupported);
    const { O_CREAT, O_NOFOLLOW, O_WRONLY, O_NONBLOCK } = fs.constants;
    const fd = fs.openSync(path.join(workspace, file), O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(unsupported);
      fs.ftruncateSync(fd);
      fs.writeFileSync(fd, String(input.content));
    } finally {
      fs.closeSync(fd);
    }
  } else {
    type Handler = (input: object, extra: { signal: AbortSignal }) => Promise<{ isError?: boolean }>;
    const server = options.mcpServers?.alfred as unknown as { instance: { _registeredTools: Record<string, { handler: Handler }> } };
    const local = server.instance._registeredTools[name.slice("mcp__alfred__".length)];
    if (!local || (await local.handler(input, { signal })).isError) throw new Error("ui-fixture: local tool failed");
  }
  const after = { ...event, hook_event_name: "PostToolUse" as const, tool_response: {} };
  for (const matcher of options.hooks?.PostToolUse ?? []) {
    for (const hook of matcher.hooks) await hook(after, id, { signal });
  }
  return "";
}

async function* revise(turn: Turn, prompt: string) {
  const tag = /^- path: notes\/fruit-(\d{1,5})\.md$/m.exec(prompt)?.[1];
  const entries = prompt.split("Annotations, in the owner's order:\n\n")[1]?.split("\n\n");
  if (!tag || entries?.length !== 3) throw new Error(unsupported);
  const replies = [];
  for (const entry of entries.slice(0, 2)) {
    const match = /^[12]\. annotation ([2-9a-hjkmnp-z]{6}) on (a passage|the whole document)\n/.exec(entry);
    if (!match) throw new Error(unsupported);
    const passage = match[2] === "a passage";
    const comment = passage ? "把这句改成英文" : "在文末加一行：完";
    if (!entry.endsWith(`   comment: "${comment}"`)) throw new Error(unsupported);
    replies.push({ annotationId: match[1]!, reply: passage ? "已把苹果这句译成英文。" : "已在文末加上「完」。" });
  }
  if (replies[0]?.reply === replies[1]?.reply) throw new Error(unsupported);
  await delay(8000, undefined, { signal: turn.signal });
  const content = `# 水果清单 ${tag}\n\nApples are sweet.\n\n香蕉很软。\n\n完\n`;
  yield* tool(turn, "Write", { file_path: `notes/fruit-${tag}.md`, content });
  for (const reply of replies) yield* tool(turn, "mcp__alfred__reply_annotation", reply);
  return "已翻译第一句并补上结尾。";
}

async function* respond(turn: Turn, prompt: string) {
  if (turn.options.persistSession === false) {
    if (prompt.startsWith("[Alfred] This is a revision run for the document ")) return yield* revise(turn, prompt);
    if (prompt.startsWith("[Alfred] This is a scheduled run of the task ") &&
        prompt.endsWith("\n\nTask brief:\n写两行关于咖啡的笔记。不要上网搜索，也不要用任何工具，直接回复这两行笔记。")) {
      return "咖啡豆现磨更香。\n水温会影响风味。";
    }
    throw new Error(unsupported);
  }

  if (prompt === "用一句话介绍你自己") return "我是你的调研助手。";
  if (prompt === "只回复一个字：好") {
    await delay(8000, undefined, { signal: turn.signal });
    return "好";
  }
  if (prompt === markdown + "\n\n请把以上消息原样重复一遍，不要放进代码块。") return markdown;
  if (/^Attached files \(workspace paths\):\n- inbox\/[^\n]+\n\n分享测试 [a-f0-9]{6}$/.test(prompt)) return "收到照片了。";
  if (prompt === "请用 AskUserQuestion 工具问我喜欢红色还是蓝色（两个选项），等我回答后只回复我选的颜色。") {
    const options = ["红色", "蓝色"].map((label) => ({ label, description: "" }));
    return yield* tool(turn, "AskUserQuestion", { questions: [{ question, header: "颜色", options, multiSelect: false }] });
  }
  if (prompt === "在 notes/hi.md 里写一行“你好”，然后只回复“好了”") {
    yield* tool(turn, "Write", { file_path: "notes/hi.md", content: "你好\n" });
    return "好了";
  }
  const tag = fruit.exec(prompt)?.[1];
  if (tag) {
    const file = `notes/fruit-${tag}.md`;
    yield* tool(turn, "Write", { file_path: file, content: `# 水果清单 ${tag}\n\n苹果很甜。\n\n香蕉很软。\n` });
    yield* tool(turn, "mcp__alfred__deliver", { path: file });
    return "发了";
  }
  if (prompt === "在 notes/chip.md 里写一行“你好，附件”，用 deliver 把它发给我，然后只回复“发了”") {
    yield* tool(turn, "Write", { file_path: "notes/chip.md", content: "你好，附件\n" });
    yield* tool(turn, "mcp__alfred__deliver", { path: "notes/chip.md" });
    return "发了";
  }
  throw new Error(unsupported);
}

export function uiFixture(workspace: string) {
  const root = fs.realpathSync(workspace);
  const runQuery = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage> | string; options: Options }) => {
    const session = options.resume ?? randomUUID();
    let interrupt = new AbortController();
    async function* messages() {
      if (typeof prompt === "string" || !options.abortController) throw new Error(unsupported);
      for await (const input of prompt) {
        interrupt = new AbortController();
        const signal = AbortSignal.any([interrupt.signal, options.abortController.signal]);
        const result = { type: "result", session_id: session, user_message_uuid: input.uuid, num_turns: 1, modelUsage: {}, total_cost_usd: 0 };
        yield { type: "system", subtype: "init", session_id: session };
        try {
          if (typeof input.message.content !== "string") throw new Error(unsupported);
          const text = yield* respond({ options, signal, workspace: root, session }, input.message.content);
          signal.throwIfAborted();
          const event = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } };
          yield { type: "stream_event", session_id: session, parent_tool_use_id: null, event };
          await delay(250, undefined, { signal });
          yield { ...result, subtype: "success", is_error: false, result: text };
        } catch {
          if (!signal.aborted) throw new Error(unsupported);
          yield { ...result, subtype: "error_during_execution", terminal_reason: "aborted_tools", is_error: true, errors: [] };
        }
      }
    }
    return Object.assign(messages(), {
      interrupt: async () => {
        interrupt.abort();
        return { still_queued: [] };
      },
      setModel: async () => {},
    });
  }) as unknown as typeof query;
  return {
    runQuery,
    scanTranscripts: async () => ({ files: 0, messages: 0, applied: [], conflicts: 0, dropped: 0, costUsd: 0, skipped: "ui-fixture" }),
  };
}
