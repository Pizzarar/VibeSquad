import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { homedir } from "node:os";
import path, { join } from "node:path";
import { after, test } from "node:test";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const home = mkdtempSync(join(tmpRoot, "vs-wf-api-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
for (const key of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) delete process.env[key];
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "game", name: "Game", paths: [], lanes: [] }] }));

const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { OVERSIZE_DRAIN_BYTES } = await import("../server/request-body.mjs");
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "lead1", "x-vs-agent-token": "token-lead1" };
const verifyAgent = async ({ id, token }) => (token === "token-" + id ? { id, team: "game", role: "lead" } : null);
const api = createVibesquadMiddleware(home, { verifyAgent, homeDir: home });
const runawayStats = new Map();
const server = createServer((req, res) => {
  if (req.url === "/__vibesquad/wireframes/chunked-runaway") {
    const stats = { pushedBytes: 0, maxChunk: 0, destroyed: false, socketDestroyed: false, ended: false };
    stats.done = new Promise((resolve) => {
      const origPush = req.push.bind(req);
      req.push = (chunk, encoding) => {
        if (chunk !== null && chunk !== undefined) {
          const len = Buffer.byteLength(chunk, encoding);
          stats.pushedBytes += len;
          if (len > stats.maxChunk) stats.maxChunk = len;
        }
        return origPush(chunk, encoding);
      };
      req.once("close", () => {
        stats.destroyed = req.destroyed;
        stats.socketDestroyed = Boolean(req.socket?.destroyed);
        stats.ended = req.readableEnded;
        resolve();
      });
    });
    runawayStats.set(req.url, stats);
  }
  api(req, res, () => res.writeHead(404).end());
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port + "/__vibesquad/wireframes";
after(async () => { await new Promise((d) => server.close(d)); rmSync(home, { recursive: true, force: true }); });

const sample = (overrides = {}) => ({
  name: "Settings",
  cols: 24,
  rows: 16,
  boxes: [{ id: "b1", title: "Nav", kind: "nav", x: 0, y: 0, w: 4, h: 16, intent: "Sections", steer: [] }],
  versions: [],
  riffs: [],
  pinned: false,
  ver: null,
  ...overrides,
});

async function call(headers, route, { method = "GET", body, extraHeaders } = {}) {
  const r = await fetch(base + route, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : null), ...extraHeaders },
    body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)),
  });
  return { status: r.status, etag: r.headers.get("etag"), data: await r.json() };
}

test("list, get, put round-trip with ETag and optimistic concurrency (owner)", async () => {
  const empty = await call(owner, "?project=game");
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.screens, []);

  const missing = await call(owner, "/settings?project=game");
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error, "SCREEN_NOT_FOUND");

  const put1 = await call(owner, "/settings", { method: "PUT", body: { project: "game", data: sample(), expectedVersion: 0 } });
  assert.equal(put1.status, 201, JSON.stringify(put1.data));
  assert.equal(put1.data.version, 1);
  assert.equal(put1.etag, `"${put1.data.etag}"`);

  const got = await call(owner, "/settings?project=game");
  assert.equal(got.status, 200);
  assert.equal(got.etag, `"${put1.data.etag}"`);
  assert.deepEqual(got.data.data, sample());

  // Stale expectedVersion -> 409 CONFLICT with current record
  const conflict = await call(owner, "/settings", { method: "PUT", body: { project: "game", data: sample({ pinned: true }), expectedVersion: 0 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error, "CONFLICT");
  assert.equal(conflict.data.current.version, 1);

  // If-Match header honored
  const badMatch = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ pinned: true }) },
    extraHeaders: { "if-match": '"w1-000000000000"' },
  });
  assert.equal(badMatch.status, 409);

  const put2 = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ pinned: true }) },
    extraHeaders: { "if-match": `"${put1.data.etag}"` },
  });
  assert.equal(put2.status, 200);
  assert.equal(put2.data.version, 2);

  const list = await call(owner, "?project=game");
  assert.equal(list.status, 200);
  assert.equal(list.data.screens.length, 1);
  assert.equal(list.data.screens[0].screenId, "settings");
  assert.equal(list.data.screens[0].version, 2);
});

test("auth: non-owner (verified lead agent and unauthenticated) refused; GET is a gated read", async () => {
  for (const p of ["/__vibesquad/wireframes", "/__vibesquad/wireframes/settings"]) {
    assert.equal(isGatedRead(p, p + "?project=game"), true, p);
  }
  assert.equal(isGatedRead("/__vibesquad/wireframesx", "/__vibesquad/wireframesx"), false);

  assert.equal((await call(agent, "?project=game")).status, 403);
  assert.equal((await call(agent, "/settings", { method: "PUT", body: { project: "game", data: sample() } })).status, 403);
  const anonGet = await call({}, "/settings?project=game");
  assert.equal(anonGet.status, 403);
  assert.equal(anonGet.data.readOnly, true);
  assert.ok([401, 403].includes((await call({}, "/settings", { method: "PUT", body: { project: "game", data: sample() } })).status));
});

test("hostile ids, malformed JSON, invalid ScreenData, wrong methods", async () => {
  assert.equal((await call(owner, "?project=../x")).status, 400);
  assert.equal((await call(owner, "/..%2Fetc?project=game")).status, 400);
  assert.equal((await call(owner, "/Bad_Id?project=game")).status, 400);
  assert.equal((await call(owner, "/%E0%A4%A?project=game")).status, 400);
  assert.equal((await call(owner, "/settings", { method: "PUT", body: "{not-json" })).status, 400);
  assert.equal((await call(owner, "/settings", { method: "PUT", body: { project: "game", data: { name: "" }, expectedVersion: 0 } })).status, 422);
  assert.equal((await call(owner, "/settings", { method: "POST", body: { project: "game", data: sample() } })).status, 405);
  assert.equal((await call(owner, "", { method: "PUT", body: { project: "game", data: sample() } })).status, 405);
});

test("L2: PUT without precondition returns 428 PRECONDITION_REQUIRED and does not create or overwrite", async () => {
  const noPrecondCreate = await call(owner, "/fresh-screen", { method: "PUT", body: { project: "game", data: sample() } });
  assert.equal(noPrecondCreate.status, 428);
  assert.equal(noPrecondCreate.data.error, "PRECONDITION_REQUIRED");
  assert.equal((await call(owner, "/fresh-screen?project=game")).status, 404);

  const before = await call(owner, "/settings?project=game");
  assert.equal(before.status, 200);
  const noPrecondUpdate = await call(owner, "/settings", { method: "PUT", body: { project: "game", data: sample({ name: "Clobber" }) } });
  assert.equal(noPrecondUpdate.status, 428);
  assert.equal(noPrecondUpdate.data.error, "PRECONDITION_REQUIRED");
  const after = await call(owner, "/settings?project=game");
  assert.equal(after.data.version, before.data.version);
});

test("size caps: >256KiB ScreenData is 413; declared Content-Length >320KiB is 413 before reading body", async () => {
  const big = sample();
  big.boxes[0].intent = "a".repeat(260 * 1024);
  const r = await call(owner, "/bigscreen", { method: "PUT", body: { project: "game", data: big, expectedVersion: 0 } });
  assert.equal(r.status, 413);
  assert.equal(r.data.error, "SCREEN_TOO_LARGE");

  const port = server.address().port;
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "PUT",
      path: "/__vibesquad/wireframes/oversize",
      headers: { ...owner, "content-type": "application/json", "content-length": String(320 * 1024 + 1) },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", (e) => (e.code === "ECONNRESET" || e.code === "EPIPE" ? null : reject(e)));
    req.write("{");
  });
  assert.equal(status, 413);
});

test("M3: stale If-Match is enforced even when body carries fresh expectedEtag or null", async () => {
  const cur = await call(owner, "/settings?project=game");
  assert.equal(cur.status, 200);
  const freshEtag = cur.data.etag;

  // Stale If-Match + fresh body.expectedEtag -> 400 contradictory preconditions (never succeeds!)
  const contra = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ name: "Sneaky" }), expectedEtag: freshEtag },
    extraHeaders: { "if-match": '"w1-000000000000"' },
  });
  assert.equal(contra.status, 400);
  assert.equal(contra.data.error, "INVALID_VERSION");

  // Stale If-Match + body.expectedEtag: null -> 400 (null must NOT disable If-Match!)
  const nullBypass = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ name: "NullBypass" }), expectedEtag: null },
    extraHeaders: { "if-match": '"w1-000000000000"' },
  });
  assert.equal(nullBypass.status, 400);
  assert.equal(nullBypass.data.error, "INVALID_VERSION");

  // Stale If-Match + matching stale body.expectedEtag -> 409 CONFLICT
  const staleBoth = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ name: "StaleBoth" }), expectedEtag: "w1-000000000000" },
    extraHeaders: { "if-match": '"w1-000000000000"' },
  });
  assert.equal(staleBoth.status, 409);
  assert.equal(staleBoth.data.error, "CONFLICT");

  // Fresh If-Match + matching fresh body.expectedEtag -> 200 OK
  const okBoth = await call(owner, "/settings", {
    method: "PUT",
    body: { project: "game", data: sample({ name: "Consistent" }), expectedEtag: freshEtag },
    extraHeaders: { "if-match": `"${freshEtag}"` },
  });
  assert.equal(okBoth.status, 200);
  assert.equal(okBoth.data.data.name, "Consistent");
});

test("L1: over-limit chunked PUT returns 413 and uses bounded discard on runaway streams", async () => {
  const port = server.address().port;

  // 1) Slightly over 320 KiB chunked PUT (no Content-Length) returns 413 JSON cleanly
  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "PUT",
      path: "/__vibesquad/wireframes/chunked-over",
      headers: { ...owner, "content-type": "application/json", "transfer-encoding": "chunked" },
    }, (res) => {
      let body = "";
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", (e) => (e.code === "ECONNRESET" || e.code === "EPIPE" ? null : reject(e)));
    const chunk = "a".repeat(64 * 1024);
    req.write('{"project":"game","data":"');
    for (let i = 0; i < 6; i++) req.write(chunk); // 384 KiB > 320 KiB
    req.end('"}');
  });
  assert.equal(chunkedStatus.status, 413);

  // 2) Runaway chunked stream (> discard budget) is cut off by bounded discard rather than drained forever.
  //    On Linux loopback (tcp_wmem max 4 MiB, tcp_rmem max 32 MiB), the client can buffer ~4 MiB before the
  //    server's TCP RST arrives, so prove the bound deterministically from the server side while also pumping
  //    well past the 4 MiB socket buffer so a real cutoff is observed on the client.
  const wireframeBodyLimit = 320 * 1024;
  const discardBudget = wireframeBodyLimit + Math.max(wireframeBodyLimit, OVERSIZE_DRAIN_BYTES);
  const maxSend = 16 * 1024 * 1024;
  const runaway = await new Promise((resolve, reject) => {
    let statusCode = null;
    let resetOrClosed = false;
    let written = 0;
    let settled = false;
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: "PUT",
      path: "/__vibesquad/wireframes/chunked-runaway",
      headers: { ...owner, "content-type": "application/json", "transfer-encoding": "chunked" },
    }, (res) => {
      statusCode = res.statusCode;
      res.resume();
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ statusCode, resetOrClosed, written });
    };
    req.on("error", (e) => {
      if (["ECONNRESET", "EPIPE", "ERR_STREAM_DESTROYED"].includes(e.code)) {
        resetOrClosed = true;
        finish();
      } else {
        reject(e);
      }
    });
    req.on("close", () => { resetOrClosed = true; finish(); });
    const buf = Buffer.alloc(64 * 1024, 0x61);
    const pump = () => {
      if (resetOrClosed || req.destroyed) return;
      if (written >= maxSend) { req.end(); return; }
      written += buf.length;
      if (req.write(buf)) setImmediate(pump);
      else req.once("drain", pump);
    };
    pump();
  });
  const serverRunaway = runawayStats.get("/__vibesquad/wireframes/chunked-runaway");
  assert.ok(serverRunaway, "expected server stats for chunked-runaway");
  await serverRunaway.done;
  assert.equal(runaway.statusCode, 413);
  assert.equal(runaway.resetOrClosed, true);
  assert.ok(runaway.written < maxSend, `expected bounded discard to cut off stream before ${maxSend} bytes, wrote ${runaway.written}`);
  assert.equal(serverRunaway.destroyed, true, "expected server to destroy runaway request");
  assert.equal(serverRunaway.socketDestroyed, true, "expected server to destroy runaway socket");
  assert.equal(serverRunaway.ended, false, "expected runaway request not to be drained to EOF");
  assert.ok(serverRunaway.pushedBytes > wireframeBodyLimit, `expected server to read past body cap (${wireframeBodyLimit}), read ${serverRunaway.pushedBytes}`);
  const maxChunkSlack = Math.min(serverRunaway.maxChunk, 128 * 1024);
  assert.ok(
    serverRunaway.pushedBytes <= discardBudget + maxChunkSlack,
    `expected server to stop at discard budget (${discardBudget} + ${maxChunkSlack}), read ${serverRunaway.pushedBytes} (maxChunk=${serverRunaway.maxChunk})`,
  );
});
