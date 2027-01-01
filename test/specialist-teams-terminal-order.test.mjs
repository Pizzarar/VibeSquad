// Focused regression tests for rn-0c18ecf08b07 (M2 + L1) in server/specialist-teams.mjs:
// - M2: Latest actual outcome controls completedAt across all terminal transitions
//   (done T1 -> failed/blocked/cancelled T3 -> boot report done T2 must not overwrite T3).
// - L1: Reconcile step 2 guards report.status === "failed" with isFreshOutcomeReplay so
//   stale/equal/missing/ambiguous FAIL reports never overwrite newer outcomes or running members.
// - Preserves valid later reports, real persisted recovery, retries, idempotence, and
//   rejects ambiguous timestamp data.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSpecialistMember,
  getSpecialistTeam,
  listSpecialistSyncFailures,
  reconcileSpecialistTeams,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  recordSpecialistMemberOutcome,
  recordSpecialistSyncFailure,
  SPECIALIST_TEAM_ERROR_CODES,
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-terminal-order";

function makeSandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-specialist-termorder-"));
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

async function openTwoMemberTeam(scope, homeDir, agentA, agentB, tStart) {
  const opened = await recordChatDelegationSpawn(
    scope,
    { agentId: agentA, profile: "Implement", title: `Worker A (${agentA})` },
    { homeDir, now: () => Date.parse(tStart) },
  );
  await addSpecialistMember(
    scope,
    opened.team.id,
    { memberId: agentB, role: "implementer", profile: "Implement", title: `Worker B (${agentB})`, agentId: agentB },
    { homeDir, now: () => Date.parse(tStart) },
  );
  return opened.team.id;
}

test("M2 repro & terminal transitions: done T1 -> failed/blocked/cancelled T3 rejects boot report done T2", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";

  const transitions = [
    { label: "done->failed", first: "done", second: "failed", final: false, a: "rn-m2t-df01", b: "rn-m2t-df02" },
    { label: "done->failed-final", first: "done", second: "failed", final: true, a: "rn-m2t-dff1", b: "rn-m2t-dff2" },
    { label: "done->blocked", first: "done", second: "blocked", final: false, a: "rn-m2t-db01", b: "rn-m2t-db02" },
    { label: "done->cancelled", first: "done", second: "cancelled", final: false, a: "rn-m2t-dc01", b: "rn-m2t-dc02" },
    { label: "blocked->failed", first: "blocked", second: "failed", final: false, a: "rn-m2t-bf01", b: "rn-m2t-bf02" },
    { label: "failed->cancelled", first: "failed", second: "cancelled", final: false, a: "rn-m2t-fc01", b: "rn-m2t-fc02" },
    { label: "cancelled->blocked", first: "cancelled", second: "blocked", final: false, a: "rn-m2t-cb01", b: "rn-m2t-cb02" },
  ];

  const teamIds = new Map();
  const agents = new Map();
  const reports = new Map();

  for (const tr of transitions) {
    const teamId = await openTwoMemberTeam(scope, homeDir, tr.a, tr.b, T0);
    teamIds.set(tr.label, teamId);
    agents.set(tr.a, makeChatAgent(tr.a, { status: "idle" }));
    agents.set(tr.b, makeChatAgent(tr.b, { status: "working" }));
    reports.set(tr.a, { status: "done", summary: `PASS stale T2 (${tr.label})`, ts: T2, sha: "2222222" });

    const r1 = await recordChatDelegationOutcome(
      scope,
      tr.a,
      { status: tr.first, summary: `T1 ${tr.first}`, sha: "1111111" },
      { homeDir, specialistTeamId: teamId, now: () => Date.parse(T1) },
    );
    assert.equal(r1.team?.members.find((m) => m.agentId === tr.a)?.completedAt, T1, `${tr.label}: T1 baseline`);

    const r3 = await recordChatDelegationOutcome(
      scope,
      tr.a,
      { status: tr.second, summary: `T3 ${tr.second}`, ts: T3, ...(tr.final ? { final: true } : {}) },
      { homeDir, specialistTeamId: teamId, now: () => Date.parse(T3) },
    );
    const mAfterT3 = r3.team?.members.find((m) => m.agentId === tr.a);
    assert.equal(mAfterT3?.status, tr.second, `${tr.label}: status updated at T3`);
    assert.equal(mAfterT3?.completedAt, T3, `${tr.label}: completedAt MUST advance to T3`);
  }

  // Re-read from disk before boot reconcile to verify persisted completedAt === T3.
  const persistedBefore = JSON.parse(readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8"));
  for (const tr of transitions) {
    const row = persistedBefore.teams.find((x) => x.id === teamIds.get(tr.label));
    assert.equal(row?.members.find((m) => m.agentId === tr.a)?.completedAt, T3, `${tr.label}: persisted T3`);
  }

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  for (const tr of transitions) {
    const after = getSpecialistTeam(scope, teamIds.get(tr.label), { homeDir });
    const mA = after?.members.find((m) => m.agentId === tr.a);
    assert.equal(after?.state, "open", `${tr.label}: team stays open`);
    assert.equal(mA?.status, tr.second, `${tr.label}: boot report done T2 must not overwrite ${tr.second} T3`);
    assert.equal(mA?.summary, `T3 ${tr.second}`, `${tr.label}: T3 summary preserved`);
    assert.equal(mA?.completedAt, T3, `${tr.label}: T3 completedAt preserved`);
  }
  assert.deepEqual(archived, [], "no worker archived when stale T2 done report is rejected");
});

test("L1 reconcile step 2: stale/equal/missing/ambiguous FAIL reports cannot overwrite newer outcomes or running members", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";

  const staleFailCases = [
    { label: "older-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "stale FAIL T1", ts: T1 }, id: "rn-l1-blk01" },
    { label: "equal-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "tie FAIL T3", ts: T3 }, id: "rn-l1-blk02" },
    { label: "missing-ts-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "no-ts FAIL" }, id: "rn-l1-blk03" },
    { label: "tzless-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "tzless FAIL", ts: "2027-01-01T01:09:00" }, id: "rn-l1-blk04" },
    { label: "badts-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "bad FAIL", ts: "garbage" }, id: "rn-l1-blk05" },
    { label: "rollover-fail-over-blocked", recorded: "blocked", report: { status: "failed", summary: "rollover FAIL", ts: "2027-02-31T01:09:00.000Z" }, id: "rn-l1-blk06" },
    {
      label: "conflicting-ts-fail-over-blocked",
      recorded: "blocked",
      report: { status: "failed", summary: "conflict FAIL", ts: "2027-01-01T01:09:00.000Z", reportedAt: T1 },
      id: "rn-l1-blk07",
    },
    { label: "older-fail-over-cancelled", recorded: "cancelled", report: { status: "failed", summary: "stale FAIL T1", ts: T1 }, id: "rn-l1-can01" },
    { label: "older-fail-over-newer-fail", recorded: "failed", report: { status: "failed", summary: "stale FAIL T1", ts: T1 }, id: "rn-l1-fai01" },
  ];

  const agents = new Map();
  const reports = new Map();
  const teamIds = new Map();

  for (const c of staleFailCases) {
    const opened = await recordChatDelegationSpawn(
      scope,
      { agentId: c.id, profile: "Implement", title: c.label },
      { homeDir, now: () => Date.parse(T0) },
    );
    teamIds.set(c.label, opened.team.id);
    await recordChatDelegationOutcome(
      scope,
      c.id,
      { status: c.recorded, summary: `newer ${c.recorded} T3` },
      { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T3) },
    );
    agents.set(c.id, makeChatAgent(c.id, { status: "idle" }));
    reports.set(c.id, c.report);
  }

  // Archived cancelled worker with stale FAIL report -> settles as cancelled (not overwritten by stale FAIL).
  const archCanId = "rn-l1-arcc1";
  const archCanTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: archCanId, profile: "Implement", title: "Archived cancelled" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    archCanId,
    { status: "cancelled", summary: "cancelled at T3" },
    { homeDir, specialistTeamId: archCanTeam.id, now: () => Date.parse(T3) },
  );
  agents.set(archCanId, makeChatAgent(archCanId, { status: "idle", archivedAt: T_BOOT }));
  reports.set(archCanId, { status: "failed", summary: "stale FAIL T1", ts: T1 });

  // Archived failed worker with stale FAIL report -> settles as failed preserving T3 summary (not T1 summary).
  const archFailId = "rn-l1-arcf1";
  const archFailTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: archFailId, profile: "Implement", title: "Archived failed" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    archFailId,
    { status: "failed", summary: "newer failure T3" },
    { homeDir, specialistTeamId: archFailTeam.id, now: () => Date.parse(T3) },
  );
  agents.set(archFailId, makeChatAgent(archFailId, { status: "idle", archivedAt: T_BOOT }));
  reports.set(archFailId, { status: "failed", summary: "stale FAIL T1", ts: T1 });

  // Running member (started at T2) with pre-start FAIL (T1) and ambiguous FAIL -> must stay running.
  const runPreId = "rn-l1-runp1";
  const runPreTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: runPreId, profile: "Implement", title: "Running pre-start fail" },
    { homeDir, now: () => Date.parse(T2) },
  )).team;
  agents.set(runPreId, makeChatAgent(runPreId, { status: "working" }));
  reports.set(runPreId, { status: "failed", summary: "pre-start FAIL T1", ts: T1 });

  const runAmbId = "rn-l1-runa1";
  const runAmbTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: runAmbId, profile: "Implement", title: "Running ambiguous fail" },
    { homeDir, now: () => Date.parse(T2) },
  )).team;
  agents.set(runAmbId, makeChatAgent(runAmbId, { status: "working" }));
  reports.set(runAmbId, { status: "failed", summary: "ambiguous FAIL", ts: "not-a-date" });

  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
  });

  for (const c of staleFailCases) {
    const after = getSpecialistTeam(scope, teamIds.get(c.label), { homeDir });
    assert.equal(after?.state, "open", `${c.label}: team stays open`);
    assert.equal(after?.members[0]?.status, c.recorded, `${c.label}: stale FAIL must not overwrite ${c.recorded}`);
    assert.equal(after?.members[0]?.summary, `newer ${c.recorded} T3`, `${c.label}: newer summary preserved`);
    assert.equal(after?.members[0]?.completedAt, T3, `${c.label}: completedAt preserved`);
  }

  const afterArchCan = getSpecialistTeam(scope, archCanTeam.id, { homeDir });
  assert.equal(afterArchCan?.state, "closed");
  assert.equal(afterArchCan?.outcome, "cancelled", "archived cancelled must not be turned into failed by stale FAIL");
  assert.equal(afterArchCan?.members[0]?.status, "cancelled");

  const afterArchFail = getSpecialistTeam(scope, archFailTeam.id, { homeDir });
  assert.equal(afterArchFail?.state, "closed");
  assert.equal(afterArchFail?.outcome, "failed");
  assert.equal(afterArchFail?.members[0]?.summary, "newer failure T3", "archived failed preserves T3 summary");

  const afterRunPre = getSpecialistTeam(scope, runPreTeam.id, { homeDir });
  assert.equal(afterRunPre?.state, "open");
  assert.equal(afterRunPre?.members[0]?.status, "running", "pre-start FAIL must not fail running member");

  const afterRunAmb = getSpecialistTeam(scope, runAmbTeam.id, { homeDir });
  assert.equal(afterRunAmb?.state, "open");
  assert.equal(afterRunAmb?.members[0]?.status, "running", "ambiguous FAIL must not fail running member");
});

test("Real persisted recovery, valid later reports, retries, idempotence, and ambiguous input rejection", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:04:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T4 = "2027-01-01T01:08:00.000Z";
  const T_BOOT = "2027-01-01T01:10:00.000Z";
  const T_BOOT2 = "2027-01-01T01:12:00.000Z";

  // 1. Real persisted recovery: done T1 -> journaled failed T3 -> boot at T_BOOT with stale done T2.
  //    Step 1 replays failed with completedAt=T3; step 2 rejects done T2.
  const recStaleA = "rn-rec-st01";
  const recStaleB = "rn-rec-st02";
  const teamRecStale = await openTwoMemberTeam(scope, homeDir, recStaleA, recStaleB, T0);
  await recordChatDelegationOutcome(
    scope,
    recStaleA,
    { status: "done", summary: "done T1", sha: "1111111" },
    { homeDir, specialistTeamId: teamRecStale, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamRecStale,
      agentId: recStaleA,
      error: "transient lock timeout",
      payload: {
        agentId: recStaleA,
        specialistTeamId: teamRecStale,
        outcomeInput: { status: "failed", summary: "journaled fail T3" },
      },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  // 2. Real persisted recovery: done T1 -> journaled failed T3 -> boot at T_BOOT with VALID LATER done T4 (T3 < T4 < T_BOOT).
  //    Step 1 replays failed with actual completedAt=T3 (not T_BOOT!), so step 2 accepts valid later done T4.
  const recLaterA = "rn-rec-lt01";
  const recLaterB = "rn-rec-lt02";
  const teamRecLater = await openTwoMemberTeam(scope, homeDir, recLaterA, recLaterB, T0);
  await recordChatDelegationOutcome(
    scope,
    recLaterA,
    { status: "done", summary: "done T1", sha: "1111111" },
    { homeDir, specialistTeamId: teamRecLater, now: () => Date.parse(T1) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamRecLater,
      agentId: recLaterA,
      error: "transient lock timeout",
      payload: {
        agentId: recLaterA,
        specialistTeamId: teamRecLater,
        outcomeInput: { status: "failed", summary: "journaled fail T3" },
      },
    },
    { homeDir, now: () => Date.parse(T3) },
  );

  // 3. Valid later FAIL at T4 after blocked at T3, and valid later FAIL at T4 after failed at T3.
  const laterFailFromBlk = "rn-lt-bf01";
  const teamLaterFailBlk = (await recordChatDelegationSpawn(
    scope,
    { agentId: laterFailFromBlk, profile: "Implement", title: "Blocked then newer fail" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    laterFailFromBlk,
    { status: "blocked", summary: "blocked T3" },
    { homeDir, specialistTeamId: teamLaterFailBlk.id, now: () => Date.parse(T3) },
  );

  const laterFailFromFail = "rn-lt-ff01";
  const teamLaterFailFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: laterFailFromFail, profile: "Implement", title: "Failed then newer fail" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    laterFailFromFail,
    { status: "failed", summary: "fail T3" },
    { homeDir, specialistTeamId: teamLaterFailFail.id, now: () => Date.parse(T3) },
  );

  // 4. Valid later done at T4 after done T1 -> failed T3 (single-member team auto-closes completed & archives).
  const retryDoneId = "rn-lt-dn01";
  const teamRetryDone = (await recordChatDelegationSpawn(
    scope,
    { agentId: retryDoneId, profile: "Implement", title: "Retry done T4" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    retryDoneId,
    { status: "failed", summary: "failed T3" },
    { homeDir, specialistTeamId: teamRetryDone.id, now: () => Date.parse(T3) },
  );

  // 5. Legacy untimestamped FAIL on running member still reconciles normally.
  const runLegacyFailId = "rn-lt-rf01";
  const teamRunLegacyFail = (await recordChatDelegationSpawn(
    scope,
    { agentId: runLegacyFailId, profile: "Implement", title: "Running legacy fail" },
    { homeDir, now: () => Date.parse(T0) },
  )).team;

  const agents = new Map([
    [recStaleA, makeChatAgent(recStaleA, { status: "idle" })],
    [recStaleB, makeChatAgent(recStaleB, { status: "working" })],
    [recLaterA, makeChatAgent(recLaterA, { status: "idle" })],
    [recLaterB, makeChatAgent(recLaterB, { status: "working" })],
    [laterFailFromBlk, makeChatAgent(laterFailFromBlk, { status: "idle" })],
    [laterFailFromFail, makeChatAgent(laterFailFromFail, { status: "idle" })],
    [retryDoneId, makeChatAgent(retryDoneId, { status: "idle" })],
    [runLegacyFailId, makeChatAgent(runLegacyFailId, { status: "idle" })],
  ]);

  const reports = new Map([
    [recStaleA, { status: "done", summary: "stale done T2", ts: T2, sha: "2222222" }],
    [recLaterA, { status: "done", summary: "valid later done T4", ts: T4, sha: "4444444" }],
    [laterFailFromBlk, { status: "failed", summary: "newer fail T4", ts: T4 }],
    [laterFailFromFail, { status: "failed", summary: "retry fail T4", ts: T4 }],
    [retryDoneId, { status: "done", summary: "PASS retry T4", ts: T4, sha: "4444444" }],
    [runLegacyFailId, { status: "failed", summary: "legacy fail" }],
  ]);

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  const afterRecStale = getSpecialistTeam(scope, teamRecStale, { homeDir });
  const mRecStaleA = afterRecStale?.members.find((m) => m.agentId === recStaleA);
  assert.equal(mRecStaleA?.status, "failed", "journaled fail T3 beats stale boot done T2");
  assert.equal(mRecStaleA?.completedAt, T3, "journaled fail preserves actual T3 timestamp");

  const afterRecLater = getSpecialistTeam(scope, teamRecLater, { homeDir });
  const mRecLaterA = afterRecLater?.members.find((m) => m.agentId === recLaterA);
  assert.equal(mRecLaterA?.status, "done", "valid later done T4 beats journaled fail T3");
  assert.equal(mRecLaterA?.completedAt, T4, "done T4 preserves actual T4 timestamp");
  assert.equal(mRecLaterA?.sha, "4444444");

  const afterLaterFailBlk = getSpecialistTeam(scope, teamLaterFailBlk.id, { homeDir });
  assert.equal(afterLaterFailBlk?.members[0]?.status, "failed");
  assert.equal(afterLaterFailBlk?.members[0]?.summary, "newer fail T4");
  assert.equal(afterLaterFailBlk?.members[0]?.completedAt, T4);

  const afterLaterFailFail = getSpecialistTeam(scope, teamLaterFailFail.id, { homeDir });
  assert.equal(afterLaterFailFail?.members[0]?.status, "failed");
  assert.equal(afterLaterFailFail?.members[0]?.summary, "retry fail T4");
  assert.equal(afterLaterFailFail?.members[0]?.completedAt, T4);

  const afterRetryDone = getSpecialistTeam(scope, teamRetryDone.id, { homeDir });
  assert.equal(afterRetryDone?.state, "closed");
  assert.equal(afterRetryDone?.outcome, "completed");
  assert.equal(afterRetryDone?.members[0]?.status, "done");
  assert.equal(afterRetryDone?.members[0]?.completedAt, T4);
  assert.deepEqual(archived, [retryDoneId]);

  const afterRunLegacy = getSpecialistTeam(scope, teamRunLegacyFail.id, { homeDir });
  assert.equal(afterRunLegacy?.members[0]?.status, "failed");
  assert.equal(afterRunLegacy?.members[0]?.summary, "legacy fail");

  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // Idempotence: duplicate live retry and second boot reconcile pass do not mutate persisted store.
  const storeSnapBefore = readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8");
  const dupRes = await recordChatDelegationOutcome(
    scope,
    laterFailFromFail,
    { status: "failed", summary: "duplicate fail" },
    { homeDir, specialistTeamId: teamLaterFailFail.id, now: () => Date.parse(T_BOOT2) },
  );
  assert.equal(dupRes.idempotent, true, "duplicate same-status/same-final without newer ts is idempotent");

  const secondPass = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_BOOT2),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
  });
  const storeSnapAfter = readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8");
  assert.equal(storeSnapAfter, storeSnapBefore, "second reconcile pass is byte-for-byte idempotent");
  assert.equal(secondPass.recovered.length, 0);
  assert.equal(secondPass.stillPending.length, 0);
  assert.equal(secondPass.reconciled.length, 0);

  // Ambiguous timestamp directly in recordSpecialistMemberOutcome fails closed.
  await assert.rejects(
    () => recordSpecialistMemberOutcome(
      scope,
      teamLaterFailBlk.id,
      laterFailFromBlk,
      { status: "failed", summary: "ambiguous ts", ts: "2027-02-31T01:09:00.000Z" },
      { homeDir, now: () => Date.parse(T_BOOT2) },
    ),
    (err) => err?.code === SPECIALIST_TEAM_ERROR_CODES.INVALID,
  );
});
