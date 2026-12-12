// In-process MCP tools that let the agent reach the owner and act on the workspace.

import fs from "node:fs";
import path from "node:path";

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import type { DeliveredDocument, Outbound } from "../channels.ts";
import { botHome } from "../bots/home.ts";
import { type Documents, deliverDocument } from "../documents/register.ts";
import type { ReplyRefusal } from "../documents/store.ts";
import { humanSize } from "../files.ts";
import { describeError, log } from "../log.ts";
import { PDF_SOURCE_EXTS, isRendererMissing, renderPdf } from "../pdf.ts";
import { readRunLog } from "../runs.ts";
import type { RunRecorder } from "../runs.ts";
import { SPEND_GROUPS, TOKEN_CLASSES, formatSpendReport, querySpend, readExternalSpend, spendPeriod } from "../spend.ts";
import { MAX_QUIET_NOTE_CHARS } from "../api/schema.ts";
import { WORKSPACE_DIR } from "../store.ts";
import { resolveInside } from "./guard.ts";
import { ASPECT_RATIOS, MAX_IMAGES_PER_CALL, MAX_IMAGES_PER_TASK, createImageGenerator } from "./image.ts";
import { externalServersForRun } from "./external.ts";
import { saveMedia } from "./media.ts";
import { defaultOutputDir } from "./outputs.ts";
import { QUESTION_HOOK_TIMEOUT_SECONDS } from "./questions.ts";

export const ALFRED_TOOL_NAMES = ["mcp__alfred__deliver", "mcp__alfred__move_file", "mcp__alfred__render_pdf", "mcp__alfred__generate_image"];
/** The tool a run has only when the owner's configuration offers it a media tool (external.ts: mediaOffer). */
export const MEDIA_TOOL_NAMES = ["mcp__alfred__save_media"];
/** The tool only a chat run has: read-only, and denied to subagents (subagents.ts). */
export const SPEND_TOOL_NAMES = ["mcp__alfred__spend_query"];
/** The tool only the main agent of a task run has (subagents.ts denies it to subagents). */
export const QUIET_TOOL_NAMES = ["mcp__alfred__end_quietly"];
/** The tools only a revision run has, beside ALFRED_TOOL_NAMES. */
export const REVISION_TOOL_NAMES = ["mcp__alfred__reply_annotation"];

/** deliver refuses a file over this size. */
const DELIVER_MAX_BYTES = 100 * 1024 * 1024;

export function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/** Workspace-relative form of a path resolveInside returned. */
function relPath(real: string): string {
  return path.relative(fs.realpathSync(WORKSPACE_DIR), real);
}

/** The signal the SDK gives a tool call, in the `extra` argument of its handler: aborted when the turn is interrupted. */
export function callSignal(extra: unknown): AbortSignal | undefined {
  const own = (extra as { signal?: unknown } | undefined)?.signal;
  return own instanceof AbortSignal ? own : undefined;
}

/** The run's signal and a call's own, together: a tool stops when either aborts. */
export function anySignal(run: AbortSignal | undefined, call: AbortSignal | undefined): AbortSignal | undefined {
  if (!run) return call;
  return call ? AbortSignal.any([run, call]) : run;
}

/** How a run's media tools differ from the default: the URL prefixes save_media accepts (without them there is no save_media), whether Alfred's own mmx image tool is there, and the size limit. */
export interface MediaToolOptions {
  mediaOrigins?: readonly string[];
  generateImage?: boolean;
  mediaMaxBytes?: number;
}

/**
 * Alfred's tools, bound to the channel a run delivers on, for the duration of the run. Each one stops when
 * `signal` aborts (the run is stopped) or when its own call's signal does (the turn is interrupted). `run`
 * records the files they write, and gives a delivery its run and task. `documents` is the history of the workspace and
 * the document store: with it, a file delivered becomes a document, and a file moved takes its document along.
 * `revision` is set for a revision run, whose `run` is its record: it also gets reply_annotation.
 */
export function alfredToolDefinitions(
  out: Outbound,
  signal?: AbortSignal,
  run?: RunRecorder,
  documents?: Documents,
  revision = false,
  chat = false,
  media: MediaToolOptions = {},
  quiet = false,
) {
  const deliver = tool(
    "deliver",
    "Deliver a file from the workspace to the owner in the app. A delivered file becomes a document the owner can annotate in the app. Revise a delivered document in place, under the same path, since every version is kept: change the file and deliver it again, and do not write a copy under a new name. The app opens Markdown, PDF, images, video, text files and HTML reports; an HTML report opens in a sandbox where inline scripts and SVG charts work, with no network access.",
    {
      path: z.string().describe("File path, relative to the workspace or absolute inside it"),
      caption: z.string().optional().describe("Short message sent just before the file: what matters in it. Never only a title, a name or a date; leave it out rather than write one."),
    },
    async ({ path: p, caption }, extra) => {
      // Checked before anything is delivered: a delivery that has started goes on to the end.
      if (anySignal(signal, callSignal(extra))?.aborted) return fail("The task was stopped; the file was not sent.");
      const real = resolveInside(WORKSPACE_DIR, p);
      if (!real) return fail(`${p} is outside the workspace.`);
      // A bot's run delivers only from its home (#293): its document is revised later by the same bot, in place, and a file
      // outside the home is one no revision can change. The check follows links and `..`, as resolveInside does.
      if (run?.record.botId) {
        const home = botHome(run.record.botId);
        const homeReal = resolveInside(WORKSPACE_DIR, home);
        if (!homeReal || (real !== homeReal && !real.startsWith(homeReal + path.sep))) {
          return fail(`${p} is outside ${home}/, the bot's home, so it was not delivered. Copy the file into ${home}/ (for example ${home}/reports/) first and deliver the copy.`);
        }
      }
      // A revision run's document is posted as its revised version when the run ends. Delivered here, it would be a delivered
      // version that the undo cannot take back, and the owner would get it twice.
      if (run?.record.documentId !== undefined && documents?.store.get(run.record.documentId)?.path === relPath(real)) {
        return fail("Alfred posts the revised document itself when this run ends; do not deliver it.");
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(real);
      } catch {
        return fail(`${p} does not exist.`);
      }
      if (!stat.isFile()) return fail(`${p} is not a file.`);
      if (stat.size > DELIVER_MAX_BYTES) return fail(`${p} is ${humanSize(stat.size)}, over the ${humanSize(DELIVER_MAX_BYTES)} limit.`);
      // Quiet and delivery exclude each other: the run's recorder holds which came first (see RunRecorder.endQuietly).
      const refusal = run?.beginDelivery();
      if (refusal !== undefined) return fail(refusal);
      // The file becomes a document, or a new version of one. If that fails the file is still sent, without a document.
      let document: DeliveredDocument | undefined;
      if (documents) {
        try {
          document = await deliverDocument(documents, { path: relPath(real), abs: real, size: stat.size, runId: run?.id, taskId: run?.record.taskId, botId: run?.record.botId });
        } catch (err) {
          log.warn(`registering ${relPath(real)} as a document failed, delivering it without one: ${describeError(err)}`);
        }
      }
      let sent = false;
      try {
        const kind = await out.file(real, caption, document);
        sent = true;
        log.info(`agent delivered ${relPath(real)} as ${kind}${document ? ` (document ${document.documentId}, version ${document.version.slice(0, 8)})` : ""}`);
        return ok(`Delivered ${path.basename(real)} (${humanSize(stat.size)}) to the user as ${kind}.`);
      } catch (err) {
        const error = describeError(err);
        log.warn(`sending ${relPath(real)} failed: ${error}`);
        return fail(`Sending failed: ${error}. The file stays in the workspace. Do not retry; say in your reply that it did not arrive and where it is.`);
      } finally {
        run?.deliveryEnded(sent);
      }
    },
  );

  const moveFile = tool(
    "move_file",
    "Move or rename a file or directory inside the workspace. Parent directories are created as needed; existing targets are never overwritten. To delete, move into .trash/.",
    {
      from: z.string().describe("Existing path, relative to the workspace"),
      to: z.string().describe("New path, relative to the workspace"),
    },
    async ({ from, to }, extra) => {
      if (anySignal(signal, callSignal(extra))?.aborted) return fail("The task was stopped; nothing was moved.");
      const src = resolveInside(WORKSPACE_DIR, from);
      const dst = resolveInside(WORKSPACE_DIR, to);
      if (!src || !dst) return fail("Both paths must be inside the workspace.");
      if (src === fs.realpathSync(WORKSPACE_DIR)) return fail("Cannot move the workspace itself.");
      if (!fs.existsSync(src)) return fail(`${from} does not exist.`);
      if (fs.existsSync(dst)) return fail(`${to} already exists.`);
      if (dst.startsWith(src + path.sep)) return fail("Cannot move a directory into itself.");
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      const [fromRel, toRel] = [relPath(src), relPath(dst)];
      run?.moved(fromRel, toRel);
      // The move is done whatever happens to the documents: the store is told, and a failure there is only logged.
      try {
        documents?.store.move(fromRel, toRel);
      } catch (err) {
        log.warn(`moving the documents under ${fromRel} to ${toRel} failed: ${describeError(err)}`);
      }
      return ok(`Moved ${from} to ${to}.`);
    },
  );

  const renderPdfTool = tool(
    "render_pdf",
    "Convert a Markdown or HTML file in the workspace to an A4 PDF with page numbers. Only images, stylesheets and fonts inside the workspace load (reference them by relative path, e.g. ../images/<date>/cover.jpg from reports/); network URLs, files outside the workspace, iframes, embeds and scripts are blocked, so draw charts as inline SVG. Deliver the result with deliver.",
    {
      source: z.string().describe("Markdown (.md) or HTML (.html) file, relative to the workspace"),
      output: z.string().optional().describe("PDF path relative to the workspace; defaults to the source path with .pdf"),
    },
    async ({ source, output }, extra) => {
      const stop = anySignal(signal, callSignal(extra));
      if (stop?.aborted) return fail("The task was stopped; the PDF was not rendered.");
      const src = resolveInside(WORKSPACE_DIR, source);
      if (!src) return fail(`${source} is outside the workspace.`);
      if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return fail(`${source} is not an existing file.`);
      if (!PDF_SOURCE_EXTS.has(path.extname(src).toLowerCase())) return fail("Only .md and .html files can be rendered.");
      const outRel = output ?? `${source.slice(0, source.length - path.extname(source).length)}.pdf`;
      const out = resolveInside(WORKSPACE_DIR, outRel);
      if (!out) return fail(`${outRel} is outside the workspace.`);
      if (path.extname(out).toLowerCase() !== ".pdf") return fail("The output must end in .pdf.");
      try {
        const { bytes } = await renderPdf(src, out, { root: WORKSPACE_DIR, signal: stop });
        const rel = path.relative(WORKSPACE_DIR, out);
        log.info(`agent rendered ${rel} (${bytes} bytes)`);
        run?.wrote(relPath(out), "render_pdf");
        return ok(`Wrote ${rel} (${humanSize(bytes)}).`);
      } catch (err) {
        // The browser was closed by the stop, so the error is the stop's and not the renderer's.
        if (stop?.aborted) return fail("The task was stopped; the PDF was not rendered.");
        if (isRendererMissing(err)) return fail("PDF rendering is not set up on this machine (npm run setup:pdf). Send Markdown instead.");
        return fail(`Rendering failed: ${describeError(err)}`);
      }
    },
  );

  // A bot's run writes its default outputs under its home; Alfred's run keeps the workspace folders (outputs.ts).
  const outputBase = run?.record.botId ? botHome(run.record.botId) : undefined;
  const imageDefault = `${defaultOutputDir("image", outputBase)}/<date>/<slug>.jpg`;
  const mediaDefaults = `${defaultOutputDir("image", outputBase)}/<date>/, ${defaultOutputDir("video", outputBase)}/<date>/ or ${defaultOutputDir("audio", outputBase)}/<date>/`;
  // One generator per task, so the image cap applies per task.
  const generateImages = createImageGenerator({ root: WORKSPACE_DIR, signal, outputBase });
  const generateImage = tool(
    "generate_image",
    `Generate images from a text prompt with MiniMax image-01 and save them as JPEG in the workspace. Use it when the user asks for an image, or for illustrative visuals such as a report cover; never for charts or data, which you draw as inline SVG. Every call is billed, even when it fails or times out, so never retry a failed call on your own. At most ${MAX_IMAGES_PER_CALL} images per call and ${MAX_IMAGES_PER_TASK} per task. Read each image to check it before using it; deliver sends .jpg files as images.`,
    {
      prompt: z.string().min(1).describe("What the image shows: subject, style, composition, lighting. English or Chinese"),
      aspect_ratio: z.enum(ASPECT_RATIOS).describe("16:9 for covers and wide illustrations, 1:1 or 3:4 for phone viewing"),
      n: z.number().int().min(1).max(MAX_IMAGES_PER_CALL).optional().describe("Number of variants; default 1"),
      output: z
        .string()
        .optional()
        .describe(`JPEG path relative to the workspace (.jpg). With n > 1 the files are <stem>_001.jpg and so on. Defaults to ${imageDefault}`),
    },
    async ({ prompt, aspect_ratio, n, output }, extra) => {
      try {
        // The generator stops on the run's signal (given when it was made) and on this call's.
        const { files, failed } = await generateImages({ prompt, aspectRatio: aspect_ratio, n, output }, callSignal(extra));
        for (const f of files) run?.wrote(f, "generate_image");
        const note = failed ? ` ${failed} of ${files.length + failed} images failed.` : "";
        return ok(`Generated ${files.join(", ")}.${note}`);
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  const saveMediaTool = tool(
    "save_media",
    `Save a file that a media tool (image, video or speech generation) returned as a URL into the workspace, so it can be read and delivered. Only URLs under the media origins the owner configured are accepted, redirects included; up to 100 MB; only images, video and audio. Without output the file goes to ${mediaDefaults} by its type. An existing file is never overwritten. Deliver the saved file with deliver; the URL itself cannot be sent.`,
    {
      url: z.string().min(1).describe("The URL a media tool returned"),
      output: z.string().optional().describe(`Workspace path to save to; default ${mediaDefaults} by content type`),
    },
    async ({ url, output }, extra) => {
      try {
        const saved = await saveMedia(url, output, { root: WORKSPACE_DIR, origins: media.mediaOrigins ?? [], signal: anySignal(signal, callSignal(extra)), maxBytes: media.mediaMaxBytes, outputBase });
        run?.wrote(saved.file, "save_media");
        log.info(`agent saved ${saved.file} (${saved.bytes} bytes, ${saved.contentType})`);
        return ok(`Saved ${saved.file} (${humanSize(saved.bytes)}, ${saved.contentType}). Read it to check it, and deliver it with deliver if the owner should have it.`);
      } catch (err) {
        return fail(describeError(err));
      }
    },
  );

  const tools: SdkMcpToolDefinition<any>[] = [deliver, moveFile, renderPdfTool];
  if (quiet && run) tools.push(endQuietlyTool(run, signal));
  if (media.generateImage !== false) tools.push(generateImage);
  if (media.mediaOrigins?.length) tools.push(saveMediaTool);
  if (revision && documents && run) tools.push(replyAnnotationTool(documents, run, signal));
  if (chat) tools.push(spendQueryTool());
  return tools;
}

/** end_quietly: the task run has nothing worth the owner's attention. The state is the run's recorder's, which deliver reads too. */
function endQuietlyTool(run: RunRecorder, signal?: AbortSignal) {
  return tool(
    "end_quietly",
    `End this scheduled run quietly: use it instead of delivering when nothing is new or worth the owner's attention. Nothing is sent and the owner is not notified; the run is recorded with your note. Only for a run whose brief does not ask for a report every time. After it, deliver nothing and end with a short summary. It is refused once you have delivered a file, and deliver is refused after it. Calling it again replaces the note.`,
    { note: z.string().describe(`Why nothing is reported, in one short line (1 to ${MAX_QUIET_NOTE_CHARS} characters), for example "价格未变"`) },
    async ({ note }, extra) => {
      if (anySignal(signal, callSignal(extra))?.aborted) return fail("The task was stopped.");
      const text = note.trim();
      const length = [...text].length;
      if (length < 1 || length > MAX_QUIET_NOTE_CHARS) return fail(`The note must be 1 to ${MAX_QUIET_NOTE_CHARS} characters; it was ${length}. Give the reason in one short line.`);
      const refused = run.endQuietly(text);
      if (refused !== undefined) return fail(refused);
      log.info(`run ${run.id} will end quietly: ${text}`);
      return ok("Noted: this run ends quietly unless it fails, and nothing will be sent. Deliver nothing more and end with a short summary.");
    },
  );
}

/** The servers of the owner's file that have a monthly cap, with the cap. */
function monthlyCaps(): { server: string; capUsd: number }[] {
  return externalServersForRun().flatMap((s) => (s.maxUsdPerMonth === undefined ? [] : [{ server: s.name, capUsd: s.maxUsdPerMonth }]));
}

/** spend_query: what Alfred and its bots spent, from their records; read-only, and the two kinds of spend are never added together. */
function spendQueryTool() {
  return tool(
    "spend_query",
    `Answer questions about the spend of Alfred and its bots from their records, read-only. Pick a period (a day, a month, or two dates) and one grouping: day, kind (chat, task, scan, revision, ideas), model, role (subagent roles), task, server, bot (alfred, or a bot's id) or run (the 20 most expensive runs, then one row for the rest). The answer has two separate figures: run records (model spend, what the daily and monthly caps count) and external tools (the owner's price estimates for tools outside the model calls, not in the caps). Never add them up as one number without saying so. The run records also give tokens, in the total and in each row, and what share of the cost each class took. ${TOKEN_CLASSES.join(" ")} A run whose tokens were not recorded is unknown, not zero. The report never shows what the owner wrote in a chat; a task is shown by its id and title. Chat runs of the current moment are not in the records until they end.`,
    {
      period: z.enum(["day", "month"]).optional().describe("A day or a month; default day. Ignored when from and to are given"),
      date: z.string().optional().describe("The day (YYYY-MM-DD) or month (YYYY-MM); default today or this month, in the owner's time zone"),
      from: z.string().optional().describe("First day of a range, YYYY-MM-DD; give it with to"),
      to: z.string().optional().describe("Last day of a range, YYYY-MM-DD, included"),
      group_by: z.enum(SPEND_GROUPS).describe("How to group the figures"),
    },
    async ({ period, date, from, to, group_by }) => {
      const days = spendPeriod({ period, date, from, to });
      if (typeof days === "string") return fail(days);
      try {
        return ok(formatSpendReport(querySpend({ ...days, groupBy: group_by }, readRunLog(), readExternalSpend(), monthlyCaps())));
      } catch (err) {
        return fail(`Spend records could not be read: ${describeError(err)}`);
      }
    },
    { searchHint: "spend cost how much money was spent by day month model bot task" },
  );
}

/** What the agent is told when the store refuses a reply. */
const REPLY_REFUSALS: Record<ReplyRefusal, (id: string) => string> = {
  unknown: (id) => `There is no annotation ${id}. Use an id from the list in your first message.`,
  "other-run": (id) => `Annotation ${id} is not part of this revision. Use an id from the list in your first message.`,
  closed: (id) => `Annotation ${id} is already closed (answered, or sent back to the owner), so it cannot be answered again.`,
  blank: () => "The reply is empty. Say what you changed, or why you left the annotation as it is.",
  "too-long": () => "The reply is over 4000 characters. Shorten it.",
};

/** reply_annotation: answers one annotation of the revision run's batch. It stops when the run is stopped, like the other tools. */
function replyAnnotationTool({ store }: Documents, run: RunRecorder, signal?: AbortSignal) {
  return tool(
    "reply_annotation",
    "Answer one annotation of the batch this revision run was given, after you have acted on it or decided not to. The owner reads the reply under the annotation: say what you changed, or why you left it as it is, and state any assumption you made. Answer every annotation; one you leave unanswered goes back to the owner.",
    {
      annotationId: z.string().describe("The annotation's id, from the list in your first message"),
      reply: z.string().describe("What you changed, or why you did not act on the annotation"),
    },
    async ({ annotationId, reply }, extra) => {
      if (anySignal(signal, callSignal(extra))?.aborted) return fail("The run was stopped; the reply was not recorded.");
      const id = annotationId.trim();
      const answered = store.reply(id, run.id, reply);
      if ("refused" in answered) return fail(REPLY_REFUSALS[answered.refused](id));
      const waiting = store.annotations(answered.documentId).filter((annotation) => annotation.runId === run.id && annotation.state === "submitted").length;
      log.info(`revision run ${run.id} answered annotation ${answered.id}; ${waiting} waiting`);
      return ok(`Recorded your reply to annotation ${answered.id}. ${waiting ? `${waiting} annotation(s) still need an answer.` : "Every annotation has an answer."}`);
    },
  );
}

/**
 * Alfred's tools as the in-process MCP server the agent's query gets (see alfredToolDefinitions). `asking` are tools
 * that wait for the owner's answer to a question (the task tools): the server waits for them as long as a question
 * does, not for the SDK's default of about a day. `revision` is set for a revision run, and `chat` for a chat run, which also gets
 * spend_query, and `quiet` for a task run, which also gets end_quietly (see alfredToolDefinitions).
 * `deferred` are the tools (by their full names) that the run loads through ToolSearch instead of putting them in the prompt:
 * the server is then not always loaded, and every tool that is not named stays loaded by its own flag. A tool the run was not
 * offered is not registered in it, so deferring never makes one findable.
 */
export function createAlfredTools(
  out: Outbound,
  signal?: AbortSignal,
  run?: RunRecorder,
  asking: SdkMcpToolDefinition<any>[] = [],
  documents?: Documents,
  revision = false,
  chat = false,
  media: MediaToolOptions = {},
  quiet = false,
  deferred?: ReadonlySet<string>,
) {
  const tools = [...alfredToolDefinitions(out, signal, run, documents, revision, chat, media, quiet), ...asking];
  return createSdkMcpServer({
    name: "alfred",
    version: "0.1.0",
    // The server's flag is OR'd with each tool's, so a run that defers turns it off and loads the other tools one by one.
    tools: deferred ? tools.map((def) => (deferred.has(`mcp__alfred__${def.name}`) ? def : { ...def, _meta: { ...def._meta, "anthropic/alwaysLoad": true } })) : tools,
    alwaysLoad: !deferred,
    ...(asking.length ? { timeout: QUESTION_HOOK_TIMEOUT_SECONDS * 1000 } : {}),
  });
}
