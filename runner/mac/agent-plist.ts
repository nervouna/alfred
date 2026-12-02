// The LaunchAgent's property list. The install script asks this module for it, so the
// text is written in one place, a path with a space or an ampersand is escaped, and a
// test pins every setting.
//
//   node agent-plist.ts <node> <install dir> <log file>

import { fileURLToPath } from "node:url";

export const AGENT_LABEL = "io.damao.alfred.runner";

export interface AgentPlistInput {
  /** The Node 24 binary, an absolute path. */
  node: string;
  /** The directory the runner is installed in: `runner/` and `config.json` are inside it. */
  installDir: string;
  /** Where standard output and standard error go. */
  logFile: string;
}

const escapeXml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

export function agentPlist({ node, installDir, logFile }: AgentPlistInput): string {
  const text = (value: string) => `<string>${escapeXml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${text(AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${text(node)}
    ${text(`${installDir}/runner/runner.ts`)}
    <string>--config</string>
    ${text(`${installDir}/config.json`)}
  </array>
  <key>WorkingDirectory</key>
  ${text(installDir)}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Standard</string>
  <key>ExitTimeOut</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  ${text(logFile)}
  <key>StandardErrorPath</key>
  ${text(logFile)}
</dict>
</plist>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [node, installDir, logFile, ...extra] = process.argv.slice(2);
  if (!node || !installDir || !logFile || extra.length > 0) {
    console.error("usage: node agent-plist.ts <node> <install dir> <log file>");
    process.exit(2);
  }
  process.stdout.write(agentPlist({ node, installDir, logFile }));
}
