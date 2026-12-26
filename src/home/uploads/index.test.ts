import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";

import { ErrorResponseSchema, UploadResultSchema, type FileRef } from "../../api/schema.ts";

const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "up-"));
const legacy = join(root, "workspace");
process.env.ALFRED_STATE_DIR = join(root, "state");
process.env.ALFRED_WORKSPACE = legacy;
fs.mkdirSync(legacy, { mode: 0o700 });
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { startApi } = await import("../../api/server.ts");
const { JobHub } = await import("../../computers/hub.ts");
const { localDate } = await import("../../files.ts");
const { createHandler } = await import("../../workbench/server.ts");
const { DeviceStore } = await import("../../workbench/devices.ts");
const { homeGateway } = await import("../gateway/index.ts");
const { alpha, policy } = await import("../turn/fixtures.ts");
const { fakeRuntime } = await import("../turn/fake.ts");
const { TurnHome } = await import("../turn/index.ts");
const { HomeUploads } = await import("./index.ts");

function post(socketPath: string, path: string, headers: http.OutgoingHttpHeaders) {
  const req = http.request({ socketPath, path, method: "POST", headers, agent: false, signal: AbortSignal.timeout(8000) });
  const response = once(req, "response").then(async ([res]) => {
    let body = "";
    res.setEncoding("utf8");
    for await (const chunk of res) body += chunk;
    return { status: res.statusCode as number, body };
  });
  return { req, response };
}

type Reply = Awaited<ReturnType<typeof post>["response"]>;

function saved(reply: Reply, name: string) {
  assert.equal(reply.status, 201);
  const body = JSON.parse(reply.body);
  const { file } = UploadResultSchema.parse(body);
  assert.deepEqual(body, { file: { path: "inbox/" + localDate() + "/" + name, kind: "file" } });
  return file;
}

function refused(reply: Reply, status: number) {
  assert.equal(reply.status, status);
  const body = JSON.parse(reply.body);
  assert.deepEqual(body, ErrorResponseSchema.parse(body));
  assert.doesNotMatch(reply.body, /private-sentinel|Bearer|\.sqlite|\.txt/);
}

function expected(deviceId: string, file: FileRef, content: Buffer) {
  return {
    version: 1, principal: "owner", deviceId, file,
    bytes: content.length, sha256: createHash("sha256").update(content).digest("hex"), content,
  };
}

function fixture(t: TestContext, workspace = fs.mkdtempSync(join(root, "w-"))) {
  const directory = fs.mkdtempSync(join(root, "h-"));
  const socket = join(directory, "api.sock");
  const web = join(directory, "web.sock");
  const dbFile = join(directory, "uploads.sqlite");
  const devices = new DeviceStore(join(directory, "devices"));
  const owner = devices.createDevice("phone");
  const other = devices.createDevice("tablet");
  const trigger = devices.createDevice("hook", "trigger");
  const computer = devices.createDevice("runner", "computer");
  const bearer = { Authorization: "Bearer " + owner.token };
  const inbox = join(workspace, "inbox", localDate());
  const names = () => fs.existsSync(inbox) ? fs.readdirSync(inbox).sort() : [];
  const upstream: http.IncomingMessage[] = [];
  const requests = channel("http.server.request.start");
  const capture = (message: unknown) => {
    const { request } = message as { request: http.IncomingMessage };
    if (request.url?.startsWith("/uploads?")) upstream.push(request);
  };
  requests.subscribe(capture);
  t.after(() => { requests.unsubscribe(capture); });

  function count() {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      return db.prepare("SELECT count(*) AS n FROM upload_receipts").get()!.n;
    } finally {
      db.close();
    }
  }

  async function open(enabled = true, app = owner) {
    const hub = new JobHub();
    const home = new TurnHome({
      directory, token: app.token, policy, runCapMicros: 20_000,
      computer: { id: computer.id, unlocked: () => false, hub },
      runtime: fakeRuntime(() => assert.fail("No model call expected")),
    });
    const uploads = enabled ? new HomeUploads({ directory, workspace, home }) : undefined;
    const gateway = homeGateway(home, alpha);
    const server = http.createServer(createHandler({ workspace, devices, apiSocket: socket, appDeviceId: enabled ? app.id : undefined }));
    const closeApi = await startApi({ socket, ...gateway, uploads });
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeApi();
      uploads?.close();
      hub.close();
      await home.close();
      assert.deepEqual(fs.readdirSync(directory).filter((name) => name.endsWith(".part")), []);
    }
    t.after(close);
    server.listen(web);
    await once(server, "listening");

    function start(name: string, token = app.token, headers: http.OutgoingHttpHeaders = {}) {
      return post(web, "/api/uploads?name=" + encodeURIComponent(name), {
        Authorization: "Bearer " + token, "Content-Type": "application/octet-stream", ...headers,
      });
    }

    function upload(name: string, data: string | Buffer, token = app.token, extra: http.OutgoingHttpHeaders = {}) {
      const { req, response } = start(name, token, { "Content-Length": Buffer.byteLength(data), ...extra });
      req.end(data);
      return response;
    }

    function lookup(file: FileRef, device = app.id, principal = "owner") {
      return uploads!.lookup(principal, device, file);
    }
    return { uploads, server, home, start, upload, lookup, close };
  }
  return { directory, workspace, socket, web, dbFile, devices, owner, other, trigger, computer, bearer, inbox, names, upstream, count, open };
}

test("only the paired app reaches the socket with its verified ID and no token", async (t) => {
  const f = fixture(t, legacy);
  const g = await f.open();
  const pretend = { "Alfred-Device-Id": f.owner.id, "Alfred-Device-Role": "app" };
  refused(await g.upload("test.txt", "x", "unknown", pretend), 401);
  for (const actor of [f.other, f.trigger, f.computer]) refused(await g.upload("test.txt", "x", actor.token, pretend), 403);
  assert.equal(f.upstream.length, 0);
  const headers = { "Alfred-Device-Id": f.other.id, "Alfred-Device-Role": "computer" };
  const file = saved(await g.upload("  note:1?.txt  ", "x", f.owner.token, headers), "note_1_.txt");
  const forwarded = f.upstream[0]!.headers;
  assert.equal(forwarded["alfred-device-id"], f.owner.id);
  assert.equal(forwarded["alfred-device-role"], undefined);
  assert.equal(forwarded.authorization, undefined);
  assert.ok(!JSON.stringify(forwarded).includes(f.owner.token));
  assert.deepEqual(g.lookup(file), expected(f.owner.id, file, Buffer.from("x")));
  assert.equal(g.lookup(file, f.other.id), undefined);
  assert.equal(g.lookup(file, f.owner.id, "other"), undefined);
  for (const value of [{ path: file.path }, { ...file, kind: "image" }, { ...file, path: "./" + file.path }, { ...file, documentId: "other", version: 1 }]) {
    assert.equal(g.lookup(value as FileRef), undefined);
  }
  for (const headers of [{}, { "Alfred-Device-Id": f.other.id }, pretend, { ...pretend, "Alfred-Device-Role": "trigger" }]) {
    const call = post(f.socket, "/uploads?name=wrong.txt", headers);
    call.req.end("x");
    refused(await call.response, 403);
  }
  const message = post(f.web, "/api/commands", { ...f.bearer, "Content-Type": "application/json" });
  message.req.end(JSON.stringify({ type: "message.send", clientId: "file", text: "Read", files: [file] }));
  assert.deepEqual(await message.response, { status: 400, body: '{"error":"unsupported message"}' });
  assert.deepEqual(g.home.events(0), []);
  assert.equal(f.count(), 1);
  assert.deepEqual(f.names(), ["note_1_.txt"]);
});

test("simultaneous normalized names keep both byte sequences and never adopt an existing file", async (t) => {
  const f = fixture(t);
  const g = await f.open();
  fs.mkdirSync(f.inbox, { recursive: true });
  fs.writeFileSync(join(f.inbox, "same_.txt"), "unrelated");
  const bytes = [Buffer.from("中文\n"), Buffer.alloc(4096, 65)];
  const replies = await Promise.all([g.upload("same?.txt", bytes[0]!), g.upload("same:.txt", bytes[1]!)]);
  const files = replies.map((reply, index) => {
    assert.equal(reply.status, 201);
    const { file } = UploadResultSchema.parse(JSON.parse(reply.body));
    assert.deepEqual(g.lookup(file), expected(f.owner.id, file, bytes[index]!));
    assert.deepEqual(fs.readFileSync(join(f.workspace, file.path)), bytes[index]);
    return file.path;
  });
  const prefix = "inbox/" + localDate() + "/";
  assert.deepEqual(files.sort(), [prefix + "same_-1.txt", prefix + "same_-2.txt"]);
  assert.equal(g.lookup({ path: prefix + "same_.txt", kind: "file" }), undefined);
  assert.equal(fs.readFileSync(join(f.inbox, "same_.txt"), "utf8"), "unrelated");
  assert.equal(f.count(), 2);
  assert.deepEqual(f.names(), ["same_-1.txt", "same_-2.txt", "same_.txt"]);
  assert.equal(fs.statSync(f.dbFile).mode & 0o077, 0);
});

test("a lost response survives restart, edits and deletion without deduplicating a new POST", async (t) => {
  const f = fixture(t);
  const first = await f.open();
  first.server.once("request", (_req, res) => {
    res.end = () => {
      res.destroy();
      return res;
    };
  });
  await assert.rejects(first.upload("lost.txt", "original"), { code: "ECONNRESET" });
  assert.equal(f.count(), 1);
  const file = { path: "inbox/" + localDate() + "/lost.txt", kind: "file" } as const;
  const original = expected(f.owner.id, file, Buffer.from("original"));
  assert.deepEqual(first.lookup(file), original);
  await first.close();
  fs.writeFileSync(join(f.workspace, file.path), "replaced");
  const next = await f.open();
  assert.deepEqual(next.lookup(file), original);
  next.lookup(file)!.content.fill(0);
  fs.unlinkSync(join(f.workspace, file.path));
  assert.deepEqual(next.lookup(file), original);
  const retry = saved(await next.upload("lost.txt", "original"), "lost-1.txt");
  assert.deepEqual(next.lookup(retry), expected(f.owner.id, retry, Buffer.from("original")));
  await next.close();
  const other = await f.open(true, f.other);
  assert.equal(other.lookup(file), undefined);
  assert.equal(other.lookup(file, f.owner.id), undefined);
  const changed = saved(await other.upload("lost.txt", "changed"), "lost-2.txt");
  assert.deepEqual(other.lookup(changed), expected(f.other.id, changed, Buffer.from("changed")));
  await other.close();
  const again = await f.open();
  assert.deepEqual(again.lookup(file), original);
  assert.equal(again.lookup(changed), undefined);
  assert.equal(f.count(), 3);
  assert.deepEqual(f.names(), ["lost-1.txt", "lost-2.txt"]);
  assert.deepEqual(again.home.events(0), []);
});

for (const change of ["disconnect", "revoke"] as const) {
  test(change + " during a transfer cannot publish a partial upload", async (t) => {
    const f = fixture(t);
    const g = await f.open();
    const earlier = saved(await g.upload("before.txt", "a"), "before.txt");
    const { req, response } = g.start("partial.txt", f.owner.token, { "Content-Length": 8 });
    const started = Promise.withResolvers<void>();
    const requests = channel("http.server.request.start");
    const watch = (event: unknown) => {
      const { request } = event as { request: http.IncomingMessage };
      if (request.url === "/uploads?name=partial.txt") request.once("data", () => started.resolve());
    };
    requests.subscribe(watch);
    t.after(() => { requests.unsubscribe(watch); });
    req.write("part");
    await Promise.race([started.promise, once(AbortSignal.timeout(6000), "abort").then(() => assert.fail("No upstream bytes"))]);
    if (change === "disconnect") {
      req.destroy();
      await assert.rejects(response, { code: "ECONNRESET" });
    } else {
      new DeviceStore(join(f.directory, "devices")).revokeDevice(f.owner.id);
      req.end("done");
      refused(await response, 403);
      assert.equal(g.lookup(earlier), undefined);
      refused(await g.upload("partial.txt", "retry"), 401);
    }
    await g.close();
    assert.equal(f.count(), 1);
    assert.deepEqual(f.names(), ["before.txt"]);
  });
}

test("declared and actual limits, extension, strict UTF-8, secrets and ambiguous text fail privately", async (t) => {
  const f = fixture(t);
  const g = await f.open();
  for (const name of ["other.md", "image.png", "path/a.txt", "api_key=private-sentinel.txt", "bad\u202e.txt"]) {
    refused(await g.upload(name, "private-sentinel"), 400);
  }
  for (const data of [
    "", " \n", Buffer.from([0xc3, 0x28]), "one\0two", "\ufefftest", "a\u200bb", "x\u202ey", "Bearer private-sentinel",
    "api_key=private-sentinel", "in_" + f.computer.token + "_text", f.owner.token,
  ]) refused(await g.upload("bad.txt", data), 400);
  for (const declared of [true, false]) {
    const request = g.start("big.txt", f.owner.token, declared ? { "Content-Length": 4097 } : {});
    request.req.write(declared ? "x" : Buffer.alloc(4097, 65));
    refused(await request.response, 413);
    request.req.destroy();
  }
  assert.equal(f.count(), 0);
  assert.deepEqual(f.names(), []);
});

test("unavailable receipt storage and an indirect inbox never publish a claim", async (t) => {
  const f = fixture(t);
  const g = await f.open();
  const db = new DatabaseSync(f.dbFile);
  try {
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON upload_receipts BEGIN SELECT RAISE(ABORT, 'private-sentinel'); END");
    refused(await g.upload("failure.txt", "private-sentinel"), 500);
    db.exec("DROP TRIGGER reject");
    db.exec("CREATE TRIGGER ignore_insert BEFORE INSERT ON upload_receipts BEGIN SELECT RAISE(IGNORE); END");
    refused(await g.upload("failure.txt", "private-sentinel"), 500);
    db.exec("DROP TRIGGER ignore_insert");
    db.exec("BEGIN");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM upload_receipts").get()!.n, 0);
    refused(await g.upload("failure.txt", "private-sentinel"), 500);
    db.exec("ROLLBACK");
    assert.equal(f.count(), 0);
    assert.deepEqual(f.names(), []);
    const file = saved(await g.upload("failure.txt", "accepted"), "failure.txt");
    db.exec("UPDATE upload_receipts SET content = X'6368616E67656421'");
    assert.equal(g.lookup(file), undefined);
  } finally {
    db.close();
  }
  fs.renameSync(join(f.workspace, "inbox"), join(f.workspace, "archive"));
  fs.symlinkSync(f.directory, join(f.workspace, "inbox"));
  refused(await g.upload("indirect.txt", "x"), 500);
  assert.equal(f.count(), 1);
  assert.ok(!fs.existsSync(join(f.directory, localDate())));
});

test("a lookup during final authorization never sees a receipt that fails to commit", async (t) => {
  const f = fixture(t);
  const g = await f.open();
  const file = { path: "inbox/" + localDate() + "/pending.txt", kind: "file" } as const;
  const authorize = g.home.authorizeApp.bind(g.home);
  let nested = false;
  let observed: boolean | undefined;
  t.mock.method(g.home, "authorizeApp", (id: string) => {
    if (!nested && fs.existsSync(join(f.workspace, file.path))) {
      nested = true;
      observed = g.lookup(file) !== undefined;
    }
    return authorize(id);
  });
  const reader = new DatabaseSync(f.dbFile, { readOnly: true });
  try {
    reader.exec("BEGIN");
    assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM upload_receipts").get()!.n, 0);
    refused(await g.upload("pending.txt", "pending"), 500);
  } finally {
    reader.close();
  }
  assert.equal(observed, false);
  assert.equal(g.lookup(file), undefined);
  assert.equal(f.count(), 0);
  assert.deepEqual(f.names(), []);
});

test("only explicit private workspace and receipt directories are accepted", async (t) => {
  const f = fixture(t);
  const { home } = await f.open();
  const alias = join(f.directory, "alias");
  fs.symlinkSync(f.workspace, alias);
  for (const workspace of [f.directory, alias, "."]) {
    assert.throws(() => new HomeUploads({ home, directory: f.directory, workspace }));
  }
  const nested = fs.mkdtempSync(join(f.workspace, "state-"));
  assert.throws(() => new HomeUploads({ home, directory: nested, workspace: f.workspace }));
  assert.deepEqual(fs.readdirSync(nested), []);
});

test("without the option the original upload types and limits remain available and no device ID is forwarded", async (t) => {
  const f = fixture(t, legacy);
  const g = await f.open(false);
  const bytes = Buffer.alloc(4097, 0xff);
  const result = await g.upload("legacy.png", bytes, f.other.token, { "Alfred-Device-Id": f.owner.id });
  assert.equal(result.status, 201);
  const file = { path: "inbox/" + localDate() + "/legacy.png", kind: "image" };
  assert.deepEqual(JSON.parse(result.body), { file });
  assert.deepEqual(fs.readFileSync(join(legacy, file.path)), bytes);
  assert.equal(f.upstream[0]?.headers["alfred-device-id"], undefined);
  assert.equal(f.upstream[0]?.headers.authorization, undefined);
  assert.equal(fs.existsSync(f.dbFile), false);
});
