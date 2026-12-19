import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const home = mkdtempSync(path.join(tmpRoot, "mock-riff-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = path.join(home, "teams.json");
for (const k of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS"]) delete process.env[k];
writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "game", name: "Game", paths: [], lanes: [] }] }));

const { createFromSpecHandler, riffHandler, createMockHandler } = await import("../server/mock-artifacts-routes.mjs");
const { listMockVersions } = await import("../server/mock-artifacts.mjs");
const { createSeatDispatch } = await import("../server/mock-seat.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { getLocalToken } = await import("../server/auth.mjs");

const doc = t => `<!doctype html><html><body><p>${t}</p></body></html>`;
const fence = t => "Here:\n```html\n" + doc(t) + "\n```";
const opts = { homeDir: home };
after(() => rmSync(home, { recursive: true, force: true }));

test("create from spec stores v1 from the seat reply; prompt carries the spec", async () => {
  let seen;
  const r = await createFromSpecHandler("demo", { spec: "A login screen", title: "Login" }, { ...opts, dispatch: async p => { seen = p; return fence("v1"); } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(seen, /A login screen/);
  assert.equal(listMockVersions("demo", r.body.artifactId, opts).length, 1);
});

test("riff adds a new version and sends current html + instruction", async () => {
  const c = await createMockHandler("demo", { html: doc("old") }, opts);
  let seen;
  const r = await riffHandler("demo", c.body.artifactId, { instruction: "make it blue" }, { ...opts, dispatch: async p => { seen = p; return fence("new"); } });
  assert.equal(r.status, 201); assert.equal(r.body.version, 2);
  assert.match(seen, /<p>old<\/p>/); assert.match(seen, /make it blue/);
});

test("bad reply stores nothing and returns a clear error", async () => {
  const c = await createMockHandler("demo", { html: doc("keep") }, opts);
  const r = await riffHandler("demo", c.body.artifactId, { instruction: "x" }, { ...opts, dispatch: async () => "Sorry, I cannot do that." });
  assert.equal(r.status, 422); assert.equal(r.body.error, "NOT_HTML");
  assert.equal(listMockVersions("demo", c.body.artifactId, opts).length, 1);
  const n = await createFromSpecHandler("demo", { spec: "s" }, { ...opts, dispatch: async () => "no html" });
  assert.equal(n.status, 422);
});

test("seat timeout returns 504 and releases the lock", async () => {
  const c = await createMockHandler("demo", { html: doc("t") }, opts);
  const r = await riffHandler("demo", c.body.artifactId, { instruction: "x" }, { ...opts, timeoutMs: 30, dispatch: () => new Promise(() => {}) });
  assert.equal(r.status, 504); assert.equal(r.body.error, "SEAT_TIMEOUT");
  const again = await riffHandler("demo", c.body.artifactId, { instruction: "x" }, { ...opts, dispatch: async () => fence("ok") });
  assert.equal(again.status, 201);
});

test("seat error codes map to statuses; dispatch throw stores nothing", async () => {
  const c = await createMockHandler("demo", { html: doc("e") }, opts);
  const err = code => async () => { throw Object.assign(new Error("boom"), { code }); };
  assert.equal((await riffHandler("demo", c.body.artifactId, { instruction: "x" }, { ...opts, dispatch: err("SEAT_UNAVAILABLE") })).status, 503);
  assert.equal((await riffHandler("demo", c.body.artifactId, { instruction: "x" }, { ...opts, dispatch: err(undefined) })).status, 502);
  assert.equal((await riffHandler("demo", c.body.artifactId, { instruction: "x" }, opts)).status, 503);
  assert.equal(listMockVersions("demo", c.body.artifactId, opts).length, 1);
});

test("concurrent riff on one artifact gets 409; other artifacts unaffected", async () => {
  const a = await createMockHandler("demo", { html: doc("a") }, opts);
  const b = await createMockHandler("demo", { html: doc("b") }, opts);
  let release;
  const slow = () => new Promise(res => { release = () => res(fence("slow")); });
  const first = riffHandler("demo", a.body.artifactId, { instruction: "x" }, { ...opts, dispatch: slow });
  await new Promise(r => setTimeout(r, 10));
  const second = await riffHandler("demo", a.body.artifactId, { instruction: "y" }, { ...opts, dispatch: async () => fence("z") });
  assert.equal(second.status, 409); assert.equal(second.body.error, "SEAT_BUSY");
  assert.equal((await riffHandler("demo", b.body.artifactId, { instruction: "y" }, { ...opts, dispatch: async () => fence("z") })).status, 201);
  release();
  assert.equal((await first).status, 201);
});

test("empty instruction/spec and unknown artifact are rejected before dispatch", async () => {
  let called = 0;
  const dispatch = async () => { called++; return fence("x"); };
  assert.equal((await createFromSpecHandler("demo", { spec: "  " }, { ...opts, dispatch })).status, 400);
  assert.equal((await riffHandler("demo", "mock_abc123_aabbcc", { instruction: "x" }, { ...opts, dispatch })).status, 404);
  assert.equal((await riffHandler("demo", "mock_abc123_aabbcc", { instruction: " " }, { ...opts, dispatch })).status, 400);
  assert.equal(called, 0);
});

// ---- HTTP: auth + wiring through the injected dispatcher
const verifyAgent = async ({ id, token }) => (token === "token-" + id ? { id, team: "game", role: "lead" } : null);
const api = createVibesquadMiddleware(home, { verifyAgent, homeDir: home, mockDispatch: async () => fence("http") });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}/__vibesquad/mock-artifacts`;
after(() => new Promise(d => server.close(d)));
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "lead1", "x-vs-agent-token": "token-lead1" };
const post = async (h, route, body) => { const r = await fetch(base + route, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };

test("HTTP: from-spec and riff work for owner, agents get 403", async () => {
  const c = await post(owner, "/from-spec", { project: "game", spec: "a screen" });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const r = await post(owner, `/${c.data.artifactId}/riff`, { project: "game", instruction: "bigger" });
  assert.equal(r.status, 201); assert.equal(r.data.version, 2);
  assert.equal((await post(agent, "/from-spec", { project: "game", spec: "x" })).status, 403);
  assert.equal((await post(agent, `/${c.data.artifactId}/riff`, { project: "game", instruction: "x" })).status, 403);
  assert.equal((await post({}, "/from-spec", { project: "game", spec: "x" })).status, 403);
});

// ---- default dispatcher over a fake runner backend
function fakeBackend(over = {}) {
  const calls = [];
  return { calls, createAgent: async a => { calls.push(["create", a]); return { id: "s1" }; },
    waitForFinish: async () => ({ status: "idle" }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: "reply" } }] }),
    cancelAgent: async id => { calls.push(["cancel", id]); }, archiveAgent: async id => { calls.push(["archive", id]); }, ...over };
}
test("seat dispatcher: reads last reply, archives the seat, uses a worker label", async () => {
  const b = fakeBackend();
  assert.equal(await createSeatDispatch({ backend: b, home })("PROMPT", { label: "demo/x" }), "reply");
  const c = b.calls.find(x => x[0] === "create")[1];
  assert.equal(c.initialPrompt, "PROMPT"); assert.equal(c.labels.role, "worker");
  assert.ok(b.calls.some(x => x[0] === "archive"));
});
test("seat dispatcher: timeout cancels and archives; exit is SEAT_FAILED; start failure SEAT_UNAVAILABLE", async () => {
  const t = fakeBackend({ waitForFinish: async () => ({ status: "timeout" }) });
  await assert.rejects(createSeatDispatch({ backend: t, home })("p"), { code: "SEAT_TIMEOUT" });
  assert.ok(t.calls.some(x => x[0] === "cancel") && t.calls.some(x => x[0] === "archive"));
  await assert.rejects(createSeatDispatch({ backend: fakeBackend({ waitForFinish: async () => ({ status: "error", error: "agent exited" }) }), home })("p"), { code: "SEAT_FAILED" });
  await assert.rejects(createSeatDispatch({ backend: fakeBackend({ createAgent: async () => { throw new Error("down"); } }), home })("p"), { code: "SEAT_UNAVAILABLE" });
});
