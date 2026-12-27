import { get } from "node:http";

async function marker(port) {
  const response = await new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(10_000);
    get({ host: "127.0.0.1", port, path: "/", agent: false, signal }, resolve).once("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    return "unavailable";
  }
  let text = "";
  for await (const chunk of response) {
    if (text.length + chunk.length > 8) return "unavailable";
    text += chunk.toString("ascii");
  }
  if (text === "local" || text === "domestic" || text === "overseas") return text;
  return "unavailable";
}

const ports = process.argv.slice(2).map(Number);
if ((ports.length !== 1 && ports.length !== 3) || ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
  process.exitCode = 2;
} else {
  const results = await Promise.all(ports.map((port) => marker(port).catch(() => "unavailable")));
  process.stdout.write(results.join(" "));
  if (results.includes("unavailable")) process.exitCode = 1;
}
