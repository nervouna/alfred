// The runner's entry point: `node runner/runner.ts --config <file>`.

import { ConfigError, loadConfig } from "./config.ts";
import { Runner } from "./core.ts";

function usage(): never {
  console.error("usage: node runner/runner.ts --config <file>");
  process.exit(2);
}

const args = process.argv.slice(2);
const at = args.indexOf("--config");
const file = at >= 0 ? args[at + 1] : undefined;
if (args.length !== 2 || at !== 0 || !file) usage();

let config;
try {
  config = loadConfig(file);
} catch (err) {
  console.error(`runner: ${err instanceof ConfigError ? err.message : "the config could not be read"}`);
  process.exit(2);
}

const runner = new Runner({ config });
runner.start();
console.error(`runner: boot ${runner.bootId}, dialling ${config.server}`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    // Jobs are stopped with the runner, and the exit waits until each has reported that nothing of it is left.
    void runner
      .stop()
      .then(() => runner.jobsEnded(10_000))
      .then(() => process.exit(0));
  });
}
