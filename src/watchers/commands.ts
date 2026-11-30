// The watcher commands of the command API (see WatcherCommands in src/api/server.ts) on the watcher store: the owner
// pauses, resumes and deletes watchers. There is no command that creates one.

import type { WatcherCommands } from "../api/server.ts";
import type { WatcherStore } from "./store.ts";

const NO_SUCH_WATCHER = "There is no such watcher.";

export function watcherCommands(store: WatcherStore): WatcherCommands {
  return {
    update({ watcherId, status }) {
      const watcher = store.setStatus(watcherId, status, "owner");
      return watcher ? { ok: true, body: { watcher } } : { ok: false, status: 404, error: NO_SUCH_WATCHER };
    },
    delete({ watcherId }) {
      return store.remove(watcherId) ? { ok: true, body: { deleted: watcherId } } : { ok: false, status: 404, error: NO_SUCH_WATCHER };
    },
  };
}
