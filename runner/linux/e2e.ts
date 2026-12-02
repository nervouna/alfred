// End to end, on a machine with systemd, from a checkout, as an unprivileged
// user with passwordless sudo (CI): start a stand-in for Alfred on loopback,
// install the runner paired with it through install.sh --config-stdin, run an
// `observe` job through the installed service, then restart the service while a
// long job runs and check that nothing of the job is left and that the runner
// reports no live job when it reconnects.
//
//   node runner/linux/e2e.ts --node <Node 24 binary>

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

import { ACCESS_ID, ACCESS_SECRET, DEVICE_TOKEN, StandIn } from "../standin.ts";

const nodeAt = process.argv.indexOf("--node");
const node = nodeAt >= 0 ? process.argv[nodeAt + 1] : undefined;
if (!node) {
  console.error("usage: node runner/linux/e2e.ts --node <Node 24 binary>");
  process.exit(2);
}
const installer = path.join(import.meta.dirname, "../../deploy/runner/install.sh");

function psLines(): string[] {
  return execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n");
}

function units(): string {
  return execFileSync("systemctl", ["list-units", "alfred-job-observe@*", "--no-legend", "--plain", "--all"], { encoding: "utf8" }).trim();
}

const standIn = await new StandIn().start();
try {
  const pairing = JSON.stringify({
    version: 1,
    server: standIn.url,
    access: { clientId: ACCESS_ID, clientSecret: ACCESS_SECRET },
    device: { id: "dev-1", token: DEVICE_TOKEN },
  });

  // The pairing goes in on standard input and appears in no output.
  const install = spawn("sudo", ["-n", "bash", installer, "--node", node, "--config-stdin"], { stdio: ["pipe", "pipe", "pipe"] });
  let installOutput = "";
  install.stdout.on("data", (d: Buffer) => (installOutput += d.toString()));
  install.stderr.on("data", (d: Buffer) => (installOutput += d.toString()));
  install.stdin.end(pairing);
  const installed = await new Promise<number | null>((resolve) => install.once("close", resolve));
  console.log(installOutput.trim());
  assert.equal(installed, 0, "install.sh failed");
  assert.ok(!installOutput.includes(DEVICE_TOKEN) && !installOutput.includes(ACCESS_SECRET), "install.sh printed the pairing");

  await standIn.waitFor(() => standIn.streamsOpened >= 1, "the installed runner to connect", 30_000);
  console.log("ok   the installed service connected to the stand-in");

  standIn.exec("e2e-1", ["sh", "-c", "echo from-the-job; echo and-stderr >&2; exit 3"]);
  await standIn.waitFor(() => standIn.exitOf("e2e-1") !== undefined, "the job's exit", 30_000);
  const exit = standIn.exitOf("e2e-1");
  assert.equal(exit?.code, 3);
  assert.equal(standIn.output("e2e-1"), "from-the-job\n");
  assert.equal(standIn.output("e2e-1", "stderr"), "and-stderr\n");
  console.log("ok   an observe job ran through the service and reported its output and exit");

  standIn.exec("e2e-2", ["sleep", "31350"], { timeoutMs: 600_000 });
  await standIn.waitFor(() => psLines().some((l) => l.includes("sleep 31350")), "the long job to run", 30_000);
  const streamsBefore = standIn.streamsOpened;
  const eventsBefore = standIn.events.length;
  execFileSync("sudo", ["-n", "systemctl", "restart", "alfred-runner.service"]);
  assert.ok(!psLines().some((l) => l.includes("sleep 31350")), "the long job survived the restart");
  assert.equal(units(), "", "a job unit survived the restart");
  console.log("ok   restarting the service left nothing of a long job");

  await standIn.waitFor(() => standIn.streamsOpened > streamsBefore, "the runner to reconnect", 30_000);
  await standIn.waitFor(() => standIn.events.slice(eventsBefore).some((e) => e.type === "report"), "the runner's report", 30_000);
  const report = standIn.events.slice(eventsBefore).find((e) => e.type === "report");
  assert.deepEqual(report && report.type === "report" ? report.jobIds : undefined, []);
  assert.equal(standIn.exitOf("e2e-2"), undefined, "an exit was reported for a job the restart ended");
  console.log("ok   the runner reported no live job when it reconnected");
} finally {
  await standIn.close();
}
