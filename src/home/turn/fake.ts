import type { LocalScript, Response, Runtime } from "./runtime.ts";

export function fakeRuntime(script: LocalScript): Runtime {
  const pending = new Map<string, Extract<Response, { kind: "write" }>>();
  return {
    async drive(host) {
      const { requestId, destination, signal } = host;
      for (let round = 0; round < 2 && !signal.aborted; round++) {
        const write = pending.get(requestId);
        if (write) {
          const result = await host.write(write.input, "main");
          if (result.outcome === "waiting") return { kind: "parked" };
          pending.delete(requestId);
        }
        let response: Response | undefined;
        const allowed = await host.dispatch(destination, (request) => ({
          boundMicros: 10,
          async invoke() {
            response = await script({
              ...destination, messages: [{ role: "user", content: JSON.stringify(request.facts) }], options: {},
            }, signal);
            return { response, micros: 10 };
          },
        }));
        if (!allowed || !response || response.kind === "refusal") break;
        if (response.kind === "answer") {
          host.stream(response.text);
          return response;
        }
        if (response.kind === "read") {
          if (!host.read(response.input, "main", "read." + requestId)) break;
        } else if (response.kind === "write") {
          pending.set(requestId, response);
        } else {
          break;
        }
      }
      return { kind: "interrupted" };
    },
    async abort(host) { pending.delete(host.requestId); },
  };
}
