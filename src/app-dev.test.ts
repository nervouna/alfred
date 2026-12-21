import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";

const shared = { ALFRED_PROVIDER: "deepseek", ALFRED_CHAT_PROVIDER: "deepseek" };
const split = { ALFRED_PROVIDER: "deepseek", ALFRED_CHAT_PROVIDER: "openai" };
const deepseek = "ALFRED_DEEPSEEK_API_KEY";
const openai = "ALFRED_OPENAI_API_KEY";
const anthropic = "ALFRED_ANTHROPIC_API_KEY";
const marker = "synthetic-unused";

function scratch(t: TestContext) {
  const root = fs.mkdtempSync("/tmp/alf-dev-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const HOME = path.join(root, "home");
  const ALFRED_STATE_DIR = path.join(root, "state");
  const ALFRED_WORKSPACE = path.join(root, "workspace");
  for (const dir of [HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE]) fs.mkdirSync(dir);
  return { PATH: process.env.PATH, HOME, ALFRED_STATE_DIR, ALFRED_WORKSPACE };
}

test("ordinary app-dev reaches readiness with only the shared DeepSeek key", async (t) => {
  const env = { ...scratch(t), ...shared, [deepseek]: marker };
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  assert.ok(address && typeof address === "object");

  const child = spawn(process.execPath, ["scripts/app-dev.ts", "--port", String(address.port)], {
    env, stdio: ["ignore", "pipe", "ignore"], timeout: 30_000, killSignal: "SIGKILL",
  });
  let ready = false;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (!ready && line.includes("app-dev is up at ")) {
      ready = true;
      child.kill("SIGTERM");
    }
  });
  const [status] = await once(child, "close");
  assert.ok(ready);
  assert.equal(status, 0);
});

function rejects(name: string, overrides: NodeJS.ProcessEnv, missing: string) {
  test("ordinary app-dev rejects " + name + " before serving", (t) => {
    const dirs = scratch(t);
    const result = spawnSync(process.execPath, ["scripts/app-dev.ts"], {
      env: { ...dirs, ...overrides }, encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL",
    });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`app-dev needs ${missing} set.`));
    assert.ok(!result.stderr.includes(marker));
    assert.ok(!result.stdout);
    assert.equal(fs.readdirSync(dirs.ALFRED_STATE_DIR).length, 0);
  });
}

rejects("an unrelated key for a shared profile", { ...shared, [anthropic]: marker }, deepseek);
rejects("an empty key", { ...shared, [deepseek]: "" }, deepseek);
rejects("a whitespace-only key", { ...shared, [deepseek]: " \t " }, deepseek);
rejects("a missing instance key", { ...split, [openai]: marker }, deepseek);
rejects("a missing chat key", { ...split, [deepseek]: marker }, openai);
rejects("both split keys missing", split, `${deepseek}, ${openai}`);
rejects("a missing default key", { [deepseek]: marker }, anthropic);
rejects("missing scratch paths", { ...shared, [deepseek]: marker, ALFRED_STATE_DIR: undefined, ALFRED_WORKSPACE: " " },
  "ALFRED_STATE_DIR, ALFRED_WORKSPACE");
