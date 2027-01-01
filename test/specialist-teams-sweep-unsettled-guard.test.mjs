// Dedicated regression tests for rn-abc539a540a5 M2:
// sweepDoneWorkersReport must guard normal (and silent) [done] candidates against
// archiving an unsettled specialist-team member into handleArchivedSpecialist's
// `final: true` cancellation, while settling valid dropped normal [done] reports
// and allowing eventual archive once settled.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  addSpecialistMember,
  getSpecialistTeam,
  recordChatDelegationOutcome,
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

function setupSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-sweep-unsettled-"));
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
  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000001",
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
          .map((agent) => ({ agent })),
      }),
      ref: (id) => ({
        get: async () => agents.get(id) ?? null,
        snapshot: async () => agents.get(id) ?? null,
        refresh: async () => {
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
        // Mirror real runner behavior: archiving emits agent.archived immediately.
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
      archivedIds,
      sweepDoneWorkersReport: (opts) => stop.sweepDoneWorkersReport(opts),
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
    };
  };

  return { homeDir, wtClean, logFile, agents, makeHooks };
}

test("rn-abc539a540a5 M2: dropped normal [done] settles specialist team as completed before sweep archive (never final cancelled)", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const tStart = Date.parse("2027-01-01T10:00:00.000Z");
  const tDone = Date.parse("2027-01-01T10:15:00.000Z");
  const sweepNow = tDone + HOUR_MS; // past 30m grace, well within 7d cutoff

  const workerId = "rn-m2drop-norm01";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Dropped Normal Done" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;

  // Worker wrote a normal (non-silent) [done] while promptLogUnavailable: true, so live
  // noteWorkerDone dropped the specialist outcome and left the team open / member running.
  agents.set(workerId, {
    id: workerId,
    title: "Dropped Normal Done",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tDone).toISOString(),
    promptLogUnavailable: true,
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
  });

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  hooks.scanLogs(true);
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tDone).toISOString(),
      agent: workerId,
      lane: PROJECT,
      type: "done",
      text: "PASS: completed work cleanly",
      refs: [workerId],
    }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  // Confirm the normal [done] was indeed dropped while promptLogUnavailable: true.
  const beforeSweep = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(beforeSweep?.state, "open", "team stays open after dropped live done");
  assert.equal(beforeSweep?.members[0]?.status, "running", "member remains unsettled before sweep");
  assert.deepEqual(hooks.archivedIds, [], "not archived while promptLogUnavailable");

  // Prompt log recovers before sweep runs.
  delete agents.get(workerId).promptLogUnavailable;
  agents.get(workerId).lastPromptAt = new Date(tStart + 1_000).toISOString();

  const rep = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  assert.deepEqual(rep.archive.map((x) => x.id), [workerId], "sweep settles and archives the worker");
  assert.deepEqual(hooks.archivedIds, [workerId], "worker archived exactly once");

  const afterSweep = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterSweep?.state, "closed", "specialist team closed");
  assert.equal(afterSweep?.outcome, "completed", "must close as completed, NEVER cancelled");
  assert.equal(afterSweep?.members[0]?.status, "done", "member status settled as done");
  assert.notEqual(afterSweep?.members[0]?.final, true, "member must not be finally cancelled");
});

test("rn-abc539a540a5 M2: multi-member team settles dropped normal [done] for finished member, archives it without cancellation, keeps peer open", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const tStart = Date.parse("2027-01-01T10:00:00.000Z");
  const tDone1 = Date.parse("2027-01-01T10:15:00.000Z");
  const sweepNow = tDone1 + HOUR_MS;

  const w1 = "rn-m2multi-wrk01";
  const w2 = "rn-m2multi-wrk02";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: w1, profile: "Implement", title: "Member 1" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;
  await addSpecialistMember(
    scope,
    teamId,
    { agentId: w2, profile: "Implement", title: "Member 2" },
    { homeDir, now: () => tStart },
  );

  agents.set(w1, {
    id: w1,
    title: "Member 1",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tDone1).toISOString(),
    lastPromptAt: new Date(tStart + 1_000).toISOString(),
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
  });
  agents.set(w2, {
    id: w2,
    title: "Member 2",
    status: "running",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tStart + 5_000).toISOString(),
    lastPromptAt: new Date(tStart + 1_000).toISOString(),
    turns: 1,
    lastSeq: 2,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
  });

  // Write normal [done] for w1 directly to log.jsonl (simulating a missed live watch event).
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tDone1).toISOString(),
      agent: w1,
      lane: PROJECT,
      type: "done",
      text: "PASS: member 1 done",
      refs: [w1],
    }) + "\n",
    "utf8",
  );

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  const rep = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  assert.deepEqual(rep.archive.map((x) => x.id), [w1], "sweep archives w1 after settling it");
  const midTeam = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(midTeam?.state, "open", "team stays open while w2 is still running");
  const m1 = midTeam?.members.find((m) => m.agentId === w1);
  const m2 = midTeam?.members.find((m) => m.agentId === w2);
  assert.equal(m1?.status, "done", "w1 settled as done and NOT cancelled by agent.archived");
  assert.notEqual(m1?.final, true, "w1 must not be finally cancelled");
  assert.equal(m2?.status, "running", "w2 remains running");
});

test("rn-abc539a540a5 M2: unsettleable normal [done] keeps worker as specialist-open (no final cancellation), then allows eventual archive once settled", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const tStart = Date.parse("2027-01-01T10:00:00.000Z");
  const tDone = Date.parse("2027-01-01T10:15:00.000Z");
  const tFailed = Date.parse("2027-01-01T10:20:00.000Z");
  const sweepNow = tFailed + HOUR_MS;

  const workerId = "rn-m2guard-unst1";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Unsettleable Member" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;

  // Member recorded a newer non-final failed outcome at tFailed > tDone, while log.jsonl only
  // has the earlier normal [done] at tDone (and lastPromptAt is still tStart).
  await recordChatDelegationOutcome(
    scope,
    workerId,
    { status: "failed", summary: "transient failure at tFailed", ts: new Date(tFailed).toISOString() },
    { homeDir, specialistTeamId: teamId, now: () => tFailed },
  );

  agents.set(workerId, {
    id: workerId,
    title: "Unsettleable Member",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tDone).toISOString(),
    lastPromptAt: new Date(tStart + 1_000).toISOString(),
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
  });

  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tDone).toISOString(),
      agent: workerId,
      lane: PROJECT,
      type: "done",
      text: "PASS: older done before failure",
      refs: [workerId],
    }) + "\n",
    "utf8",
  );

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  // Sweep 1: stale normal [done] cannot settle the member (tDone <= tFailed), so sweep MUST
  // refuse to archive it rather than triggering handleArchivedSpecialist final cancellation/failure.
  const rep1 = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  assert.deepEqual(rep1.archive, [], "unsettled member must not be archived");
  assert.deepEqual(hooks.archivedIds, [], "archiveAgent not called for unsettled member");
  assert.ok(rep1.kept["specialist-open"].some((x) => x.id === workerId), "kept with specialist-open reason");

  const afterSweep1 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterSweep1?.state, "open", "team stays open");
  assert.equal(afterSweep1?.members[0]?.status, "failed", "member status unchanged");
  assert.notEqual(afterSweep1?.members[0]?.final, true, "member NOT finalized by sweep archive");

  // Once the member settles cleanly (e.g. fresh recovery outcome closes the team as completed),
  // a later sweep allows eventual archive.
  const tRecovery = Date.parse("2027-01-01T10:25:00.000Z");
  await recordChatDelegationOutcome(
    scope,
    workerId,
    { status: "done", summary: "PASS: recovered cleanly", ts: new Date(tRecovery).toISOString() },
    { homeDir, specialistTeamId: teamId, now: () => tRecovery },
  );
  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.state, "closed");

  const rep2 = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow + 60_000 });
  await hooks.flushSpecialists();

  assert.deepEqual(rep2.archive.map((x) => x.id), [workerId], "settled member is archived on subsequent sweep");
  assert.deepEqual(hooks.archivedIds, [workerId], "worker archived once settled");
  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.outcome, "completed", "completed outcome preserved");
});

test("rn-abc539a540a5 M2: silent [done] rejected by recordSpecialistSilentDone also stays guarded as specialist-open (no final cancellation)", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const tStart = Date.parse("2027-01-01T10:00:00.000Z");
  const tDone = Date.parse("2027-01-01T10:15:00.000Z");
  const sweepNow = tDone + HOUR_MS;

  const workerId = "rn-m2guard-sil01";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Rejected Silent Done" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;

  agents.set(workerId, {
    id: workerId,
    title: "Rejected Silent Done",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tDone).toISOString(),
    lastPromptAt: new Date(tStart + 1_000).toISOString(),
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
  });

  // Silent [done] with mismatched lane is rejected by validateSilentSpecialistDone, leaving
  // the specialist member unsettled; sweep must keep it as specialist-open instead of archiving.
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tDone).toISOString(),
      agent: workerId,
      lane: "other-lane",
      type: "done",
      silent: true,
      text: "PASS: wrong-lane silent done",
      refs: [workerId],
    }) + "\n",
    "utf8",
  );

  const hooks = makeHooks();
  t.after(() => hooks.stop());

  const rep = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  assert.deepEqual(rep.archive, [], "unsettled silent-done member must not be archived");
  assert.deepEqual(hooks.archivedIds, [], "archiveAgent not called");
  assert.ok(rep.kept["specialist-open"].some((x) => x.id === workerId), "kept as specialist-open");

  const afterSweep = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterSweep?.state, "open", "team remains open");
  assert.equal(afterSweep?.members[0]?.status, "running", "member remains running (not cancelled)");
  assert.notEqual(afterSweep?.members[0]?.final, true, "member not finally cancelled");
});
