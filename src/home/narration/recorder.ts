import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { MmxRunner } from "../../agent/image.ts";
import type { SpeechResult } from "../../speech.ts";

interface Attempt {
  id: string;
  text: string;
  voice: string;
  failed?: boolean;
}

export function recording(directory: string) {
  const calls: Parameters<MmxRunner>[] = [];
  const requests: string[] = [];
  const arrivals: { id: string; started: number; completed: number }[] = [];
  let completed = 0;
  let fail = false;
  let held: PromiseWithResolvers<void> | undefined;

  function release() {
    held?.resolve();
    held = undefined;
  }

  const run: MmxRunner = async (bin, args, options) => {
    const attempt = calls.push([bin, args.slice(), options]);
    const part = args[6]!;
    assert.match(basename(part), /^[a-f0-9]{64}\.mp3\.\d+\.part$/);
    assert.equal(part, join(directory, basename(part)));
    writeFileSync(part, Buffer.from([0, attempt, 255]));
    if (held) await held.promise;
    completed++;
    if (fail) {
      fail = false;
      return { exitCode: 7, stdout: "synthetic internal payload", stderr: "synthetic private diagnostic" };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  };

  function observe(speak: (id: string) => Promise<SpeechResult>) {
    return (id: string) => {
      requests.push(id);
      const result = speak(id);
      if (held) {
        arrivals.push({ id, started: calls.length, completed });
        if (arrivals.length === 2) release();
      }
      return result;
    };
  }

  function check(expected: Attempt[]) {
    assert.equal(calls.length, expected.length);
    assert.equal(completed, expected.length);
    const files: string[] = [];
    for (const [index, { id, text, voice, failed }] of expected.entries()) {
      const key = createHash("sha256").update(JSON.stringify([id, voice])).digest("hex");
      const name = key + ".mp3";
      const file = join(directory, name);
      assert.deepEqual(calls[index], [process.execPath, [
        "speech", "synthesize", "--text=" + text, "--voice", voice, "--out", file + "." + process.pid + ".part",
        "--format", "mp3", "--non-interactive", "--quiet", "--output", "json",
      ], { timeoutMs: 120_000 }]);
      if (failed) continue;
      files.push(name);
      assert.deepEqual(readFileSync(file), Buffer.from([0, index + 1, 255]));
    }
    const actual = existsSync(directory) ? readdirSync(directory) : [];
    assert.deepEqual(actual.sort(), files.sort());
  }

  return {
    requests, run, observe, check, release,
    holdPair() {
      held = Promise.withResolvers<void>();
      return { arrivals, release };
    },
    failNext() { fail = true; },
  };
}
