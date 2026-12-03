// The units are the confinement, so a setting dropped by accident is a test
// failure here, before it is a hole on a machine.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const DIR = new URL("../../deploy/runner/", import.meta.url);

/** The `Key=Value` lines of a unit, per key (a key may repeat). */
function settings(name: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const raw of fs.readFileSync(new URL(name, DIR), "utf8").split("\n")) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (line === "" || line.startsWith("#") || line.startsWith("[") || eq < 0) continue;
    const key = line.slice(0, eq);
    map.set(key, [...(map.get(key) ?? []), line.slice(eq + 1)]);
  }
  return map;
}

function expectAll(unit: Map<string, string[]>, expected: Record<string, string>): void {
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(unit.get(key), [value], key);
}

test("the job socket is the runner's alone, takes one connection per instance and cannot be left failed by a burst", () => {
  expectAll(settings("alfred-job-observe.socket"), {
    ListenStream: "/run/alfred-runner/alfred-job-observe.sock",
    SocketUser: "alfred-runner",
    SocketMode: "0600",
    DirectoryMode: "0755",
    Accept: "yes",
    MaxConnections: "16",
    TriggerLimitIntervalSec: "0",
  });
});

test("an observe job's unit makes the system and homes read-only, gives scratch space of its own that is bounded, and gains no privilege", () => {
  expectAll(settings("alfred-job-observe@.service"), {
    ProtectSystem: "strict",
    ReadOnlyPaths: "/run",
    ProtectHome: "read-only",
    TemporaryFileSystem: "/tmp:mode=1777,size=256M,nosuid,nodev /var/tmp:mode=1777,size=64M,nosuid,nodev /dev/shm:mode=1777,size=64M,nosuid,nodev",
    PrivateIPC: "yes",
    PrivateDevices: "yes",
    NoNewPrivileges: "yes",
    RestrictSUIDSGID: "yes",
    ProtectKernelTunables: "yes",
    ProtectKernelModules: "yes",
    ProtectClock: "yes",
    RestrictNamespaces: "yes",
  });
});

test("an observe job's unit hides the runner's config and state, and blocks the instance metadata addresses", () => {
  const unit = settings("alfred-job-observe@.service");
  assert.deepEqual(unit.get("InaccessiblePaths"), ["/etc/alfred-runner /var/lib/alfred-runner"]);
  assert.deepEqual(unit.get("IPAddressDeny"), ["169.254.0.0/16 fe80::/10 100.100.100.200 168.63.129.16 fd00:ec2::254 fd20:ce::254 fd00:42::42"]);
  assert.equal(unit.has("IPAddressAllow"), false, "an allow list would reopen what the deny list closes");
  assert.equal(unit.has("PrivateNetwork"), false, "outbound and local services stay reachable");
});

test("an observe job's unit limits memory, tasks and run time, lives in the jobs slice and delegates its cgroup", () => {
  const unit = settings("alfred-job-observe@.service");
  expectAll(unit, { MemoryMax: "1G", TasksMax: "512", Slice: "alfred-jobs.slice", Delegate: "yes", KillMode: "control-group", OOMPolicy: "kill" });
  const runtime = Number(unit.get("RuntimeMaxSec")?.[0]);
  assert.ok(runtime > 6 * 3600 && runtime <= 6 * 3600 + 900, "a little above the protocol's 6 hours");
  expectAll(settings("alfred-jobs.slice"), { MemoryMax: "50%" });
});

test("the job host keeps four capabilities, and the connection is its standard input and output", () => {
  const unit = settings("alfred-job-observe@.service");
  assert.deepEqual(unit.get("CapabilityBoundingSet"), ["CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_KILL"]);
  expectAll(unit, { StandardInput: "socket", StandardOutput: "socket" });
  assert.equal(unit.has("User"), false, "the host is root; the command it starts is not");
  assert.ok(!unit.has("ProtectControlGroups"), "the host writes to its delegated cgroup");
  assert.match(unit.get("ExecStart")?.[0] ?? "", /^\/opt\/alfred-runner\/node \/opt\/alfred-runner\/runner\/linux\/job-host\.ts$/);
});

test("there is no unit for operate", () => {
  assert.deepEqual(fs.readdirSync(DIR).filter((f) => /operate/.test(f)), []);
});

test("the runner's unit is its own unprivileged user, restarts always, starts after the network, and is memory-limited and closed", () => {
  const unit = settings("alfred-runner.service");
  expectAll(unit, {
    User: "alfred-runner",
    Restart: "always",
    MemoryMax: "512M",
    NoNewPrivileges: "yes",
    ProtectSystem: "strict",
    ProtectHome: "yes",
    PrivateTmp: "yes",
    CapabilityBoundingSet: "",
  });
  assert.match(unit.get("After")?.[0] ?? "", /network-online\.target/);
  assert.deepEqual(unit.get("WantedBy"), ["multi-user.target"]);
  assert.ok(Number(unit.get("TimeoutStopSec")?.[0]) >= 15, "its stop waits for its jobs");
  assert.equal(unit.has("AmbientCapabilities"), false);
});

test("the installer names every unit it installs", () => {
  const script = fs.readFileSync(new URL("install.sh", DIR), "utf8");
  for (const name of fs.readdirSync(DIR).filter((f) => /\.(service|socket|slice)$/.test(f))) assert.ok(script.includes(name), name);
});

test("the installer takes a browser, checks it, installs no package, and writes a launcher that names the browser program and never its test entry", () => {
  const script = fs.readFileSync(new URL("install.sh", DIR), "utf8");
  assert.match(script, /--browser\)/);
  assert.match(script, /--version/);
  assert.ok(!/\bapt(-get)?\s+install|\bdpkg\s+-i|\bnpm\s+install|\bcurl\b|\bwget\b/.test(script), "it downloads and installs nothing");
  assert.ok(script.includes("$INSTALL_DIR/runner/browser/main.ts") && fs.existsSync(new URL("../../runner/browser/main.ts", import.meta.url)));
  assert.ok(!script.includes("main-test"), "the launcher never passes the check's switch");
  assert.ok(script.includes("echo 'exit 4'") && script.includes("alfred-browse: no browser is installed on this computer"));
  assert.match(script, /--browser must be an absolute path, or none/);
});

test("the observe unit keeps the limits the browser program was measured under", () => {
  // 1 GiB and 512 tasks: the program's check fails above 900 MiB, and one renderer process keeps a heavy page within the tasks.
  const unit = settings("alfred-job-observe@.service");
  expectAll(unit, { MemoryMax: "1G", TasksMax: "512" });
  assert.equal(unit.has("PrivateNetwork"), false, "the program reaches the web");
});
