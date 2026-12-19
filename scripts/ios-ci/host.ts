import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { account, candidateCommand } from "./isolation.ts";
import { setTimeout } from "node:timers/promises";
import { output } from "./process.ts";
import type { Diagnostic } from "./results.ts";
import type { Facts } from "./session.ts";
import type { Mode } from "./inventory.ts";

export const queueRevision = "c434342d1acd9c33dead1c36b1072d1459d9c2c8";
export const sessionLimitMs = 85 * 60_000;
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
      hash.update(readFileSync(full));
    }
  }
  if (kind === "generated") {
    for (const file of generated) visit(file);
    visit("ios/Alfred.xcodeproj/project.pbxproj");
    visit("ios/Alfred.xcodeproj/xcshareddata/xcschemes/Alfred.xcscheme");
  } else visit("");
  return hash.digest("hex");
}

export function verifyQueue(root: string) {
  const file = join(root, "simq");
  need(lstatSync(file).isFile());
  need(createHash("sha256").update(readFileSync(file)).digest("hex") === queueHash);
  chmodSync(file, 0o700);
  return file;
}

export async function status(root: string, developer: string, signal: AbortSignal, facts?: Facts) {
  const text = await output([verifyQueue(root), "status"], {
    env: queueEnvironment(root, developer), cwd: root, signal, timeout: 70_000,
  });
  if (!facts) return checkQueue(text);
  need(process.env.SIMQ_DEVICE === facts.udid && process.env.SIMQ_SESSION === facts.session);
  checkQueue(text, { slot: process.env.SIMQ_SLOT, pid: process.ppid, session: facts.session, udid: facts.udid });
}

export function checkQueue(text: string, holder?: { slot?: string; pid: number; session: string; udid: string }) {
  const lines = text.split("\n").map(line => line.trim());
  need(lines.includes("slots (2):") && lines.includes("waiting (0):") && lines.includes("booted simulators no slot holds (0):"));
  if (!holder) {
    need(lines.includes("slot 1: free") && lines.includes("slot 2: free"));
    return;
  }
  const { slot, pid, session, udid } = holder;
  need(slot === "1" || slot === "2");
  need(lines.includes(slot === "1" ? "slot 2: free" : "slot 1: free"));
  need(lines.some(line => line.startsWith(`slot ${slot}: pid ${pid}, running since `)));
  need(lines.includes("session: " + session) && lines.includes(`device:  iPhone 18 Pro (${udid})`));
}

interface Runtime { identifier: string; isAvailable: boolean; version: string }
interface Device { name: string; udid: string; isAvailable: boolean; state: string; dataPath: string }

export async function waitForDevice(
  sdk: string, state: "Booted" | "Shutdown", signal: AbortSignal,
  list: () => Promise<{ runtimes: Runtime[]; devices: Record<string, Device[]> }>,
  progress: Diagnostic = {}, interval = 2000,
) {
  for (;;) {
    signal.throwIfAborted();
    progress.reason = "runtime";
    const data = await list();
    signal.throwIfAborted();
    const runtime = data.runtimes.find(row => row.isAvailable && row.identifier.includes(".iOS-") && row.version === sdk);
    if (runtime) progress.reason = "simulator";
    const devices = runtime ? data.devices[runtime.identifier] : undefined;
    const phones = devices?.filter(row => row.isAvailable && row.name === "iPhone 18 Pro") ?? [];
    if (phones.length === 1) {
      const phone = phones[0]!;
      need(phone.state === state && /^[A-F0-9-]{36}$/i.test(phone.udid));
      need(phone.dataPath === join(account.home, "Library/Developer/CoreSimulator/Devices", phone.udid, "data"));
      delete progress.reason;
      return phone.udid;
    }
    need(state === "Shutdown" && phones.length === 0);
    await setTimeout(interval, undefined, { signal });
  }
}

export async function device(developer: string, sdk: string, state: "Booted" | "Shutdown", signal: AbortSignal, progress?: Diagnostic) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(150_000)]);
  const opts = { cwd: "/", env: environment(developer), signal: deadline, timeout: 120_000 };
  const argv = candidateCommand(developer, ["/usr/bin/xcrun", "simctl", "list", "-j"]);
  return waitForDevice(sdk, state, deadline, async () => JSON.parse(await output(argv, opts)), progress);
}

export async function toolchain(signal: AbortSignal, progress: Diagnostic) {
  const names = readdirSync("/Applications").filter(name => /^Xcode_27\.\d+(?:\.\d+)?\.app$/.test(name)).sort().reverse();
  const preferred = "Xcode_27.2.app";
  const attempted = new Set<string>();
  for (const name of new Set([preferred, ...names])) {
    if (!names.includes(name)) continue;
    const developer = "/Applications/" + name + "/Contents/Developer";
    const opts = { cwd: "/", env: environment(developer), signal, timeout: 90_000 };
    try {
      const version = await output(["/usr/bin/xcodebuild", "-version"], opts);
      const xcode = /^Xcode (27\.\d+(?:\.\d+)?)\s/.exec(version)?.[1];
      const sdk = await output(["/usr/bin/xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"], opts);
      need(xcode && /^27\.\d+$/.test(sdk));
      if (attempted.has(sdk)) continue;
      attempted.add(sdk);
      return { developer, xcode, sdk, udid: await device(developer, sdk, "Shutdown", signal, progress) };
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error("Missing Xcode or simulator");
}
