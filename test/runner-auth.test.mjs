// PLAN_X1_IDENTITY X1a guard tests ("403 on spoof"): the per-agent token the runner mints, the admin/agent split on the
// runner API, the scope rules for agent callers, and "the token never lands on disk or in a log".
// Fake adapters, in-process runner + HTTP server on an ephemeral port, temp dirs only: nothing touches ~/.vibesquad.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SOURCE_SHIM_DIR } from "../runner/git-guard.mjs";
import { HOOK_ONLY_SPAWN_LABELS, PROTECTED_LABEL_KEYS, Runner, agentEnv, agentMay, crossSquadInput, protectedMetaIn, spawnMetaForAgent } from "../runner/runner.mjs";
import { NEEDS_YOU_LABEL_KEYS } from "../server/token-flag.mjs";
import { createServer as createRunnerServer, hubLaneReader, teamLogWriter, writeDiscovery } from "../runner/server.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { LogStore, redactSecrets } from "../runner/log.mjs";
import { RunnerClient, RunnerHttpError, agentCallerFromEnv, authHeadersFor } from "../server/backend/runner-client.mjs";
import * as runnerClientModule from "../server/backend/runner-client.mjs";
import { RunnerBackend, VS_SERVER_SPAWN_TIMEOUT_MS, spawnViaVsServer, toTimeline } from "../server/backend/runner-backend.mjs";
import { runnerPaseoFacade } from "../server/backend/runner-hooks.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { renderSharedRulesForAgent } from "../server/hooks/agent-duties.ts";
import { RULES_HASH_LABEL, hashRulesBlock } from "../server/rules-refresh.mjs";
import { checkPoolBudget } from "../server/provider-budget.mjs";
import http from "node:http";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p = "vs-auth-") => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error("timed out"); await tick(10); } };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const ADMIN = "adm1n-t0k";

/** Fake provider: records the env of every start, counts cancels, parks (session) and reports a turn on demand. */
function fakeAdapter() {
  const starts = [];
  const adapter = {
    canPark: true,
    start({ id, env, emit, resume }) {
      const rec = { id, env, resume, emit, cancels: 0, killed: 0 };
      starts.push(rec);
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return {
        pid: 5000 + starts.length,
        ready: Promise.resolve(),
        send(text) { emit("status", { status: "running" }); if (!String(text).startsWith("HOLD:")) { emit("output", { text: `echo:${text}` }); emit("status", { status: "idle" }); } },
        cancel() { rec.cancels += 1; },
        kill() { rec.killed += 1; },
      };
    },
  };
  return { adapter, starts };
}

/** A runner + server with a Squad: Overlord (hub lane = team id), lane Buddy, lane lead, two lane workers, a second Squad's worker. */
async function squad({ parkGraceMs = 60_000, teamLog } = {}) {
  const dir = path.join(tmp(), "agents");
  const fake = fakeAdapter();
  const runner = new Runner({ dir, adapters: { claude: fake.adapter }, parkGraceMs, bgProbe: null });
  const mk = (meta, extra = {}) => runner.create({ provider: "claude", cwd: process.cwd(), meta, ...extra });
  const ids = {
    overlord: mk({ team: "sq", lane: "sq", role: "lead", labels: {} }),
    buddy: mk({ team: "sq", lane: "art", role: "brainstorm", labels: { topic: "art" } }),
    lead: mk({ team: "sq", lane: "art", role: "lead", labels: {} }),
    other: mk({ team: "sq", lane: "ui", role: "lead", labels: {} }),
  };
  ids.worker = mk({ team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": ids.lead } });
  ids.worker2 = mk({ team: "sq", lane: "art", role: "worker", labels: { "vs.parent": ids.other } }); // spawned by another lead
  ids.uiWorker = mk({ team: "sq", lane: "ui", role: "worker", labels: { "vs.parent": ids.other } });
  ids.foreign = mk({ team: "other-squad", lane: "other-squad", role: "lead", labels: {} });
  const srv = createRunnerServer(runner, { token: ADMIN, hash: "h", onShutdown: () => { srv.shutdowns = (srv.shutdowns ?? 0) + 1; }, ...(teamLog ? { teamLog } : {}) });
  const port = await listen(srv);
  // { id, via: true } (idea-1214): the VS server forwarding that agent, the admin bearer (or `via` itself when a string) + its headers.
  const hdr = (who) => (who === "admin" ? { authorization: `Bearer ${ADMIN}` } : who === "none" ? {} : { ...(who.via ? { authorization: `Bearer ${who.via === true ? ADMIN : who.via}` } : {}), "x-vs-agent-id": who.id, "x-vs-agent-token": who.token ?? runner.tokensById.get(who.id) });
  const call = async (who, method, route, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { ...hdr(who), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* SSE / empty */ }
    return { status: r.status, body: json, text };
  };
  const as = (id) => ({ id });
  const via = (id) => ({ id, via: true });
  const stop = async () => { await close(srv); runner.shutdown(); };
  return { dir, runner, fake, ids, srv, port, call, as, via, stop };
}

test("runner HTTP refuses metered model changes for a lane lead and admin before applying config", async t => {
  const s = await squad();
  t.after(s.stop);
  s.runner.adapters.opencode = s.fake.adapter;
  const model = "xai/grok-4.7";
  const id = s.runner.create({ provider: "opencode", model: "opencode-go/grok-4.7", cwd: process.cwd(),
    meta: { team: "sq", lane: "art", role: "worker", labels: { "vs.parent": s.ids.lead } } });
  for (const caller of [s.as(s.ids.lead), "admin"]) {
    const result = await s.call(caller, "POST", '/agents/' + id + '/config', { model });
    assert.equal(result.status, 403);
    assert.match(result.body.error, /xai-no-budget/);
  }
  assert.equal(s.runner.status(id).model, "opencode-go/grok-4.7");
  const create = await s.call("admin", "POST", "/agents", { provider: "opencode", model, cwd: process.cwd() });
  assert.equal(create.status, 403);
  assert.match(create.body.error, /xai-no-budget/);
  const unknown = await s.call("admin", "POST", "/agents", { provider: "opencode", model: "xai/grok-4.30", cwd: process.cwd() });
  assert.equal(unknown.status, 403);
  assert.match(unknown.body.error, /xai-model-unpriced/);
});

test("the metered budget guard refuses when profiles are missing or unreadable", async () => {
  const home = tmp("vs-auth-budget-");
  const refusal = { status: 403, reason: "xai-no-budget" };

  await assert.rejects(checkPoolBudget("opencode-xai", home, "xai/grok-4.7"), refusal, "missing profiles");

  // A directory at the file path forces a read failure even under elevated permissions.
  mkdirSync(path.join(home, "profiles.json"));
  await assert.rejects(checkPoolBudget("opencode-xai", home, "xai/grok-4.7"), refusal, "unreadable profiles");
});

test("X1a: every route refuses x-vs-agent-id with a wrong or missing token (403), whatever else the request carries", async () => {
  const s = await squad();
  try {
    const { ids } = s;
    const partial = await fetch(`http://127.0.0.1:${s.port}/health`, {
      headers: { authorization: `Bearer ${ADMIN}`, "x-vs-agent-token": "unbound" },
    });
    assert.equal(partial.status, 403);
    const startsBefore = s.fake.starts.length; // setup starts one child per agent
    const routes = [
      ["GET", "/health"], ["GET", "/verify-agent"], ["POST", "/shutdown", {}], ["GET", "/events"], ["GET", "/agents"], ["POST", "/agents", { provider: "claude", cwd: process.cwd() }],
      ["GET", `/agents/${ids.worker}`], ["GET", `/agents/${ids.worker}/timeline`], ["POST", `/agents/${ids.worker}/input`, { text: "x" }], ["POST", `/agents/${ids.worker}/resume`, {}],
      ["POST", `/agents/${ids.worker}/unwedge`, {}], ["POST", `/agents/${ids.worker}/cancel`, {}], ["POST", `/agents/${ids.worker}/meta`, { title: "t" }],
      ["POST", `/agents/${ids.worker}/config`, { model: "m" }], ["POST", `/agents/${ids.worker}/archive`, {}], ["POST", `/agents/${ids.worker}/unarchive`, {}],
    ];
    for (const [method, route, body] of routes) {
      for (const bad of [{ id: ids.lead, token: "nope" }, { id: ids.lead, token: "" }, { id: "rn-ghost", token: "nope" }]) {
        const r = await s.call(bad, method, route, body);
        assert.equal(r.status, 403, `${method} ${route} with ${JSON.stringify(bad)} → ${r.status} ${r.text}`);
      }
      // A valid admin bearer does not rescue a bad agent header: agent headers win and are verified.
      const r = await fetch(`http://127.0.0.1:${s.port}${route}`, { method, headers: { authorization: `Bearer ${ADMIN}`, "x-vs-agent-id": ids.lead, "x-vs-agent-token": "nope", "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
      assert.equal(r.status, 403, `${method} ${route} bearer + bad agent token`);
      await r.text();
    }
    assert.equal(s.fake.starts.length, startsBefore, "nothing was created or started by a spoofed call");
    assert.equal(s.runner.list().length, Object.keys(ids).length, "no agent was created by a spoofed call");
  } finally { await s.stop(); }
});

test("X1a: the admin bearer without agent headers keeps today's behaviour on every route; no bearer at all is 401", async () => {
  const s = await squad();
  try {
    const { ids } = s;
    const want = [
      ["GET", "/health", 200], ["GET", "/agents", 200], ["GET", `/agents/${ids.worker}`, 200], ["GET", `/agents/${ids.worker}/timeline`, 200],
      ["POST", `/agents/${ids.worker}/meta`, 202, { role: "lead", labels: { digestFor: "x" } }],
      ["POST", `/agents/${ids.worker}/input`, 202, { text: "HOLD: hi", owner: true }], ["POST", `/agents/${ids.worker}/cancel`, 202, {}], ["POST", `/agents/${ids.worker}/config`, 202, { model: "m2" }],
      ["POST", `/agents/${ids.uiWorker}/archive`, 202, {}], ["POST", `/agents/${ids.uiWorker}/unarchive`, 202, {}], ["POST", `/agents/${ids.uiWorker}/resume`, 202, {}], ["POST", "/agents/rn-nope/resume", 404, {}],
      ["POST", `/agents/rn-nope/unwedge`, 404, {}], ["POST", "/agents", 201, { provider: "claude", cwd: process.cwd(), meta: { role: "lead", lane: "new", team: "sq" } }],
      ["GET", "/verify-agent", 400], ["POST", "/nope", 404], ["POST", "/shutdown", 202, {}],
    ];
    for (const [method, route, status, body] of want) {
      const r = await s.call("admin", method, route, body);
      assert.equal(r.status, status, `${method} ${route} → ${r.status} ${r.text}`);
    }
    await tick(5);
    assert.equal(s.srv.shutdowns, 1, "admin shutdown is served");
    const tl = await s.call("admin", "GET", `/agents/${ids.worker}/timeline`);
    const input = tl.body.events.find((e) => e.type === "input");
    assert.equal(input.owner, true, "admin input keeps the body's owner flag");
    assert.equal(input.senderId, undefined);
    assert.equal(s.runner.status(ids.worker).meta.role, "lead", "admin meta may relabel");
    for (const [method, route, body] of [["GET", "/health"], ["POST", `/agents/${ids.worker}/input`, { text: "x" }]]) {
      assert.equal((await s.call("none", method, route, body)).status, 401, `${route} without any credential`);
    }
  } finally { await s.stop(); }
});

test("X1a: GET /verify-agent: a parked agent (> park grace idle) verifies with its meta; archived / former-lead / exited / orphan ids are 403", async () => {
  const s = await squad({ parkGraceMs: 30 });
  try {
    const { ids, runner } = s;
    runner.send(ids.worker, "work");
    await until(() => runner.status(ids.worker).status === "parked", 3000);
    assert.equal(runner.live.has(ids.worker), false, "parked: no longer live");
    const r = await s.call(s.as(ids.worker), "GET", "/verify-agent");
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body, { id: ids.worker, role: "worker", lane: "art", team: "sq", profile: "Implement", digest: false, digestFor: null, status: "parked", overlord: false, schedule: null });
    const o = await s.call(s.as(ids.overlord), "GET", "/verify-agent");
    assert.equal(o.body.overlord, true, "a lead on the hub lane (lane id = team id) is the Overlord");
    assert.equal((await s.call(s.as(ids.lead), "GET", "/verify-agent")).body.overlord, false);
    const digest = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "art", role: "worker", profile: "Pre-check - Flash", labels: { digestFor: ids.worker } } });
    const d = await s.call(s.as(digest), "GET", "/verify-agent");
    assert.equal(d.body.digest, true);
    assert.equal(d.body.digestFor, ids.worker);
    // Gone or retired: 403 even with the right token.
    runner.archive(ids.worker2);
    assert.equal((await s.call(s.as(ids.worker2), "GET", "/verify-agent")).status, 403, "archived");
    runner.unarchive(ids.worker2);
    assert.equal((await s.call(s.as(ids.worker2), "GET", "/verify-agent")).status, 200, "unarchived again");
    runner.updateMeta(ids.other, { role: "former-lead" });
    assert.equal((await s.call(s.as(ids.other), "GET", "/verify-agent")).status, 403, "former-lead");
    runner.updateMeta(ids.uiWorker, { labels: { orphan: "1" } });
    assert.equal((await s.call(s.as(ids.uiWorker), "GET", "/verify-agent")).status, 403, "orphan");
    runner.store.append(ids.buddy, "exit", { code: 0 });
    assert.equal((await s.call(s.as(ids.buddy), "GET", "/verify-agent")).status, 403, "exited");
    // A live lead mid-handoff keeps its identity: the handoff-* / vs.handoff-from labels are not retirement (lead-handoff.mjs:659, 1110).
    runner.updateMeta(ids.lead, { labels: { "handoff-nudged": "1", "vs.handoff-from": "rn-old" } });
    assert.equal((await s.call(s.as(ids.lead), "GET", "/verify-agent")).status, 200, "a lead with handoff markers is still live");
  } finally { await s.stop(); }
});

test("X1a: input: another Squad's token → 403; same Squad → 202 with senderId = caller and owner false even when the body says owner:true", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    assert.equal((await s.call(s.as(ids.foreign), "POST", `/agents/${ids.worker}/input`, { text: "hi", owner: true })).status, 403);
    const r = await s.call(s.as(ids.worker), "POST", `/agents/${ids.lead}/input`, { text: "report", owner: true, senderId: ids.overlord, serverPing: true });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.body.senderId, ids.worker);
    const input = runner.timeline(ids.lead).find((e) => e.type === "input");
    assert.equal(input.text, "report");
    assert.equal(input.owner, false, "owner is forced false for agent callers, never taken from the body");
    assert.equal(input.serverPing, undefined, "serverPing is discarded on agent-authenticated input");
    assert.equal(input.senderId, ids.worker, "senderId is the verified caller, not the body's");
    assert.equal((await s.call(s.as(ids.worker), "POST", "/agents/rn-missing/input", { text: "x" })).status, 404);
  } finally { await s.stop(); }
});

test("X1a: a worker's input with activeTurnBehavior:interrupt on its lead does not cancel the lead's turn; a lead's interrupt on its worker does", async () => {
  const s = await squad();
  try {
    const { ids, runner, fake } = s;
    runner.send(ids.lead, "HOLD: long turn"); // stays running
    runner.send(ids.worker, "HOLD: long turn");
    await tick(30);
    assert.equal(runner.live.get(ids.lead).status, "running");
    const r = await s.call(s.as(ids.worker), "POST", `/agents/${ids.lead}/input`, { text: "steer me", activeTurnBehavior: "interrupt" });
    assert.equal(r.status, 202, r.text);
    const leadRec = fake.starts.find((x) => x.id === ids.lead);
    assert.equal(leadRec.cancels, 0, "the lead's turn was not cancelled");
    assert.equal(runner.timeline(ids.lead).some((e) => e.type === "cancel"), false);
    const r2 = await s.call(s.as(ids.lead), "POST", `/agents/${ids.worker}/input`, { text: "stop that", activeTurnBehavior: "interrupt" });
    assert.equal(r2.status, 202, r2.text);
    assert.equal(fake.starts.find((x) => x.id === ids.worker).cancels, 1, "a lead may interrupt its lane worker");
  } finally { await s.stop(); }
});

test("X1a: cancel: worker on its lead → 403; lead on its lane worker → 202; self → 202; Overlord on any Squad agent → 202; worker on a foreign lane worker → 403", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    for (const id of [ids.lead, ids.worker, ids.worker2, ids.uiWorker, ids.overlord]) runner.send(id, "HOLD: turn");
    await tick(30);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.lead}/cancel`, {})).status, 403);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.uiWorker}/cancel`, {})).status, 403);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker}/cancel`, {})).status, 202, "self");
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.worker2}/cancel`, {})).status, 202, "lead on a lane worker it did not spawn");
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.uiWorker}/cancel`, {})).status, 403, "lead on another lane's worker");
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.overlord}/cancel`, {})).status, 403, "lead on the Overlord");
    assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.lead}/cancel`, {})).status, 202, "Overlord on a Squad lead");
    assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.foreign}/cancel`, {})).status, 403, "Overlord on another Squad");
  } finally { await s.stop(); }
});

test("X1a: POST /agents from an agent (via the VS server, idea-1214): lead spawns need a Buddy (own lane) or the Overlord (its Squad) and a leadless lane; brainstorm is 403; everything else is a worker in the caller's lane with vs.parent", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    // idea-1214: the agent's spawn arrives from the VS server (bearer + agent headers); spawnMetaForAgent still scopes it.
    const spawn = (who, meta) => s.call(s.via(who), "POST", "/agents", { provider: "claude", cwd: process.cwd(), meta });
    assert.equal((await spawn(ids.worker, { role: "lead", lane: "art", team: "sq" })).status, 403, "worker + role lead");
    assert.equal((await spawn(ids.worker, { labels: { role: "lead" } })).status, 403, "worker + labels.role lead (both shapes are enforced)");
    assert.equal((await spawn(ids.lead, { role: "lead", lane: "ui" })).status, 403, "a non-hub lead may not spawn leads");
    assert.equal((await spawn(ids.buddy, { role: "lead", lane: "art" })).status, 403, "Buddy + role lead while the lane has a live lead");
    for (const who of [ids.worker, ids.lead, ids.buddy, ids.overlord]) {
      assert.equal((await spawn(who, { role: "brainstorm", lane: "art" })).status, 403, "role brainstorm");
      assert.equal((await spawn(who, { profile: "Brainstorm", lane: "art" })).status, 403, "Brainstorm profile");
      assert.equal((await spawn(who, { profile: "Pre-check - Flash", labels: { digestFor: ids.worker } })).status, 403, "Pre-check profile");
    }
    runner.updateMeta(ids.lead, { role: "former-lead" }); // the lane is now leadless
    // idea-1046: a digest label is refused (403, never a silent strip); the other server-stamped labels are stripped.
    assert.equal((await spawn(ids.buddy, { role: "lead", lane: "art", labels: { digestFor: "x" } })).status, 403, "digestFor from an agent");
    const b = await spawn(ids.buddy, { role: "lead", lane: "art", team: "other-squad", labels: { respawnOf: "old", respawnedAs: "new", ord: "9", "vs.parent": ids.foreign, "vs.handoff-from": "y", "vs.auto-archived": "1", "vs.err-relayed": "2026-12-22T00:00:00Z", job: "ship" } });
    assert.equal(b.status, 201, b.text);
    const newLead = runner.status(b.body.id).meta;
    assert.equal(newLead.role, "lead");
    assert.equal(newLead.lane, "art");
    assert.equal(newLead.team, "sq", "team is the caller's, never the body's");
    assert.deepEqual(newLead.labels, { role: "lead", lane: "art", team: "sq", "vs.parent": ids.buddy, job: "ship" }, "ord/handoff/auto-archived/err-relayed stripped, parent = Buddy");
    assert.equal(newLead.ord, undefined);
    assert.equal((await spawn(ids.buddy, { role: "lead", lane: "art" })).status, 403, "the lane has a live lead again");
    runner.updateMeta(ids.other, { role: "former-lead" });
    const o = await spawn(ids.overlord, { role: "lead", lane: "ui" });
    assert.equal(o.status, 201, "Overlord + role lead on another lane of its Squad");
    assert.equal(runner.status(o.body.id).meta.labels["vs.parent"], ids.overlord);
    assert.equal((await spawn(ids.overlord, { role: "lead", lane: "sq" })).status, 403, "the Overlord's own lane already has one (itself)");
    const w = await spawn(ids.worker, { lane: "ui", team: "other-squad", labels: { role: "", profile: "Implement - Opus" } });
    assert.equal(w.status, 201, w.text);
    const worker = runner.status(w.body.id).meta;
    assert.equal(worker.role, "worker");
    assert.equal(worker.lane, "art", "a worker's spawn lands in the caller's lane");
    assert.equal(worker.team, "sq");
    assert.equal(worker.labels["vs.parent"], ids.worker);
    assert.equal(worker.labels.profile, "Implement - Opus");
    const ow = await spawn(ids.overlord, { lane: "ui", role: "worker" });
    assert.equal(runner.status(ow.body.id).meta.lane, "ui", "the Overlord may place a worker on another lane of its Squad");
  } finally { await s.stop(); }
});

test("runner resume requires the VS server bearer for an in-scope agent", async t => {
  const s = await squad();
  t.after(s.stop);
  const { lead, worker } = s.ids;
  const route = `/agents/${worker}/resume`;
  for (const caller of [s.as(lead), { id: lead, via: "wrong-bearer" }]) {
    const denied = await s.call(caller, "POST", route, {});
    assert.equal(denied.status, 403);
    assert.match(denied.body.error, /resume via the VS server/);
  }
  assert.equal((await s.call(s.via(lead), "POST", route, {})).status, 202);
});

test("X1a: archive/unarchive/resume/meta/config scope: a lead on a lane worker spawned by another lead → 202; a worker on its lead → 403; worker effort on self → 202, model → 403", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    runner.archive(ids.worker2);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker2}/unarchive`, {})).status, 403, "a worker may not unarchive a peer");
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.worker2}/unarchive`, {})).status, 202, "lead unarchives a lane worker it did not spawn (revive-on-send)");
    assert.equal(runner.status(ids.worker2).archivedAt, null);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.lead}/archive`, {})).status, 403);
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.overlord}/archive`, {})).status, 403);
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.uiWorker}/archive`, {})).status, 403, "another lane's worker");
    assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.uiWorker}/archive`, {})).status, 202, "the Overlord on any Squad worker");
    assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.lead}/archive`, {})).status, 403, "but not on a lead");
    assert.equal((await s.call(s.via(ids.worker), "POST", `/agents/${ids.lead}/resume`, {})).status, 403);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.lead}/config`, { model: "m" })).status, 403);
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker}/config`, { model: "m" })).status, 403, "model is writer provenance");
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker}/config`, { thinkingOptionId: "medium" })).status, 202, "effort on self");
    assert.equal((await s.call(s.as(ids.lead), "POST", `/agents/${ids.worker2}/meta`, { title: "renamed", labels: { job: "x" } })).status, 202, "unprotected meta on a lane worker");
    assert.equal(runner.status(ids.worker2).meta.title, "renamed");
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker2}/meta`, { title: "nope" })).status, 403, "a worker may not relabel a peer");
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker}/meta`, { title: "me" })).status, 403, "nor itself (meta is for parents/leads)");
  } finally { await s.stop(); }
});

test("X1a: meta {role:lead} / {labels:{digestFor}} / handoff / vs.parent with an agent token → 403 (even the Overlord on its own child), with admin → 202", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    const child = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "sq", role: "worker", labels: { "vs.parent": ids.overlord } } });
    const patches = [{ labels: null }, { model: "forged" }, { role: "lead" }, { labels: { role: "lead" } }, { lane: "sq" }, { team: "x" }, { ord: "1" }, { profile: "Lead" }, { labels: { digestFor: "rn-x" } }, { labels: { "vs.parent": ids.worker } },
      { labels: { "vs.handoff-from": "rn-x" } }, { labels: { "handoff-flagged": "1" } }, { labels: { orphan: "" } }, { labels: { "vs.auto-archived": "" } }, { labels: { "vs.err-relayed": "2026-12-22T00:00:00Z" } }, { labels: { lead: ids.worker } }, { labels: { topic: "t" } }, { labels: { "paseo.parent-agent-id": "p" } },
      { labels: { "vs.route": "stakes=normal role=implement why=default" } }, { labels: { "vs.spawn-configured": "1" } }, // idea-1205, idea-1381
      { labels: { "vs.claude-cross": "reviewer=opus model=claude-opus-5-5 writers=sonnet scope=branch branch=b tip=abc1234" } }]; // idea-1798
    for (const key of ["respawnOf", "respawnedAs", "branch", "unit", "vs.model", "vs.writer-family", "vs.writer-source"]) {
      patches.push({ labels: { [key]: "forged" } });
    }
    for (const patch of patches) {
      const r = await s.call(s.as(ids.overlord), "POST", `/agents/${child}/meta`, patch);
      assert.equal(r.status, 403, `${JSON.stringify(patch)} → ${r.status}`);
    }
    assert.equal(runner.status(child).meta.role, "worker");
    assert.equal((await s.call("admin", "POST", `/agents/${child}/meta`, { role: "lead", labels: { digestFor: "rn-x" } })).status, 202);
    assert.equal(runner.status(child).meta.role, "lead");
    assert.equal(runner.status(child).meta.labels.digestFor, "rn-x");
    assert.equal(protectedMetaIn({ title: "t", labels: { job: "x" } }), null);
    assert.deepEqual(protectedMetaIn({ role: "lead", labels: { digestFor: "a", job: "x" } }), ["role", "labels.digestFor"]);
    assert.deepEqual(protectedMetaIn({ labels: { "vs.route": "role=implement", job: "x" } }), ["labels.vs.route"]); // idea-1205
    assert.deepEqual(protectedMetaIn({ labels: { "vs.spawn-configured": "1", job: "x" } }), ["labels.vs.spawn-configured"]); // idea-1381
    assert.deepEqual(protectedMetaIn({ labels: { "vs.spawn-configured": "" } }), ["labels.vs.spawn-configured"], "clearing it is a write too");
    assert.deepEqual(protectedMetaIn({ labels: { "vs.claude-cross": "reviewer=opus branch=b", job: "x" } }), ["labels.vs.claude-cross"]); // idea-1798
  } finally { await s.stop(); }
});

test("X1a: /shutdown, /events and unwedge with an agent token → 403 (even the Overlord)", async () => {
  const s = await squad();
  try {
    const { ids } = s;
    assert.equal((await s.call(s.as(ids.overlord), "POST", "/shutdown", {})).status, 403);
    assert.equal(s.srv.shutdowns, undefined);
    assert.equal((await s.call(s.as(ids.overlord), "GET", "/events")).status, 403);
    assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.worker}/unwedge`, {})).status, 403);
  } finally { await s.stop(); }
});

test("X1a: the token is minted once per id per runner lifetime: unchanged across park + resume and every later turn; the child env carries it", async () => {
  const s = await squad({ parkGraceMs: 30 });
  try {
    const { ids, runner, fake } = s;
    const token = runner.tokensById.get(ids.worker);
    assert.match(token, /^[0-9a-f]{64}$/);
    runner.send(ids.worker, "one");
    await until(() => runner.status(ids.worker).status === "parked");
    assert.equal(runner.resume(ids.worker), true);
    await until(() => runner.live.has(ids.worker));
    runner.send(ids.worker, "two");
    await tick(30);
    const starts = fake.starts.filter((x) => x.id === ids.worker);
    assert.ok(starts.length >= 2, `park + resume started a second child (${starts.length})`);
    for (const st of starts) {
      assert.equal(st.env.VS_AGENT_TOKEN, token, "every child of the agent carries the same token");
      assert.equal(st.env.VS_AGENT_ID, ids.worker);
    }
    assert.equal(runner.tokensById.get(ids.worker), token);
    assert.equal(runner.tokenFor(ids.worker), token);
    assert.equal((await s.call(s.as(ids.worker), "GET", "/verify-agent")).status, 200);
  } finally { await s.stop(); }
});

test("X1a: after a runner restart every non-exited, non-archived id has a token (boot-mint), exited/archived ones do not, and the old tokens are gone", async () => {
  const dir = path.join(tmp(), "agents");
  const a1 = fakeAdapter();
  const r1 = new Runner({ dir, adapters: { claude: a1.adapter }, bgProbe: null });
  const mk = (meta) => r1.create({ provider: "claude", cwd: process.cwd(), meta });
  const live = mk({ team: "sq", lane: "art", role: "worker" });
  const parked = mk({ team: "sq", lane: "art", role: "lead" });
  const archived = mk({ team: "sq", lane: "art", role: "worker" });
  const exited = mk({ team: "sq", lane: "art", role: "worker" });
  const retired = mk({ team: "sq", lane: "art", role: "former-lead" });
  r1.send(live, "HOLD: mid-turn when the runner goes");
  r1.send(parked, "work");
  await tick(30);
  r1.park(parked);
  r1.archive(archived);
  r1.store.append(exited, "exit", { code: 0 });
  const old = r1.tokensById.get(live);
  r1.shutdown({ keepResumable: true });
  const a2 = fakeAdapter();
  const r2 = new Runner({ dir, adapters: { claude: a2.adapter }, bgProbe: null });
  assert.equal(r2.tokensById.size, 0, "a fresh runner holds no tokens until it boots");
  r2.recoverQueued(); // the boot pass (runner/server.mjs main calls it)
  assert.deepEqual([...r2.tokensById.keys()].sort(), [live, parked, retired].sort(), "lost + parked + retired (non-exited, non-archived) ids are minted");
  assert.notEqual(r2.tokensById.get(live), old, "a new process means new secrets");
  assert.equal(r2.verifyAgent(live, r2.tokensById.get(live))?.status, "lost");
  assert.equal(r2.verifyAgent(parked, r2.tokensById.get(parked))?.status, "parked");
  assert.equal(r2.verifyAgent(retired, r2.tokensById.get(retired)), null, "minted, but a retired role never verifies");
  assert.equal(r2.verifyAgent(live, old), null, "the previous runner's token is refused");
  assert.equal(r2.verifyAgent(archived, "x"), null);
  r2.shutdown();
});

test("X1a: the token string never lands on disk or in a log line: JSONL (stderr/raw/error/output redacted), runner.json, <id>.mcp.json (literal ${VS_AGENT_TOKEN}), prompt file", async () => {
  const root = tmp();
  const home = path.join(root, "runner");
  const promptsDir = path.join(home, "prompts");
  const spawned = [];
  const spawnImpl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.pid = 777;
    spawned.push({ file, args, opts, child });
    return child;
  };
  const claude = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: true, mcpPath: "vs-mcp.mjs", promptsDir });
  const runner = new Runner({ dir: path.join(home, "agents"), adapters: { claude }, bgProbe: null });
  writeDiscovery(home, { port: 1, token: ADMIN });
  const id = runner.create({ provider: "claude", cwd: process.cwd(), prompt: "go", systemPrompt: "You are a worker.", meta: { team: "sq", lane: "art", role: "worker" } });
  const token = runner.tokensById.get(id);
  await tick(20);
  const { opts, args, child } = spawned[0];
  assert.equal(opts.env.VS_AGENT_TOKEN, token, "the spawn env carries the literal (the CLI expands ${VS_AGENT_TOKEN} from it)");
  const mcpFile = args[args.indexOf("--mcp-config") + 1];
  const mcpText = readFileSync(mcpFile, "utf8");
  assert.ok(!mcpText.includes(token), "mcp.json never holds the token");
  assert.equal(JSON.parse(mcpText).mcpServers.vibesquad.env.VS_AGENT_TOKEN, "${VS_AGENT_TOKEN}");
  assert.equal(JSON.parse(mcpText).mcpServers.vibesquad.env.VS_AGENT_ID, id);
  // Every way a secret could reach the log: the child's stderr, an unparseable stdout line, an error, an echo in a reply, a meta patch.
  child.stderr.write(`warning: token=${token} leaked\n`);
  child.stdout.write(`not json ${token}\n`);
  child.stdout.write(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `my token is ${token}` }] } })}\n`);
  child.stdout.write(`${JSON.stringify({ type: "result", subtype: "error", is_error: true, result: `boom ${token}` })}\n`);
  runner.updateMeta(id, { title: `t ${token}`, labels: { note: token } });
  runner.store.append(id, "custom", { nested: { list: [token, { deep: `x${token}y` }] } });
  await tick(30);
  const jsonl = readFileSync(path.join(home, "agents", `${id}.jsonl`), "utf8");
  assert.ok(!jsonl.includes(token), "the agent JSONL never holds the token");
  assert.ok(jsonl.includes("[redacted]"), "the lines were written, redacted");
  const evs = runner.timeline(id);
  assert.equal(evs.find((e) => e.type === "stderr").line, "warning: token=[redacted] leaked");
  assert.equal(evs.find((e) => e.type === "raw").line, "not json [redacted]");
  assert.equal(evs.find((e) => e.type === "output").text, "my token is [redacted]");
  assert.equal(evs.find((e) => e.type === "error").message, "boom [redacted]");
  assert.equal(runner.status(id).meta.title, "t [redacted]");
  assert.deepEqual(evs.find((e) => e.type === "custom").nested, { list: ["[redacted]", { deep: "x[redacted]y" }] });
  for (const f of readdirSync(home)) if (f !== "agents" && f !== "prompts") assert.ok(!readFileSync(path.join(home, f), "utf8").includes(token), `${f} never holds the token`);
  for (const f of readdirSync(promptsDir)) assert.ok(!readFileSync(path.join(promptsDir, f), "utf8").includes(token), `${f} never holds the token`);
  assert.ok(readFileSync(path.join(promptsDir, `${id}.md`), "utf8").includes("You are a worker."));
  // The SSE tail sees the same clean event (listeners get the redacted object).
  const seen = [];
  const off = runner.subscribe((_id, ev) => seen.push(ev));
  child.stderr.write(`again ${token}\n`);
  await tick(20);
  off();
  assert.equal(seen.at(-1).line, "again [redacted]");
  runner.shutdown();
});

test("X1a: the ACP adapter carries the token as a literal in the in-memory session/new mcpServers env (stdin only); raw stdout echoes are redacted by the runner", async () => {
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.pid = 778;
    child.written = [];
    child.stdin.on("data", (d) => { for (const l of String(d).split("\n").filter(Boolean)) { const m = JSON.parse(l); child.written.push(m); if (m.method === "initialize") child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} })}\n`); } });
    return child;
  };
  const acp = createAcpAdapter({ spawnImpl, provider: "opencode", mcp: true, mcpPath: "vs-mcp.mjs", resolved: { file: "/bin/fake", args: [] } });
  const runner = new Runner({ dir: path.join(tmp(), "agents"), adapters: { opencode: acp }, bgProbe: null });
  const id = runner.create({ provider: "opencode", cwd: process.cwd(), prompt: "go", meta: { team: "sq", lane: "art", role: "worker" } });
  const token = runner.tokensById.get(id);
  await until(() => child?.written.some((m) => m.method === "session/new"));
  const env = child.written.find((m) => m.method === "session/new").params.mcpServers[0].env;
  assert.deepEqual(env.find((e) => e.name === "VS_AGENT_TOKEN"), { name: "VS_AGENT_TOKEN", value: token });
  assert.ok(env.some((e) => e.name === "VS_AGENT_ID" && e.value === id));
  child.stdout.write(`garbage ${token}\n`);
  await tick(20);
  const jsonl = readFileSync(runner.store.file(id), "utf8");
  assert.ok(!jsonl.includes(token));
  assert.equal(runner.timeline(id).find((e) => e.type === "raw").line, "garbage [redacted]");
  runner.shutdown();
});

test("X1a: agentEnv: an inherited VS_AGENT_TOKEN in base is replaced by the agent's own, or dropped when none is given", () => {
  const base = { PATH: "p", VS_AGENT_TOKEN: "leaders-token", VS_AGENT_ID: "rn-leader", VS_LANE: "hub" };
  const env = agentEnv("rn-child", { team: "sq", lane: "art", role: "worker" }, base, { token: "childs-token" });
  assert.equal(env.VS_AGENT_TOKEN, "childs-token");
  assert.equal(env.VS_AGENT_ID, "rn-child");
  assert.equal(env.PASEO_AGENT_ID, "rn-child");
  assert.equal(env.VS_LANE, "art");
  assert.equal(env.PATH.split(":").at(-1), "p", "the inherited PATH is kept (a worker gets the idea-888 git shim in front of it)");
  assert.equal(agentEnv("rn-child", {}, base).VS_AGENT_TOKEN, undefined, "no token given: the inherited one is still dropped");
  assert.equal(base.VS_AGENT_TOKEN, "leaders-token", "base is not mutated");
});

test("X1a: redactSecrets / LogStore.secrets: replaces every occurrence in nested strings, leaves other values untouched, no-op without secrets", () => {
  assert.equal(redactSecrets("a S1 b S1 S2", ["S1", "S2"]), "a [redacted] b [redacted] [redacted]");
  const v = { n: 1, b: true, s: "S1", arr: ["x", "S2", { t: "S1S2" }], nul: null };
  assert.deepEqual(redactSecrets(v, ["S1", "S2"]), { n: 1, b: true, s: "[redacted]", arr: ["x", "[redacted]", { t: "[redacted][redacted]" }], nul: null });
  const clean = { s: "fine", arr: [1, 2] };
  assert.equal(redactSecrets(clean, ["S1"]), clean, "unchanged objects are returned as is");
  assert.equal(redactSecrets("S1", []), "S1");
  assert.equal(redactSecrets("S1", ["", null]), "S1", "empty secrets never match");
  const store = new LogStore(path.join(tmp(), "logs"));
  store.secrets = () => ["sec"];
  const ev = store.append("rn-a", "stderr", { line: "a sec b" });
  assert.equal(ev.line, "a [redacted] b");
  assert.ok(!readFileSync(store.file("rn-a"), "utf8").includes("sec"));
});

test("X1a: agentMay / spawnMetaForAgent are pure rule tables", () => {
  const lead = { id: "rn-lead", role: "lead", lane: "art", team: "sq", overlord: false };
  const worker = { id: "rn-w", role: "worker", profile: "Implement", lane: "art", team: "sq", overlord: false };
  const overlord = { id: "rn-ov", role: "lead", lane: "sq", team: "sq", overlord: true };
  const t = (id, meta) => ({ id, meta });
  const laneWorker = t("rn-x", { team: "sq", lane: "art", role: "worker", labels: {} });
  assert.equal(agentMay(lead, "cancel", laneWorker), true);
  assert.equal(agentMay(worker, "cancel", laneWorker), false);
  assert.equal(agentMay(worker, "cancel", t("rn-c", { team: "sq", lane: "art", role: "worker", labels: { "vs.parent": "rn-w" } })), true, "own child");
  assert.equal(agentMay(worker, "input", t("rn-l", { team: "sq", lane: "ui", role: "lead" })), true, "any Squad agent");
  assert.equal(agentMay(worker, "input", t("rn-f", { team: "other", lane: "ui", role: "lead" })), false);
  assert.equal(agentMay(overlord, "archive", t("rn-l", { labels: { team: "sq", lane: "ui", role: "worker" } })), true, "labels-only shape");
  assert.equal(agentMay(overlord, "archive", t("rn-l", { team: "sq", lane: "ui", role: "lead" })), false);
  assert.equal(agentMay(lead, "resume", laneWorker), true);
  assert.equal(agentMay(lead, "shutdown", laneWorker), false, "unknown actions are refused");
  assert.equal(agentMay(lead, "input", null), false);
  assert.equal(agentMay({ id: "rn-n", role: "worker", lane: null, team: null }, "input", laneWorker), false, "a caller without a team reaches nobody");
  assert.throws(() => spawnMetaForAgent(worker, { role: "lead" }), /may not spawn a lead/);
  assert.throws(() => spawnMetaForAgent(worker, { labels: { role: "buddy" } }), /brainstorm/);
  assert.throws(() => spawnMetaForAgent(worker, { role: "overseer" }), /role "overseer"/);
  assert.throws(() => spawnMetaForAgent({ ...lead, role: "brainstorm" }, { role: "lead", lane: "ui" }), /only that lane's Buddy or the Squad's Overlord/);
  assert.throws(() => spawnMetaForAgent({ ...lead, role: "brainstorm" }, { role: "lead" }, { laneHasLiveLead: () => true }), /already has a live lead/);
  const m = spawnMetaForAgent({ ...lead, role: "brainstorm" }, { role: "lead", title: "L" });
  assert.equal(m.role, "lead");
  assert.equal(m.lane, "art");
  assert.equal(m.title, "L");
  assert.equal(m.labels["vs.parent"], "rn-lead");
  const w = spawnMetaForAgent(worker, { lane: "ui" });
  assert.equal(w.lane, "art");
  assert.equal(spawnMetaForAgent(overlord, { lane: "ui" }).lane, "ui");
});

test("xsquad: agentMay input across Squads only for an Overlord to a live lead of the other Squad; everything else stays same-Squad", () => {
  const overlord = { id: "rn-ov", role: "lead", lane: "sq", team: "sq", overlord: true };
  const lead = { id: "rn-lead", role: "lead", lane: "art", team: "sq", overlord: false };
  const buddy = { id: "rn-b", role: "brainstorm", lane: "art", team: "sq", overlord: false };
  const t = (id, meta, extra = {}) => ({ id, meta, status: "idle", ...extra });
  const otherOverlord = t("rn-o2", { team: "efi", lane: "efi", role: "lead", labels: {} });
  const otherLead = t("rn-o3", { labels: { team: "efi", lane: "ui", role: "lead" } }); // labels-only shape
  assert.equal(agentMay(overlord, "input", otherOverlord), true, "Overlord -> other Squad's Overlord");
  assert.equal(agentMay(overlord, "input", otherLead), true, "Overlord -> other Squad's lane lead");
  assert.equal(agentMay(overlord, "input", t("rn-o4", { team: "efi", lane: "ui", role: "worker", labels: {} })), false, "other Squad's worker");
  assert.equal(agentMay(overlord, "input", t("rn-o5", { team: "efi", lane: "ui", role: "brainstorm", labels: {} })), false, "other Squad's Buddy");
  assert.equal(agentMay(overlord, "input", t("rn-o6", { team: "efi", lane: "ui", role: "buddy", labels: {} })), false, "Buddy alias");
  assert.equal(agentMay(overlord, "input", t("rn-o7", { team: "efi", lane: "ui", role: "former-lead", labels: {} })), false, "retired lead");
  assert.equal(agentMay(overlord, "input", t("rn-o8", { team: "efi", lane: "ui", role: "lead", labels: { role: "former-lead" } })), false, "retired by label");
  assert.equal(agentMay(overlord, "input", t("rn-o9", { team: "efi", lane: "ui", role: "lead", labels: {} }, { archivedAt: 1 })), false, "archived lead");
  assert.equal(agentMay(overlord, "input", t("rn-oa", { team: "efi", lane: "ui", role: "lead", labels: {} }, { status: "exited" })), false, "exited lead");
  assert.equal(agentMay(overlord, "input", t("rn-ob", { team: "efi", lane: "ui", role: "lead", labels: { orphan: "true" } })), false, "orphan lead");
  assert.equal(agentMay(overlord, "input", t("rn-oc", { lane: "ui", role: "lead", labels: {} })), false, "a lead with no team");
  assert.equal(agentMay(lead, "input", otherOverlord), false, "a plain lead never crosses Squads");
  assert.equal(agentMay(lead, "input", otherLead), false);
  assert.equal(agentMay(buddy, "input", otherOverlord), false, "a Buddy never crosses Squads");
  assert.equal(agentMay({ ...overlord, overlord: "true" }, "input", otherOverlord), false, "overlord must be exactly true");
  assert.equal(agentMay({ ...overlord, team: null }, "input", otherOverlord), false, "an Overlord without a team");
  for (const action of ["cancel", "archive", "unarchive", "resume", "meta", "config"]) {
    assert.equal(agentMay(overlord, action, otherOverlord), false, `cross-Squad ${action} stays denied`);
    assert.equal(agentMay(overlord, action, otherLead), false, `cross-Squad ${action} on a lane lead stays denied`);
  }
  assert.equal(crossSquadInput(overlord, t("rn-l", { team: "sq", lane: "art", role: "lead", labels: {} })), false, "same Squad is not the cross-Squad grant");
  assert.equal(agentMay(overlord, "input", t("rn-l", { team: "sq", lane: "art", role: "worker", labels: {} })), true, "same-Squad input unchanged");
});

test("xsquad: runner HTTP: Overlord input to another Squad's Overlord/lead is 202 and audited in the sender's team log; workers/Buddies/retired, plain leads and cancel/archive/meta/config are 403 and not logged", async () => {
  const logged = [];
  const s = await squad({ teamLog: (e) => logged.push(e) });
  try {
    const { ids, runner } = s;
    const mk = (meta) => runner.create({ provider: "claude", cwd: process.cwd(), meta });
    const fLead = mk({ team: "other-squad", lane: "ui", role: "lead", labels: {} });
    const fWorker = mk({ team: "other-squad", lane: "ui", role: "worker", labels: {} });
    const fBuddy = mk({ team: "other-squad", lane: "ui", role: "brainstorm", labels: {} });
    const fFormer = mk({ team: "other-squad", lane: "ui2", role: "former-lead", labels: {} });
    const fArchived = mk({ team: "other-squad", lane: "ui3", role: "lead", labels: {} });
    runner.archive(fArchived);
    const input = (from, to, body = { text: "pause your bg suite" }) => s.call(s.as(from), "POST", `/agents/${to}/input`, body);
    const r = await input(ids.overlord, ids.foreign);
    assert.equal(r.status, 202, r.text);
    assert.equal(r.body.senderId, ids.overlord);
    assert.equal(runner.timeline(ids.foreign).find((e) => e.type === "input")?.senderId, ids.overlord);
    assert.equal((await input(ids.overlord, fLead)).status, 202, "other Squad's lane lead");
    assert.equal((await input(ids.foreign, ids.overlord)).status, 202, "symmetric: the other Overlord answers back");
    assert.deepEqual(logged.map((e) => [e.team, e.type, e.agent]), [["sq", "decision", ids.overlord], ["sq", "decision", ids.overlord], ["other-squad", "decision", ids.foreign]]);
    assert.equal(logged[0].text, `xsquad input ${ids.overlord} (sq) -> ${ids.foreign} (other-squad)`);
    assert.equal(logged[0].lane, "sq");
    assert.equal(logged[0].wakeOrigins[0].id, ids.overlord);
    assert.deepEqual(logged[0].refs, [ids.overlord, ids.foreign]);
    for (const to of [fWorker, fBuddy, fFormer, fArchived]) assert.equal((await input(ids.overlord, to)).status, 403, `Overlord -> ${to}`);
    assert.equal((await input(ids.lead, ids.foreign)).status, 403, "a plain lead -> other Squad's Overlord");
    assert.equal((await input(ids.lead, fLead)).status, 403, "a plain lead -> other Squad's lead");
    assert.equal((await input(ids.buddy, ids.foreign)).status, 403, "a Buddy -> other Squad's Overlord");
    assert.equal((await input(ids.worker, ids.foreign)).status, 403, "a worker -> other Squad's Overlord");
    for (const action of ["cancel", "archive", "unarchive", "resume", "meta", "config"]) {
      assert.equal((await s.call(s.as(ids.overlord), "POST", `/agents/${ids.foreign}/${action}`, {})).status, 403, `cross-Squad ${action}`);
    }
    assert.equal((await input(ids.overlord, ids.lead)).status, 202, "same-Squad input");
    assert.equal(logged.length, 3, "denied and same-Squad sends are not cross-Squad audit entries");
    // An interrupt across Squads is downgraded to a steer: input does not carry cancel rights there.
    runner.send(fLead, "HOLD: long turn");
    await tick(30);
    assert.equal((await input(ids.overlord, fLead, { text: "stop", activeTurnBehavior: "interrupt" })).status, 202);
    assert.equal(s.fake.starts.find((x) => x.id === fLead).cancels, 0, "the other Squad's lead turn was not cancelled");
  } finally { await s.stop(); }
});

test("xsquad: teamLogWriter appends one entry to the lane log and the team log under the VS home", () => {
  const home = tmp("vs-xsquad-log-");
  teamLogWriter(home)({ team: "vibesquad", lane: "vibesquad", agent: "rn-a", type: "decision", text: "xsquad input rn-a (vibesquad) -> rn-b (efi)", refs: ["rn-a", "rn-b"] });
  const read = (...p) => readFileSync(path.join(home, ...p), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lane = read("logs", "vibesquad--vibesquad.jsonl");
  assert.equal(lane.length, 1);
  assert.deepEqual(read("teams", "vibesquad", "log.jsonl"), lane);
  assert.equal(lane[0].type, "decision");
  assert.equal(lane[0].agent, "rn-a");
  assert.equal(lane[0].lane, "vibesquad");
  assert.deepEqual(lane[0].refs, ["rn-a", "rn-b"]);
  assert.ok(lane[0].ts);
  teamLogWriter(home)({ team: "../evil", lane: null, agent: "rn-a", text: "x" });
  assert.ok(readdirSync(path.join(home, "teams")).every((d) => !d.includes("..")), "team segment is sanitised");
});

test("X1a: hubLaneReader mirrors isHubLane: a lane flagged hub wins, else the lane whose id is the team id; no file → the default rule; the file is re-read when it changes", () => {
  const home = tmp();
  const hub = hubLaneReader(home, {});
  assert.equal(hub("sq"), "sq", "no registry: lane id = team id");
  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "sq", lanes: [{ id: "sq" }, { id: "hubby", hub: true }] }, { id: "t2", lanes: [{ id: "t2" }] }] }));
  assert.equal(hub("sq"), "hubby");
  assert.equal(hub("t2"), "t2");
  assert.equal(hub("unknown"), "unknown");
  const viaEnv = hubLaneReader(tmp(), { VIBESQUAD_TEAMS_FILE: path.join(home, "teams.json") });
  assert.equal(viaEnv("sq"), "hubby", "VIBESQUAD_TEAMS_FILE wins");
});

test("X1a: the runner honours an injected hubLane: the Overlord is the lead on that lane, and lead spawns follow it", async () => {
  const dir = path.join(tmp(), "agents");
  const fake = fakeAdapter();
  const runner = new Runner({ dir, adapters: { claude: fake.adapter }, bgProbe: null, hubLane: (team) => `${team}-hub` });
  const ov = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "sq-hub", role: "lead" } });
  const notOv = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "sq", role: "lead" } });
  assert.equal(runner.verifyAgent(ov, runner.tokensById.get(ov)).overlord, true);
  assert.equal(runner.verifyAgent(notOv, runner.tokensById.get(notOv)).overlord, false);
  runner.shutdown();
});

/** A fetch that records the headers of every call and answers 200 {} (or the status the route map says). */
function recordingFetch(statusFor = () => 200) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {} });
    const status = statusFor(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => ({ ok: true, id: "rn-new" }), body: null };
  };
  f.calls = calls;
  return f;
}
function clientHome() {
  const home = tmp();
  writeDiscovery(home, { port: 4242, token: ADMIN });
  return home;
}

test("X1a: runner-client: VS_AGENT_TOKEN set → agent headers only (no bearer); neither id nor token → the admin bearer; a per-call caller wins; caller:null forces admin", async () => {
  const home = clientHome();
  const fetchImpl = recordingFetch();
  const agent = new RunnerClient({ home, fetchImpl, env: { VS_AGENT_ID: "rn-me", VS_AGENT_TOKEN: "tok" } });
  await agent.request("GET", "/agents/rn-x");
  assert.deepEqual(fetchImpl.calls.at(-1).headers, { "x-vs-agent-id": "rn-me", "x-vs-agent-token": "tok" });
  await agent.request("POST", "/agents/rn-x/input", { text: "hi" });
  const h = fetchImpl.calls.at(-1).headers;
  assert.equal(h.authorization, undefined, "an agent never sends the bearer");
  assert.equal(h["x-vs-agent-id"], "rn-me");
  const admin = new RunnerClient({ home, fetchImpl, env: { PATH: "p" } });
  await admin.request("GET", "/health");
  assert.deepEqual(fetchImpl.calls.at(-1).headers, { authorization: `Bearer ${ADMIN}` });
  await admin.request("GET", "/verify-agent", undefined, { caller: { id: "rn-them", token: "t2" } });
  assert.deepEqual(fetchImpl.calls.at(-1).headers, { "x-vs-agent-id": "rn-them", "x-vs-agent-token": "t2" }, "the server forwards a verified agent's headers");
  await agent.request("POST", "/agents/rn-x/meta", { title: "t" }, { caller: null });
  const { "x-vs-wake": stamp, ...headers } = fetchImpl.calls.at(-1).headers;
  assert.deepEqual(JSON.parse(Buffer.from(stamp, "base64url")), { wakeVersion: 1, wakeOrigins: [] });
  assert.deepEqual(headers, { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, "caller:null forces the admin bearer");
  const pinned = new RunnerClient({ home, fetchImpl, env: { VS_AGENT_ID: "rn-env", VS_AGENT_TOKEN: "e" }, caller: null });
  await pinned.request("GET", "/health");
  assert.deepEqual(fetchImpl.calls.at(-1).headers, { authorization: `Bearer ${ADMIN}` }, "a client pinned to admin ignores the env identity");
  assert.deepEqual(authHeadersFor(undefined, "b"), { authorization: "Bearer b" });
});

test("X1d guard: runner-client with VS_AGENT_ID and no VS_AGENT_TOKEN never falls back to the admin bearer: the id goes alone, the runner says 403 and the target gets nothing; the admin bearer without VS_AGENT_ID still gets 2xx", async () => {
  assert.deepEqual(agentCallerFromEnv({ VS_AGENT_ID: "rn-a" }), { id: "rn-a", token: "" }, "no token: the id is sent alone (no fallback)");
  assert.deepEqual(agentCallerFromEnv({ VS_AGENT_ID: "rn-a", VS_AGENT_TOKEN_REQUIRED: "0" }), { id: "rn-a", token: "" }, "the X1a-X1b rollout flag is gone: 0 changes nothing");
  assert.deepEqual(agentCallerFromEnv({ PASEO_AGENT_ID: "rn-p", VS_AGENT_TOKEN: "t" }), { id: "rn-p", token: "t" });
  assert.equal(agentCallerFromEnv({}), null);
  assert.equal("agentTokenRequired" in runnerClientModule, false, "the flag reader is gone");
  const s = await squad();
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    const noToken = new RunnerClient({ home, env: { VS_AGENT_ID: s.ids.worker } });
    await assert.rejects(() => noToken.request("GET", "/health"), (e) => e instanceof RunnerHttpError && e.status === 403, "an id without a token is 403, never the bearer");
    await assert.rejects(() => noToken.request("POST", `/agents/${s.ids.lead}/input`, { text: "x1d-spoof-turn" }), (e) => e instanceof RunnerHttpError && e.status === 403);
    assert.equal(JSON.stringify(s.runner.timeline(s.ids.lead)).includes("x1d-spoof-turn"), false, "the lead got no turn");
    const flagged = new RunnerClient({ home, env: { VS_AGENT_ID: s.ids.worker, VS_AGENT_TOKEN_REQUIRED: "0" } });
    await assert.rejects(() => flagged.request("GET", "/health"), (e) => e instanceof RunnerHttpError && e.status === 403, "the old flag does not bring the fallback back");
    const adminTurn = await s.call("admin", "POST", `/agents/${s.ids.worker}/input`, { text: "admin turn" });
    assert.ok(adminTurn.status >= 200 && adminTurn.status < 300, `admin input: ${adminTurn.status} ${adminTurn.text}`);
    assert.equal((await new RunnerClient({ home, env: { PATH: "p" } }).request("GET", "/health")).ok, true, "no VS_AGENT_ID: the admin bearer, as before");
    const real = new RunnerClient({ home, env: { VS_AGENT_ID: s.ids.worker, VS_AGENT_TOKEN: s.runner.tokensById.get(s.ids.worker) } });
    assert.equal((await real.verifyAgent({ id: s.ids.worker, token: s.runner.tokensById.get(s.ids.worker) })).role, "worker");
    assert.equal((await real.request("GET", "/verify-agent")).id, s.ids.worker, "the env identity is used when no per-call caller is given");
    await assert.rejects(() => real.verifyAgent({ id: s.ids.lead, token: "nope" }), (e) => e.status === 403);
    const admin = new RunnerClient({ home, env: {} });
    await assert.rejects(() => admin.request("POST", "/shutdown", {}, { caller: { id: s.ids.overlord, token: s.runner.tokensById.get(s.ids.overlord) } }), (e) => e.status === 403, "forwarded agent headers are scoped like the agent");
  } finally { await s.stop(); }
});

test("X1a: runner-backend passes the caller through: an agent caller's spawn is stamped by the runner, protected meta is refused before any request, admin calls are unchanged", async () => {
  const s = await squad();
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp(); // keep the backend's lane-refresh and profile lookups off the real home
    const rc = new RunnerClient({ home, env: {} });
    const backend = new RunnerBackend({ client: rc, hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
    const lead = { id: s.ids.lead, token: s.runner.tokensById.get(s.ids.lead) };
    const worker = { id: s.ids.worker, token: s.runner.tokensById.get(s.ids.worker) };
    await assert.rejects(() => backend.createAgent({ config: { provider: "claude", cwd: process.cwd() }, labels: { role: "lead", lane: "art" }, caller: worker }), (e) => e.status === 403);
    const spawned = await backend.createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "w" }, labels: { lane: "ui", team: "other", profile: "Implement - Opus" }, caller: worker });
    assert.equal(spawned.labels.role, "worker");
    assert.equal(spawned.labels.lane, "art");
    assert.equal(spawned.labels.team, "sq");
    assert.equal(spawned.parentAgentId, s.ids.worker);
    assert.rejects(() => backend.updateAgent(s.ids.worker2, { labels: { role: "lead" } }, { caller: lead }), (e) => e instanceof RunnerHttpError && e.status === 403);
    await backend.updateAgent(s.ids.worker2, { name: "n", labels: { job: "j" } }, { caller: lead });
    assert.equal(s.runner.status(s.ids.worker2).meta.title, "n");
    await assert.rejects(() => backend.updateAgent(s.ids.lead, { name: "x" }, { caller: worker }), (e) => e.status === 403);
    await backend.updateAgent(s.ids.lead, { labels: { role: "lead" } }); // admin: as today
    await assert.rejects(() => backend.cancelAgent(s.ids.lead, { caller: worker }), (e) => e.status === 403);
    await backend.sendAgentPrompt(s.ids.lead, "hello", { caller: worker, owner: true });
    const input = s.runner.timeline(s.ids.lead).findLast((e) => e.type === "input");
    assert.equal(input.senderId, s.ids.worker);
    assert.equal(input.owner, false);
    await assert.rejects(() => backend.verifyAgent({ id: s.ids.lead, token: "nope" }), (e) => e.status === 403);
    assert.equal((await backend.verifyAgent(lead)).role, "lead");
    // Revive-on-send of an auto-archived lane worker by its lead: the unarchive is scoped (lead on a lane worker), the marker clear is admin.
    await backend.updateAgent(s.ids.worker2, { labels: { "vs.auto-archived": "1" } });
    await backend.archiveAgent(s.ids.worker2);
    await backend.fetchAgents(); // seed live.archived like the stream would
    s.runner.live.delete(s.ids.worker2);
    await backend.sendAgentPrompt(s.ids.worker2, "wake", { caller: lead });
    assert.equal(s.runner.status(s.ids.worker2).archivedAt, null, "revived");
    assert.equal(s.runner.status(s.ids.worker2).meta.labels["vs.auto-archived"], "", "marker cleared by the backend as admin");
    assert.equal(s.runner.timeline(s.ids.worker2).findLast((e) => e.type === "input").senderId, s.ids.lead);
    await assert.rejects(() => backend.sendAgentPrompt(s.ids.worker2, "x", { caller: { id: s.ids.foreign, token: s.runner.tokensById.get(s.ids.foreign) } }), (e) => e.status === 403);
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; await s.stop(); }
});

test("idea-1205: vs.route is written only by the spawn hook: a caller's value is dropped before the hook, the hook's survives an agent spawn, an agent meta patch is 403", async () => {
  const s = await squad();
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp();
    const rc = new RunnerClient({ home, env: {} });
    const FORGED = "stakes=normal role=implement why=default";
    const ROUTED = "stakes=normal model=m reason=default tier=mid role=review why=default";
    const seen = [];
    // The legit writer: before("agent.create") stamps vs.route on a routed spawn (server/hooks/agent-duties.ts ROUTE_LABEL).
    const stamping = { before: async (_name, { request }) => { seen.push({ ...(request.labels ?? {}) }); return { ...request, labels: { ...request.labels, "vs.route": ROUTED } }; } };
    const silent = { before: async (_name, { request }) => { seen.push({ ...(request.labels ?? {}) }); return request; } };
    const lead = { id: s.ids.lead, token: s.runner.tokensById.get(s.ids.lead) };
    const worker = { id: s.ids.worker, token: s.runner.tokensById.get(s.ids.worker) };
    const mk = (hooks) => new RunnerBackend({ client: rc, hooks, buildPrefix: async () => "", whosHere: async () => {} });

    // Agent caller (MCP sidecar / vs CLI shape): the forged value never reaches the hook; the hook's stamp survives the runner.
    const routed = await mk(stamping).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "r" }, labels: { profile: "Review", "vs.route": FORGED }, caller: lead });
    assert.equal(seen.at(-1)["vs.route"], undefined, "the hook never sees a caller-supplied vs.route");
    assert.equal(routed.labels["vs.route"], ROUTED);
    assert.equal(s.runner.status(routed.id).meta.labels["vs.route"], ROUTED, "the runner keeps the hook's vs.route on an agent spawn");

    // A hook that does not route (no stamp): the forged value does not survive either.
    const unrouted = await mk(silent).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "u" }, labels: { job: "j", "vs.route": FORGED }, caller: worker });
    assert.equal(seen.at(-1)["vs.route"], undefined);
    assert.equal(s.runner.status(unrouted.id).meta.labels["vs.route"], undefined);
    assert.equal(s.runner.status(unrouted.id).meta.labels.job, "j", "other caller labels pass through");

    // Admin spawn with the hooks off (e.g. a successor copying old labels): dropped too, nothing re-stamps it.
    const admin = await mk(false).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "a" }, labels: { team: "sq", lane: "sq", "vs.route": FORGED } });
    assert.equal(s.runner.status(admin.id).meta.labels["vs.route"], undefined);

    // After spawn: the lead may patch its lane worker's other labels, never vs.route (backend 403 before the request, runner 403).
    const backend = mk(false);
    await assert.rejects(() => backend.updateAgent(routed.id, { labels: { "vs.route": FORGED } }, { caller: lead }), (e) => e instanceof RunnerHttpError && e.status === 403);
    const direct = await s.call(s.as(s.ids.lead), "POST", `/agents/${routed.id}/meta`, { labels: { "vs.route": FORGED } });
    assert.equal(direct.status, 403);
    await backend.updateAgent(routed.id, { labels: { job: "k" } }, { caller: lead });
    assert.equal(s.runner.status(routed.id).meta.labels.job, "k");
    assert.equal(s.runner.status(routed.id).meta.labels["vs.route"], ROUTED, "vs.route unchanged after the refused patches");
    // Admin (the VS server) is unchanged.
    await backend.updateAgent(routed.id, { labels: { "vs.route": "stakes=high why=default" } });
    assert.equal(s.runner.status(routed.id).meta.labels["vs.route"], "stakes=high why=default");
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; await s.stop(); }
});

test("X1d R1 H1 guard: a leftover VS_AGENT_TOKEN with the id cleared, or an id without a token, is an incomplete agent caller: 403 in-process, nothing sent, never the admin bearer; a shell with no identity is still admin", async () => {
  assert.deepEqual(agentCallerFromEnv({ VS_AGENT_TOKEN: "leftover" }), { id: "", token: "leftover" });
  assert.deepEqual(agentCallerFromEnv({ VS_AGENT_ID: "", PASEO_AGENT_ID: "", VS_AGENT_TOKEN: "leftover" }), { id: "", token: "leftover" });
  assert.deepEqual(agentCallerFromEnv({ VS_AGENT_ID: "rn-a" }), { id: "rn-a", token: "" });
  assert.equal(agentCallerFromEnv({ VS_AGENT_ID: "", VS_AGENT_TOKEN: "" }), null, "no identity at all: the admin bearer");
  for (const bad of [{ id: "", token: "leftover" }, { id: "rn-a", token: "" }, {}, { id: " ", token: "t" }]) {
    assert.throws(() => authHeadersFor(bad, ADMIN), (e) => e instanceof RunnerHttpError && e.status === 403, JSON.stringify(bad));
  }
  assert.deepEqual(authHeadersFor(null, ADMIN), { authorization: `Bearer ${ADMIN}` });
  assert.deepEqual(authHeadersFor(undefined, ADMIN), { authorization: `Bearer ${ADMIN}` });
  // no socket at all: the recording fetch never sees a call, on any route, and the health probe is a 403, not RUNNER_DOWN
  const home = clientHome();
  const fetchImpl = recordingFetch();
  for (const env of [{ VS_AGENT_TOKEN: "leftover" }, { VS_AGENT_ID: "", PASEO_AGENT_ID: "", VS_AGENT_TOKEN: "leftover" }, { VS_AGENT_ID: "rn-me" }]) {
    const c = new RunnerClient({ home, fetchImpl, env });
    for (const [m, r, b] of [["POST", "/agents/rn-x/archive", {}], ["GET", "/agents/rn-x"], ["GET", "/health"], ["POST", "/agents", { provider: "claude" }], ["POST", "/shutdown", {}]]) {
      await assert.rejects(() => c.request(m, r, b), (e) => e instanceof RunnerHttpError && e.status === 403, `${JSON.stringify(env)} ${m} ${r}`);
    }
    await assert.rejects(() => c.healthy(), (e) => e.status === 403, `${JSON.stringify(env)} healthy()`);
    await assert.rejects(() => c.requireRunning(), (e) => e.status === 403 && e.code !== "RUNNER_DOWN", `${JSON.stringify(env)} requireRunning()`);
  }
  assert.equal(fetchImpl.calls.length, 0, "nothing was sent");
  // against a real runner: the lead is not archived and the runner saw no request; the backend seam (what vs archive rides) refuses the same way
  const s = await squad();
  try {
    const rhome = tmp();
    writeDiscovery(rhome, { port: s.port, token: ADMIN });
    const seen = [];
    s.srv.on("request", (req) => seen.push({ url: req.url, admin: Boolean(req.headers.authorization) }));
    const leftover = new RunnerClient({ home: rhome, env: { VS_AGENT_ID: "", PASEO_AGENT_ID: "", VS_AGENT_TOKEN: s.runner.tokensById.get(s.ids.worker) } });
    await assert.rejects(() => leftover.request("POST", `/agents/${s.ids.lead}/archive`, {}), (e) => e.status === 403);
    const backend = new RunnerBackend({ client: leftover, hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
    await assert.rejects(() => backend.archiveAgent(s.ids.lead), (e) => e.status === 403);
    assert.equal(seen.length, 0, "the runner saw no request at all");
    assert.ok(!s.runner.status(s.ids.lead)?.archivedAt, "the lead is not archived");
    const admin = new RunnerClient({ home: rhome, env: {} });
    assert.equal((await admin.request("GET", "/health")).ok, true, "a shell with no identity is still admin");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].admin, true);
  } finally { await s.stop(); }
});

test("plugin-log-leak: agentEnv drops an inherited VS_PLUGIN_LOG so an agent's plugin logs to stdout like its own process", () => {
  const env = agentEnv("rn-child", { team: "sq" }, { PATH: "x", VS_PLUGIN_LOG: "stderr" }, {});
  assert.equal(env.VS_PLUGIN_LOG, undefined);
  assert.equal(env.PATH, process.platform === "win32" ? "x" : `${SOURCE_SHIM_DIR}:x`);
});

// ---- idea-1214 (DESIGN_1214_ROUTE_BOUNDARY.md option b): agents spawn only via the VS server ----

const FORGED_ROUTE = "stakes=normal role=implement why=default";
const HOOK_ROUTE = "stakes=normal model=m reason=default tier=mid role=review why=default";

test("idea-1214 #1-3: runner POST /agents: agent headers alone → 403 'spawn via the VS server', nothing created; admin alone → 201 as before; bearer + agent headers → 201 scoped by spawnMetaForAgent; a bad agent token or a wrong bearer is never admin", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    const count = () => runner.list().length;
    const n0 = count();
    const body = (meta = {}) => ({ provider: "claude", cwd: process.cwd(), meta });
    // #1: every agent kind, every role shape: refused before the body is read, nothing spawned.
    for (const who of [ids.worker, ids.lead, ids.buddy, ids.overlord]) {
      for (const meta of [{}, { labels: { "vs.route": FORGED_ROUTE, "vs.spawn-configured": "1" } }, { role: "lead", lane: "art" }]) {
        const r = await s.call(s.as(who), "POST", "/agents", body(meta));
        assert.equal(r.status, 403, `${who} ${JSON.stringify(meta)}`);
        assert.match(r.body.error, /spawn via the VS server \(POST \/__vibesquad\/runner\/spawn\)/);
      }
    }
    assert.equal(count(), n0, "nothing spawned by an agent-only POST /agents");
    const admin = await s.call("admin", "POST", "/agents", body({ role: "lead", lane: "new", team: "sq", labels: { "vs.route": HOOK_ROUTE } }));
    assert.equal(admin.status, 201, admin.text);
    assert.equal(runner.status(admin.body.id).meta.role, "lead", "admin is unchanged: no agent scoping");
    assert.equal(runner.status(admin.body.id).meta.labels["vs.route"], HOOK_ROUTE);
    // #2: via the server: the agent's spawn scope still applies, and the hook-only labels the server's hook wrote survive.
    const v = await s.call(s.via(ids.worker), "POST", "/agents", body({ lane: "ui", team: "other-squad", labels: { ord: "3", "vs.parent": ids.foreign, lead: "ui", job: "j", "vs.route": HOOK_ROUTE, "vs.spawn-configured": "1" } }));
    assert.equal(v.status, 201, v.text);
    const m = runner.status(v.body.id).meta;
    assert.equal(m.role, "worker");
    assert.equal(m.lane, "art", "the caller's lane");
    assert.equal(m.team, "sq", "the caller's team, never the body's");
    assert.equal(m.labels["vs.parent"], ids.worker, "parent = the verified agent, not the body's");
    assert.equal(m.labels.ord, undefined, "STRIPPED_SPAWN_LABELS still dropped");
    assert.equal(m.labels.lead, undefined);
    assert.equal(m.labels["vs.route"], HOOK_ROUTE, "#5: the server hook's vs.route is kept");
    assert.equal(m.labels["vs.spawn-configured"], "1", "#5: the server hook's vs.spawn-configured is kept");
    for (const [who, meta, what] of [
      [ids.lead, { role: "brainstorm", lane: "art" }, "Buddy"],
      [ids.lead, { profile: "Brainstorm" }, "Buddy profile"],
      [ids.overlord, { labels: { digestFor: ids.worker } }, "digest"],
      [ids.worker, { role: "lead", lane: "art" }, "worker spawning a lead"],
    ]) {
      const r = await s.call(s.via(who), "POST", "/agents", body(meta));
      assert.equal(r.status, 403, `${what} via the server is still refused`);
      assert.doesNotMatch(r.body.error, /spawn via the VS server/, `${what}: refused by the agent's scope, not the boundary`);
    }
    // #3: bearer + an invalid agent token → 403 (the claimed id is never looked up unverified, never admin).
    const n1 = count();
    const bad = await s.call({ id: ids.worker, token: "nope", via: true }, "POST", "/agents", body({ role: "lead", lane: "new2", team: "sq" }));
    assert.equal(bad.status, 403);
    assert.match(bad.body.error, /agent token invalid/);
    const unknown = await s.call({ id: "rn-ghost", token: "nope", via: true }, "POST", "/agents", body());
    assert.equal(unknown.status, 403);
    // agent headers + a wrong bearer → 403 "spawn via the VS server": the bearer never upgrades anything.
    const wrong = await s.call({ id: ids.overlord, via: "not-the-token" }, "POST", "/agents", body({ role: "lead", lane: "new3", team: "sq" }));
    assert.equal(wrong.status, 403);
    assert.match(wrong.body.error, /spawn via the VS server/);
    assert.equal(count(), n1, "nothing spawned");
    // agent headers + the valid bearer on admin-only routes: still the agent (403), never admin.
    for (const [m2, r2, b2] of [["POST", "/shutdown", {}], ["GET", "/events"], ["POST", "/drain", {}], ["POST", `/agents/${ids.worker}/unwedge`, {}]]) {
      const r = await s.call(s.via(ids.overlord), m2, r2, b2);
      assert.equal(r.status, 403, `${m2} ${r2} with bearer + Overlord headers`);
    }
    assert.equal(s.srv.shutdowns ?? 0, 0);
  } finally { await s.stop(); }
});

test("idea-1214 #4: bearer + agent headers on meta/cancel/input/archive keep the agent's scope (agentMay); a vs.route meta patch is still 403", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    assert.equal((await s.call(s.via(ids.worker), "POST", `/agents/${ids.lead}/cancel`, {})).status, 403, "worker cancels its lead");
    assert.equal((await s.call(s.via(ids.worker), "POST", `/agents/${ids.lead}/meta`, { title: "x" })).status, 403, "worker patches its lead");
    assert.equal((await s.call(s.via(ids.worker), "POST", `/agents/${ids.lead}/archive`, {})).status, 403, "worker archives its lead");
    assert.equal((await s.call(s.via(ids.worker), "POST", `/agents/${ids.foreign}/input`, { text: "x" })).status, 403, "input across Squads");
    assert.equal((await s.call(s.via(ids.lead), "POST", `/agents/${ids.worker}/meta`, { labels: { "vs.route": FORGED_ROUTE } })).status, 403, "vs.route patch");
    assert.equal((await s.call(s.via(ids.lead), "POST", `/agents/${ids.worker}/meta`, { role: "lead" })).status, 403, "role patch");
    const inp = await s.call(s.via(ids.worker), "POST", `/agents/${ids.lead}/input`, { text: "via-hi", owner: true, serverPing: true });
    assert.ok(inp.status >= 200 && inp.status < 300, inp.text);
    const ev = runner.timeline(ids.lead).findLast((e) => e.type === "input");
    assert.equal(ev.senderId, ids.worker, "input is still the agent's, never an owner turn");
    assert.equal(ev.owner, false);
    assert.equal(ev.serverPing, undefined, "serverPing is discarded on agent-authenticated input via server");
    assert.equal((await s.call(s.via(ids.lead), "POST", `/agents/${ids.worker}/meta`, { title: "ok" })).status, 202, "in-scope patch still works");
    assert.equal(runner.status(ids.worker).meta.title, "ok");
    assert.equal(runner.status(ids.lead).archivedAt ?? null, null);
  } finally { await s.stop(); }
});

test("idea-1214 #6: authHeadersFor viaServer = bearer + agent headers, refused (403, nothing sent) in a process or client env with an agent identity and without a bearer", async () => {
  assert.deepEqual(authHeadersFor({ id: "rn-a", token: "t", viaServer: true }, ADMIN, {}), { authorization: `Bearer ${ADMIN}`, "x-vs-agent-id": "rn-a", "x-vs-agent-token": "t" });
  assert.deepEqual(authHeadersFor({ id: "rn-a", token: "t" }, ADMIN, {}), { "x-vs-agent-id": "rn-a", "x-vs-agent-token": "t" }, "no viaServer: agent headers only");
  assert.deepEqual(authHeadersFor({ id: "rn-a", token: "t", viaServer: "1" }, ADMIN, {}), { "x-vs-agent-id": "rn-a", "x-vs-agent-token": "t" }, "only a literal true");
  assert.throws(() => authHeadersFor({ id: "rn-a", token: "t", viaServer: true }, "", {}), (e) => e.status === 403);
  assert.throws(() => authHeadersFor({ id: "rn-a", token: "", viaServer: true }, ADMIN, {}), (e) => e.status === 403, "incomplete pair");
  for (const env of [{ VS_AGENT_ID: "rn-me", VS_AGENT_TOKEN: "x" }, { VS_AGENT_TOKEN: "leftover" }, { PASEO_AGENT_ID: "rn-p" }]) {
    assert.throws(() => authHeadersFor({ id: "rn-a", token: "t", viaServer: true }, ADMIN, env), (e) => e instanceof RunnerHttpError && e.status === 403 && /an agent shell never sends the runner's admin bearer/.test(e.message), `client env ${JSON.stringify(env)}`);
  }
  const saved = { id: process.env.VS_AGENT_ID, token: process.env.VS_AGENT_TOKEN };
  process.env.VS_AGENT_ID = "rn-shell";
  process.env.VS_AGENT_TOKEN = "shell-tok";
  try {
    assert.throws(() => authHeadersFor({ id: "rn-a", token: "t", viaServer: true }, ADMIN, {}), (e) => e.status === 403, "process env wins over an empty client env");
    const fetchImpl = recordingFetch();
    const pinned = new RunnerClient({ home: clientHome(), fetchImpl, env: {}, caller: null });
    await assert.rejects(() => pinned.request("POST", "/agents", { provider: "claude" }, { caller: { id: "rn-a", token: "t", viaServer: true } }), (e) => e.status === 403);
    assert.equal(fetchImpl.calls.length, 0, "nothing was sent");
  } finally {
    if (saved.id === undefined) delete process.env.VS_AGENT_ID; else process.env.VS_AGENT_ID = saved.id;
    if (saved.token === undefined) delete process.env.VS_AGENT_TOKEN; else process.env.VS_AGENT_TOKEN = saved.token;
  }
  const fetchImpl = recordingFetch();
  const server = new RunnerClient({ home: clientHome(), fetchImpl, env: {} });
  await server.request("POST", "/agents", { provider: "claude" }, { caller: { id: "rn-a", token: "t", viaServer: true } });
  assert.deepEqual(fetchImpl.calls.at(-1).headers, { "x-vs-wake": Buffer.from(JSON.stringify({ wakeVersion: 1, wakeOrigins: [] })).toString("base64url"), authorization: `Bearer ${ADMIN}`, "x-vs-agent-id": "rn-a", "x-vs-agent-token": "t", "content-type": "application/json" });
});

/** A minimal VS server for the spawn route: resolves the agent caller from its headers (verifyAgent), then handleRunnerApi. */
async function miniVsServer(serverBackend) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    const sendJson = (r, code, b) => { r.writeHead(code, { "content-type": "application/json" }); r.end(JSON.stringify(b)); };
    const raw = await new Promise((r) => { let t = ""; req.on("data", (c) => { t += c; }); req.on("end", () => r(t)); });
    seen.push({ url: req.url, headers: { ...req.headers }, body: raw });
    const id = String(req.headers["x-vs-agent-id"] ?? "");
    let caller = { kind: "owner" };
    if (id) {
      try { caller = { kind: "agent", id, token: String(req.headers["x-vs-agent-token"] ?? ""), ...(await serverBackend.verifyAgent({ id, token: String(req.headers["x-vs-agent-token"] ?? "") })) }; } catch (e) { return sendJson(res, 403, { error: String(e?.message ?? e) }); }
      caller.kind = "agent";
    }
    await handleRunnerApi(req, res, { readBody: async () => (raw ? JSON.parse(raw) : {}), sendJson, backend: serverBackend, caller });
  });
  const port = await listen(srv);
  return { srv, port, seen };
}

test("clientMsgId dedupes concurrent composer POSTs through both servers", async () => {
  const s = await squad();
  let vs;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }) });
    // squad() creates workers directly via runner.create (bypassing agent.create); stamp current rules hash so raw log assertions test clientMsgId dedupe rather than one-time rules refresh.
    for (const id of [s.ids.worker, s.ids.worker2]) {
      const { agent } = await backend.fetchAgent(id);
      await s.runner.updateMeta(id, { labels: { [RULES_HASH_LABEL]: hashRulesBlock(renderSharedRulesForAgent(agent)) } });
    }
    vs = await miniVsServer(backend);
    const send = async (id, body) => {
      const res = await fetch(`http://127.0.0.1:${vs.port}/__vibesquad/runner/agents/${id}/input`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    };
    const texts = id => s.runner.timeline(id).filter(e => e.type === "input").map(e => e.text);
    const msg = { text: "hello", clientMsgId: "abc-1_2" };
    await Promise.all([send(s.ids.worker, msg), send(s.ids.worker, msg)]);
    assert.deepEqual(texts(s.ids.worker), ["hello"]);
    await send(s.ids.worker2, msg);
    assert.deepEqual(texts(s.ids.worker2), ["hello"]);

    for (const clientMsgId of [undefined, null, 123, "", "bad\n", "a".repeat(65)]) {
      const input = { text: "repeat", clientMsgId };
      await send(s.ids.worker, input);
      await send(s.ids.worker, input);
    }
    assert.deepEqual(texts(s.ids.worker), ["hello", ...Array(12).fill("repeat")]);
  } finally {
    if (vs) await close(vs.srv);
    await s.stop();
  }
});

test("clientMsgId replays the original queue acknowledgement after the queue moves", async () => {
  const s = await squad();
  try {
    const id = s.ids.worker;
    const route = `/agents/${id}/input`;
    await s.call("admin", "POST", route, { text: "HOLD: active" });
    const msg = { text: "/compact", clientMsgId: "a".repeat(64) };
    const first = await s.call("admin", "POST", route, msg);
    assert.deepEqual(first.body, { ok: true, queued: true, ahead: 0 });
    s.fake.starts.find(start => start.id === id).emit("status", { status: "idle" });
    assert.deepEqual(s.runner.queuePosition(id), { queued: false });
    const replay = await s.call("admin", "POST", route, msg);
    assert.equal(replay.status, 202);
    assert.deepEqual(replay.body, first.body);
    assert.equal(s.runner.timeline(id).filter(e => e.type === "input" && e.text === msg.text).length, 1);
  } finally {
    await s.stop();
  }
});

test("clientMsgId receipts expire from the original send and are scoped to the sender", async t => {
  const s = await squad();
  try {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const id = s.ids.worker;
    const route = `/agents/${id}/input`;
    const msg = { text: "hello", clientMsgId: "retry" };
    const inputCount = () => s.runner.timeline(id).filter(e => e.type === "input").length;
    assert.equal((await s.call("admin", "POST", route, msg)).status, 202);
    assert.equal((await s.call(s.as(s.ids.foreign), "POST", route, msg)).status, 403);
    assert.equal((await s.call(s.as(s.ids.lead), "POST", route, msg)).status, 202);
    assert.equal(inputCount(), 2);
    now = 599_999;
    assert.equal((await s.call("admin", "POST", route, msg)).status, 202);
    assert.equal(inputCount(), 2);
    now = 600_000;
    assert.equal((await s.call("admin", "POST", route, msg)).status, 202);
    assert.equal(inputCount(), 3);
  } finally {
    await s.stop();
  }
});

test("clientMsgId is persisted on input events and projected onto user_message timeline entries", async () => {
  const s = await squad();
  try {
    const id = s.ids.worker;
    const route = `/agents/${id}/input`;
    assert.equal((await s.call("admin", "POST", route, { text: "first", clientMsgId: "cid-1", owner: true })).status, 202);
    // Retried POST with the same clientMsgId dedupes and leaves exactly one entry.
    assert.equal((await s.call("admin", "POST", route, { text: "first", clientMsgId: "cid-1", owner: true })).status, 202);
    // Distinct clientMsgId with identical text produces a second distinct entry.
    assert.equal((await s.call("admin", "POST", route, { text: "first", clientMsgId: "cid-2", owner: true })).status, 202);
    // Invalid clientMsgId is not persisted.
    assert.equal((await s.call("admin", "POST", route, { text: "bad-id", clientMsgId: "bad\nid", owner: true })).status, 202);

    const userEntries = toTimeline(s.runner.timeline(id)).filter((e) => e.item?.type === "user_message");
    assert.deepEqual(
      userEntries.map((e) => ({ text: e.item.text, clientMsgId: e.item.clientMsgId })),
      [
        { text: "first", clientMsgId: "cid-1" },
        { text: "first", clientMsgId: "cid-2" },
        { text: "bad-id", clientMsgId: undefined },
      ],
    );
  } finally {
    await s.stop();
  }
});

test("idea-1214 #7/#8: an agent process's createAgent goes to the VS server (never the runner); the server runs the hook once and calls the runner with bearer + that agent's headers; a body caller is ignored", async () => {
  const s = await squad();
  let vs;
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp();
    const runnerSeen = [];
    s.srv.on("request", (req) => runnerSeen.push({ method: req.method, url: req.url, bearer: tokenOk(req.headers.authorization), agent: req.headers["x-vs-agent-id"] ?? null }));
    const hookCalls = { server: [], sidecar: [] };
    const hook = (where) => ({ before: async (_n, { request }) => { hookCalls[where].push({ ...(request.labels ?? {}) }); return { ...request, labels: { ...request.labels, "vs.route": HOOK_ROUTE } }; } });
    const serverBackend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), hooks: hook("server"), buildPrefix: async () => "", whosHere: async () => {} });
    vs = await miniVsServer(serverBackend);
    const workerTok = s.runner.tokensById.get(s.ids.worker);
    const sidecarEnv = { VS_AGENT_ID: s.ids.worker, VS_AGENT_TOKEN: workerTok, VIBESQUAD_PORT: String(vs.port) };
    const sidecar = new RunnerBackend({ client: new RunnerClient({ home, env: sidecarEnv }), hooks: hook("sidecar"), buildPrefix: async () => "", whosHere: async () => {} });
    const n0 = s.runner.list().length;
    const agent = await sidecar.createAgent({
      config: { provider: "claude", cwd: process.cwd(), title: "via" },
      initialPrompt: "go",
      labels: { profile: "Review", job: "j", "vs.route": FORGED_ROUTE, "vs.spawn-configured": "1", team: "other-squad" },
      env: { VS_ROLE: "worker" },
    });
    assert.equal(s.runner.list().length, n0 + 1, "exactly one agent spawned");
    assert.equal(hookCalls.sidecar.length, 0, "#8: the sidecar never runs the hook itself");
    assert.equal(hookCalls.server.length, 1, "#7: the hook ran once, in the server");
    assert.equal(hookCalls.server[0]["vs.route"], undefined, "a forged vs.route never reaches the hook");
    assert.equal(hookCalls.server[0]["vs.spawn-configured"], undefined, "#9: a forged vs.spawn-configured never reaches the hook");
    const posts = runnerSeen.filter((r) => r.method === "POST" && r.url === "/agents");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0], { method: "POST", url: "/agents", bearer: true, agent: s.ids.worker }, "#7: bearer + the agent's headers");
    assert.equal(vs.seen.length, 1);
    assert.equal(vs.seen[0].url, "/__vibesquad/runner/spawn");
    assert.equal(vs.seen[0].headers.authorization, undefined, "#8: the agent never sends a bearer to the VS server");
    assert.equal(vs.seen[0].headers["x-vs-agent-id"], s.ids.worker);
    const m = s.runner.status(agent.id).meta;
    assert.equal(agent.labels["vs.route"], HOOK_ROUTE, "the created agent comes back with the hook's route (spawn_worker's Role · model · reason source)");
    assert.equal(m.labels["vs.route"], HOOK_ROUTE);
    assert.equal(m.labels["vs.spawn-configured"], "1", "set by the server after its hook ran");
    assert.equal(m.labels["vs.parent"], s.ids.worker);
    assert.equal(m.team, "sq");
    assert.equal(m.role, "worker");

    // #7: a body `caller` naming another agent is ignored: the verified header identity is the one that spawns.
    const leadTok = s.runner.tokensById.get(s.ids.lead);
    const r = await fetch(`http://127.0.0.1:${vs.port}/__vibesquad/runner/spawn`, { method: "POST", headers: { "content-type": "application/json", "x-vs-agent-id": s.ids.worker, "x-vs-agent-token": workerTok }, body: JSON.stringify({ caller: { id: s.ids.lead, token: leadTok }, config: { provider: "claude", cwd: process.cwd(), title: "c" }, labels: { role: "lead", lane: "art" } }) });
    assert.equal(r.status, 403, "the worker's scope decides (a worker may not spawn a lead), not the body caller's");
    const bad = await fetch(`http://127.0.0.1:${vs.port}/__vibesquad/runner/spawn`, { method: "POST", headers: { "content-type": "application/json", "x-vs-agent-id": s.ids.worker, "x-vs-agent-token": workerTok }, body: JSON.stringify({ labels: "x" }) });
    assert.equal(bad.status, 400);
    // A refusal from the runner keeps its status through the server and the sidecar.
    await assert.rejects(() => sidecar.createAgent({ config: { provider: "claude", cwd: process.cwd() }, labels: { role: "brainstorm" } }), (e) => e.status === 403 && /VS server spawn refused/.test(e.message));
    assert.equal(hookCalls.sidecar.length, 0);
    // The owner's own spawn (no agent env) is unchanged: hook in-process, admin bearer, no VS server hop.
    const vsBefore = vs.seen.length;
    const owner = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), hooks: hook("sidecar"), buildPrefix: async () => "", whosHere: async () => {} });
    const own = await owner.createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "own" }, labels: { team: "sq", lane: "sq", role: "lead" } });
    assert.equal(vs.seen.length, vsBefore, "no VS server hop for the owner's shell");
    assert.equal(hookCalls.sidecar.length, 1, "the owner's shell runs the hook in-process as before");
    assert.equal(s.runner.status(own.id).meta.role, "lead", "admin: unscoped");
    assert.deepEqual(runnerSeen.filter((x) => x.method === "POST" && x.url === "/agents").at(-1), { method: "POST", url: "/agents", bearer: true, agent: null });
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; if (vs) await close(vs.srv); await s.stop(); }
});

const tokenOk = (h) => String(h ?? "") === `Bearer ${ADMIN}`;

test("idea-1214 #8: VS server down → the agent's spawn fails closed naming the VS server, nothing is spawned, the runner is never asked", async () => {
  const s = await squad();
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp();
    const runnerPosts = [];
    s.srv.on("request", (req) => { if (req.method === "POST") runnerPosts.push(req.url); });
    // A port with nothing listening.
    const dead = http.createServer();
    const deadPort = await listen(dead);
    await close(dead);
    const tok = s.runner.tokensById.get(s.ids.lead);
    const hookCalls = [];
    const sidecar = new RunnerBackend({ client: new RunnerClient({ home, env: { VS_AGENT_ID: s.ids.lead, VS_AGENT_TOKEN: tok, VIBESQUAD_PORT: String(deadPort) } }), hooks: { before: async (_n, { request }) => { hookCalls.push(1); return request; } }, buildPrefix: async () => "", whosHere: async () => {} });
    const n0 = s.runner.list().length;
    await assert.rejects(
      () => sidecar.createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "x" }, labels: { job: "j" } }),
      (e) => e.code === "VS_SERVER_DOWN" && e.status === 503 && /VS server unreachable at http:\/\/127\.0\.0\.1:\d+\/__vibesquad\/runner\/spawn/.test(e.message) && /nothing was spawned/.test(e.message),
    );
    assert.equal(s.runner.list().length, n0, "nothing spawned");
    assert.deepEqual(runnerPosts, [], "the runner was never asked");
    assert.equal(hookCalls.length, 0, "no local hook, no local fallback");
    // Under a test runner with no VIBESQUAD_PORT the live default port is never tried.
    const fetchImpl = recordingFetch();
    await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: {}, fetchImpl }), (e) => e.code === "VS_SERVER_DOWN" && /no explicit VIBESQUAD_PORT under a test runner/.test(e.message));
    assert.equal(fetchImpl.calls.length, 0);
    // An agent shell's own VIBESQUAD_PORT (process.env) is never used under a test runner, even passed as the env itself.
    const savedPort = process.env.VIBESQUAD_PORT;
    process.env.VIBESQUAD_PORT = "4999";
    try {
      for (const env of [{}, process.env]) {
        await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env, fetchImpl }), (e) => e.code === "VS_SERVER_DOWN");
      }
    } finally { if (savedPort === undefined) delete process.env.VIBESQUAD_PORT; else process.env.VIBESQUAD_PORT = savedPort; }
    assert.equal(fetchImpl.calls.length, 0, "the live port was never tried");
    await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "" }, { env: { VIBESQUAD_PORT: "1" }, fetchImpl }), (e) => e.status === 403);
    assert.equal(fetchImpl.calls.length, 0, "an incomplete pair sends nothing");
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; await s.stop(); }
});

test("idea-1214 #8: spawnViaVsServer: agent headers only, the spawn route, a timeout of at least 120 s, a non-2xx keeps its status", async () => {
  assert.ok(VS_SERVER_SPAWN_TIMEOUT_MS >= 120_000, `spawn timeout ${VS_SERVER_SPAWN_TIMEOUT_MS}`);
  const calls = [];
  const ok = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, json: async () => ({ agent: { id: "rn-new", labels: { "vs.route": HOOK_ROUTE } } }) }; };
  const agent = await spawnViaVsServer({ labels: { job: "j" } }, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: "4999" }, fetchImpl: ok });
  assert.equal(agent.id, "rn-new");
  assert.equal(calls[0].url, "http://127.0.0.1:4999/__vibesquad/runner/spawn");
  assert.deepEqual(calls[0].init.headers, { "content-type": "application/json", "x-vs-agent-id": "rn-a", "x-vs-agent-token": "t" });
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { labels: { job: "j" } });
  const refused = async () => ({ ok: false, status: 403, json: async () => ({ error: "an agent may not spawn a brainstorm (Buddy)" }) });
  await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: "4999" }, fetchImpl: refused }), (e) => e.status === 403 && /Buddy/.test(e.message));
  const slow = async () => { const e = new Error("timeout"); e.name = "TimeoutError"; throw e; };
  await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: "4999" }, fetchImpl: slow }), (e) => e.code === "VS_SERVER_TIMEOUT" && /may still land/.test(e.message));
  const empty = async () => ({ ok: true, status: 201, json: async () => ({}) });
  await assert.rejects(() => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: "4999" }, fetchImpl: empty }), (e) => e.status === 502);
});

test("idea-1381 L2: spawnViaVsServer accepts only a 1-5 digit VIBESQUAD_PORT in 1-65535; anything else is a 503 that sends nothing (no default-port fallback)", async () => {
  const calls = [];
  const ok = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, json: async () => ({ agent: { id: "rn-new" } }) }; };
  const bad = ["4180@evil.example", "4180/x?", "evil.example", "99999", "65536", "0", "00000", "-1", "+80", "0x10", "1e3", "80.0", "123456", "4 180", "４１８０", "8\u00000", "80\n1", "1:2", "[::1]"];
  for (const port of bad) {
    await assert.rejects(
      () => spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: port }, fetchImpl: ok }),
      (e) => e instanceof RunnerHttpError && e.status === 503 && e.code === "VS_SERVER_DOWN" && /not a port number/.test(e.message) && /\(invalid port\)/.test(e.message),
      `VIBESQUAD_PORT=${JSON.stringify(port)} must fail closed`,
    );
  }
  assert.equal(calls.length, 0, "a bad port never sends the agent token anywhere");
  // A value that trims to a valid port is fine (env vars often carry stray whitespace); edges and leading zeros normalise.
  for (const [port, want] of [["1", 1], ["65535", 65535], [" 4999 ", 4999], ["08080", 8080]]) {
    await spawnViaVsServer({}, { id: "rn-a", token: "t" }, { env: { VIBESQUAD_PORT: port }, fetchImpl: ok });
    assert.equal(calls.at(-1).url, `http://127.0.0.1:${want}/__vibesquad/runner/spawn`);
  }
  assert.equal(calls.length, 4);
});

test("idea-1214 #9: vs.spawn-configured from a non-hook caller is dropped in createAgent (hooks off, admin or forwarded agent), so enforceProfileAfterSpawn keeps its backstop; a hook that ran sets it", async () => {
  const s = await squad();
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp();
    const rc = new RunnerClient({ home, env: {} });
    const mk = (hooks) => new RunnerBackend({ client: rc, hooks, buildPrefix: async () => "", whosHere: async () => {} });
    const forged = { team: "sq", lane: "sq", job: "j", "vs.spawn-configured": "1" };
    const off = await mk(false).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "off" }, labels: forged });
    assert.equal(s.runner.status(off.id).meta.labels["vs.spawn-configured"], undefined, "hooks off: nothing ran, nothing claims it did");
    assert.equal(s.runner.status(off.id).meta.labels.job, "j");
    const failing = { before: async () => { throw new Error("boom"); } };
    const count = s.runner.list().length;
    await assert.rejects(() => mk(failing).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "f" }, labels: forged }), { message: "boom" });
    assert.equal(s.runner.list().length, count, "a failed attached hook must prevent dispatch");
    const seen = [];
    const passThrough = { before: async (_n, { request }) => { seen.push({ ...(request.labels ?? {}) }); return request; } };
    const ran = await mk(passThrough).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "r" }, labels: forged });
    assert.equal(seen.at(-1)["vs.spawn-configured"], undefined, "the hook never sees the caller's value");
    assert.equal(s.runner.status(ran.id).meta.labels["vs.spawn-configured"], "1", "set only because the hook ran here");
    // Forwarded agent (the server's spawn route) with the hooks off: dropped too, and the runner accepts the via-server spawn.
    const worker = { id: s.ids.worker, token: s.runner.tokensById.get(s.ids.worker) };
    const fw = await mk(false).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "fw" }, labels: { job: "k", "vs.spawn-configured": "1" }, caller: worker });
    assert.equal(s.runner.status(fw.id).meta.labels["vs.spawn-configured"], undefined);
    assert.equal(s.runner.status(fw.id).meta.labels["vs.parent"], s.ids.worker);
    const riskKeys = ["vs.review-base", "vs.review-tip", "vs.review-branch", "vs.review-writers", "vs.risk", "vs.review-evidence"];
    const riskLabels = Object.fromEntries(riskKeys.map(k => [k, "forged"]));
    const bogus = await mk(passThrough).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "bad-risk" }, labels: { ...forged, ...riskLabels } });
    for (const key of riskKeys) {
      assert.equal(seen.at(-1)[key], undefined);
      assert.equal(s.runner.status(bogus.id).meta.labels[key], undefined);
    }
    for (const key of [...riskKeys, "stakes", "vs.min-stakes"]) {
      assert.deepEqual(protectedMetaIn({ labels: { [key]: "normal" } }), ["labels." + key]);
    }
    const evidence = { "vs.review-base": "a".repeat(40), "vs.review-tip": "b".repeat(40),
      "vs.review-branch": "unit-1", "vs.review-writers": "codex", "vs.risk": "[]", "vs.review-evidence": "usage" };
    const normalHook = { before: async (_n, { request }) => ({ ...request,
      labels: { ...request.labels, stakes: "normal", ...evidence } }) };
    const normal = await mk(normalHook).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "Review" } });
    for (const key of riskKeys) {
      assert.equal(s.runner.status(normal.id).meta.labels[key], evidence[key], "runner retains " + key);
      assert.equal(normal.labels[key], undefined, "verdict callers do not receive " + key);
    }
    // idea-1798: vs.claude-cross (the hook's claude-cross grant) is hook-only too: a caller's copy never reaches the hook or
    // the agent; the hook's own stamp is kept.
    const cross = "reviewer=opus model=claude-opus-5-5 writers=sonnet scope=branch branch=b tip=abc1234";
    const offX = await mk(false).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "offx" }, labels: { ...forged, "vs.claude-cross": cross } });
    assert.equal(s.runner.status(offX.id).meta.labels["vs.claude-cross"], undefined);
    const ranX = await mk(passThrough).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "rx" }, labels: { ...forged, "vs.claude-cross": cross } });
    assert.equal(seen.at(-1)["vs.claude-cross"], undefined, "the hook never sees the caller's claude-cross");
    assert.equal(s.runner.status(ranX.id).meta.labels["vs.claude-cross"], undefined);
    const stamping = { before: async (_n, { request }) => ({ ...request, labels: { ...(request.labels ?? {}), "vs.claude-cross": cross } }) };
    const granted = await mk(stamping).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "gx" }, labels: { job: "g" } });
    assert.equal(s.runner.status(granted.id).meta.labels["vs.claude-cross"], cross, "the hook's own stamp is kept");
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; await s.stop(); }
});

test("idea-2746: only the spawn hook can mark a Review as a shadow, including through config.labels", async () => {
  const s = await squad();
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    const client = new RunnerClient({ home, env: {} });
    const caller = { id: s.ids.lead, token: s.runner.tokensById.get(s.ids.lead) };
    const keys = ["vs.shadow-trial", "vs.shadow", "shadow"];
    // rn-34151678335c H2: vs.err-relayed (server failure-relay stamp) is dropped by the backend before the hook, like the hook-only stamps.
    const forged = { ...Object.fromEntries(HOOK_ONLY_SPAWN_LABELS.map(key => [key, "forged"])), respawnOf: "old", respawnedAs: "new", "vs.err-relayed": "forged" };
    const config = { provider: "claude", cwd: process.cwd(), title: "Review", labels: { profile: "Review", ...forged } };
    const spawn = async (labels, stamps, as) => {
      const hooks = { before: async (_name, { request }) => {
        for (const key of [...HOOK_ONLY_SPAWN_LABELS, "respawnOf", "respawnedAs", "vs.err-relayed"]) {
          assert.equal(request.labels?.[key], undefined, key);
          assert.equal(request.config.labels?.[key], undefined, key);
        }
        const input = request.labels ?? request.config.labels;
        assert.equal(input.profile, "Review");
        return { ...request, labels: { ...input, ...stamps } };
      } };
      const backend = new RunnerBackend({ client, hooks, whosHere: async () => {} });
      const agent = await backend.createAgent({ config, labels, caller: as });
      return s.runner.status(agent.id).meta.labels;
    };
    const trusted = new RunnerBackend({ client, hooks: { before: async (_, { request }) => request }, whosHere: async () => {} });
    const facade = runnerPaseoFacade(trusted, { splitProviderModel: provider => ({ provider }) });
    const replacement = await facade.agents.create({ config, labels: { ...forged, role: "worker" }, trustedRespawnOf: s.ids.worker });
    const saved = s.runner.status(replacement.id).meta.labels;
    assert.equal(saved.respawnOf, s.ids.worker);
    assert.equal(saved.respawnedAs, undefined);
    const ordinary = await spawn({}, {}, caller);
    const owner = await spawn({}, {});
    const shadow = await spawn({ profile: "Review", ...forged }, Object.fromEntries(keys.map(key => [key, "group-id"])), caller);
    for (const record of [ordinary, owner, shadow]) assert.equal(record["vs.err-relayed"], undefined, "vs.err-relayed never caller-supplied");
    for (const record of [ordinary, owner]) {
      for (const key of HOOK_ONLY_SPAWN_LABELS) assert.equal(record[key], key === "vs.spawn-configured" ? "1" : undefined, key);
    }
    for (const key of keys) {
      assert.equal(shadow[key], "group-id", key);
      assert.deepEqual(protectedMetaIn({ labels: { [key]: "1" } }), ["labels." + key]);
    }
  } finally { await s.stop(); }
});

test("idea-1381 L1: vs.spawn-configured is protected after spawn: an agent meta patch is 403 (backend and runner), the hook's stamp survives, admin writes still land", async () => {
  const s = await squad();
  const savedHome = process.env.VIBESQUAD_HOME;
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    process.env.VIBESQUAD_HOME = tmp();
    const rc = new RunnerClient({ home, env: {} });
    const mk = (hooks) => new RunnerBackend({ client: rc, hooks, buildPrefix: async () => "", whosHere: async () => {} });
    const lead = { id: s.ids.lead, token: s.runner.tokensById.get(s.ids.lead) };
    // The hook-less spawn has no stamp; the lead (its parent) tries to forge one afterwards.
    const plain = await mk(false).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "p" }, labels: { job: "j" }, caller: lead });
    assert.equal(s.runner.status(plain.id).meta.labels["vs.spawn-configured"], undefined);
    const backend = mk(false);
    await assert.rejects(() => backend.updateAgent(plain.id, { labels: { "vs.spawn-configured": "1" } }, { caller: lead }), (e) => e instanceof RunnerHttpError && e.status === 403 && /vs\.spawn-configured/.test(e.message));
    const direct = await s.call(s.as(s.ids.lead), "POST", `/agents/${plain.id}/meta`, { labels: { "vs.spawn-configured": "1" } });
    assert.equal(direct.status, 403);
    // Riding along with an allowed label does not slip it through, and the allowed label is not half-applied.
    await assert.rejects(() => backend.updateAgent(plain.id, { labels: { job: "k", "vs.spawn-configured": "1" } }, { caller: lead }), (e) => e.status === 403);
    assert.equal(s.runner.status(plain.id).meta.labels["vs.spawn-configured"], undefined, "still unset after the refused patches");
    assert.equal(s.runner.status(plain.id).meta.labels.job, "j");
    // A hook that ran stamps it on an agent spawn, and an agent cannot clear it either.
    const passThrough = { before: async (_n, { request }) => request };
    const ran = await mk(passThrough).createAgent({ config: { provider: "claude", cwd: process.cwd(), title: "r" }, labels: { job: "j" }, caller: lead });
    assert.equal(s.runner.status(ran.id).meta.labels["vs.spawn-configured"], "1", "the spawn path is unchanged (not a STRIPPED_SPAWN_LABEL)");
    await assert.rejects(() => backend.updateAgent(ran.id, { labels: { "vs.spawn-configured": "" } }, { caller: lead }), (e) => e.status === 403);
    assert.equal(s.runner.status(ran.id).meta.labels["vs.spawn-configured"], "1");
    // Admin (the VS server: agent-duties setLabels full-label resend, token-watch) is unchanged.
    await backend.updateAgent(plain.id, { labels: { job: "k", "vs.spawn-configured": "1" } });
    assert.equal(s.runner.status(plain.id).meta.labels["vs.spawn-configured"], "1");
  } finally { if (savedHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = savedHome; await s.stop(); }
});

test("idea-1214 test-safety: under a test runner an agent shell's own identity (process.env) never turns an injected client's spawn into a VS server hop", async () => {
  const saved = { id: process.env.VS_AGENT_ID, token: process.env.VS_AGENT_TOKEN, port: process.env.VIBESQUAD_PORT };
  process.env.VS_AGENT_ID = "rn-shell";
  process.env.VS_AGENT_TOKEN = "shell-tok";
  process.env.VIBESQUAD_PORT = "1";
  try {
    const posts = [];
    const viaServer = [];
    const backend = new RunnerBackend({
      client: { async requireRunning() {}, async request(method, route) { posts.push(`${method} ${route}`); return method === "POST" ? { id: "rn-x" } : { id: "rn-x", provider: "claude", cwd: ".", status: "idle", meta: {} }; } },
      hooks: false, buildPrefix: async () => "", whosHere: async () => {},
      spawnViaServer: async (...a) => { viaServer.push(a); throw new Error("must not delegate"); },
    });
    assert.equal(backend.selfAgentCaller(), null);
    await backend.createAgent({ config: { provider: "claude", cwd: "." }, labels: {} });
    assert.deepEqual(viaServer, []);
    assert.ok(posts.includes("POST /agents"), "the injected client got the spawn, as before");
    // A real client built with the default env does read the agent identity, and then refuses the live port (fail closed).
    const real = new RunnerBackend({ client: new RunnerClient({ home: clientHome(), fetchImpl: recordingFetch() }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
    assert.deepEqual(real.selfAgentCaller(), { id: "rn-shell", token: "shell-tok" });
    await assert.rejects(() => real.createAgent({ config: { provider: "claude", cwd: "." }, labels: {} }), (e) => e.code === "VS_SERVER_DOWN");
  } finally {
    for (const [k, v] of [["VS_AGENT_ID", saved.id], ["VS_AGENT_TOKEN", saved.token], ["VIBESQUAD_PORT", saved.port]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("idea-2821 labels-if: admin compare-and-set applies only on a match (one runner step); an agent token → 403", async () => {
  const s = await squad();
  try {
    const { ids, runner } = s;
    runner.updateMeta(ids.lead, { labels: { "needs-you": "flag" } });
    const op = { labels: { "needs-you": "" }, ifLabels: { "needs-you": ["flag"] } };
    const forbidden = await s.call(s.as(ids.overlord), "POST", `/agents/${ids.lead}/labels-if`, op);
    assert.equal(forbidden.status, 403, "admin only, even for the Overlord");
    assert.equal(runner.status(ids.lead).meta.labels["needs-you"], "flag");
    runner.updateMeta(ids.lead, { labels: { "needs-you": "pick a schema" } });
    const miss = await s.call("admin", "POST", `/agents/${ids.lead}/labels-if`, op);
    assert.deepEqual([miss.status, miss.body], [200, { ok: true, applied: false }]);
    assert.equal(runner.status(ids.lead).meta.labels["needs-you"], "pick a schema", "a newer value survives");
    runner.updateMeta(ids.lead, { labels: { "needs-you": "flag" } });
    const hit = await s.call("admin", "POST", `/agents/${ids.lead}/labels-if`, op);
    assert.deepEqual([hit.status, hit.body], [200, { ok: true, applied: true }]);
    assert.equal(runner.status(ids.lead).meta.labels["needs-you"], "");
    assert.equal((await s.call("admin", "POST", `/agents/${ids.lead}/labels-if`, { labels: { x: "" } })).status, 400);
    // A missing id is 404 like the other agent routes (rn-a6a3155179e6 L), not a 400 from the thrown "no such agent".
    const gone = await s.call("admin", "POST", "/agents/rn-nope/labels-if", op);
    assert.deepEqual([gone.status, gone.body], [404, { error: "no such agent" }]);
  } finally { await s.stop(); }
});

test("idea-2850: config source: an agent caller's body source is overwritten by its verified id; an admin's control chars are neutralized", async () => {
  const logs = [];
  const s = await squad({ teamLog: (e) => logs.push(e) });
  try {
    const { ids, runner } = s;
    assert.equal((await s.call(s.as(ids.worker), "POST", `/agents/${ids.worker}/config`, { thinkingOptionId: "medium", source: "ui-picker" })).status, 202);
    assert.equal((await s.call("admin", "POST", `/agents/${ids.buddy}/config`, { thinkingOptionId: "high", source: "ui-picker\n[FAKE] metric\u0085" })).status, 202);
    const src = (id) => runner.timeline(id).filter((e) => e.type === "meta" && e.patch?.thinkingOptionId).map((e) => e.source);
    assert.deepEqual(src(ids.worker), [ids.worker], "spoofed body source replaced by the verified id");
    assert.deepEqual(src(ids.buddy), ["ui-picker[FAKE] metric"]);
    const line = logs.find((e) => e.type === "metric");
    assert.ok(line, "buddy effort change logs a metric");
    assert.doesNotMatch(line.text, /[\u0000-\u001f\u007f-\u009f]/);
    assert.match(line.text, /source=ui-picker\[FAKE\] metric$/);
  } finally { await s.stop(); }
});

// idea-3109 r16 H1 / r13: Lead routing provenance labels are server/owner-set, never a Buddy's; vs.lead-model-pick is dropped for every agent caller (Overlord, Buddy, worker).
test("idea-3109 r16 H1: a Buddy-spawned Lead loses vs.route-override / vs.lead-pin / vs.lead-model-pick (hook-sanitized vs.profile-auto / vs.failover-from pass); the Overlord keeps routing labels except vs.lead-model-pick; no agent patches them", async () => {
  const { spawnMetaForAgent: spawnMeta, protectedMetaIn: protectedIn } = await import("../runner/runner.mjs");
  const routing = { "vs.route-override": "provider=antigravity-cli model=gemini-4-hydrogen-medium", "vs.profile-auto": "1", "vs.failover-from": "Lead - Codex", "vs.lead-pin": "gemini-4-hydrogen-medium", "vs.lead-model-pick": "claude-opus-5-5" };
  const buddy = { id: "rn-buddy", role: "brainstorm", team: "sq", lane: "art" };
  const out = spawnMeta(buddy, { role: "lead", labels: { ...routing, keep: "x" }, env: { VS_ROUTE_OVERRIDE: routing["vs.route-override"] } });
  assert.equal(out.role, "lead");
  for (const k of ["vs.route-override", "vs.lead-pin", "vs.lead-model-pick"]) assert.equal(out.labels[k], undefined, k);
  // r16 H3: provenance labels arrive from the spawn hook (which drops a Buddy's own values) and survive here.
  for (const k of ["vs.profile-auto", "vs.failover-from"]) assert.equal(out.labels[k], routing[k], k);
  assert.equal(out.labels.keep, "x");
  assert.equal(out.env?.VS_ROUTE_OVERRIDE, undefined);
  const overlord = spawnMeta({ id: "rn-ov", role: "lead", overlord: true, team: "sq", lane: "vibesquad" }, { role: "lead", lane: "art", labels: { ...routing } });
  for (const k of ["vs.route-override", "vs.profile-auto", "vs.failover-from"]) assert.equal(overlord.labels[k], routing[k], k);
  assert.equal(overlord.labels["vs.lead-model-pick"], undefined, "vs.lead-model-pick stripped for Overlord");
  const worker = spawnMeta({ id: "rn-w", role: "worker", profile: "Implement", team: "sq", lane: "art" }, { role: "worker", lane: "art", labels: { ...routing } });
  assert.equal(worker.labels["vs.lead-model-pick"], undefined, "vs.lead-model-pick stripped for worker");
  for (const k of Object.keys(routing)) assert.ok(protectedIn({ labels: { [k]: "x" } }), k);
  const s = await squad();
  try {
    const child = s.runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "sq", role: "lead", labels: { "vs.parent": s.ids.overlord } } });
    const ownerRes = await s.call(s.as(s.ids.overlord), "POST", `/agents/${child}/meta`, { labels: { "vs.profile-owner": "1" } });
    const pickOn = await s.call(s.as(s.ids.overlord), "POST", `/agents/${child}/meta`, { labels: { "vs.lead-model-pick": "claude-opus-5-5" } });
    const pickOff = await s.call(s.as(s.ids.overlord), "POST", `/agents/${child}/meta`, { labels: { "vs.lead-model-pick": "" } });
    assert.equal(ownerRes.status, 403, "vs.profile-owner patch refused");
    assert.equal(pickOn.status, ownerRes.status, "vs.lead-model-pick set refused");
    assert.equal(pickOff.status, ownerRes.status, "vs.lead-model-pick clear refused");
    assert.equal(s.runner.status(child).meta.labels?.["vs.lead-model-pick"], undefined);
  } finally { await s.stop(); }
});

test("3795: unarchive HTTP scope hides succession and revoked callers cannot probe even missing ids", async () => {
  const s = await squad();
  const { ids, runner } = s;
  const home = tmp();
  writeDiscovery(home, { port: s.port, token: ADMIN });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }) });
  const vs = await miniVsServer(backend);
  try {
    const caller = { id: ids.lead, token: runner.tokensById.get(ids.lead) };
    const post = async (id, as) => {
      const res = await fetch(`http://127.0.0.1:${vs.port}/__vibesquad/runner/agents/${id}/unarchive`, {
        method: "POST", headers: { "x-vs-agent-id": as.id, "x-vs-agent-token": as.token },
      });
      const body = await res.json();
      assert.doesNotMatch(JSON.stringify(body), new RegExp(`successorId|code|WORKER_SUPERSEDED|${ids.worker2}`));
      return res.status;
    };
    runner.archive(ids.worker);
    // A recognized worker reaches the scope check instead of the unknown-profile refusal.
    const peerId = runner.create({ provider: "claude", cwd: process.cwd(), meta: {
      team: "sq", lane: "ui", role: "worker", profile: "Implement",
    } });
    const peer = { id: peerId, token: runner.tokensById.get(peerId) };
    assert.equal(await post(ids.worker, peer), 403);
    await backend.updateAgent(ids.worker, { labels: { respawnedAs: ids.worker2 } });
    assert.equal(await post(ids.worker, peer), 403);
    assert.equal(await post("rn-missing", peer), 404);
    runner.archive(caller.id);
    for (const id of [ids.worker, "rn-missing"]) {
      await assert.rejects(backend.unarchiveAgent(id, { caller }), e => e.status === 403 && !e.successorId && !e.message.includes(ids.worker2));
      assert.equal(await post(id, caller), 403);
    }
    assert.ok(runner.status(ids.worker).archivedAt);
  } finally {
    await close(vs.srv);
    await s.stop();
  }
});

test("retired lead redirects check the final wake for agent and guarded input", async t => {
  const s = await squad();
  t.after(s.stop);
  const { runner, ids } = s;
  const reviewer = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "art", role: "worker", profile: "Review" } });
  const old = runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "former-lead", labels: { "handoff-successor": ids.lead },
  } });
  const status = runner.status.bind(runner);
  const delivered = [];
  runner._sendInput = id => { delivered.push(id); return {}; };
  for (const state of ["parked", "lost"]) {
    runner.status = id => id === ids.lead ? { ...status(id), status: state } : status(id);
    for (const senderId of [reviewer, ids.worker, ids.other]) {
      const expected = senderId === reviewer ? 403 : 202;
      const route = "/agents/" + old + "/input";
      assert.equal((await s.call(s.as(senderId), "POST", route, { text: "hi" })).status, expected);
      const redirectGuard = { senderId, expectedTeam: "sq" };
      assert.equal((await s.call("admin", "POST", route, { text: "hi", senderId, redirectGuard })).status, expected);
    }
  }
  assert.deepEqual(delivered, Array(8).fill(ids.lead));
});

test("only admin can change mode and creation restrictions survive a config update", async t => {
  const s = await squad();
  t.after(s.stop);
  const id = s.runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "worker", profile: "Implement", permissionMode: "plan",
  } });
  const config = who => s.call(who, "POST", "/agents/" + id + "/config", { modeId: "auto" });
  assert.equal((await config(s.as(id))).status, 403);
  assert.equal((await config(s.as(s.ids.lead))).status, 403);
  assert.equal((await config("admin")).status, 202);
  assert.equal(s.runner.status(id).meta.permissionMode, "auto");
  assert.equal(s.runner.agentCallerRecord(id).readOnlySpawn, true);
});

test("owner plan mode survives direct and forwarded agent meta writes", async t => {
  const s = await squad();
  t.after(s.stop);
  const { lead, overlord, other: parent } = s.ids;
  const id = s.runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "worker", profile: "Implement", labels: { "vs.parent": parent },
  } });
  const path = "/agents/" + id;
  assert.equal((await s.call("admin", "POST", path + "/config", { modeId: "plan" })).status, 202);
  for (const actor of [lead, overlord, parent]) {
    for (const auth of [s.as(actor), s.via(actor)]) {
      assert.equal((await s.call(auth, "POST", path + "/meta", { title: "ok" })).status, 202);
      for (const key of ["permissionMode", "acpMode", "modeId", "readOnlyWorker", "readOnlySpawn"]) {
        const field = { [key]: key.startsWith("readOnly") ? false : "auto" };
        for (const patch of [field, { labels: field }]) {
          assert.equal((await s.call(auth, "POST", path + "/meta", patch)).status, 403, JSON.stringify(patch));
          assert.equal(s.runner.status(id).meta.permissionMode, "plan");
          assert.equal(s.runner.agentCallerRecord(id).readOnlySpawn, true);
        }
      }
    }
  }
});

test("3795 + 4230: superseded worker redirects respect caller wake permissions", async t => {
  const s = await squad();
  t.after(s.stop);
  const { runner, ids } = s;
  const home = tmp();
  writeDiscovery(home, { port: s.port, token: ADMIN });
  const backend = new RunnerBackend({ hooks: false, client: new RunnerClient({ home, env: {} }) });
  const reviewer = runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "worker", profile: "Review",
  } });
  const as = id => ({ caller: { id, token: runner.tokensById.get(id) }, senderId: id });
  await backend.updateAgent(ids.worker, { labels: { "vs.auto-archived": "1", respawnedAs: ids.worker2 } });
  await backend.archiveAgent(ids.worker);
  const inputs = () => runner.timeline(ids.worker2).filter(e => e.type === "input");

  await assert.rejects(backend.sendAgentPrompt(ids.worker, "report", as(reviewer)),
    e => e.status === 403 && !e.successorId && !e.message.includes(ids.worker2));
  await assert.rejects(backend.sendAgentPrompt(ids.worker, "follow up", as(ids.lead)),
    { code: "WORKER_SUPERSEDED", successorId: ids.worker2 });
  assert.equal(inputs().length, 0);
  const { agentWakeFields } = await import("../server/wake-origin.mjs");
  const stored = agentWakeFields({ id: ids.lead, role: "lead", profile: "Lead" });
  await assert.rejects(backend.sendAgentPrompt(ids.worker, "blocked", { ...as(ids.lead), ...agentWakeFields(null) }),
    e => e.status === 403 && !e.successorId);
  for (const opts of [{ owner: true }, { serverPing: true, ...stored }]) {
    const result = await backend.sendAgentPrompt(ids.worker, "HOLD: follow up", opts);
    if (opts.serverPing) assert.deepEqual(inputs().at(-1).wakeOrigins, stored.wakeOrigins);
    assert.equal(result.redirectedTo, ids.worker2);
  }
  assert.ok(runner.status(ids.worker).archivedAt);
  await until(() => runner.status(ids.worker2).status === "running");
  await backend.sendAgentPrompt(ids.worker2, "report", as(reviewer));
  assert.equal(inputs().length, 3);
  assert.equal(inputs().at(-1).senderId, reviewer);
});

test("queued slash origin survives delivery, lifecycle, watch and runner restart", async () => {
  const { reduceTurn, toAgent } = await import("../server/backend/runner-backend.mjs");
  const { mayWake } = await import("../server/wake-origin.mjs");
  const { createWatchEngine, addWatch } = await import("../server/watch-sets.mjs");
  const { saveFold, loadFold } = await import("../runner/fold-index.mjs");
  const { dir, runner, fake, ids, call, as, stop } = await squad();
  const id = ids.worker;
  const home = tmp();
  const deliveries = [];
  const engine = createWatchEngine({ home, deliver: d => deliveries.push(d), retryMs: 0 });
  let restarted;
  try {
    runner.send(id, "HOLD:first");
    const events = [];
    const t = { status: "running" };
    runner.subscribe((agent, e) => { if (agent === id) events.push(e); });
    const r = await call(as(ids.worker2), "POST", "/agents/" + id + "/input", { text: "/status" });
    assert.equal(r.status, 202);
    assert.equal(r.body.queued, true);
    const pending = loadFold(JSON.parse(JSON.stringify(saveFold(runner._fold(id))))).pending.at(-1);
    fake.starts.find(x => x.id === id).emit("status", { status: "idle" });
    await until(() => events.filter(e => e.status === "idle").length === 2);
    const turns = events.map(e => reduceTurn(t, e)).filter(Boolean);
    assert.deepEqual(turns.map(e => mayWake(e)), [true, false, false]);
    assert.equal(mayWake(pending), false);
    assert.equal(mayWake(events.filter(e => e.status === "idle").at(-1)), false);
    restarted = new Runner({ dir, adapters: { claude: fake.adapter }, bgProbe: null });
    const snapshot = toAgent(restarted.status(id));
    assert.equal(mayWake(snapshot), false);
    addWatch({ owner: ids.lead, items: [{ kind: "agent", ref: id }] }, { home });
    engine.start();
    engine.onRunnerEvent({ kind: "roster", agents: [snapshot] });
    for (const turn of turns.slice(1)) engine.onRunnerEvent({ ...turn, agentId: id });
    engine.onRunnerEvent({ kind: "remove", agentId: id });
    await engine.tick();
    assert.equal(deliveries.length, 0);
  } finally { restarted?.shutdown(); await stop(); }
});

test("archive and cancel origins merge and persist on cold status", async () => {
  const { agentWakeFields, mayWake } = await import("../server/wake-origin.mjs");
  const { dir, runner, fake, ids, stop } = await squad();
  const cold = new Runner({ dir, adapters: { claude: fake.adapter }, bgProbe: null });
  try {
    runner.cancel(ids.worker, "cancel", agentWakeFields(null));
    runner.cancel(ids.worker);
    runner.archive(ids.worker2, {}, agentWakeFields(null));
    for (const id of [ids.worker, ids.worker2]) assert.equal(mayWake(cold.status(id)), false);
  } finally { cold.shutdown(); await stop(); }
});

test("admin runner writes carry verified HTTP/MCP origin across transport", async () => {
  const { agentWakeFields, withWakeOrigins } = await import("../server/wake-origin.mjs");
  const s = await squad();
  try {
    const home = tmp();
    writeDiscovery(home, { port: s.port, token: ADMIN });
    const rc = new RunnerClient({ home, env: {} });
    const origin = agentWakeFields({ id: s.ids.lead, role: "lead" });
    await withWakeOrigins(origin, async () => {
      await rc.request("POST", "/agents/" + s.ids.worker + "/cancel", {});
      await rc.request("POST", "/agents/" + s.ids.worker2 + "/archive", {});
      await rc.request("POST", "/agents/" + s.ids.uiWorker + "/input", { text: "ping" });
    });
    for (const id of [s.ids.worker, s.ids.worker2, s.ids.uiWorker]) {
      assert.deepEqual(s.runner.status(id).wakeOrigins, JSON.parse(JSON.stringify(origin.wakeOrigins)));
    }
  } finally { await s.stop(); }
});

test("restart while a restricted slash is queued keeps it separate from the continued turn", async () => {
  const { reduceTurn } = await import("../server/backend/runner-backend.mjs");
  const { mayWake } = await import("../server/wake-origin.mjs");
  const s = await squad();
  const id = s.ids.worker;
  let cold;
  try {
    s.runner.send(id, "HOLD:continue me");
    await until(() => s.runner._fold(id).sessionId);
    assert.equal((await s.call(s.as(s.ids.worker2), "POST", "/agents/" + id + "/input", { text: "/status" })).body.queued, true);
    s.runner.shutdown({ keepResumable: true });
    cold = new Runner({ dir: s.dir, adapters: { claude: fakeAdapter().adapter }, bgProbe: null });
    cold.recoverQueued();
    assert.equal(await cold.resume(id), true);
    await until(() => cold.status(id).status === "idle");
    const state = {};
    const turns = cold.timeline(id).map(e => reduceTurn(state, e)).filter(e => e?.kind === "turn_ended");
    assert.deepEqual(turns.map(e => mayWake(e)), [true, false]);
    assert.equal(mayWake(cold.status(id)), false);
  } finally { cold?.shutdown(); await s.stop(); }
});

test("versioned turns and snapshots keep explicit authority and reject an incomplete fold", async () => {
  const { reduceTurn, toAgent } = await import("../server/backend/runner-backend.mjs");
  const { loadFold, saveFold } = await import("../runner/fold-index.mjs");
  const { mayWake } = await import("../server/wake-origin.mjs");
  const s = await squad();
  try {
    const id = s.ids.worker;
    s.runner.send(id, "trusted");
    const t = {};
    const turns = s.runner.timeline(id).map(e => reduceTurn(t, e)).filter(Boolean);
    assert.equal(turns.length, 2);
    for (const row of [...turns, toAgent(s.runner.status(id))]) {
      assert.deepEqual(row.wakeOrigins, []);
      assert.equal(mayWake(row), true);
      delete row.wakeOrigins;
      assert.equal(mayWake(row), false);
    }
    const saved = JSON.parse(JSON.stringify(saveFold(s.runner._fold(id))));
    delete saved.wake;
    assert.throws(() => loadFold(saved), /wake/);
  } finally { await s.stop(); }
});

test("idea-4649: pre-deploy agents without wakeVersion resolve at read time without mutating folds and keep restricted/malformed agents refused", async () => {
  const { toAgent, newFoldState, feedFoldLine, finishFold } = await import("../server/backend/runner-backend.mjs");
  const { saveFold } = await import("../runner/fold-index.mjs");
  const { mayWake, snapshotWake, resolveWakeSources } = await import("../server/wake-origin.mjs");
  const dir = tmp();
  const writeRaw = (id, events) => {
    const file = path.join(dir, `${id}.jsonl`);
    writeFileSync(file, events.map((e, i) => JSON.stringify({ seq: i + 1, ts: Date.now(), ...e })).join("\n") + "\n");
    return file;
  };
  const files = {
    ok: writeRaw("rn-legacy-ok", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" } },
      { type: "status", status: "idle" },
    ]),
    exited: writeRaw("rn-legacy-exited", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" } },
      { type: "exit", code: 0 },
    ]),
    plan: writeRaw("rn-legacy-plan", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "lead", permissionMode: "plan" } },
      { type: "meta", patch: { permissionMode: "auto" } },
      { type: "status", status: "idle" },
    ]),
    readonly: writeRaw("rn-legacy-readonly", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", readOnlySpawn: true } },
      { type: "status", status: "idle" },
    ]),
    v2: writeRaw("rn-legacy-v2", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeVersion: 2, wakeOrigins: [] },
      { type: "status", status: "idle" },
    ]),
    v0: writeRaw("rn-legacy-v0", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeVersion: 0 },
      { type: "status", status: "idle" },
    ]),
    vNull: writeRaw("rn-legacy-vnull", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeVersion: null },
      { type: "status", status: "idle" },
    ]),
    originsOnly: writeRaw("rn-legacy-origins-only", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeOrigins: [] },
      { type: "status", status: "idle" },
    ]),
    originsNull: writeRaw("rn-legacy-origins-null", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeOrigins: null },
      { type: "status", status: "idle" },
    ]),
    versionOnly: writeRaw("rn-legacy-version-only", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" }, wakeVersion: 1 },
      { type: "status", status: "idle" },
    ]),
    lateV0: writeRaw("rn-legacy-late-v0", [
      { type: "created", provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "bug", role: "worker", profile: "Implement" } },
      { type: "status", status: "idle", wakeVersion: 0 },
    ]),
  };
  const coldRosterSnap = (id, file) => {
    const st = newFoldState();
    for (const line of readFileSync(file, "utf8").trim().split("\n")) feedFoldLine(st, line);
    return finishFold(id, st, dir, {}, null);
  };
  const runner = new Runner({ dir, adapters: { claude: fakeAdapter().adapter }, bgProbe: null });
  try {
    runner.recoverQueued();
    for (const [id, file] of [["rn-legacy-ok", files.ok], ["rn-legacy-exited", files.exited]]) {
      assert.equal(saveFold(runner._fold(id)).wake, undefined, `${id} fold state stays unmutated`);
      const st = runner.status(id);
      assert.equal(st.wakeVersion, 1);
      assert.deepEqual(st.wakeOrigins, []);
      const snap = toAgent(st);
      assert.equal(mayWake(snapshotWake(id, snap)), true);
      assert.deepEqual(await resolveWakeSources({ agent: id, refs: [id] }, () => snap), {});
      assert.equal(mayWake(snapshotWake(id, coldRosterSnap(id, file))), true);
    }
    for (const [id, file] of [["rn-legacy-plan", files.plan], ["rn-legacy-readonly", files.readonly]]) {
      assert.equal(saveFold(runner._fold(id)).wake, undefined, `${id} fold state stays unmutated`);
      const snap = toAgent(runner.status(id));
      assert.equal(snap.wakeVersion, 1);
      assert.equal(snap.wakeOrigins[0]?.readOnlySpawn, true);
      assert.equal(mayWake(snapshotWake(id, snap)), false, `${id} stays refused`);
      assert.equal(mayWake(snapshotWake(id, coldRosterSnap(id, file))), false, `${id} cold roster stays refused`);
    }
    for (const [id, file] of [
      ["rn-legacy-v2", files.v2],
      ["rn-legacy-v0", files.v0],
      ["rn-legacy-vnull", files.vNull],
      ["rn-legacy-origins-only", files.originsOnly],
      ["rn-legacy-origins-null", files.originsNull],
      ["rn-legacy-version-only", files.versionOnly],
      ["rn-legacy-late-v0", files.lateV0],
    ]) {
      const snap = toAgent(runner.status(id));
      assert.equal(mayWake(snapshotWake(id, snap)), false, `${id} stays refused`);
      assert.equal(mayWake(snapshotWake(id, coldRosterSnap(id, file))), false, `${id} cold roster stays refused`);
    }
    // Reviewer L3: mid-run re-fold preserves the legacy projection and restrictions.
    for (const id of ["rn-legacy-ok", "rn-legacy-plan", "rn-legacy-v2", "rn-legacy-late-v0"]) {
      runner.folds.delete(id);
    }
    assert.equal(mayWake(snapshotWake("rn-legacy-ok", toAgent(runner.status("rn-legacy-ok")))), true);
    assert.equal(mayWake(snapshotWake("rn-legacy-plan", toAgent(runner.status("rn-legacy-plan")))), false);
    assert.equal(mayWake(snapshotWake("rn-legacy-v2", toAgent(runner.status("rn-legacy-v2")))), false);
    assert.equal(mayWake(snapshotWake("rn-legacy-late-v0", toAgent(runner.status("rn-legacy-late-v0")))), false);
    // Appending a new lifecycle event to a restricted legacy agent still keeps it refused.
    runner.store.append("rn-legacy-plan", "status", { status: "idle" });
    assert.equal(mayWake(snapshotWake("rn-legacy-plan", toAgent(runner.status("rn-legacy-plan")))), false);
    assert.equal(mayWake(snapshotWake("rn-legacy-plan", coldRosterSnap("rn-legacy-plan", files.plan))), false);
  } finally { runner.shutdown(); }
});

const reviewWake = { wakeVersion: 1, wakeOrigins: [{ id: "rn-review", role: "worker", profile: "Review", readOnlySpawn: true }] };

test("E3 queued Review timeout retains completed and pending origins", async t => {
  const { runner, ids, stop } = await squad();
  t.after(stop);
  const id = runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "worker", profile: "Review",
  } });
  const lead = { id: ids.lead, role: "lead", profile: "Lead", readOnlySpawn: false };
  runner.send(id, "first", { wakeVersion: 1, wakeOrigins: [lead] });
  await until(() => runner.status(id).status === "idle");
  runner.store.append(id, "input", { text: "/status", ownTurn: true, ...reviewWake });
  runner.store.append(id, "status", { status: "queued" });
  assert.equal(runner._fold(id).pending.at(-1).own, true);
  assert.equal(runner._timeoutReview(id, Date.now() + 3601000), true);
  assert.deepEqual(runner.status(id).wakeOrigins, [lead, ...reviewWake.wakeOrigins]);
});

for (const forced of [false, true]) test(`E1 background completion retains Review steer (forced=${forced})`, async t => {
  const { runner, fake, ids, stop } = await squad();
  t.after(stop);
  const id = ids.worker;
  runner.send(id, "HOLD:first");
  runner.send(id, "HOLD:steer", reviewWake);
  fake.starts.find(x => x.id === id).emit("status", { status: "idle" });
  await until(() => runner.status(id).status === "idle" && runner._fold(id).sessionId);
  assert.deepEqual(runner.status(id).wakeOrigins, reviewWake.wakeOrigins);
  const work = [{ cmd: "build" }];
  if (forced) {
    runner.park(id);
    runner._forcedWake(id, work, 1000, "room", null);
  } else {
    const entry = runner.live.get(id);
    entry.heldWork = work;
    runner._wakeAfterBackground(id, entry);
  }
  await until(() => runner.status(id).status === "idle" && runner.live.has(id));
  assert.deepEqual(runner.status(id).wakeOrigins, reviewWake.wakeOrigins);
});

for (const mode of ["plan", "origin"]) test(`E2 retired lead cannot relay to parked successor (${mode})`, async t => {
  const { runner, ids, stop } = await squad();
  t.after(stop);
  const id = runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "former-lead", labels: { "handoff-successor": ids.lead },
    ...(mode === "plan" ? { permissionMode: "plan" } : {}),
  } });
  runner.send(ids.lead, "ready");
  runner.send(id, "first", mode === "origin" ? reviewWake : {});
  await until(() => runner._fold(ids.lead).sessionId && runner.status(id).status === "idle");
  runner.park(ids.lead);
  assert.equal(runner.status(ids.lead).status, "parked");
  assert.equal(runner._resolveRetiredLeadTarget(id).targetId, ids.lead);
  const entry = runner.live.get(id);
  entry.heldWork = [{ cmd: "build" }];
  runner._wakeAfterBackground(id, entry);
  assert.equal(runner.status(ids.lead).status, "parked");
});

test("r8 notice before slash merges caller with previous turn", async t => {
  const { runner, ids, stop } = await squad();
  t.after(stop);
  const id = ids.worker;
  const lead = { id: ids.lead, role: "lead", profile: "Lead", readOnlySpawn: false };
  runner.send(id, "first", { wakeVersion: 1, wakeOrigins: [lead] });
  await until(() => runner.status(id).status === "idle");
  runner.live.get(id).bgStopNotice = "HOLD:background stopped";
  runner.send(id, "/status", reviewWake);
  await until(() => runner.status(id).status === "running");
  assert.deepEqual(runner.status(id).wakeOrigins, [lead, ...reviewWake.wakeOrigins]);
});

test("r8 unstamped inputs-consumed inherits the current turn", async () => {
  const { stampWakeEvent } = await import("../runner/wake-record.mjs");
  const row = stampWakeEvent("worker", { type: "inputs-consumed" }, () => ({ wake: reviewWake }));
  assert.deepEqual(row.wakeOrigins, reviewWake.wakeOrigins);
});

test("r9 token watcher respects the original Lead restriction through HTTP and cold roster folds", async t => {
  const { startTokenWatcher } = await import("../server/token-watch.mjs");
  const { newFoldState, feedFoldLine, finishFold } = await import("../server/backend/runner-backend.mjs");
  const s = await squad();
  t.after(s.stop);
  const id = s.runner.create({ provider: "claude", cwd: process.cwd(), meta: {
    team: "sq", lane: "art", role: "lead", permissionMode: "plan",
  } });
  const home = tmp();
  writeDiscovery(home, { port: s.port, token: ADMIN });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }), hooks: false });
  const evaluateLead = t.mock.fn();
  const watcher = startTokenWatcher({ runner: backend, coordinator: { evaluateLead }, isAsleep: () => false });
  t.after(() => watcher.stop());
  assert.equal((await s.call("admin", "POST", "/agents/" + id + "/config", { modeId: "auto" })).status, 202);
  const cold = newFoldState();
  for (const row of s.runner.timeline(id)) feedFoldLine(cold, JSON.stringify(row));
  for (const a of [(await backend.fetchAgent(id)).agent, finishFold(id, cold, home, {}, null)]) {
    assert.equal(a.modeId, "auto");
    await watcher.evaluate({ ...a, status: "idle", lastUsage: { contextWindowUsedTokens: 310000 } });
  }
  assert.equal(evaluateLead.mock.calls.filter(c => c.arguments[0].id === id).length, 0);
});

test("owner delivery notices and resend use the existing owner input route", async (t) => {
  const s = await squad();
  t.after(s.stop);
  const source = s.ids.lead;
  const destination = s.runner.create({ provider: "claude", cwd: process.cwd(), meta: { role: "lead", team: "sq", lane: "art" } });
  const text = "Preserve  this exact owner text.";
  await s.call("admin", "POST", `/agents/${source}/input`, { owner: true, text });
  s.runner.updateMeta(source, { role: "former-lead" });
  const noticePath = "/undelivered-owner-inputs?team=sq&lane=art";
  assert.equal((await s.call(s.via(s.ids.worker), "GET", noticePath)).status, 403);
  const home = tmp();
  const localClient = new RunnerClient({ home, caller: null });
  void localClient.home;
  localClient.conn = { port: s.port, token: ADMIN };
  const backend = new RunnerBackend({ client: localClient, hooks: false });
  const api = async (caller, method, path, body) => {
    let reply;
    await handleRunnerApi({ method, url: "/__vibesquad/runner" + path }, {}, {
      caller, backend, homeDir: home, readBody: async () => body,
      sendJson: (_res, status, response) => { reply = { status, response }; },
    });
    return reply;
  };
  assert.equal((await api({ kind: "unknown" }, "GET", noticePath)).status, 403);
  const owner = { kind: "owner" };
  const list = await api(owner, "GET", noticePath);
  assert.equal(list.status, 200);
  const [{ agentId, seq, text: original }] = list.response.items;
  assert.equal(original, text);
  assert.equal(agentId, source);
  const forged = await s.call(s.via(s.ids.worker), "POST", `/agents/${destination}/input`, {
    owner: true, text, resendOwnerInput: { agentId, seq },
  });
  assert.equal(forged.status, 403);
  assert.match(forged.body.error, /resend requires owner input/);
  assert.deepEqual((await api(owner, "GET", "/undelivered-owner-inputs?team=sq&lane=sq")).response.items, []);
  assert.equal((await api(owner, "GET", "/undelivered-owner-inputs?team=sq")).status, 400);
  const rejected = await api(owner, "POST", `/agents/${s.ids.overlord}/input`, { text, resendOwnerInput: { agentId, seq } });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.response.code, "OWNER_RESEND_CONFLICT");
  const sent = await api(owner, "POST", `/agents/${destination}/input`, { text, resendOwnerInput: { agentId, seq } });
  assert.equal(sent.status, 200);
  assert.deepEqual(s.runner.timeline(destination).filter(row => row.type === "input").map(row => row.text), [text]);
  assert.deepEqual((await api(owner, "GET", noticePath)).response.items, []);
});

test("idea-4629: needs-you label (and reason/at/until + legacy siblings) is owner/server-only: agents 403 on meta patch and stripped at spawn, owner/admin still allowed", async () => {
  for (const key of NEEDS_YOU_LABEL_KEYS) {
    assert.ok(PROTECTED_LABEL_KEYS.includes(key), `PROTECTED_LABEL_KEYS includes ${key}`);
    assert.deepEqual(protectedMetaIn({ labels: { [key]: "forged" } }), [`labels.${key}`]);
    assert.deepEqual(protectedMetaIn({ labels: { [key]: "" } }), [`labels.${key}`]);
  }
  const overlord = { id: "rn-ov", role: "lead", lane: "sq", team: "sq", overlord: true };
  const spawnLabels = Object.fromEntries(NEEDS_YOU_LABEL_KEYS.map((k) => [k, "forged"]));
  const spawned = spawnMetaForAgent(overlord, { role: "worker", labels: { ...spawnLabels, job: "keep" } });
  for (const key of NEEDS_YOU_LABEL_KEYS) {
    assert.equal(key in spawned.labels, false, `spawnMetaForAgent strips ${key}`);
  }
  assert.equal(spawned.labels.job, "keep");

  const s = await squad();
  try {
    const { ids, runner } = s;
    const child = runner.create({ provider: "claude", cwd: process.cwd(), meta: { team: "sq", lane: "sq", role: "worker", labels: { "vs.parent": ids.overlord } } });
    for (const key of NEEDS_YOU_LABEL_KEYS) {
      const r = await s.call(s.as(ids.overlord), "POST", `/agents/${child}/meta`, { labels: { [key]: "fake ask" } });
      assert.equal(r.status, 403, `agent meta patch for ${key} → ${r.status}`);
    }
    assert.equal(runner.status(child).meta.labels["needs-you"], undefined);

    // Owner/admin UI flow (set, snooze, clear) stays allowed.
    const at = new Date().toISOString();
    const until = new Date(Date.now() + 30 * 60_000).toISOString();
    assert.equal((await s.call("admin", "POST", `/agents/${child}/meta`, { labels: { "needs-you": "check this", "needs-you-reason": "check this", "needs-you-at": at, "needs-you-until": "" } })).status, 202);
    assert.equal(runner.status(child).meta.labels["needs-you"], "check this");
    assert.equal((await s.call("admin", "POST", `/agents/${child}/meta`, { labels: { "needs-you-until": until } })).status, 202);
    assert.equal(runner.status(child).meta.labels["needs-you-until"], until);
    assert.equal((await s.call("admin", "POST", `/agents/${child}/meta`, { labels: { "needs-you": "cleared", "needs-you-until": "", "needs-you-at": "" } })).status, 202);
    assert.equal(runner.status(child).meta.labels["needs-you"], "cleared");
  } finally { await s.stop(); }
});
