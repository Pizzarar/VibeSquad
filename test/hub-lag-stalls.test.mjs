// Regression tests pinning work-count reductions from hub-lag-stalls:
// 1. RunnerBackend roster cache (invalidated by writeSeq / remote write / SSE roster event),
//    per-record toAgent memoization, and progressFor skipping non-starting/non-queued agents.
// 2. Runner.statusAllAsync({ includeArchived: false }) skips clean archived agents.
// 3. identity.mjs registry index matches linear lookup semantics including mutations.
// 4. autoDrainVerdicts / restart-request / drainedFeedbackGate avoid full archived roster scans.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { Runner } from "../runner/runner.mjs";
import { findLaneInRegistry, findTeamInRegistry, resolveLaneQuery } from "../server/identity.mjs";
import { buildHolderIndex, holderLeads, laneHolders } from "../server/restart-coord.mjs";
import { autoDrainVerdicts, createRestartRequest, createRestartRequestLoop } from "../server/restart-request.mjs";
import { drainedFeedbackGate } from "../server/vibesquad-api.mjs";

const makeRec = (id, overrides = {}) => ({
  id,
  provider: "claude",
  model: "claude-sonnet-5-5",
  cwd: "/tmp/work",
  status: "parked",
  lastSeq: 10,
  createdAt: 1700000000000,
  updatedAt: 1700000001000,
  meta: { title: `Agent ${id}`, labels: { team: "sq", lane: "core", role: "worker" } },
  ...overrides,
});

test("RunnerBackend: sequential roster reads reuse cache while live stream invalidates, and reset on write/SSE event", async () => {
  let rosterCalls = 0;
  let seq = 1;
  let agents = [makeRec("rn-1"), makeRec("rn-2")];
  const rc = {
    home: os.tmpdir(),
    writeSeq: 0,
    runnerWriteSeq: async () => ({ boot: "b1", seq }),
    request: async (method, route) => {
      if (method === "GET" && route.startsWith("/agents?full=1")) {
        rosterCalls++;
        return { agents: agents.map((r) => ({ ...r })), writeSeq: { boot: "b1", seq } };
      }
      if (method === "GET" && route.startsWith("/agents/rn-")) {
        const id = route.split("/")[2];
        return agents.find((a) => a.id === id);
      }
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", whosHere: () => {}, hooks: false });
  backend.live.stream = { close() {} };

  const a1 = await backend.listAgents();
  const a2 = await backend.listAgents();
  const a3 = await backend.listAgents();
  assert.equal(a1.length, 2);
  assert.equal(a2.length, 2);
  assert.equal(a3.length, 2);
  assert.equal(rosterCalls, 1, "three sequential reads with no write or roster event fetch once");

  // Local write invalidates cache.
  rc.writeSeq += 1;
  await backend.listAgents();
  assert.equal(rosterCalls, 2, "local writeSeq bump invalidates cache");

  // Remote write (runnerWriteSeq) invalidates cache.
  seq += 1;
  await backend.listAgents();
  assert.equal(rosterCalls, 3, "runner writeSeq bump invalidates cache");

  // SSE roster event invalidates cache.
  agents = [...agents, makeRec("rn-3")];
  await backend.handleLogEvent({ id: "rn-3", event: { seq: 11, type: "created", ts: 1700000002000 } });
  const a4 = await backend.listAgents();
  assert.equal(rosterCalls, 4, "SSE roster event invalidates cache");
  assert.equal(a4.length, 3);
});

test("RunnerBackend: _entryFor memoizes unchanged records and re-maps only changed records; progressFor skips parked/idle", async () => {
  let records = [
    makeRec("rn-1", { status: "parked", lastSeq: 5 }),
    makeRec("rn-2", { status: "idle", lastSeq: 8 }),
    makeRec("rn-3", { status: "starting", lastSeq: 2 }),
  ];
  let progressCalls = [];
  const rc = {
    home: os.tmpdir(),
    writeSeq: 0,
    request: async () => ({ agents: records.map((r) => ({ ...r, meta: { ...r.meta } })), writeSeq: { boot: "b1", seq: 1 } }),
  };
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "", whosHere: () => {}, hooks: false });
  const origProgress = backend.progressFor.bind(backend);
  backend.progressFor = (r, opts) => { progressCalls.push(r.id); return origProgress(r, opts); };

  const r1 = await backend.fetchAgents();
  assert.deepEqual(progressCalls, ["rn-3"], "progressFor runs only for starting/queued");
  const entry1 = r1.entries[0];
  const entry2 = r1.entries[1];

  // Mutate only rn-2's lastSeq + status; rn-1 must reuse exact memoized entry object.
  records = [
    makeRec("rn-1", { status: "parked", lastSeq: 5 }),
    makeRec("rn-2", { status: "running", lastSeq: 9 }),
    makeRec("rn-3", { status: "starting", lastSeq: 2 }),
  ];
  progressCalls = [];
  const r2 = await backend.fetchAgents();
  assert.strictEqual(r2.entries[0], entry1, "unchanged record reuses memoized entry");
  assert.notStrictEqual(r2.entries[1], entry2, "changed record is re-mapped");
  assert.equal(r2.entries[1].agent.status, "running");
  assert.deepEqual(progressCalls, ["rn-3"]);
});

test("Runner.statusAllAsync({ includeArchived: false }) skips clean archived records", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vs-lag-runner-"));
  const dir = path.join(tmp, "agents");
  fs.mkdirSync(dir, { recursive: true });
  try {
    const fakeAdapter = {
      canPark: true,
      start: () => ({ pid: 1, ready: Promise.resolve(), send() {}, cancel() {}, kill() {} }),
    };
    const runner = new Runner({ dir, adapters: { claude: fakeAdapter } });
    const liveId = runner.create({ provider: "claude", cwd: tmp, meta: { title: "live" } });
    const archIds = [];
    for (let i = 0; i < 5; i++) {
      const id = runner.create({ provider: "claude", cwd: tmp, meta: { title: `arch-${i}` } });
      runner.archive(id);
      archIds.push(id);
    }

    // Warm the folds and directory watcher.
    const full = await runner.statusAllAsync(50);
    assert.equal(full.ids.length, 6);
    assert.equal(full.agents.length, 6);

    let statusCalls = 0;
    const origStatus = runner.status.bind(runner);
    runner.status = (id, opts) => { statusCalls++; return origStatus(id, opts); };

    const live = await runner.statusAllAsync(50, { includeArchived: false });
    assert.equal(live.ids.length, 6, "ids remains complete");
    assert.deepEqual(live.agents.map((a) => a.id), [liveId], "only non-archived agents returned");
    assert.equal(statusCalls, 1, "clean archived records are skipped without calling status()");

    // Unarchiving an agent makes it appear immediately on the next live scan.
    runner.unarchive(archIds[0]);
    const after = await runner.statusAllAsync(50, { includeArchived: false });
    assert.ok(after.agents.some((a) => a.id === archIds[0]), "unarchived agent shows up immediately");
    runner.shutdown?.();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("identity registry index matches lookup semantics including aliases, removed lanes, preferTeamId, and mutations", () => {
  const teams = [
    {
      id: "alpha",
      name: "Alpha Team",
      lanes: [
        { id: "rel-old", name: "Release Old", state: "removed", code: "Rel", aliases: ["shared"] },
        { id: "release-desk", name: "Release Desk", code: "Rele", aliases: ["shared"] },
      ],
    },
    {
      id: "beta",
      name: "Beta Team",
      lanes: [
        { id: "core", name: "Core Lane", code: "Cor" },
      ],
    },
  ];
  // Live lane beats removed lane on shared alias.
  assert.equal(findLaneInRegistry("shared", teams, "alpha").lane.id, "release-desk");
  assert.equal(findLaneInRegistry("Rel", teams, "alpha").lane.id, "release-desk");
  assert.equal(resolveLaneQuery("rel-old", teams, "alpha").stale, true);
  assert.equal(findTeamInRegistry("Alpha Team", teams).id, "alpha");
  assert.equal(findTeamInRegistry("beta", teams).id, "beta");

  // Mutating team/lane arrays invalidates cached index via length check.
  teams.push({ id: "gamma", name: "Gamma", lanes: [{ id: "new-lane", name: "New Lane" }] });
  assert.equal(findTeamInRegistry("gamma", teams).id, "gamma");
  assert.equal(findLaneInRegistry("new-lane", teams).lane.id, "new-lane");
  teams[1].lanes.push({ id: "added", name: "Added Lane" });
  assert.equal(findLaneInRegistry("added", teams, "beta").lane.id, "added");
});

test("holderLeads, laneHolders, autoDrainVerdicts return exact answers with indexed single pass", () => {
  const teams = [
    { id: "sq", name: "Sq", lanes: [{ id: "l1", name: "Lane 1" }, { id: "l2", name: "Lane 2" }] },
  ];
  const lead1 = { id: "rn-lead1", status: "idle", labels: { team: "sq", lane: "l1", role: "lead" } };
  const lead2 = { id: "rn-lead2", status: "idle", labels: { team: "sq", lane: "l2", role: "lead" } };
  const w1 = { id: "rn-w1", status: "idle", labels: { team: "sq", lane: "l1", role: "worker", "vs.parent": "rn-lead1" } };
  const archW = { id: "rn-arch", status: "closed", archivedAt: "2026-12-24T00:00:00.000Z", labels: { team: "sq", lane: "l1", role: "worker" } };
  const noise = Array.from({ length: 200 }, (_, i) => ({
    id: `rn-old-${i}`,
    status: "closed",
    archivedAt: "2026-12-24T00:00:00.000Z",
    labels: { team: "sq", lane: "l1", role: "worker" },
  }));
  const agents = [lead1, lead2, w1, archW, ...noise];
  const idx = buildHolderIndex(agents, teams);
  const hl = holderLeads(["rn-w1", "rn-arch"], agents, teams, idx);
  assert.deepEqual(hl.leads.map((l) => l.leadId), ["rn-lead1"]);
  assert.deepEqual(hl.gone.map((g) => g.agentId), ["rn-arch"]);

  const held = { ids: ["rn-w1", "rn-arch"], work: { "rn-w1": [{ pid: 100, cmd: "npm test" }], "rn-arch": [{ pid: 101, cmd: "sleep 1" }] } };
  const verdicts = autoDrainVerdicts(
    [{ leadId: "rn-lead1", team: "sq", lane: "l1" }, { leadId: "rn-lead2", team: "sq", lane: "l2" }],
    held,
    agents,
    teams,
  );
  assert.deepEqual(verdicts, {
    "rn-lead1": { ok: false, ids: ["rn-w1"], unprobedOnly: false },
    "rn-lead2": { ok: true },
  });
  assert.deepEqual(laneHolders("rn-lead1", { held, agents, teams, _index: idx }), { ids: ["rn-w1"] });
});

test("restart-request and drainedFeedbackGate fetch only missing held ids instead of full archived roster", async () => {
  const teams = [{ id: "sq", name: "Sq", lanes: [{ id: "art", name: "Art" }] }];
  const lead = { id: "rn-lead", status: "idle", labels: { team: "sq", lane: "art", role: "lead" } };
  const archHolder = { id: "rn-arch", status: "closed", archivedAt: "2026-12-24T00:00:00.000Z", labels: { team: "sq", lane: "art", role: "worker" } };

  // 1. drainedFeedbackGate
  let archivedListCalls = 0;
  let fetchAgentCalls = [];
  const backend = {
    rc: { request: async () => ({ heldAgents: ["rn-arch"], heldWork: { "rn-arch": [{ pid: 123, cmd: "node x" }] } }) },
    listAgents: async (opts) => {
      if (opts?.filter?.includeArchived) { archivedListCalls++; return [lead, archHolder]; }
      return [lead];
    },
    fetchAgent: async (id) => { fetchAgentCalls.push(id); return { agent: archHolder }; },
  };
  await drainedFeedbackGate({ id: "rn-lead", role: "lead", team: "sq", lane: "art" }, "metric", "restart-feedback: drained restart abc", backend, teams);
  assert.equal(archivedListCalls, 0, "drainedFeedbackGate must not pull full archived roster when fetchAgent is available");
  assert.deepEqual(fetchAgentCalls, ["rn-arch"]);

  // 2. restart-request loop
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-lag-rr-"));
  try {
    const t0 = Date.now();
    createRestartRequest(home, { tip: "abc1234", requestedBy: "rn-lead", team: "sq", lane: "art", needs: "server-restart", now: t0 });
    let rrArchivedCalls = 0;
    let rrByIds = [];
    const loop = createRestartRequestLoop({
      home,
      rootDir: home,
      env: { ...process.env, VIBESQUAD_TEST_LOCK_DIR: home },
      teams: () => teams,
      asleepTeams: () => new Set(),
      pauseRegistry: () => ({ teams }),
      now: () => t0,
      listAgents: async () => [lead],
      listAgentsWithArchived: async () => { rrArchivedCalls++; return [lead, archHolder]; },
      getAgentsByIds: async (ids) => { rrByIds.push(...ids); return [archHolder]; },
      heldList: async () => ({ ids: ["rn-arch"], work: { "rn-arch": [{ pid: 456, cmd: "node y" }] } }),
      runVs: async () => ({ ok: true }),
      fire: async () => ({ ok: true }),
    });
    await loop.tick();
    assert.equal(rrArchivedCalls, 0, "restart-request loop must not pull full archived roster when getAgentsByIds is available");
    assert.deepEqual(rrByIds, ["rn-arch"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
