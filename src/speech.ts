// Reading a reply aloud: the server turns one stored reply into MP3 with MiniMax's
// speech model through the mmx CLI (image.ts runs it the same way), on the owner's
// own plan. The text sent is derived here from the stored message, never taken from
// a request. MiniMax bills every request, so a message is synthesized at most once:
// concurrent requests share one call, a finished result is a file in the state dir,
// and a failed call is neither cached nor retried.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { MMX_BIN, runMmx } from "./agent/image.ts";
import type { MmxRunner } from "./agent/image.ts";
import type { Event } from "./api/schema.ts";
import type { EventLog } from "./events.ts";
import { describeError, log } from "./log.ts";
import { spokenText } from "./spoken-text.ts";
import { STATE_DIR } from "./store.ts";

/**
 * The one voice replies are read in: a Mandarin voice, which also reads the English in a mixed reply.
 * The owner chose it on 2026-12-17 (#647) from eight Mandarin voices, for an elderly butler.
 */
export const SPEECH_VOICE = "Chinese (Mandarin)_Radio_Host";
/**
 * The voices the owner may choose from (the `speechVoice` setting, #648), each with a Chinese label that only translates the
 * id's own name. The ids are those `mmx speech voices` lists; the first is the default and the last the voice before #647.
 * The server's settings carry this list, so the app holds no voice names of its own.
 */
export const SPEECH_VOICES: readonly { id: string; label: string }[] = [
  { id: SPEECH_VOICE, label: "电台主持" },
  { id: "Chinese (Mandarin)_Male_Announcer", label: "男播音员" },
  { id: "Chinese (Mandarin)_Gentleman", label: "绅士" },
  { id: "Chinese (Mandarin)_Gentle_Senior", label: "温和长者" },
  { id: "Chinese (Mandarin)_Humorous_Elder", label: "风趣长者" },
  { id: "Chinese (Mandarin)_Kind-hearted_Elder", label: "慈祥长者" },
  { id: "Chinese (Mandarin)_Reliable_Executive", label: "可靠主管" },
  { id: "Chinese (Mandarin)_Sincere_Adult", label: "真诚成年人" },
  { id: "Chinese (Mandarin)_Lyrical_Voice", label: "抒情" },
  { id: "Chinese (Mandarin)_News_Anchor", label: "新闻主播" },
];
/** Cached replies kept, whatever their voice; the oldest go first. */
export const SPEECH_CACHE_FILES = 200;
const TIMEOUT_MS = 2 * 60_000;
const ERROR_TEXT_LIMIT = 300;

export type SpeechResult = { status: 200; audio: Buffer } | { status: 404 | 422 | 503; error: string };

export interface SpeechOptions {
  events: Pick<EventLog, "readSince">;
  /** Where finished MP3s are kept, one file per message and voice. */
  dir?: string;
  bin?: string;
  run?: MmxRunner;
  /** The voice a request is read in, asked once at each request. By default the built-in one. */
  voice?: () => string;
  timeoutMs?: number;
  maxFiles?: number;
}

export const defaultSpeechDir = (): string => path.join(STATE_DIR, "speech");

/** The reply with this message id, from the first message.created event that carries it. */
function findMessage(events: Pick<EventLog, "readSince">, id: string) {
  for (const event of events.readSince(0, Number.MAX_SAFE_INTEGER)) {
    if (event.type === "message.created" && event.data.id === id) return (event as Extract<Event, { type: "message.created" }>).data;
  }
  return undefined;
}

function clip(text: string): string {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length <= ERROR_TEXT_LIMIT ? t : `${t.slice(0, ERROR_TEXT_LIMIT)}…`;
}

/** Synthesizes replies on demand. The returned function answers one message id. */
export function createSpeech(opts: SpeechOptions): (id: string) => Promise<SpeechResult> {
  const { events, dir = defaultSpeechDir(), bin = MMX_BIN, run = runMmx, voice = () => SPEECH_VOICE, timeoutMs = TIMEOUT_MS, maxFiles = SPEECH_CACHE_FILES } = opts;
  // A call and a cache file belong to a message and a voice: the same reply in another voice is another file and another call.
  const inflight = new Map<string, Promise<SpeechResult>>();
  const cacheFile = (id: string, voiceId: string) => path.join(dir, `${crypto.createHash("sha256").update(JSON.stringify([id, voiceId])).digest("hex")}.mp3`);

  // A call that was cut short by a crash leaves its partial file behind.
  try {
    for (const name of fs.readdirSync(dir)) if (name.endsWith(".part")) fs.rmSync(path.join(dir, name), { force: true });
  } catch {
    // No cache directory yet.
  }

  function evict(): void {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".mp3"))
        .map((name) => ({ file: path.join(dir, name), at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => a.at - b.at);
      for (const { file } of files.slice(0, Math.max(0, files.length - maxFiles))) fs.rmSync(file, { force: true });
    } catch (err) {
      log.warn(`speech: trimming the cache failed: ${describeError(err)}`);
    }
  }

  async function synthesize(id: string, voiceId: string, text: string): Promise<SpeechResult> {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
    } catch {
      log.warn(`speech ${id}: no mmx executable at ${bin}`);
      return { status: 503, error: "Speech synthesis is not set up on this server." };
    }
    const target = cacheFile(id, voiceId);
    const part = `${target}.${process.pid}.part`;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const characters = Array.from(text).length;
    const started = Date.now();
    const secs = () => ((Date.now() - started) / 1000).toFixed(1);
    try {
      // --text= keeps a text that starts with a dash from being read as a flag.
      const args = ["speech", "synthesize", `--text=${text}`, "--voice", voiceId, "--out", part, "--format", "mp3", "--non-interactive", "--quiet", "--output", "json"];
      let result;
      try {
        result = await run(bin, args, { timeoutMs });
      } catch (err) {
        log.warn(`speech ${id}: mmx did not start: ${describeError(err)}`);
        return { status: 503, error: "Speech synthesis is not set up on this server." };
      }
      if (result.killed || result.exitCode !== 0) {
        const why = result.killed === "timeout" ? `timed out after ${secs()}s` : result.killed ? "was stopped" : `exit ${result.exitCode}`;
        const detail = clip((result.stderr || result.stdout).replaceAll(text, "…"));
        log.warn(`speech ${id}: ${characters} characters, mmx failed (${why}) after ${secs()}s${detail ? `: ${detail}` : ""}`);
        return { status: 503, error: `Speech synthesis failed (${why}).` };
      }
      let size = 0;
      try {
        size = fs.statSync(part).size;
      } catch {
        // No file.
      }
      if (size === 0) {
        log.warn(`speech ${id}: ${characters} characters, mmx wrote no audio after ${secs()}s`);
        return { status: 503, error: "Speech synthesis failed (no audio)." };
      }
      fs.renameSync(part, target);
      log.info(`speech ${id}: ${characters} characters, ${size} bytes in ${secs()}s`);
      evict();
      return { status: 200, audio: fs.readFileSync(target) };
    } finally {
      fs.rmSync(part, { force: true });
    }
  }

  return async (id) => {
    const message = findMessage(events, id);
    if (!message || message.direction !== "out") return { status: 404, error: "There is no such reply." };
    if (message.error !== undefined) return { status: 422, error: "A reply that failed is not read." };
    const text = spokenText(message.text);
    if (text === null) return { status: 422, error: "There is nothing to read in this reply." };
    // The voice is the one set now; a reply cached in another voice is not played for this request.
    const voiceId = voice();
    const key = JSON.stringify([id, voiceId]);
    // From here to the registration nothing awaits, so two requests cannot both start a call.
    try {
      return { status: 200, audio: fs.readFileSync(cacheFile(id, voiceId)) };
    } catch {
      // Not synthesized yet.
    }
    let call = inflight.get(key);
    if (!call) {
      call = synthesize(id, voiceId, text)
        .catch((err: unknown): SpeechResult => {
          log.error(`speech ${id}: ${describeError(err)}`);
          return { status: 503, error: "Speech synthesis failed." };
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, call);
    }
    return call;
  };
}
