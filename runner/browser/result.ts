// The result `alfred-browse` prints: one JSON object and a newline.

export const MAX_TEXT_BYTES = 48 * 1024;
export const MAX_RESULT_BYTES = 900 * 1024;
export const MAX_REFUSED = 10;
export const JPEG_QUALITIES = [70, 50, 30, 15];

export interface ElementInfo {
  role: string;
  name: string;
  value?: string;
  disabled?: true;
}

export interface StepResult {
  step: string;
  ok: boolean;
  reason?: string;
  candidates?: string[];
}

export interface Refused {
  kind: string;
  url?: string;
  reason: string;
}

export interface Result {
  url: string;
  status: number;
  title: string;
  text: string;
  textCut: boolean;
  elements: ElementInfo[];
  elementsCut: boolean;
  steps: StepResult[];
  refused: Refused[];
  timedOut: boolean;
  screenshot?: string;
  screenshotLeftOut?: string;
}

/** At most `maxBytes` bytes of UTF-8, ended on a whole character. */
export function cutText(text: string, maxBytes: number = MAX_TEXT_BYTES): { text: string; cut: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  // A continuation byte (10xxxxxx) belongs to the character before it.
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

const printed = (result: Result): string => `${JSON.stringify(result)}\n`;
const size = (result: Result): number => Buffer.byteLength(printed(result));

/**
 * The text of the result, with the picture added when the whole fits `limit` bytes as printed.
 * `capture(quality)` takes the picture as base64 JPEG, or says why it could not (undefined).
 * The picture's quality goes down step by step; when no step fits, it is left out and says why.
 */
export async function fit(base: Result, capture: ((quality: number) => Promise<string | undefined>) | undefined, limit: number = MAX_RESULT_BYTES): Promise<string> {
  const result: Result = { ...base };
  // The text goes first if the rest alone is too long: its escaped form can be several times its size.
  while (size(result) > limit && result.text.length > 0) {
    result.text = cutText(result.text, Math.floor(Buffer.byteLength(result.text) / 2)).text;
    result.textCut = true;
  }
  if (capture !== undefined) {
    let reason = "the picture could not be taken";
    for (const quality of JPEG_QUALITIES) {
      const picture = await capture(quality);
      if (picture === undefined) break;
      reason = "the picture is too large for the result";
      if (size({ ...result, screenshot: picture }) <= limit) {
        result.screenshot = picture;
        reason = "";
        break;
      }
    }
    if (reason !== "") result.screenshotLeftOut = reason;
  }
  return printed(result);
}
