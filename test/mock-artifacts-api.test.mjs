import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pinMockAsSpec } from "../src/mockPin.ts";

const home = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-mock-api-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
for (const key of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) delete process.env[key];
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "game", name: "Game", paths: [], lanes: [] }] }));

const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "lead1", "x-vs-agent-token": "token-lead1" };
const verifyAgent = async ({ id, token }) => (token === "token-" + id ? { id, team: "game", role: "lead" } : null);
const api = createVibesquadMiddleware(home, { verifyAgent });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port + "/__vibesquad/mock-artifacts";
after(async () => { await new Promise(d => server.close(d)); rmSync(home, { recursive: true, force: true }); });

async function req(headers, route, body) {
  const r = await fetch(base + route, { method: body === undefined ? "GET" : "POST", headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
const html = t => `<!doctype html><html><body><p>${t}</p></body></html>`;

test("create, add version, list, get, pin round trip (owner)", async () => {
  const c = await req(owner, "", { project: "game", html: html("one"), title: "Login" });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const id = c.data.artifactId;
  assert.equal(c.data.version, 1);
  const a = await req(owner, `/${id}/versions`, { project: "game", html: html("two") });
  assert.equal(a.status, 201); assert.equal(a.data.version, 2);
  const l = await req(owner, `/${id}/versions?project=game`);
  assert.deepEqual(l.data.versions.map(v => v.version), [1, 2]);
  const g1 = await req(owner, `/${id}?project=game&version=1`);
  assert.match(g1.data.html, /one/);
  const gl = await req(owner, `/${id}?project=game`);
  assert.match(gl.data.html, /two/);
  const p = await req(owner, `/${id}/pin`, { project: "game", version: 1, spec: pinMockAsSpec({ artifactId: id, version: 1, title: "login" }) });
  assert.equal(p.status, 201);
  assert.ok(existsSync(p.data.file));
  assert.equal(JSON.parse(readFileSync(p.data.file, "utf8")).screen, "login");
});
test("errors: bad project, unknown id, bad version, bad pin, wrong method", async () => {
  assert.equal((await req(owner, "", { project: "../x", html: html("x") })).status, 400);
  assert.equal((await req(owner, "/mock_zzzzzz_aaaaaa?project=game")).status, 404);
  assert.equal((await req(owner, "/mock_zzzzzz_aaaaaa/versions", { project: "game", html: html("x") })).status, 404);
  assert.equal((await req(owner, "/nope?project=game")).status, 400);
  const c = await req(owner, "", { project: "game", html: html("x") });
  const id = c.data.artifactId;
  assert.equal((await req(owner, `/${id}?project=game&version=abc`)).status, 400);
  assert.equal((await req(owner, `/${id}/pin`, { project: "game", version: 9, spec: pinMockAsSpec({ artifactId: id }) })).status, 404);
  assert.equal((await req(owner, `/${id}/pin`, { project: "game", version: 1, spec: "x" })).status, 400);
  assert.equal((await req(owner, "", { project: "game", html: "" })).status, 400);
});
test("size caps: >512KB mock is 413; >600KB body is 413", async () => {
  assert.equal((await req(owner, "", { project: "game", html: "<p>" + "a".repeat(520 * 1024) })).status, 413);
  assert.equal((await req(owner, "", { project: "game", html: "a".repeat(700 * 1024) })).status, 413);
});
test("non-owner (verified lead agent, no credentials) is refused", async () => {
  assert.equal((await req(agent, "", { project: "game", html: html("x") })).status, 403);
  assert.equal((await req(agent, "/mock_zzzzzz_aaaaaa?project=game")).status, 403);
  assert.ok([401, 403].includes((await req({}, "", { project: "game", html: html("x") })).status));
});

test("L1: mock-artifacts GETs are gated reads (unknown callers never reach the handler)", async () => {
  for (const p of ["/__vibesquad/mock-artifacts", "/__vibesquad/mock-artifacts/mock_abc123_aabbcc", "/__vibesquad/mock-artifacts/mock_abc123_aabbcc/versions"]) {
    assert.equal(isGatedRead(p, p + "?project=game"), true, p);
  }
  assert.equal(isGatedRead("/__vibesquad/mock-artifactsx", "/__vibesquad/mock-artifactsx"), false);
  const r = await req({}, "/mock_zzzzzz_aaaaaa?project=game");
  assert.equal(r.status, 403); assert.equal(r.data.readOnly, true, JSON.stringify(r.data));
});
test("L2: a declared Content-Length over 600 KiB is 413 before the body is read", async () => {
  const { request } = await import("node:http");
  const port = server.address().port;
  for (const route of ["", "/from-spec", "/mock_abc123_aabbcc/riff"]) {
    const status = await new Promise((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, method: "POST", path: "/__vibesquad/mock-artifacts" + route,
        headers: { ...owner, "content-type": "application/json", "content-length": String(600 * 1024 + 1) } }, res => { res.resume(); resolve(res.statusCode); });
      r.on("error", e => (e.code === "ECONNRESET" || e.code === "EPIPE" ? null : reject(e)));
      r.write("{"); // never send the declared body
    });
    assert.equal(status, 413, route);
  }
  // a normal-size owner post still passes the pre-check
  const ok = await req(owner, "", { project: "game", html: html("fits") });
  assert.equal(ok.status, 201);
});
test("create/list/get keep the title (not stripped as an internal body key)", async () => {
  const c = await req(owner, "", { project: "game", html: html("t"), title: "Settings" });
  assert.equal(c.data.title, "Settings");
  const l = await req(owner, `/${c.data.artifactId}/versions?project=game`);
  assert.equal(l.data.versions[0].title, "Settings");
  const g = await req(owner, `/${c.data.artifactId}?project=game`);
  assert.equal(g.data.title, "Settings");
  assert.equal((await req(owner, "", { project: "game", html: html("t"), title: "x".repeat(201) })).status, 400);
  assert.equal((await req(owner, "", { project: "game", html: html("t"), title: 5 })).status, 400);
});
test("pin rejects an invalid wireframe spec with 422 INVALID_SPEC", async () => {
  const c = await req(owner, "", { project: "game", html: html("p") });
  const id = c.data.artifactId;
  const bad = await req(owner, `/${id}/pin`, { project: "game", version: 1, spec: { version: 1, screen: "login" } });
  assert.equal(bad.status, 422); assert.equal(bad.data.error, "INVALID_SPEC"); assert.match(bad.data.message, /root|sourceFiles/);
  const ok = await req(owner, `/${id}/pin`, { project: "game", version: 1, spec: pinMockAsSpec({ artifactId: id, version: 1, title: "Login" }) });
  assert.equal(ok.status, 201);
});
test("title containing NUL is rejected at HTTP level", async () => {
  assert.equal((await req(owner, "", { project: "game", html: html("n"), title: "bad\u0000title" })).status, 400);
});
test("pin: oversized spec is refused 413 (size check precedes validation)", async () => {
  const c = await req(owner, "", { project: "game", html: html("big") });
  const spec = { ...pinMockAsSpec({ artifactId: c.data.artifactId, version: 1, title: "B" }), pad: "x".repeat(70 * 1024) };
  const r = await req(owner, `/${c.data.artifactId}/pin`, { project: "game", version: 1, spec });
  assert.equal(r.status, 413); assert.equal(r.data.error, "MOCK_TOO_LARGE");
});
test("L2: pasted/imported HTML is stored as createdBy import; client cannot claim owner", async () => {
  const c = await req(owner, "", { project: "game", html: html("outside"), title: "Outside", createdBy: "owner" });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  assert.equal(c.data.createdBy, "import");
  const id = c.data.artifactId;
  const v2 = await req(owner, `/${id}/versions`, { project: "game", html: html("outside v2"), createdBy: "owner" });
  assert.equal(v2.status, 201, JSON.stringify(v2.data));
  assert.equal(v2.data.createdBy, "import");
  const list = await req(owner, `/${id}/versions?project=game`);
  assert.deepEqual(list.data.versions.map(v => v.createdBy), ["import", "import"]);
  const got = await req(owner, `/${id}?project=game&version=1`);
  assert.equal(got.data.createdBy, "import");
});
