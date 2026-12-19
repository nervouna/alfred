import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { digest } from "../scripts/ios-ci/host.ts";

const chunk = 256 * 1024;

function snapshot(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "node_modules");
  fs.mkdirSync(dir);
  const file = join(dir, "tool");
  fs.symlinkSync("tool", join(dir, "bin"));
  return { root, file };
}

function originalDigest(file: string) {
  const hash = createHash("sha256");
  hash.update("\0node_modules\0node_modules/bin\0");
  hash.update(fs.realpathSync(file));
  hash.update("node_modules/tool\0" + fs.statSync(file).size + "\0");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

test("controller snapshots preserve the original byte stream across chunk boundaries", t => {
  const { root, file } = snapshot(t);
  for (const length of [0, chunk, 2 * chunk, 16 * chunk + 7]) {
    const data = Buffer.alloc(length, Buffer.from([0, 255, 128, 1, 42]));
    fs.writeFileSync(file, data);
    assert.equal(digest(root, "controller"), originalDigest(file));
  }
});

test("each verification reads the tail again even when size and timestamps match", t => {
  const { root, file } = snapshot(t);
  const data = Buffer.alloc(2 * chunk + 1);
  fs.writeFileSync(file, data);
  fs.utimesSync(file, 100, 100);
  const before = digest(root, "controller");
  data[2 * chunk] = 255;
  fs.writeFileSync(file, data);
  fs.utimesSync(file, 100, 100);
  const after = digest(root, "controller");
  assert.notEqual(after, before);
  assert.equal(after, originalDigest(file));
});

test("verification reuses one bounded buffer and closes the file", t => {
  const { root, file } = snapshot(t);
  fs.writeFileSync(file, Buffer.alloc(16 * chunk + 7));
  const reads = t.mock.method(fs, "readSync");
  digest(root, "controller");
  const calls = reads.mock.calls;
  assert.ok(calls.length >= 17);
  const [fd, buffer] = calls[0]!.arguments;
  assert.ok(buffer.byteLength <= chunk);
  for (const call of calls) assert.equal(call.arguments[1], buffer);
  assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
});

for (const failure of ["early EOF", "short read", "read error", "extra byte"]) {
  test(`verification rejects an unexpected ${failure} and closes the file`, t => {
    const { root, file } = snapshot(t);
    fs.writeFileSync(file, Buffer.alloc(2 * chunk));
    const reads = t.mock.method(fs, "readSync");
    reads.mock.mockImplementationOnce(() => {
      if (failure === "read error") throw new Error("read failed");
      return failure === "early EOF" ? 0 : 1;
    }, failure === "extra byte" ? 2 : 1);
    const expected = failure === "read error" ? /read failed/ : /Prerequisite unavailable/;
    assert.throws(() => digest(root, "controller"), expected);
    const [fd] = reads.mock.calls[0]!.arguments;
    assert.throws(() => fs.fstatSync(fd), { code: "EBADF" });
  });
}
