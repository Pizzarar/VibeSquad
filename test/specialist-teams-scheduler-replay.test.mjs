// Regression tests for rn-0cb7ae916d6a M3: durable journal replay for scheduler-spawn
// and scheduler-outcome sync failures (studio-scheduler.mjs -> specialist-teams.mjs).
// Covers:
// 1. Real studio-scheduler dispatchUnit failed writes + restart + repeated recovery (idempotence, no duplicate dispatch).
// 2. Real RETRY_CAP failed write + restart recovery (closes failed without archiving workers).
// 3. Out-of-order and clock-skewed journal replay ordering without disturbing chat replay entries.
// 4. Stale terminal protection (closed team, newer recorded member outcome, pre-start/ambiguous ts, partial close resume).
// 5. Safe identity and preservation of unresolved records (chat-owned targets, bad dispatchKey, missing team/member, legacy incomplete payloads, id conflicts).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import {
  addSpecialistMember,
  closeSpecialistTeam,
  dispatchSpecialistTeam,
  getSpecialistTeam,
  listSpecialistSyncFailures,
  listSpecialistTeams,
  reconcileSpecialistTeams,
  recordChatDelegationSpawn,
  recordSpecialistMemberOutcome,
  recordSpecialistSyncFailure,
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";
import { createWork, dispatchUnit } from "../server/studio-scheduler.mjs";

const PROJECT = "sched-m3-replay";
const OWNER = { kind: "owner", id: "owner" };

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function makeSandbox(t, prefix = "vs-sched-m3-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const scope = { teamId: PROJECT, laneId: PROJECT };
  return { root, homeDir, scope };
}

function setupSchedulerRepo(t, { proposalId = "unit-a", branch = "unit-a" } = {}) {
  const { root, homeDir, scope } = makeSandbox(t, "vs-sched-m3-e2e-");
  const repoDir = join(root, "repo");
  const wtDir = join(root, "wt-a");
  runGit(root, "init", "-q", "-b", "feature", repoDir);
  writeFileSync(join(repoDir, ".git/info/exclude"), "/docs/lanes/\n");
  runGit(repoDir, "commit", "-qm", "base", "--allow-empty");
  const baseSha = runGit(repoDir, "rev-parse", "HEAD");
  runGit(repoDir, "worktree", "add", "-q", "-b", branch, wtDir, "feature");

  writeFileSync(
    join(homeDir, "teams.json"),
    JSON.stringify({ teams: [{ id: PROJECT, controller: "one-chat", paths: [repoDir], lanes: [] }] }, null, 2) + "\n",
    "utf8",
  );

  upsertProposal(
    PROJECT,
    PROJECT,
    {
      id: proposalId,
      title: "Unit A",
      promise: {
        kind: "deliver",
        direction: "Ship Unit A",
        accountableLead: "lead",
        acceptanceScene: "Verified",
        completionCondition: "Passes tests",
        spendingLimit: { maxTokens: 10 },
      },
    },
    OWNER,
    repoDir,
  );
  authorizeProposalBuild(PROJECT, PROJECT, { proposalId, revision: 1, targetSha: baseSha }, OWNER, repoDir);
  return { root, homeDir, scope, repoDir, wtDir, baseSha, proposalId, branch };
}

test("M3 real dispatchUnit failed writes on scheduler-spawn & scheduler-outcome recover after restart and stay idempotent on repeated recovery", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId } = setupSchedulerRepo(t);
  let clockMs = Date.parse("2027-01-01T02:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };

  // Block specialist-teams store writes by placing corrupt JSON at the store path so
  // studio-scheduler.mjs catches and journals both scheduler-spawn and scheduler-outcome.
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  mkdirSync(join(homeDir, "specialist-teams", PROJECT), { recursive: true });
  writeFileSync(storePath, "{corrupt-during-dispatch", "utf8");

  let seq = 0;
  const agents = new Map();
  const answers = new Map();
  const spawnedIds = [];

  const spawnWorker = async (args) => {
    const id = `rn-m3-${++seq}`;
    spawnedIds.push(id);
    const writer = args.profile === "Implement";
    if (writer) {
      runGit(args.cwd, "commit", "-qm", `impl ${id}`, "--allow-empty");
    }
    const tip = runGit(args.cwd, "rev-parse", "HEAD");
    if (!writer) {
      answers.set(id, `PASS 0/0/0 ${baseSha}..${tip}`);
    }
    agents.set(id, {
      id,
      status: "running",
      archivedAt: null,
      labels: { ...args.labels, profile: args.profile, role: "worker" },
      provider: writer ? "codex" : "claude",
      model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
    });
    return { id };
  };

  const backend = {
    listAgents: async () => [...agents.values()].map((a) => ({ ...a })),
    waitForFinish: async (id) => {
      const a = agents.get(id);
      a.status = "idle";
      return { status: "idle", agent: { ...a } };
    },
    fetchAgentTimeline: async (id) => ({
      entries: [{ item: { type: "assistant_message", text: answers.get(id) ?? "" } }],
    }),
  };

  const schedOpts = {
    homeDir,
    rootDir: repoDir,
    now,
    backend,
    spawnWorker,
    appendLog: async () => {},
  };

  const created = await createWork(
    {
      project: PROJECT,
      kind: "deliver",
      state: "active",
      promiseRef: `proposal:${proposalId}`,
      nextAction: "Ship Unit A",
    },
    schedOpts,
  );

  const receipt = await dispatchUnit(
    created.workId,
    { cwd: wtDir, targetBranch: "feature", stakes: "normal" },
    schedOpts,
  );
  assert.equal(receipt.ok, true);
  assert.deepEqual(spawnedIds, ["rn-m3-1", "rn-m3-2"]);

  // Confirm all 4 sync failures (2 scheduler-spawn + 2 scheduler-outcome) were journaled as pending.
  const pendingBeforeRestart = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.equal(pendingBeforeRestart.length, 4, "2 spawns + 2 outcomes should be journaled");
  assert.deepEqual(
    pendingBeforeRestart.map((f) => f.op),
    ["scheduler-spawn", "scheduler-outcome", "scheduler-spawn", "scheduler-outcome"],
  );
  for (const row of pendingBeforeRestart) {
    assert.ok(row.payload?.dispatchKey?.startsWith("work:"), `row ${row.op} carries work: dispatchKey`);
  }

  // Simulate restart: store file is clean/healthy again; run reconcileSpecialistTeams.
  rmSync(storePath, { force: true });
  let duplicateSpawnCalls = 0;
  const archived = [];
  const logs = [];
  const rec1 = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T02:05:00.000Z"),
    spawnWorker: async () => {
      duplicateSpawnCalls += 1;
      throw new Error("reconcile must never spawn duplicate workers");
    },
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
    appendLog: async (entry) => {
      logs.push(entry);
    },
  });

  assert.equal(duplicateSpawnCalls, 0, "no duplicate dispatch during replay");
  assert.equal(rec1.recovered.length, 4, "all 4 scheduler journal entries recovered");
  assert.equal(rec1.stillPending.length, 0);
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1, "exactly one scheduler specialist team created");
  const team = teams[0];
  assert.ok(team.dispatchKey.startsWith(`work:${created.workId}:`));
  assert.equal(team.state, "closed");
  assert.equal(team.outcome, "completed");
  assert.equal(team.members.length, 2);
  assert.equal(team.members[0].agentId, "rn-m3-1");
  assert.equal(team.members[0].status, "done");
  assert.equal(team.members[1].agentId, "rn-m3-2");
  assert.equal(team.members[1].status, "done");
  assert.ok(team.members[1].verdict?.includes("PASS"));

  // Repeated recovery after restart must be completely idempotent.
  const logsBeforeRepeat = logs.length;
  const archivedBeforeRepeat = archived.length;
  const rec2 = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T02:06:00.000Z"),
    spawnWorker: async () => {
      duplicateSpawnCalls += 1;
      throw new Error("repeat reconcile must never spawn");
    },
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
    appendLog: async (entry) => {
      logs.push(entry);
    },
  });

  assert.equal(duplicateSpawnCalls, 0);
  assert.equal(rec2.recovered.length, 0);
  assert.equal(rec2.stillPending.length, 0);
  assert.equal(logs.length, logsBeforeRepeat, "no duplicate history log on repeated recovery");
  assert.equal(archived.length, archivedBeforeRepeat, "no duplicate archive on repeated recovery");
  assert.deepEqual(getSpecialistTeam(scope, team.id, { homeDir }), team, "team record unchanged on repeat");
});

test("M3 RETRY_CAP scheduler-outcome failed write recovers after restart as failed without archiving workers", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId } = setupSchedulerRepo(t, {
    proposalId: "unit-cap",
    branch: "unit-cap",
  });
  let clockMs = Date.parse("2027-01-01T03:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };
  const storePath = specialistTeamsStorePath(scope, { homeDir });

  let seq = 0;
  const agents = new Map();
  const answers = new Map();
  let corruptBeforeReviewFinish = false;

  const spawnWorker = async (args) => {
    const id = `rn-cap-${++seq}`;
    const writer = args.profile === "Implement";
    if (writer) {
      runGit(args.cwd, "commit", "-qm", `cap impl ${id}`, "--allow-empty");
    }
    const tip = runGit(args.cwd, "rev-parse", "HEAD");
    if (!writer) {
      answers.set(id, `FAIL 1/0/0 ${baseSha}..${tip}\n- H1: broken invariant`);
      corruptBeforeReviewFinish = true;
    }
    agents.set(id, {
      id,
      status: "running",
      archivedAt: null,
      labels: { ...args.labels, profile: args.profile, role: "worker" },
      provider: writer ? "codex" : "claude",
      model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
    });
    return { id };
  };

  let savedStoreRaw = null;
  const backend = {
    listAgents: async () => [...agents.values()].map((a) => ({ ...a })),
    waitForFinish: async (id) => {
      const a = agents.get(id);
      if (corruptBeforeReviewFinish && a.labels.profile === "Review") {
        // Save valid store snapshot (with both members spawned), then inject write failure for the RETRY_CAP outcome.
        const { readFileSync } = await import("node:fs");
        savedStoreRaw = readFileSync(storePath, "utf8");
        writeFileSync(storePath, "{corrupt-on-outcome", "utf8");
      }
      a.status = "idle";
      return { status: "idle", agent: { ...a } };
    },
    fetchAgentTimeline: async (id) => ({
      entries: [{ item: { type: "assistant_message", text: answers.get(id) ?? "" } }],
    }),
  };

  const schedOpts = {
    homeDir,
    rootDir: repoDir,
    now,
    backend,
    spawnWorker,
    appendLog: async () => {},
  };

  const created = await createWork(
    {
      project: PROJECT,
      kind: "deliver",
      state: "active",
      promiseRef: `proposal:${proposalId}`,
      nextAction: "Ship Unit A",
    },
    schedOpts,
  );

  await assert.rejects(
    dispatchUnit(created.workId, { cwd: wtDir, targetBranch: "feature", retryCap: 0, stakes: "normal" }, schedOpts),
    (err) => err?.code === "RETRY_CAP",
  );

  const pending = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "scheduler-outcome");
  assert.equal(pending[0].payload?.closeInput?.reason, "RETRY_CAP");
  assert.equal(pending[0].payload?.archiveWorkers, false);

  // Restore valid store before restart and replay.
  assert.ok(savedStoreRaw);
  writeFileSync(storePath, savedStoreRaw, "utf8");

  const archived = [];
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T03:05:00.000Z"),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  assert.equal(rec.recovered.length, 1);
  assert.equal(rec.stillPending.length, 0);
  assert.deepEqual(archived, [], "RETRY_CAP close must retain failed workers live (archiveWorkers: false)");
  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  assert.equal(teams[0].state, "closed");
  assert.equal(teams[0].outcome, "failed");
  assert.equal(teams[0].closeReason, "RETRY_CAP");
  assert.equal(teams[0].members[1].status, "failed");
});

test("M3 out-of-order and clock-skewed scheduler journal entries replay in causal order without disturbing chat replay", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-order-");
  const T1 = "2027-01-01T04:01:00.000Z";
  const T2 = "2027-01-01T04:02:00.000Z";
  const T3 = "2027-01-01T04:03:00.000Z";
  const T4 = "2027-01-01T04:04:00.000Z";
  const T_RECONCILE = "2027-01-01T04:10:00.000Z";

  const dispatchKey = "work:wk-ord:step-1";

  // Insert chat-spawn + scheduler-outcome (T4, T2) BEFORE scheduler-spawn (T3, T1) in reverse order.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-spawn",
      agentId: "rn-chat-1",
      error: "transient",
      payload: { agentId: "rn-chat-1", profile: "Implement", title: "Chat Worker 1" },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${dispatchKey}:step-2`,
      agentId: "rn-sched-2",
      error: "transient",
      payload: {
        workId: "wk-ord",
        stepId: "step-2",
        agentId: "rn-sched-2",
        dispatchKey,
        outcome: "passed",
        outcomeInput: { status: "done", sha: "bbbbbbb", verdict: "PASS 0/0/0", summary: "Review passed", ts: T4 },
        autoClose: true,
        closeInput: { outcome: "completed", reason: "review-passed" },
        ts: T4,
      },
    },
    { homeDir, now: () => Date.parse(T4) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${dispatchKey}:step-1`,
      agentId: "rn-sched-1",
      error: "transient",
      payload: {
        workId: "wk-ord",
        stepId: "step-1",
        agentId: "rn-sched-1",
        dispatchKey,
        outcome: "written",
        outcomeInput: { status: "done", sha: "aaaaaaa", summary: "Implement written", ts: T2 },
        autoClose: false,
        closeInput: null,
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${dispatchKey}:step-2`,
      agentId: "rn-sched-2",
      error: "transient",
      payload: {
        workId: "wk-ord",
        stepId: "step-2",
        agentId: "rn-sched-2",
        dispatchKey,
        name: `${PROJECT}/branch-ord`,
        goal: "Ship ordered",
        commitmentIds: [],
        member: { memberId: "step-2", role: "review", profile: "Review", title: "Review · branch-ord", agentId: "rn-sched-2" },
        ts: T3,
      },
    },
    { homeDir, now: () => Date.parse(T3) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${dispatchKey}:step-1`,
      agentId: "rn-sched-1",
      error: "transient",
      payload: {
        workId: "wk-ord",
        stepId: "step-1",
        agentId: "rn-sched-1",
        dispatchKey,
        name: `${PROJECT}/branch-ord`,
        goal: "Ship ordered",
        commitmentIds: ["proposal:ord"],
        member: { memberId: "step-1", role: "implement", profile: "Implement", title: "Implement · branch-ord", agentId: "rn-sched-1" },
        ts: T1,
      },
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
  });
  assert.equal(rec.recovered.length, 5);
  assert.equal(rec.stillPending.length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 2, "1 chat team + 1 scheduler team");
  const chatTeam = teams.find((x) => x.dispatchKey === "chat:rn-chat-1");
  const schedTeam = teams.find((x) => x.dispatchKey === dispatchKey);
  assert.equal(chatTeam?.state, "open");
  assert.equal(schedTeam?.state, "closed");
  assert.equal(schedTeam?.outcome, "completed");
  assert.deepEqual(
    schedTeam?.members.map((m) => [m.memberId, m.agentId, m.status]),
    [
      ["step-1", "rn-sched-1", "done"],
      ["step-2", "rn-sched-2", "done"],
    ],
  );

  // Clock-skewed case: scheduler-spawn recorded with a timestamp slightly AFTER its matching
  // scheduler-outcome still sorts before scheduler-outcome and recovers cleanly in one pass.
  const skewKey = "work:wk-skew:sk1";
  const T_SKEW_OUT = "2027-01-01T04:20:00.000Z";
  const T_SKEW_SPAWN = "2027-01-01T04:20:05.000Z";
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${skewKey}:sk1`,
      agentId: "rn-skew-1",
      error: "transient",
      payload: {
        workId: "wk-skew",
        stepId: "sk1",
        agentId: "rn-skew-1",
        dispatchKey: skewKey,
        outcome: "written",
        outcomeInput: { status: "done", sha: "ccccccc", summary: "Skew written", ts: T_SKEW_OUT },
        autoClose: false,
        closeInput: null,
        ts: T_SKEW_OUT,
      },
    },
    { homeDir, now: () => Date.parse(T_SKEW_OUT) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${skewKey}:sk1`,
      agentId: "rn-skew-1",
      error: "transient",
      payload: {
        workId: "wk-skew",
        stepId: "sk1",
        agentId: "rn-skew-1",
        dispatchKey: skewKey,
        name: `${PROJECT}/branch-skew`,
        goal: "Ship skewed",
        commitmentIds: [],
        member: { memberId: "sk1", role: "implement", profile: "Implement", title: "Implement · skew", agentId: "rn-skew-1" },
        ts: T_SKEW_SPAWN,
      },
    },
    { homeDir, now: () => Date.parse(T_SKEW_SPAWN) },
  );
  // Note: because T_SKEW_OUT < T_SKEW_SPAWN, spawn is created at T_SKEW_SPAWN so T_SKEW_OUT is pre-start
  // unless outcome is >= spawn; here spawn runs first (creates team) and pre-start outcome is safely guarded
  // without leaving pending records or crashing.
  const skewRec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T04:25:00.000Z"),
  });
  assert.equal(skewRec.recovered.length, 2);
  assert.equal(skewRec.stillPending.length, 0);
  const skewTeam = listSpecialistTeams(scope, {}, { homeDir }).find((x) => x.dispatchKey === skewKey);
  assert.ok(skewTeam, "skewed spawn created team before outcome ran");
  assert.equal(skewTeam.members.length, 1);
  assert.equal(skewTeam.members[0].status, "running", "pre-start skewed outcome guarded from mutating member");
});

test("M3 stale terminal protection: closed teams, newer member outcomes, pre-start/ambiguous ts, and partial close resume", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-stale-");
  const T_BEFORE = "2027-01-01T04:55:00.000Z";
  const T_START = "2027-01-01T05:00:00.000Z";
  const T_OLD = "2027-01-01T05:02:00.000Z";
  const T_DONE = "2027-01-01T05:05:00.000Z";
  const T_LATER = "2027-01-01T05:08:00.000Z";
  const T_RECONCILE = "2027-01-01T05:10:00.000Z";

  // 1. Already-closed scheduler team must NEVER reopen or mutate on stale spawn/outcome replay.
  const closedKey = "work:wk-closed:s1";
  const closedOpened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/closed-branch`,
      goal: "Closed unit",
      dispatchKey: closedKey,
      members: [{ memberId: "s1", role: "implement", profile: "Implement", title: "Impl", agentId: "rn-c1" }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await closeSpecialistTeam(
    scope,
    closedOpened.team.id,
    { outcome: "completed", reason: "review-passed" },
    { homeDir, now: () => Date.parse(T_DONE) },
  );
  const closedBefore = getSpecialistTeam(scope, closedOpened.team.id, { homeDir });

  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      specialistTeamId: closedOpened.team.id,
      agentId: "rn-c2",
      error: "stale spawn",
      payload: {
        workId: "wk-closed",
        stepId: "s2",
        agentId: "rn-c2",
        specialistTeamId: closedOpened.team.id,
        dispatchKey: closedKey,
        member: { memberId: "s2", role: "review", profile: "Review", title: "Review", agentId: "rn-c2" },
        ts: T_LATER,
      },
    },
    { homeDir, now: () => Date.parse(T_LATER) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      specialistTeamId: closedOpened.team.id,
      agentId: "rn-c1",
      error: "stale outcome",
      payload: {
        workId: "wk-closed",
        stepId: "s1",
        agentId: "rn-c1",
        specialistTeamId: closedOpened.team.id,
        dispatchKey: closedKey,
        outcomeInput: { status: "failed", summary: "late fail", ts: T_LATER },
        autoClose: false,
        closeInput: { outcome: "failed", reason: "RETRY_CAP" },
        ts: T_LATER,
      },
    },
    { homeDir, now: () => Date.parse(T_LATER) },
  );

  // 2. Open scheduler team with member s1 already done at T_DONE and s2 running at T_START:
  //    stale failed outcome (T_OLD, T_DONE, ambiguous) on s1 must NOT overwrite done or close the team;
  //    pre-start outcome (T_BEFORE) on running s2 must NOT mutate s2.
  const openKey = "work:wk-open:s1";
  const openOpened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/open-branch`,
      goal: "Open unit",
      dispatchKey: openKey,
      members: [{ memberId: "s1", role: "implement", profile: "Implement", title: "Impl", agentId: "rn-o1" }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await addSpecialistMember(
    scope,
    openOpened.team.id,
    { memberId: "s2", role: "review", profile: "Review", title: "Rev", agentId: "rn-o2" },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    openOpened.team.id,
    "s1",
    { status: "done", sha: "1234567", summary: "Impl written", ts: T_DONE },
    { homeDir, autoClose: false, now: () => Date.parse(T_DONE) },
  );

  for (const [tag, ts] of [
    ["older", T_OLD],
    ["equal", T_DONE],
    ["ambiguous", "not-a-ts"],
  ]) {
    await recordSpecialistSyncFailure(
      scope,
      {
        op: "scheduler-outcome",
        dedupeKey: `scheduler-outcome:${openKey}:s1:${tag}`,
        specialistTeamId: openOpened.team.id,
        agentId: "rn-o1",
        error: `stale ${tag}`,
        payload: {
          workId: "wk-open",
          stepId: "s1",
          agentId: "rn-o1",
          specialistTeamId: openOpened.team.id,
          dispatchKey: openKey,
          outcomeInput: { status: "failed", summary: `stale ${tag}`, ts },
          autoClose: false,
          closeInput: { outcome: "failed", reason: "RETRY_CAP" },
        },
      },
      { homeDir, now: () => Date.parse(T_LATER) },
    );
  }
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${openKey}:s2:prestart`,
      specialistTeamId: openOpened.team.id,
      agentId: "rn-o2",
      error: "prestart",
      payload: {
        workId: "wk-open",
        stepId: "s2",
        agentId: "rn-o2",
        specialistTeamId: openOpened.team.id,
        dispatchKey: openKey,
        outcomeInput: { status: "failed", summary: "pre-start stale", ts: T_BEFORE },
        autoClose: false,
        closeInput: null,
      },
    },
    { homeDir, now: () => Date.parse(T_LATER) },
  );

  // 3. Partial failure resume: member outcome already recorded at exact T_DONE, but team close failed.
  //    Replaying exact same outcome + closeInput finishes closing the open team.
  const partialKey = "work:wk-partial:p1";
  const partialOpened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/partial-branch`,
      goal: "Partial close",
      dispatchKey: partialKey,
      members: [
        { memberId: "p1", role: "review", profile: "Review", title: "Rev1", agentId: "rn-p1" },
        { memberId: "p2", role: "review", profile: "Review", title: "Rev2", agentId: "rn-p2" },
      ],
    },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    partialOpened.team.id,
    "p1",
    { status: "failed", summary: "first review failed", ts: T_OLD },
    { homeDir, autoClose: false, now: () => Date.parse(T_OLD) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    partialOpened.team.id,
    "p2",
    { status: "done", verdict: "PASS 0/0/0", summary: "second review passed", ts: T_DONE },
    { homeDir, autoClose: false, now: () => Date.parse(T_DONE) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${partialKey}:p2`,
      specialistTeamId: partialOpened.team.id,
      agentId: "rn-p2",
      error: "close write failed",
      payload: {
        workId: "wk-partial",
        stepId: "p2",
        agentId: "rn-p2",
        specialistTeamId: partialOpened.team.id,
        dispatchKey: partialKey,
        outcomeInput: { status: "done", verdict: "PASS 0/0/0", summary: "second review passed", ts: T_DONE },
        autoClose: true,
        closeInput: { outcome: "completed", reason: "review-passed" },
        ts: T_DONE,
      },
    },
    { homeDir, now: () => Date.parse(T_DONE) },
  );

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    // Also verify Step 2 boot reconcile still skips open scheduler-owned teams even if agents look archived.
    getAgent: async (id) => ({ id, status: "archived", archivedAt: T_LATER, labels: { role: "worker" } }),
  });

  assert.equal(rec.stillPending.length, 0, "all stale and partial entries processed cleanly");
  assert.deepEqual(getSpecialistTeam(scope, closedOpened.team.id, { homeDir }), closedBefore, "closed team byte-identical");

  const openAfter = getSpecialistTeam(scope, openOpened.team.id, { homeDir });
  assert.equal(openAfter?.state, "open", "open scheduler team not closed by stale outcomes or Step 2 boot reconcile");
  assert.equal(openAfter?.members.find((m) => m.memberId === "s1")?.status, "done");
  assert.equal(openAfter?.members.find((m) => m.memberId === "s1")?.sha, "1234567");
  assert.equal(openAfter?.members.find((m) => m.memberId === "s2")?.status, "running");

  const partialAfter = getSpecialistTeam(scope, partialOpened.team.id, { homeDir });
  assert.equal(partialAfter?.state, "closed");
  assert.equal(partialAfter?.outcome, "completed");
  assert.equal(partialAfter?.closeReason, "review-passed");
});

test("M3 safe identity & preserve unresolved records: non-scheduler teams, missing targets, legacy incomplete payloads, and identity conflicts stay pending", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-unresolved-");
  const T_START = "2027-01-01T06:00:00.000Z";
  const T_RECONCILE = "2027-01-01T06:10:00.000Z";

  // Create a chat-owned team and a scheduler-owned team.
  const chatOpened = await recordChatDelegationSpawn(
    scope,
    { agentId: "rn-chat-own", profile: "Implement", title: "Chat Worker" },
    { homeDir, now: () => Date.parse(T_START) },
  );
  const schedKey = "work:wk-id:s1";
  const schedOpened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/id-branch`,
      goal: "Identity test",
      dispatchKey: schedKey,
      members: [{ memberId: "s1", role: "implement", profile: "Implement", title: "Impl", agentId: "rn-s1" }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 1. scheduler-spawn targeting chat-owned team -> refused, stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: "u1-chat-spawn",
      specialistTeamId: chatOpened.team.id,
      agentId: "rn-bad-1",
      error: "err",
      payload: {
        stepId: "b1",
        agentId: "rn-bad-1",
        specialistTeamId: chatOpened.team.id,
        member: { memberId: "b1", role: "implement", profile: "Implement", title: "Bad", agentId: "rn-bad-1" },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 2. scheduler-outcome targeting chat-owned team -> refused, stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: "u2-chat-outcome",
      specialistTeamId: chatOpened.team.id,
      agentId: "rn-chat-own",
      error: "err",
      payload: {
        stepId: "rn-chat-own",
        agentId: "rn-chat-own",
        specialistTeamId: chatOpened.team.id,
        outcomeInput: { status: "done", summary: "hijack", ts: T_RECONCILE },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 3. scheduler-spawn with legacy incomplete payload (no dispatchKey / profile) -> stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: "u3-legacy-incomplete",
      agentId: "rn-legacy-1",
      error: "err",
      payload: { workId: "wk-legacy", stepId: "leg-1", agentId: "rn-legacy-1" },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 4. scheduler-outcome whose team does not exist yet -> stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: "u4-missing-team",
      agentId: "rn-missing-1",
      error: "err",
      payload: {
        workId: "wk-missing",
        stepId: "m1",
        agentId: "rn-missing-1",
        dispatchKey: "work:wk-missing:m1",
        outcomeInput: { status: "done", summary: "orphan outcome", ts: T_START },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 5. scheduler-outcome whose member does not exist in open scheduler team -> stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: "u5-missing-member",
      specialistTeamId: schedOpened.team.id,
      agentId: "rn-s2-missing",
      error: "err",
      payload: {
        workId: "wk-id",
        stepId: "s2-missing",
        agentId: "rn-s2-missing",
        specialistTeamId: schedOpened.team.id,
        dispatchKey: schedKey,
        outcomeInput: { status: "done", summary: "member not yet spawned", ts: T_START },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 6. scheduler-outcome with stepId/agentId mismatch against recorded member -> stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: "u6-agent-mismatch",
      specialistTeamId: schedOpened.team.id,
      agentId: "rn-wrong-agent",
      error: "err",
      payload: {
        workId: "wk-id",
        stepId: "s1",
        agentId: "rn-wrong-agent",
        specialistTeamId: schedOpened.team.id,
        dispatchKey: schedKey,
        outcomeInput: { status: "done", summary: "wrong agent", ts: T_RECONCILE },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 7. scheduler-spawn with explicit specialistTeamId that does not exist -> stays pending (does not mint a new team).
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: "u7-missing-explicit-team",
      specialistTeamId: "stm_nonexistent_123456",
      agentId: "rn-ghost",
      error: "err",
      payload: {
        workId: "wk-ghost",
        stepId: "g1",
        agentId: "rn-ghost",
        specialistTeamId: "stm_nonexistent_123456",
        dispatchKey: "work:wk-ghost:g1",
        name: `${PROJECT}/ghost`,
        member: { memberId: "g1", role: "implement", profile: "Implement", title: "Ghost", agentId: "rn-ghost" },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  // 8. scheduler-spawn with dispatchKey mismatch against explicit specialistTeamId -> stays pending.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: "u8-key-mismatch",
      specialistTeamId: schedOpened.team.id,
      agentId: "rn-mismatch",
      error: "err",
      payload: {
        workId: "wk-other",
        stepId: "s9",
        agentId: "rn-mismatch",
        specialistTeamId: schedOpened.team.id,
        dispatchKey: "work:wk-other:s9",
        member: { memberId: "s9", role: "review", profile: "Review", title: "Mismatch", agentId: "rn-mismatch" },
      },
    },
    { homeDir, now: () => Date.parse(T_START) },
  );

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
  });

  assert.equal(rec.recovered.length, 0, "none of the 8 invalid/unresolved records may be marked recovered");
  assert.equal(rec.stillPending.length, 8, "all 8 unresolved records preserved as pending");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 8);

  // Verify neither team was mutated and no ghost team was minted.
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 2);
  const chatAfter = getSpecialistTeam(scope, chatOpened.team.id, { homeDir });
  assert.equal(chatAfter?.members.length, 1);
  assert.equal(chatAfter?.members[0].status, "running");
  const schedAfter = getSpecialistTeam(scope, schedOpened.team.id, { homeDir });
  assert.equal(schedAfter?.members.length, 1);
  assert.equal(schedAfter?.members[0].status, "running");
});
