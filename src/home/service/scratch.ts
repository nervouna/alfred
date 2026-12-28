import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import { BotSchema, DEFAULT_BOT_ID } from "../../api/schema.ts";
import { BotStore } from "../../bots/store.ts";
import { EventLog } from "../../events.ts";
import { STATE_DIR, WORKSPACE_DIR } from "../../store.ts";
import { DeviceStore } from "../../workbench/devices.ts";
import { selectCatalogs, type Catalogs } from "../run-view/catalogs.ts";
import type { DirectDecision, DirectHost } from "../turn/direct.ts";
import { destinations } from "../turn/runtime.ts";
import { safe } from "../turn/search.ts";

export interface Scratch {
  directory: string;
  state: string;
  transport: string;
  mode: "create" | "resume";
  binding: string;
  owner: { id: string; token: string };
  busyText?: true;
  direct?: DirectHost;
  listing?: () => {
    principal: "owner";
    scope: "show-synthetic-bot";
    binding: string;
    deviceId: string;
    bot: DirectDecision["bot"];
    choice: DirectDecision["choice"];
  } | undefined;
  catalogs?: () => (Catalogs & {
    principal: "owner";
    scope: "read-synthetic-catalogs" | "read-synthetic-primary-catalogs";
    binding: string;
    deviceId: string;
  }) | undefined;
  speech?: {
    record(request: { bin: string; args: string[]; timeoutMs: number }): boolean | Promise<boolean>;
    observe?(id: string): void | Promise<void>;
  };
}

export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Private home unavailable");
}

function identity(stat: fs.Stats) {
  return stat.dev + ":" + stat.ino;
}

function privatePath(path: string, directory: boolean) {
  const stat = fs.lstatSync(path);
  check(stat.uid === process.getuid?.() && (stat.mode & 0o777) === (directory ? 0o700 : 0o600));
  if (directory) check(stat.isDirectory() && fs.realpathSync.native(path) === path);
  else check(stat.isFile() && stat.nlink === 1);
  return identity(stat);
}

function requireEmpty(path: string) {
  check(!fs.readdirSync(path).length);
}

function verifyBinding(path: string, binding: { owner: string; home: string; store: string }) {
  const expected = createHash("sha256").update(JSON.stringify([binding.owner, binding.home, binding.store])).digest("hex");
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    reader.exec("PRAGMA trusted_schema = OFF");
    check(reader.prepare("SELECT binding FROM feed_state WHERE id=1").get()?.binding === expected);
  } finally {
    reader.close();
  }
}

const files = ["writer.sqlite", "commands.sqlite", "core.sqlite", "changes.jsonl"];
const catalogFiles = ["tasks.json", "ideas.json"];
const allowed = ["devices", "workspace", ...files, "engines", "feed.sqlite"];
const environment = new Set(["HOME", "TMPDIR", "ALFRED_STATE_DIR", "ALFRED_WORKSPACE", "ALFRED_WORKBENCH_STATE"]);

function bindDirect(host: DirectHost, directory: string, owner: Scratch["owner"]) {
  const file = join(directory, "bots.json");
  privatePath(file, false);
  const source = new Resources();
  source.remember(file);
  const { botId, tier, store, current, script } = host;
  check(store instanceof BotStore && typeof current === "function" && typeof script === "function");
  const bot = BotSchema.parse(store.get(botId));
  check(bot.id === botId && bot.model === tier && !bot.tools.length && Math.floor(bot.runBudgetUsd * 1_000_000) > 0);
  check([bot.name, bot.description, bot.instructions].every(safe) && !JSON.stringify(bot).includes(owner.token));
  check(isDeepStrictEqual(JSON.parse(fs.readFileSync(file, "utf8")), { bots: [bot] }));
  const target = [destinations[0], destinations[1]].find(item =>
    isDeepStrictEqual(host.choice, { ...item, disclose: ["text"] }));
  check(target);
  const choice = { ...target, disclose: ["text"] } as const;
  const scope = createHash("sha256").update(JSON.stringify([bot, tier, choice])).digest("hex");

  function verify() {
    check(source.current(file) && host.botId === botId && host.tier === tier && host.store === store);
    check(host.current === current && host.script === script && isDeepStrictEqual(host.choice, choice));
    check(isDeepStrictEqual(store.list(), [bot]) && isDeepStrictEqual(store.get(botId), bot));
  }

  function verifyCommands() {
    const reader = new DatabaseSync(join(directory, "commands.sqlite"), { readOnly: true });
    try {
      reader.exec("PRAGMA trusted_schema = OFF");
      const records = reader.prepare("SELECT * FROM journal_commands WHERE conversationId <> ?");
      for (const row of records.iterate(DEFAULT_BOT_ID)) {
        check(row.principal === "owner" && row.conversationId === botId && typeof row.intent === "string");
        const command = JSON.parse(row.intent);
        check(command.botId === botId && command.clientId === row.clientId && command.input === "text" && !command.files);
        const decision: DirectDecision = {
          command, origin: "paired-app", principal: "owner", deviceId: owner.id,
          actor: "main", attended: true, role: "primary", scope: "direct-text", bot, choice,
        };
        check(isDeepStrictEqual(current.call(host, command.clientId), decision));
      }
    } finally {
      reader.close();
    }
    verify();
  }

  verify();
  return { scope, bot, choice, verify, verifyCommands };
}

function bindCatalogs(options: Scratch, botId: string | undefined) {
  const { catalogs, directory, binding, mode } = options;
  const deviceId = options.owner.id;
  check(typeof catalogs === "function");
  const requested = catalogs();
  check(requested && Array.isArray(requested.history));
  const taskFile = join(directory, "tasks.json");
  const ideaFile = join(directory, "ideas.json");
  const botFile = botId === undefined ? join(directory, "bots.json") : undefined;
  const log = join(directory, "changes.jsonl");
  const events = new EventLog(log);

  function stamp(path: string) {
    return privatePath(path, false) + ":" + fs.lstatSync(path, { bigint: true }).ctimeNs;
  }

  const source = [stamp(taskFile), stamp(ideaFile), privatePath(log, false)];
  const selection: Catalogs = {
    tasks: JSON.parse(fs.readFileSync(taskFile, "utf8")),
    ideas: JSON.parse(fs.readFileSync(ideaFile, "utf8")),
    history: events.contiguousSnapshot().readSince(0, requested.history.length),
  };
  if (botFile) {
    source.push(stamp(botFile));
    selection.bots = JSON.parse(fs.readFileSync(botFile, "utf8"));
  }
  const selected = selectCatalogs(selection, botId);
  const permission = botFile ? "read-synthetic-primary-catalogs" : "read-synthetic-catalogs";
  const approval = { ...selected, principal: "owner", scope: permission, binding, deviceId };
  check(isDeepStrictEqual(requested, approval));
  const text = JSON.stringify(selected);
  check(!text.includes(deviceId) && !text.includes(binding));
  const scope = createHash("sha256").update(JSON.stringify([source, approval])).digest("hex");
  function verifyApproval() {
    check(catalogs && options.catalogs === catalogs && isDeepStrictEqual(catalogs(), approval));
  }
  function verifySources() {
    check(stamp(taskFile) === source[0] && stamp(ideaFile) === source[1] && privatePath(log, false) === source[2]);
    if (botFile) check(stamp(botFile) === source[3]);
  }
  function verify() {
    verifyApproval();
    verifySources();
    check(isDeepStrictEqual(JSON.parse(fs.readFileSync(taskFile, "utf8")), selected.tasks));
    check(isDeepStrictEqual(JSON.parse(fs.readFileSync(ideaFile, "utf8")), selected.ideas));
    if (botFile) check(isDeepStrictEqual(JSON.parse(fs.readFileSync(botFile, "utf8")), selected.bots));
    const snapshot = events.contiguousSnapshot();
    const count = selected.history.length;
    check(isDeepStrictEqual(snapshot.readSince(0, count), selected.history));
    const tail = snapshot.readSince(count, snapshot.lastId());
    check(tail.every(event => event.type === "settings.updated"));
    const lines = [...selected.history, ...tail].map(event => JSON.stringify(event) + "\n");
    check(fs.readFileSync(log, "utf8") === lines.join(""));
  }
  verify();
  if (mode === "create") check(events.lastId() === selected.history.length);
  return { selected, text, scope, permission, taskFile, verify, verifyApproval, verifySources };
}

export function provision(options: Scratch) {
  const { directory, state, transport, mode, binding, direct, speech, listing, busyText, catalogs: grant } = options;
  if (busyText !== undefined) check(busyText === true && direct === undefined && speech === undefined);
  if (listing !== undefined) check(direct !== undefined && typeof listing === "function");
  const owner = { ...options.owner };
  const record = speech?.record;
  const observe = speech?.observe;
  if (speech !== undefined) {
    check(direct === undefined && typeof record === "function");
    check(observe === undefined || typeof observe === "function");
    check(Object.keys(speech).every(key => key === "record" || key === "observe"));
  }
  check(mode === "create" || mode === "resume");
  check(typeof binding === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(binding));
  const workspace = join(directory, "workspace");
  const devicesDir = join(directory, "devices");
  check(Object.keys(process.env).every(key => environment.has(key)));
  check(process.env.HOME === directory && process.env.ALFRED_WORKBENCH_STATE === devicesDir);
  check(STATE_DIR === state && process.env.ALFRED_STATE_DIR === state);
  check(WORKSPACE_DIR === workspace && process.env.ALFRED_WORKSPACE === workspace);
  check((process.umask() & 0o077) === 0o077);
  const paths = [directory, state, transport];
  const roots = paths.map(path => {
    check(dirname(path) === fs.realpathSync(tmpdir()));
    return privatePath(path, true);
  });
  check(new Set(roots).size === paths.length);
  check(Buffer.byteLength(join(transport, ".XXXXXX", "workbench.sock")) < 104);
  requireEmpty(state);
  requireEmpty(transport);
  privatePath(workspace, true);
  requireEmpty(workspace);
  privatePath(devicesDir, true);
  const devices = new DeviceStore(devicesDir);
  privatePath(devices.file, false);
  const phone = devices.authenticate(owner.token);
  check(phone && !phone.role && phone.id === owner.id && !phone.push);
  const { tokenSha256 } = phone;
  check(devices.list().filter(device => device.id === owner.id).length === 1);

  const entries = fs.readdirSync(directory);
  const database = join(directory, "feed.sqlite");
  const engines = join(directory, "engines");
  const profile = direct === undefined ? undefined : bindDirect(direct, directory, owner);
  const listed = listing && profile && {
    principal: "owner", scope: "show-synthetic-bot", binding, deviceId: owner.id, bot: profile.bot, choice: profile.choice,
  };
  function verifyListing() {
    if (!listed) return;
    check(listing && options.listing === listing && options.binding === binding && isDeepStrictEqual(listing(), listed));
    check(isDeepStrictEqual(devices.authenticate(owner.token), phone));
  }
  verifyListing();
  if (grant !== undefined) check(listed || busyText);
  const catalogs = grant === undefined ? undefined : bindCatalogs(options, listed?.bot.id);
  const hasBotFile = !!profile || !!catalogs;
  if (mode === "create") {
    const expected = 2 + Number(hasBotFile) + (catalogs ? catalogFiles.length + 1 : 0);
    check(entries.length === expected);
    for (const name of files) {
      if (catalogs && name === "changes.jsonl") continue;
      fs.closeSync(fs.openSync(join(directory, name), "wx", 0o600));
    }
    fs.mkdirSync(engines, { mode: 0o700 });
  } else {
    for (const name of entries) {
      if (allowed.includes(name) || (hasBotFile && name === "bots.json")) continue;
      if (catalogs && catalogFiles.includes(name)) continue;
      check(/^(writer|commands|core|feed)\.sqlite-journal$/.test(name));
      privatePath(join(directory, name), false);
    }
    privatePath(database, false);
    privatePath(engines, true);
    for (const name of fs.readdirSync(engines)) {
      check(/^[a-z0-9]{6}\.0\.sqlite(-shm|-wal|-journal)?$/.test(name));
      privatePath(join(engines, name), false);
    }
  }

  function source() {
    const stamp = files.map(name => privatePath(join(directory, name), false));
    if (profile) stamp.push(profile.scope, privatePath(join(directory, "bots.json"), false));
    if (listed) {
      const file = join(directory, "bots.json");
      stamp.push(listed.scope, JSON.stringify(phone), privatePath(file, false), String(fs.lstatSync(file, { bigint: true }).ctimeNs));
    }
    if (speech) stamp.push("synthetic-speech");
    if (busyText) stamp.push("synthetic-busy-text");
    if (catalogs) {
      catalogs.verifySources();
      stamp.push(catalogs.permission, catalogs.scope);
      if (catalogs.selected.bots) stamp.push(JSON.stringify(phone));
    }
    return JSON.stringify([binding, directory, roots[0], tokenSha256, privatePath(engines, true), ...stamp]);
  }
  const sources = { owner: phone.id, home: source(), store: "voice" };
  if (mode === "resume") {
    verifyBinding(database, sources);
    profile?.verifyCommands();
  }
  function verify() {
    verifyListing();
    catalogs?.verify();
    paths.forEach((path, i) => check(privatePath(path, true) === roots[i]));
    privatePath(workspace, true);
    privatePath(devicesDir, true);
    privatePath(devices.file, false);
    check(source() === sources.home);
    const current = devices.authenticate(owner.token);
    check(current && current.id === owner.id && !current.role && !current.push);
    if (speech) check(options.speech === speech && speech.record === record && speech.observe === observe);
    if (busyText) {
      check(options.busyText === busyText && options.binding === binding && options.speech === undefined);
      check(options.listing === undefined && options.catalogs === grant);
      if (catalogs) check(isDeepStrictEqual(current, phone));
    }
    if (profile || speech || busyText) {
      check(options.direct === direct && options.owner.id === owner.id && options.owner.token === owner.token);
      check(devices.list().filter(device => device.id === owner.id).length === 1);
      profile?.verify();
    }
  }
  function verifyResponse() {
    if (!catalogs) return;
    catalogs.verifyApproval();
    verifyListing();
    check(source() === sources.home);
    if (!listed) check(isDeepStrictEqual(devices.authenticate(owner.token), phone));
  }
  verify();
  return { owner, direct, speech, busyText, devices, sources, database, workspace, verify, verifyResponse, profile, listedBot: listed?.bot, catalogs };
}

export class Resources {
  readonly #publishing = new Map<string, fs.Stats>();
  readonly #paths = new Map<string, fs.Stats>();

  create(path: string, text: string) {
    const fd = fs.openSync(path, "wx", 0o600);
    try {
      fs.writeFileSync(fd, text);
    } finally {
      try {
        this.remember(path, fs.fstatSync(fd));
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  remember(path: string, source?: fs.Stats) {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (source) {
      check(stat && identity(stat) === identity(source) && stat.nlink === 1 && stat.mode === source.mode);
      check(stat.size === source.size && stat.mtimeMs === source.mtimeMs);
    }
    if (stat) this.#paths.set(path, stat);
  }

  current(path: string) {
    const saved = this.#paths.get(path);
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !saved || identity(stat) !== identity(saved)) return false;
    if (fs.realpathSync.native(path) !== path || stat.mode !== saved.mode) return false;
    return saved.isDirectory() || (stat.ctimeMs === saved.ctimeMs && stat.size === saved.size);
  }

  stageRecording(part: string, file: string, bytes: Buffer) {
    const fd = fs.openSync(part, "wx", 0o600);
    let stat: fs.Stats;
    try {
      fs.writeFileSync(fd, bytes);
      stat = fs.fstatSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.remember(part, stat);
    this.#publishing.set(file, stat);
  }

  checkCacheFile(file: string) {
    const source = this.#publishing.get(file);
    if (source) {
      this.#publishing.delete(file);
      this.remember(file, source);
    }
    check(this.current(file));
  }

  checkCache(path: string) {
    check(this.current(path));
    const files = new Set(fs.readdirSync(path).map(name => join(path, name)));
    for (const file of files) this.checkCacheFile(file);
    for (const file of this.#paths.keys()) {
      if (dirname(file) === path && !files.has(file)) this.#paths.delete(file);
    }
  }

  discard(file: string) {
    if (this.current(file)) fs.unlinkSync(file);
    this.#paths.delete(file);
  }

  clear() {
    for (const [path, saved] of [...this.#paths].reverse()) {
      if (!this.current(path)) continue;
      if (saved.isDirectory()) {
        if (!fs.readdirSync(path).length) fs.rmdirSync(path);
      } else {
        fs.unlinkSync(path);
      }
    }
  }
}
