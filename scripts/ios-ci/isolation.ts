import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { output, start } from "./process.ts";
import type { Diagnostic } from "./results.ts";

export const account = { name: "alfredtest", uid: 617, home: "/Users/alfredtest" };
const tools = "/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const service = "user/" + account.uid;

function system(signal: AbortSignal) {
  return { cwd: "/", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" }, signal, timeout: 90_000 };
}

function requireBoundary(condition: unknown): asserts condition {
  if (!condition) throw new Error("Unverified test account");
}

type Directory = { uid: number; ino: number; mode: number };

export function boundaryProof(proof: { owner: number; executor: number; denied: boolean; protected: Directory[] }) {
  const { owner, executor, denied } = proof;
  requireBoundary(owner > 0 && executor === account.uid && owner !== executor && denied === true && proof.protected.length);
  for (const item of proof.protected) {
    requireBoundary(item.uid === owner && (item.mode & 0o170777) === 0o040700 && item.ino > 0);
  }
  return [owner, executor, ...proof.protected.map(item => item.ino)].join("-");
}

export function candidateCommand(developer: string, command: string[]) {
  return [
    "/usr/bin/sudo", "-n", "/bin/launchctl", "asuser", String(account.uid), "/usr/bin/sudo", "-n", "-u", account.name,
    "/usr/bin/env", "-i", "USER=" + account.name, "HOME=" + account.home, "PATH=" + tools,
    "LANG=en_US.UTF-8", "DEVELOPER_DIR=" + developer, ...command,
  ];
}

export function invocation(developer: string, app: string, command: string[], extra: Record<string, string>) {
  const pairing = extra.TEST_RUNNER_ALFRED_PAIRING;
  requireBoundary(!pairing || command[1] === "test-without-building");
  const push = extra.TEST_RUNNER_ALFRED_PUSH_DIR;
  const profile = extra.TEST_RUNNER_ALFRED_UI_PROFILE;
  requireBoundary(profile === undefined || (profile === "openai" && pairing));
  const script = [
    'test "$(/usr/bin/id -u)" = "$1"', 'cd "$2"', 'shift 2',
    pairing ? 'IFS= read -r TEST_RUNNER_ALFRED_PAIRING && export TEST_RUNNER_ALFRED_PAIRING || exit 1' : "",
    push ? 'export TEST_RUNNER_ALFRED_PUSH_DIR="$1"; shift' : "",
    profile ? "export TEST_RUNNER_ALFRED_UI_PROFILE=openai" : "",
    'exec "$@"',
  ].join("\n");
  const args = ["/bin/sh", "-ec", script, "execute", String(account.uid), app];
  if (push) args.push(push);
  const argv = candidateCommand(developer, [...args, ...command]);
  return { argv, input: pairing ? pairing + "\n" : undefined };
}

function directories(root: string) {
  return [root, process.cwd(), realpathSync(process.env.RUNNER_TEMP!), join(root, "home")];
}

async function denied(signal: AbortSignal) {
  const opts = system(signal);
  const groups = await output(["/usr/bin/id", "-Gn", account.name], opts);
  if (groups.split(" ").includes("admin")) return false;
  const policy = ["/usr/bin/sudo", "-n", "-l", "-U", account.name];
  let text = "";
  function capture(chunk: string) {
    text += chunk;
  }
  const code = await start(policy, { ...opts, output: capture, error: capture }).finished;
  if (![0, 1].includes(code) || !/(not allowed|may not run|not in the sudoers)/i.test(text)) return false;
  return await start([...policy, "/usr/bin/true"], opts).finished === 1;
}

export async function verifyBoundary(root: string, signal: AbortSignal, progress: Diagnostic = {}, expected?: string) {
  const opts = system(signal);
  progress.reason = "executor";
  const paths = directories(root);
  const launch = candidateCommand("", ["/bin/sh", "-ec",
    'for path do test ! -r "$path" && test ! -w "$path" && test ! -x "$path" || exit 1; done; /usr/bin/id -u',
    "verify", ...paths,
  ]);
  const executor = Number(await output(launch, opts));
  progress.reason = "policy";
  const restricted = await denied(signal);
  requireBoundary(restricted);
  progress.reason = "boundary";
  const proof = boundaryProof({
    owner: process.getuid!(), executor, denied: restricted, protected: paths.map(path => lstatSync(path)),
  });
  if (expected !== undefined) requireBoundary(proof === expected);
  delete progress.reason;
  return proof;
}

export async function prepareBoundary(root: string, signal: AbortSignal, progress: Diagnostic) {
  progress.reason = "account";
  const opts = system(signal);
  const { name, uid, home } = account;
  requireBoundary(!existsSync(home));
  for (const id of [name, String(uid)]) {
    requireBoundary(await start(["/usr/bin/id", id], opts).finished === 1);
  }
  const fields = {
    UniqueID: String(uid), PrimaryGroupID: "20", NFSHomeDirectory: home, UserShell: "/usr/bin/false",
  };
  for (const [key, value] of Object.entries(fields)) {
    await output(["/usr/bin/sudo", "-n", "/usr/bin/dscl", ".", "-create", "/Users/" + name, key, value], opts);
  }
  await output(["/usr/bin/sudo", "-n", "/usr/bin/install", "-d", "-m", "700", "-o", name, "-g", "staff", home], opts);
  const launch = ["/usr/bin/sudo", "-n", "/bin/launchctl"];
  if (await start([...launch, "print", service], opts).finished !== 0) {
    await output([...launch, "bootstrap", service], opts);
  }
  requireBoundary(await start([...launch, "print", service], opts).finished === 0);
  mkdirSync(join(root, "home"), { mode: 0o700 });
  for (const dir of directories(root)) {
    requireBoundary(lstatSync(dir).uid === process.getuid!());
    chmodSync(dir, 0o700);
  }
  const proof = await verifyBoundary(root, signal, progress);
  const bin = join(root, "bin");
  mkdirSync(bin, { mode: 0o700 });
  const argv = candidateCommand("$DEVELOPER_DIR", ["/usr/bin/xcrun"]);
  const wrapper = ["#!/bin/sh", "cd / || exit 1", "exec " + argv.join(" ") + ' "$@"', ""].join("\n");
  writeFileSync(join(bin, "xcrun"), wrapper, { mode: 0o700, flag: "wx" });
  return proof;
}

export async function handOff(dir: string, signal: AbortSignal) {
  await output(["/usr/bin/sudo", "-n", "/usr/sbin/chown", "-R", account.name, dir], system(signal));
  requireBoundary(lstatSync(dir).uid === account.uid);
}

export async function cleanScratch(dir: string) {
  const opts = system(AbortSignal.timeout(60_000));
  requireBoundary(/^\/private\/tmp\/ios-[\w-]+\/(?:candidate|test-[\w-]+)$/.test(dir));
  requireBoundary(lstatSync(dir).isDirectory());
  await output(candidateCommand("", ["/usr/bin/find", dir, "-mindepth", "1", "-delete"]), opts);
}
