// The runner's configuration file: the pairing JSON as `pair --computer --json`
// printed it, the directory jobs work in, and optional limits. A problem is named
// by its field and never quotes a value, so no message can carry the token.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_OUTAGE_QUEUE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_BACKOFF_CEILING_MS = 60_000;

export interface RunnerConfig {
  /** Alfred's workbench origin, `https:` (or `http:` on a loopback host). */
  server: string;
  accessClientId: string;
  accessClientSecret: string;
  deviceId: string;
  deviceToken: string;
  /** The directory job working directories resolve inside, as given. */
  workRoot: string;
  /** The most output bytes queued across all jobs while results cannot be posted. */
  outageQueueBytes: number;
  backoffCeilingMs: number;
  /** Run jobs under profiles the executor does not enforce. For local tests only: false unless the file says true. */
  unenforcedProfiles: boolean;
  /** What runs a job: a process group of the runner (enforces no profile), a systemd unit per job (Linux) or a container per job (Mac; docs/computers.md). */
  executor: "process-group" | "systemd" | "container";
  /** Folders of the machine mounted read-only into every container job, at `/mnt/<name>`; the owner's to write, none by default. Only with the container executor. */
  folders: FolderConfig[];
}

export interface FolderConfig {
  /** 1 to 32 of `[a-z0-9-]`, unique; the mount point is `/mnt/<name>`. */
  name: string;
  /** The folder's real path, symlinks resolved: what is mounted. */
  path: string;
}

/** Where the machine's own places are, for the folders a container job may never see. */
export interface ConfigPlaces {
  /** The owner's home directory; `os.homedir()` when omitted. */
  home?: string;
  /** The directory the runner's program is installed in (the parent of `runner/`); the parent of this module's directory when omitted. */
  installDir?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

type Obj = Record<string, unknown>;

function fail(message: string): never {
  throw new ConfigError(message);
}

function object(value: unknown, where: string, keys: string[]): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${where} must be an object`);
  const obj = value as Obj;
  for (const key of Object.keys(obj)) if (!keys.includes(key)) fail(`${where} has an unknown key ${JSON.stringify(key.slice(0, 40))}`);
  return obj;
}

function serverOrigin(value: unknown): string {
  if (typeof value !== "string") fail("pairing.server must be a string");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail("pairing.server is not a URL");
  }
  if (url.origin !== value) fail("pairing.server must be an origin with no path, query or trailing slash");
  if (url.protocol === "https:") return value;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return value;
  return fail("pairing.server must be https:, or http: on a loopback host (127.0.0.1, ::1, localhost)");
}

function limit(value: unknown, name: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) fail(`${name} must be an integer from 1 to ${max}`);
  return value;
}

const FOLDER_NAME = /^[a-z0-9-]{1,32}$/;

// The system's own resolution (`.native`), which also gives a path the letter case it is stored with: on a case-insensitive
// volume `home/library` and `home/Library` are the same directory, and the checks below compare spellings.
function realOrResolved(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

/** Where macOS mounts its volumes a second time: the directories under `/` can be reached through here by another spelling that `realpath` keeps. */
const VOLUME_ALIASES = "/System/Volumes";

/** The directory's device and inode, the same whatever path it was reached by; undefined when there is none. */
function identity(dir: string): string | undefined {
  const stat = fs.statSync(dir, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? undefined : `${stat.dev}:${stat.ino}`;
}

/** `target` is `root` or lies inside it, by its path or by being, or being below, the same directory under another path. */
function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return true;
  const wanted = identity(root);
  if (wanted === undefined) return false;
  for (let dir = target; ; dir = path.dirname(dir)) {
    if (identity(dir) === wanted) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

/** The folders the owner wrote, checked; each path is replaced by its real path. */
function folderList(value: unknown, file: string, places: ConfigPlaces): FolderConfig[] {
  if (!Array.isArray(value)) return fail("folders must be a list");
  const home = realOrResolved(places.home ?? os.homedir());
  // Either may itself be a symlink: the directory it leads to is the one to keep out.
  const sshDir = realOrResolved(path.join(home, ".ssh"));
  const libraryDir = realOrResolved(path.join(home, "Library"));
  const configDir = realOrResolved(path.dirname(path.resolve(file)));
  // The file may be a symlink too: what it leads to holds the token.
  const configFileDir = path.dirname(realOrResolved(file));
  const installDir = realOrResolved(places.installDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const names = new Set<string>();
  return value.map((item, i) => {
    const where = `folders[${i}]`;
    const entry = object(item, where, ["name", "path"]);
    if (typeof entry.name !== "string" || !FOLDER_NAME.test(entry.name)) fail(`${where}.name must be 1 to 32 of a-z, 0-9 and -`);
    if (names.has(entry.name)) fail(`${where}.name is used twice`);
    names.add(entry.name);
    if (typeof entry.path !== "string" || !path.isAbsolute(entry.path)) fail(`${where}.path must be an absolute path`);
    let real: string;
    try {
      real = fs.realpathSync.native(entry.path);
      if (!fs.statSync(real).isDirectory()) fail(`${where}.path must be a directory`);
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      return fail(`${where}.path does not exist`);
    }
    // The mount option is a comma-separated list: a path with a comma or a control character cannot be written in it.
    if (/[,\u0000-\u001f\u007f]/.test(real)) fail(`${where}.path has a comma or a control character, which a mount cannot carry`);
    // Never mounted: the home directory and everything that holds it, the keys, the library and the runner's own files (and what is inside or holds them).
    const refused =
      isWithin(real, home) ||
      isWithin(VOLUME_ALIASES, real) ||
      isWithin(real, VOLUME_ALIASES) ||
      [path.join(home, ".ssh"), path.join(home, "Library"), sshDir, libraryDir, configDir, configFileDir, installDir].some((dir) => isWithin(dir, real) || isWithin(real, dir));
    if (refused) fail(`${where}.path is a place no folder may be mounted from (the home directory or what holds it, ~/.ssh, ~/Library, the runner's own files, /System/Volumes)`);
    return { name: entry.name, path: real };
  });
}

/** Reads and checks the file; throws `ConfigError` naming what is wrong. `platform` is the machine's, for the settings only one system can honour; `places` is where its home and install directories are. */
export function loadConfig(file: string, platform: NodeJS.Platform = process.platform, places: ConfigPlaces = {}): RunnerConfig {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return fail(`config file ${file} is missing or cannot be read`);
  }
  if (!stat.isFile()) fail(`config file ${file} is not a file`);
  // As ssh refuses a key others can read: the file holds a token.
  if ((process.platform === "linux" || process.platform === "darwin") && (stat.mode & 0o077) !== 0) {
    fail(`config file ${file} is readable by group or others (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")}); run chmod 600 on it`);
  }
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // The parser's own message quotes the text around the error, which here may be a token.
    return fail(`config file ${file} is not valid JSON`);
  }

  const top = object(json, "the config", ["pairing", "workRoot", "outageQueueBytes", "backoffCeilingMs", "unenforcedProfiles", "executor", "folders"]);
  const pairing = object(top.pairing, "pairing", ["version", "server", "access", "device"]);
  if (pairing.version !== 1) fail("pairing.version must be 1");
  const server = serverOrigin(pairing.server);
  const access = object(pairing.access, "pairing.access", ["clientId", "clientSecret"]);
  if (typeof access.clientId !== "string" || !/^[A-Za-z0-9_-]+\.access$/.test(access.clientId)) fail("pairing.access.clientId must be a Cloudflare Access client id ending in .access");
  if (typeof access.clientSecret !== "string" || access.clientSecret.length < 1 || access.clientSecret.length > 256) fail("pairing.access.clientSecret must be a string of 1 to 256 characters");
  const device = object(pairing.device, "pairing.device", ["id", "token"]);
  if (typeof device.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(device.id)) fail("pairing.device.id must be an id");
  if (typeof device.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(device.token)) fail("pairing.device.token must be 43 characters of base64url");

  const workRoot = top.workRoot;
  if (typeof workRoot !== "string" || !path.isAbsolute(workRoot)) fail("workRoot must be an absolute path");
  try {
    if (!fs.statSync(workRoot).isDirectory()) fail("workRoot must be a directory");
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    fail("workRoot does not exist");
  }

  if (top.unenforcedProfiles !== undefined && typeof top.unenforcedProfiles !== "boolean") fail("unenforcedProfiles must be true or false");

  if (top.executor !== undefined && top.executor !== "process-group" && top.executor !== "systemd" && top.executor !== "container") fail('executor must be "process-group", "systemd" or "container"');
  const executor = top.executor ?? "process-group";
  if (executor === "systemd") {
    if (platform !== "linux") fail('executor "systemd" needs Linux');
    if (top.unenforcedProfiles === true) fail('executor "systemd" cannot be combined with unenforcedProfiles');
  }
  if (executor === "container") {
    if (platform !== "darwin") fail('executor "container" needs macOS');
    if (top.unenforcedProfiles === true) fail('executor "container" cannot be combined with unenforcedProfiles');
  }
  if (top.folders !== undefined && executor !== "container") fail('folders needs executor "container"');
  const folders = top.folders === undefined ? [] : folderList(top.folders, file, places);

  return {
    server,
    accessClientId: access.clientId,
    accessClientSecret: access.clientSecret,
    deviceId: device.id,
    deviceToken: device.token,
    workRoot,
    outageQueueBytes: limit(top.outageQueueBytes, "outageQueueBytes", DEFAULT_OUTAGE_QUEUE_BYTES, 1024 ** 3),
    backoffCeilingMs: limit(top.backoffCeilingMs, "backoffCeilingMs", DEFAULT_BACKOFF_CEILING_MS, 3_600_000),
    unenforcedProfiles: top.unenforcedProfiles === true,
    executor,
    folders,
  };
}
