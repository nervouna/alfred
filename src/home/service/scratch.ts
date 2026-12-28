import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { STATE_DIR, WORKSPACE_DIR } from "../../store.ts";
import { DeviceStore } from "../../workbench/devices.ts";

export interface Scratch {
  directory: string;
  state: string;
  transport: string;
  mode: "create" | "resume";
  binding: string;
  owner: { id: string; token: string };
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
const allowed = ["devices", "workspace", ...files, "engines", "feed.sqlite"];
const environment = new Set(["HOME", "TMPDIR", "ALFRED_STATE_DIR", "ALFRED_WORKSPACE", "ALFRED_WORKBENCH_STATE"]);

export function provision({ directory, state, transport, mode, binding, owner }: Scratch) {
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
  if (mode === "create") {
    check(entries.length === 2);
    for (const name of files) fs.closeSync(fs.openSync(join(directory, name), "wx", 0o600));
    fs.mkdirSync(engines, { mode: 0o700 });
  } else {
    for (const name of entries) {
      if (allowed.includes(name)) continue;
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
    return JSON.stringify([binding, directory, roots[0], tokenSha256, privatePath(engines, true), ...stamp]);
  }
  const sources = { owner: phone.id, home: source(), store: "voice" };
  if (mode === "resume") verifyBinding(database, sources);
  function verify() {
    paths.forEach((path, i) => check(privatePath(path, true) === roots[i]));
    privatePath(workspace, true);
    privatePath(devicesDir, true);
    privatePath(devices.file, false);
    check(source() === sources.home);
    const current = devices.authenticate(owner.token);
    check(current && current.id === owner.id && !current.role && !current.push);
  }
  return { devices, sources, database, workspace, verify };
}

export class Resources {
  readonly #paths = new Map<string, fs.Stats>();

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
