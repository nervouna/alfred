import fs from "node:fs";
import { join } from "node:path";
import process from "node:process";

import { startApi } from "../../api/server.ts";
import { WORKSPACE_DIR } from "../../store.ts";
import { AccessVerifier } from "../../workbench/access.ts";
import type { LocalEndpoint } from "../../workbench/server.ts";
import { openCore, type CoreOptions } from "./core.ts";
import { selectProfile } from "./profile.ts";
import { startHomeWorkbench } from "./transport.ts";

interface Service {
  selected: ReturnType<typeof selectProfile>;
  directory: string;
  access: AccessVerifier;
  port: number;
  apiKey: string;
  transport?: CoreOptions["transport"];
  local?: LocalEndpoint;
}

export async function serve({ selected, directory, access, port, apiKey, transport, local }: Service) {
  const apiSocket = join(directory, "app.sock");
  const { devices, authorize: allowed } = selected.paired(directory);
  const core = openCore({ ...selected, directory, apiKey, transport, authorize: allowed });
  let closeApi: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof startHomeWorkbench>> | undefined;

  function authorize(id: string) {
    if (!core.healthy() || !allowed(id)) throw new Error("App unavailable");
  }

  async function close() {
    try {
      await server?.close();
    } finally {
      try {
        await closeApi?.();
      } finally {
        await core.close();
      }
    }
  }

  try {
    closeApi = await startApi({
      socket: apiSocket, appOnly: true, events: core.events, admit: core.admit,
      handler: {
        authorizeApp: core.authorize,
        async submit() { throw new Error("Admission required"); },
        async answerQuestion() { return false; },
        async stopRun(id) { return core.stop(id); },
      },
      bots: { get: id => selected.bots.get(id) },
      received: id => selected.history.received(id),
    });
    server = await startHomeWorkbench({
      workspace: WORKSPACE_DIR, devices, apiSocket, access, port, local,
      allowHomeApp: allowed,
      readHomeSpend(id) {
        authorize(id);
        return selected.total(core.spend());
      },
      readHomeRuns(id) {
        authorize(id);
        return core.runs();
      },
    });
    return { port: server.port, localPort: server.localPort, close, healthy: core.healthy };
  } catch (error) {
    await close();
    throw error;
  }
}

function required(name: string) {
  const input = process.env[name]?.trim();
  if (!input) throw new Error("Missing service input");
  return input;
}

function localEndpoint(): LocalEndpoint | undefined {
  if (!process.env.ALFRED_HOME_LOCAL_ADDRESS) return;
  const address = required("ALFRED_HOME_LOCAL_ADDRESS");
  const port = Number(required("ALFRED_HOME_LOCAL_PORT"));
  const peers = required("ALFRED_HOME_LOCAL_PEERS").split(",");
  if (port < 1 || address === "127.0.0.1") throw new Error("Expected an approved LAN address");
  const credentials = required("CREDENTIALS_DIRECTORY");
  const cert = fs.readFileSync(join(credentials, "certificate"));
  const key = fs.readFileSync(join(credentials, "private-key"));
  return { address, port, peers, cert, key };
}

async function main() {
  process.umask(0o077);
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["init", "preview", "chat"].includes(mode ?? "")) {
    throw new Error("Expected init, preview or chat");
  }
  const source = required("ALFRED_HOME_SOURCE");
  const directory = required("ALFRED_HOME_DIR");
  if (directory === source || directory.startsWith(source + "/") || source.startsWith(directory + "/")) {
    throw new Error("Source and writer must be separate");
  }
  const selected = selectProfile(source, required("ALFRED_HOME_SNAPSHOT"), required("ALFRED_HOME_MODEL"),
    Number(required("ALFRED_HOME_MONTHLY_LIMIT_USD")));
  if (mode === "init") {
    const core = openCore({ ...selected, directory, apiKey: "", authorize: () => false }, true);
    await core.close();
    selected.provision(directory);
    return;
  }
  const access = new AccessVerifier({
    teamDomain: required("CF_ACCESS_TEAM_DOMAIN"),
    aud: required("CF_ACCESS_AUD"),
    ownerEmail: required("ALFRED_WORKBENCH_OWNER_EMAIL"),
    serviceClientId: required("CF_ACCESS_SERVICE_CLIENT_ID"),
  });
  let apiKey = "";
  if (mode === "chat") {
    const file = join(required("CREDENTIALS_DIRECTORY"), "openai");
    apiKey = fs.readFileSync(file, "utf8").trim();
    if (!/^[!-~]+$/.test(apiKey)) throw new Error("Expected a provider credential");
  }
  const port = Number(required("ALFRED_HOME_PORT"));
  if (port < 1) throw new Error("Choose a private listener");
  const local = localEndpoint();
  const instance = await serve({ selected, directory, access, port, apiKey, local }).finally(() => local?.key.fill(0));
  const stop = Promise.withResolvers<void>();
  process.once("SIGTERM", stop.resolve);
  process.once("SIGINT", stop.resolve);
  const heartbeat = setInterval(() => {
    if (!instance.healthy()) stop.reject(new Error("Home storage unavailable"));
  }, 5000);
  try {
    await stop.promise;
  } finally {
    clearInterval(heartbeat);
    await instance.close();
  }
}

if (import.meta.filename === process.argv[1]) {
  main().catch(() => {
    process.stderr.write("Home service unavailable. Verify the source, writer and selected profile.\n");
    process.exitCode = 1;
  });
}
