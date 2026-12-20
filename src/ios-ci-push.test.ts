import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { drivePush } from "../scripts/ios-ci/driver.ts";

const foreground = "AlfredUITests/PushUITests/testNotificationsFollowTheForegroundRuleAndATapOpensTheChatAtItsMessage";
const question = "AlfredUITests/PushUITests/testTappingAnActionOfAQuestionNotificationAnswersItInTheBackground";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = (name: string) => writeFileSync(join(dir, name), "", { flag: "wx" });
  const has = (name: string) => existsSync(join(dir, name));
  const exits: number[] = [];
  writeFileSync(join(dir, "payload.json"), "{}");
  marker("ready-1");
  return { dir, marker, has, exits };
}

test("a stale acknowledgement blocks the first delivery", async t => {
  const { dir, marker, exits } = setup(t);
  marker("sent-1");
  await assert.rejects(drivePush(question, dir, exits, async () => {
    marker("done");
    return 0;
  }, () => true, AbortSignal.timeout(2000), 1));
  assert.deepEqual(exits, []);
});

test("a missing ready marker cannot complete a five-send history", async t => {
  const { dir, marker, exits } = setup(t);
  await assert.rejects(drivePush(foreground, dir, exits, async () => {
    if (exits.length < 4) marker("ready-" + (exits.length + 2));
    else {
      rmSync(join(dir, "ready-5"));
      marker("done");
    }
    return 0;
  }, () => true, AbortSignal.timeout(2000), 1));
  assert.deepEqual(exits, [0, 0, 0, 0, 0]);
});
