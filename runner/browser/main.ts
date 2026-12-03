// alfred-browse '<request JSON>': opens a page in a fresh headless browser, does
// the steps, and prints one JSON object. Run by the launcher that install.sh
// writes, which names the browser. docs/computers.md ("The browser program")
// holds the request, the result and what is refused.

import { cli } from "./cli.ts";

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("usage: alfred-browse '<request JSON>'");
  process.exit(2);
}
const browser = process.env.ALFRED_BROWSE_BROWSER;
if (!browser) {
  console.error("alfred-browse: no browser is installed on this computer");
  process.exit(4);
}
await cli(args[0] as string, { browser });
