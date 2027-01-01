// Focused regression tests for M2 (rn-2e92247613af): boot journal replay ordering
// in server/specialist-teams.mjs.
// Ensures stale, equal, missing, or ambiguous journal failed/cancelled/blocked
// payloads cannot replace a later recorded `done` outcome on boot, while preserving
// valid newer outcomes, idempotence, and scheduler/mixed/unknown ownership exclusions.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSpecialistMember,
  dispatchSpecialistTeam,
  getSpecialistTeam,
  listSpecialistSyncFailures,
  reconcileSpecialistTeams,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  recordSpecialistSyncFailure,
  specialistTeamsRecoveryPath,
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-m2-replay";

function makeSandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-specialist-m2-"));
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

async function openTwoMemberTeamWithDoneA(scope, homeDir, agentA, agentB, tStart, tDone, sha = "deadbeef") {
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
  const doneRes = await recordChatDelegationOutcome(
    scope,
    agentA,
    { status: "done", summary: `PASS: ${agentA} completed`, sha },
    { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(tDone) },
  );
  assert.equal(doneRes.team?.state, "open", "team stays open while peer B is running");
  assert.equal(doneRes.team?.members.find((m) => m.agentId === agentA)?.status, "done");
  assert.equal(doneRes.team?.members.find((m) => m.agentId === agentA)?.completedAt, tDone);
  return opened.team.id;
}

test("M2 repro & guard: stale/equal/missing/ambiguous journal failed/cancelled/blocked payloads cannot replace later done on boot", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_OLD = "2027-01-01T01:03:00.000Z";
  const T_DONE = "2027-01-01T01:06:00.000Z";
  const T_LATER_JOURNAL = "2027-01-01T01:08:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  const cases = [
    {
      label: "stale-failed-firstFailedAt",
      agentA: "rn-m2-stfail1",
      agentB: "rn-m2-stfail2",
      journalNow: T_OLD,
      outcomeInput: { status: "failed", summary: "stale failure from turn 1" },
    },
    {
      label: "stale-failed-final-firstFailedAt",
      agentA: "rn-m2-stfnl01",
      agentB: "rn-m2-stfnl02",
      journalNow: T_OLD,
      outcomeInput: { status: "failed", summary: "stale final failure", final: true },
    },
    {
      label: "stale-cancelled-firstFailedAt",
      agentA: "rn-m2-stcan01",
      agentB: "rn-m2-stcan02",
      journalNow: T_OLD,
      outcomeInput: { status: "cancelled", summary: "stale cancellation" },
    },
    {
      label: "stale-blocked-firstFailedAt",
      agentA: "rn-m2-stblk01",
      agentB: "rn-m2-stblk02",
      journalNow: T_OLD,
      outcomeInput: { status: "blocked", summary: "stale block" },
    },
    {
      label: "stale-outcomeInput-ts-despite-newer-journal",
      agentA: "rn-m2-stots01",
      agentB: "rn-m2-stots02",
      journalNow: T_LATER_JOURNAL,
      outcomeInput: { status: "failed", summary: "stale own ts", ts: T_OLD },
    },
    {
      label: "stale-payload-ts-despite-newer-journal",
      agentA: "rn-m2-stpts01",
      agentB: "rn-m2-stpts02",
      journalNow: T_LATER_JOURNAL,
      payloadTs: T_OLD,
      outcomeInput: { status: "cancelled", summary: "stale payload ts" },
    },
    {
      label: "equal-ts-tie-failed",
      agentA: "rn-m2-tie0001",
      agentB: "rn-m2-tie0002",
      journalNow: T_DONE,
      outcomeInput: { status: "failed", summary: "equal timestamp tie" },
    },
    {
      label: "tzless-ambiguous-blocked",
      agentA: "rn-m2-tzl0001",
      agentB: "rn-m2-tzl0002",
      journalNow: T_LATER_JOURNAL,
      outcomeInput: { status: "blocked", summary: "tzless ts", ts: "2027-01-01T01:09:00" },
    },
    {
      label: "unparseable-ambiguous-cancelled",
      agentA: "rn-m2-bad0001",
      agentB: "rn-m2-bad0002",
      journalNow: T_LATER_JOURNAL,
      outcomeInput: { status: "cancelled", summary: "bad ts", ts: "not-a-timestamp" },
    },
    {
      label: "rollover-ambiguous-failed",
      agentA: "rn-m2-rol0001",
      agentB: "rn-m2-rol0002",
      journalNow: T_LATER_JOURNAL,
      outcomeInput: { status: "failed", summary: "rollover ts", ts: "2027-02-31T01:09:00.000Z" },
    },
    {
      label: "conflicting-ts-ambiguous-failed",
      agentA: "rn-m2-cnf0001",
      agentB: "rn-m2-cnf0002",
      journalNow: T_LATER_JOURNAL,
      outcomeInput: {
        status: "failed",
        summary: "conflicting ts",
        ts: "2027-01-01T01:09:00.000Z",
        reportedAt: T_OLD,
      },
    },
  ];

  const teamIds = new Map();
  const agents = new Map();

  for (const c of cases) {
    const teamId = await openTwoMemberTeamWithDoneA(scope, homeDir, c.agentA, c.agentB, T_START, T_DONE);
    teamIds.set(c.label, teamId);
    agents.set(c.agentA, makeChatAgent(c.agentA, { status: "idle" }));
    agents.set(c.agentB, makeChatAgent(c.agentB, { status: "working" }));

    await recordSpecialistSyncFailure(
      scope,
      {
        op: "chat-outcome",
        specialistTeamId: teamId,
        agentId: c.agentA,
        error: "transient lock timeout",
        payload: {
          agentId: c.agentA,
          specialistTeamId: teamId,
          ...(c.payloadTs ? { ts: c.payloadTs } : {}),
          outcomeInput: c.outcomeInput,
        },
      },
      { homeDir, now: () => Date.parse(c.journalNow) },
    );
  }

  // Also test missing journal timestamp (firstFailedAt stripped) -> fails closed.
  const missA = "rn-m2-mis0001";
  const missB = "rn-m2-mis0002";
  const missTeamId = await openTwoMemberTeamWithDoneA(scope, homeDir, missA, missB, T_START, T_DONE);
  agents.set(missA, makeChatAgent(missA, { status: "idle" }));
  agents.set(missB, makeChatAgent(missB, { status: "working" }));
  const missFailRow = await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: missTeamId,
      agentId: missA,
      error: "transient lock timeout",
      payload: {
        agentId: missA,
        specialistTeamId: missTeamId,
        outcomeInput: { status: "failed", summary: "missing timestamp failure" },
      },
    },
    { homeDir, now: () => Date.parse(T_LATER_JOURNAL) },
  );
  const recoveryPath = specialistTeamsRecoveryPath(scope, { homeDir });
  const rawRec = JSON.parse(readFileSync(recoveryPath, "utf8"));
  const targetRec = rawRec.failures.find((f) => f.id === missFailRow.id);
  targetRec.firstFailedAt = null;
  writeFileSync(recoveryPath, JSON.stringify(rawRec, null, 2) + "\n", "utf8");

  // Also test missing done baseline (member.completedAt = null) -> fails closed.
  const noBaseA = "rn-m2-nbs0001";
  const noBaseB = "rn-m2-nbs0002";
  const noBaseTeamId = await openTwoMemberTeamWithDoneA(scope, homeDir, noBaseA, noBaseB, T_START, T_DONE);
  agents.set(noBaseA, makeChatAgent(noBaseA, { status: "idle" }));
  agents.set(noBaseB, makeChatAgent(noBaseB, { status: "working" }));
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const rawStore = JSON.parse(readFileSync(storePath, "utf8"));
  rawStore.teams.find((x) => x.id === noBaseTeamId).members[0].completedAt = null;
  writeFileSync(storePath, JSON.stringify(rawStore, null, 2) + "\n", "utf8");
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: noBaseTeamId,
      agentId: noBaseA,
      error: "transient lock timeout",
      payload: {
        agentId: noBaseA,
        specialistTeamId: noBaseTeamId,
        outcomeInput: { status: "failed", summary: "failure vs missing done baseline", ts: T_LATER_JOURNAL },
      },
    },
    { homeDir, now: () => Date.parse(T_LATER_JOURNAL) },
  );

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  for (const c of cases) {
    const after = getSpecialistTeam(scope, teamIds.get(c.label), { homeDir });
    const memberA = after?.members.find((m) => m.agentId === c.agentA);
    assert.equal(after?.state, "open", `${c.label}: team must stay open`);
    assert.equal(after?.outcome, null, `${c.label}: team must not record a closed outcome`);
    assert.equal(memberA?.status, "done", `${c.label}: stale/ambiguous ${c.outcomeInput.status} must not replace done`);
    assert.equal(memberA?.summary, `PASS: ${c.agentA} completed`, `${c.label}: done summary preserved`);
    assert.equal(memberA?.sha, "deadbeef", `${c.label}: done sha preserved`);
    assert.equal(memberA?.final, undefined, `${c.label}: done member must not acquire final flag`);
  }

  const afterMiss = getSpecialistTeam(scope, missTeamId, { homeDir });
  assert.equal(afterMiss?.members.find((m) => m.agentId === missA)?.status, "done", "missing timestamp fails closed");

  const afterNoBase = getSpecialistTeam(scope, noBaseTeamId, { homeDir });
  assert.equal(afterNoBase?.members.find((m) => m.agentId === noBaseA)?.status, "done", "missing done baseline fails closed");

  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0, "all stale journal entries drained");
  assert.deepEqual(archived, [], "no worker archived while peer B is running");
});

test("M2 preserves valid newer outcomes, running-member recovery, and rejects pre-start replays", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_BEFORE = "2027-01-01T00:55:00.000Z";
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_DONE = "2027-01-01T01:05:00.000Z";
  const T_NEW = "2027-01-01T01:08:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  // 1. Strictly newer failed journal entry (UTC) replaces earlier done on open team.
  const newFailA = "rn-m2-nfail01";
  const newFailB = "rn-m2-nfail02";
  const teamNewFail = await openTwoMemberTeamWithDoneA(scope, homeDir, newFailA, newFailB, T_START, T_DONE);
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamNewFail,
      agentId: newFailA,
      error: "transient lock timeout",
      payload: {
        agentId: newFailA,
        specialistTeamId: teamNewFail,
        outcomeInput: { status: "failed", summary: "post-done regression failed" },
      },
    },
    { homeDir, now: () => Date.parse(T_NEW) },
  );

  // 2. Strictly newer cancelled journal entry (with TZ offset) replaces earlier done on open team.
  const newCanA = "rn-m2-ncan001";
  const newCanB = "rn-m2-ncan002";
  const teamNewCan = await openTwoMemberTeamWithDoneA(scope, homeDir, newCanA, newCanB, T_START, T_DONE);
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamNewCan,
      agentId: newCanA,
      error: "transient lock timeout",
      payload: {
        agentId: newCanA,
        specialistTeamId: teamNewCan,
        // 2026-12-31T20:08:00-05:00 === 2027-01-01T01:08:00.000Z (> T_DONE)
        outcomeInput: { status: "cancelled", summary: "cancelled after rework", reportedAt: "2026-12-31T20:08:00-05:00" },
      },
    },
    { homeDir, now: () => Date.parse(T_DONE) },
  );

  // 3. Strictly newer blocked journal entry replaces earlier done on open team.
  const newBlkA = "rn-m2-nblk001";
  const newBlkB = "rn-m2-nblk002";
  const teamNewBlk = await openTwoMemberTeamWithDoneA(scope, homeDir, newBlkA, newBlkB, T_START, T_DONE);
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamNewBlk,
      agentId: newBlkA,
      error: "transient lock timeout",
      payload: {
        agentId: newBlkA,
        specialistTeamId: teamNewBlk,
        outcomeInput: { status: "blocked", summary: "blocked on follow-up" },
      },
    },
    { homeDir, now: () => Date.parse(T_NEW) },
  );

  // 4. Running member with valid >= startedAt failed journal entry recovers normally.
  const runOkId = "rn-m2-runok01";
  const teamRunOk = (await recordChatDelegationSpawn(
    scope,
    { agentId: runOkId, profile: "Implement", title: "Running member valid fail" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team.id;
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamRunOk,
      agentId: runOkId,
      error: "transient lock timeout",
      payload: {
        agentId: runOkId,
        specialistTeamId: teamRunOk,
        outcomeInput: { status: "failed", summary: "worker crashed" },
      },
    },
    { homeDir, now: () => Date.parse(T_DONE) },
  );

  // 5. Running member with stale failed journal entry predating startedAt is rejected.
  const runOldId = "rn-m2-runold1";
  const teamRunOld = (await recordChatDelegationSpawn(
    scope,
    { agentId: runOldId, profile: "Implement", title: "Running member pre-start fail" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team.id;
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamRunOld,
      agentId: runOldId,
      error: "transient lock timeout",
      payload: {
        agentId: runOldId,
        specialistTeamId: teamRunOld,
        outcomeInput: { status: "failed", summary: "pre-start stale failure" },
      },
    },
    { homeDir, now: () => Date.parse(T_BEFORE) },
  );

  const agents = new Map([
    [newFailA, makeChatAgent(newFailA, { status: "idle" })],
    [newFailB, makeChatAgent(newFailB, { status: "working" })],
    [newCanA, makeChatAgent(newCanA, { status: "idle" })],
    [newCanB, makeChatAgent(newCanB, { status: "working" })],
    [newBlkA, makeChatAgent(newBlkA, { status: "idle" })],
    [newBlkB, makeChatAgent(newBlkB, { status: "working" })],
    [runOkId, makeChatAgent(runOkId, { status: "idle" })],
    [runOldId, makeChatAgent(runOldId, { status: "working" })],
  ]);

  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
  });

  const afterFail = getSpecialistTeam(scope, teamNewFail, { homeDir });
  assert.equal(afterFail?.members.find((m) => m.agentId === newFailA)?.status, "failed");
  assert.equal(afterFail?.members.find((m) => m.agentId === newFailA)?.summary, "post-done regression failed");

  const afterCan = getSpecialistTeam(scope, teamNewCan, { homeDir });
  assert.equal(afterCan?.members.find((m) => m.agentId === newCanA)?.status, "cancelled");
  assert.equal(afterCan?.members.find((m) => m.agentId === newCanA)?.summary, "cancelled after rework");

  const afterBlk = getSpecialistTeam(scope, teamNewBlk, { homeDir });
  assert.equal(afterBlk?.members.find((m) => m.agentId === newBlkA)?.status, "blocked");
  assert.equal(afterBlk?.members.find((m) => m.agentId === newBlkA)?.summary, "blocked on follow-up");

  const afterRunOk = getSpecialistTeam(scope, teamRunOk, { homeDir });
  assert.equal(afterRunOk?.members[0]?.status, "failed");
  assert.equal(afterRunOk?.members[0]?.summary, "worker crashed");

  const afterRunOld = getSpecialistTeam(scope, teamRunOld, { homeDir });
  assert.equal(afterRunOld?.members[0]?.status, "running", "pre-start journal failure must not fail running member");

  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0);

  // Idempotence: a second boot reconcile pass performs no mutations and leaves zero pending failures.
  const snapBefore = readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8");
  const secondPass = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse("2027-01-01T01:12:00.000Z"),
    getAgent: async (id) => agents.get(id) ?? null,
  });
  const snapAfter = readFileSync(specialistTeamsStorePath(scope, { homeDir }), "utf8");
  assert.equal(snapAfter, snapBefore, "second reconcile pass is idempotent");
  assert.equal(secondPass.recovered.length, 0);
  assert.equal(secondPass.stillPending.length, 0);
  assert.equal(secondPass.reconciled.length, 0);
});

test("M2 preserves scheduler, mixed-ownership, and unknown-ownership boot exclusions", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_NEW = "2027-01-01T01:08:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  const schedId = "rn-m2-sched01";
  const mixChatId = "rn-m2-mixc001";
  const mixSchedId = "rn-m2-mixs001";
  const unknownId = "rn-m2-unk0001";

  const agents = new Map([
    [
      schedId,
      makeChatAgent(schedId, {
        labels: {
          role: "worker",
          team: PROJECT,
          lane: PROJECT,
          profile: "Implement",
          "vs.work-id": "w-m2-1",
          "vs.scheduler-attempt": "att-m2-1",
        },
      }),
    ],
    [mixChatId, makeChatAgent(mixChatId)],
    [
      mixSchedId,
      makeChatAgent(mixSchedId, {
        labels: {
          role: "worker",
          team: PROJECT,
          lane: PROJECT,
          profile: "Implement",
          "vs.work-id": "w-m2-2",
          "vs.scheduler-attempt": "att-m2-2",
        },
      }),
    ],
    [unknownId, makeChatAgent(unknownId)],
  ]);

  const schedTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Scheduler team",
      goal: "Owned by scheduler",
      dispatchKey: "work:w-m2-1:att-m2-1",
      members: [{ memberId: "att-m2-1", role: "implement", profile: "Implement", title: "Sched", agentId: schedId }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;

  const mixedTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: mixChatId, profile: "Implement", title: "Mixed chat" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await addSpecialistMember(
    scope,
    mixedTeam.id,
    { memberId: "att-m2-2", role: "implement", profile: "Implement", title: "Mixed sched", agentId: mixSchedId },
    { homeDir, now: () => Date.parse(T_START) },
  );

  const unknownTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Unknown owner team",
      goal: "No chat/work dispatchKey",
      dispatchKey: "custom:m2",
      members: [{ memberId: unknownId, role: "implementer", profile: "Implement", title: "Unknown", agentId: unknownId }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async () => ({ status: "done", summary: "PASS: strictly newer", ts: T_NEW }),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  assert.equal(getSpecialistTeam(scope, schedTeam.id, { homeDir })?.state, "open", "scheduler team excluded");
  assert.equal(getSpecialistTeam(scope, schedTeam.id, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, mixedTeam.id, { homeDir })?.state, "open", "mixed-ownership team excluded");
  assert.equal(getSpecialistTeam(scope, mixedTeam.id, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, unknownTeam.id, { homeDir })?.state, "open", "unknown-ownership team excluded");
  assert.equal(getSpecialistTeam(scope, unknownTeam.id, { homeDir })?.members[0]?.status, "running");
  assert.deepEqual(archived, [], "excluded teams never archive workers at boot");
});
