// Focused reproduction & regression tests for rn-c5faebe1b932 (L2-L4):
// - L2: Live stale `done` arriving after a newer turn failure must not flip the team to `done`
//       (nor stale `failed`/`cancelled`/`blocked` flip a newer `done`), in both specialist-teams.mjs
//       and live agent-duties.ts hook paths, while preserving legitimate later recovery.
// - L3: Silent FAIL in recordSpecialistSilentDone must respect member.completedAt freshness and
//       record the checked report timestamp (not sweep wall-clock time).
// - L4: Boot reconcile getDoneReport / guardedArchive must not mark doneReported before freshness
//       checks pass, so stale done reports cannot later trigger closeFinishedWorker archiving.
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
  recordSpecialistMemberOutcome,
  recordSpecialistSyncFailure,
} from "../server/specialist-teams.mjs";

const PROJECT = "live-outcomes";
const HOUR_MS = 60 * 60_000;

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function setupSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-live-outcomes-"));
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
      teams: [{ id: PROJECT, name: "Live Outcomes", controller: "one-chat", paths: [repoDir], lanes: [] }],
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
  const timelines = new Map();
  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000001",
    title: "Live Outcomes Lead",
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
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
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
      emit,
      paseo,
      archivedIds,
      sweepDoneWorkersReport: (opts) => stop.sweepDoneWorkersReport(opts),
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
      reconcileSpecialistTeams: () => stop.reconcileSpecialistTeams(),
    };
  };

  return { homeDir, repoDir, wtClean, logFile, agents, timelines, makeHooks };
}

test("L2 unit (both directions): stale timestamped live outcomes cannot overwrite newer outcomes; legitimate later transitions succeed", async (t) => {
  const { homeDir } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";

  // Direction 1: failed at T2 -> stale done at T1 must NOT flip to done or close team; later done at T3 closes team.
  const w1 = "rn-l2u-faildone1";
  const opened1 = await recordChatDelegationSpawn(
    scope,
    { agentId: w1, profile: "Implement", title: "L2 fail->stale-done" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordChatDelegationOutcome(
    scope,
    w1,
    { status: "failed", summary: "newer turn failed at T2" },
    { homeDir, specialistTeamId: opened1.team.id, now: () => Date.parse(T2) },
  );

  const staleDone = await recordChatDelegationOutcome(
    scope,
    w1,
    { status: "done", summary: "stale done from T1", ts: T1 },
    { homeDir, specialistTeamId: opened1.team.id, now: () => Date.parse(T3) },
  );
  assert.equal(staleDone.stale, true, "stale done T1 after failed T2 must return stale: true");
  assert.equal(staleDone.autoClosed, false, "stale done T1 must not auto-close team");
  const afterStaleDone = getSpecialistTeam(scope, opened1.team.id, { homeDir });
  assert.equal(afterStaleDone?.state, "open");
  assert.equal(afterStaleDone?.members[0]?.status, "failed");
  assert.equal(afterStaleDone?.members[0]?.completedAt, T2);
  assert.equal(afterStaleDone?.members[0]?.summary, "newer turn failed at T2");

  // Direct recordSpecialistMemberOutcome under lock also rejects stale timestamp.
  const directStale = await recordSpecialistMemberOutcome(
    scope,
    opened1.team.id,
    w1,
    { status: "done", summary: "direct stale T1", ts: T1 },
    { homeDir, now: () => Date.parse(T3) },
  );
  assert.equal(directStale.stale, true);
  assert.equal(getSpecialistTeam(scope, opened1.team.id, { homeDir })?.state, "open");

  // Legitimate later recovery at T3 succeeds and auto-closes completed.
  const recovery = await recordChatDelegationOutcome(
    scope,
    w1,
    { status: "done", summary: "recovered at T3", ts: T3 },
    { homeDir, specialistTeamId: opened1.team.id, now: () => Date.parse(T3) },
  );
  assert.equal(recovery.autoClosed, true);
  const afterRecovery = getSpecialistTeam(scope, opened1.team.id, { homeDir });
  assert.equal(afterRecovery?.state, "closed");
  assert.equal(afterRecovery?.outcome, "completed");
  assert.equal(afterRecovery?.members[0]?.status, "done");
  assert.equal(afterRecovery?.members[0]?.completedAt, T3);

  // Direction 2: 2-member team where wA is done at T2 -> stale failed/cancelled/blocked at T1 rejected; newer failed at T3 accepted.
  const wA = "rn-l2u-donefail1";
  const wB = "rn-l2u-donefail2";
  const opened2 = await recordChatDelegationSpawn(
    scope,
    { agentId: wA, profile: "Implement", title: "L2 done->stale-fail A" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await addSpecialistMember(
    scope,
    opened2.team.id,
    { memberId: wB, role: "implementer", profile: "Implement", title: "L2 B", agentId: wB },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "done", summary: "completed at T2", ts: T2 },
    { homeDir, specialistTeamId: opened2.team.id, now: () => Date.parse(T2) },
  );
  for (const staleStatus of ["failed", "cancelled", "blocked"]) {
    const res = await recordChatDelegationOutcome(
      scope,
      wA,
      { status: staleStatus, summary: `stale ${staleStatus} T1`, ts: T1 },
      { homeDir, specialistTeamId: opened2.team.id, now: () => Date.parse(T3) },
    );
    assert.equal(res.stale, true, `stale ${staleStatus} T1 after done T2 must be rejected`);
  }
  const afterStaleFail = getSpecialistTeam(scope, opened2.team.id, { homeDir });
  assert.equal(afterStaleFail?.members.find((m) => m.agentId === wA)?.status, "done");
  assert.equal(afterStaleFail?.members.find((m) => m.agentId === wA)?.completedAt, T2);

  // Legitimate later failure at T3 updates member A.
  const laterFail = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "failed", summary: "later follow-up failed at T3", ts: T3 },
    { homeDir, specialistTeamId: opened2.team.id, now: () => Date.parse(T3) },
  );
  assert.equal(laterFail.stale, undefined);
  const afterLaterFail = getSpecialistTeam(scope, opened2.team.id, { homeDir });
  assert.equal(afterLaterFail?.members.find((m) => m.agentId === wA)?.status, "failed");
  assert.equal(afterLaterFail?.members.find((m) => m.agentId === wA)?.completedAt, T3);

  // Pre-start stale outcome on running member is rejected.
  const wPre = "rn-l2u-prestart1";
  const openedPre = await recordChatDelegationSpawn(
    scope,
    { agentId: wPre, profile: "Implement", title: "L2 pre-start" },
    { homeDir, now: () => Date.parse(T2) },
  );
  const preRes = await recordChatDelegationOutcome(
    scope,
    wPre,
    { status: "done", summary: "pre-start T1", ts: T1 },
    { homeDir, specialistTeamId: openedPre.team.id, now: () => Date.parse(T3) },
  );
  assert.equal(preRes.stale, true);
  assert.equal(getSpecialistTeam(scope, openedPre.team.id, { homeDir })?.members[0]?.status, "running");
});

test("L2 live hook path: stale [done] arriving after newer turn_ended failure does not flip team to done or archive; later recovery succeeds", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const nowMs = Date.now();
  const tStart = nowMs - 10 * 60_000;
  const tStaleDone = nowMs - 5 * 60_000;

  const w1 = "rn-l2h-worker001";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: w1, profile: "Implement", title: "Live hook worker" },
    { homeDir, now: () => tStart },
  );
  const teamId = spawned.team.id;

  agents.set(w1, {
    id: w1,
    title: "Live hook worker",
    status: "error",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(nowMs).toISOString(),
    turns: 2,
    lastSeq: 8,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
  });

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  // Newer live turn_ended failure records failed at ~nowMs.
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w1),
    turnId: "t-fail-live",
    outcome: { kind: "failed", error: { message: "turn 2 crashed" } },
  });
  await hooks.flushSpecialists();
  const afterFail = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterFail?.state, "open");
  assert.equal(afterFail?.members[0]?.status, "failed");
  const failCompletedAt = afterFail?.members[0]?.completedAt;

  // Even after agent snapshot returns to idle, a stale [done] from tStaleDone (< failCompletedAt)
  // arriving live via log watcher MUST NOT flip the team to done or archive the worker.
  agents.get(w1).status = "idle";
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tStaleDone).toISOString(),
      agent: w1,
      lane: PROJECT,
      type: "done",
      text: "PASS: stale turn 1 done report",
      refs: [w1],
    }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  const afterStale = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterStale?.state, "open", "stale live done must keep team open");
  assert.equal(afterStale?.members[0]?.status, "failed", "stale live done must preserve failed status");
  assert.equal(afterStale?.members[0]?.completedAt, failCompletedAt, "stale live done must preserve failure completedAt");
  assert.deepEqual(hooks.archivedIds, [], "stale live done must not archive worker");

  // Because recordSpecialistReportOutcome cleared doneReported, a non-done turn_ended also will not archive w1.
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(w1),
    turnId: "t-idle-noop",
    outcome: { kind: "completed" },
  });
  await hooks.flushSpecialists();
  assert.deepEqual(hooks.archivedIds, [], "cleared doneReported must prevent closeFinishedWorker archive");

  // Opposite live direction on a 2-worker team: wA done at T2 -> stale FAIL from T1 ignored.
  const wA = "rn-l2h-worker002";
  const wB = "rn-l2h-worker003";
  const spawned2 = await recordChatDelegationSpawn(
    scope,
    { agentId: wA, profile: "Implement", title: "Live A" },
    { homeDir, now: () => tStart },
  );
  await addSpecialistMember(
    scope,
    spawned2.team.id,
    { memberId: wB, role: "implementer", profile: "Implement", title: "Live B", agentId: wB },
    { homeDir, now: () => tStart },
  );
  agents.set(wA, {
    id: wA,
    title: "Live A",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    turns: 1,
    lastSeq: 4,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spawned2.team.id },
  });
  const tDoneA = new Date(Date.now() + 5_000).toISOString();
  appendFileSync(
    logFile,
    JSON.stringify({ ts: tDoneA, agent: wA, lane: PROJECT, type: "done", text: "PASS: A finished", refs: [wA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, spawned2.team.id, { homeDir })?.members.find((m) => m.agentId === wA)?.status, "done");

  appendFileSync(
    logFile,
    JSON.stringify({
      ts: new Date(tStaleDone).toISOString(),
      agent: wA,
      lane: PROJECT,
      type: "done",
      text: "FAIL 1/0/0 deadbeef: stale failure from earlier turn",
      refs: [wA],
    }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  const team2AfterStaleFail = getSpecialistTeam(scope, spawned2.team.id, { homeDir });
  assert.equal(team2AfterStaleFail?.members.find((m) => m.agentId === wA)?.status, "done", "stale live FAIL must not overwrite newer done");
  assert.equal(team2AfterStaleFail?.members.find((m) => m.agentId === wA)?.completedAt, tDoneA);

  // Legitimate later recovery on w1 at T3 > failCompletedAt closes team completed and archives w1.
  const tRecovery = new Date(Date.parse(failCompletedAt) + 5_000).toISOString();
  appendFileSync(
    logFile,
    JSON.stringify({
      ts: tRecovery,
      agent: w1,
      lane: PROJECT,
      type: "done",
      text: "PASS: fixed and verified on turn 3",
      refs: [w1],
    }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  const afterRecovery = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterRecovery?.state, "closed", "legitimate later live recovery must close team");
  assert.equal(afterRecovery?.outcome, "completed");
  assert.equal(afterRecovery?.members[0]?.status, "done");
  assert.equal(afterRecovery?.members[0]?.completedAt, tRecovery);
  assert.ok(hooks.archivedIds.includes(w1), "recovered worker archived");
});

test("L3 silent FAIL path: respects member.completedAt freshness and stamps checked report timestamp (not sweep now)", async (t) => {
  const { homeDir, wtClean, agents, timelines, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const sweepNow = Date.parse("2027-01-01T12:00:00.000Z");
  const tStart = sweepNow - 8 * HOUR_MS;
  const tOldFail = sweepNow - 6 * HOUR_MS;    // older than RECOVER_WAKE_MAX_AGE_MS (4h) -> silent: true
  const tNewerOutcome = sweepNow - 5 * HOUR_MS;
  const tFreshFail = sweepNow - 4.5 * HOUR_MS; // still > 4h -> silent: true, strictly newer than tStart

  // Case A: Member already has a newer non-running outcome (blocked at tNewerOutcome).
  // Sweep recovers an older silent FAIL at tOldFail (< tNewerOutcome) -> must NOT overwrite.
  const wStaleSilentFail = "rn-l3-stalefail1";
  const spawnedA = await recordChatDelegationSpawn(
    scope,
    { agentId: wStaleSilentFail, profile: "Implement", title: "L3 stale silent FAIL" },
    { homeDir, now: () => tStart },
  );
  await recordChatDelegationOutcome(
    scope,
    wStaleSilentFail,
    { status: "blocked", summary: "newer blocked state at T2" },
    { homeDir, specialistTeamId: spawnedA.team.id, now: () => tNewerOutcome },
  );
  agents.set(wStaleSilentFail, {
    id: wStaleSilentFail,
    title: "L3 stale silent FAIL",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tOldFail).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tOldFail).toISOString(),
    turns: 1,
    lastSeq: 4,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spawnedA.team.id },
  });
  timelines.set(wStaleSilentFail, [
    { item: { type: "user_message", text: "Review PR" } },
    { item: { type: "assistant_message", text: "FAIL 1/0/0 deadbeef: old silent failure" }, turnEnd: true },
  ]);

  // Case B: Running member gets a fresh silent FAIL recovered during sweep at sweepNow,
  // with original turn completion time tFreshFail. completedAt MUST be tFreshFail (not sweepNow!).
  const wFreshSilentFail = "rn-l3-freshfail1";
  const spawnedB = await recordChatDelegationSpawn(
    scope,
    { agentId: wFreshSilentFail, profile: "Implement", title: "L3 fresh silent FAIL" },
    { homeDir, now: () => tStart },
  );
  agents.set(wFreshSilentFail, {
    id: wFreshSilentFail,
    title: "L3 fresh silent FAIL",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: new Date(tStart).toISOString(),
    updatedAt: new Date(tFreshFail).toISOString(),
    lastPromptAt: new Date(tStart + 1000).toISOString(),
    lastProgressAt: new Date(tFreshFail).toISOString(),
    turns: 1,
    lastSeq: 4,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spawnedB.team.id },
  });
  timelines.set(wFreshSilentFail, [
    { item: { type: "user_message", text: "Review PR" } },
    { item: { type: "assistant_message", text: "FAIL 1/0/0 cafebabe: authentic silent failure" }, turnEnd: true },
  ]);

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });
  await hooks.flushSpecialists();

  const teamA = getSpecialistTeam(scope, spawnedA.team.id, { homeDir });
  assert.equal(teamA?.state, "open");
  assert.equal(teamA?.members[0]?.status, "blocked", "stale silent FAIL must not overwrite newer blocked outcome");
  assert.equal(teamA?.members[0]?.summary, "newer blocked state at T2");
  assert.equal(teamA?.members[0]?.completedAt, new Date(tNewerOutcome).toISOString());

  const teamB = getSpecialistTeam(scope, spawnedB.team.id, { homeDir });
  assert.equal(teamB?.state, "open", "silent FAIL keeps team open for rework");
  assert.equal(teamB?.members[0]?.status, "failed");
  assert.equal(
    teamB?.members[0]?.completedAt,
    new Date(tFreshFail).toISOString(),
    "silent FAIL must stamp checked report completedAt (tFreshFail), not sweep wall-clock now",
  );

  // Because completedAt was stamped as tFreshFail (not sweepNow), a legitimate recovery at tRecovery
  // (tFreshFail < tRecovery < sweepNow) is accepted!
  const tRecovery = new Date(tFreshFail + 30 * 60_000).toISOString();
  const recRes = await recordChatDelegationOutcome(
    scope,
    wFreshSilentFail,
    { status: "done", summary: "PASS: fixed after silent FAIL", ts: tRecovery },
    { homeDir, specialistTeamId: spawnedB.team.id, now: () => sweepNow },
  );
  assert.equal(recRes.autoClosed, true, "recovery strictly newer than tFreshFail must succeed");
  assert.equal(getSpecialistTeam(scope, spawnedB.team.id, { homeDir })?.outcome, "completed");
});

test("L4 boot reconcile: stale done in log.jsonl is not marked in doneReported before freshness; fresh recovery is marked and archived", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";

  // Worker 1: failed at T2, stale non-silent [done] at T1 in log.jsonl, plus a stale pending archive journal item.
  const wStale = "rn-l4-staledone1";
  const spawnedStale = await recordChatDelegationSpawn(
    scope,
    { agentId: wStale, profile: "Implement", title: "L4 stale done" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordChatDelegationOutcome(
    scope,
    wStale,
    { status: "failed", summary: "failed at T2" },
    { homeDir, specialistTeamId: spawnedStale.team.id, now: () => Date.parse(T2) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "archive",
      specialistTeamId: spawnedStale.team.id,
      agentId: wStale,
      error: "simulated archive retry while stale done exists",
      payload: { specialistTeamId: spawnedStale.team.id, agentId: wStale },
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  // Worker 2: failed at T2, stale silent [done] at T1 in log.jsonl.
  const wStaleSilent = "rn-l4-stalesil1";
  const spawnedSilent = await recordChatDelegationSpawn(
    scope,
    { agentId: wStaleSilent, profile: "Implement", title: "L4 stale silent done" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordChatDelegationOutcome(
    scope,
    wStaleSilent,
    { status: "failed", summary: "failed at T2" },
    { homeDir, specialistTeamId: spawnedSilent.team.id, now: () => Date.parse(T2) },
  );

  // Worker 3: failed at T2, legitimate newer [done] at T3 in log.jsonl.
  const wFresh = "rn-l4-freshdone1";
  const spawnedFresh = await recordChatDelegationSpawn(
    scope,
    { agentId: wFresh, profile: "Implement", title: "L4 fresh recovery" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordChatDelegationOutcome(
    scope,
    wFresh,
    { status: "failed", summary: "failed at T2" },
    { homeDir, specialistTeamId: spawnedFresh.team.id, now: () => Date.parse(T2) },
  );

  for (const [id, teamId] of [
    [wStale, spawnedStale.team.id],
    [wStaleSilent, spawnedSilent.team.id],
    [wFresh, spawnedFresh.team.id],
  ]) {
    agents.set(id, {
      id,
      title: id,
      status: "idle",
      cwd: wtClean,
      archivedAt: null,
      createdAt: T0,
      updatedAt: T2,
      lastPromptAt: T0,
      turns: 2,
      lastSeq: 6,
      wakeVersion: 1,
      wakeOrigins: [],
      labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
    });
  }

  appendFileSync(
    logFile,
    [
      JSON.stringify({ ts: T1, agent: wStale, lane: PROJECT, type: "done", text: "PASS: stale done T1", refs: [wStale] }),
      JSON.stringify({ ts: T1, completedAt: T1, agent: wStaleSilent, lane: PROJECT, type: "done", silent: true, text: "PASS: stale silent done T1", refs: [wStaleSilent] }),
      JSON.stringify({ ts: T3, agent: wFresh, lane: PROJECT, type: "done", text: "PASS: recovered at T3", refs: [wFresh] }),
    ].join("\n") + "\n",
    "utf8",
  );

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();

  // Stale workers stay open/failed and are NOT archived.
  const afterStale = getSpecialistTeam(scope, spawnedStale.team.id, { homeDir });
  assert.equal(afterStale?.state, "open");
  assert.equal(afterStale?.members[0]?.status, "failed");
  assert.equal(afterStale?.members[0]?.completedAt, T2);
  assert.equal(agents.get(wStale).archivedAt, null);

  const afterSilent = getSpecialistTeam(scope, spawnedSilent.team.id, { homeDir });
  assert.equal(afterSilent?.state, "open");
  assert.equal(afterSilent?.members[0]?.status, "failed");
  assert.equal(afterSilent?.members[0]?.completedAt, T2);
  assert.equal(agents.get(wStaleSilent).archivedAt, null);

  // Fresh recovery worker closes completed and IS archived.
  const afterFresh = getSpecialistTeam(scope, spawnedFresh.team.id, { homeDir });
  assert.equal(afterFresh?.state, "closed");
  assert.equal(afterFresh?.outcome, "completed");
  assert.equal(afterFresh?.members[0]?.status, "done");
  assert.equal(afterFresh?.members[0]?.completedAt, T3);
  assert.ok(hooks.archivedIds.includes(wFresh), "fresh recovery worker archived on boot reconcile");

  // Key L4 proof: emitting completed turn_ended on the two stale workers (which calls closeFinishedWorker
  // requiring doneReported.has(id)) MUST NOT archive them because doneReported was never polluted!
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wStale),
    turnId: "t-post-boot-1",
    outcome: { kind: "completed" },
  });
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wStaleSilent),
    turnId: "t-post-boot-2",
    outcome: { kind: "completed" },
  });
  await hooks.flushSpecialists();

  assert.equal(agents.get(wStale).archivedAt, null, "L4: stale non-silent done must not pollute doneReported");
  assert.equal(agents.get(wStaleSilent).archivedAt, null, "L4: stale silent done must not pollute doneReported");
  assert.deepEqual(hooks.archivedIds, [wFresh], "only the fresh recovery worker was archived");
});
