import type { ServerResponse } from "node:http";

import type { ApiOptions } from "../../api/server.ts";
import { BatchSchema } from "../../computers/protocol.ts";
import { log } from "../../log.ts";
import type { ScratchComputer } from "../turn/computer.ts";

export function runnerChannel({ id, hub }: ScratchComputer, notify: (live?: () => boolean) => void) {
  let stream: ServerResponse | undefined;
  let reported = false;
  let closed = false;

  function detach() {
    stream?.off("close", detach);
    stream = undefined;
    notify();
  }

  const computers: NonNullable<ApiOptions["computers"]> = {
    attach(computerId, response, name) {
      hub.attach(computerId, response, name);
      if (closed || computerId !== id) return;
      detach();
      stream = response;
      reported = false;
      response.once("close", detach);
    },
    receive(computerId, json) {
      const reply = hub.receive(computerId, json);
      const current = stream;
      if (!current || reported || computerId !== id || reply.status !== 200 || reply.body.duplicate) return reply;
      const batch = BatchSchema.safeParse(json);
      if (!batch.success || batch.data.events[0]?.type !== "report") return reply;
      reported = true;
      try {
        notify(() => stream === current && !current.destroyed && !current.writableEnded && hub.online(id));
      } catch {
        log.error("Home computer return unavailable");
      }
      return reply;
    },
  };

  function close() {
    closed = true;
    detach();
  }
  return { computers, close };
}
