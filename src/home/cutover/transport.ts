import type { AccessVerifier } from "../../workbench/access.ts";
import type { DeviceStore } from "../../workbench/devices.ts";
import { startPairedTLS, startWorkbench, type HomeReaders, type LocalEndpoint } from "../../workbench/server.ts";

export { isHomeApp } from "../../workbench/devices.ts";

interface HomeWorkbenchOptions extends HomeReaders {
  workspace: string;
  devices: DeviceStore;
  apiSocket: string;
  access: AccessVerifier;
  port: number;
  local?: LocalEndpoint;
}

export async function startHomeWorkbench(options: HomeWorkbenchOptions) {
  const { workspace, devices, apiSocket, access, port, local, readHomeSpend, readHomeRuns, allowHomeApp } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Home listener port");
  const shared = { workspace, devices, apiSocket, readHomeSpend, readHomeRuns, allowHomeApp };
  const remote = await startWorkbench({
    ...shared, appOnly: true, tcp: { host: "127.0.0.1", access, port },
  });
  try {
    const address = remote.tcpAddress;
    if (address?.address !== "127.0.0.1") throw new Error("Home requires a loopback listener");
    const direct = local && await startPairedTLS(local, shared);
    return {
      port: address.port, localPort: direct?.port,
      async close() {
        await Promise.all([remote(), direct?.close()]);
      },
    };
  } catch (error) {
    await remote();
    throw error;
  }
}
