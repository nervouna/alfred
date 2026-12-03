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
const mem = `u=/sys/fs/cgroup$(dirname $(sed 's/^0:://' /proc/self/cgroup)); echo "peak=$(($(cat $u/memory.peak)/1048576))MiB pids=$(cat $u/pids.peak 2>/dev/null)"; grep -hE "^(max|oom|oom_kill) " $u/memory.events | tr '\n' ' '; echo`;
const base = "--headless=new --user-data-dir=/tmp/p --disable-gpu --no-first-run --hide-scrollbars --window-size=1280,1600 --no-sandbox --disable-dev-shm-usage";
const one = "--renderer-process-limit=1 --disable-site-isolation-trials --disable-features=IsolateOrigins,site-per-process,SitePerProcess";
const B = "google-chrome";
for (const [label, flags] of [["default", ""], ["one renderer", one], ["one renderer, no images", one + " --blink-settings=imagesEnabled=false"]] as const)
  for (const url of ["https://www.theverge.com/", "https://www.cnn.com/", "https://www.bestbuy.com/", "https://github.com/explore"])
    await job(`${label} ${url}`, `export HOME=/tmp; timeout 60 ${B} ${base} ${flags} --timeout=15000 --screenshot=/tmp/s.png '${url}' >/dev/null 2>&1; echo "exit $?"; stat -c %s /tmp/s.png; ${mem}`);
const serve = `mkdir -p /tmp/a /tmp/b; cat > /tmp/a/index.html <<'H'
<body>start<img src="http://127.0.0.1:8002/img"><iframe src="http://127.0.0.1:8002/frame"></iframe><form id=f action="http://127.0.0.1:8002/form" method=post target=n></form><iframe name=n></iframe><script>f.submit();fetch("http://127.0.0.1:8002/fetch",{mode:"no-cors",method:"POST",body:"x"}).then(()=>document.title="reached",e=>document.title="refused "+e)</script>
H
(cd /tmp/a; python3 -m http.server 8001 >/dev/null 2>&1 &) ; (cd /tmp/b; python3 -m http.server 8002 >/tmp/b.log 2>&1 &) ; sleep 1`;
for (const [label, flags] of [["no override", ""], ["8001 public", "--ip-address-space-overrides=127.0.0.1:8001=public"], ["8001 public, one renderer", `--ip-address-space-overrides=127.0.0.1:8001=public ${one}`]] as const)
  await job(`local network: ${label}`, `export HOME=/tmp; ${serve}; timeout 30 ${B} ${base} ${flags} --timeout=4000 --dump-dom http://127.0.0.1:8001/ 2>/dev/null | head -c 300; echo; echo HITS; cat /tmp/b.log`);
process.exit(0);
