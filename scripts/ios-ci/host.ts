import { createHash } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { account, candidateCommand } from "./isolation.ts";
import { setTimeout } from "node:timers/promises";
import { output, start } from "./process.ts";
import type { Diagnostic, Session } from "./results.ts";
import type { Facts } from "./session.ts";
import type { Mode } from "./inventory.ts";

export const queueRevision = "c434342d1acd9c33dead1c36b1072d1459d9c2c8";
export const sessionLimitMs = 85 * 60_000;
export const postBuildLimitMs = 5 * 60_000;
const discoveryLimitMs = 150_000;
const queueHash = "1b719365847ab4155af8b91098aeaa81b4d6447d9aeb4600c9396819ee841c3e";
export const path = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export type Slot = {
  facts: Facts;
  prepared: string;
  mode: Mode;
  shard: string;
  root: string;
  scratch: string;
  app: string;
  sdk: string;
  runtime: string;
  developer: string;
  started: number;
  queued: number;
};

export function need(ok: unknown): asserts ok {
  if (!ok) throw new Error("Prerequisite unavailable");
}

export function hosted(env: NodeJS.ProcessEnv) {
  return env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.RUNNER_OS === "macOS" && env.RUNNER_ARCH === "ARM64" && process.platform === "darwin" &&
    process.arch === "arm64" && process.versions.node.startsWith("24.") &&
    !!env.GITHUB_WORKSPACE && readdirSync(env.GITHUB_WORKSPACE).length === 0 &&
    !!env.RUNNER_TEMP && process.cwd().startsWith(realpathSync(env.RUNNER_TEMP) + "/") &&
    !existsSync(".git") && !existsSync(".npmrc") && !env.GITHUB_TOKEN && !env.GH_TOKEN;
}

export function environment(developer: string) {
  return { PATH: path, DEVELOPER_DIR: developer, HOME: process.env.HOME, LANG: "en_US.UTF-8" };
}

export function queueEnvironment(root: string, developer: string) {
  return { ...environment(developer), PATH: join(root, "bin") + ":" + path, HOME: join(root, "home") };
}

export async function download(url: string, file: string, signal: AbortSignal) {
  await output(["/usr/bin/curl", "-fsS", "--retry", "2", "--max-time", "60", "-o", file, url], {
    cwd: "/", env: { PATH: path }, signal, timeout: 200_000,
  });
}

export async function snapshot(dir: string, sha: string, signal: AbortSignal) {
  need(/^[a-f0-9]{40}$/.test(sha));
  mkdirSync(dir);
  const file = join(dir, "source.tgz");
  await download("https://codeload.github.com/nervouna/alfred/tar.gz/" + sha, file, signal);
  const opts = { env: { PATH: path }, cwd: dir, signal, timeout: 90_000 };
  const listing = await output(["/usr/bin/tar", "-tvzf", file], opts);
  need(listing.split("\n").every(line => /^[-d]/.test(line)));
  await output(["/usr/bin/tar", "-xzf", file], opts);
  unlinkSync(file);
  const name = "alfred-" + sha;
  need(readdirSync(dir).join() === name);
  const root = join(dir, name);
  need(lstatSync(root).isDirectory());
  for (const item of [".git", "node_modules", "ios/build", "ios/Alfred.xcodeproj", "ios/Config/Signing.xcconfig"]) {
    need(!existsSync(join(root, item)));
  }
  return root;
}

export function prepareWorkspace(app: string, original: string) {
  need(!existsSync(join(app, "node_modules")));
  need(digest(app, "base") === original);
  const packageDir = join(app, "ios/AlfredKit");
  need(lstatSync(packageDir).isDirectory());
  const workspace = join(packageDir, ".swiftpm");
  const project = join(workspace, "xcode");
  for (const dir of [workspace, project]) {
    if (!existsSync(dir)) mkdirSync(dir);
    need(lstatSync(dir).isDirectory());
  }
  need(readdirSync(workspace).join() === "xcode" && readdirSync(project).length === 0);
  return { base: digest(app, "base"), source: digest(app, "source") };
}

const generated = new Set([
  "ios/Alfred/Alfred.entitlements", "ios/Alfred/Info.plist", "ios/AlfredMac/Info.plist",
  "ios/AlfredShare/AlfredShare.entitlements", "ios/AlfredShare/Info.plist",
]);

export function digest(dir: string, kind: "source" | "base" | "controller" | "generated"): string {
  const absolute = resolve(dir);
  const root = join(realpathSync(dirname(absolute)), basename(absolute));
  need(lstatSync(root).isDirectory());
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(256 * 1024);
  function hashFile(file: string, stat: fs.Stats) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      need(opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size);
      let remaining = stat.size;
      while (remaining > 0) {
        const length = Math.min(buffer.length, remaining);
        need(fs.readSync(fd, buffer, 0, length, null) === length);
        hash.update(buffer.subarray(0, length));
        remaining -= length;
      }
      need(fs.readSync(fd, buffer, 0, 1, null) === 0);
    } finally {
      fs.closeSync(fd);
    }
  }
  function visit(entry: string) {
    const full = join(root, entry);
    if (kind === "generated") need(realpathSync(full) === full);
    const stat = lstatSync(full);
    if (kind === "source" && (entry === "ios/build" || entry === "ios/Alfred.xcodeproj")) {
      need(stat.isDirectory());
      return;
    }
    if (kind === "source" && generated.has(entry)) {
      need(stat.isFile());
      return;
    }
    if (kind === "base" && entry === "node_modules") return;
    hash.update(entry + "\0");
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) visit(join(entry, name));
    } else if (stat.isSymbolicLink() && kind === "controller" && entry.startsWith("node_modules/")) {
      const target = realpathSync(full);
      need(target.startsWith(root + "/node_modules/"));
      hash.update(target);
    } else {
      need(stat.isFile());
      hash.update(String(stat.size) + "\0");
      hashFile(full, stat);
    }
  }
  if (kind === "generated") {
    for (const file of generated) visit(file);
    visit("ios/Alfred.xcodeproj/project.pbxproj");
    visit("ios/Alfred.xcodeproj/xcshareddata/xcschemes/Alfred.xcscheme");
  } else visit("");
  return hash.digest("hex");
}

export function verifyQueue(root: string, progress: Diagnostic) {
  progress.reason = "queue-integrity";
  const file = join(root, "simq");
  need(lstatSync(file).isFile());
  need(createHash("sha256").update(readFileSync(file)).digest("hex") === queueHash);
  chmodSync(file, 0o700);
  delete progress.reason;
  return file;
}

type Holder = { slot?: string; pid: number; session: string; udid: string };

function queueOwner() {
  return { slot: process.env.SIMQ_SLOT, pid: process.ppid, session: process.env.SIMQ_SESSION, udid: process.env.SIMQ_DEVICE };
}

export function verifyOwner(holder: Holder, progress: Diagnostic, owner = queueOwner()) {
  progress.reason = "slot";
  need(holder.pid > 1 && holder.pid === owner.pid && (holder.slot === "1" || holder.slot === "2") && holder.slot === owner.slot);
  progress.reason = "session";
  need(holder.session === owner.session);
  progress.reason = "device";
  need(holder.udid === owner.udid);
  delete progress.reason;
}

export function checkQueue(text: string, holder?: Holder, progress: Diagnostic = {}, partial = false) {
  const lines = text.replace(/\n$/, "").split("\n");
  progress.reason = "slot";
  need(lines.shift() === "slots (2):");
  if (holder) need(holder.slot === "1" || holder.slot === "2");
  for (const slot of ["1", "2"]) {
    const line = lines.shift();
    if (!holder || slot !== holder.slot) {
      need(line === `  slot ${slot}: free`);
      continue;
    }
    const prefix = `  slot ${slot}: pid ${holder.pid}, running since `;
    need(line && line.startsWith(prefix) && /^\d\d:\d\d:\d\d \(\d+(?:s|m|h\d\dm)\)$/.test(line.slice(prefix.length)));
    progress.reason = "session";
    need(lines.shift() === "    session: " + holder.session);
    progress.reason = "device";
    need(lines.shift() === `    device:  iPhone 18 Pro (${holder.udid})`);
    progress.reason = "slot";
    need(/^    cwd:     \S.*$/.test(lines.shift() ?? ""));
    need(/^    command: \S.*$/.test(lines.shift() ?? ""));
    need(/^    limit:   1h26m, \d+(?:s|m|h\d\dm) left$/.test(lines.shift() ?? ""));
  }
  need(lines.shift() === "waiting (0):");
  if (!partial) {
    progress.reason = "device";
    need(lines.shift() === "booted simulators no slot holds (0):");
  }
  progress.reason = "status";
  need(lines.length === 0);
  delete progress.reason;
}

const listTimeout = "simq: `xcrun simctl list devices -j` did not finish within 1m; CoreSimulator may be stuck\n";
type Observation = { exit: number; text: string; error: string };

export async function observeQueue(
  signal: AbortSignal, progress: Diagnostic, read: (timeoutMs: number) => Promise<Observation>, holder?: Holder, owner = queueOwner,
) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    progress.reason = "status";
    signal.throwIfAborted();
    if (holder) verifyOwner(holder, progress, owner());
    delete progress.statusExit;
    progress.reason = "status";
    const { exit, text, error } = await read(120_000);
    progress.statusExit = exit;
    signal.throwIfAborted();
    if (holder) verifyOwner(holder, progress, owner());
    progress.reason = exit === 124 ? "status-timeout" : "status";
    need(text.length < 65_536);
    if (exit === 125 && error === listTimeout) {
      checkQueue(text, holder, progress, true);
      progress.listTimeouts = (progress.listTimeouts ?? 0) + 1;
      progress.reason = "list-timeout";
      continue;
    }
    need(exit === 0 && !error);
    checkQueue(text, holder, progress);
    delete progress.statusExit;
    return;
  }
  throw new Error("Simulator listing timed out");
}

export async function status(root: string, developer: string, signal: AbortSignal, progress: Diagnostic, holder?: Holder) {
  await observeQueue(signal, progress, async timeout => {
    const file = verifyQueue(root, progress);
    progress.reason = "status";
    let text = "";
    let error = "";
    const child = start([file, "status"], {
      env: queueEnvironment(root, developer), cwd: root, signal, timeout,
      output(chunk) { if (text.length < 65_536) text += chunk; },
      error(chunk) { if (error.length < 1024) error += chunk; },
    });
    const exit = await child.finished;
    return { exit, text, error };
  }, holder);
}

interface Runtime {
  identifier: string;
  isAvailable: boolean;
  version: string;
  supportedDeviceTypes?: { name: string; identifier: string }[];
}
interface Device {
  name: string;
  udid: string;
  isAvailable: boolean;
  state: string;
  dataPath: string;
  deviceTypeIdentifier?: string;
}
interface Listing { runtimes: Runtime[]; devices: Record<string, Device[]> }

const phoneName = "iPhone 18 Pro";

function supportsPhone(runtime: Runtime, phones: Device[], multiple: boolean) {
  if (runtime.supportedDeviceTypes === undefined) {
    need(!multiple && phones.every(phone => phone.deviceTypeIdentifier === undefined));
    return true;
  }
  const supported = runtime.supportedDeviceTypes;
  need(supported.length > 0);
  for (const type of supported) {
    need(typeof type.name === "string" && type.name.length > 0);
    need(typeof type.identifier === "string" && type.identifier.length > 0);
  }
  const types = supported.filter(type => type.name === phoneName);
  if (!types.length) {
    need(!phones.length);
    return false;
  }
  need(types.length === 1);
  const type = types[0]!.identifier;
  need(supported.filter(row => row.identifier === type).length === 1);
  need(phones.every(phone => phone.deviceTypeIdentifier === type));
  return true;
}

function matchDevice(data: Listing, sdk: string, state: "Booted" | "Shutdown", progress: Diagnostic) {
  const matches = data.runtimes.filter(row => row.isAvailable === true && row.identifier.includes(".iOS-") && row.version === sdk);
  if (!matches.length) return;
  progress.reason = "runtime";
  need(new Set(matches.map(row => row.identifier)).size === matches.length);
  let selected: { runtime: string; phones: Device[] } | undefined;
  for (const runtime of matches) {
    const devices = data.devices[runtime.identifier] ?? [];
    const phones = devices.filter(row => row.isAvailable === true && row.name === phoneName);
    if (!supportsPhone(runtime, phones, matches.length > 1)) continue;
    need(!selected);
    selected = { runtime: runtime.identifier, phones };
  }
  progress.reason = "simulator";
  if (!selected?.phones.length) return;
  const { phones, runtime } = selected;
  need(phones.length === 1);
  const phone = phones[0]!;
  need(phone.state === state && /^[A-F0-9-]{36}$/i.test(phone.udid));
  need(phone.dataPath === join(account.home, "Library/Developer/CoreSimulator/Devices", phone.udid, "data"));
  delete progress.reason;
  return { udid: phone.udid, runtime };
}

export async function waitForDevice<T extends { sdk: string }>(
  targets: T[], state: "Booted" | "Shutdown", signal: AbortSignal,
  list: () => Promise<Listing>, progress: Diagnostic = {}, interval = 2000,
) {
  for (;;) {
    signal.throwIfAborted();
    progress.reason = "runtime";
    const data = await list();
    signal.throwIfAborted();
    for (const target of targets) {
      const match = matchDevice(data, target.sdk, state, progress);
      if (match) return { ...target, ...match };
    }
    need(state === "Shutdown");
    await setTimeout(interval, undefined, { signal });
  }
}

function listCommand(developer: string) {
  return candidateCommand(developer, ["/usr/bin/xcrun", "simctl", "list", "-j"]);
}

async function listDevices(developer: string, signal: AbortSignal, read = output): Promise<Listing> {
  const opts = { cwd: "/", env: environment(developer), signal, timeout: 120_000 };
  const data = JSON.parse(await read(listCommand(developer), opts));
  signal.throwIfAborted();
  return data;
}

export async function device(developer: string, sdk: string, state: "Booted" | "Shutdown", signal: AbortSignal, progress?: Diagnostic) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(discoveryLimitMs)]);
  return waitForDevice([{ sdk }], state, deadline, () => listDevices(developer, deadline), progress);
}

export async function verifyPostBuild(
  target: Pick<Slot, "developer" | "sdk" | "runtime" | "started">, holder: Holder, session: Session, signal: AbortSignal,
  read = output, owner = queueOwner,
) {
  need(session.generateExit === 0 && session.buildExit === 0 && !session.postBuild);
  session.phase = "post-build";
  const before = Date.now();
  const timeout = Math.min(postBuildLimitMs, target.started + sessionLimitMs - before);
  session.postBuild = { elapsedMs: 0, verified: false };
  try {
    signal.throwIfAborted();
    need(timeout > 0);
    verifyOwner(holder, session, owner());
    const found = await waitForDevice([{ sdk: target.sdk }], "Booted", signal, async () => {
      session.reason = "post-build-read";
      const text = await read(listCommand(target.developer), { cwd: "/", env: environment(target.developer), signal, timeout });
      const data = JSON.parse(text);
      session.reason = "runtime";
      return data;
    }, session);
    verifyOwner(holder, session, owner());
    session.reason = "device";
    need(found.udid === holder.udid && found.runtime === target.runtime);
    delete session.reason;
  } finally {
    session.postBuild.elapsedMs = Date.now() - before;
    if (signal.aborted) session.reason = "post-build-cancelled";
    else if (session.postBuild.elapsedMs >= timeout) session.reason = "post-build-timeout";
  }
  need(!session.reason && session.postBuild.elapsedMs > 0);
  session.postBuild.verified = true;
}

export async function toolchain(
  signal: AbortSignal, progress: Diagnostic, installed = readdirSync("/Applications"), read = output, interval = 2000,
) {
  const names = installed.filter(name => /^Xcode_27\.\d+(?:\.\d+)?\.app$/.test(name)).sort().reverse();
  const preferred = "Xcode_27.2.app";
  const targets: { developer: string; xcode: string; sdk: string }[] = [];
  for (const name of new Set([preferred, ...names])) {
    signal.throwIfAborted();
    if (!names.includes(name)) continue;
    const developer = "/Applications/" + name + "/Contents/Developer";
    const opts = { cwd: "/", env: environment(developer), signal, timeout: 90_000 };
    try {
      const version = await read(["/usr/bin/xcodebuild", "-version"], opts);
      signal.throwIfAborted();
      const xcode = /^Xcode (27\.\d+(?:\.\d+)?)\s/.exec(version)?.[1];
      const sdk = await read(["/usr/bin/xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"], opts);
      need(xcode && /^27\.\d+$/.test(sdk));
      if (targets.some(target => target.sdk === sdk)) continue;
      const target = { developer, xcode, sdk };
      if (sdk === "27.2") targets.unshift(target);
      else targets.push(target);
    } catch {
      signal.throwIfAborted();
    }
  }
  const first = targets[0];
  need(first);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(discoveryLimitMs)]);
  const list = () => listDevices(first.developer, deadline, read);
  const selected = await waitForDevice(targets, "Shutdown", deadline, list, progress, interval);
  if (selected.developer !== first.developer) {
    progress.reason = "runtime";
    const data = await listDevices(selected.developer, deadline, read);
    const confirmed = matchDevice(data, selected.sdk, "Shutdown", progress);
    progress.reason = "device";
    need(confirmed && confirmed.udid === selected.udid && confirmed.runtime === selected.runtime);
    delete progress.reason;
  }
  return selected;
}
