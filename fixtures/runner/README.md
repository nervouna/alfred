# Runner protocol fixtures

JSON examples of the messages in [docs/computers.md](../../docs/computers.md). Alfred's parser is `src/computers/protocol.ts`; its test (`src/computers/protocol.test.ts`) reads every file here, and the runner's tests will parse the same files without zod.

- `down/`: messages Alfred writes to the stream, one file per message shape. Each file is one line of the stream.
- `up/`: batches the runner POSTs to `/runner/results`. Each file is a whole body.
- `invalid/`: off-schema files named `down-<case>.json` or `up-<case>.json`; the parser of that direction must refuse each.

Files are pretty-printed JSON with a 2-space indent and a trailing newline.
