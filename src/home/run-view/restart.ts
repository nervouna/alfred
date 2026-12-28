import assert from "node:assert/strict";
import { once } from "node:events";

import { open } from "./app-fixture.ts";
import { openAppRunView } from "./index.ts";

const [options] = await once(process, "message");
const session = open(options, "resume");
try {
  const view = await openAppRunView(process.env.ALFRED_STATE_DIR!, session.feed);
  try {
    const { url } = await session.serve(view);
    const finished = once(process, "message");
    process.send?.(url);
    await finished;
    assert.equal(view.error, undefined);
  } finally {
    view.close();
  }
} finally {
  await session.close();
}
assert.deepEqual(session.calls, []);
