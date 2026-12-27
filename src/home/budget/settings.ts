import { TurnHome, type HomeOptions } from "../turn/index.ts";
import type { OwnerSpend } from "./index.ts";

export function openHomeWithSpend(options: HomeOptions) {
  const { policy } = options;
  let read: (() => OwnerSpend) | undefined;
  const home = new TurnHome({
    ...options,
    policy: {
      now: () => policy.now(),
      limits: ownerId => policy.limits(ownerId),
      bindOwnerSpend(supplier) { read = supplier; },
    },
  });
  function readHomeSpend(deviceId: string) {
    if (!read || !home.authorizeApp(deviceId)) throw new Error("Owner session closed");
    const totals = read();
    if (!home.authorizeApp(deviceId)) throw new Error("Owner session closed");
    return totals;
  }
  return { home, readHomeSpend };
}
