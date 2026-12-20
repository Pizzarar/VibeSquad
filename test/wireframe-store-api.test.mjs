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
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "lead1", "x-vs-agent-token": "token-lead1" };
const verifyAgent = async ({ id, token }) => (token === "token-" + id ? { id, team: "game", role: "lead" } : null);
const api = createVibesquadMiddleware(home, { verifyAgent, homeDir: home });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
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
  assert.equal((await call(owner, "/settings", { method: "PUT", body: { project: "game", data: { name: "" } } })).status, 422);
  assert.equal((await call(owner, "/settings", { method: "POST", body: { project: "game", data: sample() } })).status, 405);
  assert.equal((await call(owner, "", { method: "PUT", body: { project: "game", data: sample() } })).status, 405);
});

test("size caps: >256KiB ScreenData is 413; declared Content-Length >320KiB is 413 before reading body", async () => {
  const big = sample();
  big.boxes[0].intent = "a".repeat(260 * 1024);
  const r = await call(owner, "/bigscreen", { method: "PUT", body: { project: "game", data: big } });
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
