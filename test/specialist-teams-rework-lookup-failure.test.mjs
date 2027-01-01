// Focused reproduction & regression tests for rn-2f620f2cf8e9 (M2):
// - server/hooks/agent-duties.ts:4548 lookup failure converted to null enabled stale completion
//   during rework across reconciliation (step 2), recovery journal replay (step 1 chat-outcome),
//   and guarded archive replay (step 1 archive).
// - Preserve unresolved state through reconciliation, replay, and archive until runner lookup
//   succeeds and verifies freshness; distinguish real absence (404 / AGENT_NOT_FOUND / null)
//   from transient lookup failures (503 / timeout / network errors).
// - Snapshot/freshness guards in server/specialist-teams.mjs around :1445 fail closed on
//   unresolved snapshots and malformed lastPromptAt.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addCommitment, listCommitments } from "../server/commitments.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import {
  getSpecialistTeam,
  isFreshDoneReplay,
  isFreshOutcomeReplay,
  listSpecialistSyncFailures,
  reconcileSpecialistTeams,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  recordSpecialistSyncFailure,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-rework-lookup";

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
  const homeDir = mkdtempSync(join(tmpdir(), "vs-rework-lookup-unit-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const scope = { teamId: PROJECT, laneId: PROJECT };
  return { homeDir, scope };
}

function setupHookSandbox(t) {
  const sandbox = mkdtempSync(join(tmpdir(), "vs-rework-lookup-hook-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const homeDir = join(sandbox, "home");
  const briefRoot = join(sandbox, "briefs");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(briefRoot, { recursive: true });

  const repoDir = join(sandbox, "repo");
  const wtClean = join(sandbox, "wt-clean");
  runGit(sandbox, "init", "-q", "-b", "main", repoDir);
  runGit(repoDir, "commit", "-qm", "initial base", "--allow-empty");
  runGit(repoDir, "worktree", "add", "-q", "-b", "unit-rework-lookup", wtClean, "main");

  const teamsFile = join(homeDir, "teams.json");
  const profilesFile = join(homeDir, "profiles.json");
  writeFileSync(
    teamsFile,
    JSON.stringify({
      teams: [{ id: PROJECT, name: "Rework Lookup", controller: "one-chat", paths: [repoDir], lanes: [] }],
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
  // Map of agentId -> Error (or factory) thrown by paseo.agents.ref(id).refresh().
  const refreshErrors = new Map();
  const logFile = join(homeDir, "teams", PROJECT, "log.jsonl");
  mkdirSync(join(homeDir, "teams", PROJECT), { recursive: true });
  writeFileSync(logFile, "", "utf8");

  const leadRec = {
    id: "rn-lead00000002",
    title: "Rework Lookup Lead",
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
          if (refreshErrors.has(id)) {
            const spec = refreshErrors.get(id);
            throw typeof spec === "function" ? spec() : spec;
          }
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

  return { homeDir, wtClean, logFile, agents, refreshErrors, makeHooks };
}

test("M2 repro (reconciliation step 2): lookup failure during rework preserves open team until verified, then rejects stale T1 and accepts T3", async (t) => {
  const { homeDir, wtClean, logFile, agents, refreshErrors, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z"; // old done before rework
  const T2 = "2027-01-01T02:05:00.000Z"; // rework prompt
  const T3 = "2027-01-01T02:08:00.000Z"; // fresh completion after rework

  const cmt = (await addCommitment(
    scope,
    { kind: "idea", title: "Hold settlement during lookup failure", sourceMsgId: "m2-repro-1", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;

  const workerId = "rn-m2s2-wrk001";
  const team = (await recordChatDelegationSpawn(
    scope,
    { agentId: workerId, profile: "Implement", title: "Rework lookup worker", commitmentIds: [cmt.id] },
    { homeDir, now: () => Date.parse(T0) },
  )).team;

  agents.set(workerId, {
    id: workerId,
    title: "Rework lookup worker",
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
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: team.id },
  });

  // Old T1 done report written before T2 rework prompt.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: workerId, lane: PROJECT, type: "done", text: "PASS: stale T1 before rework" }) + "\n",
    "utf8",
  );

  // Restart #1: runner lookup fails with transient 503 (NOT 404).
  refreshErrors.set(workerId, Object.assign(new Error("runner temporarily unavailable"), { status: 503 }));
  const hooks1 = makeHooks();
  t.after(() => hooks1.stop());
  await hooks1.reconcileSpecialistTeams();
  await hooks1.flushSpecialists();

  const afterOutage = getSpecialistTeam(scope, team.id, { homeDir });
  assert.equal(afterOutage?.state, "open", "lookup failure must not close reworked team on stale T1 done");
  assert.equal(afterOutage?.outcome, null);
  assert.equal(afterOutage?.members[0]?.status, "running", "member stays running while lookup is unresolved");
  assert.deepEqual(hooks1.archivedIds, [], "worker must not be archived during lookup failure");
  assert.equal(listCommitments(scope, { open: true }, { rootDir: homeDir }).length, 1, "commitment stays open");
  assert.equal(
    readJsonl(logFile).some((e) => e.agent === "plugin" && e.type === "done" && String(e.text ?? "").includes(team.id)),
    false,
    "no premature close history log emitted",
  );

  // Restart #2: runner recovers and exposes lastPromptAt = T2. Stale T1 must still be rejected.
  refreshErrors.delete(workerId);
  const hooks2 = makeHooks();
  t.after(() => hooks2.stop());
  await hooks2.reconcileSpecialistTeams();
  await hooks2.flushSpecialists();

  const afterVerify = getSpecialistTeam(scope, team.id, { homeDir });
  assert.equal(afterVerify?.state, "open", "verified rework prompt T2 rejects stale T1 report");
  assert.equal(afterVerify?.members[0]?.status, "running");
  assert.deepEqual(hooks2.archivedIds, []);

  // Restart #3: legitimate T3 completion after T2 closes team cleanly.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T3, agent: workerId, lane: PROJECT, type: "done", text: "PASS: rework finished at T3" }) + "\n",
    "utf8",
  );
  const hooks3 = makeHooks();
  t.after(() => hooks3.stop());
  await hooks3.reconcileSpecialistTeams();
  await hooks3.flushSpecialists();

  const afterT3 = getSpecialistTeam(scope, team.id, { homeDir });
  assert.equal(afterT3?.state, "closed");
  assert.equal(afterT3?.outcome, "completed");
  assert.equal(afterT3?.members[0]?.status, "done");
  assert.equal(afterT3?.members[0]?.completedAt, T3);
  assert.deepEqual(hooks3.archivedIds, [workerId]);
});

test("M2 repro (recovery replay step 1 chat-outcome): lookup failure keeps journal pending until verified, then drains stale rework and replays valid completion", async (t) => {
  const { homeDir, wtClean, agents, refreshErrors, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";
  const T2 = "2027-01-01T02:05:00.000Z";

  const wRework = "rn-m2j-rewk01";
  const wValid = "rn-m2j-vald01";

  const tRework = (await recordChatDelegationSpawn(
    scope,
    { agentId: wRework, profile: "Implement", title: "Journal rework worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tValid = (await recordChatDelegationSpawn(
    scope,
    { agentId: wValid, profile: "Implement", title: "Journal valid worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  agents.set(wRework, {
    id: wRework,
    title: "Journal rework worker",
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
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tRework },
  });
  agents.set(wValid, {
    id: wValid,
    title: "Journal valid worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    lastPromptAt: T0,
    lastSeq: 4,
    turns: 1,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tValid },
  });

  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tRework,
      agentId: wRework,
      error: "transient lock",
      payload: { agentId: wRework, specialistTeamId: tRework, outcomeInput: { status: "done", summary: "PASS stale T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tValid,
      agentId: wValid,
      error: "transient lock",
      payload: { agentId: wValid, specialistTeamId: tValid, outcomeInput: { status: "done", summary: "PASS valid T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  // Reconcile #1: runner lookup fails for both workers.
  refreshErrors.set(wRework, new Error("ECONNREFUSED runner"));
  refreshErrors.set(wValid, new Error("ECONNREFUSED runner"));

  const hooks1 = makeHooks();
  t.after(() => hooks1.stop());
  await hooks1.reconcileSpecialistTeams();
  await hooks1.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.state, "open", "reworked team stays open on lookup error");
  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, tValid, { homeDir })?.state, "open", "valid team stays open until lookup verified");
  assert.equal(getSpecialistTeam(scope, tValid, { homeDir })?.members[0]?.status, "running");
  assert.deepEqual(hooks1.archivedIds, []);

  const pendingAfterOutage = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.deepEqual(
    pendingAfterOutage.map((f) => f.agentId).sort(),
    [wRework, wValid].sort(),
    "both chat-outcome journal entries remain pending/unresolved during lookup outage",
  );

  // Reconcile #2: runner recovers.
  refreshErrors.delete(wRework);
  refreshErrors.delete(wValid);

  const hooks2 = makeHooks();
  t.after(() => hooks2.stop());
  await hooks2.reconcileSpecialistTeams();
  await hooks2.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.state, "open", "stale T1 journal entry rejected after rework verified");
  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.members[0]?.status, "running");

  const validAfter = getSpecialistTeam(scope, tValid, { homeDir });
  assert.equal(validAfter?.state, "closed", "valid T1 journal entry replays once verified");
  assert.equal(validAfter?.outcome, "completed");
  assert.equal(validAfter?.members[0]?.status, "done");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0, "both journal entries resolved after verification");
});

test("M2 repro (archive replay step 1): lookup failure preserves pending archive without archiving reworked worker, then verifies on recovery", async (t) => {
  const { homeDir, wtClean, logFile, agents, refreshErrors, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";
  const T2 = "2027-01-01T02:05:00.000Z";

  const wRework = "rn-m2a-rewk01";
  const wDone = "rn-m2a-done01";

  const tRework = (await recordChatDelegationSpawn(
    scope,
    { agentId: wRework, profile: "Implement", title: "Archive rework worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tDone = (await recordChatDelegationSpawn(
    scope,
    { agentId: wDone, profile: "Implement", title: "Archive done worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  // Mark wDone's member as done (without archiving yet).
  await recordChatDelegationOutcome(
    scope,
    wDone,
    { status: "done", summary: "PASS done", ts: T1 },
    { homeDir, specialistTeamId: tDone, archiveWorkers: false, now: () => Date.parse(T1) },
  );

  agents.set(wRework, {
    id: wRework,
    title: "Archive rework worker",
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
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tRework },
  });
  agents.set(wDone, {
    id: wDone,
    title: "Archive done worker",
    status: "idle",
    cwd: wtClean,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T1,
    lastPromptAt: T0,
    lastSeq: 4,
    turns: 1,
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement", specialistTeam: tDone },
  });

  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: wRework, lane: PROJECT, type: "done", text: "PASS: stale T1 before rework" }) + "\n" +
    JSON.stringify({ ts: T1, agent: wDone, lane: PROJECT, type: "done", text: "PASS: valid T1 done" }) + "\n",
    "utf8",
  );

  await recordSpecialistSyncFailure(
    scope,
    { op: "archive", specialistTeamId: tRework, agentId: wRework, error: "interrupted archive", payload: {} },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    { op: "archive", specialistTeamId: tDone, agentId: wDone, error: "interrupted archive", payload: {} },
    { homeDir, now: () => Date.parse(T1) },
  );

  // Reconcile #1: runner lookup fails transiently.
  refreshErrors.set(wRework, Object.assign(new Error("runner timeout"), { status: 504 }));
  refreshErrors.set(wDone, Object.assign(new Error("runner timeout"), { status: 504 }));

  const hooks1 = makeHooks();
  t.after(() => hooks1.stop());
  await hooks1.reconcileSpecialistTeams();
  await hooks1.flushSpecialists();

  assert.deepEqual(hooks1.archivedIds, [], "neither worker archived during lookup failure");
  const pendingOutage = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.deepEqual(
    pendingOutage.map((f) => f.agentId).sort(),
    [wRework, wDone].sort(),
    "both archive journal entries remain pending with lookup error",
  );
  for (const row of pendingOutage) {
    assert.match(row.error, /runner timeout/, "lookup error recorded on pending archive entry");
  }

  // Reconcile #2: runner recovers.
  refreshErrors.delete(wRework);
  refreshErrors.delete(wDone);

  const hooks2 = makeHooks();
  t.after(() => hooks2.stop());
  await hooks2.reconcileSpecialistTeams();
  await hooks2.flushSpecialists();

  assert.deepEqual(hooks2.archivedIds, [wDone], "only legitimately finished worker archived; reworked worker preserved");
  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.state, "open");
  assert.equal(getSpecialistTeam(scope, tRework, { homeDir })?.members[0]?.status, "running");
});

test("M2 absence vs lookup failure: 404 / AGENT_NOT_FOUND settles real absence while 503 preserves unresolved", async (t) => {
  const { homeDir, logFile, refreshErrors, makeHooks } = setupHookSandbox(t);
  const scope = { teamId: PROJECT, laneId: PROJECT };

  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";

  const w404Done = "rn-m2abs-404d1";
  const wCodeDone = "rn-m2abs-codd1";
  const w404Fail = "rn-m2abs-404f1";
  const w503Fail = "rn-m2abs-503f1";

  const t404Done = (await recordChatDelegationSpawn(
    scope,
    { agentId: w404Done, profile: "Implement", title: "404 done worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tCodeDone = (await recordChatDelegationSpawn(
    scope,
    { agentId: wCodeDone, profile: "Implement", title: "AGENT_NOT_FOUND done worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const t404Fail = (await recordChatDelegationSpawn(
    scope,
    { agentId: w404Fail, profile: "Implement", title: "404 failed worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const t503Fail = (await recordChatDelegationSpawn(
    scope,
    { agentId: w503Fail, profile: "Implement", title: "503 failed worker" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  // Record prior non-final failed outcomes for the two failed workers.
  await recordChatDelegationOutcome(
    scope,
    w404Fail,
    { status: "failed", summary: "prior failure", ts: T1 },
    { homeDir, specialistTeamId: t404Fail, archiveWorkers: false, now: () => Date.parse(T1) },
  );
  await recordChatDelegationOutcome(
    scope,
    w503Fail,
    { status: "failed", summary: "prior failure", ts: T1 },
    { homeDir, specialistTeamId: t503Fail, archiveWorkers: false, now: () => Date.parse(T1) },
  );

  // Authoritative done reports for the two absent done workers.
  appendFileSync(
    logFile,
    JSON.stringify({ ts: T1, agent: w404Done, lane: PROJECT, type: "done", text: "PASS: done before removal" }) + "\n" +
    JSON.stringify({ ts: T1, agent: wCodeDone, lane: PROJECT, type: "done", text: "PASS: done before removal" }) + "\n",
    "utf8",
  );

  refreshErrors.set(w404Done, Object.assign(new Error("agent not found"), { status: 404 }));
  refreshErrors.set(wCodeDone, Object.assign(new Error("missing"), { code: "AGENT_NOT_FOUND" }));
  refreshErrors.set(w404Fail, Object.assign(new Error("agent not found"), { status: 404 }));
  refreshErrors.set(w503Fail, Object.assign(new Error("service unavailable"), { status: 503 }));

  const hooks = makeHooks();
  t.after(() => hooks.stop());
  await hooks.reconcileSpecialistTeams();
  await hooks.flushSpecialists();

  assert.equal(getSpecialistTeam(scope, t404Done, { homeDir })?.state, "closed", "HTTP 404 real absence reconciles fresh done");
  assert.equal(getSpecialistTeam(scope, t404Done, { homeDir })?.outcome, "completed");

  assert.equal(getSpecialistTeam(scope, tCodeDone, { homeDir })?.state, "closed", "AGENT_NOT_FOUND real absence reconciles fresh done");
  assert.equal(getSpecialistTeam(scope, tCodeDone, { homeDir })?.outcome, "completed");

  assert.equal(getSpecialistTeam(scope, t404Fail, { homeDir })?.state, "closed", "HTTP 404 real absence settles already-failed member");
  assert.equal(getSpecialistTeam(scope, t404Fail, { homeDir })?.outcome, "failed");
  assert.equal(getSpecialistTeam(scope, t404Fail, { homeDir })?.members[0]?.final, true);

  assert.equal(getSpecialistTeam(scope, t503Fail, { homeDir })?.state, "open", "HTTP 503 lookup failure preserves failed member resumable/unresolved");
  assert.notEqual(getSpecialistTeam(scope, t503Fail, { homeDir })?.members[0]?.final, true);
});

test("M2 specialist-teams.mjs freshness & snapshot guards: fail closed on unresolved snapshot, undefined getAgent, and malformed lastPromptAt", async (t) => {
  const { homeDir, scope } = makeUnitSandbox(t);
  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";
  const T2 = "2027-01-01T02:05:00.000Z";
  const T_BOOT = "2027-01-01T02:10:00.000Z";

  const runningMember = { status: "running", startedAt: T0, completedAt: null };

  // Direct helper checks around :1445.
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { unresolved: true }), false);
  assert.equal(isFreshOutcomeReplay(runningMember, { status: "failed", ts: T1 }, { unresolved: true }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { status: "idle", lastPromptAt: "not-a-timestamp" }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { status: "idle", lastPromptAt: "2027-02-31T00:00:00Z" }), false);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, { status: "idle", lastPromptAt: Number.NaN }), false);
  // Real absence (null) and empty/unset lastPromptAt still allow fresh completion.
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, null), true);
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T2 }, { status: "idle", lastPromptAt: null }), true);

  // reconcileSpecialistTeams treats undefined / { unresolved: true } from getAgent as unresolved (not real absence).
  const wUndef = "rn-m2u-undef1";
  const wUnres = "rn-m2u-unres1";
  const tUndef = (await recordChatDelegationSpawn(
    scope,
    { agentId: wUndef, profile: "Implement", title: "Undefined lookup" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;
  const tUnres = (await recordChatDelegationSpawn(
    scope,
    { agentId: wUnres, profile: "Implement", title: "Unresolved lookup" },
    { homeDir, now: () => Date.parse(T0) },
  )).team.id;

  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: tUndef,
      agentId: wUndef,
      error: "transient",
      payload: { agentId: wUndef, specialistTeamId: tUndef, outcomeInput: { status: "done", summary: "PASS T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  const res = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => (id === wUndef ? undefined : { unresolved: true }),
    getDoneReport: async () => ({ status: "done", summary: "PASS T1", ts: T1 }),
  });

  assert.equal(getSpecialistTeam(scope, tUndef, { homeDir })?.state, "open", "undefined getAgent preserves open team");
  assert.equal(getSpecialistTeam(scope, tUnres, { homeDir })?.state, "open", "unresolved snapshot preserves open team");
  assert.deepEqual(res.stillPending.map((f) => f.agentId), [wUndef], "undefined getAgent keeps chat-outcome pending");
});

test("rn-3264ca14e9ed M1: RunnerBackend.fetchAgent propagates promptLogUnavailable on unreadable log and defers stale completion", async (t) => {
  const { homeDir, scope } = makeUnitSandbox(t);
  const runnerHome = join(homeDir, "runner-m1");
  mkdirSync(join(runnerHome, "agents"), { recursive: true });

  const T0 = "2027-01-01T03:00:00.000Z";
  const T1 = "2027-01-01T03:02:00.000Z";
  const T2 = "2027-01-01T03:05:00.000Z";
  const T_BOOT = "2027-01-01T03:10:00.000Z";
  const agentId = "rn-m1-logmiss";

  const fakeClient = {
    home: runnerHome,
    async request(method, reqPath) {
      assert.equal(method, "GET");
      assert.equal(reqPath, `/agents/${agentId}`);
      return {
        id: agentId,
        provider: "claude",
        model: "claude-sonnet-4-6",
        cwd: homeDir,
        status: "idle",
        createdAt: Date.parse(T0),
        updatedAt: Date.parse(T2),
        lastSeq: 12,
        meta: { title: "M1 Worker", labels: { team: scope.teamId, lane: scope.laneId, role: "worker" } },
      };
    },
  };
  const backend = new RunnerBackend({ client: fakeClient, hooks: false });

  // 1. Log file missing/unreadable: lookup succeeds, but promptLogUnavailable MUST be propagated.
  const snapMissing = await backend.getAgent(agentId);
  assert.equal(snapMissing.id, agentId);
  assert.equal(snapMissing.lastPromptAt, undefined);
  assert.equal(snapMissing.promptLogUnavailable, true);

  const runningMember = { status: "running", startedAt: T0, completedAt: null };
  assert.equal(isFreshDoneReplay(runningMember, { status: "done", ts: T1 }, snapMissing), false);
  assert.equal(isFreshOutcomeReplay(runningMember, { status: "failed", ts: T1 }, snapMissing), false);

  // Set up open chat team + pending chat-outcome recovery item (stale T1 completion).
  const opened = await recordChatDelegationSpawn(
    scope,
    { agentId, profile: "Implement", title: "M1 Worker" },
    { homeDir, now: () => Date.parse(T0) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: opened.team.id,
      agentId,
      error: "transient",
      payload: { agentId, specialistTeamId: opened.team.id, outcomeInput: { status: "done", summary: "Stale T1", ts: T1 } },
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  // Reconcile while prompt log is unavailable: BOTH step 1 (chat-outcome) and step 2 (boot reconcile) must defer.
  const recUnavailable = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: (id) => backend.getAgent(id),
    getDoneReport: async () => ({ status: "done", summary: "Stale T1", ts: T1 }),
  });
  assert.equal(recUnavailable.stillPending.length, 1, "chat-outcome stays pending while prompt log is unavailable");
  assert.equal(recUnavailable.reconciled.length, 0, "boot reconcile defers member while prompt log is unavailable");
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.state, "open");
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members[0]?.status, "running");

  // 2. Now write the agent log with a rework prompt at T2 > T1: fetchAgent clears promptLogUnavailable & exposes lastPromptAt.
  writeFileSync(
    join(runnerHome, "agents", `${agentId}.jsonl`),
    `${JSON.stringify({ seq: 1, ts: Date.parse(T0), type: "created" })}\n${JSON.stringify({ seq: 12, ts: Date.parse(T2), type: "input", text: "rework" })}\n`,
    "utf8",
  );
  const snapReadable = await backend.getAgent(agentId);
  assert.equal(snapReadable.promptLogUnavailable, undefined);
  assert.equal(snapReadable.lastPromptAt, T2);

  // Reconcile now verifies T1 < lastPromptAt (T2): drains stale chat-outcome without completing team.
  const recVerified = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T03:11:00.000Z"),
    getAgent: (id) => backend.getAgent(id),
    getDoneReport: async () => ({ status: "done", summary: "Stale T1", ts: T1 }),
  });
  assert.equal(recVerified.stillPending.length, 0, "verified stale T1 chat-outcome drains");
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.state, "open", "team remains open for rework");
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members[0]?.status, "running");
});
