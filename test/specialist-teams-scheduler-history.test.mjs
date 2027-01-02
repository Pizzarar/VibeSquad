// Deterministic regression tests for rn-2f620f2cf8e9 (M3/M4, idea-4784):
// - M3: Legacy scheduler-spawn missing profile/role (and dispatchKey/name) and legacy
//       scheduler-outcome missing dispatchKey recover ONLY via verified persisted
//       attempt identity in studio-scheduler/state.json; unverified/mismatched records
//       fail closed and remain pending.
// - M4: Journaled earlier FAIL must survive later PASS/closure and restart, and an
//       unrecorded earlier FAIL (or earlier spawn) against an already-closed scheduler
//       team must NEVER be silently marked recovered.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import {
  addSpecialistMember,
  closeSpecialistTeam,
  dispatchSpecialistTeam,
  flushPendingSchedulerSyncFailures,
  getSpecialistTeam,
  listSpecialistSyncFailures,
  listSpecialistTeams,
  reconcileSpecialistTeams,
  recordSpecialistMemberOutcome,
  recordSpecialistSyncFailure,
  SPECIALIST_TEAM_ERROR_CODES,
  specialistTeamsRecoveryPath,
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";
import { closeWork, createWork, dispatchUnit, resetDispatch, retireWork } from "../server/studio-scheduler.mjs";

const PROJECT = "sched-m34-history";
const OWNER = { kind: "owner", id: "owner" };

function runGit(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function makeSandbox(t, prefix = "vs-sched-m34-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const scope = { teamId: PROJECT, laneId: PROJECT };
  return { root, homeDir, scope };
}

function writeSchedulerState(homeDir, state) {
  const dir = join(homeDir, "studio-scheduler");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "state.json"), JSON.stringify(state, null, 2) + "\n", "utf8");
}

function setupSchedulerRepo(t, { proposalId = "unit-hist", branch = "unit-hist" } = {}) {
  const { root, homeDir, scope } = makeSandbox(t, "vs-sched-m34-e2e-");
  const repoDir = join(root, "repo");
  const wtDir = join(root, "wt-hist");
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
      title: "Unit History",
      promise: {
        kind: "deliver",
        direction: "Ship Unit History",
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

test("M3 legacy scheduler-spawn (missing profile/role/dispatchKey) and scheduler-outcome (missing dispatchKey) recover via verified persisted attempt identity", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-legacy-ok-");
  const T1 = "2027-01-01T07:00:00.000Z";
  const T2 = "2027-01-01T07:01:00.000Z";
  const T3 = "2027-01-01T07:02:00.000Z";
  const T4 = "2027-01-01T07:03:00.000Z";
  const T_RECONCILE = "2027-01-01T07:05:00.000Z";

  const workId = "wrk_legacy_ok";
  const tipSha = "a1b2c3d4e5f6789012345678901234567890abcd";
  writeSchedulerState(homeDir, {
    projects: {},
    work: {
      [workId]: {
        workId,
        project: PROJECT,
        lane: PROJECT,
        promiseRef: "proposal:unit-leg",
        nextAction: "Ship legacy unit",
        dispatch: {
          branch: "unit-leg",
          nextAction: "Ship legacy unit",
          attempts: [
            { id: "att-1", profile: "Implement", agentId: "rn-leg-impl", ts: T1, tip: tipSha, outcome: "written" },
            { id: "att-2", profile: "Review", agentId: "rn-leg-rev", ts: T3, tip: tipSha, outcome: "passed", review: { line: "PASS 0/0/0" } },
          ],
        },
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {},
  });

  // Pre-010daa508 legacy journal entries (no profile, no role, no dispatchKey, no outcomeInput).
  // Deliberately journaled out of order (outcome before spawn for att-2) to also verify ordering.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      agentId: "rn-leg-impl",
      error: "legacy spawn 1",
      payload: { workId, stepId: "att-1", agentId: "rn-leg-impl" },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      agentId: "rn-leg-impl",
      error: "legacy outcome 1",
      payload: { workId, stepId: "att-1", agentId: "rn-leg-impl", outcome: "written" },
    },
    { homeDir, now: () => Date.parse(T2) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      agentId: "rn-leg-rev",
      error: "legacy outcome 2",
      payload: { workId, stepId: "att-2", agentId: "rn-leg-rev", outcome: "passed" },
    },
    { homeDir, now: () => Date.parse(T4) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      agentId: "rn-leg-rev",
      error: "legacy spawn 2",
      payload: { workId, stepId: "att-2", agentId: "rn-leg-rev" },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
  });

  assert.equal(rec.recovered.length, 4, "all 4 verified legacy entries recovered");
  assert.equal(rec.stillPending.length, 0);
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  const team = teams[0];
  assert.equal(team.dispatchKey, `work:${workId}:att-1`);
  assert.equal(team.name, `${PROJECT}/unit-leg`);
  assert.deepEqual(team.commitmentIds, ["proposal:unit-leg"]);
  assert.equal(team.state, "closed");
  assert.equal(team.outcome, "completed");
  assert.ok(["all-members-done", "review-passed"].includes(team.closeReason));
  assert.equal(team.members.length, 2);
  assert.equal(team.members[0].memberId, "att-1");
  assert.equal(team.members[0].profile, "Implement");
  assert.equal(team.members[0].role, "implement");
  assert.equal(team.members[0].status, "done");
  assert.equal(team.members[0].sha, tipSha);
  assert.equal(team.members[1].memberId, "att-2");
  assert.equal(team.members[1].profile, "Review");
  assert.equal(team.members[1].role, "review");
  assert.equal(team.members[1].status, "done");
  assert.equal(team.members[1].verdict, "PASS 0/0/0");

  // Idempotent on repeat reconcile.
  const rec2 = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T07:06:00.000Z"),
  });
  assert.equal(rec2.recovered.length, 0);
  assert.equal(rec2.stillPending.length, 0);
  assert.deepEqual(getSpecialistTeam(scope, team.id, { homeDir }), team);
});

test("M3 legacy RETRY_CAP scheduler-outcome missing dispatchKey recovers as failed without archiving workers", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-legacy-cap-");
  const T1 = "2027-01-01T07:10:00.000Z";
  const T2 = "2027-01-01T07:11:00.000Z";
  const T3 = "2027-01-01T07:12:00.000Z";
  const workId = "wrk_legacy_cap";
  const tipSha = "b2c3d4e5f6789012345678901234567890abcdef";

  writeSchedulerState(homeDir, {
    projects: {},
    work: {
      [workId]: {
        workId,
        project: PROJECT,
        lane: PROJECT,
        nextAction: "Cap unit",
        dispatch: {
          branch: "unit-cap",
          status: "needs-owner",
          reason: "RETRY_CAP",
          attempts: [
            { id: "c1", profile: "Implement", agentId: "rn-cap-1", ts: T1, tip: tipSha, outcome: "written" },
            { id: "c2", profile: "Review", agentId: "rn-cap-2", ts: T2, tip: tipSha, outcome: "failed", review: { line: "FAIL 1/0/0" } },
          ],
        },
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {},
  });

  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/unit-cap`,
      goal: "Cap unit",
      dispatchKey: `work:${workId}:c1`,
      members: [
        { memberId: "c1", role: "implement", profile: "Implement", title: "Implement · unit-cap", agentId: "rn-cap-1" },
        { memberId: "c2", role: "review", profile: "Review", title: "Review · unit-cap", agentId: "rn-cap-2" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "c1",
    { status: "done", sha: tipSha, ts: T2 },
    { homeDir, autoClose: false, now: () => Date.parse(T2) },
  );

  // Legacy scheduler-outcome missing dispatchKey and specialistTeamId.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      agentId: "rn-cap-2",
      error: "legacy cap fail",
      payload: { workId, stepId: "c2", agentId: "rn-cap-2", outcome: "failed" },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  const archived = [];
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T07:15:00.000Z"),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  assert.equal(rec.recovered.length, 1);
  assert.equal(rec.stillPending.length, 0);
  assert.deepEqual(archived, [], "RETRY_CAP failed close must not archive workers");

  const after = getSpecialistTeam(scope, opened.team.id, { homeDir });
  assert.equal(after?.state, "closed");
  assert.equal(after?.outcome, "failed");
  assert.equal(after?.closeReason, "RETRY_CAP");
  assert.equal(after?.members.find((m) => m.memberId === "c2")?.status, "failed");
  assert.equal(after?.members.find((m) => m.memberId === "c2")?.verdict, "FAIL 1/0/0");
});

test("M3 unverified or mismatched legacy scheduler-spawn and scheduler-outcome fail closed and remain pending", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m3-legacy-deny-");
  const T1 = "2027-01-01T07:20:00.000Z";
  const T2 = "2027-01-01T07:25:00.000Z";

  writeSchedulerState(homeDir, {
    projects: {},
    work: {
      wrk_other_scope: {
        workId: "wrk_other_scope",
        project: "different-project",
        lane: "different-project",
        dispatch: {
          branch: "b-other",
          attempts: [{ id: "a1", profile: "Implement", agentId: "rn-other", ts: T1 }],
        },
      },
      wrk_reset: {
        workId: "wrk_reset",
        project: PROJECT,
        lane: PROJECT,
        dispatchReset: { attempt: "a1" },
      },
      wrk_mismatch: {
        workId: "wrk_mismatch",
        project: PROJECT,
        lane: PROJECT,
        dispatch: {
          branch: "b-mis",
          attempts: [
            { id: "a1", profile: "Implement", agentId: "rn-real-1", ts: T1, outcome: "written" },
            { id: "a2", profile: "", agentId: "rn-no-profile", ts: T1 },
          ],
        },
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {},
  });

  const badEntries = [
    // 1. Missing workId in state.json
    { op: "scheduler-spawn", dedupeKey: "bad-1", agentId: "rn-1", payload: { workId: "wrk_missing", stepId: "a1", agentId: "rn-1" } },
    // 2. Scope mismatch (different project)
    { op: "scheduler-spawn", dedupeKey: "bad-2", agentId: "rn-other", payload: { workId: "wrk_other_scope", stepId: "a1", agentId: "rn-other" } },
    // 3. Reset dispatch (no active w.dispatch)
    { op: "scheduler-spawn", dedupeKey: "bad-3", agentId: "rn-r1", payload: { workId: "wrk_reset", stepId: "a1", agentId: "rn-r1" } },
    // 4. Attempt agentId mismatch
    { op: "scheduler-spawn", dedupeKey: "bad-4", agentId: "rn-spoof", payload: { workId: "wrk_mismatch", stepId: "a1", agentId: "rn-spoof" } },
    // 5. Persisted attempt missing profile
    { op: "scheduler-spawn", dedupeKey: "bad-5", agentId: "rn-no-profile", payload: { workId: "wrk_mismatch", stepId: "a2", agentId: "rn-no-profile" } },
    // 6. Legacy outcome missing dispatchKey with agentId mismatch
    { op: "scheduler-outcome", dedupeKey: "bad-6", agentId: "rn-spoof", payload: { workId: "wrk_mismatch", stepId: "a1", agentId: "rn-spoof", outcome: "written" } },
    // 7. Legacy outcome missing dispatchKey whose outcome conflicts with persisted attempt.outcome
    { op: "scheduler-outcome", dedupeKey: "bad-7", agentId: "rn-real-1", payload: { workId: "wrk_mismatch", stepId: "a1", agentId: "rn-real-1", outcome: "passed" } },
    // 8. Legacy outcome missing dispatchKey for different scope
    { op: "scheduler-outcome", dedupeKey: "bad-8", agentId: "rn-other", payload: { workId: "wrk_other_scope", stepId: "a1", agentId: "rn-other", outcome: "written" } },
  ];

  for (const entry of badEntries) {
    await recordSpecialistSyncFailure(
      scope,
      { ...entry, error: "unverified legacy" },
      { homeDir, now: () => Date.parse(T1) },
    );
  }

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T2),
  });

  assert.equal(rec.recovered.length, 0, "no unverified legacy record may recover");
  assert.equal(rec.stillPending.length, badEntries.length, "all unverified legacy records remain pending");
  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 0, "no specialist team minted");

  // Also verify corrupt studio-scheduler/state.json fails closed and leaves legacy records pending.
  writeFileSync(join(homeDir, "studio-scheduler", "state.json"), "{corrupt-scheduler-state", "utf8");
  const recCorrupt = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T07:26:00.000Z"),
  });
  assert.equal(recCorrupt.recovered.length, 0);
  assert.equal(recCorrupt.stillPending.length, badEntries.length);
});

test("M4 real dispatchUnit: journaled earlier Review FAIL survives later Review PASS/closure and restart", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId } = setupSchedulerRepo(t, {
    proposalId: "unit-fail-pass",
    branch: "unit-fail-pass",
  });
  let clockMs = Date.parse("2027-01-01T08:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };

  const storePath = specialistTeamsStorePath(scope, { homeDir });
  let savedStoreJson = null;
  let seq = 0;
  let reviewCount = 0;
  const agents = new Map();
  const answers = new Map();

  const spawnWorker = async (args) => {
    const id = `rn-m4-${++seq}`;
    const writer = args.profile === "Implement";
    if (writer) {
      // If store was corrupted during Review #1 outcome, heal it now before Implement #2 spawns.
      if (savedStoreJson !== null) {
        writeFileSync(storePath, savedStoreJson, "utf8");
        savedStoreJson = null;
      }
      runGit(args.cwd, "commit", "-qm", `impl ${id}`, "--allow-empty");
    }
    const tip = runGit(args.cwd, "rev-parse", "HEAD");
    if (!writer) {
      reviewCount += 1;
      if (reviewCount === 1) {
        answers.set(id, `FAIL 1/0/0 ${baseSha}..${tip}\nH1: needs rework`);
      } else {
        answers.set(id, `PASS 0/0/0 ${baseSha}..${tip}`);
      }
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
      // Inject store corruption right before Review #1's outcome write so Review #1 FAIL is journaled.
      if (id === "rn-m4-2") {
        savedStoreJson = readFileSync(storePath, "utf8");
        writeFileSync(storePath, "{corrupt-during-review-1-fail", "utf8");
      }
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
      nextAction: "Ship Unit History",
    },
    schedOpts,
  );

  const receipt = await dispatchUnit(
    created.workId,
    { cwd: wtDir, targetBranch: "feature", stakes: "normal", retryCap: 1 },
    schedOpts,
  );
  assert.equal(receipt.ok, true);
  assert.equal(seq, 4, "Impl #1 -> Review #1 FAIL -> Impl #2 -> Review #2 PASS");

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  const team = teams[0];
  assert.equal(team.state, "closed");
  assert.equal(team.outcome, "completed");
  assert.ok(["all-members-done", "review-passed"].includes(team.closeReason));
  assert.equal(team.members.length, 4);

  const rev1 = team.members.find((m) => m.agentId === "rn-m4-2");
  const rev2 = team.members.find((m) => m.agentId === "rn-m4-4");
  assert.equal(rev1?.status, "failed", "earlier Review #1 FAIL must survive later Review #2 PASS and closure");
  assert.ok(rev1?.verdict?.includes("FAIL"), `Review #1 verdict preserved (got ${rev1?.verdict})`);
  assert.equal(rev2?.status, "done");
  assert.ok(rev2?.verdict?.includes("PASS"));

  // Restart reconcile must preserve the closed team and Review #1 FAIL identically.
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T08:10:00.000Z"),
  });
  assert.equal(rec.stillPending.length, 0);
  const afterRestart = getSpecialistTeam(scope, team.id, { homeDir });
  assert.deepEqual(afterRestart, team);
  assert.equal(afterRestart?.members.find((m) => m.agentId === "rn-m4-2")?.status, "failed");
});

test("M4 real dispatchUnit: journaled earlier Review spawn AND FAIL both survive later Review PASS/closure and restart", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId } = setupSchedulerRepo(t, {
    proposalId: "unit-spawn-fail-pass",
    branch: "unit-spawn-fail-pass",
  });
  let clockMs = Date.parse("2027-01-01T08:30:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };

  const storePath = specialistTeamsStorePath(scope, { homeDir });
  let savedStoreJson = null;
  let seq = 0;
  let reviewCount = 0;
  const agents = new Map();
  const answers = new Map();

  const spawnWorker = async (args) => {
    const id = `rn-m4b-${++seq}`;
    const writer = args.profile === "Implement";
    if (!writer && reviewCount === 0) {
      // Corrupt store BEFORE Review #1 spawn so BOTH Review #1 spawn AND Review #1 FAIL are journaled.
      savedStoreJson = readFileSync(storePath, "utf8");
      writeFileSync(storePath, "{corrupt-during-review-1-spawn-and-fail", "utf8");
    }
    if (writer && savedStoreJson !== null) {
      // Heal store before Implement #2 spawns.
      writeFileSync(storePath, savedStoreJson, "utf8");
      savedStoreJson = null;
    }
    if (writer) {
      runGit(args.cwd, "commit", "-qm", `impl ${id}`, "--allow-empty");
    }
    const tip = runGit(args.cwd, "rev-parse", "HEAD");
    if (!writer) {
      reviewCount += 1;
      if (reviewCount === 1) {
        answers.set(id, `FAIL 1/0/0 ${baseSha}..${tip}\nH1: needs rework`);
      } else {
        answers.set(id, `PASS 0/0/0 ${baseSha}..${tip}`);
      }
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
      nextAction: "Ship Unit History",
    },
    schedOpts,
  );

  const receipt = await dispatchUnit(
    created.workId,
    { cwd: wtDir, targetBranch: "feature", stakes: "normal", retryCap: 1 },
    schedOpts,
  );
  assert.equal(receipt.ok, true);
  assert.equal(seq, 4);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  const team = teams[0];
  assert.equal(team.state, "closed");
  assert.equal(team.outcome, "completed");
  assert.equal(team.members.length, 4, "Review #1 member must not be lost when both its spawn and FAIL were journaled");
  const rev1 = team.members.find((m) => m.agentId === "rn-m4b-2");
  assert.equal(rev1?.status, "failed");
  assert.ok(rev1?.verdict?.includes("FAIL"));
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // Restart stays identical.
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T08:40:00.000Z"),
  });
  assert.equal(rec.stillPending.length, 0);
  assert.deepEqual(getSpecialistTeam(scope, team.id, { homeDir }), team);
});

test("M4 direct closeSpecialistTeam flushes pending earlier FAIL before closing scheduler team", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m4-close-flush-");
  const T1 = "2027-01-01T08:20:00.000Z";
  const T2 = "2027-01-01T08:21:00.000Z";
  const T3 = "2027-01-01T08:22:00.000Z";
  const T4 = "2027-01-01T08:23:00.000Z";

  const dispatchKey = "work:wk-close-flush:s1";
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/flush-branch`,
      goal: "Flush before close",
      dispatchKey,
      members: [{ memberId: "s1", role: "implement", profile: "Implement", title: "Impl 1", agentId: "rn-f1" }],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s1",
    { status: "done", ts: T1 },
    { homeDir, autoClose: false, now: () => Date.parse(T1) },
  );
  await addSpecialistMember(
    scope,
    opened.team.id,
    { memberId: "s2", role: "review", profile: "Review", title: "Rev 1", agentId: "rn-f2" },
    { homeDir, now: () => Date.parse(T2) },
  );
  // Review #1 FAIL was journaled instead of written to store; s2 is still "running".
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${dispatchKey}:s2`,
      specialistTeamId: opened.team.id,
      agentId: "rn-f2",
      error: "transient write failure",
      payload: {
        workId: "wk-close-flush",
        stepId: "s2",
        agentId: "rn-f2",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcome: "failed",
        outcomeInput: { status: "failed", verdict: "FAIL 1/0/0", summary: "Review 1 failed", ts: T2 },
        autoClose: false,
        closeInput: null,
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );
  await addSpecialistMember(
    scope,
    opened.team.id,
    { memberId: "s3", role: "review", profile: "Review", title: "Rev 2", agentId: "rn-f3" },
    { homeDir, now: () => Date.parse(T3) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s3",
    { status: "done", verdict: "PASS 0/0/0", ts: T3 },
    { homeDir, autoClose: false, now: () => Date.parse(T3) },
  );

  // Close team as completed; s2 MUST NOT be coerced to "done".
  const closed = await closeSpecialistTeam(
    scope,
    opened.team.id,
    { outcome: "completed", reason: "review-passed" },
    { homeDir, now: () => Date.parse(T4) },
  );
  assert.equal(closed.team.state, "closed");
  assert.equal(closed.team.outcome, "completed");
  assert.equal(closed.team.members.find((m) => m.memberId === "s2")?.status, "failed");
  assert.equal(closed.team.members.find((m) => m.memberId === "s2")?.verdict, "FAIL 1/0/0");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // Restart stays identical.
  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T08:25:00.000Z"),
  });
  assert.equal(rec.recovered.length, 0);
  assert.equal(rec.stillPending.length, 0);
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.find((m) => m.memberId === "s2")?.status, "failed");
});

test("M4 already-closed scheduler team with unrecorded earlier FAIL (or earlier spawn) never silently marks it recovered on restart", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m4-closed-keep-pending-");
  const T_START = "2027-01-01T09:00:00.000Z";
  const T_FAIL = "2027-01-01T09:02:00.000Z";
  const T_PASS = "2027-01-01T09:05:00.000Z";
  const T_LATER = "2027-01-01T09:08:00.000Z";
  const T_RECONCILE = "2027-01-01T09:10:00.000Z";

  const dispatchKey = "work:wk-closed-fail:s1";
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/closed-fail-branch`,
      goal: "Closed without earlier fail",
      dispatchKey,
      members: [
        { memberId: "s1", role: "implement", profile: "Implement", title: "Impl 1", agentId: "rn-cf1" },
        { memberId: "s2", role: "review", profile: "Review", title: "Rev 1", agentId: "rn-cf2" },
        { memberId: "s3", role: "review", profile: "Review", title: "Rev 2", agentId: "rn-cf3" },
      ],
    },
    { homeDir, now: () => Date.parse(T_START) },
  );
  // Record s3 as already failed in the closed team (to test idempotent recovery when FAIL IS recorded),
  // while s2 is closed as "done" (simulating a pre-fix closure that overwrote s2).
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s3",
    { status: "failed", verdict: "FAIL 0/1/0", ts: T_FAIL },
    { homeDir, autoClose: false, now: () => Date.parse(T_FAIL) },
  );
  await closeSpecialistTeam(
    scope,
    opened.team.id,
    { outcome: "completed", reason: "review-passed" },
    { homeDir, now: () => Date.parse(T_PASS) },
  );
  const closedBefore = getSpecialistTeam(scope, opened.team.id, { homeDir });
  assert.equal(closedBefore?.members.find((m) => m.memberId === "s2")?.status, "done");
  assert.equal(closedBefore?.members.find((m) => m.memberId === "s3")?.status, "failed");

  // 1. Earlier FAIL for s2 (ts < closedAt), but s2 is "done" in closed team -> MUST stay pending!
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `earlier-fail-s2`,
      specialistTeamId: opened.team.id,
      agentId: "rn-cf2",
      error: "earlier fail lost before close",
      payload: {
        workId: "wk-closed-fail",
        stepId: "s2",
        agentId: "rn-cf2",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcomeInput: { status: "failed", verdict: "FAIL 1/0/0", summary: "earlier fail", ts: T_FAIL },
        autoClose: false,
        closeInput: null,
        ts: T_FAIL,
      },
    },
    { homeDir, now: () => Date.parse(T_FAIL) },
  );

  // 2. Earlier spawn for s_missing (ts < closedAt) missing from closed team -> MUST stay pending!
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `earlier-spawn-missing`,
      specialistTeamId: opened.team.id,
      agentId: "rn-cf-missing",
      error: "earlier spawn missing before close",
      payload: {
        workId: "wk-closed-fail",
        stepId: "s_missing",
        agentId: "rn-cf-missing",
        specialistTeamId: opened.team.id,
        dispatchKey,
        member: { memberId: "s_missing", role: "review", profile: "Review", title: "Missing Rev", agentId: "rn-cf-missing" },
        ts: T_FAIL,
      },
    },
    { homeDir, now: () => Date.parse(T_FAIL) },
  );

  // 3. Earlier FAIL for s3 whose failure IS ALREADY recorded in closed team -> recovers cleanly (idempotent).
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `already-recorded-fail-s3`,
      specialistTeamId: opened.team.id,
      agentId: "rn-cf3",
      error: "duplicate fail",
      payload: {
        workId: "wk-closed-fail",
        stepId: "s3",
        agentId: "rn-cf3",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcomeInput: { status: "failed", verdict: "FAIL 0/1/0", summary: "dup fail", ts: T_FAIL },
        autoClose: false,
        closeInput: null,
        ts: T_FAIL,
      },
    },
    { homeDir, now: () => Date.parse(T_FAIL) },
  );

  // 4. Post-closure LATE FAIL (ts > closedAt) -> stale terminal, recovers without mutating closed team.
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `post-closure-late-fail`,
      specialistTeamId: opened.team.id,
      agentId: "rn-cf1",
      error: "late fail",
      payload: {
        workId: "wk-closed-fail",
        stepId: "s1",
        agentId: "rn-cf1",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcomeInput: { status: "failed", summary: "post-closure late fail", ts: T_LATER },
        autoClose: false,
        closeInput: null,
        ts: T_LATER,
      },
    },
    { homeDir, now: () => Date.parse(T_LATER) },
  );

  const rec = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
  });

  // Closed team must never be mutated or reopened.
  assert.deepEqual(getSpecialistTeam(scope, opened.team.id, { homeDir }), closedBefore);

  const pendingKeys = rec.stillPending.map((f) => f.dedupeKey).sort();
  const recoveredKeys = rec.recovered.map((f) => f.dedupeKey).sort();
  assert.deepEqual(pendingKeys, ["earlier-fail-s2", "earlier-spawn-missing"]);
  assert.deepEqual(recoveredKeys, ["already-recorded-fail-s3", "post-closure-late-fail"]);
});

test("rn-3264ca14e9ed M2: persisted scheduler sync intent with outcome recovers FAIL after crash before recovery journal write", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m2-intent-");
  const T1 = "2027-01-01T10:00:00.000Z";
  const T2 = "2027-01-01T10:02:00.000Z";
  const T3 = "2027-01-01T10:05:00.000Z";
  const T4 = "2027-01-01T10:06:00.000Z";
  const workId = "wk-m2-intent";
  const dispatchKey = `work:${workId}:s1`;
  const tipSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  // Open team with s1 (done) and s2 (running).
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/intent-branch`,
      goal: "Persist sync intent atomically with outcome",
      dispatchKey,
      members: [
        { memberId: "s1", role: "implement", profile: "Implement", title: "Impl 1", agentId: "rn-i1" },
        { memberId: "s2", role: "review", profile: "Review", title: "Rev 1", agentId: "rn-i2" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s1",
    { status: "done", sha: tipSha, ts: T1 },
    { homeDir, autoClose: false, now: () => Date.parse(T1) },
  );

  // Simulate a crash immediately after studio-scheduler/state.json commits s2 FAIL + specialistSync intent,
  // before specialist-teams.json or specialist-teams-recovery.json is written.
  mkdirSync(join(homeDir, "studio-scheduler"), { recursive: true });
  writeFileSync(
    join(homeDir, "studio-scheduler", "state.json"),
    JSON.stringify({
      version: 1,
      work: {
        [workId]: {
          id: workId,
          project: PROJECT,
          lane: PROJECT,
          nextAction: "Persist sync intent atomically with outcome",
          dispatch: {
            branch: "intent-branch",
            specialistTeamId: opened.team.id,
            nextAction: "Persist sync intent atomically with outcome",
            attempts: [
              { id: "s1", profile: "Implement", agentId: "rn-i1", outcome: "written", tip: tipSha, ts: T1 },
              {
                id: "s2",
                profile: "Review",
                agentId: "rn-i2",
                outcome: "failed",
                tip: tipSha,
                ts: T2,
                review: { line: "FAIL 1/0/0" },
                specialistSync: {
                  status: "pending",
                  dedupeKey: `scheduler-outcome:${dispatchKey}:s2`,
                  workId,
                  stepId: "s2",
                  agentId: "rn-i2",
                  specialistTeamId: opened.team.id,
                  dispatchKey,
                  outcome: "failed",
                  outcomeInput: { status: "failed", sha: tipSha, verdict: "FAIL 1/0/0", summary: "Review rn-i2 failed", ts: T2 },
                  autoClose: false,
                  closeInput: null,
                  ts: T2,
                },
              },
            ],
          },
        },
      },
    }),
    "utf8",
  );
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // Later Review PASS arrives and closes team: closeSpecialistTeam MUST flush the persisted intent first!
  await addSpecialistMember(
    scope,
    opened.team.id,
    { memberId: "s3", role: "review", profile: "Review", title: "Rev 2", agentId: "rn-i3" },
    { homeDir, now: () => Date.parse(T3) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s3",
    { status: "done", verdict: "PASS 0/0/0", ts: T3 },
    { homeDir, autoClose: false, now: () => Date.parse(T3) },
  );
  const closed = await closeSpecialistTeam(
    scope,
    opened.team.id,
    { outcome: "completed", reason: "review-passed" },
    { homeDir, now: () => Date.parse(T4) },
  );
  assert.equal(closed.team.state, "closed");
  assert.equal(closed.team.members.find((m) => m.memberId === "s2")?.status, "failed");
  assert.equal(closed.team.members.find((m) => m.memberId === "s2")?.verdict, "FAIL 1/0/0");

  // Subsequent reconcile is idempotent (intent already settled).
  const rec = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse("2027-01-01T10:10:00.000Z") });
  assert.equal(rec.recovered.length, 0);
  assert.equal(rec.stillPending.length, 0);
});

test("rn-3264ca14e9ed M3: resetDispatch preserves verified legacy attempt identity in dispatchHistory", async (t) => {
  const { homeDir, scope, root } = makeSandbox(t, "vs-sched-m3-reset-history-");
  const T1 = "2027-01-01T11:00:00.000Z";
  const T2 = "2027-01-01T11:02:00.000Z";
  const T3 = "2027-01-01T11:05:00.000Z";
  const workId = "wk-m3-reset";
  const tipSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  mkdirSync(join(homeDir, "studio-scheduler"), { recursive: true });
  writeFileSync(
    join(homeDir, "studio-scheduler", "state.json"),
    JSON.stringify({
      version: 1,
      events: [],
      pending: {},
      ops: {},
      work: {
        [workId]: {
          id: workId,
          project: PROJECT,
          lane: PROJECT,
          kind: "feature",
          status: "active",
          nextAction: "Preserve identity across reset",
          checkpoints: [],
          writerProvenance: [],
          dispatch: {
            branch: "reset-branch",
            revision: 1,
            targetSha: tipSha,
            retryCap: 2,
            stakes: "normal",
            nextAction: "Preserve identity across reset",
            attempts: [
              { id: "r1", profile: "Implement", agentId: "rn-r1", outcome: "written", tip: tipSha, ts: T1 },
              { id: "r2", profile: "Review", agentId: "rn-r2", outcome: "failed", tip: tipSha, ts: T2, review: { line: "FAIL 1/0/0" } },
            ],
          },
        },
      },
    }),
    "utf8",
  );

  // Run real resetDispatch: deletes work.dispatch, but MUST preserve dispatchHistory!
  await resetDispatch(workId, "r2", {
    homeDir,
    rootDir: root,
    now: () => Date.parse(T3),
    backend: { listAgents: async () => [] },
  });

  const stateAfterReset = JSON.parse(readFileSync(join(homeDir, "studio-scheduler", "state.json"), "utf8"));
  assert.equal(stateAfterReset.work[workId].dispatch, undefined);
  assert.equal(stateAfterReset.work[workId].dispatchHistory.length, 1);
  assert.equal(stateAfterReset.work[workId].dispatchHistory[0].dispatchKey, `work:${workId}:r1`);

  // Legacy scheduler-spawn (missing profile/role/dispatchKey) and legacy scheduler-outcome (missing dispatchKey)
  // still recover cleanly via verified dispatchHistory after reset!
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      agentId: "rn-r1",
      error: "legacy spawn before reset",
      payload: { workId, stepId: "r1", agentId: "rn-r1" },
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      agentId: "rn-r2",
      error: "legacy rev spawn before reset",
      payload: { workId, stepId: "r2", agentId: "rn-r2" },
    },
    { homeDir, now: () => Date.parse(T2) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      agentId: "rn-r2",
      error: "legacy rev fail before reset",
      payload: { workId, stepId: "r2", agentId: "rn-r2", outcome: "failed" },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  const rec = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse("2027-01-01T11:10:00.000Z") });
  assert.equal(rec.recovered.length, 4, "3 legacy entries + persisted reset close recovered");
  assert.equal(rec.stillPending.length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  assert.equal(teams[0].dispatchKey, `work:${workId}:r1`);
  assert.equal(teams[0].state, "closed", "reset dispatch team must not remain open as an orphan");
  assert.equal(teams[0].outcome, "cancelled");
  assert.equal(teams[0].members.find((m) => m.memberId === "r1")?.profile, "Implement");
  assert.equal(teams[0].members.find((m) => m.memberId === "r2")?.status, "failed");
  assert.equal(teams[0].members.find((m) => m.memberId === "r2")?.verdict, "FAIL 1/0/0");
});

test("rn-3264ca14e9ed M4: unsettled pending FAIL blocks premature PASS closure so FAIL remains applicable and settles before close", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m4-defer-close-");
  const T1 = "2027-01-01T12:00:00.000Z";
  const T2 = "2027-01-01T12:02:00.000Z";
  const T3 = "2027-01-01T12:05:00.000Z";
  const T4 = "2027-01-01T12:08:00.000Z";
  const workId = "wk-m4-defer-close";
  const dispatchKey = `work:${workId}:s1`;

  // Team has s1 (done) and s3 (Review 2 PASS); s2 (Review 1) has NOT spawned into team yet,
  // while s2's FAIL outcome is already pending in recovery.
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/defer-close`,
      goal: "Pending FAIL blocks premature PASS closure",
      dispatchKey,
      members: [
        { memberId: "s1", role: "implement", profile: "Implement", title: "Impl 1", agentId: "rn-d1" },
        { memberId: "s3", role: "review", profile: "Review", title: "Rev 2", agentId: "rn-d3" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s1",
    { status: "done", ts: T1 },
    { homeDir, autoClose: false, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${dispatchKey}:s2`,
      specialistTeamId: opened.team.id,
      agentId: "rn-d2",
      error: "s2 spawn not yet applied",
      payload: {
        workId,
        stepId: "s2",
        agentId: "rn-d2",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcome: "failed",
        outcomeInput: { status: "failed", verdict: "FAIL 1/0/0", summary: "Rev 1 failed", ts: T2 },
        autoClose: false,
        closeInput: null,
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  // 1. Recording later PASS with autoClose: true MUST NOT auto-close while s2 FAIL is still pending!
  const passRec = await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s3",
    { status: "done", verdict: "PASS 0/0/0", ts: T3 },
    { homeDir, autoClose: true, now: () => Date.parse(T3) },
  );
  assert.equal(passRec.autoClosed, false);
  assert.equal(passRec.team.state, "open");
  assert.equal(passRec.team.members.find((m) => m.memberId === "s3")?.status, "done");

  // 2. Explicit closeSpecialistTeam(completed) MUST refuse while s2 FAIL cannot yet settle!
  await assert.rejects(
    () => closeSpecialistTeam(
      scope,
      opened.team.id,
      { outcome: "completed", reason: "review-passed" },
      { homeDir, now: () => Date.parse(T3) },
    ),
    /earlier FAIL outcome is still pending/,
  );
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.state, "open");

  // Journal the deferred PASS/close outcome (as studio-scheduler does when closeSpecialistTeam fails).
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${dispatchKey}:s3`,
      specialistTeamId: opened.team.id,
      agentId: "rn-d3",
      error: "deferred until earlier FAIL settles",
      payload: {
        workId,
        stepId: "s3",
        agentId: "rn-d3",
        specialistTeamId: opened.team.id,
        dispatchKey,
        outcome: "passed",
        outcomeInput: { status: "done", verdict: "PASS 0/0/0", ts: T3 },
        autoClose: true,
        closeInput: { outcome: "completed", reason: "review-passed" },
        ts: T3,
      },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  // 3. Now s2's spawn arrives; reconcileSpecialistTeams applies s2 spawn -> s2 FAIL -> closes via s3 PASS!
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${dispatchKey}:s2`,
      specialistTeamId: opened.team.id,
      agentId: "rn-d2",
      error: "s2 spawn delayed",
      payload: {
        workId,
        stepId: "s2",
        agentId: "rn-d2",
        specialistTeamId: opened.team.id,
        dispatchKey,
        member: { memberId: "s2", role: "review", profile: "Review", title: "Rev 1", agentId: "rn-d2" },
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  const rec = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T4) });
  assert.equal(rec.stillPending.length, 0);
  assert.equal(rec.recovered.length, 3);

  const finalTeam = getSpecialistTeam(scope, opened.team.id, { homeDir });
  assert.equal(finalTeam?.state, "closed");
  assert.equal(finalTeam?.outcome, "completed");
  assert.equal(finalTeam?.members.find((m) => m.memberId === "s2")?.status, "failed");
  assert.equal(finalTeam?.members.find((m) => m.memberId === "s2")?.verdict, "FAIL 1/0/0");
  assert.equal(finalTeam?.members.find((m) => m.memberId === "s3")?.status, "done");
});

test("rn-04785d96ee6a M2: dispatchUnit persists specialistSpawnSync atomically with agentId and recovers via reconcile after crash", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId, branch } = setupSchedulerRepo(t, {
    proposalId: "unit-m2-spawn-crash",
    branch: "unit-m2-spawn-crash",
  });
  let clockMs = Date.parse("2027-01-01T13:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };
  const opts = { homeDir, rootDir: repoDir, now };
  const work = await createWork(
    { project: PROJECT, lane: PROJECT, kind: "deliver", state: "active", title: "Persist spawn intent", promiseRef: `proposal:${proposalId}`, nextAction: "Persist spawn intent" },
    opts,
  );

  // Simulate a crash immediately after spawnWorker binds agentId in studio-scheduler/state.json,
  // before specialist-teams store or recovery journal is written.
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  let spawnedAgentId = null;
  let spawnedStepId = null;
  let stateAtBind = null;

  const crashError = new Error("simulated crash right after agentId bind");
  await assert.rejects(
    () => dispatchUnit(
      work.workId,
      { cwd: wtDir, targetBranch: "feature", retryCap: 1, stakes: "normal" },
      {
        ...opts,
        spawnWorker: async (args) => {
          spawnedStepId = args.labels["vs.scheduler-attempt"];
          spawnedAgentId = "rn-m2-crash-1";
          return { id: spawnedAgentId };
        },
        backend: {
          waitForFinish: async () => {
            // Capture persisted state right after bind+sync, then abort.
            stateAtBind = JSON.parse(readFileSync(join(homeDir, "studio-scheduler", "state.json"), "utf8"));
            throw crashError;
          },
        },
      },
    ),
    /simulated crash right after agentId bind/,
  );

  assert.ok(spawnedStepId);
  assert.equal(stateAtBind.work[work.workId].dispatch.attempts[0].agentId, spawnedAgentId);
  assert.equal(stateAtBind.work[work.workId].dispatch.attempts[0].specialistSpawnSync?.status, "synced");

  // Now simulate the exact crash window BEFORE specialist-teams store or recovery journal was written:
  // remove specialist-teams store, reset specialistTeamId to null and specialistSpawnSync.status to "pending"
  // (the exact durable state written atomically with agentId before syncSchedulerSpawn ran).
  rmSync(storePath, { force: true });
  const statePath = join(homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  delete st.work[work.workId].dispatch.specialistTeamId;
  st.work[work.workId].dispatch.attempts[0].specialistSpawnSync.status = "pending";
  st.work[work.workId].dispatch.attempts[0].specialistSpawnSync.specialistTeamId = null;
  writeFileSync(statePath, JSON.stringify(st, null, 2) + "\n", "utf8");

  assert.equal(listSpecialistTeams(scope, {}, { homeDir }).length, 0);
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // reconcileSpecialistTeams recovers the spawn intent directly from studio-scheduler/state.json!
  const rec1 = await reconcileSpecialistTeams(scope, { homeDir, now });
  assert.equal(rec1.schedulerIntentError, null);
  assert.equal(rec1.recovered.length, 1);
  assert.equal(rec1.recovered[0].op, "scheduler-spawn");
  assert.equal(rec1.stillPending.length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  assert.equal(teams[0].dispatchKey, `work:${work.workId}:${spawnedStepId}`);
  assert.equal(teams[0].members.length, 1);
  assert.equal(teams[0].members[0].memberId, spawnedStepId);
  assert.equal(teams[0].members[0].agentId, spawnedAgentId);
  assert.equal(teams[0].members[0].profile, "Implement");

  // Second reconcile is idempotent.
  const rec2 = await reconcileSpecialistTeams(scope, { homeDir, now });
  assert.equal(rec2.recovered.length, 0);
  assert.equal(rec2.stillPending.length, 0);
  assert.equal(rec2.schedulerIntentError, null);
});

test("rn-04785d96ee6a M2: resumed dispatchUnit recovers missing specialist team membership before waitForFinish and outcome", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId, branch } = setupSchedulerRepo(t, {
    proposalId: "unit-m2-resume",
    branch: "unit-m2-resume",
  });
  let clockMs = Date.parse("2027-01-01T14:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };
  const opts = { homeDir, rootDir: repoDir, now };
  const work = await createWork(
    { project: PROJECT, lane: PROJECT, kind: "deliver", state: "active", title: "Resume missing member", promiseRef: `proposal:${proposalId}`, nextAction: "Resume missing member" },
    opts,
  );

  // Produce an Implement commit on wtDir and pre-populate state.json as if the process crashed right after
  // binding Review attempt's agentId (with specialistSpawnSync pending), while specialist-teams only has s1 (done).
  writeFileSync(join(wtDir, "feature.txt"), "hello\n", "utf8");
  runGit(wtDir, "add", "feature.txt");
  runGit(wtDir, "commit", "-qm", "implement feature");
  const featureTip = runGit(wtDir, "rev-parse", "HEAD");

  const dispatchKey = `work:${work.workId}:s1`;
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/${branch}`,
      goal: "Resume missing member",
      dispatchKey,
      members: [
        { memberId: "s1", role: "implement", profile: "Implement", title: `Implement · ${branch}`, agentId: "rn-res-impl" },
      ],
    },
    { homeDir, now },
  );
  await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "s1",
    { status: "done", sha: featureTip, ts: new Date(now()).toISOString() },
    { homeDir, autoClose: false, now },
  );

  const statePath = join(homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  st.work[work.workId].writerProvenance = [
    { agentId: "rn-res-impl", model: "claude-sonnet-4-6", family: "anthropic", branch, sha: featureTip },
  ];
  st.work[work.workId].dispatch = {
    cwd: wtDir,
    targetBranch: "feature",
    revision: 1,
    targetSha: baseSha,
    retryCap: 1,
    stakes: "normal",
    stakesReason: undefined,
    nextAction: "Resume missing member",
    branch,
    base: baseSha,
    priorRetries: 0,
    specialistTeamId: opened.team.id,
    attempts: [
      { id: "s1", profile: "Implement", tip: featureTip, ts: new Date(now()).toISOString(), runId: null, agentId: "rn-res-impl", outcome: "written", family: "anthropic", model: "claude-sonnet-4-6" },
      {
        id: "s2",
        profile: "Review",
        tip: featureTip,
        ts: new Date(now()).toISOString(),
        runId: null,
        agentId: "rn-res-rev",
        reviewBase: baseSha,
        specialistSpawnSync: {
          status: "pending",
          dedupeKey: `scheduler-spawn:${dispatchKey}:s2`,
          workId: work.workId,
          stepId: "s2",
          agentId: "rn-res-rev",
          specialistTeamId: opened.team.id,
          dispatchKey,
          name: `${PROJECT}/${branch}`,
          goal: "Resume missing member",
          commitmentIds: [`proposal:${proposalId}`],
          member: { memberId: "s2", role: "review", profile: "Review", title: `Review · ${branch}`, agentId: "rn-res-rev" },
          ts: new Date(now()).toISOString(),
        },
      },
    ],
  };
  writeFileSync(statePath, JSON.stringify(st, null, 2) + "\n", "utf8");

  // Confirm s2 is NOT yet a member before resuming dispatchUnit.
  assert.equal(getSpecialistTeam(scope, opened.team.id, { homeDir })?.members.some((m) => m.memberId === "s2"), false);

  let memberPresentDuringWait = false;
  let spawnSyncStatusDuringWait = null;
  const receipt = await dispatchUnit(
    work.workId,
    { cwd: wtDir, targetBranch: "feature", retryCap: 1, stakes: "normal" },
    {
      ...opts,
      spawnWorker: async () => {
        throw new Error("should not spawn a new worker on resumed pending attempt");
      },
      backend: {
        waitForFinish: async (agentId) => {
          assert.equal(agentId, "rn-res-rev");
          const teamNow = getSpecialistTeam(scope, opened.team.id, { homeDir });
          memberPresentDuringWait = Boolean(teamNow?.members.some((m) => m.memberId === "s2" && m.agentId === "rn-res-rev"));
          const stNow = JSON.parse(readFileSync(statePath, "utf8"));
          spawnSyncStatusDuringWait = stNow.work[work.workId].dispatch.attempts[1].specialistSpawnSync?.status ?? null;
          return {
            status: "idle",
            agent: {
              id: "rn-res-rev",
              provider: "openai",
              model: "gpt-5.4",
              chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
              labels: {
                "vs.scheduler-attempt": "s2",
                "vs.work-id": work.workId,
                profile: "Review",
                branch,
                "vs.review-base": baseSha,
                "vs.review-tip": featureTip,
              },
            },
          };
        },
        fetchAgentTimeline: async () => ({
          entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${baseSha}..${featureTip}\nAll checks verified.` } }],
        }),
      },
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(memberPresentDuringWait, true, "missing member must be recovered BEFORE waitForFinish/outcome");
  assert.equal(spawnSyncStatusDuringWait, "synced");

  const finalTeam = getSpecialistTeam(scope, opened.team.id, { homeDir });
  assert.equal(finalTeam?.state, "closed");
  assert.equal(finalTeam?.outcome, "completed");
  assert.equal(finalTeam?.members.find((m) => m.memberId === "s2")?.status, "done");
  assert.ok(finalTeam?.members.find((m) => m.memberId === "s2")?.verdict?.startsWith("PASS 0/0/0"));
});

test("rn-04785d96ee6a M3: resetDispatch and cancel close preserve earlier pending FAIL (immediate flush and deferred settle)", async (t) => {
  const { homeDir, scope, root } = makeSandbox(t, "vs-sched-m3-cancel-fail-");
  const T1 = "2027-01-01T15:00:00.000Z";
  const T2 = "2027-01-01T15:02:00.000Z";
  const T3 = "2027-01-01T15:05:00.000Z";
  const T4 = "2027-01-01T15:08:00.000Z";
  const tipSha = "cccccccccccccccccccccccccccccccccccccccc";

  // Part A: resetDispatch when s2 FAIL is pending in state.json flushes FAIL before closing team as cancelled.
  const workA = "wk-m3-reset-flush";
  const keyA = `work:${workA}:a1`;
  const teamA = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/reset-flush`,
      goal: "Flush FAIL on reset",
      dispatchKey: keyA,
      members: [
        { memberId: "a1", role: "implement", profile: "Implement", title: "Impl A", agentId: "rn-a1" },
        { memberId: "a2", role: "review", profile: "Review", title: "Rev A", agentId: "rn-a2" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    teamA.team.id,
    "a1",
    { status: "done", sha: tipSha, ts: T1 },
    { homeDir, autoClose: false, now: () => Date.parse(T1) },
  );

  // Part B: resetDispatch when s2 FAIL CANNOT settle yet (s2 spawn missing) MUST refuse cancelled close,
  // keep team open, journal close, and replay s2 spawn -> s2 FAIL -> close(cancelled) once s2 spawn arrives!
  const workB = "wk-m3-reset-defer";
  const keyB = `work:${workB}:b1`;
  const teamB = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/reset-defer`,
      goal: "Defer cancel close while FAIL unsettled",
      dispatchKey: keyB,
      members: [
        { memberId: "b1", role: "implement", profile: "Implement", title: "Impl B", agentId: "rn-b1" },
        { memberId: "b3", role: "implement", profile: "Implement", title: "Impl B2", agentId: "rn-b3" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(
    scope,
    teamB.team.id,
    "b1",
    { status: "done", sha: tipSha, ts: T1 },
    { homeDir, autoClose: false, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-outcome",
      dedupeKey: `scheduler-outcome:${keyB}:b2`,
      specialistTeamId: teamB.team.id,
      agentId: "rn-b2",
      error: "b2 spawn missing",
      payload: {
        workId: workB,
        stepId: "b2",
        agentId: "rn-b2",
        specialistTeamId: teamB.team.id,
        dispatchKey: keyB,
        outcome: "failed",
        outcomeInput: { status: "failed", sha: tipSha, verdict: "FAIL 1/0/0", summary: "Rev B failed", ts: T2 },
        autoClose: false,
        closeInput: null,
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  writeSchedulerState(homeDir, {
    version: 1,
    events: [],
    pending: {},
    ops: {},
    work: {
      [workA]: {
        id: workA,
        project: PROJECT,
        lane: PROJECT,
        kind: "feature",
        status: "active",
        nextAction: "Flush FAIL on reset",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "reset-flush",
          revision: 1,
          targetSha: tipSha,
          retryCap: 2,
          stakes: "normal",
          nextAction: "Flush FAIL on reset",
          specialistTeamId: teamA.team.id,
          attempts: [
            { id: "a1", profile: "Implement", agentId: "rn-a1", outcome: "written", tip: tipSha, ts: T1 },
            {
              id: "a2",
              profile: "Review",
              agentId: "rn-a2",
              outcome: "failed",
              tip: tipSha,
              ts: T2,
              review: { line: "FAIL 1/0/0" },
              specialistSync: {
                status: "pending",
                dedupeKey: `scheduler-outcome:${keyA}:a2`,
                workId: workA,
                stepId: "a2",
                agentId: "rn-a2",
                specialistTeamId: teamA.team.id,
                dispatchKey: keyA,
                outcome: "failed",
                outcomeInput: { status: "failed", sha: tipSha, verdict: "FAIL 1/0/0", summary: "Rev A failed", ts: T2 },
                autoClose: false,
                closeInput: null,
                ts: T2,
              },
            },
          ],
        },
      },
      [workB]: {
        id: workB,
        project: PROJECT,
        lane: PROJECT,
        kind: "feature",
        status: "active",
        nextAction: "Defer cancel close while FAIL unsettled",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "reset-defer",
          revision: 1,
          targetSha: tipSha,
          retryCap: 2,
          stakes: "normal",
          nextAction: "Defer cancel close while FAIL unsettled",
          specialistTeamId: teamB.team.id,
          attempts: [
            { id: "b1", profile: "Implement", agentId: "rn-b1", outcome: "written", tip: tipSha, ts: T1 },
            { id: "b2", profile: "Review", agentId: "rn-b2", outcome: "failed", tip: tipSha, ts: T2, review: { line: "FAIL 1/0/0" } },
            { id: "b3", profile: "Implement", agentId: "rn-b3", outcome: null, tip: tipSha, ts: T3 },
          ],
        },
      },
    },
  });

  // Reset A: flushes pending FAIL from dispatchHistory, then closes as cancelled with FAIL preserved.
  await resetDispatch(workA, "a2", {
    homeDir,
    rootDir: root,
    now: () => Date.parse(T3),
    backend: { listAgents: async () => [] },
  });
  const afterA = getSpecialistTeam(scope, teamA.team.id, { homeDir });
  assert.equal(afterA?.state, "closed");
  assert.equal(afterA?.outcome, "cancelled");
  assert.equal(afterA?.members.find((m) => m.memberId === "a2")?.status, "failed");
  assert.equal(afterA?.members.find((m) => m.memberId === "a2")?.verdict, "FAIL 1/0/0");

  // Direct cancel close on B MUST reject with CONFLICT while b2 FAIL is unsettled!
  await assert.rejects(
    () => closeSpecialistTeam(
      scope,
      teamB.team.id,
      { outcome: "cancelled", reason: "dispatch-reset" },
      { homeDir, now: () => Date.parse(T3) },
    ),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.CONFLICT && /earlier FAIL outcome is still pending/.test(err.message),
  );

  // Reset B: refuses premature cancel close, keeps teamB open, journals close(cancelled).
  await resetDispatch(workB, "b3", {
    homeDir,
    rootDir: root,
    now: () => Date.parse(T3),
    backend: { listAgents: async () => [] },
  });
  assert.equal(getSpecialistTeam(scope, teamB.team.id, { homeDir })?.state, "open");
  const pendingB = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  assert.ok(pendingB.some((f) => f.op === "close" && f.specialistTeamId === teamB.team.id));

  // Now b2's spawn arrives; reconcile replays b2 spawn -> b2 FAIL -> close(cancelled) in causal order!
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${keyB}:b2`,
      specialistTeamId: teamB.team.id,
      agentId: "rn-b2",
      error: "b2 spawn delayed",
      payload: {
        workId: workB,
        stepId: "b2",
        agentId: "rn-b2",
        specialistTeamId: teamB.team.id,
        dispatchKey: keyB,
        member: { memberId: "b2", role: "review", profile: "Review", title: "Rev B", agentId: "rn-b2" },
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  const rec = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T4) });
  assert.equal(rec.schedulerIntentError, null);
  assert.equal(rec.stillPending.length, 0);
  const finalB = getSpecialistTeam(scope, teamB.team.id, { homeDir });
  assert.equal(finalB?.state, "closed");
  assert.equal(finalB?.outcome, "cancelled");
  assert.equal(finalB?.closeReason, "dispatch-reset");
  assert.equal(finalB?.members.find((m) => m.memberId === "b2")?.status, "failed");
  assert.equal(finalB?.members.find((m) => m.memberId === "b2")?.verdict, "FAIL 1/0/0");
});

test("rn-04785d96ee6a M4: unreadable scheduler intent state (parse error, EISDIR read error, invalid schema) is distinguished from empty and blocks closure", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m4-unreadable-");
  const T1 = "2027-01-01T16:00:00.000Z";
  const T2 = "2027-01-01T16:02:00.000Z";
  const workId = "wk-m4-unreadable";
  const dispatchKey = `work:${workId}:u1`;

  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: `${PROJECT}/unreadable-state`,
      goal: "Fail closed on unreadable intent state",
      dispatchKey,
      members: [
        { memberId: "u1", role: "implement", profile: "Implement", title: "Impl U", agentId: "rn-u1" },
      ],
    },
    { homeDir, now: () => Date.parse(T1) },
  );

  // 1. Missing state.json is genuinely empty: no schedulerIntentError.
  const flushMissing = await flushPendingSchedulerSyncFailures(scope, { specialistTeamId: opened.team.id, dispatchKey, workId }, { homeDir, now: () => Date.parse(T1) });
  assert.equal(flushMissing.schedulerIntentError, null);
  const recMissing = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T1) });
  assert.equal(recMissing.schedulerIntentError, null);

  // 2. Corrupt JSON (parse error): blocks auto-close, blocks completed/cancelled close with CORRUPT, surfaces PARSE_ERROR.
  const stateDir = join(homeDir, "studio-scheduler");
  const statePath = join(stateDir, "state.json");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, "{not-valid-json", "utf8");

  const doneRec = await recordSpecialistMemberOutcome(
    scope,
    opened.team.id,
    "u1",
    { status: "done", verdict: "PASS 0/0/0", ts: T2 },
    { homeDir, autoClose: true, now: () => Date.parse(T2) },
  );
  assert.equal(doneRec.autoClosed, false, "parse error in intent state must block auto-close");
  assert.equal(doneRec.team.state, "open");

  await assert.rejects(
    () => closeSpecialistTeam(scope, opened.team.id, { outcome: "completed", reason: "review-passed" }, { homeDir, now: () => Date.parse(T2) }),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.CORRUPT && /failed to parse persisted scheduler state/.test(err.message),
  );
  await assert.rejects(
    () => closeSpecialistTeam(scope, opened.team.id, { outcome: "cancelled", reason: "dispatch-reset" }, { homeDir, now: () => Date.parse(T2) }),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.CORRUPT && /failed to parse persisted scheduler state/.test(err.message),
  );

  const flushParse = await flushPendingSchedulerSyncFailures(scope, { specialistTeamId: opened.team.id, dispatchKey, workId }, { homeDir, now: () => Date.parse(T2) });
  assert.equal(flushParse.schedulerIntentError?.code, "PARSE_ERROR");
  const recParse = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T2) });
  assert.equal(recParse.schedulerIntentError?.code, "PARSE_ERROR");

  // 3. Invalid schema (valid JSON but missing .work object): surfaces INVALID_SCHEMA and blocks closure.
  writeFileSync(statePath, JSON.stringify({ version: 1 }), "utf8");
  await assert.rejects(
    () => closeSpecialistTeam(scope, opened.team.id, { outcome: "completed", reason: "review-passed" }, { homeDir, now: () => Date.parse(T2) }),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.CORRUPT && /invalid persisted scheduler state schema/.test(err.message),
  );
  const recSchema = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T2) });
  assert.equal(recSchema.schedulerIntentError?.code, "INVALID_SCHEMA");

  // 4. Read error (EISDIR — directory at state.json path): surfaces EISDIR and blocks closure.
  rmSync(statePath, { force: true });
  mkdirSync(statePath, { recursive: true });
  await assert.rejects(
    () => closeSpecialistTeam(scope, opened.team.id, { outcome: "cancelled", reason: "dispatch-reset" }, { homeDir, now: () => Date.parse(T2) }),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.CORRUPT && /failed to read persisted scheduler state/.test(err.message),
  );
  const flushReadErr = await flushPendingSchedulerSyncFailures(scope, { specialistTeamId: opened.team.id, dispatchKey, workId }, { homeDir, now: () => Date.parse(T2) });
  assert.equal(flushReadErr.schedulerIntentError?.code, "EISDIR");
  const recReadErr = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T2) });
  assert.equal(recReadErr.schedulerIntentError?.code, "EISDIR");

  // 5. Once state.json is restored to readable valid state with no pending FAIL, closure succeeds cleanly.
  rmSync(statePath, { recursive: true, force: true });
  writeSchedulerState(homeDir, { version: 1, work: {} });
  const closed = await closeSpecialistTeam(
    scope,
    opened.team.id,
    { outcome: "completed", reason: "review-passed" },
    { homeDir, now: () => Date.parse("2027-01-01T16:05:00.000Z") },
  );
  assert.equal(closed.team.state, "closed");
  assert.equal(closed.team.outcome, "completed");
});

test("rn-e82ee6c60028 M1: syncSchedulerSpawn adds missing member when dispatchSpecialistTeam returns created:false and never marks synced on add failure", async (t) => {
  const { homeDir, scope, repoDir, wtDir, baseSha, proposalId, branch } = setupSchedulerRepo(t, {
    proposalId: "unit-m1-race",
    branch: "unit-m1-race",
  });
  let clockMs = Date.parse("2027-01-01T17:00:00.000Z");
  const now = () => {
    clockMs += 1000;
    return clockMs;
  };
  const opts = { homeDir, rootDir: repoDir, now };
  const work = await createWork(
    {
      project: PROJECT,
      lane: PROJECT,
      kind: "deliver",
      state: "active",
      title: "M1 created:false race",
      promiseRef: `proposal:${proposalId}`,
      nextAction: "M1 created:false race",
    },
    opts,
  );

  writeFileSync(join(wtDir, "m1.txt"), "m1\n", "utf8");
  runGit(wtDir, "add", "m1.txt");
  runGit(wtDir, "commit", "-qm", "m1 impl");
  const featureTip = runGit(wtDir, "rev-parse", "HEAD");
  const dispatchKey = `work:${work.workId}:s1`;

  // Pre-populate state.json: s1 is done (no team in specialist-teams store yet, specialistTeamId=null),
  // s2 is a resumed Review attempt with specialistSpawnSync pending.
  const statePath = join(homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(statePath, "utf8"));
  st.work[work.workId].writerProvenance = [
    { agentId: "rn-m1-impl", model: "claude-sonnet-4-6", family: "anthropic", branch, sha: featureTip },
  ];
  st.work[work.workId].dispatch = {
    cwd: wtDir,
    targetBranch: "feature",
    revision: 1,
    targetSha: baseSha,
    retryCap: 1,
    stakes: "normal",
    nextAction: "M1 created:false race",
    branch,
    base: baseSha,
    priorRetries: 0,
    attempts: [
      {
        id: "s1",
        profile: "Implement",
        tip: featureTip,
        ts: new Date(now()).toISOString(),
        runId: null,
        agentId: "rn-m1-impl",
        outcome: "written",
        family: "anthropic",
        model: "claude-sonnet-4-6",
      },
      {
        id: "s2",
        profile: "Review",
        tip: featureTip,
        ts: new Date(now()).toISOString(),
        runId: null,
        agentId: "rn-m1-rev",
        reviewBase: baseSha,
        specialistSpawnSync: {
          status: "pending",
          dedupeKey: `scheduler-spawn:${dispatchKey}:s2`,
          workId: work.workId,
          stepId: "s2",
          agentId: "rn-m1-rev",
          specialistTeamId: null,
          dispatchKey,
          name: `${PROJECT}/${branch}`,
          goal: "M1 created:false race",
          commitmentIds: [`proposal:${proposalId}`],
          member: { memberId: "s2", role: "review", profile: "Review", title: `Review · ${branch}`, agentId: "rn-m1-rev" },
          ts: new Date(now()).toISOString(),
        },
      },
    ],
  };
  writeFileSync(statePath, JSON.stringify(st, null, 2) + "\n", "utf8");

  // Hold the specialist-teams store lock briefly so resolveSpecialistTeamId sees no team (returns null),
  // then dispatchSpecialistTeam waits on the lock while a concurrent writer creates the team with ONLY s1.
  // When the lock releases, dispatchSpecialistTeam returns { team, created: false } without s2!
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const lockPath = `${storePath}.lock`;
  mkdirSync(join(storePath, ".."), { recursive: true });
  writeFileSync(lockPath, "race-holder", { flag: "wx" });
  const releaseTimer = setTimeout(() => {
    const teamRecord = {
      id: "spt_race_s1",
      teamId: PROJECT,
      laneId: PROJECT,
      name: `${PROJECT}/${branch}`,
      goal: "M1 created:false race",
      dispatchKey,
      commitmentIds: [`proposal:${proposalId}`],
      state: "open",
      outcome: null,
      closeReason: null,
      summary: "",
      members: [
        {
          memberId: "s1",
          role: "implement",
          profile: "Implement",
          title: `Implement · ${branch}`,
          agentId: "rn-m1-impl",
          priorFailedMemberIds: [],
          status: "done",
          summary: "",
          sha: featureTip,
          refs: [],
          verdict: null,
          startedAt: new Date(clockMs).toISOString(),
          completedAt: new Date(clockMs).toISOString(),
          archivedAt: null,
        },
      ],
      createdAt: new Date(clockMs).toISOString(),
      updatedAt: new Date(clockMs).toISOString(),
      closedAt: null,
    };
    writeFileSync(
      storePath,
      JSON.stringify({ schemaVersion: 1, teamId: PROJECT, laneId: PROJECT, teams: [teamRecord] }, null, 2) + "\n",
      "utf8",
    );
    rmSync(lockPath, { force: true });
  }, 60);
  t.after(() => {
    clearTimeout(releaseTimer);
    rmSync(lockPath, { force: true });
  });

  let memberPresentDuringWait = false;
  let spawnSyncStatusDuringWait = null;
  const receipt = await dispatchUnit(
    work.workId,
    { cwd: wtDir, targetBranch: "feature", retryCap: 1, stakes: "normal" },
    {
      ...opts,
      spawnWorker: async () => {
        throw new Error("should not spawn new worker");
      },
      backend: {
        waitForFinish: async (agentId) => {
          assert.equal(agentId, "rn-m1-rev");
          const teamNow = getSpecialistTeam(scope, "spt_race_s1", { homeDir });
          memberPresentDuringWait = Boolean(teamNow?.members.some((m) => m.memberId === "s2" && m.agentId === "rn-m1-rev"));
          const stNow = JSON.parse(readFileSync(statePath, "utf8"));
          spawnSyncStatusDuringWait = stNow.work[work.workId].dispatch.attempts[1].specialistSpawnSync?.status ?? null;
          return {
            status: "idle",
            agent: {
              id: "rn-m1-rev",
              provider: "openai",
              model: "gpt-5.4",
              chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
              labels: {
                "vs.scheduler-attempt": "s2",
                "vs.work-id": work.workId,
                profile: "Review",
                branch,
                "vs.review-base": baseSha,
                "vs.review-tip": featureTip,
              },
            },
          };
        },
        fetchAgentTimeline: async () => ({
          entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${baseSha}..${featureTip}\nVerified.` } }],
        }),
      },
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(memberPresentDuringWait, true, "s2 must be added via addSpecialistMember when dispatchSpecialistTeam returns created:false");
  assert.equal(spawnSyncStatusDuringWait, "synced");

  const finalTeam = getSpecialistTeam(scope, "spt_race_s1", { homeDir });
  assert.equal(finalTeam?.state, "closed");
  assert.equal(finalTeam?.outcome, "completed");
  assert.equal(finalTeam?.members.find((m) => m.memberId === "s2")?.status, "done");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);
});

test("rn-e82ee6c60028 M1: replaySchedulerSpawn adds missing member when concurrent writer creates team before dispatchSpecialistTeam", async (t) => {
  const { homeDir, scope } = makeSandbox(t, "vs-sched-m1-replay-race-");
  const T1 = "2027-01-01T17:10:00.000Z";
  const T2 = "2027-01-01T17:11:00.000Z";
  const workId = "wk-m1-replay-race";
  const dispatchKey = `work:${workId}:s1`;

  await recordSpecialistSyncFailure(
    scope,
    {
      op: "scheduler-spawn",
      dedupeKey: `scheduler-spawn:${dispatchKey}:s2`,
      agentId: "rn-m1-rep-2",
      error: "initial spawn failed",
      payload: {
        workId,
        stepId: "s2",
        agentId: "rn-m1-rep-2",
        dispatchKey,
        name: `${PROJECT}/m1-rep`,
        goal: "Replay race",
        commitmentIds: [],
        member: { memberId: "s2", role: "review", profile: "Review", title: "Rev 2", agentId: "rn-m1-rep-2" },
        ts: T2,
      },
    },
    { homeDir, now: () => Date.parse(T2) },
  );

  // Hold lock so resolveSchedulerReplayTeam sees not-found, then concurrent writer creates team with s1 only.
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const lockPath = `${storePath}.lock`;
  mkdirSync(join(storePath, ".."), { recursive: true });
  writeFileSync(lockPath, "race-holder", { flag: "wx" });
  const releaseTimer = setTimeout(() => {
    const teamRecord = {
      id: "spt_rep_race_s1",
      teamId: PROJECT,
      laneId: PROJECT,
      name: `${PROJECT}/m1-rep`,
      goal: "Replay race",
      dispatchKey,
      commitmentIds: [],
      state: "open",
      outcome: null,
      closeReason: null,
      summary: "",
      members: [
        {
          memberId: "s1",
          role: "implement",
          profile: "Implement",
          title: "Impl 1",
          agentId: "rn-m1-rep-1",
          priorFailedMemberIds: [],
          status: "done",
          summary: "",
          sha: null,
          refs: [],
          verdict: null,
          startedAt: T1,
          completedAt: T1,
          archivedAt: null,
        },
      ],
      createdAt: T1,
      updatedAt: T1,
      closedAt: null,
    };
    writeFileSync(
      storePath,
      JSON.stringify({ schemaVersion: 1, teamId: PROJECT, laneId: PROJECT, teams: [teamRecord] }, null, 2) + "\n",
      "utf8",
    );
    rmSync(lockPath, { force: true });
  }, 60);
  t.after(() => {
    clearTimeout(releaseTimer);
    rmSync(lockPath, { force: true });
  });

  const rec = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse("2027-01-01T17:12:00.000Z") });
  assert.equal(rec.recovered.length, 1);
  assert.equal(rec.stillPending.length, 0);

  const team = getSpecialistTeam(scope, "spt_rep_race_s1", { homeDir });
  assert.equal(team?.members.length, 2);
  assert.ok(team?.members.some((m) => m.memberId === "s2" && m.agentId === "rn-m1-rep-2"), "s2 must be added on created:false replay");
});

test("rn-e82ee6c60028 M2: resetDispatch, retireWork, and closeWork during unresolved spawn-sync never drop close or leave orphan open teams", async (t) => {
  const { homeDir, scope, root } = makeSandbox(t, "vs-sched-m2-close-orphan-");
  const T1 = "2027-01-01T18:00:00.000Z";
  const T2 = "2027-01-01T18:01:00.000Z";
  const T3 = "2027-01-01T18:02:00.000Z";
  const T4 = "2027-01-01T18:05:00.000Z";
  const tipSha = "dddddddddddddddddddddddddddddddddddddddd";

  const wkReset = "wk-m2-reset";
  const keyReset = `work:${wkReset}:r1`;
  const wkRetire = "wk-m2-retire";
  const keyRetire = `work:${wkRetire}:t1`;
  const wkClose = "wk-m2-close";
  const keyClose = `work:${wkClose}:c1`;

  writeSchedulerState(homeDir, {
    version: 1,
    events: [],
    pending: {},
    ops: {},
    work: {
      [wkReset]: {
        workId: wkReset,
        project: PROJECT,
        lane: PROJECT,
        kind: "deliver",
        state: "active",
        nextAction: "Reset with unresolved spawn and earlier FAIL",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "m2-reset",
          revision: 1,
          targetSha: tipSha,
          retryCap: 2,
          stakes: "normal",
          nextAction: "Reset with unresolved spawn and earlier FAIL",
          attempts: [
            {
              id: "r1",
              profile: "Implement",
              agentId: "rn-r1",
              outcome: "written",
              tip: tipSha,
              ts: T1,
              specialistSpawnSync: {
                status: "pending",
                dedupeKey: `scheduler-spawn:${keyReset}:r1`,
                workId: wkReset,
                stepId: "r1",
                agentId: "rn-r1",
                specialistTeamId: null,
                dispatchKey: keyReset,
                name: `${PROJECT}/m2-reset`,
                goal: "Reset with unresolved spawn and earlier FAIL",
                commitmentIds: [],
                member: { memberId: "r1", role: "implement", profile: "Implement", title: "Impl R1", agentId: "rn-r1" },
                ts: T1,
              },
            },
            {
              id: "r2",
              profile: "Review",
              agentId: "rn-r2",
              outcome: "failed",
              tip: tipSha,
              ts: T2,
              review: { line: "FAIL 1/0/0" },
              specialistSpawnSync: {
                status: "pending",
                dedupeKey: `scheduler-spawn:${keyReset}:r2`,
                workId: wkReset,
                stepId: "r2",
                agentId: "rn-r2",
                specialistTeamId: null,
                dispatchKey: keyReset,
                name: `${PROJECT}/m2-reset`,
                goal: "Reset with unresolved spawn and earlier FAIL",
                commitmentIds: [],
                member: { memberId: "r2", role: "review", profile: "Review", title: "Rev R2", agentId: "rn-r2" },
                ts: T2,
              },
              specialistSync: {
                status: "pending",
                dedupeKey: `scheduler-outcome:${keyReset}:r2`,
                workId: wkReset,
                stepId: "r2",
                agentId: "rn-r2",
                specialistTeamId: null,
                dispatchKey: keyReset,
                outcome: "failed",
                outcomeInput: { status: "failed", sha: tipSha, verdict: "FAIL 1/0/0", summary: "Rev R2 failed", ts: T2 },
                autoClose: false,
                closeInput: null,
                ts: T2,
              },
            },
          ],
        },
      },
      [wkRetire]: {
        workId: wkRetire,
        project: PROJECT,
        lane: PROJECT,
        kind: "deliver",
        state: "active",
        nextAction: "Retire with unresolved spawn",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "m2-retire",
          revision: 1,
          targetSha: tipSha,
          retryCap: 1,
          stakes: "normal",
          nextAction: "Retire with unresolved spawn",
          attempts: [
            {
              id: "t1",
              profile: "Implement",
              agentId: "rn-t1",
              outcome: "written",
              tip: tipSha,
              ts: T1,
              specialistSpawnSync: {
                status: "pending",
                dedupeKey: `scheduler-spawn:${keyRetire}:t1`,
                workId: wkRetire,
                stepId: "t1",
                agentId: "rn-t1",
                specialistTeamId: null,
                dispatchKey: keyRetire,
                name: `${PROJECT}/m2-retire`,
                goal: "Retire with unresolved spawn",
                commitmentIds: [],
                member: { memberId: "t1", role: "implement", profile: "Implement", title: "Impl T1", agentId: "rn-t1" },
                ts: T1,
              },
            },
          ],
        },
      },
      [wkClose]: {
        workId: wkClose,
        project: PROJECT,
        lane: PROJECT,
        kind: "deliver",
        state: "active",
        nextAction: "CloseWork with unresolved spawn",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "m2-close",
          revision: 1,
          targetSha: tipSha,
          retryCap: 1,
          stakes: "normal",
          nextAction: "CloseWork with unresolved spawn",
          attempts: [
            {
              id: "c1",
              profile: "Implement",
              agentId: "rn-c1",
              outcome: "written",
              tip: tipSha,
              ts: T1,
              specialistSpawnSync: {
                status: "pending",
                dedupeKey: `scheduler-spawn:${keyClose}:c1`,
                workId: wkClose,
                stepId: "c1",
                agentId: "rn-c1",
                specialistTeamId: null,
                dispatchKey: keyClose,
                name: `${PROJECT}/m2-close`,
                goal: "CloseWork with unresolved spawn",
                commitmentIds: [],
                member: { memberId: "c1", role: "implement", profile: "Implement", title: "Impl C1", agentId: "rn-c1" },
                ts: T1,
              },
            },
          ],
        },
      },
    },
  });

  // Corrupt the specialist-teams store so flush & list fail during resetDispatch, retireWork, and closeWork.
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  mkdirSync(join(storePath, ".."), { recursive: true });
  writeFileSync(storePath, "{corrupt-store-during-close", "utf8");

  const schedOpts = {
    homeDir,
    rootDir: root,
    now: () => Date.parse(T3),
    backend: { listAgents: async () => [] },
  };
  await resetDispatch(wkReset, "r2", schedOpts);
  await retireWork(wkRetire, { outcome: "needs-owner", reason: "DIRTY_CHECKOUT" }, schedOpts);
  await closeWork(wkClose, { reason: "superseded" }, schedOpts);

  // Pending close rows keyed by dispatchKey must be recorded in recovery journal (no silent drop).
  const pendingBeforeHeal = listSpecialistSyncFailures(scope, { pending: true }, { homeDir });
  for (const key of [keyReset, keyRetire, keyClose]) {
    assert.ok(
      pendingBeforeHeal.some((f) => f.op === "close" && f.payload?.dispatchKey === key),
      `expected pending close keyed by dispatchKey ${key}`,
    );
  }

  // Heal the store and run reconcileSpecialistTeams.
  rmSync(storePath, { force: true });
  const archived = [];
  const rec1 = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T4),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });
  assert.equal(rec1.schedulerIntentError, null);
  assert.equal(rec1.stillPending.length, 0);
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 3);
  assert.equal(teams.filter((tm) => tm.state === "open").length, 0, "no orphan open teams may remain");

  const tmReset = teams.find((tm) => tm.dispatchKey === keyReset);
  assert.equal(tmReset?.state, "closed");
  assert.equal(tmReset?.outcome, "cancelled");
  assert.equal(tmReset?.closeReason, "dispatch-reset");
  assert.equal(tmReset?.members.find((m) => m.memberId === "r2")?.status, "failed", "earlier FAIL preserved across reset replay");
  assert.equal(tmReset?.members.find((m) => m.memberId === "r2")?.verdict, "FAIL 1/0/0");

  const tmRetire = teams.find((tm) => tm.dispatchKey === keyRetire);
  assert.equal(tmRetire?.state, "closed");
  assert.equal(tmRetire?.outcome, "failed");
  assert.equal(tmRetire?.closeReason, "DIRTY_CHECKOUT");

  const tmClose = teams.find((tm) => tm.dispatchKey === keyClose);
  assert.equal(tmClose?.state, "closed");
  assert.equal(tmClose?.outcome, "cancelled");
  assert.equal(tmClose?.closeReason, "superseded");
  assert.deepEqual(archived, [], "reset/needs-owner/closeWork must not archive workers");

  // Repeat reconcile is idempotent.
  const rec2 = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse("2027-01-01T18:06:00.000Z") });
  assert.equal(rec2.recovered.length, 0);
  assert.equal(rec2.stillPending.length, 0);
  assert.deepEqual(listSpecialistTeams(scope, {}, { homeDir }), teams);
});

test("rn-e82ee6c60028 M2: crash after resetDispatch/closeWork before recovery journal write still closes replayed team via persisted specialistCloseSync", async (t) => {
  const { homeDir, scope, root } = makeSandbox(t, "vs-sched-m2-close-crash-");
  const T1 = "2027-01-01T18:20:00.000Z";
  const T2 = "2027-01-01T18:21:00.000Z";
  const T3 = "2027-01-01T18:25:00.000Z";
  const tipSha = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

  const wkCrash = "wk-m2-crash-close";
  const keyCrash = `work:${wkCrash}:x1`;
  const wkClean = "wk-m2-no-team";

  writeSchedulerState(homeDir, {
    version: 1,
    events: [],
    pending: {},
    ops: {},
    work: {
      [wkCrash]: {
        workId: wkCrash,
        project: PROJECT,
        lane: PROJECT,
        kind: "deliver",
        state: "active",
        nextAction: "Crash before recovery write",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "m2-crash",
          revision: 1,
          targetSha: tipSha,
          retryCap: 1,
          stakes: "normal",
          nextAction: "Crash before recovery write",
          attempts: [
            {
              id: "x1",
              profile: "Implement",
              agentId: "rn-x1",
              outcome: "written",
              tip: tipSha,
              ts: T1,
              specialistSpawnSync: {
                status: "pending",
                dedupeKey: `scheduler-spawn:${keyCrash}:x1`,
                workId: wkCrash,
                stepId: "x1",
                agentId: "rn-x1",
                specialistTeamId: null,
                dispatchKey: keyCrash,
                name: `${PROJECT}/m2-crash`,
                goal: "Crash before recovery write",
                commitmentIds: [],
                member: { memberId: "x1", role: "implement", profile: "Implement", title: "Impl X1", agentId: "rn-x1" },
                ts: T1,
              },
            },
          ],
        },
      },
      [wkClean]: {
        workId: wkClean,
        project: PROJECT,
        lane: PROJECT,
        kind: "deliver",
        state: "active",
        nextAction: "Work without any specialist team or pending spawn",
        checkpoints: [],
        writerProvenance: [],
        dispatch: {
          branch: "m2-clean",
          revision: 1,
          targetSha: tipSha,
          retryCap: 1,
          stakes: "normal",
          nextAction: "Work without any specialist team or pending spawn",
          attempts: [{ id: "n1", profile: "Implement", agentId: "rn-n1", outcome: "written", tip: tipSha, ts: T1 }],
        },
      },
    },
  });

  const storePath = specialistTeamsStorePath(scope, { homeDir });
  mkdirSync(join(storePath, ".."), { recursive: true });
  writeFileSync(storePath, "{corrupt", "utf8");

  const schedOpts = {
    homeDir,
    rootDir: root,
    now: () => Date.parse(T2),
    backend: { listAgents: async () => [] },
  };
  await resetDispatch(wkCrash, "x1", schedOpts);

  // Wipe both the corrupt store AND the recovery journal to simulate a crash right after mutate()
  // before closeSpecialistTeamSafe wrote a recovery row.
  rmSync(storePath, { force: true });
  rmSync(specialistTeamsRecoveryPath(scope, { homeDir }), { force: true });

  // Also verify closing a work item with no team and no pending spawn leaves no spurious pending failure.
  await closeWork(wkClean, { reason: "superseded" }, schedOpts);
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  const rec1 = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse(T3) });
  assert.equal(rec1.schedulerIntentError, null);
  assert.equal(rec1.stillPending.length, 0);
  assert.equal(rec1.recovered.length, 2, "spawn intent + close intent both recovered from state.json");

  const teams = listSpecialistTeams(scope, {}, { homeDir });
  assert.equal(teams.length, 1);
  assert.equal(teams[0].dispatchKey, keyCrash);
  assert.equal(teams[0].state, "closed");
  assert.equal(teams[0].outcome, "cancelled");
  assert.equal(teams[0].closeReason, "dispatch-reset");

  // Repeat reconcile is idempotent.
  const rec2 = await reconcileSpecialistTeams(scope, { homeDir, now: () => Date.parse("2027-01-01T18:26:00.000Z") });
  assert.equal(rec2.recovered.length, 0);
  assert.equal(rec2.stillPending.length, 0);
});
