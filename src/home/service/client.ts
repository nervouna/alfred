import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { connect } from "node:net";

import { EventSchema, type Event } from "../../api/schema.ts";

export const timeout = () => AbortSignal.timeout(15_000);

export function client(workbench: string, command: string, owner: { id: string; token: string }) {
  async function open(path: string, body?: object, token = owner.token, headers = {}) {
    const socketPath = path.startsWith("/api/") ? workbench : command;
    const credentials = socketPath === workbench ? { Authorization: "Bearer " + token } : {};
    const req = http.request({
      socketPath, method: body ? "POST" : "GET", path, signal: timeout(), agent: false,
      headers: { ...credentials, "Content-Type": "application/json", ...headers },
    });
    const response = once(req, "response");
    req.end(JSON.stringify(body));
    const [res] = await response;
    return res as http.IncomingMessage;
  }

  async function api(target: string, body?: object, token = owner.token, headers = {}) {
    const path = target.startsWith("/") ? target : "/api/" + target;
    const res = await open(path, body, token, headers);
    let text = "";
    res.setEncoding("utf8");
    for await (const part of res) text += part;
    return { status: res.statusCode, body: text && JSON.parse(text) };
  }

  async function replay(after = 0) {
    const response = await open("/api/events?after=999", undefined, owner.token, { "Last-Event-ID": String(after) });
    assert.equal(response.statusCode, 200);
    const events: Event[] = [];
    let pending = "";
    response.setEncoding("utf8");
    for await (const part of response) {
      pending += part;
      while (pending.includes("\n\n")) {
        const end = pending.indexOf("\n\n");
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (frame === ": ping") continue;
        if (frame === "event: caught-up\ndata: {}") return events;
        const event = EventSchema.parse(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
        assert.equal(event.id, after + events.length + 1);
        assert.equal(frame, "id: " + event.id + "\nevent: " + event.type + "\ndata: " + JSON.stringify(event));
        events.push(event);
      }
    }
    throw new Error("Stream ended before catch-up");
  }

  async function until(count: number) {
    const signal = timeout();
    for (;;) {
      signal.throwIfAborted();
      const health = await api("/health");
      assert.equal(health.status, 200);
      if (health.body.lastEventId >= count) {
        assert.deepEqual(health.body, { ok: true, lastEventId: count });
        return replay();
      }
    }
  }

  async function discard(body: object, dispatch: Promise<unknown>) {
    const socket = connect(workbench);
    try {
      await once(socket, "connect");
      const payload = JSON.stringify(body);
      socket.write([
        "POST /api/commands HTTP/1.1", "Host: localhost", "Content-Type: application/json",
        "Authorization: Bearer " + owner.token, "Content-Length: " + Buffer.byteLength(payload), "", payload,
      ].join("\r\n"));
      await dispatch;
      assert.equal(socket.readableFlowing, null);
    } finally {
      socket.destroy();
    }
  }

  return { api, replay, until, discard, open };
}
