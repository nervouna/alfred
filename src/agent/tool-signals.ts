/** The signal the SDK gives a tool call, in the `extra` argument of its handler: aborted when the turn is interrupted. */
export function callSignal(extra: unknown): AbortSignal | undefined {
  const own = (extra as { signal?: unknown } | undefined)?.signal;
  return own instanceof AbortSignal ? own : undefined;
}

/** The run's signal and a call's own, together: a tool stops when either aborts. */
export function anySignal(run: AbortSignal | undefined, call: AbortSignal | undefined): AbortSignal | undefined {
  if (!run) return call;
  return call ? AbortSignal.any([run, call]) : run;
}
