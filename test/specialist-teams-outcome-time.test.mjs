// Focused reproduction & regression tests for rn-4c70ffef2a08 (M2):
// - Undated abandoned/failed/cancelled/blocked events must not regress a recorded `done`
//   outcome or invent freshness in specialist-teams.mjs or agent-duties.ts hook paths.
// - Stale, equal, and invalid/ambiguous timestamps fail closed without mutating `done`
//   (and invalid hook timestamps fail closed on running members without polluting recovery).
// - Valid strictly newer timestamped failures/cancellations/abandonments and subsequent
//   recovery succeed using the trustworthy event timestamp (never invented wall-clock now).
// - Runner lifecycle forwarding preserves `ev.ts` on `turn_ended` and `abandoned` events.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startRunnerLifecycle, stopRunnerLifecycle } from "../server/backend/runner-lifecycle.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  addSpecialistMember,
  getSpecialistTeam,
  listSpecialistSyncFailures,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  recordSpecialistMemberOutcome,
  SPECIALIST_TEAM_ERROR_CODES,
} from "../server/specialist-teams.mjs";

const PROJECT = "outcome-time";

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function setupSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-outcome-time-"));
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
      teams: [{ id: PROJECT, name: "Outcome Time", controller: "one-chat", paths: [repoDir], lanes: [] }],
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

  agents.set("rn-lead00000001", {
    id: "rn-lead00000001",
    title: "Outcome Time Lead",
    status: "idle",
    cwd: repoDir,
    archivedAt: null,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: PROJECT, lane: PROJECT },
  });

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
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  });

  const makeHooks = () => {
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
      archivedIds,
      scanLogs: (baseline = false) => stop.scanLogs(baseline),
      flushSpecialists: () => stop.flushSpecialists(),
    };
  };

  return { homeDir, wtClean, logFile, agents, makeHooks };
}

test("M2 unit: undated, equal, older, and invalid outcomes cannot regress done; strictly newer failures and recovery succeed", async (t) => {
  const { homeDir } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T4 = "2027-01-01T01:08:00.000Z";
  const T_LATER_WALL = "2027-01-01T02:00:00.000Z";

  const wA = "rn-m2u-workerA1";
  const wB = "rn-m2u-workerB1";
  const opened = await recordChatDelegationSpawn(
    scope,
    { agentId: wA, profile: "Implement", title: "Worker A" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await addSpecialistMember(
    scope,
    opened.team.id,
    { memberId: wB, role: "implementer", profile: "Implement", title: "Worker B", agentId: wB },
    { homeDir, now: () => Date.parse(T0) },
  );

  // Worker A completes at T2 (team remains open because Worker B is running).
  const doneRes = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "done", summary: "PASS at T2", ts: T2 },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T2) },
  );
  assert.equal(doneRes.autoClosed, false);
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members[0]?.status, "done");

  // 1. Undated failed / cancelled / blocked / abandoned must NOT regress done (via both APIs).
  for (const input of [
    { status: "failed", summary: "undated failed" },
    { status: "failed", summary: "undated abandoned", final: true },
    { status: "cancelled", summary: "undated cancelled" },
    { status: "blocked", summary: "undated blocked" },
  ]) {
    const chatRes = await recordChatDelegationOutcome(
      scope,
      wA,
      input,
      { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
    );
    assert.equal(chatRes.stale, true, `chat undated ${input.status} must be stale over done`);

    const directRes = await recordSpecialistMemberOutcome(
      scope,
      opened.team.id,
      wA,
      input,
      { homeDir, now: () => Date.parse(T_LATER_WALL) },
    );
    assert.equal(directRes.stale, true, `direct undated ${input.status} must be stale over done`);
  }

  // 2. Older (T1) and equal (T2) timestamped failures/cancellations must NOT regress done.
  for (const badTs of [T1, T2]) {
    for (const st of ["failed", "cancelled", "blocked"]) {
      const res = await recordChatDelegationOutcome(
        scope,
        wA,
        { status: st, summary: `${st} at ${badTs}`, ts: badTs },
        { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
      );
      assert.equal(res.stale, true, `${st} at ${badTs} must be stale over done at ${T2}`);
    }
  }

  // 3. Invalid / conflicting timestamps fail closed in both direct and chat APIs.
  for (const badInput of [
    { status: "failed", summary: "garbage", ts: "not-a-date" },
    { status: "cancelled", summary: "tz-less", ts: "2027-01-01T01:09:00" },
    { status: "failed", summary: "rollover", ts: "2027-02-31T01:09:00.000Z" },
    { status: "failed", summary: "non-positive", ts: 0 },
    { status: "failed", summary: "conflict", ts: T3, reportedAt: T1 },
  ]) {
    await assert.rejects(
      () => recordSpecialistMemberOutcome(scope, opened.team.id, wA, badInput, { homeDir, now: () => Date.parse(T_LATER_WALL) }),
      (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.INVALID,
    );
  }

  // Verify done at T2 is completely untouched.
  const stillDone = getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(stillDone?.status, "done");
  assert.equal(stillDone?.completedAt, T2);
  assert.equal(stillDone?.summary, "PASS at T2");
  assert.equal(stillDone?.final, undefined);

  // 4. Valid strictly newer failure at T3 succeeds and stamps T3 (NOT T_LATER_WALL).
  const newerFail = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "failed", summary: "follow-up turn failed at T3", ts: T3 },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
  );
  assert.equal(newerFail.stale, undefined);
  const afterNewerFail = getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(afterNewerFail?.status, "failed");
  assert.equal(afterNewerFail?.completedAt, T3, "must record trustworthy T3, not wall-clock T_LATER_WALL");

  // 5. Undated done cannot recover from failed at T3 (no invented freshness).
  const undatedRecovery = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "done", summary: "undated recovery" },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
  );
  assert.equal(undatedRecovery.stale, true, "undated done must not overwrite failed without trustworthy timestamp");
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.agentId === wA)?.status, "failed");

  // 6. Undated final: true settlement on already-failed member preserves completedAt=T3.
  const settleSame = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "failed", summary: "abandoned after failure", final: true },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
  );
  assert.equal(settleSame.stale, undefined);
  const afterSettle = getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(afterSettle?.status, "failed");
  assert.equal(afterSettle?.final, true);
  assert.equal(afterSettle?.completedAt, T3, "undated same-status final settlement must preserve T3");

  // 7. Valid recovery at T4 > T3 succeeds and clears final.
  const recovery = await recordChatDelegationOutcome(
    scope,
    wA,
    { status: "done", summary: "recovered at T4", ts: T4 },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_LATER_WALL) },
  );
  assert.equal(recovery.stale, undefined);
  const afterRecovery = getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(afterRecovery?.status, "done");
  assert.equal(afterRecovery?.completedAt, T4);
  assert.equal(afterRecovery?.final, undefined);
});

test("M2 hook paths (agent-duties.ts 8755, 8487, 8514): undated/stale/invalid events do not regress done; valid newer events and recovery succeed", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const nowMs = Date.now();
  const T0 = new Date(nowMs - 10 * 60_000).toISOString();
  const T1 = new Date(nowMs - 6 * 60_000).toISOString();
  const T2 = new Date(nowMs - 4 * 60_000).toISOString();
  const T3 = new Date(nowMs - 2 * 60_000).toISOString();
  const T4 = new Date(nowMs - 1 * 60_000).toISOString();
  const T5 = new Date(nowMs - 30_000).toISOString();

  // 2-member team so team stays open after wA completes.
  const wA = "rn-m2h-workerA1";
  const wB = "rn-m2h-workerB1";
  const opened = await recordChatDelegationSpawn(
    scope,
    { agentId: wA, profile: "Implement", title: "Hook Worker A" },
    { homeDir, now: () => Date.parse(T0) },
  );
  const teamId = opened.team.id;
  await addSpecialistMember(
    scope,
    teamId,
    { memberId: wB, role: "implementer", profile: "Implement", title: "Hook Worker B", agentId: wB },
    { homeDir, now: () => Date.parse(T0) },
  );

  // Separate running worker to verify invalid timestamps fail closed on running members too,
  // while undated events on running members still record normally.
  const wRun = "rn-m2h-running1";
  const openedRun = await recordChatDelegationSpawn(
    scope,
    { agentId: wRun, profile: "Implement", title: "Hook Running Worker" },
    { homeDir, now: () => Date.parse(T0) },
  );

  for (const [id, tid] of [[wA, teamId], [wB, teamId], [wRun, openedRun.team.id]]) {
    agents.set(id, {
      id,
      title: id,
      status: "idle",
      cwd: wtClean,
      archivedAt: null,
      createdAt: T0,
      updatedAt: new Date(nowMs).toISOString(), // Deliberately newer than T2 to prove agent.updatedAt is NEVER trusted!
      turns: 1,
      lastSeq: 4,
      wakeVersion: 1,
      wakeOrigins: [],
      labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tid },
    });
  }

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  hooks.scanLogs(true);

  // Mark wA done at T2 via authoritative [done] log entry.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T2, agent: wA, lane: PROJECT, type: "done", text: "PASS: A finished at T2", refs: [wA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA)?.status, "done");
  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA)?.completedAt, T2);

  // 1. Undated turn_ended(failed), turn_ended(cancelled), and agent.abandoned MUST NOT regress done!
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wA),
    turnId: "t-undated-fail",
    outcome: { kind: "failed", error: { message: "undated failed turn" } },
  });
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wA),
    turnId: "t-undated-cancel",
    outcome: { kind: "cancelled" },
  });
  await hooks.emit("agent.abandoned", { agentId: wA });
  await hooks.flushSpecialists();

  let mA = getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(mA?.status, "done", "undated failed/cancelled/abandoned hooks must not regress done");
  assert.equal(mA?.completedAt, T2);
  assert.equal(mA?.final, undefined);

  // 2. Stale (T1) and equal (T2) timestamped hook events MUST NOT regress done!
  for (const staleTs of [Date.parse(T1), T2]) {
    await hooks.emit("agent.turn_ended", {
      agent: agents.get(wA),
      turnId: "t-stale-fail",
      outcome: { kind: "failed", error: { message: "stale fail" } },
      ts: staleTs,
    });
    await hooks.emit("agent.turn_ended", {
      agent: agents.get(wA),
      turnId: "t-stale-cancel",
      outcome: { kind: "cancelled" },
      ts: staleTs,
    });
    await hooks.emit("agent.abandoned", { agentId: wA, ts: staleTs });
  }
  await hooks.flushSpecialists();

  mA = getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(mA?.status, "done", "stale/equal timestamped hooks must not regress done");
  assert.equal(mA?.completedAt, T2);

  // 3. Invalid / conflicting timestamps fail closed on BOTH done and running workers with zero sync failures.
  const invalidPayloads = [
    { ts: "not-a-date" },
    { ts: "2027-01-01T01:05:00" },
    { ts: "2027-02-31T01:05:00.000Z" },
    { ts: -1 },
    { ts: T3, completedAt: T1 },
  ];
  for (const bad of invalidPayloads) {
    await hooks.emit("agent.turn_ended", {
      agent: agents.get(wA),
      turnId: "t-bad-fail",
      outcome: { kind: "failed", error: { message: "bad ts fail" } },
      ...bad,
    });
    await hooks.emit("agent.turn_ended", {
      agent: agents.get(wRun),
      turnId: "t-bad-run-cancel",
      outcome: { kind: "cancelled" },
      ...bad,
    });
    await hooks.emit("agent.abandoned", { agentId: wRun, ...bad });
  }
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA)?.status, "done");
  assert.equal(getSpecialistTeam(scope, openedRun.team.id, { homeDir })?.members[0]?.status, "running", "invalid ts must fail closed on running worker");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0, "invalid hook ts must not pollute recovery journal");

  // 4. Undated turn_ended(failed) on a still-running worker still records failure normally.
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wRun),
    turnId: "t-run-undated-fail",
    outcome: { kind: "failed", error: { message: "running worker failed without ts" } },
  });
  await hooks.flushSpecialists();
  assert.equal(getSpecialistTeam(scope, openedRun.team.id, { homeDir })?.members[0]?.status, "failed");

  // 5. Valid strictly newer turn_ended(failed) with numeric epoch ms (T3 > T2) updates wA and stamps T3!
  await hooks.emit("agent.turn_ended", {
    agent: agents.get(wA),
    turnId: "t-newer-fail",
    outcome: { kind: "failed", error: { message: "follow-up turn failed at T3" } },
    ts: Date.parse(T3),
  });
  await hooks.flushSpecialists();
  mA = getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(mA?.status, "failed", "valid newer failure at T3 must update member");
  assert.equal(mA?.completedAt, T3, "completedAt must be exact T3, not wall-clock now");

  // 6. Valid later recovery at T4 > T3 restores wA to done, then valid newer abandoned at T5 > T4 marks failed+final.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T4, agent: wA, lane: PROJECT, type: "done", text: "PASS: recovered at T4", refs: [wA] }) + "\n",
    "utf8",
  );
  hooks.scanLogs(false);
  await hooks.flushSpecialists();
  mA = getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(mA?.status, "done");
  assert.equal(mA?.completedAt, T4);

  await hooks.emit("agent.abandoned", { agentId: wA, ts: Date.parse(T5) });
  await hooks.flushSpecialists();
  mA = getSpecialistTeam(scope, teamId, { homeDir })?.members.find((m) => m.agentId === wA);
  assert.equal(mA?.status, "failed", "valid newer abandoned at T5 > T4 must succeed");
  assert.equal(mA?.final, true);
  assert.equal(mA?.completedAt, T5);
});

test("M2 runner-lifecycle forwarding: forwards ev.ts on turn_ended and abandoned without inventing missing timestamps", async (t) => {
  const emitted = [];
  let listener = null;
  const fakeRunner = {
    enableCatchUp: async () => {},
    subscribeEvents: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    attachHooks: async () => ({
      emit: async (hook, payload) => {
        emitted.push({ hook, payload });
      },
    }),
    detachHooks: () => {},
  };

  t.after(async () => {
    await stopRunnerLifecycle();
  });
  await startRunnerLifecycle({ runner: fakeRunner, startWatcher: false });

  const T_END = Date.parse("2027-01-01T01:05:00.000Z");
  const T_ABANDON = Date.parse("2027-01-01T01:06:00.000Z");

  listener({
    kind: "turn_ended",
    agentId: "rn-fwd0000001",
    agent: { id: "rn-fwd0000001", status: "idle" },
    turnId: "7",
    outcome: { kind: "failed", error: { message: "boom" } },
    ts: T_END,
  });
  listener({
    kind: "abandoned",
    agentId: "rn-fwd0000001",
    agent: { id: "rn-fwd0000001", status: "lost" },
    ts: T_ABANDON,
  });
  listener({
    kind: "abandoned",
    agentId: "rn-fwd0000002",
    agent: { id: "rn-fwd0000002", status: "lost" },
  });

  // Drain async dispatch chain.
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(emitted.length, 3);
  assert.equal(emitted[0].hook, "agent.turn_ended");
  assert.equal(emitted[0].payload.ts, T_END);
  assert.equal(emitted[1].hook, "agent.abandoned");
  assert.equal(emitted[1].payload.ts, T_ABANDON);
  assert.equal(emitted[2].hook, "agent.abandoned");
  assert.equal("ts" in emitted[2].payload, false, "missing ev.ts must remain absent, never invented");
});
