// Focused reproduction & regression tests for rn-04785d96ee6a M1:
// Missing prompt log evidence (`promptLogUnavailable: true` or malformed `lastPromptAt`)
// must defer live and silent stale completion and archive (including two missing timestamps
// in archiveDeliveredWorker), while preserving legitimate completion and recovery once
// prompt log evidence becomes readable again.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  getSpecialistTeam,
  recordChatDelegationSpawn,
} from "../server/specialist-teams.mjs";

const PROJECT = "prompt-log-m1";
const CLASSIC_PROJECT = "prompt-log-classic";
const HOUR_MS = 60 * 60_000;

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function setupSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-prompt-log-m1-"));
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
      teams: [
        { id: PROJECT, name: "Prompt Log M1", controller: "one-chat", paths: [repoDir], lanes: [] },
        { id: CLASSIC_PROJECT, name: "Prompt Log Classic", paths: [repoDir], lanes: [{ id: "main", name: "Main" }] },
      ],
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
  const classicLogFile = join(homeDir, "teams", CLASSIC_PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", CLASSIC_PROJECT), { recursive: true });
  writeFileSync(classicLogFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000001",
    title: "Prompt Log Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: PROJECT, lane: PROJECT },
  };
  agents.set(leadRec.id, leadRec);

  const makePaseo = (refreshOverride, onSend) => ({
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
          if (refreshOverride) {
            const custom = await refreshOverride(id);
            if (custom !== undefined) return custom;
          }
          const a = agents.get(id);
          return a ? { agent: { ...a, labels: { ...(a.labels ?? {}) } } } : null;
        },
        send: async (msg) => {
          if (onSend) await onSend(id, msg);
          return { delivered: true };
        },
        timeline: {
          refetch: async () => ({ entries: timelines.get(id) ?? [] }),
        },
      }),
    },
  });

  const makeHooks = (extraDeps = {}, { refreshOverride, onSend } = {}) => {
    const onHandlers = new Map();
    const paseo = makePaseo(refreshOverride, onSend);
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
      isWorktreeDirty: async () => false,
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
    t.after(() => stop());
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

  return { homeDir, repoDir, wtClean, logFile, classicLogFile, agents, timelines, makeHooks };
}

test("rn-04785d96ee6a M1 (live): promptLogUnavailable defers stale live [done] & archive, then rejects stale and accepts rework recovery", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:05:00.000Z";
  const T3 = "2027-01-01T01:08:00.000Z";

  const w1 = "rn-m1live-stale01";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: w1, profile: "Implement", title: "Live Stale M1" },
    { homeDir, now: () => Date.parse(T0) },
  );
  agents.set(w1, {
    id: w1,
    title: "Live Stale M1",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T2,
    turns: 2,
    lastSeq: 8,
    promptLogUnavailable: true,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spawned.team.id },
  });

  const hooks = makeHooks();
  hooks.scanLogs(true);

  // Stale T1 [done] arrives live while prompt log is unavailable (rework happened at T2).
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: w1, lane: PROJECT, type: "done", text: "PASS: stale T1 report", refs: [w1] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, spawned.team.id, { homeDir })?.state, "open", "team must stay open while promptLogUnavailable");
  assert.equal(getSpecialistTeam(scope, spawned.team.id, { homeDir })?.members[0]?.status, "running", "member must stay running while promptLogUnavailable");
  assert.deepEqual(hooks.archivedIds, [], "worker must not be archived while promptLogUnavailable");

  // Even if turn_ended fires right after, closeFinishedWorker must not archive while promptLogUnavailable.
  await hooks.emit("agent.turn_ended", { agent: agents.get(w1), turnId: "t2", outcome: { kind: "completed" } });
  assert.deepEqual(hooks.archivedIds, [], "turn_ended closeFinishedWorker must not archive while promptLogUnavailable");

  // Prompt log recovers with rework timestamp T2 > T1: reconcile must still reject stale T1.
  const rec = agents.get(w1);
  delete rec.promptLogUnavailable;
  rec.lastPromptAt = T2;
  await hooks.reconcileSpecialistTeams();
  assert.equal(getSpecialistTeam(scope, spawned.team.id, { homeDir })?.state, "open", "recovered lastPromptAt=T2 must reject stale T1");
  assert.equal(getSpecialistTeam(scope, spawned.team.id, { homeDir })?.members[0]?.status, "running");
  assert.deepEqual(hooks.archivedIds, [], "reworked worker must remain unarchived");

  // Legitimate rework completion at T3 >= T2 closes team and archives worker.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: w1, lane: PROJECT, type: "done", text: "PASS: rework T3 complete", refs: [w1] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  const afterRecovery = getSpecialistTeam(scope, spawned.team.id, { homeDir });
  assert.equal(afterRecovery?.state, "closed", "legitimate T3 completion must close team");
  assert.equal(afterRecovery?.outcome, "completed");
  assert.equal(afterRecovery?.members[0]?.status, "done");
  assert.ok(hooks.archivedIds.includes(w1), "recovered worker archived after T3 completion");
  assert.deepEqual(hooks.archivedIds, [w1], "recovered worker archived exactly once after T3 completion");
  assert.ok(afterRecovery?.members[0]?.archivedAt, "member.archivedAt recorded after T3 completion");
});

test("rn-04785d96ee6a M1 (live legitimate recovery): deferred live completion succeeds once prompt log becomes readable", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };
  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";

  const w1 = "rn-m1live-legit01";
  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: w1, profile: "Implement", title: "Live Legit M1" },
    { homeDir, now: () => Date.parse(T0) },
  );
  agents.set(w1, {
    id: w1,
    title: "Live Legit M1",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    turns: 1,
    lastSeq: 5,
    promptLogUnavailable: true,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spawned.team.id },
  });

  const hooks = makeHooks();
  hooks.scanLogs(true);

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: w1, lane: PROJECT, type: "done", text: "PASS: legitimate T1 report", refs: [w1] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, spawned.team.id, { homeDir })?.state, "open", "deferred while promptLogUnavailable");
  assert.deepEqual(hooks.archivedIds, [], "not archived while promptLogUnavailable");

  // Prompt log becomes readable with T0 <= T1: reconcile settles completion and archives worker.
  const rec = agents.get(w1);
  delete rec.promptLogUnavailable;
  rec.lastPromptAt = T0;
  await hooks.reconcileSpecialistTeams();

  const settled = getSpecialistTeam(scope, spawned.team.id, { homeDir });
  assert.equal(settled?.state, "closed", "legitimate completion recovers once prompt log is readable");
  assert.equal(settled?.outcome, "completed");
  assert.equal(settled?.members[0]?.status, "done");
  assert.ok(hooks.archivedIds.includes(w1), "legitimate worker archived on recovery");
  assert.deepEqual(hooks.archivedIds, [w1], "legitimate worker archived exactly once on recovery");
  assert.ok(settled?.members[0]?.archivedAt, "member.archivedAt recorded on recovery");
});

test("rn-04785d96ee6a M1 (silent sweep): promptLogUnavailable defers silent completion & sweep archive, then distinguishes stale vs legitimate on recovery", async (t) => {
  const { homeDir, wtClean, agents, timelines, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const sweepNow = Date.parse("2027-01-01T12:00:00.000Z");
  const tStart = sweepNow - 8 * HOUR_MS;
  const tDone = sweepNow - 5 * HOUR_MS;
  const tRework = sweepNow - 4 * HOUR_MS;

  const wStale = "rn-m1sil-stale01";
  const wLegit = "rn-m1sil-legit01";
  const spStale = await recordChatDelegationSpawn(
    scope,
    { agentId: wStale, profile: "Implement", title: "Silent Stale" },
    { homeDir, now: () => tStart },
  );
  const spLegit = await recordChatDelegationSpawn(
    scope,
    { agentId: wLegit, profile: "Implement", title: "Silent Legit" },
    { homeDir, now: () => tStart },
  );

  for (const [id, teamId] of [[wStale, spStale.team.id], [wLegit, spLegit.team.id]]) {
    agents.set(id, {
      id,
      title: id,
      status: "idle",
      cwd: wtClean,
      archivedAt: null,
      createdAt: new Date(tStart).toISOString(),
      updatedAt: new Date(tDone).toISOString(),
      lastProgressAt: new Date(tDone).toISOString(),
      turns: 1,
      lastSeq: 6,
      promptLogUnavailable: true,
      wakeVersion: 1,
      wakeOrigins: [],
      labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamId },
    });
    timelines.set(id, [
      { item: { type: "user_message", text: "Complete task." } },
      { item: { type: "assistant_message", text: "PASS: silent done" }, turnEnd: true },
    ]);
  }

  const hooks = makeHooks();
  const report1 = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow });

  assert.equal(getSpecialistTeam(scope, spStale.team.id, { homeDir })?.state, "open", "stale silent worker team stays open while promptLogUnavailable");
  assert.equal(getSpecialistTeam(scope, spLegit.team.id, { homeDir })?.state, "open", "legit silent worker team stays open while promptLogUnavailable");
  assert.deepEqual(hooks.archivedIds, [], "neither silent worker archived while promptLogUnavailable");
  assert.ok(report1.kept["unverified-snapshot"].some((x) => x.id === wStale), "wStale kept as unverified-snapshot");
  assert.ok(report1.kept["unverified-snapshot"].some((x) => x.id === wLegit), "wLegit kept as unverified-snapshot");

  // Prompt log recovers: wStale was reworked at tRework > tDone; wLegit's prompt was at tStart < tDone.
  delete agents.get(wStale).promptLogUnavailable;
  agents.get(wStale).lastPromptAt = new Date(tRework).toISOString();
  delete agents.get(wLegit).promptLogUnavailable;
  agents.get(wLegit).lastPromptAt = new Date(tStart + 1_000).toISOString();

  const report2 = await hooks.sweepDoneWorkersReport({ apply: true, now: sweepNow + 60_000 });
  assert.equal(getSpecialistTeam(scope, spStale.team.id, { homeDir })?.state, "open", "reworked silent worker stays open after recovery");
  assert.equal(getSpecialistTeam(scope, spStale.team.id, { homeDir })?.members[0]?.status, "running");
  assert.ok(report2.kept["recent-turn"].some((x) => x.id === wStale), "wStale kept as recent-turn");
  assert.ok(!hooks.archivedIds.includes(wStale), "wStale not archived");

  assert.equal(getSpecialistTeam(scope, spLegit.team.id, { homeDir })?.state, "closed", "legitimate silent worker closes team on recovery");
  assert.equal(getSpecialistTeam(scope, spLegit.team.id, { homeDir })?.outcome, "completed");
  assert.ok(hooks.archivedIds.includes(wLegit), "wLegit archived on recovery");
});

test("rn-04785d96ee6a M1 (archive guard): two missing timestamps with promptLogUnavailable defer archive, then recovery archives", async (t) => {
  const { wtClean, classicLogFile, agents, makeHooks } = setupSandbox(t);
  const T0 = "2027-01-01T03:00:00.000Z";
  const T1 = "2027-01-01T03:02:00.000Z";

  // Classic-team workers so noteWorkerDone sets doneReported without recordSpecialistReportOutcome
  // clearing it, exercising archiveDeliveredWorker's own promptLogUnavailable guard directly.
  const wTwoMissing = "rn-m1arch-twomiss";
  agents.set(wTwoMissing, {
    id: wTwoMissing,
    title: "Two Missing Timestamps Worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    turns: 1,
    lastSeq: 5,
    promptLogUnavailable: true, // BOTH snap (s) and re-read (fresh) have missing lastPromptAt + promptLogUnavailable: true
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: CLASSIC_PROJECT, lane: "main" },
  });

  // Worker whose first snap has valid lastPromptAt, but second snap (fresh) loses prompt log evidence.
  const wSecondMissing = "rn-m1arch-2ndmiss";
  agents.set(wSecondMissing, {
    id: wSecondMissing,
    title: "Second Snap Missing Prompt Log",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    lastPromptAt: T0,
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: CLASSIC_PROJECT, lane: "main" },
  });

  let secondRefreshCount = 0;
  let simulateSecondSnapUnavailable = true;
  const hooks = makeHooks({}, {
    refreshOverride: async (id) => {
      if (id !== wSecondMissing || !simulateSecondSnapUnavailable) return undefined;
      secondRefreshCount++;
      const base = agents.get(id);
      // On turn_ended: labelsFor calls refresh (1), archiveDeliveredWorker s calls refresh (2), fresh calls refresh (3).
      if (secondRefreshCount >= 3) {
        const { lastPromptAt: _omit, ...rest } = base;
        return { agent: { ...rest, promptLogUnavailable: true, labels: { ...base.labels } } };
      }
      return undefined;
    },
  });
  hooks.scanLogs(true);

  appendFileSync(
    classicLogFile,
    JSON.stringify({ ts: T1, agent: wTwoMissing, lane: "main", type: "done", text: "PASS: done", refs: [wTwoMissing] }) + "\n" +
    JSON.stringify({ ts: T1, agent: wSecondMissing, lane: "main", type: "done", text: "PASS: done", refs: [wSecondMissing] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();

  // Trigger closeFinishedWorker via turn_ended for both workers.
  secondRefreshCount = 0;
  await hooks.emit("agent.turn_ended", { agent: agents.get(wTwoMissing), turnId: "t1", outcome: { kind: "completed" } });
  await hooks.emit("agent.turn_ended", { agent: agents.get(wSecondMissing), turnId: "t1", outcome: { kind: "completed" } });

  assert.deepEqual(hooks.archivedIds, [], "archiveDeliveredWorker must defer archive when both or fresh snap lack prompt log evidence");

  // Recover prompt log for both workers and verify legitimate archive succeeds.
  delete agents.get(wTwoMissing).promptLogUnavailable;
  agents.get(wTwoMissing).lastPromptAt = T0;
  simulateSecondSnapUnavailable = false;

  await hooks.emit("agent.turn_ended", { agent: agents.get(wTwoMissing), turnId: "t1", outcome: { kind: "completed" } });
  await hooks.emit("agent.turn_ended", { agent: agents.get(wSecondMissing), turnId: "t1", outcome: { kind: "completed" } });

  assert.ok(hooks.archivedIds.includes(wTwoMissing), "wTwoMissing archives once prompt log recovers");
  assert.ok(hooks.archivedIds.includes(wSecondMissing), "wSecondMissing archives once prompt log recovers");
  assert.equal(hooks.archivedIds.filter((id) => id === wTwoMissing).length, 1, "wTwoMissing archived exactly once");
  assert.equal(hooks.archivedIds.filter((id) => id === wSecondMissing).length, 1, "wSecondMissing archived exactly once");
});

test("concurrent auto-close vs reconcile: serializes per-agent archive, recovers after stale in-flight snap, and archives exactly once", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };
  const T0 = "2027-01-01T04:00:00.000Z";
  const T1 = "2027-01-01T04:02:00.000Z";
  const T2 = "2027-01-01T04:05:00.000Z";

  // Case A: an in-flight archiveDeliveredWorker (paused inside archiveAgent) overlaps with reconcileSpecialistTeams.
  // reconcileSpecialistTeams must wait for the in-flight archive to finish, record member.archivedAt, and archive exactly once.
  const wOverlap = "rn-m1race-ovlp01";
  const spOverlap = await recordChatDelegationSpawn(
    scope,
    { agentId: wOverlap, profile: "Implement", title: "Overlap Race" },
    { homeDir, now: () => Date.parse(T0) },
  );
  agents.set(wOverlap, {
    id: wOverlap,
    title: "Overlap Race",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    lastPromptAt: T0,
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spOverlap.team.id },
  });

  let releaseArchive;
  let notifyArchiveEntered;
  const archiveEnteredP = new Promise((resolve) => { notifyArchiveEntered = resolve; });
  const archiveGate = new Promise((resolve) => { releaseArchive = resolve; });

  const hooksA = makeHooks({
    archiveAgent: async (id) => {
      if (id === wOverlap) {
        notifyArchiveEntered();
        await archiveGate;
      }
      hooksA.archivedIds.push(id);
      const a = agents.get(id);
      if (a) {
        a.archivedAt = new Date().toISOString();
        a.status = "closed";
      }
      await hooksA.emit("agent.archived", { agentId: id, agent: a });
    },
  });
  hooksA.scanLogs(true);
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: wOverlap, lane: PROJECT, type: "done", text: "PASS: overlap done", refs: [wOverlap] }) + "\n",
    "utf8",
  );
  hooksA.scanLogs(false);
  // Wait deterministically until the live archive attempt enters archiveAgent (no sleep).
  await archiveEnteredP;
  let reconcileDone = false;
  const reconcileP = hooksA.reconcileSpecialistTeams().then(() => { reconcileDone = true; });
  // Yield a microtask turn: reconcile must stay pending while archiveAgent is still in flight.
  await Promise.resolve();
  assert.equal(reconcileDone, false, "reconcile must wait for in-flight archive to finish");
  releaseArchive();
  await Promise.all([reconcileP, hooksA.flushSpecialists()]);

  const settledA = getSpecialistTeam(scope, spOverlap.team.id, { homeDir });
  assert.equal(settledA?.state, "closed");
  assert.equal(settledA?.outcome, "completed");
  assert.ok(settledA?.members[0]?.archivedAt, "member.archivedAt set after serialized archive");
  assert.deepEqual(hooksA.archivedIds, [wOverlap], "overlapping live + reconcile archives wOverlap exactly once");

  // Case B: stale in-flight auto-close sees promptLogUnavailable: true (paused in refresh), then prompt log recovers
  // before reconcile runs -> reconcile must wait for the stale attempt to exit and then archive once on fresh snapshot.
  const wRecover = "rn-m1race-recv01";
  const spRecover = await recordChatDelegationSpawn(
    scope,
    { agentId: wRecover, profile: "Implement", title: "Stale Inflight Recovery" },
    { homeDir, now: () => Date.parse(T0) },
  );
  agents.set(wRecover, {
    id: wRecover,
    title: "Stale Inflight Recovery",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    promptLogUnavailable: true,
    turns: 1,
    lastSeq: 5,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: spRecover.team.id },
  });

  // Also test Case C: classic worker whose stale T1 done wake delivers AFTER rework lastPromptAt = T2 > T1 must not archive.
  const wStaleWake = "rn-m1race-stlwk1";
  agents.set(wStaleWake, {
    id: wStaleWake,
    title: "Stale Wake Worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T2,
    lastPromptAt: T2,
    turns: 2,
    lastSeq: 7,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT },
  });

  let holdNextRecoverSnap = false;
  let notifyStaleSnapEntered;
  const staleSnapEnteredP = new Promise((resolve) => { notifyStaleSnapEntered = resolve; });
  let releaseStaleSnap;
  const staleSnapGate = new Promise((resolve) => { releaseStaleSnap = resolve; });

  const hooksB = makeHooks({}, {
    onSend: async () => {
      // Armed right as the lead wake delivers, immediately before finalizeDeliveredPlain calls archiveDeliveredWorker.
      holdNextRecoverSnap = true;
    },
    refreshOverride: async (id) => {
      if (id === wRecover && holdNextRecoverSnap) {
        holdNextRecoverSnap = false;
        notifyStaleSnapEntered();
        await staleSnapGate;
        const base = agents.get(id);
        const { lastPromptAt: _omit, ...rest } = base;
        return { agent: { ...rest, promptLogUnavailable: true, labels: { ...base.labels } } };
      }
      return undefined;
    },
  });
  hooksB.scanLogs(true);
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: wRecover, lane: PROJECT, type: "done", text: "PASS: recover done", refs: [wRecover] }) + "\n" +
    JSON.stringify({ ts: T1, agent: wStaleWake, lane: PROJECT, type: "done", text: "PASS: stale T1 done", refs: [wStaleWake] }) + "\n",
    "utf8",
  );
  hooksB.scanLogs(false);
  await hooksB.flushSpecialists();
  assert.deepEqual(hooksB.archivedIds, [], "neither wRecover (unavailable) nor wStaleWake (reworked) archived");

  // Wait deterministically for finalizeDeliveredPlain to enter archiveDeliveredWorker for wRecover
  // on a stale promptLogUnavailable snapshot, then recover prompt log and invoke reconcile concurrently.
  await staleSnapEnteredP;
  delete agents.get(wRecover).promptLogUnavailable;
  agents.get(wRecover).lastPromptAt = T0;
  let reconcileBDone = false;
  const recP = hooksB.reconcileSpecialistTeams().then(() => { reconcileBDone = true; });
  await Promise.resolve();
  assert.equal(reconcileBDone, false, "reconcile must wait for in-flight stale archive attempt to finish");
  releaseStaleSnap();
  await recP;

  const settledB = getSpecialistTeam(scope, spRecover.team.id, { homeDir });
  assert.equal(settledB?.state, "closed");
  assert.equal(settledB?.outcome, "completed");
  assert.ok(settledB?.members[0]?.archivedAt, "recovered member.archivedAt set");
  assert.deepEqual(hooksB.archivedIds, [wRecover], "wRecover archived exactly once and wStaleWake stayed unarchived");
});
