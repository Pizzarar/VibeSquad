// idea-1592 Part 2 (docs/PLAN_INBOX_1206B.md, tierA-security): the Squad's live hub Buddy (RiffBot) may START the first Buddy of a
// Buddy-less lane in its own Squad, and nothing else. It never restarts or archives an existing Buddy; lane Buddies, other Squads,
// non-live hub Buddies and any non-first-start request stay refused at all three layers (auth helper, route, restart_buddy tool).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seedDefaultPack } from "../server/profiles.mjs";
import { authorizeBuddyRestartRequest, performBrainstormRestart, readBrainstormSummary } from "../server/brainstorm.mjs";
import { assertBuddyRestartAllowed } from "../server/buddy-restart-auth.mjs";
import { callTool, createContext, VS_TOOLS } from "../server/mcp/tools.mjs";
import { sanitizeBody } from "../server/vibesquad-api.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const TEAMS = [
  { id: "site", name: "example.dev", paths: ["example.dev"], lanes: [{ id: "site-polish", name: "Site Polish" }, { id: "other", name: "Other" }, { id: "fresh", name: "Fresh" }, { id: "site-hub", name: "Hub", hub: true }] },
  { id: "oth", name: "oth.dev", paths: ["oth.dev"], lanes: [{ id: "oth-main", name: "Oth Main" }, { id: "oth-hub", name: "Oth Hub", hub: true }] },
];

function setup({ callerId, callerRole = "brainstorm", lane = "site-hub", team = "site" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-hub-buddy-start-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: TEAMS }), "utf8");
  seedDefaultPack(profilesPath);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = vsHome;
  const agents = new Map();
  const add = (id, role, labels = {}, over = {}) => agents.set(id, { id, title: id, provider: "claude", model: "claude-opus-5-5", cwd: dir, status: "idle", createdAt: "2026-11-01T00:00:00.000Z", labels: { team: "site", lane: "site-polish", role, ...labels }, ...over });
  add("rn-hub-buddy", "brainstorm", { lane: "site-hub" }); // the Squad's hub Buddy (RiffBot)
  add("rn-hub-buddy-archived", "brainstorm", { lane: "site-hub" }, { archivedAt: "2026-11-02T00:00:00.000Z" });
  add("rn-hub-buddy-closed", "brainstorm", { lane: "site-hub" }, { status: "closed" });
  add("rn-hub-buddy-former", "former-brainstorm", { lane: "site-hub" });
  add("rn-buddy", "brainstorm"); // a feature-lane Buddy (site-polish)
  add("rn-buddy-b", "brainstorm", { lane: "other" });
  add("rn-oth-hub-buddy", "brainstorm", { team: "oth", lane: "oth-hub" });
  add("rn-lead", "lead", { ord: "3" });
  add("rn-hub-lead", "lead", { lane: "site-hub", ord: "1" });
  add("rn-worker", "worker", { profile: "Implement", "vs.parent": "rn-lead" }, { status: "running" });
  const calls = { createAgent: [], archive: [], refresh: [] };
  let n = 0;
  const backend = {
    async fetchAgents() { return { entries: [...agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } }; },
    async fetchAgent(id) { return { agent: agents.get(id) ?? null }; },
    async updateAgent(id, { name, labels }) { const a = agents.get(id); if (a) { a.labels = { ...a.labels, ...labels }; if (name) a.title = name; } },
    async archiveAgent(id) { calls.archive.push(id); const a = agents.get(id); if (a) a.archivedAt = new Date().toISOString(); },
    async refreshAgent(id) { calls.refresh.push(id); throw Object.assign(new Error("not resumable"), { status: 409 }); },
    async cancelAgent() {},
    async sendAgentPrompt() {},
    async createAgent(p) { calls.createAgent.push(p); const id = `rn-buddy-new-${++n}`; const a = { id, title: p.config?.title ?? id, status: "running", createdAt: new Date().toISOString(), cwd: dir, labels: { ...p.labels } }; agents.set(id, a); return a; },
  };
  const sent = [];
  const ctx = createContext({ ...verifiedIdentity({ agentId: callerId, team, lane, role: callerRole }, { backend, teams: TEAMS }), teams: TEAMS, withBackend: async (_o, fn) => fn(backend) });
  // Wire the tool to the real route function (in-process, fake backend), as the VS server would.
  ctx.restartBuddyRequest = (body) => { sent.push(body); return performBrainstormRestart({ ...body, agentClient: backend, baseHome: vsHome, profilesPath, backstopDelayMs: 0 }, dir); };
  const route = (body) => performBrainstormRestart({ ...body, agentClient: backend, baseHome: vsHome, profilesPath, backstopDelayMs: 0 }, dir);
  return { ctx, agents, backend, calls, sent, dir, route, cleanup() { if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome; rmSync(dir, { recursive: true, force: true }); } };
}

const rec = (id, role, lane, team = "site", over = {}) => ({ id, status: "idle", labels: { team, lane, role }, ...over });
const target = (lane, team = "site") => ({ labels: { team, lane } });
const is403 = (e) => e?.status === 403 && /forbidden/.test(e.message);
const startBody = (callerId, laneId = "fresh", extra = {}) => ({ agentId: "start-brainstorm", reason: "start-brainstorm", laneId, teamId: "site", callerId, ...extra });
const laneBuddies = (t, lane) => [...t.agents.values()].filter((a) => a.labels?.role === "brainstorm" && a.labels?.lane === lane && !a.archivedAt);

// ── Layer 1: assertBuddyRestartAllowed ──────────────────────────────────────────────────────────────────────────────────

test("auth: the live hub Buddy gets 'hub-buddy-start' for a same-Squad lane only with isFirstStart === true", () => {
  const hub = rec("rn-hub-buddy", "brainstorm", "site-hub");
  for (const lane of ["fresh", "other", "site-polish", "site-hub"]) {
    assert.equal(assertBuddyRestartAllowed(hub, target(lane), TEAMS, { isFirstStart: true }), "hub-buddy-start", lane);
  }
  // Anything but the literal `true` (default, omitted, truthy look-alikes) is a restart: lead-only.
  for (const opts of [undefined, {}, { isFirstStart: false }, { isFirstStart: "true" }, { isFirstStart: 1 }, null]) {
    assert.throws(() => assertBuddyRestartAllowed(hub, target("fresh"), TEAMS, opts), is403, JSON.stringify(opts));
  }
});

test("auth: the hub Buddy can't start a Buddy in another Squad, nor an unknown lane", () => {
  const hub = rec("rn-hub-buddy", "brainstorm", "site-hub");
  assert.throws(() => assertBuddyRestartAllowed(hub, target("oth-main", "oth"), TEAMS, { isFirstStart: true }), (e) => is403(e) && /another Squad/.test(e.message));
  assert.throws(() => assertBuddyRestartAllowed(hub, target("no-such-lane"), TEAMS, { isFirstStart: true }), (e) => is403(e) && /not in the team registry/.test(e.message));
  const othHub = rec("rn-oth-hub-buddy", "brainstorm", "oth-hub", "oth");
  assert.throws(() => assertBuddyRestartAllowed(othHub, target("fresh"), TEAMS, { isFirstStart: true }), (e) => is403(e) && /another Squad/.test(e.message));
});

test("auth: a feature-lane Buddy can't start a first Buddy on any lane (its own included)", () => {
  const buddy = rec("rn-buddy", "brainstorm", "site-polish");
  for (const lane of ["fresh", "other", "site-polish", "site-hub"]) {
    assert.throws(() => assertBuddyRestartAllowed(buddy, target(lane), TEAMS, { isFirstStart: true }), (e) => is403(e) && /hub Buddy/.test(e.message), lane);
  }
});

test("auth: a non-live hub Buddy (archived, closed, former-brainstorm) and a worker are refused", () => {
  for (const caller of [
    rec("a", "brainstorm", "site-hub", "site", { archivedAt: "2026-11-02T00:00:00.000Z" }),
    rec("b", "brainstorm", "site-hub", "site", { status: "closed" }),
    rec("c", "brainstorm", "site-hub", "site", { status: "lost" }),
    rec("d", "former-brainstorm", "site-hub"),
    rec("e", "worker", "site-hub"),
    null,
  ]) {
    assert.throws(() => assertBuddyRestartAllowed(caller, target("fresh"), TEAMS, { isFirstStart: true }), is403, caller?.id ?? "null");
  }
});

test("auth: leads keep exactly their old grants with or without isFirstStart", () => {
  const lead = rec("rn-lead", "lead", "site-polish");
  const hubLead = rec("rn-hub-lead", "lead", "site-hub");
  for (const opts of [undefined, { isFirstStart: true }]) {
    assert.equal(assertBuddyRestartAllowed(lead, target("site-polish"), TEAMS, opts), "lane-lead");
    assert.throws(() => assertBuddyRestartAllowed(lead, target("fresh"), TEAMS, opts), is403);
    assert.equal(assertBuddyRestartAllowed(hubLead, target("fresh"), TEAMS, opts), "overlord");
    assert.throws(() => assertBuddyRestartAllowed(hubLead, target("oth-main", "oth"), TEAMS, opts), is403);
  }
});

// ── Layer 2: the /__vibesquad/brainstorm-restart route (authorizeBuddyRestartRequest + performBrainstormRestart) ───────

test("route: the hub Buddy starts a Buddy-less lane's first Buddy (agentId and reason-only forms)", async () => {
  for (const body of [startBody("rn-hub-buddy"), { reason: "start-brainstorm", laneId: "fresh", teamId: "site", callerId: "rn-hub-buddy" }]) {
    const t = setup({ callerId: "rn-hub-buddy" });
    try {
      assert.equal(await authorizeBuddyRestartRequest({ ...body, agentClient: t.backend }, t.dir), "hub-buddy-start");
      const r = await t.route(body);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(t.calls.createAgent.length, 1);
      assert.equal(t.calls.createAgent[0].labels.role, "brainstorm");
      assert.equal(t.calls.createAgent[0].labels.lane, "fresh");
      assert.equal(t.calls.createAgent[0].labels.team, "site");
      assert.equal(t.calls.archive.length, 0);
      assert.equal(laneBuddies(t, "fresh").length, 1);
    } finally { t.cleanup(); }
  }
});

test("route: the hub Buddy's start on a lane with a live Buddy only reuses it (nothing archived or spawned)", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    const r = await t.route(startBody("rn-hub-buddy", "other"));
    assert.equal(r.reused, true);
    assert.equal(r.existingAgentId, "rn-buddy-b");
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.calls.archive.length, 0);
  } finally { t.cleanup(); }
});

test("route: the hub Buddy can't replace a lane's closed, non-resumable Buddy (a lead's start still does)", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    t.agents.get("rn-buddy-b").status = "closed";
    await assert.rejects(t.route(startBody("rn-hub-buddy", "other")), (e) => is403(e) && /already has a Buddy/.test(e.message));
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.calls.archive.length, 0);
    // Control: the Squad's Overlord may replace it (unchanged grant).
    const r = await t.route(startBody("rn-hub-lead", "other"));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("route: the hub Buddy can't restart an existing Buddy, even naming reason start-brainstorm or forceNew", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    for (const body of [
      { agentId: "rn-buddy-b", laneId: "other", teamId: "site", reason: "x", callerId: "rn-hub-buddy" },
      { agentId: "rn-buddy-b", laneId: "other", teamId: "site", reason: "start-brainstorm", callerId: "rn-hub-buddy" },
      { agentId: "rn-buddy-b", reason: "start-brainstorm", callerId: "rn-hub-buddy" },
      { agentId: "rn-buddy", laneId: "fresh", teamId: "site", reason: "start-brainstorm", callerId: "rn-hub-buddy" },
      { agentId: "rn-hub-buddy", reason: "start-brainstorm", laneId: "site-hub", callerId: "rn-hub-buddy" },
      startBody("rn-hub-buddy", "fresh", { forceNew: true }),
      startBody("rn-hub-buddy", "other", { forceNew: true }),
    ]) {
      await assert.rejects(t.route(body), is403, JSON.stringify(body));
    }
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.calls.archive.length, 0);
  } finally { t.cleanup(); }
});

test("route: the hub Buddy can't start a Buddy in another Squad or on a non-canonical/unknown lane", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    for (const extra of [{ laneId: "oth-main", teamId: "oth" }, { laneId: "oth-main" }, { laneId: "no-such-lane" }, { laneId: "" }]) {
      await assert.rejects(t.route({ ...startBody("rn-hub-buddy"), ...extra }), is403, JSON.stringify(extra));
    }
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
});

test("route: feature-lane Buddies, other Squads' hub Buddies and non-live hub Buddies can't start a first Buddy", async () => {
  for (const callerId of ["rn-buddy", "rn-buddy-b", "rn-oth-hub-buddy", "rn-hub-buddy-archived", "rn-hub-buddy-closed", "rn-hub-buddy-former", "rn-worker", "rn-missing"]) {
    const t = setup({ callerId });
    try {
      await assert.rejects(t.route(startBody(callerId)), is403, callerId);
      await assert.rejects(t.route({ reason: "start-brainstorm", laneId: "fresh", callerId }), is403, callerId);
      assert.equal(t.calls.createAgent.length, 0, callerId);
      assert.equal(t.calls.archive.length, 0, callerId);
    } finally { t.cleanup(); }
  }
});

test("route: a lead can't smuggle start semantics or another lane into a restart of its own Buddy", async () => {
  const t = setup({ callerId: "rn-lead", callerRole: "lead", lane: "site-polish" });
  try {
    for (const body of [
      { agentId: "rn-buddy", reason: "start-brainstorm", laneId: "site-polish", callerId: "rn-lead" },
      { agentId: "rn-buddy", reason: "x", laneId: "fresh", callerId: "rn-lead" },
      { agentId: "rn-buddy", reason: "x", laneId: "oth-main", callerId: "rn-lead" },
    ]) {
      await assert.rejects(t.route(body), is403, JSON.stringify(body));
    }
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.calls.archive.length, 0);
    // Its own lane named explicitly still restarts (unchanged).
    const r = await t.route({ agentId: "rn-buddy", reason: "x", laneId: "site-polish", teamId: "site", callerId: "rn-lead" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

// rn-dd268d1961e2 Medium: the "Buddy-less lane only" bound is decided on the lane's live roster (server-read), never on body fields.
// `http` models the /__vibesquad/brainstorm-restart handler: the body goes through sanitizeBody before the route sees it.
const http = (t, body) => t.route(sanitizeBody(body));

test("route (HTTP): the hub Buddy can't smuggle a topic to spawn a second Buddy on a lane that already has one", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    const brief = readBrainstormSummary("other", t.dir).path;
    mkdirSync(dirname(brief), { recursive: true });
    writeFileSync(brief, "# Other brief\n", "utf8");
    const before = readFileSync(brief, "utf8");
    for (const extra of [{ topic: "x" }, { topic: "X " }, { topic: "x", summaryUpdate: "pwned" }]) {
      await assert.rejects(http(t, startBody("rn-hub-buddy", "other", extra)), (e) => is403(e) && /hub Buddy/.test(e.message), JSON.stringify(extra));
    }
    assert.equal(t.calls.createAgent.length, 0);
    assert.equal(t.calls.archive.length, 0);
    assert.equal(readFileSync(brief, "utf8"), before, "the lane's brief is untouched");
    assert.deepEqual(laneBuddies(t, "other").map((a) => a.id), ["rn-buddy-b"]);
  } finally { t.cleanup(); }
});

test("route (HTTP): a hub Buddy start is refused on a lane whose only Buddy is a topic Buddy (live or closed): roster, not topic", async () => {
  for (const status of ["idle", "closed"]) {
    const t = setup({ callerId: "rn-hub-buddy" });
    try {
      t.agents.get("rn-buddy-b").labels.topic = "design";
      t.agents.get("rn-buddy-b").status = status;
      await assert.rejects(http(t, startBody("rn-hub-buddy", "other")), (e) => is403(e) && /already has a Buddy/.test(e.message), status);
      await assert.rejects(http(t, startBody("rn-hub-buddy", "other", { topic: "design" })), is403, status);
      assert.equal(t.calls.createAgent.length, 0, status);
      assert.equal(t.calls.archive.length, 0, status);
    } finally { t.cleanup(); }
  }
});

test("route (HTTP): the hub Buddy refuses topic/summaryUpdate even on a Buddy-less lane; a plain start still works", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    for (const extra of [{ topic: "x" }, { summaryUpdate: "brief" }]) {
      await assert.rejects(http(t, startBody("rn-hub-buddy", "fresh", extra)), is403, JSON.stringify(extra));
    }
    assert.equal(t.calls.createAgent.length, 0);
    const r = await http(t, startBody("rn-hub-buddy", "fresh"));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(t.calls.createAgent.length, 1);
  } finally { t.cleanup(); }
});

test("route (HTTP): leads and the owner keep topic starts on a lane that has a main Buddy (unchanged)", async () => {
  for (const callerId of ["rn-hub-lead", undefined]) {
    const t = setup({ callerId: callerId ?? "rn-hub-lead", callerRole: "lead", lane: "site-hub" });
    try {
      const r = await http(t, startBody(callerId, "other", { topic: "x" }));
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(t.calls.createAgent.length, 1, String(callerId));
      assert.equal(t.calls.createAgent[0].labels.topic, "x");
      assert.equal(t.agents.get("rn-buddy-b").archivedAt, undefined, "the main Buddy stays");
    } finally { t.cleanup(); }
  }
});

test("route (Low): concurrent first starts for one lane share one spawn whether or not they name teamId", async () => {
  for (const callerId of [undefined, "rn-hub-buddy"]) {
    const t = setup({ callerId: "rn-hub-buddy" });
    try {
      const withTeam = startBody(callerId, "fresh");
      const { teamId: _drop, ...noTeam } = withTeam;
      const [a, b] = await Promise.all([t.route(withTeam), t.route(noTeam)]);
      assert.equal(a.ok && b.ok, true, JSON.stringify([a, b]));
      assert.equal(t.calls.createAgent.length, 1, String(callerId));
      assert.equal(a.newAgentId, b.newAgentId);
    } finally { t.cleanup(); }
  }
});

// ── Layer 3: the restart_buddy MCP tool / `vs buddy restart` ────────────────────────────────────────────────────────────

test("tool: the restart_buddy description names the hub Buddy's first-start-only grant", () => {
  assert.match(VS_TOOLS.restart_buddy.description, /hub Buddy \(RiffBot\) may only start the first Buddy of a lane in its Squad that has none \(never restart one\)/);
});

test("tool: the hub Buddy starts a Buddy-less lane's first Buddy (trigger hub-buddy)", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    const r = await callTool(t.ctx, "restart_buddy", { lane: "fresh", reason: "owner confirmed spin-up" });
    assert.deepEqual(t.sent, [{ agentId: "start-brainstorm", reason: "start-brainstorm", laneId: "fresh", teamId: "site", callerId: "rn-hub-buddy" }]);
    assert.equal(r.started, true);
    assert.equal(r.trigger, "hub-buddy");
    assert.equal(r.lane, "fresh");
    assert.equal(r.team, "site");
    assert.equal(r.oldBuddyId, "");
    assert.equal(t.calls.createAgent.length, 1);
    assert.equal(r.id, laneBuddies(t, "fresh")[0]?.id);
    assert.equal(t.calls.archive.length, 0);
  } finally { t.cleanup(); }
});

test("tool: the hub Buddy can't restart an existing Buddy (any lane, its own hub lane included)", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    for (const args of [{ lane: "other" }, { lane: "site-polish" }, { lane: "site-hub" }, {}, { lane: "other", reason: "start-brainstorm" }]) {
      await assert.rejects(callTool(t.ctx, "restart_buddy", args), (e) => /a hub Buddy may only start a lane's first Buddy; restarting an existing Buddy requires the owner, the lane's lead, or the Squad's Overlord/.test(e.message), JSON.stringify(args));
    }
    assert.equal(t.sent.length, 0);
    assert.equal(t.calls.archive.length, 0);
    assert.equal(t.calls.createAgent.length, 0);
  } finally { t.cleanup(); }
});

test("tool: the hub Buddy can't reach another Squad's lane", async () => {
  const t = setup({ callerId: "rn-hub-buddy" });
  try {
    await assert.rejects(callTool(t.ctx, "restart_buddy", { lane: "oth-main" }), /another Squad|not in the team registry/);
    assert.equal(t.sent.length, 0);
  } finally { t.cleanup(); }
});

test("tool: feature-lane Buddies, other Squads' hub Buddies and non-live hub Buddies are refused before anything is sent", async () => {
  for (const [callerId, lane, team] of [
    ["rn-buddy", "site-polish", "site"],
    ["rn-buddy", "site-hub", "site"], // env/identity claims the hub lane; the runner record (site-polish) decides
    ["rn-oth-hub-buddy", "oth-hub", "oth"],
    ["rn-hub-buddy-archived", "site-hub", "site"],
    ["rn-hub-buddy-closed", "site-hub", "site"],
    ["rn-hub-buddy-former", "site-hub", "site"],
    ["rn-worker", "site-hub", "site"],
  ]) {
    const t = setup({ callerId, lane, team });
    try {
      await assert.rejects(callTool(t.ctx, "restart_buddy", { lane: "fresh" }), callerId === "rn-hub-buddy-former" ? /unrecognized callers/ : /is not a live lead|another Squad/, `${callerId}@${lane}`);
      assert.equal(t.sent.length, 0, callerId);
      assert.equal(t.calls.createAgent.length, 0, callerId);
    } finally { t.cleanup(); }
  }
});

test("tool: leads keep their triggers and restarts (no hub-buddy trigger for a lead)", async () => {
  const t = setup({ callerId: "rn-hub-lead", callerRole: "lead", lane: "site-hub" });
  try {
    const started = await callTool(t.ctx, "restart_buddy", { lane: "fresh" });
    assert.equal(started.trigger, "overlord");
    assert.equal(started.started, true);
    const restarted = await callTool(t.ctx, "restart_buddy", { lane: "other" });
    assert.equal(restarted.trigger, "overlord");
    assert.equal(restarted.oldBuddyId, "rn-buddy-b");
  } finally { t.cleanup(); }
});

test("route: an agent cannot reopen a Buddy in Sleep, while the same lane starts after moving out", async () => {
  const t = setup();
  const parked = TEAMS.map(team => team.id === "site" ? { ...team, folder: "Sleep" } : team);
  const teamsFile = join(t.dir, "teams.json");
  try {
    t.agents.get("rn-buddy-b").status = "closed";
    writeFileSync(teamsFile, JSON.stringify({ teams: parked }));
    await assert.rejects(t.route(startBody("rn-hub-buddy", "other")), { code: "TEAM_ASLEEP" });
    assert.deepEqual(t.calls.refresh, []);
    assert.deepEqual(t.calls.createAgent, []);
    writeFileSync(teamsFile, JSON.stringify({ teams: TEAMS }));
    const result = await t.route(startBody("rn-hub-buddy", "fresh"));
    assert.equal(result.ok, true);
    assert.equal(t.calls.createAgent.length, 1);
  } finally {
    t.cleanup();
  }
});
