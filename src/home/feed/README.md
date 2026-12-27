# App feed

One trusted home writer owns a paired app, its gateway deliveries and a dedicated store event log. The host supplies those objects, three stable opaque identities for the owner and the two histories, and a private database path. It must change the corresponding identity when it replaces a history. Neither source exposes an immutable generation identifier. Only the host can attest to that association.

Use `create` once for a fresh cursor namespace. At most one source may already have events, whose IDs are preserved. Use `resume` on every subsequent open. The database contains the binding digest, sequence length, source positions and fingerprints of public events. Replay depends on both original histories. A missing index, mismatched binding or changed prefix requires restoring matching evidence before serving that cursor again.

An observation commits a whole contiguous source tail before handing any of it to listeners. After downtime one source may have advanced. If both advanced, the order between them is unknown. Stop and recover a consistent set of inputs or explicitly retire the old cursors. Never infer order from timestamps or silently create another index.

Pass the feed as the command server's `events` and keep its device checks in place. The host handles synchronous failures directly and must supply a synchronous `onError` for subscription errors. A throwing listener is detached. A source or storage error closes the feed, and the host must stop the server and its streams. Close the server and feed before releasing the source objects.

Only the attached writer signals changes. A write through a different log object can be discovered on a read or reopen. Page requests are bounded, although the existing JSONL log internally scans its file. Provisional text is best effort for the active home run, with no ID or replay. There is no migration of existing app cursors, live service wiring or recovery of changes a source never logged.
