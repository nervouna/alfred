// The one place the grant store and the job hub meet: a grant the owner withdraws, or lowers from `operate` to
// `observe`, stops that bot's long jobs on that computer at once (docs/computers.md, "Grants"). Long jobs outlive the
// run that started them, and a bot without a grant is offered no tool, so nothing else could reach them.

import type { ComputerAccess } from "./access.ts";
import { reducesAccess } from "./access.ts";
import type { JobHub } from "./hub.ts";

/** Wires the store to the hub. Returns the function that unwires it. */
export function cancelJobsOnReducedAccess(access: ComputerAccess, hub: Pick<JobHub, "cancelLongOf">): () => void {
  return access.onChange((change) => {
    if (reducesAccess(change)) hub.cancelLongOf(change.botId, change.computerId);
  });
}
