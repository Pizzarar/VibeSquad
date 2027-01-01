// Focused regression tests for M5 (rn-7c05806bd9fb): replay freshness in
// server/specialist-teams.mjs boot reconciliation.
// Ensures an earlier, missing, or ambiguous PASS report never overrides a newer
// failure on boot, while authentic newer completions still reconcile cleanly and
// scheduler/mixed/unknown ownership exclusions remain intact.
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
  specialistTeamsStorePath,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-m5";

function makeSandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-specialist-m5-"));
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

test("M5 repro & guard: older, missing, and ambiguous PASS timestamps never override newer failure on boot", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_OLD_PASS = "2027-01-01T01:02:00.000Z";
  const T_FAIL = "2027-01-01T01:05:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  const cases = [
    {
      label: "older-pass",
      agentId: "rn-m5-older01",
      report: { status: "done", summary: "PASS: earlier turn 1", ts: T_OLD_PASS },
    },
    {
      label: "missing-ts",
      agentId: "rn-m5-miss001",
      report: { status: "done", summary: "PASS: untimestamped" },
    },
    {
      label: "null-ts",
      agentId: "rn-m5-null001",
      report: { status: "done", summary: "PASS: null ts", ts: null },
    },
    {
      label: "equal-ts-ambiguous",
      agentId: "rn-m5-equal01",
      report: { status: "done", summary: "PASS: exact tie with failure", ts: T_FAIL },
    },
    {
      label: "tzless-ambiguous",
      agentId: "rn-m5-tzless1",
      report: { status: "done", summary: "PASS: timezone-less", ts: "2027-01-01T01:09:00" },
    },
    {
      label: "date-only-ambiguous",
      agentId: "rn-m5-dateon1",
      report: { status: "done", summary: "PASS: date only", ts: "2027-01-02" },
    },
    {
      label: "unparseable-ambiguous",
      agentId: "rn-m5-badts01",
      report: { status: "done", summary: "PASS: garbage ts", ts: "not-a-timestamp" },
    },
    {
      label: "empty-string-ambiguous",
      agentId: "rn-m5-empty01",
      report: { status: "done", summary: "PASS: empty ts", ts: "" },
    },
    {
      label: "rollover-ambiguous",
      agentId: "rn-m5-roll001",
      report: { status: "done", summary: "PASS: calendar rollover", ts: "2027-02-31T01:09:00.000Z" },
    },
    {
      label: "conflicting-fields-ambiguous",
      agentId: "rn-m5-conf001",
      report: {
        status: "done",
        summary: "PASS: conflicting ts",
        ts: "2027-01-01T01:09:00.000Z",
        reportedAt: T_OLD_PASS,
      },
    },
  ];

  const agents = new Map();
  const reports = new Map();
  const teamIds = new Map();
  const archived = [];

  for (const c of cases) {
    agents.set(c.agentId, makeChatAgent(c.agentId, { status: "idle" }));
    reports.set(c.agentId, c.report);
    const opened = await recordChatDelegationSpawn(
      scope,
      { agentId: c.agentId, profile: "Implement", title: `Worker ${c.label}` },
      { homeDir, now: () => Date.parse(T_START) },
    );
    teamIds.set(c.label, opened.team.id);
    const failed = await recordChatDelegationOutcome(
      scope,
      c.agentId,
      { status: "failed", summary: `newer failure (${c.label})` },
      { homeDir, specialistTeamId: opened.team.id, now: () => Date.parse(T_FAIL) },
    );
    assert.equal(failed.team?.state, "open", `${c.label}: failure keeps team open`);
    assert.equal(failed.team?.members[0]?.status, "failed");
    assert.equal(failed.team?.members[0]?.completedAt, T_FAIL);
  }

  // Also test missing/corrupt failure baseline (member.completedAt = null while status = failed).
  const missingBaselineId = "rn-m5-nobase1";
  agents.set(missingBaselineId, makeChatAgent(missingBaselineId, { status: "idle" }));
  reports.set(missingBaselineId, {
    status: "done",
    summary: "PASS: newer-looking ts but failure baseline missing",
    ts: "2027-01-01T01:09:00.000Z",
  });
  const missingBaseTeam = (await recordChatDelegationSpawn(
    scope,
    { agentId: missingBaselineId, profile: "Implement", title: "Missing baseline worker" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    missingBaselineId,
    { status: "failed", summary: "failure without completedAt" },
    { homeDir, specialistTeamId: missingBaseTeam.id, now: () => Date.parse(T_FAIL) },
  );
  const storePath = specialistTeamsStorePath(scope, { homeDir });
  const rawStore = JSON.parse(readFileSync(storePath, "utf8"));
  const targetRow = rawStore.teams.find((x) => x.id === missingBaseTeam.id);
  targetRow.members[0].completedAt = null;
  writeFileSync(storePath, JSON.stringify(rawStore, null, 2) + "\n", "utf8");

  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => reports.get(id) ?? null,
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  for (const c of cases) {
    const after = getSpecialistTeam(scope, teamIds.get(c.label), { homeDir });
    assert.equal(after?.state, "open", `${c.label}: team must stay open (no early close)`);
    assert.equal(after?.outcome, null, `${c.label}: team must not record completed outcome`);
    assert.equal(after?.members[0]?.status, "failed", `${c.label}: earlier/missing/ambiguous PASS must not override failure`);
    assert.equal(after?.members[0]?.summary, `newer failure (${c.label})`);
  }

  const missingBaseAfter = getSpecialistTeam(scope, missingBaseTeam.id, { homeDir });
  assert.equal(missingBaseAfter?.state, "open", "missing failure baseline fails closed");
  assert.equal(missingBaseAfter?.members[0]?.status, "failed");
  assert.deepEqual(archived, [], "no worker may be archived when PASS replay is rejected");
});

test("M5 authentic newer completion: strictly newer valid PASS after failure reconciles, closes, and archives", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_FAIL = "2027-01-01T01:05:00.000Z";
  const T_NEW_PASS = "2027-01-01T01:08:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  const wUtc = "rn-m5-fresh01";
  const wOffset = "rn-m5-fresh02";
  const agents = new Map([
    [wUtc, makeChatAgent(wUtc, { status: "idle" })],
    [wOffset, makeChatAgent(wOffset, { status: "idle" })],
  ]);

  const teamUtc = (await recordChatDelegationSpawn(
    scope,
    { agentId: wUtc, profile: "Implement", title: "Fresh UTC completion" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    wUtc,
    { status: "failed", summary: "transient failure" },
    { homeDir, specialistTeamId: teamUtc.id, now: () => Date.parse(T_FAIL) },
  );

  const teamOffset = (await recordChatDelegationSpawn(
    scope,
    { agentId: wOffset, profile: "Implement", title: "Fresh offset completion" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    wOffset,
    { status: "cancelled", summary: "cancelled then resumed" },
    { homeDir, specialistTeamId: teamOffset.id, now: () => Date.parse(T_FAIL) },
  );

  const archived = [];
  const res = await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => {
      if (id === wUtc) return { status: "done", summary: "PASS: fixed after resume", ts: T_NEW_PASS, sha: "abc1234" };
      // 2026-12-31T20:08:00-05:00 === 2027-01-01T01:08:00.000Z (> T_FAIL)
      if (id === wOffset) return { status: "done", summary: "PASS: offset ts", reportedAt: "2026-12-31T20:08:00-05:00" };
      return null;
    },
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  const afterUtc = getSpecialistTeam(scope, teamUtc.id, { homeDir });
  assert.equal(afterUtc?.state, "closed");
  assert.equal(afterUtc?.outcome, "completed");
  assert.equal(afterUtc?.members[0]?.status, "done");
  assert.equal(afterUtc?.members[0]?.sha, "abc1234");

  const afterOffset = getSpecialistTeam(scope, teamOffset.id, { homeDir });
  assert.equal(afterOffset?.state, "closed");
  assert.equal(afterOffset?.outcome, "completed");
  assert.equal(afterOffset?.members[0]?.status, "done");

  assert.deepEqual(archived.sort(), [wUtc, wOffset].sort());
  assert.ok(res.reconciled.some((r) => r.teamId === teamUtc.id && r.status === "done" && r.autoClosed));
});

test("M5 multi-member no early close, running-member stale/error guards, and stale recovery replay", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_OLD = "2027-01-01T00:50:00.000Z";
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_FAIL = "2027-01-01T01:05:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  // 1. Multi-member team: peer A is done, peer B failed at T_FAIL and has an older PASS from T_OLD.
  //    Team MUST stay open and peer A MUST NOT be archived early.
  const peerA = "rn-m5-peera01";
  const peerB = "rn-m5-peerb01";
  const teamMulti = (await recordChatDelegationSpawn(
    scope,
    { agentId: peerA, profile: "Implement", title: "Peer A" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await addSpecialistMember(
    scope,
    teamMulti.id,
    { memberId: peerB, role: "implementer", profile: "Implement", title: "Peer B", agentId: peerB },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await recordChatDelegationOutcome(
    scope,
    peerA,
    { status: "done", summary: "Peer A done" },
    { homeDir, specialistTeamId: teamMulti.id, now: () => Date.parse(T_START) },
  );
  await recordChatDelegationOutcome(
    scope,
    peerB,
    { status: "failed", summary: "Peer B failed later" },
    { homeDir, specialistTeamId: teamMulti.id, now: () => Date.parse(T_FAIL) },
  );

  // 2. Running member with a stale PASS predating member.startedAt -> ignored.
  const runStale = "rn-m5-runold1";
  const teamRunStale = (await recordChatDelegationSpawn(
    scope,
    { agentId: runStale, profile: "Implement", title: "Running with old PASS" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;

  // 3. Running member whose live runner snapshot is in `error` while getDoneReport returns an earlier PASS ->
  //    must record failed (resumable, team open), NEVER done/completed.
  const runErr = "rn-m5-runerr1";
  const teamRunErr = (await recordChatDelegationSpawn(
    scope,
    { agentId: runErr, profile: "Implement", title: "Running but runner errored" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;

  // 4. Stale pending `chat-outcome` recovery entry from T_OLD must not override newer failure at T_FAIL.
  const staleRecId = "rn-m5-recold1";
  const teamStaleRec = (await recordChatDelegationSpawn(
    scope,
    { agentId: staleRecId, profile: "Implement", title: "Stale recovery worker" },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;
  await recordChatDelegationOutcome(
    scope,
    staleRecId,
    { status: "failed", summary: "newer failure beats queued done" },
    { homeDir, specialistTeamId: teamStaleRec.id, now: () => Date.parse(T_FAIL) },
  );
  await recordSpecialistSyncFailure(
    scope,
    {
      op: "chat-outcome",
      specialistTeamId: teamStaleRec.id,
      agentId: staleRecId,
      error: "transient lock timeout",
      payload: {
        agentId: staleRecId,
        specialistTeamId: teamStaleRec.id,
        outcomeInput: { status: "done", summary: "PASS: stale queued outcome" },
      },
    },
    { homeDir, now: () => Date.parse(T_OLD) },
  );

  const agents = new Map([
    [peerA, makeChatAgent(peerA, { status: "idle" })],
    [peerB, makeChatAgent(peerB, { status: "idle" })],
    [runStale, makeChatAgent(runStale, { status: "idle" })],
    [runErr, makeChatAgent(runErr, { status: "error", lastError: "crashed on turn 2" })],
    [staleRecId, makeChatAgent(staleRecId, { status: "idle" })],
  ]);

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async (id) => {
      if (id === peerB) return { status: "done", summary: "PASS: peer B old", ts: T_OLD };
      if (id === runStale) return { status: "done", summary: "PASS: predates start", ts: T_OLD };
      if (id === runErr) return { status: "done", summary: "PASS: turn 1 before turn 2 crash", ts: T_START };
      return null;
    },
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  const afterMulti = getSpecialistTeam(scope, teamMulti.id, { homeDir });
  assert.equal(afterMulti?.state, "open", "multi-member team must not close early when peer B PASS is stale");
  assert.equal(afterMulti?.members.find((m) => m.agentId === peerB)?.status, "failed");

  const afterRunStale = getSpecialistTeam(scope, teamRunStale.id, { homeDir });
  assert.equal(afterRunStale?.state, "open", "PASS predating member.startedAt must not close running member");
  assert.equal(afterRunStale?.members[0]?.status, "running");

  const afterRunErr = getSpecialistTeam(scope, teamRunErr.id, { homeDir });
  assert.equal(afterRunErr?.state, "open", "live error snapshot keeps team open instead of letting PASS override");
  assert.equal(afterRunErr?.members[0]?.status, "failed");

  const afterStaleRec = getSpecialistTeam(scope, teamStaleRec.id, { homeDir });
  assert.equal(afterStaleRec?.state, "open", "stale queued chat-outcome done must not override newer failure");
  assert.equal(afterStaleRec?.members[0]?.status, "failed");
  assert.equal(listSpecialistSyncFailures(scope, { pending: true }, { homeDir }).length, 0, "stale recovery entry drained");

  assert.deepEqual(archived, [], "no worker archived across stale/errored cases");
});

test("M5 preserves M3 scheduler, mixed-ownership, and unknown-ownership boot exclusions even with newer PASS timestamps", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T_START = "2027-01-01T01:00:00.000Z";
  const T_FAIL = "2027-01-01T01:05:00.000Z";
  const T_NEW_PASS = "2027-01-01T01:08:00.000Z";
  const T_RECONCILE = "2027-01-01T01:10:00.000Z";

  const schedId = "rn-m5-sched01";
  const mixChatId = "rn-m5-mixc001";
  const mixSchedId = "rn-m5-mixs001";
  const unknownId = "rn-m5-unk0001";

  const agents = new Map([
    [
      schedId,
      makeChatAgent(schedId, {
        labels: {
          role: "worker",
          team: PROJECT,
          lane: PROJECT,
          profile: "Implement",
          "vs.work-id": "w-m5-1",
          "vs.scheduler-attempt": "att-m5-1",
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
          "vs.work-id": "w-m5-2",
          "vs.scheduler-attempt": "att-m5-2",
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
      dispatchKey: "work:w-m5-1:att-m5-1",
      members: [{ memberId: "att-m5-1", role: "implement", profile: "Implement", title: "Sched", agentId: schedId }],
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
    { memberId: "att-m5-2", role: "implement", profile: "Implement", title: "Mixed sched", agentId: mixSchedId },
    { homeDir, now: () => Date.parse(T_START) },
  );
  await recordChatDelegationOutcome(
    scope,
    mixChatId,
    { status: "failed", summary: "mixed chat failed" },
    { homeDir, specialistTeamId: mixedTeam.id, now: () => Date.parse(T_FAIL) },
  );

  const unknownTeam = (await dispatchSpecialistTeam(
    scope,
    {
      name: "Unknown owner team",
      goal: "No chat/work dispatchKey",
      dispatchKey: "custom:m5",
      members: [{ memberId: unknownId, role: "implementer", profile: "Implement", title: "Unknown", agentId: unknownId }],
    },
    { homeDir, now: () => Date.parse(T_START) },
  )).team;

  const archived = [];
  await reconcileSpecialistTeams(scope, {
    homeDir,
    now: () => Date.parse(T_RECONCILE),
    getAgent: async (id) => agents.get(id) ?? null,
    getDoneReport: async () => ({ status: "done", summary: "PASS: strictly newer", ts: T_NEW_PASS }),
    archiveAgent: async (id) => {
      archived.push(id);
      return { archived: true };
    },
  });

  assert.equal(getSpecialistTeam(scope, schedTeam.id, { homeDir })?.state, "open", "scheduler team remains excluded");
  assert.equal(getSpecialistTeam(scope, schedTeam.id, { homeDir })?.members[0]?.status, "running");
  assert.equal(getSpecialistTeam(scope, mixedTeam.id, { homeDir })?.state, "open", "mixed-ownership team remains excluded");
  assert.equal(getSpecialistTeam(scope, mixedTeam.id, { homeDir })?.members[0]?.status, "failed");
  assert.equal(getSpecialistTeam(scope, unknownTeam.id, { homeDir })?.state, "open", "unknown-ownership team remains excluded");
  assert.equal(getSpecialistTeam(scope, unknownTeam.id, { homeDir })?.members[0]?.status, "running");
  assert.deepEqual(archived, [], "excluded teams never archive workers at boot");
});
