// Focused reproduction & regression tests for rn-687aa7d81175 (M3 + L7):
// - M3: Old done/failed report at T1 followed by newer rework prompt at T2 (agent.lastPromptAt)
//   then restart must NOT replay stale reports in agent-duties getDoneReport, specialist-teams
//   reconciliation (step 2), or stored recovery journal replay (step 1). Prevents premature team
//   close, worker archive, or commitment settlement, while allowing legitimate later completion T3 >= T2.
// - L7: Malformed chat-outcome recovery journal entries without valid outcomeInput must never
//   synthesize { status: "done" }.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addCommitment, listCommitments } from "../server/commitments.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  getSpecialistTeam,
  isFreshDoneReplay,
  isFreshOutcomeReplay,
  listSpecialistSyncFailures,
  reconcileSpecialistTeams,
  recordChatDelegationSpawn,
  recordSpecialistSyncFailure,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-rework-replay";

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

function makeUnitSandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-rework-replay-unit-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const scope = { teamId: PROJECT, laneId: PROJECT };
  return { homeDir, scope };
}

function makeChatAgent(id, overrides = {}) {
  return {
    id,
    status: "idle",
    archivedAt: null,
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement" },
    ...overrides,
  };
}

function setupHookSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-rework-replay-hook-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  const briefRoot = join(sandbox, "briefs");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(briefRoot, { recursive: true });

  const repoDir = join(sandbox, "repo");
  const wtClean = join(sandbox, "wt-clean");
  runGit(sandbox, "init", "-q", "-b", "main", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-rework", wtClean, "main");

  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  writeFileSync(
    teamsFile,
    JSON.stringify({
      teams: [{ id: PROJECT, name: "Rework Replay", controller: "one-chat", paths: [repoDir], lanes: [] }],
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
    title: "Rework Lead",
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
      archivedIds,
      reconcileSpecialistTeams: () => stop.reconcileSpecialistTeams(),
      flushSpecialists: () => stop.flushSpecialists(),
    };
  };

  return { homeDir, wtClean, logFile, agents, makeHooks };
}

test("M3 hook repro (agent-duties getDoneReport): old done T1 followed by rework prompt T2 then restart stays open without premature close or commitment settlement; later T3 completes cleanly", async (t) => {
  const { homeDir, wtClean, logFile, agents, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z"; // old done / fail
  const T2 = "2027-01-01T01:05:00.000Z"; // newer rework prompt
  const T3 = "2027-01-01T01:08:00.000Z"; // legitimate later completion

  const cmt = (await addCommitment(
    scope,
    { kind: "idea", title: "Deliver rework cleanly", sourceMsgId: "m3-rework-1", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;

  // Worker 1: non-silent done at T1, then rework prompt at T2.
  const workerDoneId = "rn-m3h-done001";
  const teamDone = (await recordChatDelegationSpawn(
    scope,
    { agentId: workerDoneId, profile: "Implement", title: "Rework worker", commitmentIds: [cmt.id] },
    { homeDir, now: () => Date.parse(T0) },
  )).team;

  // Worker 2: non-silent FAIL at T1, then rework prompt at T2.
  const workerFailId = "rn-m3h-fail001";
  const teamFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: workerFailId, profile: "Implement", title: "Rework after fail" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;

  agents.set(workerDoneId, {
    id: workerDoneId,
    title: "Rework worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T2,
    lastPromptAt: T2,
    lastSeq: 6,
    turns: 2,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamDone.id },
  });
  agents.set(workerFailId, {
    id: workerFailId,
    title: "Rework after fail",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T2,
    lastPromptAt: T2,
    lastSeq: 6,
    turns: 2,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: teamFail.id },
  });

  // Old T1 log entries written before the T2 rework prompt.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: workerDoneId, lane: PROJECT, type: "done", text: "PASS: first pass before rework" }) + "\n" +
    JSON.stringify({ ts: T1, agent: workerFailId, lane: PROJECT, type: "done", text: "FAIL: first pass failed before rework" }) + "\n",
    "utf8",
  );

  // Simulated server restart #1: boot reconcile sees old T1 reports + newer lastPromptAt = T2.
  const hooks1 = makeHooks();
  t.after(() => hooks1.stop());
  await hooks1.reconcileSpecialistTeams();
  await hooks1.flushSpecialists();

  const afterRestartDone = getSpecialistTeam(scope, teamDone.id, { homeDir });
  assert.equal(afterRestartDone?.state, "open", "team with old done T1 and rework prompt T2 must stay open");
  assert.equal(afterRestartDone?.outcome, null, "no premature completed outcome");
  assert.equal(afterRestartDone?.members[0]?.status, "running", "member must stay running");

  const afterRestartFail = getSpecialistTeam(scope, teamFail.id, { homeDir });
  assert.equal(afterRestartFail?.state, "open", "team with old FAIL T1 and rework prompt T2 must stay open");
  assert.equal(afterRestartFail?.members[0]?.status, "running", "stale T1 FAIL must not mark reworked member failed");

  assert.deepEqual(hooks1.archivedIds, [], "neither worker archived prematurely");
  assert.equal(
    readJsonl(logFile).some((e) => e.agent === "plugin" && e.type === "done" && String(e.text ?? "").includes(teamDone.id)),
    false,
    "no premature specialist-team close history log emitted",
  );
  assert.equal(listCommitments(scope, { open: true }, { rootDir: homeDir }).length, 1, "commitment stays open/unsettled");

  // Legitimate later completion at T3 > T2, followed by restart #2.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: workerDoneId, lane: PROJECT, type: "done", text: "PASS: rework complete" }) + "\n",
    "utf8",
  );
  const hooks2 = makeHooks();
  t.after(() => hooks2.stop());
  await hooks2.reconcileSpecialistTeams();
  await hooks2.flushSpecialists();

  const afterT3 = getSpecialistTeam(scope, teamDone.id, { homeDir });
  assert.equal(afterT3?.state, "closed", "legitimate T3 completion closes team");
  assert.equal(afterT3?.outcome, "completed");
  assert.equal(afterT3?.members[0]?.status, "done");
  assert.equal(afterT3?.members[0]?.completedAt, T3);
  assert.deepEqual(hooks2.archivedIds, [workerDoneId], "finished worker archived after T3 completion");
  assert.equal(
    readJsonl(logFile).some((e) => e.agent === "plugin" && e.type === "done" && String(e.text ?? "").includes(teamDone.id)),
    true,
    "completion history log emitted only after legitimate T3 completion",
  );
});

test("M3 specialist-teams.mjs step 2 reconciliation & helpers: guard stale/undated done and failed reports against lastPromptAt, allow T3 >= T2", async (t) => {
  const { homeDir, scope } = makeUnitSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:05:00.000Z";
  const T3 = "2027-01-01T01:08:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";

  // Direct helper checks (ISO string, numeric epoch ms, timezone offset, undated).
  const runningMember = { status: "running", startedAt: T0, completedAt: null };
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { status: "idle", lastPromptAt: T2 }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { status: "idle", lastPromptAt: Date.parse(T2) }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done" }, { status: "idle", lastPromptAt: T2 }), false);
  assert.equal(isFreshOutcomeReplay(runningMember, { status: "failed", ts: T1 }, { status: "idle", lastPromptAt: T2 }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T2 }, { status: "idle", lastPromptAt: T2 }), true);
  assert.equal(
    isFreshDoneReplay(runningMember, { status: "done", ts: "2026-12-31T20:08:00-05:00" }, { status: "idle", lastPromptAt: T2 }),
    true,
  );

  const wStaleDone = "rn-m3s2-done01";
  const wUndated = "rn-m3s2-undat1";
  const wStaleFail = "rn-m3s2-fail01";
  const wFresh = "rn-m3s2-fresh1";

  const tStaleDone = (await recordChatDelegationSpawn(
    scope,
    { agentId: wStaleDone, profile: "Implement", title: "Stale done", commitmentIds: ["cmt_rework_1"] },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tUndated = (await recordChatDelegationSpawn(
    scope,
    { agentId: wUndated, profile: "Implement", title: "Undated done" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tStaleFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: wStaleFail, profile: "Implement", title: "Stale fail" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tFresh = (await recordChatDelegationSpawn(
    scope,
    { agentId: wFresh, profile: "Implement", title: "Fresh later done", commitmentIds: ["cmt_fresh_1"] },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  const agents = new Map([
    [wStaleDone, makeChatAgent(wStaleDone, { status: "idle", lastPromptAt: T2 })],
    [wUndated, makeChatAgent(wUndated, { status: "idle", lastPromptAt: Date.parse(T2) })],
    [wStaleFail, makeChatAgent(wStaleFail, { status: "idle", lastPromptAt: T2 })],
    [wFresh, makeChatAgent(wFresh, { status: "idle", lastPromptAt: T2 })],
  ]);

  const reports = new Map([
    [wStaleDone, { status: "done", summary: "PASS stale T1", ts: T1 }],
    [wUndated, { status: "done", summary: "PASS undated" }],
    [wStaleFail, { status: "failed", summary: "FAIL stale T1", ts: T1 }],
    [wFresh, { status: "done", summary: "PASS fresh T3", ts: T3 }],
  ]);

  const archived = [];
  const logged = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
    appendLog: async (entry) => {
      logged.push(entry);
    },
  });

  assert.equal(getSpecialistTeam(scope, tStaleDone, { homeDir })?.state, "open");
  assert.equal(getSpecialistTeam(scope, tStaleDone, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tUndated, { homeDir })?.state, "open");
  assert.equal(getSpecialistTeam(scope, tUndated, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tStaleFail, { homeDir })?.state, "open");
  assert.equal(getSpecialistTeam(scope, tStaleFail, { homeDir })?.members[0]?.status, "running");

  const afterFresh = getSpecialistTeam(scope, tFresh, { homeDir });
  assert.equal(afterFresh?.state, "closed");
  assert.equal(afterFresh?.outcome, "completed");
  assert.equal(afterFresh?.members[0]?.status, "done");
  assert.equal(afterFresh?.members[0]?.completedAt, T3);

  assert.deepEqual(archived, [wFresh], "only legitimately completed T3 worker archived");
  assert.equal(
    logged.some((e) => e.type === "done" && Array.isArray(e.commitmentIds) && e.commitmentIds.includes("cmt_rework_1")),
    false,
    "stale team commitment not settled",
  );
  assert.equal(
    logged.some((e) => e.type === "done" && Array.isArray(e.commitmentIds) && e.commitmentIds.includes("cmt_fresh_1")),
    true,
    "fresh team commitment history logged",
  );
});

test("M3 stored recovery journal replay (step 1): guards chat-outcome against lastPromptAt and transient getAgent failures, allows T3 >= T2", async (t) => {
  const { homeDir, scope } = makeUnitSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:05:00.000Z";
  const T3 = "2027-01-01T01:08:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";

  const wOwnTs = "rn-m3j-ownts1";
  const wFirstFail = "rn-m3j-ffail1";
  const wStaleFail = "rn-m3j-sfail1";
  const wTransient = "rn-m3j-trans1";
  const wFresh = "rn-m3j-fresh1";

  const tOwnTs = (await recordChatDelegationSpawn(
    scope,
    { agentId: wOwnTs, profile: "Implement", title: "Journal own ts T1", commitmentIds: ["cmt_j_1"] },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tFirstFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: wFirstFail, profile: "Implement", title: "Journal firstFailedAt T1" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tStaleFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: wStaleFail, profile: "Implement", title: "Journal stale fail T1" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tTransient = (await recordChatDelegationSpawn(
    scope,
    { agentId: wTransient, profile: "Implement", title: "Journal transient getAgent" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tFresh = (await recordChatDelegationSpawn(
    scope,
    { agentId: wFresh, profile: "Implement", title: "Journal fresh T3" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  // Queue journal entries from T1 (and one fresh from T3).
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tOwnTs,
      agentId: wOwnTs,
      error: "transient lock",
      payload: { agentId: wOwnTs, specialistTeamId: tOwnTs, outcomeInput: { status: "done", summary: "PASS T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tFirstFail,
      agentId: wFirstFail,
      error: "transient lock",
      payload: { agentId: wFirstFail, specialistTeamId: tFirstFail, outcomeInput: { status: "done", summary: "PASS T1 no own ts" } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tStaleFail,
      agentId: wStaleFail,
      error: "transient lock",
      payload: { agentId: wStaleFail, specialistTeamId: tStaleFail, outcomeInput: { status: "failed", summary: "FAIL T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tTransient,
      agentId: wTransient,
      error: "transient lock",
      payload: { agentId: wTransient, specialistTeamId: tTransient, outcomeInput: { status: "done", summary: "PASS T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tFresh,
      agentId: wFresh,
      error: "transient lock",
      payload: { agentId: wFresh, specialistTeamId: tFresh, outcomeInput: { status: "done", summary: "PASS T3", ts: T3 } },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  const agents = new Map([
    [wOwnTs, makeChatAgent(wOwnTs, { status: "idle", lastPromptAt: T2 })],
    [wFirstFail, makeChatAgent(wFirstFail, { status: "idle", lastPromptAt: T2 })],
    [wStaleFail, makeChatAgent(wStaleFail, { status: "idle", lastPromptAt: T2 })],
    [wFresh, makeChatAgent(wFresh, { status: "idle", lastPromptAt: T2 })],
  ]);

  const archived = [];
  const res = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => {
      if (id === wTransient) throw new Error("runner lookup failed");
      return agents.get(id) ?? null;
    },
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  assert.equal(getSpecialistTeam(scope, tOwnTs, { homeDir })?.state, "open", "stale T1 own-ts journal done rejected");
  assert.equal(getSpecialistTeam(scope, tOwnTs, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tFirstFail, { homeDir })?.state, "open", "stale T1 firstFailedAt journal done rejected");
  assert.equal(getSpecialistTeam(scope, tFirstFail, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tStaleFail, { homeDir })?.state, "open", "stale T1 journal failed rejected");
  assert.equal(getSpecialistTeam(scope, tStaleFail, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tTransient, { homeDir })?.state, "open", "transient getAgent error fails closed");
  assert.equal(getSpecialistTeam(scope, tTransient, { homeDir })?.members[0]?.status, "running");

  const afterFresh = getSpecialistTeam(scope, tFresh, { homeDir });
  assert.equal(afterFresh?.state, "closed", "fresh T3 journal done replays and closes team");
  assert.equal(afterFresh?.outcome, "completed");
  assert.deepEqual(archived, [wFresh]);

  // Only the transient lookup failure remains pending; stale T1 entries were drained cleanly.
  assert.deepEqual(
    res.stillPending.map((f) => f.agentId),
    [wTransient],
    "only transient getAgent failure remains pending",
  );
});

test("L7 malformed chat-outcome recovery without valid outcomeInput must never synthesize done", async (t) => {
  const { homeDir, scope } = makeUnitSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";
  const T_LATER = "2027-01-01T01:15:00.000Z";

  const malformedCases = [
    { label: "missing-outcomeInput", id: "rn-l7-miss01", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId }) },
    { label: "null-outcomeInput", id: "rn-l7-null01", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId, outcomeInput: null }) },
    { label: "string-outcomeInput", id: "rn-l7-str001", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId, outcomeInput: "done" }) },
    { label: "array-outcomeInput", id: "rn-l7-arr001", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId, outcomeInput: ["done"] }) },
    { label: "empty-object-outcomeInput", id: "rn-l7-emp001", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId, outcomeInput: {} }) },
    { label: "running-status-outcomeInput", id: "rn-l7-run001", payload: (teamId, id) => ({ agentId: id, specialistTeamId: teamId, outcomeInput: { status: "running" } }) },
  ];

  const teamIds = new Map();
  const agents = new Map();
  for (const c of malformedCases) {
    const teamId = (await recordChatDelegationSpawn(
      scope,
      { agentId: c.id, profile: "Implement", title: c.label, commitmentIds: [`cmt_${c.label}`] },
      { homeDir, now: () => Date.parse(T0) },
    )).team.id;
    teamIds.set(c.label, teamId);
    agents.set(c.id, makeChatAgent(c.id, { status: "idle" }));

    await recordSpecialistSyncFailure(
      scope,
      {
        op: "chat-outcome",
        specialistTeamId: teamId,
        agentId: c.id,
        error: "corrupted sync write",
        payload: c.payload(teamId, c.id),
      },
      { homeDir, now: () => Date.parse(T1) },
    );
  }

  const archived = [];
  const logged = [];
  const res = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => agents.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
    appendLog: async (entry) => {
      logged.push(entry);
    },
  });

  for (const c of malformedCases) {
    const after = getSpecialistTeam(scope, teamIds.get(c.label), { homeDir });
    assert.equal(after?.state, "open", `${c.label}: malformed recovery must not close team`);
    assert.equal(after?.outcome, null, `${c.label}: malformed recovery must not synthesize outcome`);
    assert.equal(after?.members[0]?.status, "running", `${c.label}: malformed recovery must not synthesize done`);
  }
  assert.deepEqual(archived, [], "no worker archived for malformed recovery");
  assert.equal(logged.some((e) => e.type === "done"), false, "no done history log emitted");
  assert.equal(res.stillPending.length, malformedCases.length, "all malformed recovery entries stay pending and observable");
  for (const row of listSpecialistSyncFailures(scope, { pending: true }, { homeDir })) {
    assert.match(row.error, /malformed chat-outcome recovery payload/, "diagnostic error recorded on malformed entry");
  }

  // Legitimate later completion on one of those teams still closes it cleanly.
  const targetId = malformedCases[0].id;
  const targetTeamId = teamIds.get(malformedCases[0].label);
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_LATER),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => (id === targetId ? { status: "done", summary: "PASS: legitimate completion", ts: T_LATER } : null),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });
  const afterLegit = getSpecialistTeam(scope, targetTeamId, { homeDir });
  assert.equal(afterLegit?.state, "closed", "legitimate later completion closes team after malformed recovery");
  assert.equal(afterLegit?.outcome, "completed");
  assert.deepEqual(archived, [targetId]);
});
