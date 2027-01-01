import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";

assert.equal(process.argv.length, 3);
const directory = realpathSync(process.argv[2]);
const prefix = pathToFileURL(directory + sep).href;
const entry = join(directory, "src/home/cutover");
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (!result.url.startsWith("node:")) assert.ok(result.url.startsWith(prefix), "External runtime import");
    return result;
  },
});
try {
  for (const file of ["main.ts", "snapshot.ts", "reconcile.ts"]) {
    await import(pathToFileURL(join(entry, file)).href);
  }
} finally {
  hook.deregister();
}
console.log("Home service and recovery tools loaded from the selected installation");
