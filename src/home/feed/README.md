# App feed

One trusted home writer owns a paired app, its gateway deliveries and a dedicated store event log. The host supplies those objects, three stable opaque identities for the owner and the two histories, and a private database path. It must change the corresponding identity when it replaces a history. Neither source exposes an immutable generation identifier. Only the host can attest to that association.

Use `create` once for a fresh cursor namespace and `resume` on every subsequent open. Preserve the private index together with both original histories. Restore matching evidence before serving a damaged cursor again.

After downtime one source may have advanced. If both advanced, the order between them is unknown. Recover a consistent set of inputs or explicitly retire the old cursors.

Pass the feed as the command server's `events` and keep its device checks in place. Handle synchronous failures directly and supply a synchronous `onError` for subscription errors. If a source or storage error closes the feed, stop the server and its streams. Close the server and feed before releasing the source objects.

Only the attached writer signals changes. A write through a different log object may wait for a read or reopen. Provisional text is best effort. A change that never reached its source log cannot be recovered.
