// Prints what a run sends before the conversation starts, by section and by tool, in characters (issue #455).
// It builds the options of three runs exactly as the handler does (agentOptions): Alfred's attended chat, a bot's attended
// chat and a task's run. It points the SDK at a recorder it starts itself, which answers 400, so no model is called; the
// first request that carries tools is what is measured: the system prompt's blocks, each tool definition and the blocks
// of the first user message.
// usage: ALFRED_STATE_DIR=<scratch> ALFRED_WORKSPACE=<scratch> node scripts/prefix-size.ts [--json] [--seed]
//   --json   print the same as JSON
//   --seed   first give the scratch state what the instance has in kind: two computers granted to Alfred at `observe`, one
//            external server (its tools are deferred behind ToolSearch), the media server and one bot. All fakes: the two
//            servers are the stand-ins this script serves on its own loopback port, and the URLs in the servers file are
//            placeholders that are replaced before the SDK sees them.
// Refuses to start unless both directories are set and neither is where Alfred keeps its default state. It never reads a
// real key: the SDK gets a dummy, whatever ALFRED_ANTHROPIC_API_KEY holds. The recorder's address is put into the options
// this script hands the SDK (`env.ANTHROPIC_BASE_URL`), not into the environment of this process.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const USAGE = "usage: ALFRED_STATE_DIR=<scratch> ALFRED_WORKSPACE=<scratch> node scripts/prefix-size.ts [--json] [--seed]";
/** What the SDK gets as its key. */
const DUMMY_KEY = "sk-ant-prefix-size-dummy-key";

const args = process.argv.slice(2);
const unknownArg = args.find((a) => a !== "--json" && a !== "--seed");
if (unknownArg) {
  console.error(`unknown argument ${unknownArg}\n${USAGE}`);
  process.exit(2);
}
const asJson = args.includes("--json");
const seed = args.includes("--seed");

// The guard comes before anything is imported from src or started: importing src/store.ts reads the same two variables.
function inside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
/** The real path of `p`: symlinks resolved in its deepest existing ancestor, the part that does not exist yet appended as written. */
function canonical(p: string): string {
  let existing = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...rest);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(p);
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}
function refuseUnlessScratch(): void {
  const state = process.env.ALFRED_STATE_DIR;
  const workspace = process.env.ALFRED_WORKSPACE;
  if (!state || !workspace) {
    console.error(`ALFRED_STATE_DIR and ALFRED_WORKSPACE must both be set, to scratch directories.\n${USAGE}`);
    process.exit(2);
  }
  const defaults = [
    ["ALFRED_STATE_DIR", state, path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state"), "alfred")],
    ["ALFRED_WORKSPACE", workspace, path.join(os.homedir(), "Alfred")],
  ] as const;
  for (const [name, value, fallback] of defaults) {
    const given = canonical(value);
    // Equal to the default, or holding it or inside it, is the deployed location or part of it.
    const home = canonical(fallback);
    if (inside(home, given) || inside(given, home)) {
      console.error(`${name} is ${value}, which is or overlaps the default location. Use a scratch directory.`);
      process.exit(2);
    }
  }
}
refuseUnlessScratch();

// Alfred's log lines (info goes to console.log) must not mix into the report on stdout.
const print = console.log.bind(console);
console.log = console.error;

// A real key in the environment is replaced, not read: the SDK's key comes from this one variable (agentEnv).
process.env.ALFRED_ANTHROPIC_API_KEY = DUMMY_KEY;
delete process.env.CLAUDE_CODE_ENTRYPOINT;

const { query } = await import("@anthropic-ai/claude-agent-sdk");
const { agentOptions, prepareWorkspace } = await import("../src/agent/handler.ts");
const { MODELS } = await import("../src/agent/config.ts");
const { EXTERNAL_SERVERS_FILE } = await import("../src/agent/external.ts");
const { TaskInput } = await import("../src/agent/input.ts");
const { BotStore } = await import("../src/bots/store.ts");
const { ComputerAccess } = await import("../src/computers/access.ts");
const { JobHub } = await import("../src/computers/hub.ts");
const { FrictionStore } = await import("../src/friction/store.ts");
const { RunRecorder } = await import("../src/runs.ts");
const { TaskStore } = await import("../src/tasks/store.ts");
const { WatcherStore } = await import("../src/watchers/store.ts");
const { writeJson } = await import("../src/store.ts");
const { DEFAULT_BOT_ID } = await import("../src/api/schema.ts");
type Bot = import("../src/api/schema.ts").Bot;
type BotInput = import("../src/bots/store.ts").BotInput;

const BOT_INPUT: BotInput = {
  id: "helper",
  name: "助手",
  description: "A helper for short questions.",
  instructions: "You are a helper bot for the owner's short questions.\nAnswer briefly, in one or two sentences.",
  model: "sonnet",
  runBudgetUsd: 0.5,
  tools: [],
};
const BOT: Bot = { ...BOT_INPUT, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };

/** The two fake external servers: what the file lists, and the tools the stand-in serves for each (the same names). */
const FAKE_SERVERS = {
  research: { tools: ["web_search", "web_fetch", "page_summary", "feed_read", "feed_list", "map_lookup", "map_route", "weather_now", "weather_forecast", "unit_convert", "rate_lookup", "dictionary"] },
  media: { tools: ["generate_video", "generate_speech", "list_voices"] },
};

function seedState(): void {
  // Placeholder URLs: parseExternalServers wants https, and nothing is ever requested from them (the options are rewritten below).
  writeJson(EXTERNAL_SERVERS_FILE, {
    research: { type: "http", url: "https://research.example.invalid/mcp", tools: FAKE_SERVERS.research.tools },
    media: { type: "http", url: "https://media.example.invalid/mcp", tools: FAKE_SERVERS.media.tools, mediaOrigins: ["https://media.example.invalid/files/"] },
  });
  const access = new ComputerAccess();
  access.record({ botId: DEFAULT_BOT_ID, computerId: "mac", computerName: "Mac", profile: "observe" });
  access.record({ botId: DEFAULT_BOT_ID, computerId: "cloud", computerName: "Cloud", profile: "observe" });
  const bots = new BotStore();
  if (!bots.get(BOT_INPUT.id)) bots.create(BOT_INPUT);
}

interface Recorded {
  /** The x-api-key header of each request to /v1/messages, in order. */
  keys: string[];
  /** The bodies of those requests. */
  bodies: Record<string, unknown>[];
}

/** One loopback server: the recorder (answers every /v1/messages with 400) and the two fake MCP servers under /mcp/<name>. */
function startLoopback(): Promise<{ server: http.Server; base: string; recorded: Recorded }> {
  const recorded: Recorded = { keys: [], bodies: [] };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf-8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      const fake = /^\/mcp\/(research|media)$/.exec(url.pathname)?.[1] as keyof typeof FAKE_SERVERS | undefined;
      if (fake && req.method === "POST") {
        let message: { id?: number | string; method?: string };
        try {
          message = JSON.parse(text);
        } catch {
          return send(400, {});
        }
        if (message.id === undefined) return send(202);
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: fake, version: "0" } }
            : message.method === "tools/list"
              ? {
                  tools: FAKE_SERVERS[fake].tools.map((name) => ({
                    name,
                    description: `Stand-in for ${name}.`,
                    inputSchema: { type: "object", properties: { input: { type: "string" } } },
                  })),
                }
              : {};
        return send(200, { jsonrpc: "2.0", id: message.id, result });
      }
      if (fake) return send(405);
      if (req.method === "POST" && url.pathname === "/v1/messages") {
        try {
          recorded.bodies.push(JSON.parse(text));
          recorded.keys.push(String(req.headers["x-api-key"] ?? ""));
        } catch {
          // Not a request this script can read; it counts for nothing.
        }
        return send(400, { type: "error", error: { type: "invalid_request_error", message: "prefix-size recorder: no model is called" } });
      }
      send(404);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({ server, base: `http://127.0.0.1:${port}`, recorded });
    });
  });
}

interface Section {
  label: string;
  chars: number;
}
interface Measured {
  run: string;
  model: string;
  total: number;
  system: { total: number; blocks: Section[] };
  tools: { total: number; count: number; items: Section[] };
  /** Every message of the first request: the one the owner sent and what the SDK added. */
  messages: { total: number; blocks: Section[] };
}

const len = (v: unknown): number => (typeof v === "string" ? v.length : JSON.stringify(v).length);
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Where the SDK's environment message starts a new part: a heading, the deferred tools' names, the agent types, the skills. */
const PART_START = /^(# |The following deferred tools|Available agent types|The following skills|You are powered by|Today's date)/;

/** Cuts a message into the parts it is made of, so that the sizes of the lists in it show; the parts add up to the whole text. */
function splitParts(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  for (const paragraph of text.split(/(?<=\n\n)/)) {
    if (current && PART_START.test(paragraph)) {
      parts.push(current);
      current = "";
    }
    current += paragraph;
  }
  if (current) parts.push(current);
  return parts;
}

/** Splits the first request that carries tools into its sections. */
function measure(run: string, body: Record<string, unknown>, prompt: string): Measured {
  const system = body.system;
  const systemBlocks = (Array.isArray(system) ? system : system === undefined ? [] : [{ text: system }]) as { text?: string }[];
  const tools = (Array.isArray(body.tools) ? body.tools : []) as { name?: string }[];
  const messages = (Array.isArray(body.messages) ? body.messages : []) as { role?: string; content: unknown }[];
  // The message itself, and what the SDK adds around it before the conversation starts (the environment block is a message of its own).
  const msg = messages.flatMap((m, i) => {
    const blocks = (typeof m.content === "string" ? [{ text: m.content }] : Array.isArray(m.content) ? m.content : []) as { text?: string }[];
    return blocks.flatMap((b, j) => {
      const text = b.text ?? JSON.stringify(b);
      const where = `message ${i + 1} (${m.role}) block ${j + 1}`;
      if (text.trim() === prompt.trim() && m.role === "user") return [{ label: `${where}: the message itself`, chars: text.length }];
      return splitParts(text).map((part) => ({ label: `${where}: ${squash(part).slice(0, 56)}`, chars: part.length }));
    });
  });
  const sys = systemBlocks.map((b, i) => ({ label: `block ${i + 1}: ${squash(b.text ?? "").slice(0, 48)}`, chars: len(b.text ?? b) }));
  const toolItems = tools.map((t) => ({ label: t.name ?? "?", chars: len(t) })).sort((a, b) => b.chars - a.chars);
  const sum = (xs: Section[]) => xs.reduce((n, x) => n + x.chars, 0);
  const parts = { system: sum(sys), tools: sum(toolItems), message: sum(msg) };
  return {
    run,
    model: String(body.model ?? ""),
    total: parts.system + parts.tools + parts.message,
    system: { total: parts.system, blocks: sys },
    tools: { total: parts.tools, count: toolItems.length, items: toolItems },
    messages: { total: parts.message, blocks: msg },
  };
}

const loopback = await startLoopback();
let exitCode = 0;
try {
  prepareWorkspace();
  if (seed) seedState();
  const tasks = new TaskStore();
  const bots = new BotStore();
  const watchers = new WatcherStore();
  const friction = new FrictionStore();
  const computerAccess = { access: new ComputerAccess(), hub: new JobHub() };
  const unavailable = () => Promise.reject(new Error("nothing is sent by this script"));
  const out = { channel: "app" as const, text: unavailable, file: unavailable };
  const ask = () => Promise.reject(new Error("nobody to ask"));
  const botAsk = () => Promise.reject(new Error("nobody to ask"));
  const prompt = "Hello";

  const runs: { name: string; options: () => Parameters<typeof agentOptions>[0]; record: () => InstanceType<typeof RunRecorder> }[] = [
    {
      name: "Alfred's attended chat",
      record: () => new RunRecorder({ kind: "task", title: "prefix-size chat", model: MODELS.opus }),
      options: () => ({ out, model: "opus", ask, friction: { store: friction, quotable: () => [] }, tasks, bots, watchers, computerAccess, botAsk }),
    },
    {
      name: "a bot's attended chat",
      record: () => new RunRecorder({ kind: "task", title: "prefix-size bot chat", model: MODELS[BOT.model], botId: BOT.id }),
      options: () => ({ out, model: BOT.model, ask, friction: { store: friction, quotable: () => [] }, tasks, bots, watchers, computerAccess, botAsk, bot: BOT }),
    },
    {
      name: "a task's run",
      record: () => new RunRecorder({ kind: "task", title: "prefix-size task", model: MODELS.sonnet, taskId: "pfxsiz" }),
      options: () => ({ out, model: "sonnet", tasks, bots, watchers, computerAccess, task: { budgetUsd: 1 } }),
    },
  ];

  const measured: Measured[] = [];
  const keys = new Set<string>();
  for (const spec of runs) {
    const recorder = spec.record();
    const options = agentOptions({ ...spec.options(), run: recorder });
    // The recorder's address and the fake servers' go into these options only.
    options.env = { ...options.env, ANTHROPIC_BASE_URL: loopback.base, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
    for (const [name, server] of Object.entries(options.mcpServers ?? {})) {
      if (name !== "alfred" && "url" in server) server.url = `${loopback.base}/mcp/${name}`;
    }
    const abort = new AbortController();
    options.abortController = abort;
    loopback.recorded.bodies.length = 0;
    loopback.recorded.keys.length = 0;
    const input = new TaskInput(prompt);
    const q = query({ prompt: input, options });
    const drained = (async () => {
      try {
        for await (const _ of q) void _;
      } catch {
        // The recorder answers 400, and an abort ends the stream with an error: both are expected.
      }
    })();
    const deadline = Date.now() + 90_000;
    const main = () => loopback.recorded.bodies.find((b) => Array.isArray(b.tools) && b.tools.length > 0);
    while (!main() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const body = main();
    abort.abort();
    input.close();
    q.close();
    await drained;
    if (!body) throw new Error(`${spec.name}: no request with tools reached the recorder within 90 s`);
    for (const k of loopback.recorded.keys) keys.add(k);
    measured.push(measure(spec.name, body, prompt));
  }

  if (asJson) {
    print(JSON.stringify({ seeded: seed, runs: measured, keysSeenByRecorder: [...keys] }, null, 2));
  } else {
    const n = (x: number) => x.toLocaleString("en-US");
    print(`state: ${seed ? "seeded" : "plain"}`);
    for (const m of measured) {
      print(`\n${m.run} (${m.model}): ${n(m.total)} characters`);
      print(`  system prompt: ${n(m.system.total)}`);
      for (const b of m.system.blocks) print(`    ${n(b.chars).padStart(7)}  ${b.label}`);
      print(`  tool definitions (${m.tools.count}): ${n(m.tools.total)}`);
      for (const t of m.tools.items) print(`    ${n(t.chars).padStart(7)}  ${t.label}`);
      print(`  messages before the conversation: ${n(m.messages.total)}`);
      for (const b of m.messages.blocks) print(`    ${n(b.chars).padStart(7)}  ${b.label}`);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  exitCode = 1;
} finally {
  loopback.server.closeAllConnections();
  await new Promise<void>((resolve) => loopback.server.close(() => resolve()));
}
process.exit(exitCode);
