// Temporary probe: does a headless browser run inside the observe unit, and what does it take?
import { JobManager } from "../jobs.ts";
import { SystemdExecutor } from "./executor.ts";

const out = new Map<string, string>();
const done = new Map<string, (line: string) => void>();
const manager = new JobManager(
  new SystemdExecutor({ workRoot: "/var/lib/alfred-work" }),
  {
    output(id, stream, data) { out.set(id, (out.get(id) ?? "") + (stream === "stderr" ? "" : "") + data.toString()); return true; },
    exit(e) { done.get(e.jobId)?.(`code=${e.code} signal=${e.signal} ms=${e.durationMs} by=${e.stoppedBy} truncated=${e.truncated}`); },
  },
  (l) => console.error("runner:", l),
);
let n = 0;
async function job(name: string, script: string) {
  const id = `probe-${++n}`;
  const end = new Promise<string>((r) => done.set(id, r));
  manager.exec({ type: "exec", jobId: id, profile: "observe", argv: ["bash", "-c", script], timeoutMs: 90_000, outputCapBytes: 1_000_000 });
  console.log(`=== ${name}: ${await end}\n${(out.get(id) ?? "").slice(-2500)}`);
}
const mem = `c=/sys/fs/cgroup$(sed 's/^0:://' /proc/self/cgroup); u=$(dirname $c); echo "peak job=$(cat $c/memory.peak 2>&1) unit=$(cat $u/memory.peak 2>&1) pids=$(cat $c/pids.peak 2>&1)"; df -m /tmp /dev/shm | tail -2; free -m | sed -n 2p`;
const base = "--headless=new --user-data-dir=/tmp/p --disable-gpu --no-first-run --hide-scrollbars --window-size=1280,1600";
const B = "google-chrome";
await job("version", `export HOME=/tmp; ${B} --version; which -a chromium chrome chrome-headless-shell; nproc`);
await job("with its own sandbox", `export HOME=/tmp; timeout 30 ${B} ${base} --dump-dom https://example.com 2>&1 | head -c 1500; ${mem}`);
for (const [label, flags] of [["no-sandbox", "--no-sandbox"], ["no-sandbox, shm in /tmp", "--no-sandbox --disable-dev-shm-usage"]] as const) {
  for (const url of ["https://example.com", "https://github.com/explore", "https://en.wikipedia.org/wiki/Linux", "https://www.theverge.com/", "https://react.dev/"]) {
    await job(`${label} ${url}`, `export HOME=/tmp; timeout 60 ${B} ${base} ${flags} --timeout=15000 --screenshot=/tmp/s.png '${url}' 2>&1 | grep -v dbus | tail -4; ls -l /tmp/s.png; ${mem}`);
  }
}
await job("no HOME", `timeout 30 ${B} ${base} --no-sandbox --dump-dom https://example.com 2>&1 | tail -c 600; env | cut -c1-120`);
process.exit(0);
