// Integration tests for rn-ccd7dde975f0:
// Real agent-duties hook entrypoints (live log scan, worker sweep normal & silent done,
// agent.archived, agent.turn_ended, agent.abandoned, reconcileSpecialistTeams) must wire
// strict runner snapshot lookup (`snapStrict`) into `recordChatDelegationOutcome` so M3
// `checkActiveDoneMembersForClosure` actually runs in production.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  addSpecialistMember,
  getSpecialistTeam,
  recordChatDelegationSpawn,
} from "../server/specialist-teams.mjs";

const PROJECT = "demo";
const HOUR_MS = 60 * 60_000;

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function readJsonl(filePath) {
  return readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function setupHookSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-live-closure-guard-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  const briefRoot = join(sandbox, "briefs");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(briefRoot, { recursive: true });

  const repoDir = join(sandbox, "repo");
  const wtClean = join(sandbox, "wt-clean");
  runGit(sandbox, "init", "-q", "-b", "main", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-clean", wtClean, "main");

  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  writeFileSync(
    teamsFile,
    JSON.stringify({
      teams: [{ id: PROJECT, name: "Demo", controller: "one-chat", paths: [repoDir], lanes: [] }],
    }, null, 2) + "\n",
    "utf8",
  );
  writeFileSync(
    profilesFile,
    JSON.stringify({
      profiles: [{ id: "implement", name: "Implement", roleKey: "implement", provider: "claude", model: "claude-sonnet-4-6" }],
    }),
    "utf8",
  );

  const prevEnv = {
    VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
    VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
  };
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesFile;
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const agents = new Map();
  const refreshOverrides = new Map();
  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000010",
    title: "Demo Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: PROJECT, lane: PROJECT },
  };
  agents.set(leadRec.id, leadRec);

  const makePaseo = () => ({
    agents: {
      list: async ({ filter } = {}) => ({
        entries: [...agents.values()]
          .filter((a) => filter?.includeArchived || !a.archivedAt)
          .map((agent) => ({ agent: { ...agent, labels: { ...(agent.labels ?? {}) } } })),
      }),
      ref: (id) => ({
        get: async () => agents.get(id) ?? null,
        snapshot: async () => agents.get(id) ?? null,
        refresh: async () => {
          if (refreshOverrides.has(id)) {
            const ov = refreshOverrides.get(id);
            if (typeof ov === "function") return await ov(id);
            throw ov;
          }
          const a = agents.get(id);
          return a ? { agent: { ...a, labels: { ...(a.labels ?? {}) } } } : null;
        },
        send: async () => ({ delivered: true }),
        timeline: {
          refetch: async () => ({ entries: [] }),
        },
      }),
    },
  });

  const makeHooks = (extraDeps = {}) => {
    const onHandlers = new Map();
    const paseo = makePaseo();
    const archivedIds = [];
    const emit = async (event, payload) => {
      for (const fn of onHandlers.get(event) ?? []) {
        await fn(payload, { paseo });
      }
    };
    const stop = createPlugin({
      startWatcher: false,
      doneSweepOnStart: false,
      briefRoot,
      debounceMs: 5,
      setLabels: async (id, nextLabels) => {
        const a = agents.get(id);
        if (a) a.labels = { ...(a.labels ?? {}), ...nextLabels };
      },
      archiveAgent: async (id) => {
        archivedIds.push(id);
        const a = agents.get(id);
        if (a) {
          a.archivedAt = new Date().toISOString();
          a.status = "closed";
        }
        await emit("agent.archived", { agentId: id, agent: a });
      },
      ...extraDeps,
    })({
      before: () => () => {},
      on: (name, fn) => {
        const list = onHandlers.get(name) ?? [];
        list.push(fn);
        onHandlers.set(name, list);
        return () => {
          const cur = onHandlers.get(name) ?? [];
          onHandlers.set(name, cur.filter((x) => x !== fn));
        };
      },
    });
    stop.setPaseo(paseo);
    return {
      stop,
      paseo,
      archivedIds,
      emit,
      sweepDoneWorkersReport: (opts) => stop.sweepDoneWorkersReport(opts),
      reconcileSpecialistTeams: () => stop.reconcileSpecialistTeams(),
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
    };
  };

  return { homeDir, wtClean, logFile, agents, refreshOverrides, makeHooks };
}

function makeWorker(id, cwd, teamId, overrides = {}) {
  return {
    id,
    title: `Worker ${id}`,
    status: "idle",
    cwd,
    archivedAt: null,
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: {
      role: "worker",
      team: PROJECT,
      lane: PROJECT,
      profile: "Implement",
      specialistTeam: teamId,
    },
    ...overrides,
  };
}

async function createTwoMemberTeam(homeDir, scope, agentA, agentB, tStart) {
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: agentA, profile: "Implement", title: "Worker A" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;
  await addSpecialistMember(
    scope,
    teamId,
    { role: "reviewer", profile: "Implement", title: "Worker B", agentId: agentB },
    { homeDir, now: () => tStart },
  );
  return teamId;
}

test("rn-ccd7dde975f0 live hook: A done (T1) -> reworked (T2) -> B live [done] (T3) holds team open, retains A FAIL (T4), closes on A rework PASS (T5)", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:05:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T4 = "2027-01-01T01:08:00.000Z";
  const T5 = "2027-01-01T01:10:00.000Z";

  const agentA = "rn-live-rework-a1";
  const agentB = "rn-live-rework-b1";
  const teamId = await createTwoMemberTeam(homeDir, scope, agentA, agentB, Date.parse(T0));

  agents.set(agentA, makeWorker(agentA, wtClean, teamId, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(agentB, makeWorker(agentB, wtClean, teamId, { status: "running", createdAt: T0, updatedAt: T0, lastPromptAt: T0 }));

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  // 1. A reports live [done] at T1.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: agentA, lane: PROJECT, type: "done", text: "PASS: A initial pass", refs: [agentA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterA1 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterA1?.state, "open");
  assert.equal(afterA1?.members.find((m) => m.agentId === agentA)?.status, "done");

  // 2. A is sent back for rework at T2 > T1.
  agents.get(agentA).lastPromptAt = T2;
  agents.get(agentA).status = "idle";
  agents.get(agentB).status = "idle";
  agents.get(agentB).updatedAt = T3;

  // 3. B finishes via live [done] at T3. Team MUST NOT close because A is in rework.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: agentB, lane: PROJECT, type: "done", text: "PASS: B done at T3", refs: [agentB] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterB = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterB?.state, "open", "live [done] on B must hold team open while A has fresh rework (T2 > T1)");
  assert.equal(afterB?.members.find((m) => m.agentId === agentB)?.status, "done");
  assert.equal(hooks.archivedIds.includes(agentA), false, "reworked A must not be archived");
  const silentCloseLogs = readJsonl(logFile).filter((e) => e.agent === "plugin" && e.type === "done" && e.silent === true);
  assert.equal(silentCloseLogs.length, 0, "no team close history log may be emitted while rework blocks closure");

  // 4. A later fails at T4 via live [done] FAIL. Must be retained!
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T4, agent: agentA, lane: PROJECT, type: "done", text: "FAIL: A rework found regression", refs: [agentA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterAFail = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterAFail?.state, "open", "team stays open on A rework failure");
  assert.equal(afterAFail?.members.find((m) => m.agentId === agentA)?.status, "failed", "A later failure must be retained");
  assert.equal(afterAFail?.members.find((m) => m.agentId === agentA)?.completedAt, T4);

  // 5. A completes rework cleanly at T5 via live [done] PASS -> team closes cleanly.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T5, agent: agentA, lane: PROJECT, type: "done", text: "PASS: A rework fixed", refs: [agentA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterA2 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterA2?.state, "closed", "legitimate terminal team closes after A rework completes");
  assert.equal(afterA2?.outcome, "completed");
});

test("rn-ccd7dde975f0 sweep normal & silent [done]: A done (T1) -> reworked (T2) -> B finishes via sweep (T3) holds team open and retains A FAIL (T4)", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:05:00.000Z";
  const T2 = "2027-01-01T02:10:00.000Z";
  const T3 = "2027-01-01T02:15:00.000Z";
  const T4 = "2027-01-01T02:20:00.000Z";
  const sweepNow = Date.parse(T3) + HOUR_MS;

  // Case 1: Dropped normal [done] settled by recordSpecialistSweepDone.
  const agentA = "rn-sweep-norm-a1";
  const agentB = "rn-sweep-norm-b1";
  const teamNorm = await createTwoMemberTeam(homeDir, scope, agentA, agentB, Date.parse(T0));

  agents.set(agentA, makeWorker(agentA, wtClean, teamNorm, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(agentB, makeWorker(agentB, wtClean, teamNorm, {
    status: "idle",
    createdAt: T0,
    updatedAt: T3,
    promptLogUnavailable: true, // causes live noteWorkerDone to drop B's normal [done]
  }));

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  // A completes at T1 live; B's normal [done] at T3 is dropped while promptLogUnavailable: true.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: agentA, lane: PROJECT, type: "done", text: "PASS: A done", refs: [agentA] }) + "\n" +
    JSON.stringify({ ts: T3, agent: agentB, lane: PROJECT, type: "done", text: "PASS: B dropped normal done", refs: [agentB] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, teamNorm, { homeDir })?.members.find((m) => m.agentId === agentA)?.status, "done");
  assert.equal(getSpecialistTeam(scope, teamNorm, { homeDir })?.members.find((m) => m.agentId === agentB)?.status, "running");

  // A is sent back for rework at T2; B's prompt log recovers before sweep.
  agents.get(agentA).lastPromptAt = T2;
  agents.get(agentA).status = "running";
  delete agents.get(agentB).promptLogUnavailable;
  agents.get(agentB).lastPromptAt = T0;

  // Sweep settles B's dropped normal [done], but MUST hold teamNorm open because A is in rework.
  await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  const afterSweepNorm = getSpecialistTeam(scope, teamNorm, { homeDir });
  assert.equal(afterSweepNorm?.state, "open", "sweep normal [done] must hold team open while A is in rework");
  assert.equal(afterSweepNorm?.members.find((m) => m.agentId === agentB)?.status, "done");
  assert.equal(hooks.archivedIds.includes(agentA), false, "reworked A must not be archived by sweep");

  // A later fails via agent.turn_ended -> retained!
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(agentA),
    turnId: "turn-a-fail",
    outcome: { kind: "failed", error: { message: "rework build failed" }, endedAt: T4 },
  });
  await hooks.flushSpecialists();

  const afterAFailNorm = getSpecialistTeam(scope, teamNorm, { homeDir });
  assert.equal(afterAFailNorm?.state, "open");
  assert.equal(afterAFailNorm?.members.find((m) => m.agentId === agentA)?.status, "failed", "A failure after sweep must be retained");
  assert.equal(afterAFailNorm?.members.find((m) => m.agentId === agentA)?.completedAt, T4);

  // Case 2: Silent [done] settled by recordSpecialistSilentDone.
  const agentC = "rn-sweep-sil-c1";
  const agentD = "rn-sweep-sil-d1";
  const teamSil = await createTwoMemberTeam(homeDir, scope, agentC, agentD, Date.parse(T0));

  agents.set(agentC, makeWorker(agentC, wtClean, teamSil, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(agentD, makeWorker(agentD, wtClean, teamSil, { status: "idle", createdAt: T0, updatedAt: T3, lastPromptAt: T0 }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: agentC, lane: PROJECT, type: "done", text: "PASS: C done", refs: [agentC] }) + "\n" +
    JSON.stringify({ ts: T3, agent: agentD, lane: PROJECT, type: "done", silent: true, text: "PASS: D silent done", refs: [agentD] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  // C is reworked at T2 while D has only a silent [done] (not settled by live scan).
  agents.get(agentC).lastPromptAt = T2;
  agents.get(agentC).status = "idle";

  await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  const afterSweepSil = getSpecialistTeam(scope, teamSil, { homeDir });
  assert.equal(afterSweepSil?.state, "open", "sweep silent [done] must hold team open while C is in rework");
  assert.equal(afterSweepSil?.members.find((m) => m.agentId === agentD)?.status, "done");
});

test("rn-ccd7dde975f0 unknown lookup defers across live, sweep, archived, and abandoned; recovered & genuinely absent terminal teams close", async (t) => {
  const { homeDir, wtClean, logFile, agents, refreshOverrides, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T03:00:00.000Z";
  const T1 = "2027-01-01T03:05:00.000Z";
  const T2 = "2027-01-01T03:10:00.000Z";
  const T3 = "2027-01-01T03:15:00.000Z";
  const sweepNow = Date.parse(T3) + HOUR_MS;

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  // 1. Live unknown lookup defers -> clears -> reconcile closes cleanly.
  const aLive = "rn-unk-live-a1";
  const bLive = "rn-unk-live-b1";
  const teamLive = await createTwoMemberTeam(homeDir, scope, aLive, bLive, Date.parse(T0));
  agents.set(aLive, makeWorker(aLive, wtClean, teamLive, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(bLive, makeWorker(bLive, wtClean, teamLive, { status: "idle", createdAt: T0, updatedAt: T3, lastPromptAt: T0 }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: aLive, lane: PROJECT, type: "done", text: "PASS: A done", refs: [aLive] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  refreshOverrides.set(aLive, new Error("503 runner unavailable"));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: bLive, lane: PROJECT, type: "done", text: "PASS: B done", refs: [bLive] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, teamLive, { homeDir })?.state, "open", "transient 503 on A must defer live closure");

  // Lookup recovers -> reconcile closes legitimate terminal team.
  refreshOverrides.delete(aLive);
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamLive, { homeDir })?.state, "closed", "recovered legitimate terminal team must close");
  assert.equal(getSpecialistTeam(scope, teamLive, { homeDir })?.outcome, "completed");

  // 2. Sweep unknown lookup defers even when roster.list() still has A (must use fresh snapStrict, not cached roster).
  const aSweep = "rn-unk-sweep-a1";
  const bSweep = "rn-unk-sweep-b1";
  const teamSweep = await createTwoMemberTeam(homeDir, scope, aSweep, bSweep, Date.parse(T0));
  agents.set(aSweep, makeWorker(aSweep, wtClean, teamSweep, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(bSweep, makeWorker(bSweep, wtClean, teamSweep, { status: "idle", createdAt: T0, updatedAt: T3, promptLogUnavailable: true }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: aSweep, lane: PROJECT, type: "done", text: "PASS: A sweep done", refs: [aSweep] }) + "\n" +
    JSON.stringify({ ts: T3, agent: bSweep, lane: PROJECT, type: "done", text: "PASS: B sweep dropped done", refs: [bSweep] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  delete agents.get(bSweep).promptLogUnavailable;
  agents.get(bSweep).lastPromptAt = T0;
  refreshOverrides.set(aSweep, new Error("ETIMEDOUT runner lookup"));

  await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamSweep, { homeDir })?.state, "open", "transient lookup error on A must defer sweep closure");

  refreshOverrides.delete(aSweep);
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamSweep, { homeDir })?.state, "closed", "recovered sweep team closes on reconcile");
  assert.equal(getSpecialistTeam(scope, teamSweep, { homeDir })?.outcome, "completed");

  // 3. agent.archived and agent.abandoned on B while A is in rework must NOT close the team.
  const aArch = "rn-arch-rework-a1";
  const bArch = "rn-arch-rework-b1";
  const teamArch = await createTwoMemberTeam(homeDir, scope, aArch, bArch, Date.parse(T0));
  agents.set(aArch, makeWorker(aArch, wtClean, teamArch, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(bArch, makeWorker(bArch, wtClean, teamArch, { status: "idle", createdAt: T0, updatedAt: T0, lastPromptAt: T0 }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: aArch, lane: PROJECT, type: "done", text: "PASS: A arch done", refs: [aArch] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  agents.get(aArch).lastPromptAt = T2;
  agents.get(bArch).archivedAt = T3;
  agents.get(bArch).status = "closed";
  await hooks.emit("agent.archived", { agentId: bArch, agent: agents.get(bArch) });
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamArch, { homeDir })?.state, "open", "agent.archived on B must hold team open while A is in rework");

  const aAband = "rn-aband-rework-a1";
  const bAband = "rn-aband-rework-b1";
  const teamAband = await createTwoMemberTeam(homeDir, scope, aAband, bAband, Date.parse(T0));
  agents.set(aAband, makeWorker(aAband, wtClean, teamAband, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(bAband, makeWorker(bAband, wtClean, teamAband, { status: "running", createdAt: T0, updatedAt: T0, lastPromptAt: T0 }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: aAband, lane: PROJECT, type: "done", text: "PASS: A aband done", refs: [aAband] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  agents.get(aAband).lastPromptAt = T2;
  await hooks.emit("agent.abandoned", { agentId: bAband, abandonedAt: T3 });
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamAband, { homeDir })?.state, "open", "agent.abandoned on B must hold team open while A is in rework");

  // 4. Genuine absence (404 / AGENT_NOT_FOUND) on done member A does NOT block legitimate closure.
  const aGone = "rn-gone-a1";
  const bGone = "rn-gone-b1";
  const teamGone = await createTwoMemberTeam(homeDir, scope, aGone, bGone, Date.parse(T0));
  agents.set(aGone, makeWorker(aGone, wtClean, teamGone, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(bGone, makeWorker(bGone, wtClean, teamGone, { status: "idle", createdAt: T0, updatedAt: T3, lastPromptAt: T0 }));

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: aGone, lane: PROJECT, type: "done", text: "PASS: A gone done", refs: [aGone] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const notFoundErr = Object.assign(new Error("Agent not found"), { code: "AGENT_NOT_FOUND", status: 404 });
  refreshOverrides.set(aGone, notFoundErr);

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: bGone, lane: PROJECT, type: "done", text: "PASS: B gone done", refs: [bGone] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamGone, { homeDir })?.state, "closed", "genuinely absent done member must allow closure");
  assert.equal(getSpecialistTeam(scope, teamGone, { homeDir })?.outcome, "completed");
});

test("rn-ccd7dde975f0 lock inversion avoidance: concurrent store write completes while snapStrict lookup is in flight and blocks stale closure", async (t) => {
  const { homeDir, wtClean, logFile, agents, refreshOverrides, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T04:00:00.000Z";
  const T1 = "2027-01-01T04:02:00.000Z";
  const T3 = "2027-01-01T04:06:00.000Z";
  const T4 = "2027-01-01T04:08:00.000Z";

  const agentA = "rn-lockinv-a1";
  const agentB = "rn-lockinv-b1";
  const teamId = await createTwoMemberTeam(homeDir, scope, agentA, agentB, Date.parse(T0));

  agents.set(agentA, makeWorker(agentA, wtClean, teamId, { status: "idle", createdAt: T0, updatedAt: T1, lastPromptAt: T0 }));
  agents.set(agentB, makeWorker(agentB, wtClean, teamId, { status: "idle", createdAt: T0, updatedAt: T3, lastPromptAt: T0 }));

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: agentA, lane: PROJECT, type: "done", text: "PASS: A done", refs: [agentA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  // Pause snapStrict(paseo, agentA) during B's live closure check.
  let enteredRefreshA;
  let releaseRefreshA;
  const enteredRefreshAP = new Promise((resolve) => { enteredRefreshA = resolve; });
  const releaseRefreshAP = new Promise((resolve) => { releaseRefreshA = resolve; });
  let pausedOnce = false;
  refreshOverrides.set(agentA, async () => {
    const snap = { agent: { ...agents.get(agentA), labels: { ...(agents.get(agentA)?.labels ?? {}) } } };
    if (!pausedOnce) {
      pausedOnce = true;
      enteredRefreshA();
      await releaseRefreshAP;
    }
    return snap;
  });

  // Trigger B live [done] at T3; this will invoke checkActiveDoneMembersForClosure -> snapStrict(agentA).
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: agentB, lane: PROJECT, type: "done", text: "PASS: B done", refs: [agentB] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);

  // Wait until B's closure check is actually inside snapStrict(agentA).
  await Promise.race([
    enteredRefreshAP,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for snapStrict(agentA) in closure check")), 3000)),
  ]);

  // Verify the lookup is happening BEFORE closure (inside checkActiveDoneMembersForClosure), not during post-close archiving.
  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.state, "open", "team must still be open while snapStrict(agentA) is in flight");

  // While snapStrict(agentA) is paused, fire a concurrent store write (A fails at T4 via agent.turn_ended).
  // If withFileLock were held across snapStrict, this would deadlock/timeout!
  await Promise.race([
    hooks.emit("agent.turn_ended", {
      agent: agents.get(agentA),
      turnId: "turn-a-concurrent-fail",
      outcome: { kind: "failed", error: { message: "concurrent failure while B verifies A" }, endedAt: T4 },
    }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("lock inversion: concurrent store write blocked on in-flight snapStrict")), 3000)),
  ]);

  // Release the paused lookup; B's re-check under withFileLock must see A's failure and keep the team open.
  releaseRefreshA();
  await hooks.flushSpecialists();

  const finalTeam = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(finalTeam?.state, "open", "concurrent A failure during in-flight snapStrict must keep team open");
  assert.equal(finalTeam?.members.find((m) => m.agentId === agentA)?.status, "failed");
  assert.equal(finalTeam?.members.find((m) => m.agentId === agentA)?.completedAt, T4);
});
