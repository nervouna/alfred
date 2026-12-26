import assert from "node:assert/strict";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { withRoutes } from "./harness.ts";

const [flag, browser, ...extra] = process.argv.slice(2);
if (flag !== "--browser" || !browser || !isAbsolute(browser) || extra.length) {
  throw new Error("usage: node src/home/routes/check.ts --browser <absolute executable path>");
}
accessSync(browser, constants.X_OK);
assert.ok(statSync(browser).isFile());

function loaded(text: string, url: string, marker: string) {
  assert.ok(text.includes(`\nurl: "${url}"\nstatus: 200\n`));
  assert.ok(text.endsWith(`\ntext:\n${marker}`));
  assert.ok(!text.includes("\ndeadline:") && !text.includes("\nrefused:"));
}

await withRoutes(async (h) => {
  const { local, domestic, overseas } = h.sites;
  const visits: string[] = [];
  domestic.respond = (req, res) => {
    const hasState = req.headers.cookie === "journey=active";
    const state = req.headers.cookie === undefined ? "fresh" : "unknown";
    visits.push(`${req.url} ${hasState ? "known" : state}`);
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/start") {
      res.setHeader("Set-Cookie", "journey=active; Path=/; Max-Age=600; HttpOnly; SameSite=Lax");
      res.end('<a href="/next">Continue</a>');
    } else if (req.url === "/next" && hasState) {
      res.end('<a href="/finish">Finish</a>');
    } else if (req.url === "/finish") {
      res.end(hasState ? "continued" : "fresh");
    } else {
      res.writeHead(404).end();
    }
  };
  overseas.respond = (_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<a href="${local.origin}/">Go local</a>`);
  };

  const { browse } = h.owner;
  const first = await browse("journey");
  loaded(first, domestic.origin + "/finish", "continued");
  assert.ok(first.includes("\nsteps:\n1. click done\n2. click done\n"));
  assert.deepEqual(visits, ["/start fresh", "/next known", "/finish known"]);
  assert.deepEqual(h.counts(), { starts: 1, hits: [0, 3, 0], denied: 0, refused: 0 });

  loaded(await browse("fresh"), domestic.origin + "/finish", "fresh");
  assert.deepEqual(visits, ["/start fresh", "/next known", "/finish known", "/finish fresh"]);
  assert.deepEqual(h.counts(), { starts: 2, hits: [0, 4, 0], denied: 0, refused: 0 });

  const blocked = await browse("cross");
  assert.ok(blocked.includes("\nsteps:\n1. click done\nrefused:\n"));
  const refusals = blocked.split("\n").filter((line) => line.startsWith("- navigation "));
  const reason = "a page at a public address may not open a local one";
  assert.ok(refusals.length === 1 && refusals[0] === `- navigation "${local.origin}/": "${reason}"`);
  assert.deepEqual(h.counts(), { starts: 3, hits: [0, 4, 1], denied: 0, refused: 0 });

  loaded(await browse("local"), local.origin + "/", "local");
  assert.deepEqual(h.counts(), { starts: 4, hits: [1, 4, 1], denied: 0, refused: 0 });
  assert.ok((await h.other.browse("local")).includes("no computer grant"));
  h.withdraw();
  assert.ok((await browse("local")).includes("no computer grant"));
  assert.deepEqual(h.counts(), { starts: 4, hits: [1, 4, 1], denied: 2, refused: 0 });
  assert.deepEqual(h.records().map((record) => record.exitCode), [0, 0, 0, 0]);
  console.log("ok: same-job continuity, fresh next job, public-to-local navigation denied, direct local control");
  console.log(JSON.stringify({ ...h.counts(), navigationRefusals: refusals.length }));
}, browser);
