// H1: handoff_lead MCP tool / `vs lead handoff` over the existing lead-handoff flow. Fake in-memory backend, temp VIBESQUAD_HOME, never the real runner.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedDefaultPack } from "../server/profiles.mjs";
import { createLeadHandoffCoordinator, performLeadHandoffHttp, resetLeadHandoffState } from "../server/lead-handoff.mjs";
import { callTool, createContext, VS_TOOLS } from "../server/mcp/tools.mjs";
import { commandAgentVerb, parseArgs, runAgentVerb } from "../cli/vs.mjs";
import { tokenFor, verifiedIdentity } from "./helpers/agent-token.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const TEAMS = [{ id: "site", name: "example.dev", paths: ["example.dev"], lanes: [{ id: "site-polish", name: "Site Polish" }, { id: "other", name: "Other" }, { id: "site-hub", name: "Hub", hub: true }, { id: "empty", name: "Empty" }] },
  { id: "oth", name: "oth.dev", paths: ["oth.dev"], lanes: [{ id: "oth-main", name: "Oth Main" }, { id: "oth-hub", name: "Oth Hub", hub: true }] }];

function setup({ callerRole, callerId, lane = "site-polish" }) {
  resetLeadHandoffState();
  const dir = mkdtempSync(join(tmpdir(), "vs-successor-verb-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
  seedDefaultPack(profilesPath);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = vsHome;
  const mk = (id, role, over = {}) => ({ id, title: id, provider: "claude", model: "claude-opus-5-5", cwd: dir, status: "idle", createdAt: "2026-11-01T00:00:00.000Z",
    labels: { team: "site", lane: "site-polish", role, ...(role === "lead" ? { ord: "3", profile: "Lead" } : {}), ...(over.labels ?? {}) }, ...over, ...{ labels: undefined } });
  const agents = new Map();
  const add = (id, role, over = {}) => { const a = mk(id, role, over); a.labels = { team: "site", lane: "site-polish", role, ...(role === "lead" ? { ord: "3", profile: "Lead" } : {}), ...(over.labels ?? {}) }; agents.set(id, a); return a; };
  add("rn-lead", "lead");
  add("rn-lead-b", "lead", { labels: { lane: "other" } });
  // The worker must be within the seven-day handoff window even when its lead is older.
  add("rn-worker", "worker", { status: "running", createdAt: new Date().toISOString(), labels: { "vs.parent": "rn-lead" } });
  if (!agents.has("rn-buddy")) add("rn-buddy", "brainstorm");
  add("rn-buddy-b", "brainstorm", { labels: { lane: "other" } });
  add("rn-hub-lead", "lead", { labels: { lane: "site-hub", ord: "1" } });
  add("rn-hub-buddy", "brainstorm", { labels: { lane: "site-hub" } });
  add("rn-oth-lead", "lead", { labels: { team: "oth", lane: "oth-main" } });
  add("rn-oth-hub-lead", "lead", { labels: { team: "oth", lane: "oth-hub", ord: "1" } });
  let n = 0;
  const behavior = { createAgent: null };
  const calls = { createAgent: [], updateAgent: [] };
  const backend = {
    async fetchAgents() { return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }; },
    async fetchAgent(id) { return { agent: agents.get(id) ?? null }; },
    async updateAgent(id, { name, labels }) { calls.updateAgent.push({ id, labels }); const a = agents.get(id); if (a) { a.labels = { ...a.labels, ...labels }; if (name) a.title = name; } },
    async sendAgentPrompt() {},
    async createAgent(p) { calls.createAgent.push(p); if (behavior.createAgent === "throw") throw new Error("spawn exploded"); if (behavior.createAgent === "null") return null; const id = `rn-succ-${++n}`; const a = { id, title: p.config.title, status: "running", createdAt: new Date().toISOString(), cwd: dir, labels: { ...p.labels } }; agents.set(id, a); return a; },
    async deleteHeartbeat() {},
  };
  const identity = { agentId: callerId, team: "site", lane, role: callerRole };
  const makeCtx = (opts) => {
    const c = createContext({ teams: TEAMS, withBackend: async (_o, fn) => fn(backend), ...opts, ...(opts.identity ? verifiedIdentity(opts.identity, { backend, teams: TEAMS }) : {}) });
    c.performHandoff = (body) => performLeadHandoffHttp({ ...body, agentClient: backend, profilesPath }, dir, { baseHome: vsHome });
    return c;
  };
  const ctx = makeCtx({ identity });
  const deps = { agentClient: backend, profilesPath };
  return { ctx, makeCtx, behavior, agents, calls, deps, dir, vsHome, cleanup() { if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome; rmSync(dir, { recursive: true, force: true }); } };
}

const liveLeads = async (ctx) => (await ctx.findLiveLeads({ team: "site", lane: "site-polish" })).map((a) => a.id);

test("handoff_lead is a listed tool", () => {
  assert.ok(VS_TOOLS.handoff_lead);
});

test("Buddy on its own lane: successor spawned, old lead relabelled former-lead, vs who lead = successor", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    assert.deepEqual(await liveLeads(t.ctx), ["rn-lead"]);
    const r = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(r.id, "rn-succ-1");
    assert.equal(r.oldLeadId, "rn-lead");
    assert.ok(r.title);
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    assert.equal(t.agents.get("rn-succ-1").labels["vs.handoff-trigger"], "buddy");
    assert.equal(t.agents.get("rn-worker").labels["vs.parent"], "rn-succ-1");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-succ-1"]);
  } finally { t.cleanup(); }
});

test("stale initializing predecessor: handoff_lead retires it immediately but keeps its written packet", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const lead = t.agents.get("rn-lead");
    lead.status = "initializing"; // stuck out of the gate, never ran a turn
    lead.createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    // The predecessor did write a packet (mtime >= createdAt): it must be kept, never overwritten.
    const packetPath = join(t.vsHome, "teams", "site", "packet-site-polish.md");
    mkdirSync(dirname(packetPath), { recursive: true });
    writeFileSync(packetPath, "# predecessor's own judgment\n", "utf8");

    const r = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(r.id, "rn-succ-1");
    assert.equal(r.oldLeadId, "rn-lead");
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead", "stale predecessor retired immediately");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-succ-1"]);
    assert.ok(readFileSync(packetPath, "utf8").includes("predecessor's own judgment"), "a predecessor-written packet is kept, not synthesized over");
  } finally { t.cleanup(); }
});

test("healthy idle lead: handoff_lead keeps its packet (silence does not make it stale)", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const lead = t.agents.get("rn-lead");
    lead.status = "idle";
    lead.createdAt = new Date(Date.now() - 60 * 60 * 1000).toISOString(); // alive an hour
    lead.updatedAt = new Date(Date.now() - 31 * 60 * 1000).toISOString(); // silent 31 min
    const packetPath = join(t.vsHome, "teams", "site", "packet-site-polish.md");
    mkdirSync(dirname(packetPath), { recursive: true });
    writeFileSync(packetPath, "# healthy judgment\n", "utf8");

    const r = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(r.id, "rn-succ-1");
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-succ-1"]);
    assert.ok(readFileSync(packetPath, "utf8").includes("healthy judgment"), "healthy idle lead's own packet is trusted");
  } finally { t.cleanup(); }
});

test("Buddy on another lane is refused", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other" }), /not the caller's lane/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { id: "rn-lead-b" }), /not the live lead/);
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.agents.get("rn-lead-b").labels.role, "lead");
  } finally { t.cleanup(); }
});

test("lead on itself requires reason / failed compaction / VS request (trigger self); lead on another lead is refused", async () => {
  const t = setup({ callerRole: "lead", callerId: "rn-lead" });
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { id: "rn-lead-b" }), /only hand off itself/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other" }), /only hand off itself/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /compacts.*in place.*keep working/i);
    assert.equal(t.calls.createAgent.length, 0);
    const r = await callTool(t.ctx, "handoff_lead", { reason: "wedged on tool loop" });
    assert.equal(r.id, "rn-succ-1");
    assert.equal(r.oldLeadId, "rn-lead");
    assert.equal(t.agents.get("rn-succ-1").labels["vs.handoff-trigger"], "self");
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-succ-1"]);
  } finally { t.cleanup(); }
});

test("worker (and unknown role) is refused", async () => {
  for (const role of ["worker", ""]) {
    const t = setup({ callerRole: role, callerId: "rn-worker" });
    try {
      await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /only a brainstorm \(Buddy\) or a lead may/, role);
      assert.equal(t.calls.createAgent.length, 0);
    } finally { t.cleanup(); }
  }
});

test("double call gives one successor (Buddy twice, and the old lead calling again)", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const a = await callTool(t.ctx, "handoff_lead", {});
    const b = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(b.id, a.id);
    assert.equal(b.deduped, true);
    assert.equal(t.calls.createAgent.length, 1);
    // X1: the retired lead retrying is refused: its record is former-lead now (the runner's /verify-agent answers 403 for a
    // former-lead; the fixture's roster-backed verify keeps the record, so the tool's own gate refuses). No second successor.
    const oldCtx = t.makeCtx({ identity: { agentId: "rn-lead", team: "site", lane: "site-polish", role: "lead" } });
    oldCtx.performHandoff = t.ctx.performHandoff;
    await assert.rejects(callTool(oldCtx, "handoff_lead", {}), /caller role is "former-lead"/);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("vs lead handoff: --lane/--role/--team/--agent flags cannot spoof the caller (commandAgentVerb)", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  const saved = {};
  const env = { VS_AGENT_ID: "rn-buddy", VS_AGENT_TOKEN: tokenFor("rn-buddy"), VS_ROLE: "brainstorm", VS_TEAM: "site", VS_LANE: "site-polish" };
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  delete process.env.PASEO_AGENT_ID;
  const seen = [];
  const makeContext = (opts) => { seen.push(opts.identity); return t.makeCtx(opts); };
  const quiet = () => {};
  try {
    await assert.rejects(commandAgentVerb("lead", { _: ["handoff"], lane: "other" }, makeContext, quiet), /not the caller's lane/);
    await assert.rejects(commandAgentVerb("lead", { _: ["handoff"], lane: "other", role: "lead", team: "site", agent: "rn-lead-b" }, makeContext, quiet), /not the caller's lane/);
    for (const id of seen) { assert.equal(id.role, "brainstorm"); assert.equal(id.lane, "site-polish"); assert.equal(id.agentId, "rn-buddy"); }
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.agents.get("rn-lead-b").labels.role, "lead");
    let printed = "";
    assert.equal(await commandAgentVerb("lead", { _: ["handoff"], role: "lead" }, makeContext, (s) => { printed += s; }), 0);
    assert.equal(JSON.parse(printed).id, "rn-succ-1");
    assert.equal(seen.at(-1).role, "brainstorm");
  } finally {
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    t.cleanup();
  }
});

test("createAgent throws: old lead stays live and a retry spawns", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    t.behavior.createAgent = "throw";
    await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /spawn exploded/);
    assert.equal(t.agents.get("rn-lead").labels.role, "lead");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-lead"]);
    t.behavior.createAgent = null;
    const r = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(r.id, "rn-succ-1");
    assert.equal(t.calls.createAgent.length, 2);
    // The lead's own self handoff rolls back the same way.
    const s = setup({ callerRole: "lead", callerId: "rn-lead" });
    try {
      s.behavior.createAgent = "throw";
      await assert.rejects(callTool(s.ctx, "handoff_lead", { reason: "wedged" }), /spawn exploded/);
      s.behavior.createAgent = null;
      assert.equal((await callTool(s.ctx, "handoff_lead", { reason: "wedged" })).id, "rn-succ-1");
    } finally { s.cleanup(); }
  } finally { t.cleanup(); }
});

test("createAgent returns null: error, old lead still role=lead, workers not re-parented", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    t.behavior.createAgent = "null";
    await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /no agent id/);
    assert.equal(t.agents.get("rn-lead").labels.role, "lead");
    assert.equal(t.agents.get("rn-lead").labels["handoff-successor"], undefined);
    assert.equal(t.agents.get("rn-worker").labels["vs.parent"], "rn-lead");
    assert.deepEqual(await liveLeads(t.ctx), ["rn-lead"]);
  } finally { t.cleanup(); }
});

test("explicit id bypasses the 10-minute fresh-successor window", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const a = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(a.id, "rn-succ-1");
    assert.equal((await callTool(t.ctx, "handoff_lead", {})).deduped, true);
    assert.equal(t.calls.createAgent.length, 1);
    const c = await callTool(t.ctx, "handoff_lead", { id: "rn-succ-1" });
    assert.notEqual(c.deduped, true);
    assert.equal(c.oldLeadId, "rn-succ-1");
    assert.equal(t.calls.createAgent.length, 2);
  } finally { t.cleanup(); }
});

test("dedupe returns the successor's real title (the Buddy asking again); the retired lead's own retry is refused (X1)", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const a = await callTool(t.ctx, "handoff_lead", {});
    const c = await callTool(t.ctx, "handoff_lead", {});
    assert.equal(c.id, a.id);
    assert.equal(c.deduped, true);
    assert.equal(c.title, t.agents.get(a.id).title);
    assert.ok(c.title);
    const oldCtx = t.makeCtx({ identity: { agentId: "rn-lead", team: "site", lane: "site-polish", role: "lead" } });
    await assert.rejects(callTool(oldCtx, "handoff_lead", {}), /caller role is "former-lead"/);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("lead self branch is refused when its lane is empty or not in the registry", async () => {
  for (const lane of ["", "ghost-lane"]) {
    const t = setup({ callerRole: "lead", callerId: "rn-lead", lane });
    t.agents.get("rn-lead").labels.lane = lane; // X1: the verified record decides the caller's lane, so the bad lane sits on the record
    try {
      await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /no lane|not in the team registry/, lane);
      assert.equal(t.calls.createAgent.length, 0);
      assert.equal(t.agents.get("rn-lead").labels.role, "lead");
    } finally { t.cleanup(); }
  }
});

test("handoff goes through the VS server endpoint, falling back in-process only when unreachable", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const c = t.makeCtx({ identity: t.ctx.identity });
    delete c.performHandoff;
    const urls = [];
    c.fetch = async (url, init) => { urls.push([url, JSON.parse(init.body)]); return { ok: true, status: 200, json: async () => ({ ok: true, successorId: "rn-srv-1", title: "srv", oldLeadId: "rn-lead" }) }; };
    const r = await callTool(c, "handoff_lead", {});
    assert.equal(r.id, "rn-srv-1");
    assert.equal(r.via, "server");
    assert.match(urls[0][0], /\/__vibesquad\/lead-handoff$/);
    assert.equal(urls[0][1].agentId, "rn-lead");
    // A server-side refusal is an error, never a silent in-process retry.
    c.fetch = async () => ({ ok: false, status: 400, json: async () => ({ ok: false, error: "nope" }) });
    await assert.rejects(callTool(c, "handoff_lead", {}), /handoff failed: nope/);
    // A pre-H1 server answers 200 without a successor id: that is a failure, never {title:"", via:"server"}.
    c.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await assert.rejects(callTool(c, "handoff_lead", {}), /no successor agent id/);
  } finally { t.cleanup(); }
});

test("fetch rejects with ECONNREFUSED: in-process fallback runs on the injected backend and says so", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const c = t.makeCtx({ identity: t.ctx.identity });
    delete c.performHandoff;
    c.inProcessDeps = { ...t.deps, baseHome: t.vsHome };
    c.fetch = async () => { throw Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } }); };
    const r = await callTool(c, "handoff_lead", {});
    assert.equal(r.id, "rn-succ-1");
    assert.match(r.via, /in-process/);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("env spoof: a runner record with role=worker plus VS_ROLE=brainstorm is refused", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  const env = { VS_AGENT_ID: "rn-spoof", VS_AGENT_TOKEN: tokenFor("rn-spoof"), VS_ROLE: "brainstorm", VS_TEAM: "site", VS_LANE: "site-polish" };
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  delete process.env.PASEO_AGENT_ID;
  try {
    const dir = join(t.vsHome, "runner", "agents");
    mkdirSync(dir, { recursive: true });
    const ts = Date.now();
    writeFileSync(join(dir, "rn-spoof.jsonl"), [
      { seq: 0, ts, type: "created", provider: "claude", model: "m", cwd: t.dir, meta: { title: "spoof", labels: { team: "site", lane: "site-polish", role: "worker" } } },
      { seq: 1, ts, type: "status", status: "idle" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const seen = [];
    const makeContext = (opts) => { seen.push(opts.identity); return t.makeCtx(opts); };
    await assert.rejects(commandAgentVerb("lead", { _: ["handoff"] }, makeContext, () => {}), /only a brainstorm \(Buddy\) or a lead may/);
    assert.equal(seen[0].role, "worker");
    assert.equal(t.calls.createAgent.length, 0);
  } finally {
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    t.cleanup();
  }
});

test("server re-check: buddy from another lane and a mismatched self callerId both get 403", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const run = (extra) => performLeadHandoffHttp({ agentId: "rn-lead", retireImmediately: true, ...t.deps, ...extra }, t.dir, { baseHome: t.vsHome });
    await assert.rejects(run({ trigger: "buddy", callerId: "rn-buddy-b" }), (e) => e.status === 403);
    await assert.rejects(run({ trigger: "buddy", callerId: "rn-worker" }), (e) => e.status === 403);
    await assert.rejects(run({ trigger: "self", callerId: "rn-buddy" }), (e) => e.status === 403);
    assert.equal(t.calls.createAgent.length, 0);
    const ok = await run({ trigger: "buddy", callerId: "rn-buddy" });
    assert.equal(ok.ok !== false, true);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("vs lead handoff goes through the same tool", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const r = await runAgentVerb("handoff_lead", { _: [] }, t.ctx);
    assert.equal(r.id, "rn-succ-1");
    await assert.rejects(runAgentVerb("handoff_lead", { _: [], lane: "other" }, t.ctx), /not the caller's lane/);
  } finally { t.cleanup(); }
});

// O2: the Squad's hub lead (Overlord) acts across lanes of its own Squad.
const overlord = (over = {}) => setup({ callerRole: "lead", callerId: "rn-hub-lead", lane: "site-hub", ...over });
const spawnLead = (ctx, extra = {}) => callTool(ctx, "spawn_worker", { title: "L", profile: "Lead", prompt: "lead", labels: { role: "lead" }, ...extra });

test("Overlord can hand off another lane's lead in its Squad; steer reaches the successor prompt (trigger overlord)", async () => {
  const t = overlord();
  try {
    const r = await callTool(t.ctx, "handoff_lead", { lane: "other", steer: "stop refactoring, finish the PR" });
    assert.equal(r.trigger, "overlord");
    assert.equal(r.oldLeadId, "rn-lead-b");
    const succ = t.agents.get(r.id);
    assert.equal(succ.labels["vs.handoff-trigger"], "overlord");
    assert.equal(succ.labels.lane, "other");
    assert.equal(t.agents.get("rn-lead-b").labels.role, "former-lead");
    assert.equal(t.agents.get("rn-hub-lead").labels.role, "lead");
    assert.match(t.calls.createAgent[0].initialPrompt, /BEGIN OVERLORD STEER ---\nstop refactoring, finish the PR\n--- END OVERLORD STEER/);
  } finally { t.cleanup(); }
});

test("Overlord handoff needs a lane, a same-Squad lane with a live lead; steer is ignored for non-overlord triggers", async () => {
  const t = overlord();
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { id: "rn-lead" }), /must name the target lane/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "oth-main" }), /not in the caller's Squad/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "empty" }), /no live lead/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", id: "rn-lead" }), /not the live lead of lane/);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
  const s = setup({ callerRole: "lead", callerId: "rn-lead" });
  try {
    await callTool(s.ctx, "handoff_lead", { steer: "ignored", reason: "wedged" });
    assert.doesNotMatch(s.calls.createAgent[0].initialPrompt, /OVERLORD STEER/);
  } finally { s.cleanup(); }
});

test("a non-hub lead (and another Squad's hub lead) cannot hand off another lane", async () => {
  const t = setup({ callerRole: "lead", callerId: "rn-lead" });
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", steer: "x" }), /only hand off itself/);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
  const o = setup({ callerRole: "lead", callerId: "rn-oth-hub-lead", lane: "oth-hub" });
  o.ctx.identity.team = "oth";
  try {
    await assert.rejects(callTool(o.ctx, "handoff_lead", { lane: "other" }), /not in the caller's Squad/);
    assert.equal(o.calls.createAgent.length, 0);
  } finally { o.cleanup(); }
});

test("Overlord env spoof: a worker record claiming role=lead on the hub lane is refused", async () => {
  const t = setup({ callerRole: "lead", callerId: "rn-worker", lane: "site-hub" });
  try {
    // X1: the verified record says worker, so the role gate refuses before the live-lead lookup ever runs.
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other" }), /caller role is "worker"/);
    await assert.rejects(spawnLead(t.ctx, { labels: { role: "lead", lane: "empty" } }), /caller role is "worker"/);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
});

test("server re-check: overlord trigger needs a callerId that is a live hub lead of the lead's Squad", async () => {
  const t = overlord();
  try {
    const run = (extra) => performLeadHandoffHttp({ agentId: "rn-lead-b", retireImmediately: true, trigger: "overlord", ...t.deps, ...extra }, t.dir, { baseHome: t.vsHome });
    await assert.rejects(run({}), (e) => e.status === 403);
    await assert.rejects(run({ callerId: "rn-lead" }), (e) => e.status === 403); // non-hub lead
    await assert.rejects(run({ callerId: "rn-buddy" }), (e) => e.status === 403);
    await assert.rejects(run({ callerId: "rn-hub-buddy" }), (e) => e.status === 403);
    await assert.rejects(run({ callerId: "rn-oth-hub-lead" }), (e) => e.status === 403); // other Squad's hub lead
    assert.equal(t.calls.createAgent.length, 0);
    const ok = await run({ callerId: "rn-hub-lead", steer: "go" });
    assert.equal(ok.ok !== false, true);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("Overlord can spawn a lead in a leaderless same-Squad lane; refused with a live lead or another Squad", async () => {
  const t = overlord();
  try {
    const r = await spawnLead(t.ctx, { labels: { role: "lead", lane: "empty" } });
    assert.ok(r.id);
    const req = t.calls.createAgent[0];
    assert.deepEqual([req.labels.role, req.labels.lane, req.labels.team, req.labels.lead], ["lead", "empty", "site", "empty"]);
    assert.equal(req.env.VS_LANE, "empty");
    await assert.rejects(spawnLead(t.ctx, { labels: { role: "lead", lane: "other" } }), /already has a live lead \(rn-lead-b\)/);
    await assert.rejects(spawnLead(t.ctx, { labels: { role: "lead", lane: "oth-main" } }), /not in the caller's Squad/);
    await assert.rejects(spawnLead(t.ctx, { labels: { role: "lead", lane: "empty", team: "oth" } }), /not the caller's team/);
    await assert.rejects(spawnLead(t.ctx, { profile: "Implement - Sonnet", labels: { role: "lead", lane: "empty" } }), /not a "Lead - " profile/);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("a non-hub lead cannot spawn a lead; hub Buddy may spawn only the hub's own Overlord", async () => {
  const t = setup({ callerRole: "lead", callerId: "rn-lead" });
  try {
    await assert.rejects(spawnLead(t.ctx, { labels: { role: "lead", lane: "empty" } }), /non-hub lane/);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
  const b = setup({ callerRole: "brainstorm", callerId: "rn-hub-buddy", lane: "site-hub" });
  try {
    await assert.rejects(spawnLead(b.ctx, { labels: { role: "lead", lane: "empty" } }), /not the caller's lane/);
    await assert.rejects(spawnLead(b.ctx), /already has a live lead \(rn-hub-lead\)/);
    b.agents.get("rn-hub-lead").labels.role = "former-lead";
    const r = await spawnLead(b.ctx);
    assert.ok(r.id);
    const req = b.calls.createAgent[0];
    assert.deepEqual([req.labels.role, req.labels.lane, req.labels.team], ["lead", "site-hub", "site"]);
  } finally { b.cleanup(); }
});

// O2 review fixes: caller lane/team come from the record, no self/own-lane overlord, double-call dedupe.
test("env spoof: a non-hub lead or another Squad's hub lead claiming the hub via VS_LANE/VS_TEAM cannot hand off another lane", async () => {
  const t = setup({ callerRole: "lead", callerId: "rn-lead", lane: "site-hub" }); // record lane = site-polish
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other" }), /only hand off itself/);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
  const o = setup({ callerRole: "lead", callerId: "rn-oth-hub-lead", lane: "site-hub" }); // record: team oth / oth-hub
  o.ctx.identity.team = "site";
  try {
    await assert.rejects(callTool(o.ctx, "handoff_lead", { lane: "other" }), /not in the caller's Squad/);
    assert.equal(o.calls.createAgent.length, 0);
  } finally { o.cleanup(); }
});

test("overlord trigger refuses itself and its own lane (tool and server), and a target lane outside the caller's Squad", async () => {
  const t = overlord();
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "site-hub", id: "rn-lead" }), /not the live lead|other lanes/);
    const run = (extra) => performLeadHandoffHttp({ retireImmediately: true, trigger: "overlord", callerId: "rn-hub-lead", ...t.deps, ...extra }, t.dir, { baseHome: t.vsHome });
    await assert.rejects(run({ agentId: "rn-hub-lead" }), (e) => e.status === 403);
    await assert.rejects(run({ agentId: "rn-oth-lead" }), (e) => e.status === 403);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
});

test("a double Overlord handoff returns the fresh successor instead of handing off again", async () => {
  const t = overlord();
  try {
    const a = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    const b = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    assert.equal(b.id, a.id);
    assert.equal(b.deduped, true);
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

// O6: a healthy lead under 100k is steered, not handed off. Unknown tokens fail open.
const setTokens = (t, id, n, over = {}) => Object.assign(t.agents.get(id), { usedTokens: n }, over);
const readLog = (t) => { try { return readFileSync(join(t.vsHome, "teams", "site", "log.jsonl"), "utf8"); } catch { return ""; } };

test("O6: Overlord refused on a healthy lead under 100k; allowed at 100k+, and when errored, wedged or permission-stuck", async () => {
  const t = overlord();
  try {
    setTokens(t, "rn-lead-b", 99_999);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", steer: "x" }), /steer first \(ladder 1-2\)/);
    assert.equal(t.calls.createAgent.length, 0);
    setTokens(t, "rn-lead-b", 99_999, { status: "error" });
    assert.equal((await callTool(t.ctx, "handoff_lead", { lane: "other" })).trigger, "overlord");
  } finally { t.cleanup(); }
  for (const [name, over] of [["wedged", { status: "initializing", lastPromptAt: "2026-11-01T00:00:00.000Z" }], ["permission", { pendingPermissions: [{ id: "p1" }] }]]) {
    const w = overlord();
    try {
      setTokens(w, "rn-lead-b", 5_000, over);
      assert.equal((await callTool(w.ctx, "handoff_lead", { lane: "other" })).trigger, "overlord", name);
    } finally { w.cleanup(); }
  }
  const ok = overlord();
  try {
    setTokens(ok, "rn-lead-b", 100_000);
    assert.equal((await callTool(ok.ctx, "handoff_lead", { lane: "other" })).trigger, "overlord");
  } finally { ok.cleanup(); }
});

test("O6: --force needs a steer; with one it skips the floor and writes a decision log naming Overlord, lane, target, tokens, steer", async () => {
  const t = overlord();
  try {
    setTokens(t, "rn-lead-b", 42_000);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", force: true }), /steer first \(ladder 1-2\)/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", force: true, steer: "   " }), /steer first/);
    assert.equal(readLog(t), "");
    const r = await callTool(t.ctx, "handoff_lead", { lane: "other", force: true, steer: "stop looping" });
    assert.equal(r.trigger, "overlord");
    const line = readLog(t).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "decision");
    assert.ok(line, "decision entry");
    assert.match(line.text, /rn-hub-lead/);
    assert.match(line.text, /lane other/);
    assert.match(line.text, /rn-lead-b/);
    assert.match(line.text, /42000 tokens/);
    assert.match(line.text, /stop looping/);
  } finally { t.cleanup(); }
});

test("O6: unknown token count fails open; self and Buddy triggers ignore the floor", async () => {
  const t = overlord();
  try {
    assert.equal((await callTool(t.ctx, "handoff_lead", { lane: "other" })).trigger, "overlord");
  } finally { t.cleanup(); }
  const b = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    setTokens(b, "rn-lead", 1_000);
    assert.equal((await callTool(b.ctx, "handoff_lead", {})).trigger, "buddy");
  } finally { b.cleanup(); }
  const s = setup({ callerRole: "lead", callerId: "rn-lead" });
  try {
    setTokens(s, "rn-lead", 1_000);
    assert.equal((await callTool(s.ctx, "handoff_lead", { reason: "wedged" })).trigger, "self");
  } finally { s.cleanup(); }
});

test("O6: the server re-check enforces the floor on a direct HTTP call", async () => {
  const t = overlord();
  try {
    setTokens(t, "rn-lead-b", 10_000);
    const run = (extra) => performLeadHandoffHttp({ agentId: "rn-lead-b", retireImmediately: true, trigger: "overlord", callerId: "rn-hub-lead", ...t.deps, ...extra }, t.dir, { baseHome: t.vsHome });
    await assert.rejects(run({}), /steer first \(ladder 1-2\)/);
    await assert.rejects(run({ force: true }), /steer first/);
    await assert.rejects(run({ steer: "go" }), /steer first/);
    assert.equal(t.calls.createAgent.length, 0);
    const ok = await run({ force: true, steer: "go" });
    assert.equal(ok.ok !== false, true);
    assert.match(readLog(t), /"type":"decision"/);
  } finally { t.cleanup(); }
});

test("O6 review: wedged lead under 100k is allowed when the list strips lastPromptAt and only fetchAgent has it", async () => {
  const t = overlord();
  try {
    const full = setTokens(t, "rn-lead-b", 5_000, { status: "initializing", lastPromptAt: "2026-11-01T00:00:00.000Z" });
    const origList = t.ctx.withBackend;
    t.ctx.withBackend = async (o, fn) => origList(o, (b) => fn({ ...b, async fetchAgents(...a) { const r = await b.fetchAgents(...a); return { ...r, entries: r.entries.map(({ agent }) => ({ agent: { ...agent, lastPromptAt: undefined, lastProgressAt: undefined } })) }; } }));
    assert.equal((await callTool(t.ctx, "handoff_lead", { lane: "other" })).trigger, "overlord");
    // server path: resolved by lane from a stripped list, enriched via backend.fetchAgent
    const s = overlord();
    try {
      setTokens(s, "rn-lead-b", 5_000, { status: "initializing", lastPromptAt: "2026-11-01T00:00:00.000Z" });
      const stripped = { ...s.deps.agentClient, async fetchAgents() { return { entries: [...s.agents.values()].map((a) => ({ agent: { ...a, lastPromptAt: undefined, lastProgressAt: undefined } })), pageInfo: { hasMore: false } }; } };
      const r = await performLeadHandoffHttp({ lane: "other", team: "site", retireImmediately: true, trigger: "overlord", callerId: "rn-hub-lead", ...s.deps, agentClient: stripped, agents: undefined }, s.dir, { baseHome: s.vsHome });
      assert.equal(r.ok !== false, true);
    } finally { s.cleanup(); }
    assert.ok(full);
  } finally { t.cleanup(); }
});

test("O6 review: a repeat Overlord handoff within the dedupe window returns the fresh successor even when it is under 100k", async () => {
  const t = overlord();
  try {
    const first = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    setTokens(t, first.id, 10_000, { status: "idle" });
    const again = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    assert.equal(again.id, first.id);
    assert.equal(again.deduped, true);
  } finally { t.cleanup(); }
});

test("O6 review: the forced-handoff decision log is written once, and not when the spawn fails or the call is a repeat", async () => {
  const t = overlord();
  try {
    setTokens(t, "rn-lead-b", 42_000);
    t.behavior.createAgent = "throw";
    await assert.rejects(callTool(t.ctx, "handoff_lead", { lane: "other", force: true, steer: "go" }));
    assert.equal(readLog(t).includes('"type":"decision"'), false);
    t.behavior.createAgent = null;
    await callTool(t.ctx, "handoff_lead", { lane: "other", force: true, steer: "go" });
    const count = () => readLog(t).split("\n").filter((l) => l.includes('"type":"decision"')).length;
    assert.equal(count(), 1);
    await performLeadHandoffHttp({ agentId: "rn-lead-b", retireImmediately: true, trigger: "overlord", callerId: "rn-hub-lead", force: true, steer: "go", ...t.deps }, t.dir, { baseHome: t.vsHome }).catch(() => {});
    assert.equal(count(), 1);
  } finally { t.cleanup(); }
});

// idea-359: `vs lead handoff --profile` / handoff_lead {profile}: the successor spawns with a chosen role=lead profile.
test("idea-359: profile switches the successor's provider/model/mode; default still inherits the old lead's", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const r = await callTool(t.ctx, "handoff_lead", { profile: "Lead - Gemini" });
    const req = t.calls.createAgent[0];
    assert.deepEqual([req.config.provider, req.config.model, req.config.modeId], ["antigravity-cli", "gemini-4-neon", "accept-edits"]);
    assert.equal(req.labels.profile, "Lead - Gemini");
    assert.equal(req.env.VS_PROFILE, "Lead - Gemini");
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    // Default (no profile): the Gemini successor's own profile is inherited by its successor (explicit id skips the fresh window).
    await callTool(t.ctx, "handoff_lead", { id: r.id });
    const req2 = t.calls.createAgent[1];
    assert.deepEqual([req2.config.provider, req2.labels.profile], ["antigravity-cli", "Lead - Gemini"]);
    // And back to Claude at the next handoff (case-insensitive name), through the CLI flag.
    const n = t.calls.createAgent.length;
    await runAgentVerb("handoff_lead", { _: [], profile: "lead - claude" }, t.ctx);
    const req3 = t.calls.createAgent[n];
    // A named stock Lead - Claude successor carries vs.profile-auto=1 with vs.profile-owner absent, and lifts to Opus 5.6.
    assert.deepEqual([req3.config.provider, req3.config.model, req3.config.modeId, req3.labels.profile], ["claude", "claude-opus-5-6", "auto", "Lead - Claude"]);
  } finally { t.cleanup(); }
});

test("idea-359: unknown and non-lead profiles are refused before any spawn; the old lead stays live", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    await assert.rejects(callTool(t.ctx, "handoff_lead", { profile: "Lead - Nope" }), /unknown profile "Lead - Nope" \(lead profiles: .*vs profiles --role lead/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { profile: "Implement - Sonnet" }), /profile "Implement - Sonnet" has role "worker", not lead/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { profile: "Brainstorm" }), /has role "brainstorm", not lead/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { profile: 7 }), /profile must be a string/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { action: "retire", profile: "Lead" }), /applies to a handoff, not a retire/);
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.agents.get("rn-lead").labels.role, "lead");
    // Server re-check on a direct call, and the auto triggers never take a profile.
    await assert.rejects(performLeadHandoffHttp({ agentId: "rn-lead", trigger: "buddy", callerId: "rn-buddy", profile: "Implement - Sonnet", ...t.deps }, t.dir, { baseHome: t.vsHome }), (e) => e.status === 400 && /not lead/.test(e.message));
    await assert.rejects(performLeadHandoffHttp({ agentId: "rn-lead", trigger: "auto-250", profile: "Lead", usedTokens: 260_000, ...t.deps }, t.dir, { baseHome: t.vsHome }), (e) => e.status === 400 && /only applies to a self, buddy or overlord/.test(e.message));
    assert.equal(t.calls.createAgent.length, 0);
    // CLI: a bare --profile and --profile on retire are usage errors.
    await assert.rejects(commandAgentVerb("lead", { _: ["handoff"], profile: true }, () => t.ctx, () => {}), /--profile needs a lead profile name/);
    await assert.rejects(commandAgentVerb("lead", { _: ["retire"], profile: "Lead" }, () => t.ctx, () => {}), /does not take --profile/);
  } finally { t.cleanup(); }
});

test("idea-359: a repeat inside the fresh-successor window dedupes on the same profile, but a different profile hands off again", async () => {
  const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
  try {
    const first = await callTool(t.ctx, "handoff_lead", { profile: "Lead - Sonnet" });
    const same = await callTool(t.ctx, "handoff_lead", { profile: "Lead - Sonnet" });
    assert.equal(same.id, first.id);
    assert.equal(same.deduped, true);
    const other = await callTool(t.ctx, "handoff_lead", { profile: "Lead - Gemini" });
    assert.notEqual(other.id, first.id);
    assert.equal(t.agents.get(other.id).labels.profile, "Lead - Gemini");
    assert.equal(t.agents.get(first.id).labels.role, "former-lead");
  } finally { t.cleanup(); }
});

test("idea-359: the Overlord hands another lane's lead off to a chosen profile", async () => {
  const t = overlord();
  try {
    const r = await callTool(t.ctx, "handoff_lead", { lane: "other", profile: "Lead - Gemini" });
    assert.equal(r.trigger, "overlord");
    assert.equal(t.calls.createAgent[0].config.provider, "antigravity-cli");
    assert.equal(t.agents.get(r.id).labels.profile, "Lead - Gemini");
  } finally { t.cleanup(); }
});

// idea-360: `vs lead retire --force` retires a LIVE lead: Overlord (other lane) or owner only, logged as a decision.
test("idea-360: Overlord force-retires another lane's live lead (decision logged), then can spawn a fresh lead there", async () => {
  const t = overlord();
  try {
    const plain = await callTool(t.ctx, "handoff_lead", { action: "retire", lane: "other" });
    assert.deepEqual(plain.retiredIds, [], "without --force the live lead is kept");
    assert.equal(t.agents.get("rn-lead-b").labels.role, "lead");
    let out = "";
    assert.equal(await commandAgentVerb("lead", { _: ["retire"], lane: "other", force: true }, () => t.ctx, (s) => { out += s; }), 0);
    const r = JSON.parse(out);
    assert.equal(r.forced, true);
    assert.deepEqual(r.retiredIds, ["rn-lead-b"]);
    assert.equal(t.agents.get("rn-lead-b").labels.role, "former-lead");
    assert.match(t.agents.get("rn-lead-b").title, /^\(old\) /);
    assert.equal(t.agents.get("rn-hub-lead").labels.role, "lead");
    const line = readLog(t).split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "decision");
    assert.ok(line, "decision entry");
    assert.match(line.text, /Overlord rn-hub-lead force-retired the live lead\(s\) of lane other: rn-lead-b/);
    assert.equal(line.lane, "other");
    // The workaround is unblocked: the lane is leaderless, so spawn_worker role=lead with another profile goes through.
    const s = await spawnLead(t.ctx, { profile: "Lead - Gemini", labels: { role: "lead", lane: "other" } });
    assert.ok(s.id);
  } finally { t.cleanup(); }
});

test("idea-360: --force is refused for a Buddy, a non-hub lead, the Overlord's own lane and another Squad's Overlord (tool and server)", async () => {
  const t = overlord();
  try {
    const buddy = t.makeCtx({ identity: { agentId: "rn-buddy", team: "site", lane: "site-polish", role: "brainstorm" } });
    await assert.rejects(callTool(buddy, "handoff_lead", { action: "retire", force: true }), /only the Squad's Overlord \(hub lead\) or the owner/);
    const lead = t.makeCtx({ identity: { agentId: "rn-lead", team: "site", lane: "site-polish", role: "lead" } });
    await assert.rejects(callTool(lead, "handoff_lead", { action: "retire", force: true }), /only the Squad's Overlord/);
    await assert.rejects(callTool(t.ctx, "handoff_lead", { action: "retire", force: true }), /may not force-retire its own lane's lead/);
    const hubBuddy = t.makeCtx({ identity: { agentId: "rn-hub-buddy", team: "site", lane: "site-hub", role: "brainstorm" } });
    await assert.rejects(callTool(hubBuddy, "handoff_lead", { action: "retire", force: true }), /only the Squad's Overlord/);
    const othHub = t.makeCtx({ identity: { agentId: "rn-oth-hub-lead", team: "oth", lane: "oth-hub", role: "lead" } });
    await assert.rejects(callTool(othHub, "handoff_lead", { action: "retire", lane: "site-polish", force: true }), /not in the caller's Squad/);
    // Server re-check on direct calls (the HTTP route binds callerId to the verified agent).
    const agentsForTest = [...t.agents.values()];
    const direct = (callerId, laneId) => performLeadHandoffHttp({ action: "retire", force: true, callerId, teamId: "site", laneId, ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome });
    await assert.rejects(direct("rn-buddy", "site-polish"), (e) => e.status === 403 && /Overlord/.test(e.message));
    await assert.rejects(direct("rn-lead", "site-polish"), (e) => e.status === 403 && /Overlord/.test(e.message));
    await assert.rejects(direct("rn-hub-lead", "site-hub"), (e) => e.status === 403 && /own lane/.test(e.message));
    // The coordinator itself refuses a same-lane forced retire too.
    const coord = createLeadHandoffCoordinator({ rootDir: t.dir, baseHome: t.vsHome, usageProviders: () => [], listAgents: async () => agentsForTest, getAgent: async (id) => t.agents.get(id) ?? null, setLabels: async () => {}, deleteHeartbeat: async () => {}, appendLog: () => {} });
    await assert.rejects(coord.retireStaleLeads({ teamId: "site", laneId: "site-polish", callerId: "rn-buddy", force: true }), /forbidden/);
    await assert.rejects(coord.retireStaleLeads({ teamId: "site", laneId: "site-polish", callerId: "rn-lead", force: true }), /forbidden/);
    assert.equal(t.agents.get("rn-lead").labels.role, "lead");
    assert.equal(t.agents.get("rn-hub-lead").labels.role, "lead");
    assert.equal(readLog(t).includes('"type":"decision"'), false);
  } finally { t.cleanup(); }
});

test("idea-360: the owner (local token, no agent id) may force-retire a live lead; logged as Owner", async () => {
  const t = overlord();
  try {
    writeFileSync(join(t.vsHome, "local-token"), "b".repeat(64) + "\n", "utf8");
    const owner = t.makeCtx({ identity: { agentId: "", team: "site", lane: "site-polish", role: "" } });
    const r = await callTool(owner, "handoff_lead", { action: "retire", lane: "site-polish", force: true });
    assert.deepEqual(r.retiredIds, ["rn-lead"]);
    assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    assert.match(readLog(t), /Owner force-retired the live lead\(s\) of lane site-polish: rn-lead/);
  } finally { t.cleanup(); }
});

test("idea-360 review: after a forced retire, a replacement lead at the same ord hands off for real (no stale slot dedupe)", async () => {
  const t = overlord();
  try {
    t.agents.get("rn-lead-b").labels.ord = "1";
    const first = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    assert.equal(t.agents.get(first.id).labels.ord, "2");
    assert.equal(t.agents.get("rn-lead-b").labels.role, "former-lead");
    const forced = await callTool(t.ctx, "handoff_lead", { action: "retire", lane: "other", force: true });
    assert.deepEqual(forced.retiredIds, [first.id]);
    // Replacement lead spawned by hand, at ord1 (the slot the first handoff used).
    const rep = await spawnLead(t.ctx, { profile: "Lead - Gemini", labels: { role: "lead", lane: "other", ord: "1" } });
    const repAgent = t.agents.get(rep.id);
    Object.assign(repAgent, { createdAt: "2026-11-01T00:00:00.000Z", status: "idle" });
    repAgent.labels = { ...repAgent.labels, team: "site", lane: "other", role: "lead", ord: "1" };
    const again = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    assert.notEqual(again.deduped, true, "must not return the stale ord1 slot result");
    assert.equal(again.oldLeadId, rep.id);
    assert.notEqual(again.id, first.id);
    assert.equal(t.agents.get(again.id).labels.role, "lead");
    assert.equal(t.agents.get(rep.id).labels.role, "former-lead");
  } finally { t.cleanup(); }
});

test("idea-360 review: settleDeduped evicts a slot entry from another old lead or whose successor is retired (no force retire)", async () => {
  const t = overlord();
  try {
    t.agents.get("rn-lead-b").labels.ord = "1";
    const first = await callTool(t.ctx, "handoff_lead", { lane: "other" });
    // The successor is retired some other way (not through --force), and a new ord1 lead appears in the lane.
    t.agents.get(first.id).labels.role = "former-lead";
    t.agents.set("rn-rep", { id: "rn-rep", title: "rn-rep", provider: "claude", model: "claude-opus-5-5", cwd: t.dir, status: "idle", createdAt: "2026-11-01T00:00:00.000Z", labels: { team: "site", lane: "other", role: "lead", ord: "1", profile: "Lead" } });
    const r = await performLeadHandoffHttp({ agentId: "rn-rep", trigger: "overlord", callerId: "rn-hub-lead", retireImmediately: true, ...t.deps }, t.dir, { baseHome: t.vsHome });
    assert.notEqual(r.deduped, true);
    assert.equal(r.oldLeadId, "rn-rep");
    assert.equal(t.agents.get("rn-rep").labels.role, "former-lead");
    assert.equal(t.agents.get(r.successorId).labels.role, "lead");
  } finally { t.cleanup(); }
});

test("idea-3849: MCP handoff_lead and CLI `vs lead handoff` enforce self-handoff gate and forward --reason", async () => {
  // 1. CLI healthy lead refused without --reason; allowed with --reason
  {
    const t = setup({ callerRole: "lead", callerId: "rn-lead" });
    try {
      await assert.rejects(
        commandAgentVerb("lead", parseArgs(["handoff"]), () => t.ctx, () => {}),
        /compacts.*in place.*keep working/i,
      );
      await assert.rejects(
        commandAgentVerb("lead", parseArgs(["handoff", "--reason", "Context >111k at clean stopping point"]), () => t.ctx, () => {}),
        /context size.*do not qualify/i,
      );
      let out = "";
      await commandAgentVerb("lead", parseArgs(["handoff", "--reason", "wedged after rebase"]), () => t.ctx, (s) => { out += s; });
      const res = JSON.parse(out);
      assert.equal(res.id, "rn-succ-1");
      assert.equal(t.agents.get("rn-lead").labels.role, "former-lead");
    } finally { t.cleanup(); }
  }

  // 2. MCP allowed when VS asked (handoff-write-prompted) or latest compaction failed (vs.compact-outcome)
  for (const labels of [{ "handoff-write-prompted": "1" }, { "vs.compact-outcome": "still-over" }]) {
    const t = setup({ callerRole: "lead", callerId: "rn-lead" });
    try {
      Object.assign(t.agents.get("rn-lead").labels, labels);
      const r = await callTool(t.ctx, "handoff_lead", {});
      assert.equal(r.id, "rn-succ-1");
    } finally { t.cleanup(); }
  }

  // 3. MCP forwards unreadable state, then the server independently checks the caller.
  {
    const t = setup({ callerRole: "lead", callerId: "rn-lead" });
    try {
      const seenBodies = [];
      const origPerform = t.ctx.performHandoff;
      t.ctx.performHandoff = async (body) => {
        seenBodies.push(body);
        return origPerform(body);
      };
      const origWithBackend = t.ctx.withBackend;
      t.ctx.withBackend = (opts, fn) =>
        origWithBackend(opts, (b) => fn({ ...b, fetchAgent: async () => ({ agent: null }) }));
      await assert.rejects(callTool(t.ctx, "handoff_lead", {}), /self-handoff refused.*healthy/);
      assert.match(seenBodies[0]?.reason ?? "", /state-unreadable/);
    } finally { t.cleanup(); }
  }
});

test("idea-3852: agent caller is refused for every server-only trigger and for supplying usedTokens (and refusal is logged)", async () => {
  const t = overlord();
  try {
    t.agents.set("rn-worker-a", {
      id: "rn-worker-a", title: "rn-worker-a", provider: "claude", model: "claude-sonnet-5-5",
      cwd: t.dir, status: "idle", labels: { team: "site", lane: "other", role: "worker" },
    });
    const agentsForTest = [...t.agents.values()];
    const warned = [];
    const origWarn = console.warn;
    console.warn = (...args) => { warned.push(args.join(" ")); };
    try {
      const serverTriggers = ["auto", "auto-250", "hard-300", "capped", "turn-rotation", "failover", "owner", "unknown", "", "   ", "SELF"];
      for (const trigger of serverTriggers) {
        // Worker trying to force another lead's handoff via server-only trigger + forged usedTokens
        warned.length = 0;
        await assert.rejects(
          performLeadHandoffHttp({ trigger, agentId: "rn-lead-b", callerId: "rn-worker-a", usedTokens: 300_001, ...t.deps }, t.dir, { agentsForTest }),
          (e) => e.status === 403,
          `worker with trigger="${trigger}" + usedTokens must be 403`,
        );
        assert.ok(warned.some((w) => /lead-handoff: refused/.test(w)), `refusal for trigger="${trigger}" must be logged`);

        // Healthy lead trying to bypass self-handoff gate via server-only trigger (without usedTokens)
        warned.length = 0;
        await assert.rejects(
          performLeadHandoffHttp({ trigger, agentId: "rn-lead-b", callerId: "rn-lead-b", ...t.deps }, t.dir, { agentsForTest }),
          (e) => e.status === 403,
          `lead with trigger="${trigger}" must be 403`,
        );
        assert.ok(warned.some((w) => /lead-handoff: refused/.test(w)), `refusal for trigger="${trigger}" must be logged`);
      }

      // Non-string trigger is 400
      await assert.rejects(
        performLeadHandoffHttp({ trigger: ["self"], agentId: "rn-lead-b", callerId: "rn-lead-b", ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome }),
        (e) => e.status === 400 && /trigger must be a string/.test(e.message),
      );

      // Missing trigger from an agent caller is refused (403) and logged (idea-3870 stricter rule)
      warned.length = 0;
      await assert.rejects(
        performLeadHandoffHttp({ agentId: "rn-lead-b", callerId: "rn-lead-b", usedTokens: 300_001, ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome }),
        (e) => e.status === 403 && /missing trigger/i.test(e.message),
      );
      assert.ok(warned.some((w) => /lead-handoff: refused/.test(w)), "missing trigger refusal must be logged");

      // Badly formed callerId is refused (403) and logged
      for (const badCallerId of ["bad id!", "   ", "../evil"]) {
        warned.length = 0;
        await assert.rejects(
          performLeadHandoffHttp({ trigger: "self", agentId: "rn-lead-b", callerId: badCallerId, ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome }),
          (e) => e.status === 403 && /bad callerId/.test(e.message),
        );
        assert.ok(warned.some((w) => /bad callerId/.test(w)), "bad callerId refusal must be logged");
      }

      // Supplying usedTokens with any allowlisted trigger or action is refused (403) and logged
      for (const body of [
        { trigger: "self", reason: "wedged", agentId: "rn-lead-b", callerId: "rn-lead-b", usedTokens: 300_001 },
        { trigger: "buddy", agentId: "rn-lead-b", callerId: "rn-buddy", usedTokens: 300_001 },
        { trigger: "overlord", agentId: "rn-lead-b", callerId: "rn-hub-lead", usedTokens: 250_000 },
        { action: "retire", lane: "other", callerId: "rn-hub-lead", usedTokens: 100 },
        { action: "confirm", confirmSuccessorId: "rn-lead-b", callerId: "rn-lead-b", usedTokens: 0 },
      ]) {
        warned.length = 0;
        await assert.rejects(
          performLeadHandoffHttp({ ...body, ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome }),
          (e) => e.status === 403 && /usedTokens/.test(e.message),
          `agent supplying usedTokens (${JSON.stringify(body)}) must be 403`,
        );
        assert.ok(warned.some((w) => /usedTokens/.test(w)), "usedTokens refusal must be logged");
      }

      // In-process confirm caller mismatch is also refused (403) and logged
      warned.length = 0;
      await assert.rejects(
        performLeadHandoffHttp({ action: "confirm", confirmSuccessorId: "rn-lead-b", callerId: "rn-worker-a", ...t.deps }, t.dir, { agentsForTest, baseHome: t.vsHome }),
        (e) => e.status === 403 && /only the successor/.test(e.message),
      );
      assert.ok(warned.some((w) => /refused confirm/.test(w)), "confirm mismatch must be logged");

      // Nothing was spawned by any of the refused calls
      assert.equal(t.calls.createAgent.length, 0, "no successor may be created by refused agent calls");
    } finally {
      console.warn = origWarn;
    }
  } finally { t.cleanup(); }
});

test("idea-3861: refusal messages and warnings show at most 64 characters of trigger or successor on one line", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const input = "sample\n\u0000\u001b\u0085\u2028" + "x".repeat(200);
  const clipped = "sample" + "x".repeat(58);
  for (const [body, message, warning] of [
    [{ trigger: input }, `(got "${clipped}")`, `trigger="${clipped}"`],
    [{ action: "confirm", confirmSuccessorId: input }, `only the successor (${clipped})`, `target=${clipped}`],
  ]) {
    warn.mock.resetCalls();
    await assert.rejects(performLeadHandoffHttp({ ...body, callerId: "rn-worker-a", skipBackend: true }), (e) => {
      assert.equal(e.status, 403);
      assert.ok(e.message.includes(message), e.message);
      assert.equal(e.message.includes("x".repeat(59)), false);
      return true;
    });
    assert.ok(warn.mock.calls[0].arguments[0].endsWith(warning));
  }
});

test("idea-3861: a supplied non-string confirmSuccessorId is rejected before dispatch", async () => {
  for (const confirmSuccessorId of [null, false, 0, {}, ["rn-worker-a"]]) {
    for (const callerId of [undefined, "rn-worker-a"]) {
      await assert.rejects(
        performLeadHandoffHttp({ action: "confirm", confirmSuccessorId, callerId, skipBackend: true }),
        { status: 400, message: "lead-handoff: confirmSuccessorId must be a string" },
      );
    }
  }
});

test("idea-3852: legitimate callers still work (owner without callerId, Buddy, Overlord, lead self with reason, retire)", async () => {
  // 1. Owner call without callerId: auto trigger + usedTokens still reaches evaluateLead (hard-300)
  {
    const t = setup({});
    try {
      const res = await performLeadHandoffHttp({ trigger: "auto", agentId: "rn-lead", usedTokens: 300_001, ...t.deps }, t.dir, { baseHome: t.vsHome });
      assert.equal(res.stage, "hard-300");
      assert.equal(res.triggered, true);
      assert.equal(t.calls.createAgent.length, 1);
    } finally { t.cleanup(); }
  }
  // 2. Owner call without callerId: trigger=self still works
  {
    const t = setup({});
    try {
      const res = await performLeadHandoffHttp({ trigger: "self", agentId: "rn-lead", retireImmediately: true, ...t.deps }, t.dir, { baseHome: t.vsHome });
      assert.equal(res.successorId, "rn-succ-1");
      assert.equal(t.calls.createAgent.length, 1);
    } finally { t.cleanup(); }
  }
  // 3. Buddy caller with trigger=buddy
  {
    const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
    try {
      const res = await performLeadHandoffHttp({ trigger: "buddy", agentId: "rn-lead", callerId: "rn-buddy", retireImmediately: true, ...t.deps }, t.dir, { agentsForTest: [...t.agents.values()], baseHome: t.vsHome });
      assert.equal(res.successorId, "rn-succ-1");
    } finally { t.cleanup(); }
  }
  // 4. Overlord caller on another lane with trigger=overlord
  {
    const t = overlord();
    try {
      const res = await performLeadHandoffHttp({ trigger: "overlord", agentId: "rn-lead-b", callerId: "rn-hub-lead", retireImmediately: true, ...t.deps }, t.dir, { agentsForTest: [...t.agents.values()], baseHome: t.vsHome });
      assert.equal(res.successorId, "rn-succ-1");
    } finally { t.cleanup(); }
  }
  // 5. Lead self-handoff with non-empty reason
  {
    const t = setup({ callerRole: "lead", callerId: "rn-lead" });
    try {
      const res = await performLeadHandoffHttp({ trigger: "self", agentId: "rn-lead", callerId: "rn-lead", reason: "wedged on tool call", retireImmediately: true, ...t.deps }, t.dir, { agentsForTest: [...t.agents.values()], baseHome: t.vsHome });
      assert.equal(res.successorId, "rn-succ-1");
    } finally { t.cleanup(); }
  }
  // 6. Retire path from Buddy
  {
    const t = setup({ callerRole: "brainstorm", callerId: "rn-buddy" });
    try {
      const res = await performLeadHandoffHttp({ action: "retire", lane: "site-polish", callerId: "rn-buddy", ...t.deps }, t.dir, { agentsForTest: [...t.agents.values()], baseHome: t.vsHome });
      assert.equal(res.ok, true);
    } finally { t.cleanup(); }
  }
});
