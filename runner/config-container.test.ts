// The container executor's configuration: the executor key and the folders the owner mounts into every job.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { ConfigError, loadConfig } from "./config.ts";

const places = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-folders-")));
const configDir = path.join(places, "config");
after(() => fs.rmSync(places, { recursive: true, force: true }));

const home = path.join(places, "home");
const installDir = path.join(places, "install");
for (const sub of ["config", "home/.ssh/keys", "home/Library/Caches", "home/Projects/notes", "home/Projects/more", "install/runner", "config/sub", "data", "with,comma"]) {
  fs.mkdirSync(path.join(places, sub), { recursive: true });
}
fs.writeFileSync(path.join(places, "a-file"), "x");
fs.symlinkSync(path.join(home, ".ssh"), path.join(places, "link-to-ssh"));
fs.symlinkSync(path.join(home, "Library"), path.join(places, "link-to-library"));
fs.symlinkSync(path.join(places, "data"), path.join(places, "link-to-data"));

const TOKEN = "Zk3_aQ9-xT0pL7vB2mN5cR8dF1gH4jK6sW3yE9uI0oA";
const workRoot = path.join(places, "work");
fs.mkdirSync(workRoot);

function containerConfig(over: Record<string, unknown> = {}): Record<string, unknown> {
  const pairing = { version: 1, server: "https://alfred.example.com", access: { clientId: "abc123.access", clientSecret: "secret" }, device: { id: "x7k2p9", token: TOKEN } };
  return { pairing, workRoot, executor: "container", ...over };
}

let n = 0;
function write(content: unknown): string {
  const file = path.join(configDir, `config-${n++}.json`);
  fs.writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

const load = (content: unknown, platform: NodeJS.Platform = "darwin") => loadConfig(write(content), platform, { home, installDir });

function refusal(content: unknown, platform: NodeJS.Platform = "darwin"): string {
  try {
    load(content, platform);
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    assert.ok(!err.message.includes(TOKEN) && !err.message.includes(places), "the message quotes neither the token nor a path");
    return err.message;
  }
  return assert.fail("the config was accepted");
}

const folderError = (folders: unknown) => refusal(containerConfig({ folders }));

test("executor container needs macOS, cannot be combined with unenforcedProfiles, and has no folders by default", () => {
  const config = load(containerConfig());
  assert.equal(config.executor, "container");
  assert.deepEqual(config.folders, []);
  for (const platform of ["linux", "win32"] as const) assert.match(refusal(containerConfig(), platform), /needs macOS/);
  assert.match(refusal(containerConfig({ unenforcedProfiles: true })), /unenforcedProfiles/);
  assert.deepEqual(load({ ...containerConfig(), executor: undefined }, "linux").folders, []);
});

test("folders is refused with any other executor", () => {
  const folders = [{ name: "data", path: path.join(places, "data") }];
  for (const executor of [undefined, "process-group", "systemd"]) {
    assert.match(refusal({ ...containerConfig({ folders }), executor }, "linux"), /folders needs executor "container"/, String(executor));
  }
});

test("a folder's name and path are checked, and the path that is kept is the real one", () => {
  const data = path.join(places, "data");
  assert.deepEqual(load(containerConfig({ folders: [{ name: "data", path: data }, { name: "n-1", path: path.join(places, "link-to-data") }] })).folders, [
    { name: "data", path: data },
    { name: "n-1", path: data },
  ]);
  assert.equal(load(containerConfig({ folders: [{ name: "a".repeat(32), path: path.join(home, "Projects", "notes") }] })).folders.length, 1);
  assert.deepEqual(load(containerConfig({ folders: [] })).folders, []);
  for (const name of ["", "a".repeat(33), "Upper", "under_score", "dot.dot", "../x", 7]) assert.match(folderError([{ name, path: data }]), /folders\[0\]\.name/, String(name));
  assert.match(folderError([{ name: "a", path: data }, { name: "a", path: data }]), /folders\[1\]\.name is used twice/);
  assert.match(folderError([{ name: "a", path: "relative/dir" }]), /absolute/);
  assert.match(folderError([{ name: "a", path: path.join(places, "absent") }]), /does not exist/);
  assert.match(folderError([{ name: "a", path: path.join(places, "a-file") }]), /must be a directory/);
  assert.match(folderError([{ name: "a", path: path.join(places, "with,comma") }]), /comma/);
  assert.match(folderError([{ name: "a", path: data, mode: "rw" }]), /unknown key/);
  assert.match(folderError({}), /folders must be a list/);
  assert.match(folderError(["data"]), /folders\[0\] must be an object/);
});

test("the root, the home directory and what holds it, ~/.ssh, ~/Library and the runner's own files are refused, a symlink to one too", () => {
  const refused = [
    "/",
    path.dirname(places),
    places,
    home,
    path.join(home, ".ssh"),
    path.join(home, ".ssh", "keys"),
    path.join(home, "Library"),
    path.join(home, "Library", "Caches"),
    installDir,
    path.join(installDir, "runner"),
    configDir,
    path.join(places, "link-to-ssh"),
    path.join(places, "link-to-library"),
  ];
  for (const target of refused) assert.match(folderError([{ name: "x", path: target }]), /no folder may be mounted from/, target);
  // Where the volume ignores letter case, `library` is `Library`: the same directory is refused whatever it is spelled.
  const lowered = path.join(home, "library", "Caches");
  assert.match(folderError([{ name: "x", path: lowered }]), fs.existsSync(lowered) ? /no folder may be mounted from/ : /does not exist/);
  assert.match(folderError([{ name: "x", path: path.join(configDir, "sub") }]), /no folder may be mounted from/);
  // What lies next to them is fine.
  assert.equal(load(containerConfig({ folders: [{ name: "x", path: path.join(home, "Projects", "more") }] })).folders.length, 1);
});

test("~/.ssh and ~/Library that are symlinks themselves are refused where they lead to", () => {
  const linked = path.join(places, "linked-home");
  for (const sub of ["linked-home/Projects", "elsewhere/private-keys/sub", "elsewhere/library", "elsewhere/plain"]) fs.mkdirSync(path.join(places, sub), { recursive: true });
  fs.symlinkSync(path.join(places, "elsewhere/private-keys"), path.join(linked, ".ssh"));
  fs.symlinkSync(path.join(places, "elsewhere/library"), path.join(linked, "Library"));
  const loadLinked = (target: string) => loadConfig(write(containerConfig({ folders: [{ name: "x", path: target }] })), "darwin", { home: linked, installDir });
  for (const target of [path.join(linked, ".ssh"), path.join(linked, "Library"), ...["private-keys", "private-keys/sub", "library", "."].map((sub) => path.join(places, "elsewhere", sub))]) {
    assert.throws(() => loadLinked(target), /no folder may be mounted from/, target);
  }
  assert.equal(loadLinked(path.join(places, "elsewhere/plain")).folders.length, 1);
});

test("a config file that is a symlink keeps the directory it leads to out as well", () => {
  const vault = path.join(places, "vault");
  fs.mkdirSync(path.join(vault, "sub"), { recursive: true });
  for (const target of [vault, path.join(vault, "sub"), configDir]) {
    const file = write(containerConfig({ folders: [{ name: "x", path: target }] }));
    const real = path.join(vault, path.basename(file));
    fs.renameSync(file, real);
    fs.symlinkSync(real, file);
    assert.throws(() => loadConfig(file, "darwin", { home, installDir }), /no folder may be mounted from/, target);
  }
});

test("on a Mac, the second paths of its volumes are refused, and a directory is recognised whatever path it is reached by", () => {
  // Where the machine has no such path (Linux), it does not exist; either way nothing is mounted from there.
  for (const target of ["/System/Volumes", "/System/Volumes/Data", "/System/Volumes/Data/Users", path.join("/System/Volumes/Data", home, "Projects")]) {
    assert.match(folderError([{ name: "x", path: target }]), fs.existsSync(target) ? /no folder may be mounted from/ : /does not exist/, target);
  }
  // The home given by its second path: the same directory under its usual one is still known.
  const alias = path.join("/System/Volumes/Data", home);
  const usedHome = fs.existsSync(alias) ? alias : home;
  for (const target of [home, path.join(home, ".ssh"), path.join(home, "Library", "Caches")]) {
    assert.throws(() => loadConfig(write(containerConfig({ folders: [{ name: "x", path: target }] })), "darwin", { home: usedHome, installDir }), /no folder may be mounted from/, target);
  }
});
