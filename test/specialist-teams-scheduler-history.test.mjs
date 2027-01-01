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
  getSpecialistTeam,
  listSpecialistSyncFailures,
  listSpecialistTeams,
  reconcileSpecialistTeams,
  recordSpecialistMemberOutcome,
  recordSpecialistSyncFailure,
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";
import { createWork, dispatchUnit } from "../server/studio-scheduler.mjs";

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
