// The program as the check runs it: the same, with the two things a check on
// loopback needs and the installed launcher never passes. The first argument is
// a JSON object { "browser": path, "public": ["127.0.0.1:port", ...], "names": {name: {address, port}}, "chromeArgs": [...] },
// the second the request.
//
// The "public" pages are loopback pages that count as public.

import { cli } from "./cli.ts";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("usage: main-test.ts '<switch JSON>' '<request JSON>'");
  process.exit(2);
}
const switches = JSON.parse(args[0] as string) as { browser: string; public?: string[]; names?: Record<string, { address: string; port: number }>; chromeArgs?: string[] };
await cli(args[1] as string, { browser: switches.browser, testPublic: switches.public ?? [], testNames: switches.names ?? {}, chromeArgs: switches.chromeArgs ?? [] });
