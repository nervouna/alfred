// The Mac install, pinned as text where it is the confinement (the image, the agent's
// property list) and run against fake `uname`, `id`, `container` and `launchctl` in a
// fake home, with a space in its path, where it is a script. Nothing here touches the
// real home, the real container program or launchd.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_LABEL, agentPlist } from "./agent-plist.ts";
import { JOB_IMAGE, JOB_LAUNCHER, JOB_USER } from "./executor.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, "../../deploy/runner/install-mac.sh");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "install-mac-")));
const node = process.execPath;
after(() => fs.rmSync(root, { recursive: true, force: true }));

// --- The image and the property list, as text -----------------------------------------------------

test("the image is a pinned Debian slim with the tools, the browser and an unprivileged user, and its launchers are where the executor and the server expect them", () => {
  const file = fs.readFileSync(path.join(HERE, "Containerfile"), "utf8");
  const instructions = file.split("\n").filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
  assert.match(instructions[0] as string, /^FROM docker\.io\/library\/node:\d+\.\d+\.\d+-bookworm-slim AS node$/, "Node pinned by a full version tag");
  assert.match(instructions[1] as string, /^FROM docker\.io\/library\/debian:\d+\.\d+-slim$/, "pinned by tag, not by a moving name");
  assert.equal(instructions.filter((line) => line.startsWith("FROM ")).length, 2, "the Node stage is not the image's base");
  assert.equal(instructions.filter((line) => line.startsWith("COPY --from=")).length, 1, "nothing but the Node binary is taken from the Node stage");
  assert.ok(instructions.includes("COPY --from=node /usr/local/bin/node /usr/local/bin/node"));
  for (const tool of ["ca-certificates", "chromium-headless-shell", "curl", "dnsutils", "iputils-ping", "netcat-openbsd", "jq", "python3", "file", "ripgrep"]) assert.match(file, new RegExp(`\\b${tool}\\b`), tool);
  assert.match(file, /--no-install-recommends/);
  assert.match(file, /test -x \/usr\/bin\/chromium-headless-shell/, "a wrong path to the browser fails the build");
  assert.match(file, /^USER 10001:10001$/m);
  assert.equal(JOB_USER, "10001:10001");
  assert.match(file, /^WORKDIR \/work$/m);
  assert.ok(file.includes(`COPY mac/alfred-job ${JOB_LAUNCHER}`));
  assert.ok(file.includes("COPY . /opt/alfred-runner/runner"), "the runner's sources, the build context being runner/");
  assert.ok(file.includes("find /opt/alfred-runner/runner -name '*.test.ts' -delete"), "without its tests");
  assert.ok(file.includes("COPY mac/alfred-browse /opt/alfred-runner/bin/alfred-browse"));
  assert.ok(file.includes("chown -R root:root /opt/alfred-runner") && file.includes("chmod -R go-w /opt/alfred-runner"));
  assert.ok(!/\bsudo\b|^ADD |^EXPOSE |setuid|chmod [0-7]*[4-7][0-7]{3}/m.test(file));
  assert.ok(fs.statSync(path.join(HERE, "alfred-job")).mode & 0o111, "the launcher is executable");
  assert.ok(fs.statSync(path.join(HERE, "alfred-browse")).mode & 0o111, "the browser launcher is executable");
  const server = fs.readFileSync(path.resolve(HERE, "../../src/agent/computer-browse-tool.ts"), "utf8");
  assert.ok(server.includes('export const BROWSE_LAUNCHER = "/opt/alfred-runner/bin/alfred-browse";'), "the path the server calls");
});

test("the browser launcher waits for the network, then runs the program with the image's Node and browser", () => {
  const launcher = fs.readFileSync(path.join(HERE, "alfred-browse"), "utf8");
  assert.match(launcher, /^ALFRED_BROWSE_BROWSER=\/usr\/bin\/chromium-headless-shell$/m);
  assert.match(launcher, /^node=\/usr\/local\/bin\/node$/m);
  assert.ok(launcher.includes('"$node" "$root/mac/settle.ts"'));
  assert.ok(launcher.includes('exec "$node" "$root/browser/main.ts" "$@"'));
  assert.equal(launcher.trim().split("\n").filter((line) => !line.startsWith("#") && line.trim() !== "").length, 6, "the launcher is short");
});

test("the install script builds and removes the image under the executor's tag, and names the containers the executor names", () => {
  const script = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(script.includes(`IMAGE=${JOB_IMAGE}`));
  assert.ok(script.includes("print-agent-plist.ts") && script.includes("write-config.ts"));
  // The container names of runner/mac/executor.ts: alfred-<12 hex>-<16 hex>.
  assert.ok(script.includes("'^alfred-[0-9a-f]{12}-[0-9a-f]{16}$'"));
  assert.ok(!/\bsudo\b/.test(script));
});

/** The settings of the property list, per key, as the text of the value. */
function plistSettings(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const body = text.slice(text.indexOf("<dict>") + 6, text.lastIndexOf("</dict>"));
  const pattern = /<key>([^<]+)<\/key>\s*(<array>[\s\S]*?<\/array>|<[a-z]+\/>|<[a-z]+>[^<]*<\/[a-z]+>)/g;
  for (const match of body.matchAll(pattern)) map.set(match[1] as string, (match[2] as string).replace(/\s+/g, " "));
  return map;
}

test("the agent runs at load, is kept alive, is not a background process, and logs to the owner's log", () => {
  const text = agentPlist({ node: "/opt/node 24/bin/node", installDir: "/Users/o/Library/Application Support/Alfred Runner", logFile: "/Users/o/Library/Logs/alfred-runner.log" });
  const settings = plistSettings(text);
  assert.deepEqual([...settings.keys()], ["Label", "ProgramArguments", "WorkingDirectory", "RunAtLoad", "KeepAlive", "ProcessType", "ExitTimeOut", "StandardOutPath", "StandardErrorPath"]);
  assert.equal(settings.get("Label"), `<string>${AGENT_LABEL}</string>`);
  assert.equal(AGENT_LABEL, "io.damao.alfred.runner");
  assert.equal(settings.get("RunAtLoad"), "<true/>");
  assert.equal(settings.get("KeepAlive"), "<true/>");
  // Background starves the runner under load (#245).
  assert.equal(settings.get("ProcessType"), "<string>Standard</string>");
  assert.equal(settings.get("ExitTimeOut"), "<integer>30</integer>");
  assert.equal(settings.get("StandardOutPath"), "<string>/Users/o/Library/Logs/alfred-runner.log</string>");
  assert.equal(settings.get("StandardErrorPath"), settings.get("StandardOutPath"));
  assert.equal(
    settings.get("ProgramArguments"),
    "<array> <string>/opt/node 24/bin/node</string> <string>/Users/o/Library/Application Support/Alfred Runner/runner/runner.ts</string> <string>--config</string> <string>/Users/o/Library/Application Support/Alfred Runner/config.json</string> </array>",
  );
  assert.match(text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<!DOCTYPE plist/);
});

test("the printed property list is the same through a symlinked checkout, and never empty", () => {
  const link = path.join(root, "checkout-link");
  fs.symlinkSync(path.resolve(HERE, ".."), link);
  const direct = spawnSync(node, [path.join(HERE, "print-agent-plist.ts"), "/n", "/a b", "/l"], { encoding: "utf8" });
  const linked = spawnSync(node, [path.join(link, "mac", "print-agent-plist.ts"), "/n", "/a b", "/l"], { encoding: "utf8" });
  assert.equal(direct.stdout, agentPlist({ node: "/n", installDir: "/a b", logFile: "/l" }));
  assert.equal(linked.stdout, direct.stdout);
  assert.equal(spawnSync(node, [path.join(HERE, "print-agent-plist.ts"), "/n"], { encoding: "utf8" }).status, 2);
});

test("a path with markup characters is escaped in the property list", () => {
  const text = agentPlist({ node: "/n&n/<node>", installDir: "/a \"b\" 'c'", logFile: "/l" });
  assert.ok(text.includes("<string>/n&amp;n/&lt;node&gt;</string>"));
  assert.ok(text.includes("<string>/a &quot;b&quot; &apos;c&apos;/runner/runner.ts</string>"));
});

// --- The script ------------------------------------------------------------------------------------

const TOKEN = "Zk3_aQ9-xT0pL7vB2mN5cR8dF1gH4jK6sW3yE9uI0oA";
const PAIRING = JSON.stringify({ version: 1, server: "https://alfred.example.com", access: { clientId: "abc123.access", clientSecret: "secret-value" }, device: { id: "x7k2p9", token: TOKEN } });

let counter = 0;

interface Fake {
  home: string;
  bin: string;
  logs: string;
  app: string;
  env: Record<string, string>;
}

/** A home with a space in its path, and fakes of what the script calls on the machine. */
function fake(): Fake {
  const dir = path.join(root, `case-${(counter += 1)}`);
  const home = path.join(dir, "Home Dir");
  const bin = path.join(dir, "bin");
  const logs = path.join(dir, "logs");
  for (const d of [home, bin, logs]) fs.mkdirSync(d, { recursive: true });
  const script = (name: string, body: string) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script("uname", 'echo "${FAKE_UNAME:-Darwin}"');
  script("id", 'echo "${FAKE_UID:-501}"');
  script(
    "container",
    `echo "$*" >> "$FAKE_LOGS/container.log"
case "$1 $2" in
  "system status") [ -f "$FAKE_LOGS/service-off" ] && exit 1; exit 0 ;;
  "list --all") cat "$FAKE_LOGS/containers" 2> /dev/null; exit 0 ;;
  "run --rm") echo "Chromium 999.0 (fake)"; exit 0 ;;
esac
exit 0`,
  );
  script("launchctl", `echo "$*" >> "$FAKE_LOGS/launchctl.log"\n[ "$1" = print ] && exit 1\nexit 0`);
  return { home, bin, logs, app: path.join(home, "Library", "Application Support", "Alfred Runner"), env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, FAKE_LOGS: logs } };
}

function run(f: Fake, args: string[], input = "", env: Record<string, string> = {}) {
  return spawnSync("bash", [SCRIPT, ...args], { env: { ...f.env, ...env }, input, encoding: "utf8" });
}

/** The files under `dir` (an empty directory is not a change a person would see). */
const listing = (dir: string): string[] =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { recursive: true })
        .map(String)
        .filter((entry) => !fs.statSync(path.join(dir, entry)).isDirectory())
        .sort()
    : [];
test("the script's refusals name the reason and change nothing", () => {
  const cases: { name: string; args: string[]; env?: Record<string, string>; prepare?: (f: Fake) => void; line: RegExp; input?: string }[] = [
    { name: "not macOS", args: ["--node", node], env: { FAKE_UNAME: "Linux" }, line: /for macOS/ },
    { name: "root", args: ["--node", node], env: { FAKE_UID: "0" }, line: /not as root/ },
    { name: "no node", args: ["--node", path.join(root, "absent")], line: /executable file/ },
    {
      name: "another Node",
      args: [],
      prepare: (f) => fs.writeFileSync(path.join(f.bin, "node22"), "#!/bin/sh\necho 22\n", { mode: 0o755 }),
      line: /must be Node 24 \(found 22\)/,
    },
    { name: "no container program", args: ["--node", node], prepare: (f) => fs.rmSync(path.join(f.bin, "container")), line: /container program is not installed/ },
    { name: "service off", args: ["--node", node], prepare: (f) => fs.writeFileSync(path.join(f.logs, "service-off"), ""), line: /service is not running; start it first with: container system start/ },
    { name: "service off with a pairing", args: ["--node", node, "--config-stdin"], prepare: (f) => fs.writeFileSync(path.join(f.logs, "service-off"), ""), input: PAIRING, line: /container system start/ },
  ];
  for (const { name, args, env, prepare, line, input } of cases) {
    const f = fake();
    prepare?.(f);
    const fullArgs = name === "another Node" ? ["--node", path.join(f.bin, "node22")] : args;
    const result = run(f, fullArgs, input, env);
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.match(result.stderr, line, name);
    assert.deepEqual(listing(f.home), [], `${name}: the home was changed`);
    assert.ok(!fs.existsSync(path.join(f.logs, "launchctl.log")), `${name}: launchd was called`);
    assert.ok(!(fs.existsSync(path.join(f.logs, "container.log")) && /^build/m.test(fs.readFileSync(path.join(f.logs, "container.log"), "utf8"))), `${name}: an image was built`);
    assert.ok(!result.stdout.includes(TOKEN) && !result.stderr.includes(TOKEN));
  }
});

test("a wrong command line is a usage error", () => {
  const f = fake();
  for (const args of [[], ["--node"], ["--bogus"], ["--uninstall", "--node", node], ["--purge", "--node", node], ["--uninstall", "--config-stdin"]]) {
    assert.equal(run(f, args).status, 2, args.join(" "));
  }
  assert.deepEqual(listing(f.home), []);
});

test("a pairing that does not validate stops the install and leaves nothing behind", () => {
  for (const input of ["not json", JSON.stringify({ version: 2 })]) {
    const f = fake();
    const result = run(f, ["--node", node, "--config-stdin"], input);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /write-config:/);
    assert.deepEqual(listing(f.home), []);
    assert.ok(!result.stderr.includes("secret-value"));
  }
});

test("an install into a home with a space writes the config privately, copies the program without its tests, builds the image and starts the agent", () => {
  const f = fake();
  const result = run(f, ["--node", node, "--config-stdin"], PAIRING);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(TOKEN) && !result.stderr.includes(TOKEN), "nothing of the pairing is printed");
  const config = path.join(f.app, "config.json");
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.app).mode & 0o777, 0o700);
  const written = JSON.parse(fs.readFileSync(config, "utf8"));
  assert.equal(written.executor, "container");
  assert.equal(written.workRoot, path.join(f.app, "work"));
  assert.equal(written.pairing.device.token, TOKEN);
  assert.equal(written.folders, undefined);
  const program = listing(path.join(f.app, "runner"));
  for (const file of ["runner.ts", "core.ts", "mac/executor.ts", "mac/host-ops.ts", "mac/check.ts", "mac/agent-plist.ts", "mac/write-config.ts", "mac/settle.ts", "linux/executor.ts", "browser/main.ts", "browser/session.ts"]) assert.ok(program.includes(file), file);
  assert.deepEqual(program.filter((file) => file.endsWith(".test.ts")), []);
  assert.ok(program.every((file) => !file.includes(".stage")));
  assert.deepEqual(listing(f.app).filter((entry) => entry.startsWith(".stage") || entry.startsWith("runner.old")), []);
  // The agent's property list is what agentPlist writes for these paths.
  const plist = path.join(f.home, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`);
  assert.equal(fs.readFileSync(plist, "utf8"), agentPlist({ node, installDir: f.app, logFile: path.join(f.home, "Library", "Logs", "alfred-runner.log") }));
  const containerLog = fs.readFileSync(path.join(f.logs, "container.log"), "utf8").split("\n").filter(Boolean);
  assert.ok(containerLog.some((line) => line === `build --tag ${JOB_IMAGE} --file ${path.resolve(HERE, "Containerfile")} ${path.resolve(HERE, "..")}`), containerLog.join("\n"));
  assert.ok(containerLog.includes(`run --rm --entrypoint /usr/bin/chromium-headless-shell ${JOB_IMAGE} --version`), containerLog.join("\n"));
  assert.ok(result.stdout.includes("install-mac.sh: the job image's browser is Chromium 999.0 (fake)"), result.stdout);
  const launchd = fs.readFileSync(path.join(f.logs, "launchctl.log"), "utf8").split("\n").filter(Boolean);
  assert.ok(launchd.includes(`bootstrap gui/501 ${plist}`), launchd.join("\n"));
  assert.ok(launchd.indexOf(`bootout gui/501/${AGENT_LABEL}`) < launchd.indexOf(`bootstrap gui/501 ${plist}`));
});

test("running it again updates, keeps the config and the folders in it, and without a config starts nothing", () => {
  const f = fake();
  const without = run(f, ["--node", node]);
  assert.equal(without.status, 0, without.stderr);
  assert.match(without.stdout, /the runner is not started/);
  assert.ok(!fs.existsSync(path.join(f.logs, "launchctl.log")) || !/bootstrap/.test(fs.readFileSync(path.join(f.logs, "launchctl.log"), "utf8")));
  assert.equal(run(f, ["--node", node, "--config-stdin"], PAIRING).status, 0);
  // The owner writes a folder into the config; a new pairing keeps it.
  const shared = path.join(root, `shared-${counter}`);
  fs.mkdirSync(shared);
  const config = path.join(f.app, "config.json");
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), folders: [{ name: "shared", path: fs.realpathSync(shared) }] }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.app, "runner", "stale.ts"), "// from an older version");
  const again = run(f, ["--node", node, "--config-stdin"], PAIRING);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")).folders, [{ name: "shared", path: fs.realpathSync(shared) }]);
  assert.ok(!fs.existsSync(path.join(f.app, "runner", "stale.ts")), "a stale file of an older version does not stay");
  const kept = run(f, ["--node", node]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /the runner is running/);
  // A folder the config may not carry stops the update before the program changes.
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), folders: [{ name: "home", path: f.home }] }), { mode: 0o600 });
  fs.writeFileSync(path.join(f.app, "runner", "marker.ts"), "// still here");
  const refused = run(f, ["--node", node, "--config-stdin"], PAIRING);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /folders\[0\]\.path is a place no folder may be mounted from/);
  assert.ok(fs.existsSync(path.join(f.app, "runner", "marker.ts")));
});

test("uninstall stops and removes the agent, the program, the image and the runner's own containers, and keeps the config; purge removes that too", () => {
  const f = fake();
  assert.equal(run(f, ["--node", node, "--config-stdin"], PAIRING).status, 0);
  fs.writeFileSync(path.join(f.logs, "containers"), ["alfred-0123456789ab-0123456789abcdef", "alfred-0123456789ab-short", "postgres", "alfred-runner-job", ""].join("\n"));
  fs.writeFileSync(path.join(f.home, "Library", "Logs", "alfred-runner.log"), "log");
  const result = run(f, ["--uninstall"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!fs.existsSync(path.join(f.home, "Library", "LaunchAgents", `${AGENT_LABEL}.plist`)));
  assert.ok(!fs.existsSync(path.join(f.app, "runner")));
  assert.ok(fs.existsSync(path.join(f.app, "config.json")), "the config is kept");
  assert.ok(fs.existsSync(path.join(f.home, "Library", "Logs", "alfred-runner.log")));
  const containerLog = fs.readFileSync(path.join(f.logs, "container.log"), "utf8").split("\n");
  assert.deepEqual(containerLog.filter((line) => line.startsWith("delete")), ["delete --force alfred-0123456789ab-0123456789abcdef"]);
  assert.ok(containerLog.includes(`image delete ${JOB_IMAGE}`));
  assert.ok(fs.readFileSync(path.join(f.logs, "launchctl.log"), "utf8").includes(`bootout gui/501/${AGENT_LABEL}`));

  assert.equal(run(f, ["--uninstall", "--purge"]).status, 0);
  assert.ok(!fs.existsSync(f.app));
  assert.ok(!fs.existsSync(path.join(f.home, "Library", "Logs", "alfred-runner.log")));
});

test("uninstall with the service off still removes the agent and the program, and says what it could not", () => {
  const f = fake();
  assert.equal(run(f, ["--node", node, "--config-stdin"], PAIRING).status, 0);
  fs.writeFileSync(path.join(f.logs, "service-off"), "");
  const result = run(f, ["--uninstall"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /service is not running, so the image/);
  assert.ok(!fs.existsSync(path.join(f.app, "runner")));
});
