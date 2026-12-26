import { openArtifacts } from "../index.ts";

const { manifest, read } = openArtifacts(process.argv[2]!, process.argv[3]!);
const blobs = [
  ...manifest.documents.map((entry) => entry.current),
  ...manifest.files.map((file) => file.blob),
  ...manifest.revisions.map((revision) => revision.blob),
];
const data = blobs.map((blob) => read(blob.sha256).toString("base64"));
process.stdout.write(JSON.stringify({ manifest, data }));
