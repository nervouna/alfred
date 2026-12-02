// Prints the LaunchAgent's property list for the install script.
//
//   node print-agent-plist.ts <node> <install dir> <log file>

import { agentPlist } from "./agent-plist.ts";

const [node, installDir, logFile, ...extra] = process.argv.slice(2);
if (!node || !installDir || !logFile || extra.length > 0) {
  console.error("usage: node print-agent-plist.ts <node> <install dir> <log file>");
  process.exit(2);
}
process.stdout.write(agentPlist({ node, installDir, logFile }));
