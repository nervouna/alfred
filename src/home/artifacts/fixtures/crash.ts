import fs from "node:fs";

import { restoreArtifacts } from "../index.ts";

const destination = process.argv[2]!;
const link = fs.linkSync;
fs.linkSync = (source, target) => {
  link(source, target);
  if (target === destination) process.exit(37);
};
restoreArtifacts(fs.readFileSync(0), process.argv[3]!, destination);
