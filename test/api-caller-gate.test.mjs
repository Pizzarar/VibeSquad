// X1c (docs/PLAN_X1_IDENTITY.md): the VS server resolves one caller per request (owner | agent | unknown), the middleware
// is default-deny for non-owner writes except AGENT_WRITE_ALLOWLIST, and every allow-listed handler re-checks the role.
// A real Runner + runner HTTP server answers GET /verify-agent; the VS middleware runs on a temp VIBESQUAD_HOME.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p = "vs-gate-") => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-t0k";
const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");

// Env first: the server modules read VIBESQUAD_HOME / teams per call, but the runner store must live under it.
const HOME = tmp("vs-gate-home-");
const ROOT = tmp("vs-gate-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_PROFILES_PATH = path.join(HOME, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ profiles: [{ name: "Implement", roleKey: "implement" }] }));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VS_AGENT_ID;
delete process.env.PASEO_AGENT_ID;
delete process.env.VS_AGENT_TOKEN;

const { Runner } = await import("../runner/runner.mjs");
const { createServer: createRunnerServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient, agentCallerFromEnv, authHeadersFor } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { localTokenHeaders } = await import("../server/local-token.mjs");
const { getLocalToken, callerFromRequest } = await import("../server/auth.mjs");
const { writeInboxCards, readInboxCards } = await import("../server/inbox.mjs");
const { authorizeBuddyRestartRequest } = await import("../server/brainstorm.mjs");
const { createVibesquadMiddleware, AGENT_WRITE_ALLOWLIST } = await import("../server/vibesquad-api.mjs");

const TEAMS = [
  { id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }, { id: "fresh", name: "Fresh" }, { id: "ui", name: "UI" }, { id: "retired", hub: true, state: "removed" }] },
  { id: "oth", name: "Other", paths: [], lanes: [{ id: "oth", name: "Oth Hub", hub: true }, { id: "oth-main", name: "Oth Main" }] },
];
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
mkdirSync(path.join(ROOT, "docs", "brainstorm"), { recursive: true });
// A stand-in `vs handoff` (cli/vs.mjs is X1b's file): writes the packet for the lane it is run for and records the env it saw.
mkdirSync(path.join(ROOT, "cli"), { recursive: true });
writeFileSync(path.join(ROOT, "cli", "vs.mjs"), `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const d = join(process.env.VIBESQUAD_HOME, "teams", "sq");
mkdirSync(d, { recursive: true });
writeFileSync(join(d, "packet-art.md"), "packet by " + (process.env.PASEO_AGENT_ID || "owner") + "\\n");
`, "utf8");

/** Fake provider: parks (session), echoes a turn on demand. */
function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return {
        pid: 5000,
        ready: Promise.resolve(),
        send(text) { emit("status", { status: "running" }); if (!String(text).startsWith("HOLD:")) { emit("output", { text: `echo:${text}` }); emit("status", { status: "idle" }); } },
        cancel() {},
        kill() {},
      };
    },
  };
}

// One runner + one VS server for the whole file (the squad is static; each test uses its own cards / log lines).
const runnerHome = path.join(HOME, "runner");
const runner = new Runner({ dir: path.join(runnerHome, "agents"), adapters: { claude: fakeAdapter(), codex: fakeAdapter() }, parkGraceMs: 60_000, bgProbe: null });
const mk = (meta) => runner.create({ provider: "claude", cwd: ROOT, meta });
const ids = {
  overlord: mk({ team: "sq", lane: "sq", role: "lead", labels: {} }),
  buddy: mk({ team: "sq", lane: "art", role: "brainstorm", labels: {} }),
  lead: mk({ team: "sq", lane: "art", role: "lead", labels: {} }),
  freshBuddy: mk({ team: "sq", lane: "fresh", role: "brainstorm", labels: {} }), // a lane with a Buddy and no lead
  uiLead: mk({ team: "sq", lane: "ui", role: "lead", labels: {} }),
  othLead: mk({ team: "oth", lane: "oth-main", role: "lead", labels: {} }),
};
ids.worker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead } });
ids.digest = mk({ team: "sq", lane: "art", role: "worker", profile: "Pre-check - Flash", labels: { digestFor: ids.worker } });
const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
// Same process as the spawned stand-in `vs` and sync fs: a loop stall past node's 5s keep-alive makes the server reap a socket the client pool
// is about to reuse -> ECONNRESET -> "runner not responding". Never reap idle sockets in tests (see verdict-gate.test.mjs).
runnerSrv.keepAliveTimeout = 0;
const runnerPort = await listen(runnerSrv);
writeDiscovery(runnerHome, { port: runnerPort, token: ADMIN });

const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {} }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const hits = [];
const vsSrv = http.createServer((req, res) => { hits.push(`${req.method} ${req.url.split("?")[0]}`); api(req, res, () => { res.statusCode = 404; res.end("no"); }); });
vsSrv.keepAliveTimeout = 0;
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });

const OWNER_TOKEN = getLocalToken();
const ownerCookie = () => ({ cookie: `vs_local=${sha256Hex(`vs_local-cookie:${OWNER_TOKEN}`)}` });
const agentHeaders = (id, token = runner.tokensById.get(id)) => ({ "x-vs-agent-id": id, "x-vs-agent-token": token });
/** who: "header" (x-vibesquad-token, the desktop proxy / owner shell shape), "cookie" (vs_local), "none", an agent id, or { headers }. */
const hdr = (who) => (who === "header" ? { "x-vibesquad-token": OWNER_TOKEN } : who === "cookie" ? ownerCookie() : who === "none" ? {} : typeof who === "string" ? agentHeaders(who) : who.headers);
async function call(who, method, route, body, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${vsPort}${route}`, { method, headers: { ...hdr(who), ...extra, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* empty / html */ }
  return { status: r.status, body: json, text };
}
const seedCards = () => writeInboxCards([
  { id: "idea-1", text: "sq card", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
  { id: "idea-2", text: "sq card 2", teamId: "sq", laneId: "art", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
  { id: "idea-9", text: "oth card", teamId: "oth", laneId: "oth-main", status: "parked", createdAt: "2026-11-11T00:00:00.000Z" },
]);
const logBody = (over = {}) => ({ team: "sq", lane: "art", type: "metric", text: "t", ...over });

test("global provider writes require the owner or the owner's live hub lead", async () => {
  const route = "/__vibesquad/providers/disabled";
  const otherHub = mk({ team: "oth", lane: "oth", role: "lead", labels: {} });
  const foreignLane = mk({ team: "sq", lane: "oth", role: "lead", labels: {} });
  const retired = mk({ team: "sq", lane: "retired", role: "lead", labels: {} });
  for (const method of ["POST", "PUT"]) {
    for (const who of [otherHub, foreignLane, retired]) {
      assert.equal((await call(who, method, route, { disabled: [] })).status, 403, method + " " + who);
    }
    for (const who of [ids.overlord, "header"]) {
      const result = await call(who, method, route, { disabled: [] });
      assert.equal(result.status, 200, result.text);
    }
  }
});

test("X1c: callerFromRequest: owner header / cookie → owner; nothing → unknown (an empty id is never the owner); agent headers win over owner proof; bad agent headers → denied 403", async () => {
  const req = (headers) => ({ headers: { host: "127.0.0.1", ...headers }, socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1" }, method: "POST" });
  const verify = async ({ id, token }) => { if (id === ids.worker && token === "ok") return { id, role: "worker", lane: "art", team: "sq" }; const e = new Error("no"); e.status = 403; throw e; };
  assert.equal((await callerFromRequest(req({ "x-vibesquad-token": OWNER_TOKEN }), { verifyAgent: verify })).kind, "owner");
  assert.equal((await callerFromRequest(req(ownerCookie()), { verifyAgent: verify })).kind, "owner");
  assert.equal((await callerFromRequest(req({}), { verifyAgent: verify })).kind, "unknown");
  assert.equal((await callerFromRequest(req({ "x-vs-agent-id": "", "x-vibesquad-token": "" }), { verifyAgent: verify })).kind, "unknown");
  const agent = await callerFromRequest(req({ ...agentHeaders(ids.worker, "ok"), "x-vibesquad-token": OWNER_TOKEN }), { verifyAgent: verify });
  assert.equal(agent.kind, "agent");
  assert.equal(agent.id, ids.worker);
  assert.equal(agent.role, "worker");
  assert.equal(JSON.stringify(agent).includes("ok"), false, "the token is never serialised");
  const bad = await callerFromRequest(req({ ...agentHeaders(ids.worker, "wrong"), "x-vibesquad-token": OWNER_TOKEN }), { verifyAgent: verify });
  assert.equal(bad.kind, "denied");
  assert.equal(bad.status, 403);
  const r = req(agentHeaders(ids.worker, "ok"));
  let n = 0;
  const first = await callerFromRequest(r, { verifyAgent: async (c) => { n++; return verify(c); } });
  assert.equal(await callerFromRequest(r, { verifyAgent: async () => { n++; throw new Error("second call"); } }), first, "cached per request");
  assert.equal(n, 1);
  const down = await callerFromRequest(req(agentHeaders(ids.worker, "ok")), { verifyAgent: async () => { const e = new Error("runner not responding"); e.status = 504; throw e; } });
  assert.equal(down.kind, "denied");
  assert.equal(down.status, 503, "cannot verify → fail closed, not 403");
  // No injected verifier: the default path asks the shared runner backend (discovery under VIBESQUAD_HOME/runner).
  const live = await callerFromRequest(req(agentHeaders(ids.worker)));
  assert.equal(live.kind, "agent");
  assert.equal(live.id, ids.worker);
  assert.equal((await callerFromRequest(req(agentHeaders(ids.worker, "nope")))).status, 403);
});

test("X1c: default-deny: agent headers → POST /restart-runner 403, POST /terminals 403, POST /inbox/send 403 (not on the allow-list); gated reads too; GETs still open", async () => {
  for (const who of [ids.lead, ids.overlord, ids.buddy, ids.worker]) {
    assert.equal((await call(who, "POST", "/__vibesquad/restart-runner", {})).status, 403, `${who} restart-runner`);
    assert.equal((await call(who, "POST", "/__vibesquad/terminals", { cwd: ROOT })).status, 403, `${who} terminals`);
    assert.equal((await call(who, "POST", "/__vibesquad/inbox/send", { cardId: "idea-1" })).status, 403, `${who} inbox/send`);
    assert.equal((await call(who, "POST", `/__vibesquad/runner/agents/${ids.worker}/config`, { model: "x" })).status, 403, `${who} config`);
    assert.equal((await call(who, "POST", "/__vibesquad/runner/sweep", {})).status, 403, `${who} sweep`);
    assert.equal((await call(who, "GET", "/__vibesquad/schedules")).status, 403, `${who} gated read`);
    assert.equal((await call(who, "GET", "/__vibesquad/runner/agents")).status, 200, `${who} plain read`);
  }
  assert.ok(!AGENT_WRITE_ALLOWLIST.some((r) => /restart-runner|terminals|inbox\/send|config|sweep/.test(String(r))), "the allow-list is explicit");
});

test("X1c: a wrong or missing agent token is 403 on every route, with or without the owner header; the runner's /verify-agent is the only source", async () => {
  const partial = { "x-vs-agent-token": runner.tokensById.get(ids.lead) };
  assert.equal((await call("header", "POST", "/__vibesquad/vs-log", logBody({ type: "decision" }), partial)).status, 403);
  const wrong = { headers: { ...agentHeaders(ids.lead, "nope"), "x-vibesquad-token": OWNER_TOKEN } };
  assert.equal((await call(wrong, "GET", "/__vibesquad/runner/agents")).status, 403);
  assert.equal((await call(wrong, "POST", "/__vibesquad/vs-log", logBody())).status, 403);
  assert.equal((await call({ headers: { "x-vs-agent-id": ids.lead } }, "GET", "/__vibesquad/vs-log?team=sq&lane=art")).status, 403, "id without a token");
  assert.equal((await call({ headers: agentHeaders("rn-nobody", "x") }, "GET", "/__vibesquad/runner/agents")).status, 403);
  assert.equal((await call({ headers: { "x-vs-agent-id": "../../etc", "x-vs-agent-token": "x" } }, "GET", "/__vibesquad/runner/agents")).status, 403, "malformed id never reaches the runner");
});

test("X1c: runner spawn: worker + {labels:{role:lead}} → 403; Buddy on its leadless lane → 201 as lead with vs.parent = Buddy; worker spawn → worker in its lane", async () => {
  const spawn = (who, labels) => call(who, "POST", "/__vibesquad/runner/spawn", { config: { provider: "claude", cwd: ROOT, title: "t" }, labels });
  assert.equal((await spawn(ids.worker, { role: "lead", lane: "art", team: "sq" })).status, 403);
  const r = await spawn(ids.freshBuddy, { role: "lead", lane: "fresh", team: "sq" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.agent.labels.role, "lead");
  assert.equal(r.body.agent.labels.lane, "fresh");
  assert.equal(r.body.agent.parentAgentId, ids.freshBuddy);
  assert.equal(runner.status(r.body.agent.id).meta.labels["vs.parent"], ids.freshBuddy);
  assert.equal((await spawn(ids.freshBuddy, { role: "lead", lane: "fresh", team: "sq" })).status, 403, "the lane has a lead now");
  const w = await spawn(ids.worker, { lane: "ui", team: "oth" });
  assert.equal(w.status, 201);
  assert.equal(w.body.agent.labels.role, "worker");
  assert.equal(w.body.agent.labels.lane, "art");
  assert.equal(w.body.agent.labels.team, "sq");
  assert.equal((await spawn(ids.lead, { role: "brainstorm", lane: "art", team: "sq" })).status, 403, "Buddies are spawned by the server");
  // The body cannot name the caller: an owner-shaped request with a `caller` key is still the owner (admin) call.
  const own = await call("header", "POST", "/__vibesquad/runner/spawn", { config: { provider: "claude", cwd: ROOT, title: "o" }, labels: { role: "worker", lane: "ui", team: "sq" }, caller: { id: ids.worker, token: runner.tokensById.get(ids.worker) } });
  assert.equal(own.status, 201);
  assert.equal(own.body.agent.labels.lane, "ui");
  assert.equal(own.body.agent.parentAgentId ?? undefined, undefined);
});

test("X1c: runner agent routes: worker cancel on its lead → 403; lead on its worker → 200; worker input on its lead is a steer with senderId = worker and never owner", async () => {
  assert.equal((await call(ids.worker, "POST", `/__vibesquad/runner/agents/${ids.lead}/cancel`, {})).status, 403);
  assert.equal((await call(ids.lead, "POST", `/__vibesquad/runner/agents/${ids.worker}/cancel`, {})).status, 200);
  const r = await call(ids.worker, "POST", `/__vibesquad/runner/agents/${ids.lead}/input`, { text: "hi lead", owner: true, activeTurnBehavior: "interrupt" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const input = runner.timeline(ids.lead).findLast((e) => e.type === "input");
  assert.equal(input.senderId, ids.worker);
  assert.equal(input.owner, false);
  assert.equal((await call(ids.worker, "POST", `/__vibesquad/runner/agents/${ids.lead}/meta`, { labels: { role: "lead" } })).status, 403);
  assert.equal((await call(ids.worker, "POST", `/__vibesquad/runner/agents/${ids.lead}/archive`, {})).status, 403);
  assert.equal((await call(ids.worker, "POST", `/__vibesquad/runner/agents/${ids.othLead}/input`, { text: "x" })).status, 403, "another Squad");
  // Owner input is still the human turn.
  assert.equal((await call("header", "POST", `/__vibesquad/runner/agents/${ids.lead}/input`, { text: "from the owner" })).status, 200);
  const own = runner.timeline(ids.lead).findLast((e) => e.type === "input");
  assert.equal(own.owner, true);
  assert.equal(own.senderId, undefined);
});

test("X1c: /vs-log attribution: worker `you` 403, `decision` 403, `done` refs forced to self and agent forced to the id; digest done → agent = digest, refs = [digestFor]; lead/Buddy keep today's types minus `you`", async () => {
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "you", text: "spoof" }))).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "decision" }))).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "needs-you" }))).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "handoff" }))).status, 403);
  const done = await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "done", agent: "the-owner", refs: [ids.lead, "abc123"] }));
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.entry.refs, [ids.worker]);
  assert.equal(done.body.entry.agent, ids.worker);
  const blocker = await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "blocker", agent: ids.lead, refs: [ids.lead] }));
  assert.equal(blocker.status, 200);
  assert.deepEqual(blocker.body.entry.refs, [ids.worker]);
  assert.equal(blocker.body.entry.agent, ids.worker);
  const metric = await call(ids.worker, "POST", "/__vibesquad/vs-log", logBody({ type: "metric", refs: [ids.lead, "f1a2b3"] }));
  assert.equal(metric.status, 200);
  assert.deepEqual(metric.body.entry.refs, ["f1a2b3"], "a worker metric never refs another agent");
  assert.equal(metric.body.entry.agent, ids.worker);
  const digest = await call(ids.digest, "POST", "/__vibesquad/vs-log", logBody({ type: "done", agent: "the-owner", refs: [ids.worker, ids.lead] }));
  assert.equal(digest.status, 200, JSON.stringify(digest.body));
  assert.equal(digest.body.entry.agent, ids.digest);
  assert.deepEqual(digest.body.entry.refs, [ids.worker]);
  assert.equal((await call(ids.digest, "POST", "/__vibesquad/vs-log", logBody({ type: "blocker" }))).status, 403, "digest: done and metric only");
  for (const who of [ids.lead, ids.buddy, ids.overlord]) {
    assert.equal((await call(who, "POST", "/__vibesquad/vs-log", logBody({ type: "you" }))).status, 403, `${who} you`);
    const d = await call(who, "POST", "/__vibesquad/vs-log", logBody({ type: "decision", agent: "the-owner", refs: [ids.worker] }));
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.entry.agent, who);
    assert.deepEqual(d.body.entry.refs, [ids.worker]);
    assert.equal((await call(who, "POST", "/__vibesquad/vs-log", logBody({ type: "needs-you" }))).status, 200);
  }
  // The same rules on the UI route (/log): a worker may only post a metric there.
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/log", logBody({ type: "you" }))).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/log", logBody({ type: "decision" }))).status, 403);
  const uiMetric = await call(ids.worker, "POST", "/__vibesquad/log", logBody({ type: "metric", agent: "the-owner" }));
  assert.equal(uiMetric.status, 200);
  assert.equal(uiMetric.body.agent, ids.worker);
  const lines = readFileSync(path.join(HOME, "logs", "sq--art.jsonl"), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.every((l) => l.type !== "you"), "no `you` line was written by an agent");
  assert.ok(lines.every((l) => l.agent !== "the-owner"), "no agent line is attributed to the owner");
});

test("X1c: /inbox/triage: worker delete 403; Squad lead archive 200; other-Squad lead archive 403; agent delete 403; worker add via /inbox is allowed", async () => {
  seedCards();
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/inbox/triage", { action: "delete", cardId: "idea-1" })).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-1" })).status, 403);
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/inbox/triage", { action: "delete", cardId: "idea-1" })).status, 403, "delete is owner-only");
  assert.equal((await call(ids.othLead, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-1" })).status, 403);
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/inbox/triage", { action: "merge", targetId: "idea-1", sourceIds: ["idea-9"] })).status, 403, "a merge touching another Squad's card");
  const ok = await call(ids.lead, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-1" });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.card.status, "archived");
  const cards = readInboxCards();
  assert.equal(cards.find(c => c.id === "idea-1").wakeOrigins[0].id, ids.lead);
  assert.equal(cards.find(c => c.id === "idea-2").wakeOrigins, undefined);
  assert.equal((await call(ids.buddy, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-2" })).status, 200);
  assert.equal((await call(ids.othLead, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-9" })).status, 200, "own Squad");
  seedCards();
  assert.equal((await call(ids.overlord, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-1" })).status, 200, "the Overlord is a lead of the Squad");
  const add = await call(ids.worker, "POST", "/__vibesquad/inbox", { text: "a worker idea", laneId: "art", teamId: "sq" });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.ok(readInboxCards().some(c => c.wakeOrigins?.[0].id === ids.worker));
  // Owner: as today, including delete.
  assert.equal((await call("header", "POST", "/__vibesquad/inbox/triage", { action: "delete", cardId: "idea-2" })).status, 200);
});

test("idea-176: /log, /vs-log and /inbox bind an agent's writes to its own Squad (caller.team); the owner may still write any Squad", async () => {
  const logLines = (team, lane) => {
    const f = path.join(HOME, "logs", `${team}--${lane}.jsonl`);
    return existsSync(f) ? readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  const has = (team, lane, marker) => logLines(team, lane).some((l) => l.text === marker);
  // Another Squad's lead cannot write into this Squad's log, on either route.
  const xv = await call(ids.othLead, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "decision", text: "x176-vs" });
  assert.equal(xv.status, 403, JSON.stringify(xv.body));
  assert.equal(has("sq", "art", "x176-vs"), false, "nothing written to the other Squad's log");
  const xvTeamId = await call(ids.othLead, "POST", "/__vibesquad/vs-log", { teamId: "sq", laneId: "art", type: "decision", text: "x176-vs2" });
  assert.equal(xvTeamId.status, 403, "teamId spelling too");
  assert.equal(has("sq", "art", "x176-vs2"), false);
  const xl = await call(ids.othLead, "POST", "/__vibesquad/log", { team: "sq", lane: "art", type: "decision", text: "x176-log" });
  assert.equal(xl.status, 403, JSON.stringify(xl.body));
  assert.equal(has("sq", "art", "x176-log"), false);
  // The Overlord's one cross-Squad grant is runner input to another Squad's live lead (crossSquadInput); never its log.
  assert.equal((await call(ids.overlord, "POST", "/__vibesquad/vs-log", { team: "oth", lane: "oth-main", type: "decision", text: "x176-ov" })).status, 403);
  assert.equal(has("oth", "oth-main", "x176-ov"), false);
  assert.equal((await call(ids.overlord, "POST", "/__vibesquad/log", { team: "oth", lane: "oth-main", type: "decision", text: "x176-ov2" })).status, 403);
  // A body with no team lands in the caller's Squad (not the "vibesquad" default).
  const own = await call(ids.othLead, "POST", "/__vibesquad/vs-log", { lane: "oth-main", type: "decision", text: "x176-own" });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(has("oth", "oth-main", "x176-own"), true);
  assert.equal(has("vibesquad", "oth-main", "x176-own"), false);
  assert.equal(own.body.path, undefined, "the POST answer carries no host path");
  const ownCase = await call(ids.lead, "POST", "/__vibesquad/vs-log", { team: "SQ", lane: "art", type: "decision", text: "x176-case" });
  assert.equal(ownCase.status, 200, "same Squad, any case");
  // Inbox: another Squad's teamId or lane is refused; a card with no lane stays in the caller's Squad.
  seedCards();
  const xi = await call(ids.othLead, "POST", "/__vibesquad/inbox", { text: "x176 card", teamId: "sq", laneId: "art" });
  assert.equal(xi.status, 403, JSON.stringify(xi.body));
  const xiLane = await call(ids.othLead, "POST", "/__vibesquad/inbox", { text: "x176 card lane", laneId: "art" });
  assert.equal(xiLane.status, 403, `a lane of another Squad: ${JSON.stringify(xiLane.body)}`);
  const xiDefault = await call(ids.othLead, "POST", "/__vibesquad/inbox", { text: "x176 card default", defaultLaneId: "art" });
  assert.equal(xiDefault.status, 403, `a default lane of another Squad: ${JSON.stringify(xiDefault.body)}`);
  const free = await call(ids.othLead, "POST", "/__vibesquad/inbox", { text: "the escape from idle combat loot balance feels off" });
  assert.equal(free.status, 200, JSON.stringify(free.body));
  assert.ok(free.body.added.every((c) => c.teamId === "oth"), `domain sorting never routes an agent's card to another Squad: ${JSON.stringify(free.body.added)}`);
  assert.ok(free.body.added.every((c) => c.laneId === "_unassigned" || ["oth", "oth-main"].includes(c.laneId)), JSON.stringify(free.body.added));
  const mine = await call(ids.worker, "POST", "/__vibesquad/inbox", { text: "x176 worker idea", laneId: "art" });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.added[0].teamId, "sq");
  assert.equal(mine.body.added[0].laneId, "art");
  // The owner (app / shell) keeps writing any Squad.
  assert.equal((await call("header", "POST", "/__vibesquad/vs-log", { team: "oth", lane: "oth-main", type: "decision", text: "x176-owner" })).status, 200);
  assert.equal(has("oth", "oth-main", "x176-owner"), true);
  // idea-4642 L4: owner-shell SPAWN HOLD money needs-you keeps agent: "vibesquad-server" through real /vs-log.
  const srvNy = await call("header", "POST", "/__vibesquad/vs-log", { team: "oth", lane: "oth-main", type: "needs-you", gate: "money", agent: "vibesquad-server", text: "SPAWN HOLD lane oth-main: insufficient credits" });
  assert.equal(srvNy.status, 200, JSON.stringify(srvNy.body));
  assert.equal(srvNy.body.entry?.agent, "vibesquad-server");
  assert.equal(srvNy.body.entry?.gate, "money");
  // An agent caller trying to spoof agent: "vibesquad-server" is still forced to its own verified id.
  const spoofSrv = await call(ids.lead, "POST", "/__vibesquad/vs-log", logBody({ type: "needs-you", gate: "money", agent: "vibesquad-server", text: "spoof server" }));
  assert.equal(spoofSrv.status, 200, JSON.stringify(spoofSrv.body));
  assert.equal(spoofSrv.body.entry?.agent, ids.lead);
  assert.equal((await call("cookie", "POST", "/__vibesquad/log", { team: "oth", lane: "oth-main", type: "you", text: "x176-owner-ui" })).status, 200);
  const ownerCard = await call("header", "POST", "/__vibesquad/inbox", { text: "x176 owner card", teamId: "sq", laneId: "art" });
  assert.equal(ownerCard.status, 200);
  assert.equal(ownerCard.body.added[0].teamId, "sq");
});

test("X1c: /brainstorm-summary: worker 403; that lane's Buddy 200; its lead 200; the Overlord 200; another lane's lead 403; other Squad 403", async () => {
  const post = (who, over = {}) => call(who, "POST", "/__vibesquad/brainstorm-summary", { lane: "art", teamId: "sq", content: "brief", ...over });
  assert.equal((await post(ids.worker)).status, 403);
  assert.equal((await post(ids.uiLead)).status, 403);
  assert.equal((await post(ids.othLead)).status, 403);
  assert.equal((await post(ids.othLead, { lane: "art", teamId: "oth" })).status, 403, "a lane name of another Squad");
  const b = await post(ids.buddy);
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(b.body.laneId, "art");
  const { briefOriginPath } = await import("../server/brief-origin.mjs");
  const stamp = briefOriginPath(path.join(ROOT, b.body.path), "brief", HOME);
  assert.equal(JSON.parse(readFileSync(stamp, "utf8")).wakeOrigins[0].id, ids.buddy);
  assert.equal((await post(ids.lead)).status, 200);
  assert.equal((await post(ids.overlord)).status, 200);
  assert.equal((await post(ids.overlord, { lane: "oth-main", teamId: "oth" })).status, 403, "the Overlord stays inside its Squad");
  assert.equal((await post("header")).status, 200);
});

test("X1c: /handoff: worker 403; the lane's lead 200 and the packet exists with no second POST; other lane lead 403; Overlord 200", async () => {
  const packet = path.join(HOME, "teams", "sq", "packet-art.md");
  rmSync(packet, { force: true });
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art" })).status, 403);
  assert.equal((await call(ids.uiLead, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art" })).status, 403);
  assert.equal((await call(ids.othLead, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art" })).status, 403);
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art", agentId: ids.uiLead })).status, 403, "a lead hands off itself only");
  assert.equal(existsSync(packet), false);
  const before = hits.filter((h) => h === "POST /__vibesquad/handoff").length;
  const r = await call(ids.lead, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art" });
  assert.ok(r.status === 200 || r.status === 202, JSON.stringify(r.body));
  if (r.status === 202) { for (let i = 0; i < 100 && !existsSync(packet); i++) await new Promise((ok) => setTimeout(ok, 50)); }
  // The packet is written before `vs handoff` exits, and the server allows one handoff at a time (429 while handoffRunning): under load the
  // next POST raced the still-running child. Wait for the run to finish (GET `running`), not just for its output.
  for (let i = 0; i < 400; i++) { if ((await call(ids.lead, "GET", "/__vibesquad/handoff?team=sq&lane=art")).body?.running !== true) break; await new Promise((ok) => setTimeout(ok, 50)); }
  assert.equal(existsSync(packet), true, "the packet was written by `vs handoff`");
  assert.equal(readFileSync(packet, "utf8").trim(), `packet by ${ids.lead}`, "the handoff runs as the verified lead");
  assert.equal(hits.filter((h) => h === "POST /__vibesquad/handoff").length, before + 1, "no HTTP loop");
  rmSync(packet, { force: true });
  assert.ok([200, 202].includes((await call(ids.overlord, "POST", "/__vibesquad/handoff", { team: "sq", lane: "art", agentId: ids.lead })).status));
  assert.equal((await call(ids.lead, "GET", "/__vibesquad/handoff?team=sq&lane=art")).status, 200, "the GET stays a plain read");
});

test("X1c: /lead-handoff and /brainstorm-restart: an agent's callerId must be the verified id (403 otherwise); the body cannot smuggle a roster", async () => {
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/lead-handoff", { trigger: "self", agentId: ids.lead, callerId: ids.lead })).status, 403);
  assert.equal((await call(ids.buddy, "POST", "/__vibesquad/lead-handoff", { trigger: "buddy", agentId: ids.lead, callerId: ids.overlord })).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/lead-handoff/confirm", { confirmSuccessorId: ids.lead, callerId: ids.lead })).status, 403);
  assert.equal((await call(ids.worker, "POST", "/__vibesquad/brainstorm-restart", { agentId: ids.buddy, callerId: ids.lead })).status, 403);
  const own = await call(ids.worker, "POST", "/__vibesquad/brainstorm-restart", { agentId: ids.buddy });
  assert.equal(own.status, 403, JSON.stringify(own.body));
  assert.match(String(own.body.error), /only a live lead/);
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/brainstorm-restart", { agentId: ids.buddy, callerId: ids.overlord })).status, 403);
});

test("idea-3861: the HTTP confirm routes share action normalization and refusal validation", async () => {
  const route = "/__vibesquad/lead-handoff";
  const body = { successorId: ids.lead };
  const canonical = await call(ids.worker, "POST", route, { ...body, action: "confirm" });
  assert.equal(canonical.status, 403);
  assert.match(canonical.body.error, /only the successor/);
  for (const [path, action] of [[route, " confirm "], [`${route}/confirm`, "retire"]]) {
    const res = await call(ids.worker, "POST", path, { ...body, action });
    assert.equal(res.status, canonical.status);
    assert.deepEqual(res.body, canonical.body);
  }
  const malformed = await call(ids.worker, "POST", `${route}/confirm`, { confirmSuccessorId: {} });
  assert.equal(malformed.status, 400);
  assert.match(malformed.body.error, /confirmSuccessorId must be a string/);
});

test("idea-3870: POST /__vibesquad/lead-handoff refuses non-manual or missing triggers from verified agent callers with 403 and refuses usedTokens", async () => {
  const sameLanePeerLead = mk({ team: "sq", lane: "art", role: "lead", labels: { ord: "2" } });
  const beforeAgents = new Set(runner.list());
  // Exact exploit: verified lead sends trigger:"auto" + usedTokens:310000 against itself, same-lane lead, and other-lane lead.
  for (const targetId of [ids.lead, sameLanePeerLead, ids.uiLead, ids.othLead]) {
    const r = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", { trigger: "auto", agentId: targetId, usedTokens: 310_000 });
    assert.equal(r.status, 403, `target=${targetId}: ${JSON.stringify(r.body)}`);
    assert.match(String(r.body?.error ?? ""), /self, buddy or overlord/i);
  }
  // Missing and unknown triggers from an agent caller are also 403.
  for (const body of [
    { agentId: ids.lead },
    { agentId: ids.uiLead, usedTokens: 310_000 },
    { trigger: "", agentId: ids.lead },
    { trigger: "auto-250", agentId: ids.uiLead, usedTokens: 260_000 },
    { trigger: "hard-300", agentId: ids.uiLead, usedTokens: 310_000 },
  ]) {
    const r = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", body);
    assert.equal(r.status, 403, `body=${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
  }
  // No successor was spawned and no target lead was retired or stamped.
  assert.deepEqual(runner.list().filter((id) => !beforeAgents.has(id)), []);
  for (const targetId of [ids.lead, sameLanePeerLead, ids.uiLead, ids.othLead]) {
    const meta = runner.status(targetId)?.meta;
    assert.equal(meta?.labels?.role ?? meta?.role, "lead", `${targetId} must remain lead`);
    assert.equal(meta?.labels?.["handoff-hard-300"], undefined, `${targetId} must not be stamped`);
  }
});

test("idea-3852: HTTP /__vibesquad/lead-handoff refuses server-only triggers and usedTokens from authenticated agent callers, and sanitizeBody strips internal DI keys", async () => {
  const { sanitizeBody } = await import("../server/vibesquad-api.mjs");
  const cleaned = sanitizeBody({
    trigger: "self",
    baseHome: "/tmp/evil",
    agentsForTest: [],
    profilesPath: "/tmp/evil.json",
    sharedSlots: false,
    readCompactOutcome: "fake",
    oldLead: { id: "x" },
    agents: [],
    agentClient: {},
    skipBackend: true,
  });
  for (const key of ["baseHome", "agentsForTest", "profilesPath", "sharedSlots", "readCompactOutcome", "oldLead", "agents", "agentClient", "skipBackend"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(cleaned, key), false, `sanitizeBody must strip ${key}`);
  }

  for (const trigger of ["auto", "auto-250", "hard-300", "capped", "turn-rotation", "failover", "owner", "bogus", ""]) {
    const rWorker = await call(ids.worker, "POST", "/__vibesquad/lead-handoff", { trigger, agentId: ids.lead, usedTokens: 300_001 });
    assert.equal(rWorker.status, 403, `worker trigger="${trigger}": ${JSON.stringify(rWorker.body)}`);
    const rLead = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", { trigger, agentId: ids.lead });
    assert.equal(rLead.status, 403, `lead trigger="${trigger}": ${JSON.stringify(rLead.body)}`);
  }
  const rTokSelf = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", { trigger: "self", reason: "wedged", agentId: ids.lead, usedTokens: 300_001 });
  assert.equal(rTokSelf.status, 403, JSON.stringify(rTokSelf.body));
  assert.match(String(rTokSelf.body.error), /usedTokens/);
  const rBadAction = await call(ids.worker, "POST", "/__vibesquad/lead-handoff", { action: "bogus", agentId: ids.lead });
  assert.equal(rBadAction.status, 400, JSON.stringify(rBadAction.body));
  const rNonStringTrigger = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", { trigger: ["self"], agentId: ids.lead });
  assert.equal(rNonStringTrigger.status, 400, JSON.stringify(rNonStringTrigger.body));
  const rNonStringAction = await call(ids.lead, "POST", "/__vibesquad/lead-handoff", { action: ["retire"], agentId: ids.lead });
  assert.equal(rNonStringAction.status, 400, JSON.stringify(rNonStringAction.body));
});

test("X1c: authorizeBuddyRestartRequest / performLeadHandoffHttp: a roster in the body never identifies the caller (DI-only agentsForTest)", async () => {
  const fakeLead = { id: "rn-fake-lead", status: "idle", labels: { role: "lead", team: "sq", lane: "art" } };
  const fakeBuddy = { id: ids.buddy, status: "idle", labels: { role: "brainstorm", team: "sq", lane: "art" } };
  await assert.rejects(authorizeBuddyRestartRequest({ callerId: "rn-fake-lead", agentId: ids.buddy, agents: [fakeLead, fakeBuddy], agentClient: backend }, ROOT), (e) => e.status === 403 && /caller not found/.test(e.message));
  await assert.rejects(authorizeBuddyRestartRequest({ callerId: "rn-fake-lead", agentId: ids.buddy, agentClient: backend }, ROOT, { agentsForTest: [fakeBuddy] }), (e) => e.status === 403);
  await authorizeBuddyRestartRequest({ callerId: "rn-fake-lead", agentId: ids.buddy, agentClient: backend }, ROOT, { agentsForTest: [fakeLead, fakeBuddy] });
  const { performLeadHandoffHttp } = await import("../server/lead-handoff.mjs");
  const lead = { id: ids.lead, status: "idle", labels: { role: "lead", team: "sq", lane: "art" } };
  await assert.rejects(performLeadHandoffHttp({ trigger: "buddy", agentId: ids.lead, callerId: "rn-fake-buddy", agents: [lead, { id: "rn-fake-buddy", status: "idle", labels: { role: "brainstorm", team: "sq", lane: "art" } }], skipBackend: true }, ROOT), (e) => e.status === 403 && /caller not found/.test(e.message));
});

test("X1c: the x-vibesquad-token header alone (desktop proxy / owner shell) and the vs_local cookie behave exactly as today", async () => {
  seedCards();
  for (const who of ["header", "cookie"]) {
    const you = await call(who, "POST", "/__vibesquad/vs-log", logBody({ type: "you", agent: "the-owner", text: "hi", refs: [ids.lead] }));
    assert.equal(you.status, 200, `${who}: ${JSON.stringify(you.body)}`);
    assert.equal(you.body.entry.agent, "the-owner");
    assert.deepEqual(you.body.entry.refs, [ids.lead]);
    assert.equal((await call(who, "POST", "/__vibesquad/log", logBody({ type: "you", text: "ui" }))).status, 200);
    assert.equal((await call(who, "GET", "/__vibesquad/schedules")).status, 200, `${who} gated read`);
    assert.equal((await call(who, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: who === "header" ? "idea-1" : "idea-2" })).status, 200);
    assert.equal((await call(who, "POST", `/__vibesquad/runner/agents/${ids.worker}/cancel`, {})).status, 200);
    assert.equal((await call(who, "POST", "/__vibesquad/brainstorm-summary", { lane: "ui", teamId: "sq", content: "owner brief" })).status, 200);
    assert.equal((await call(who, "POST", "/__vibesquad/lead-handoff", { trigger: "overlord", agentId: ids.lead })).status, 403, "the Overlord trigger still needs a callerId even for the owner (as today)");
  }
  assert.equal((await call("none", "GET", "/__vibesquad/runner/agents")).status, 200, "unknown: reads");
  assert.equal((await call("none", "POST", "/__vibesquad/vs-log", logBody())).status, 403, "unknown: no writes");
  assert.equal((await call("none", "GET", "/__vibesquad/schedules")).status, 403, "unknown: no gated reads");
  assert.equal((await call({ headers: { "x-vibesquad-token": "not-the-token" } }, "POST", "/__vibesquad/vs-log", logBody())).status, 403);
});

test("X1d guard: a process with VS_AGENT_ID and no VS_AGENT_TOKEN is 403 at the VS server and nothing is written or delivered; the old flag and the owner header do not rescue it; with its token the same process is a worker", async () => {
  const env = { VS_AGENT_ID: ids.worker, VIBESQUAD_HOME: HOME };
  assert.deepEqual(agentCallerFromEnv(env), { id: ids.worker, token: "" }, "X1d: no token → the id goes alone, never the admin bearer / local token");
  assert.deepEqual(agentCallerFromEnv({ ...env, VS_AGENT_TOKEN_REQUIRED: "0" }), { id: ids.worker, token: "" }, "the X1a-X1b rollout flag is gone");
  // The runner client refuses the incomplete pair in-process (R1 H1); `headers` is the wire shape, should anything send it.
  assert.throws(() => authHeadersFor(agentCallerFromEnv(env)), (e) => e.status === 403);
  const headers = { "x-vs-agent-id": ids.worker, "x-vs-agent-token": "" };
  const logFile = path.join(HOME, "logs", "sq--art.jsonl");
  const logLen = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).length : 0);
  const n = logLen();
  const r = await call({ headers }, "POST", "/__vibesquad/vs-log", logBody({ type: "done", agent: ids.worker, refs: [ids.lead] }));
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(logLen(), n, "nothing was written");
  assert.equal((await call({ headers }, "POST", `/__vibesquad/runner/agents/${ids.lead}/input`, { text: "x1d-no-token-turn" })).status, 403);
  assert.equal(JSON.stringify(runner.timeline(ids.lead)).includes("x1d-no-token-turn"), false, "the lead got no turn");
  // The owner's local token next to a token-less id does not rescue it: the agent identity wins and fails closed.
  assert.equal((await call({ headers: { ...localTokenHeaders(), ...headers } }, "POST", "/__vibesquad/vs-log", logBody())).status, 403, "an id without its token is refused whatever else the request carries");
  assert.equal(logLen(), n);
  // With the token (exactly what cli/vs.mjs and tools.mjs send) the same process is a worker.
  const withToken = authHeadersFor(agentCallerFromEnv({ ...env, VS_AGENT_TOKEN: runner.tokensById.get(ids.worker) }));
  const w = await call({ headers: withToken }, "POST", "/__vibesquad/vs-log", logBody({ type: "done", agent: "the-owner", refs: [ids.lead] }));
  assert.equal(w.status, 200);
  assert.deepEqual(w.body.entry.refs, [ids.worker]);
  assert.equal(w.body.entry.agent, ids.worker);
});

test("idea-134: verifyAgent treats labels.orphan \"true\" like \"1\" (both are 403 at the VS server)", async () => {
  const one = mk({ team: "sq", lane: "art", role: "worker", labels: { orphan: "1" } });
  const word = mk({ team: "sq", lane: "art", role: "worker", labels: { orphan: "true" } });
  const fine = mk({ team: "sq", lane: "art", role: "worker", labels: { orphan: "" } });
  assert.equal(runner.verifyAgent(one, runner.tokenFor(one)), null);
  assert.equal(runner.verifyAgent(word, runner.tokenFor(word)), null);
  assert.equal(runner.verifyAgent(fine, runner.tokenFor(fine))?.id, fine);
  assert.equal((await call(word, "POST", "/__vibesquad/vs-log", logBody())).status, 403);
  assert.equal((await call(fine, "POST", "/__vibesquad/vs-log", logBody())).status, 200);
});

test("idea-137 (X1b): /inbox/triage checks the role before the body: a worker gets 403 with no card ids, a bogus action or a missing card; a lead/owner still gets the validation answer", async () => {
  seedCards();
  for (const body of [{}, { action: "bogus" }, { action: "archive" }, { action: "archive", cardId: "idea-nope" }, { action: "merge", targetId: "idea-1" }]) {
    const r = await call(ids.worker, "POST", "/__vibesquad/inbox/triage", body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(String(r.body?.error), /leads and Buddies/, JSON.stringify(body));
  }
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/inbox/triage", {})).status, 400, "a lead reaches validation");
  assert.equal((await call(ids.lead, "POST", "/__vibesquad/inbox/triage", { action: "archive", cardId: "idea-nope" })).status, 404, "a lead reaches the card lookup");
  assert.equal((await call("header", "POST", "/__vibesquad/inbox/triage", {})).status, 400, "the owner reaches validation");
});

test("idea-629: a schedule-spawned worker (protected schedule label, runner-verified) may log needs-you as itself; plain, forged and digest workers stay refused", async () => {
  const logLines = (team, lane) => {
    const f = path.join(HOME, "logs", `${team}--${lane}.jsonl`);
    return existsSync(f) ? readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  // The VS server's schedule spawn is an admin create (server/schedules.mjs execute): no caller, labels.schedule set.
  const sched = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { schedule: "sch-abc123", scheduleName: "nightly" } });
  assert.equal(runner.verifyAgent(sched, runner.tokensById.get(sched))?.schedule, "sch-abc123", "verify-agent carries the schedule id");
  assert.equal(runner.verifyAgent(ids.worker, runner.tokensById.get(ids.worker))?.schedule, null, "a plain worker has none");

  const ok = await call(sched, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "needs-you", text: "n629-ok", refs: [ids.lead, "docs/PLAN_X.md", sched] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const row = logLines("sq", "art").find((l) => l.text === "n629-ok");
  assert.ok(row, "written");
  assert.equal(row.type, "needs-you");
  assert.equal(row.agent, sched, "attributed to the verified schedule worker, not the body");
  assert.deepEqual(row.refs, [sched, "docs/PLAN_X.md"], "itself first; another agent's id is dropped");
  const spoofAgent = await call(sched, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "needs-you", text: "n629-agent", agent: ids.overlord });
  assert.equal(spoofAgent.status, 200);
  assert.equal(logLines("sq", "art").find((l) => l.text === "n629-agent")?.agent, sched, "a body agent never re-attributes");
  // The grant is needs-you only: decision and you stay refused for the schedule worker.
  assert.equal((await call(sched, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "decision", text: "n629-dec" })).status, 403);
  assert.equal((await call(sched, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "you", text: "n629-you" })).status, 403);

  // Negative: a plain worker and a digest are still refused (the body's schedule claim is ignored).
  const plain = await call(ids.worker, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "needs-you", text: "n629-plain", schedule: "sch-abc123" });
  assert.equal(plain.status, 403, JSON.stringify(plain.body));
  assert.equal((await call(ids.digest, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "needs-you", text: "n629-dig" })).status, 403);
  // Negative: an agent cannot mint a schedule worker. A lead's spawn with labels.schedule has it stripped by the runner.
  const sp = await call(ids.lead, "POST", "/__vibesquad/runner/spawn", { config: { provider: "claude", cwd: ROOT, title: "forged" }, labels: { schedule: "sch-abc123", scheduleName: "x", role: "worker" } });
  assert.equal(sp.status, 201, JSON.stringify(sp.body));
  const forged = sp.body.agent.id;
  assert.equal(runner.status(forged).meta.labels.schedule, undefined, "stripped at spawn");
  assert.equal(runner.verifyAgent(forged, runner.tokensById.get(forged))?.schedule, null);
  assert.equal((await call(forged, "POST", "/__vibesquad/vs-log", { team: "sq", lane: "art", type: "needs-you", text: "n629-forged" })).status, 403);
  // Negative: nor can an agent label one afterwards (protected meta key), not even its lead on its own lane worker.
  const patch = await call(ids.lead, "POST", `/__vibesquad/runner/agents/${ids.worker}/meta`, { labels: { schedule: "sch-abc123" } });
  assert.equal(patch.status, 403, JSON.stringify(patch.body));
  assert.equal(runner.status(ids.worker).meta.labels.schedule, undefined);
  assert.equal(["n629-plain", "n629-dig", "n629-forged", "n629-dec", "n629-you"].some((t) => logLines("sq", "art").some((l) => l.text === t)), false, "no refused entry was written");
});

test("runner proxy preserves owner plan mode on agent meta writes", async () => {
  const id = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.uiLead } });
  const path = "/__vibesquad/runner/agents/" + id;
  assert.equal((await call("header", "POST", path + "/config", { modeId: "plan" })).status, 200);
  for (const actor of [ids.lead, ids.overlord, ids.uiLead]) {
    for (const patch of [{ permissionMode: "auto" }, { labels: { readOnlyWorker: false } }]) {
      const result = await call(actor, "POST", path + "/meta", patch);
      assert.equal(result.status, 403, result.text);
      assert.equal(runner.agentCallerRecord(id).readOnlySpawn, true);
    }
  }
});

test("both log endpoints bind workers to their verified lane and preserve coordinator routing", async () => {
  const review = mk({ team: "sq", lane: "art", role: "worker", profile: "Review" });
  const unassigned = mk({ team: "sq", role: "worker", profile: "Review" });
  for (const route of ["/__vibesquad/vs-log", "/__vibesquad/log"]) {
    const post = (actor, fields) => call(actor, "POST", route, logBody({ lane: "ui", ...fields }));
    const cases = [[review, "metric", "art"], [ids.worker, "metric", "art"], [ids.lead, "metric", "ui"], ["header", "metric", "ui"]];
    if (route.endsWith("vs-log")) cases.push([ids.worker, "blocker", "art"], [ids.worker, "done", "art"], [ids.digest, "done", "art"]);
    for (const [actor, type, lane] of cases) {
      const result = await post(actor, { type, laneId: "ui" });
      assert.equal(result.status, 200, result.text);
      assert.equal((result.body.entry ?? result.body).lane, lane, route + " " + type);
    }
    assert.equal((await post(unassigned, {})).status, 403);
  }
});

test("idea-3873: the handoff trigger allowlist is immutable", async () => {
  const { AGENT_HANDOFF_TRIGGERS } = await import("../server/vibesquad-api.mjs");
  assert.deepEqual(AGENT_HANDOFF_TRIGGERS, ["self", "buddy", "overlord"]);
  assert.throws(() => AGENT_HANDOFF_TRIGGERS.push("auto"), TypeError);
  assert.throws(() => { AGENT_HANDOFF_TRIGGERS[0] = "auto"; }, TypeError);
});

test("idea-3873: owner handoff rejects an explicit non-string trigger", async () => {
  for (const trigger of [null, 0, false, ["self"], {}]) {
    const r = await call("header", "POST", "/__vibesquad/lead-handoff", { trigger, agentId: "rn-missing" });
    assert.equal(r.status, 400, r.text);
    assert.match(r.body.error, /trigger must be a string/, r.text);
  }
});

test("idea-3873: Buddy and Overlord can hand off a lead through HTTP without a token override", async () => {
  const freshLead = mk({ team: "sq", lane: "fresh", role: "lead", labels: {} });
  const route = "/__vibesquad/lead-handoff";
  for (const [caller, body, lane] of [
    [ids.freshBuddy, { trigger: "buddy", agentId: freshLead }, "fresh"],
    [ids.overlord, { trigger: "overlord", agentId: ids.uiLead, force: true, steer: "Continue the UI plan" }, "ui"],
  ]) {
    const refused = await call(caller, "POST", route, { ...body, usedTokens: 310_000 });
    assert.equal(refused.status, 403, refused.text);
    assert.match(refused.body.error, /usedTokens/);

    const result = await call(caller, "POST", route, { ...body, httpWaitMs: null });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.body.triggered, true, result.text);
    assert.equal(result.body.trigger, body.trigger, result.text);
    assert.equal(result.body.oldLeadId, body.agentId, result.text);
    assert.ok(runner.status(result.body.successorId), result.text);
    assert.equal(result.body.successor.labels.role, "lead", result.text);
    assert.equal(result.body.successor.labels.lane, lane, result.text);
  }
});

test("only unrestricted coordinators may route wake logs across lanes", async () => {
  const restricted = ["lead", "brainstorm", "worker"].map((role, i) =>
    mk({ team: "sq", lane: "art", role, profile: "Implement", labels: { modeId: ["plan", "ask", "read-only"][i] } }));
  for (const route of ["/__vibesquad/vs-log", "/__vibesquad/log"]) {
    const post = (actor, type, lane) => call(actor, "POST", route, logBody({ type, lane, laneId: lane, text: "r4-" + actor + type }));
    for (const actor of restricted) {
      for (const lane of ["art", "ui"]) {
        for (const type of ["decision", "needs-you", ...(route.endsWith("vs-log") ? ["done", "blocker"] : [])]) {
          assert.equal((await post(actor, type, lane)).status, 403, route + type);
        }
      }
      const metric = await post(actor, "metric", "ui");
      assert.equal((metric.body.entry ?? metric.body).lane, "art");
    }
    for (const actor of [ids.lead, ids.buddy, ids.overlord]) {
      const r = await post(actor, "decision", "ui");
      assert.equal(r.status, 200, r.text);
      assert.equal((r.body.entry ?? r.body).lane, "ui");
      assert.equal((r.body.entry ?? r.body).wakeOrigins[0].id, actor);
    }
  }
});

test("restricted callers cannot create idle-kick work through cards or briefs", async () => {
  const review = mk({ team: "sq", lane: "art", role: "worker", profile: "Review" });
  const lead = mk({ team: "sq", lane: "art", role: "lead", labels: { modeId: "plan" } });
  const buddy = mk({ team: "sq", lane: "art", role: "brainstorm", labels: { modeId: "ask" } });
  const hub = mk({ team: "sq", lane: "sq", role: "lead", labels: { modeId: "read-only" } });
  const work = { teamId: "sq", laneId: "ui", content: "## In flight\n- Z1 open: test" };
  const results = [];
  for (const [actor, route, body, method] of [
    [review, "inbox", { ...work, ideas: ["new work"] }],
    [lead, "inbox/triage", { action: "update", cardId: "idea-1", patch: { status: "accepted", laneId: "ui" } }],
    [lead, "inbox/move", work],
    [hub, "brainstorm-summary", work],
    [buddy, "brainstorm-summary", { ...work, laneId: "art" }, "PUT"],
  ]) results.push((await call(actor, method ?? "POST", "/__vibesquad/" + route, body)).status);
  assert.deepEqual(results, [403, 403, 403, 403, 403]);
});

test("restricted leads cannot trip another worker's watch by cancel or archive", async () => {
  const results = [];
  for (const lane of ["art", "sq"]) {
    const actor = mk({ team: "sq", lane, role: "lead", labels: { modeId: "plan" } });
    const target = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement" });
    for (const action of ["cancel", "archive"]) {
      results.push((await call(actor, "POST", "/__vibesquad/runner/agents/" + target + "/" + action, {})).status);
    }
  }
  assert.deepEqual(results, [403, 403, 403, 403]);
});

test("restricted coordinators cannot release workers through promise reconciliation", async () => {
  for (const modeId of ["plan", "ask", "read-only"]) {
    const caller = mk({ team: "sq", lane: "sq", role: "lead", labels: { modeId } });
    for (const path of ["/__vibesquad/proposals", "/api/commitments", "/api/commitments/try"]) {
      const r = await call(caller, "POST", path, { teamId: "sq", lane: "ui", action: path.endsWith("proposals") ? "set-promise" : "propose_for_master" });
      assert.equal(r.status, 403, path);
    }
  }
});

test("idea-4637: owner force unarchives superseded worker; agent and read-only callers cannot", async () => {
  const oldWorker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead } });
  const newWorker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead, respawnOf: oldWorker } });
  const peer = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead } });
  const review = mk({ team: "sq", lane: "art", role: "worker", profile: "Review", labels: { "vs.parent": ids.lead } });
  await backend.updateAgent(oldWorker, { labels: { respawnedAs: newWorker } });
  runner.archive(oldWorker);
  const route = `/__vibesquad/runner/agents/${oldWorker}/unarchive`;
  const leakRe = new RegExp(`successorId|WORKER_SUPERSEDED|${newWorker}`);

  // Owner without force (or non-boolean force) still hits WORKER_SUPERSEDED.
  for (const body of [undefined, {}, { force: false }, { force: "true" }]) {
    const r = await call("header", "POST", route, body);
    assert.notEqual(r.status, 200, `owner body=${JSON.stringify(body)} must not unarchive`);
    assert.match(r.body?.error ?? "", new RegExp(`superseded by ${newWorker}`));
    assert.ok(runner.status(oldWorker).archivedAt);
  }

  // Authorized agent callers (lead/overlord) with force:true are treated as no-force, even if carrying owner headers.
  for (const who of [ids.lead, ids.overlord]) {
    const r = await call(who, "POST", route, { force: true });
    assert.notEqual(r.status, 200, `${who} with force:true must not unarchive`);
    assert.match(r.body?.error ?? "", new RegExp(`superseded by ${newWorker}`));
    assert.ok(runner.status(oldWorker).archivedAt);
  }
  const spoofed = await call(ids.lead, "POST", route, { force: true }, { "x-vibesquad-token": OWNER_TOKEN });
  assert.notEqual(spoofed.status, 200, "agent headers win over owner token for force:true");
  assert.ok(runner.status(oldWorker).archivedAt);

  // Unauthorized agents with force:true get 403 without learning the successor id.
  for (const who of [peer, ids.othLead]) {
    const r = await call(who, "POST", route, { force: true });
    assert.equal(r.status, 403, `${who} with force:true must be 403`);
    assert.doesNotMatch(r.text, leakRe, `${who} must not learn successor id`);
    assert.ok(runner.status(oldWorker).archivedAt);
  }

  // Read-only agent callers (Review, Pre-check digest) with force:true are still refused with 403 and no leak.
  for (const who of [review, ids.digest]) {
    const r = await call(who, "POST", route, { force: true });
    assert.equal(r.status, 403, `read-only agent ${who} must be 403`);
    assert.doesNotMatch(r.text, leakRe, `read-only agent ${who} must not learn successor id`);
    assert.ok(runner.status(oldWorker).archivedAt);
  }

  // Unauthenticated / read-only HTTP caller with force:true stays 403 read-only.
  const anon = await call("none", "POST", route, { force: true });
  assert.equal(anon.status, 403);
  assert.equal(anon.body?.readOnly, true);
  assert.doesNotMatch(anon.text, leakRe);
  assert.ok(runner.status(oldWorker).archivedAt);

  // Owner with explicit { force: true } succeeds (both header token and owner cookie).
  for (const ownerAuth of ["header", "cookie"]) {
    const ok = await call(ownerAuth, "POST", route, { force: true });
    assert.equal(ok.status, 200, `owner (${ownerAuth}) force unarchive: ${ok.text}`);
    assert.equal(ok.body?.ok, true);
    assert.equal(runner.status(oldWorker).archivedAt, null);
    runner.archive(oldWorker);
  }
});
