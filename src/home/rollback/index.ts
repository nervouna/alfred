import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { inspectPairedHome } from "../core-recovery/paired.ts";
import { check } from "../core-recovery/selection.ts";
import { frozenMember, verifyJournalFiles } from "../journal/inspect.ts";
import { RunId } from "../journal/records.ts";

const selection = z.strictObject({
  directory: z.string(),
  homeId: z.uuid(),
  manifest: z.strictObject({
    version: z.literal(1), profile: z.literal("paired-text"), principal: z.literal("owner"), device: RunId,
    files: z.strictObject({ "commands.sqlite": frozenMember, "core.sqlite": frozenMember }),
  }),
});

function pin(input: unknown) {
  const selected = selection.parse(input);
  const { directory, homeId, manifest } = selected;
  const identity = verifyJournalFiles(directory, manifest.files);
  return {
    homeId,
    root: identity.root,
    read: () => inspectPairedHome(directory, manifest),
    verify() {
      check(isDeepStrictEqual(input, selected));
      check(isDeepStrictEqual(identity, verifyJournalFiles(directory, manifest.files)));
    },
  };
}

type History = ReturnType<typeof inspectPairedHome>;

function totals({ turns, spend }: History) {
  return { turns: turns.length, settledMicros: spend.settledMicros, outstandingMicros: spend.outstandingMicros };
}

function report(before: History, after: History) {
  check(before.principal === after.principal && before.device === after.device);
  check(isDeepStrictEqual(before.events, after.events.slice(0, before.events.length)));
  check(isDeepStrictEqual(before.turns, after.turns.slice(0, before.turns.length)));
  const earlier = totals(before);
  const later = totals(after);
  const delta = {
    turns: later.turns - earlier.turns,
    settledMicros: later.settledMicros - earlier.settledMicros,
    outstandingMicros: later.outstandingMicros - earlier.outstandingMicros,
  };
  const added = after.turns.slice(earlier.turns).map((turn, index) => {
    const offset = before.events.length + 3 * index;
    const last = after.events[offset + 2]!;
    return {
      runId: turn.receipt.runId,
      requestId: turn.request.source.id,
      attemptId: turn.charge.attemptId,
      acceptedEventId: after.events[offset]!.id,
      claimedEventId: after.events[offset + 1]!.id,
      replyEventId: last.kind === "done" ? last.id : null,
      settledMicros: turn.charge.actualMicros,
    };
  });
  const tail = after.events.at(-1)!;
  const unresolved = tail.kind === "waiting" ? [{
    runId: tail.runId,
    attemptId: after.turns.at(-1)!.charge.attemptId,
    waitingEventId: tail.id,
    decisionId: tail.decisionId,
    outstandingMicros: later.outstandingMicros,
  }] : [];
  return { earlier, later, delta, added, unresolved };
}

export function comparePairedHomes(earlier: unknown, later: unknown) {
  try {
    const a = pin(earlier);
    const b = pin(later);
    check(a.homeId === b.homeId && !isDeepStrictEqual(a.root, b.root));
    const before = a.read();
    a.verify();
    b.verify();
    const after = b.read();
    a.verify();
    b.verify();
    return report(before, after);
  } catch {
    throw new Error("Invalid paired home comparison");
  }
}
