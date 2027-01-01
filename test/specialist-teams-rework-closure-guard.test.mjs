// Focused reproduction & regression tests for rn-abc539a540a5 (M3):
// - server/specialist-teams.mjs:696-708: when active member A was previously recorded "done" at T1
//   and then sent back for rework (e.g. lastPromptAt T2 > T1 or active/non-done live status),
//   member B finishing at T3 must NOT prematurely auto-close the team and drop A's subsequent FAIL.
// - Unknown live state for an active "done" member (lookup throw, undefined, unresolved,
//   promptLogUnavailable, malformed lastPromptAt) must fail closed and hold closure open.
// - Eventual closure is preserved once rework completes (done at T >= T2, or terminal final fail),
//   once unknown state resolves, or when a done worker is genuinely absent (null / 404).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addSpecialistMember,
  dispatchSpecialistTeam,
  getSpecialistTeam,
  reconcileSpecialistTeams,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  recordSpecialistMemberOutcome,
} from "../server/specialist-teams.mjs";

const PROJECT = "onechat-rework-guard";

function makeSandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-rework-closure-guard-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const scope = { teamId: PROJECT, laneId: PROJECT };
  return { homeDir, scope };
}

function makeAgent(id, overrides = {}) {
  return {
    id,
    status: "idle",
    archivedAt: null,
    labels: { role: "worker", team: PROJECT, lane: PROJECT, profile: "Implement" },
    ...overrides,
  };
}

test("rn-abc539a540a5 M3 repro: A done (T1) -> reworked (T2) -> B finishes (T3) holds team open so A FAIL (T4) is recorded; later A done (T5) closes cleanly", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T01:00:00.000Z";
  const T1 = "2027-01-01T01:02:00.000Z";
  const T2 = "2027-01-01T01:05:00.000Z";
  const T3 = "2027-01-01T01:06:00.000Z";
  const T4 = "2027-01-01T01:08:00.000Z";
  const T5 = "2027-01-01T01:10:00.000Z";

  const agentA = "rn-m3rg-agentA01";
  const agentB = "rn-m3rg-agentB01";
  const agents = new Map([
    [agentA, makeAgent(agentA, { status: "idle", lastPromptAt: T0 })],
    [agentB, makeAgent(agentB, { status: "running", lastPromptAt: T0 })],
  ]);
  const archived = [];
  const logs = [];
  const getAgent = async (id) => agents.get(id) ?? null;
  const archiveAgent = async (id) => {
    archived.push(id);
    return { archived: true };
  };
  const appendLog = async (entry) => {
    logs.push(entry);
  };

  const dispatched = await dispatchSpecialistTeam(
    scope,
    {
      name: "Rework guard team",
      dispatchKey: "chat:rework-guard-1",
      members: [
        { memberId: "m-a", role: "implementer", profile: "Implement", title: "Worker A", agentId: agentA },
        { memberId: "m-b", role: "reviewer", profile: "Review", title: "Worker B", agentId: agentB },
      ],
    },
    { homeDir, now: () => Date.parse(T0) },
  );
  const teamId = dispatched.team.id;

  // 1. A finishes at T1; B is still running so team remains open.
  const resA1 = await recordSpecialistMemberOutcome(
    scope,
    teamId,
    agentA,
    { status: "done", summary: "A initial pass", ts: T1 },
    { homeDir, now: () => Date.parse(T1), getAgent, archiveAgent, appendLog },
  );
  assert.equal(resA1.autoClosed, false);
  assert.equal(resA1.team.state, "open");

  // 2. A is sent back for rework at T2 > T1.
  agents.set(agentA, makeAgent(agentA, { status: "idle", lastPromptAt: T2 }));
  agents.set(agentB, makeAgent(agentB, { status: "idle", lastPromptAt: T0 }));

  // 3. B finishes at T3. Team MUST stay open because A has fresh rework (T2 > T1).
  const resB = await recordSpecialistMemberOutcome(
    scope,
    teamId,
    agentB,
    { status: "done", summary: "B done at T3", ts: T3 },
    { homeDir, now: () => Date.parse(T3), getAgent, archiveAgent, appendLog },
  );
  assert.equal(resB.autoClosed, false, "fresh rework on A must block premature closure when B finishes");
  assert.equal(resB.team.state, "open");
  assert.equal(resB.team.members.find((m) => m.agentId === agentB)?.status, "done");
  assert.deepEqual(archived, [], "no worker may be archived while team stays open for A rework");
  assert.equal(logs.length, 0, "no close history log may be emitted on blocked closure");

  // 4. A finishes rework with FAIL at T4. Must NOT be dropped!
  const resAFail = await recordSpecialistMemberOutcome(
    scope,
    teamId,
    agentA,
    { status: "failed", summary: "A rework FAIL", ts: T4 },
    { homeDir, now: () => Date.parse(T4), getAgent, archiveAgent, appendLog },
  );
  assert.equal(resAFail.autoClosed, false);
  assert.equal(resAFail.stale, undefined);
  assert.equal(resAFail.team.state, "open", "resumable FAIL keeps team open");
  assert.equal(resAFail.team.members.find((m) => m.agentId === agentA)?.status, "failed");
  assert.equal(resAFail.team.members.find((m) => m.agentId === agentA)?.completedAt, T4);

  // 5. Eventual closure: A succeeds on rework at T5 >= T2 -> team closes cleanly.
  const resADone = await recordSpecialistMemberOutcome(
    scope,
    teamId,
    agentA,
    { status: "done", summary: "A rework PASS", ts: T5 },
    { homeDir, now: () => Date.parse(T5), getAgent, archiveAgent, appendLog },
  );
  assert.equal(resADone.autoClosed, true, "eventual rework completion must close team");
  assert.equal(resADone.team.state, "closed");
  assert.equal(resADone.team.outcome, "completed");
  assert.equal(resADone.team.closeReason, "all-members-done");
  assert.deepEqual(archived.sort(), [agentA, agentB].sort());
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "completed");
});

test("rn-abc539a540a5 M3: terminal FAIL on A after blocked B completion closes team as failed", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T02:00:00.000Z";
  const T1 = "2027-01-01T02:02:00.000Z";
  const T2 = "2027-01-01T02:05:00.000Z";
  const T3 = "2027-01-01T02:06:00.000Z";
  const T4 = "2027-01-01T02:09:00.000Z";

  const agentA = "rn-m3rg-termA01";
  const agentB = "rn-m3rg-termB01";
  const agents = new Map([
    [agentA, makeAgent(agentA, { status: "idle", lastPromptAt: T0 })],
    [agentB, makeAgent(agentB, { status: "idle", lastPromptAt: T0 })],
  ]);
  const getAgent = async (id) => agents.get(id) ?? null;

  const { team } = await dispatchSpecialistTeam(
    scope,
    {
      name: "Rework terminal fail team",
      dispatchKey: "chat:rework-guard-term-fail",
      members: [
        { memberId: "m-a", role: "implementer", profile: "Implement", agentId: agentA },
        { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentB },
      ],
    },
    { homeDir, now: () => Date.parse(T0) },
  );

  await recordChatDelegationOutcome(scope, agentA, { status: "done", ts: T1 }, { homeDir, specialistTeamId: team.id, getAgent });
  // A is sent back for rework and actively running.
  agents.set(agentA, makeAgent(agentA, { status: "running", lastPromptAt: T2 }));

  const bDone = await recordChatDelegationOutcome(scope, agentB, { status: "done", ts: T3 }, { homeDir, specialistTeamId: team.id, getAgent });
  assert.equal(bDone.autoClosed, false);
  assert.equal(bDone.team.state, "open");

  // A finishes rework with a final failure -> team closes with outcome "failed".
  agents.set(agentA, makeAgent(agentA, { status: "error", lastPromptAt: T2 }));
  const aFinalFail = await recordChatDelegationOutcome(
    scope,
    agentA,
    { status: "failed", final: true, summary: "unrecoverable rework fail", ts: T4 },
    { homeDir, specialistTeamId: team.id, getAgent },
  );
  assert.equal(aFinalFail.autoClosed, true);
  assert.equal(aFinalFail.team.state, "closed");
  assert.equal(aFinalFail.team.outcome, "failed");
  assert.equal(aFinalFail.team.closeReason, "all-members-terminal-failed");
});

test("rn-abc539a540a5 M3: active/non-done runner status on A blocks closure even without lastPromptAt, including when B finishes with final failure", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T03:00:00.000Z";
  const T1 = "2027-01-01T03:02:00.000Z";
  const T3 = "2027-01-01T03:06:00.000Z";

  for (const liveStatus of ["running", "initializing", "working", "error", "failed", "abandoned", "cancelled"]) {
    const agentA = `rn-m3rg-stA-${liveStatus}`;
    const agentB = `rn-m3rg-stB-${liveStatus}`;
    const agents = new Map([
      [agentA, makeAgent(agentA, { status: "idle" })],
      [agentB, makeAgent(agentB, { status: "idle" })],
    ]);
    const getAgent = async (id) => agents.get(id) ?? null;

    const { team } = await dispatchSpecialistTeam(
      scope,
      {
        name: `Status guard ${liveStatus}`,
        dispatchKey: `chat:rework-status-${liveStatus}`,
        members: [
          { memberId: "m-a", role: "implementer", profile: "Implement", agentId: agentA },
          { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentB },
        ],
      },
      { homeDir, now: () => Date.parse(T0) },
    );

    await recordSpecialistMemberOutcome(scope, team.id, agentA, { status: "done", ts: T1 }, { homeDir, getAgent });
    agents.set(agentA, makeAgent(agentA, { status: liveStatus }));

    const resB = await recordSpecialistMemberOutcome(
      scope,
      team.id,
      agentB,
      { status: "failed", final: true, ts: T3 },
      { homeDir, getAgent },
    );
    assert.equal(resB.autoClosed, false, `live status "${liveStatus}" on A must block premature closure`);
    assert.equal(resB.team.state, "open");
  }
});

test("rn-abc539a540a5 M3: unknown live state on A fails closed (throw, undefined, unresolved, promptLogUnavailable, malformed lastPromptAt) and closes once resolved; null (404) does not block", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T04:00:00.000Z";
  const T1 = "2027-01-01T04:02:00.000Z";
  const T3 = "2027-01-01T04:06:00.000Z";

  const unknownCases = [
    { name: "lookup-throws", getA: async () => { throw Object.assign(new Error("runner 503"), { status: 503 }); } },
    { name: "undefined-snap", getA: async () => undefined },
    { name: "unresolved-flag", getA: async () => ({ id: "a", unresolved: true }) },
    { name: "prompt-log-unavailable", getA: async () => makeAgent("a", { status: "idle", promptLogUnavailable: true }) },
    { name: "malformed-prompt-ts", getA: async () => makeAgent("a", { status: "idle", lastPromptAt: "2027-02-31T00:00:00Z" }) },
  ];

  for (const tc of unknownCases) {
    const agentA = `rn-m3rg-unkA-${tc.name}`;
    const agentB = `rn-m3rg-unkB-${tc.name}`;
    let failLookup = false;
    const getAgent = async (id) => {
      if (id === agentA) {
        return failLookup ? tc.getA() : makeAgent(agentA, { status: "idle", lastPromptAt: T0 });
      }
      return makeAgent(agentB, { status: "idle", lastPromptAt: T0 });
    };

    const { team } = await dispatchSpecialistTeam(
      scope,
      {
        name: `Unknown state ${tc.name}`,
        dispatchKey: `chat:rework-unk-${tc.name}`,
        members: [
          { memberId: "m-a", role: "implementer", profile: "Implement", agentId: agentA },
          { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentB },
        ],
      },
      { homeDir, now: () => Date.parse(T0) },
    );

    await recordChatDelegationOutcome(scope, agentA, { status: "done", ts: T1 }, { homeDir, specialistTeamId: team.id, getAgent });

    // Trigger unknown state when B finishes.
    failLookup = true;
    const blocked = await recordChatDelegationOutcome(
      scope,
      agentB,
      { status: "done", ts: T3 },
      { homeDir, specialistTeamId: team.id, getAgent },
    );
    assert.equal(blocked.autoClosed, false, `${tc.name} must block premature closure`);
    assert.equal(blocked.team.state, "open", `${tc.name} must leave team open`);

    // Once unknown state resolves cleanly (lastPromptAt T0 <= T1), retrying B's outcome closes the team.
    failLookup = false;
    const recovered = await recordChatDelegationOutcome(
      scope,
      agentB,
      { status: "done", ts: T3 },
      { homeDir, specialistTeamId: team.id, getAgent },
    );
    assert.equal(recovered.autoClosed, true, `${tc.name} must allow eventual closure after state resolves`);
    assert.equal(recovered.team.state, "closed");
    assert.equal(recovered.team.outcome, "completed");
  }

  // Real runner absence (null / 404) for already-done worker A must NOT block closure.
  const agentANull = "rn-m3rg-nullA01";
  const agentBNull = "rn-m3rg-nullB01";
  const { team: nullTeam } = await dispatchSpecialistTeam(
    scope,
    {
      name: "Absent done worker",
      dispatchKey: "chat:rework-null-404",
      members: [
        { memberId: "m-a", role: "implementer", profile: "Implement", agentId: agentANull },
        { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentBNull },
      ],
    },
    { homeDir, now: () => Date.parse(T0) },
  );
  const getAgentNull = async (id) => (id === agentANull ? null : makeAgent(agentBNull, { status: "idle", lastPromptAt: T0 }));
  await recordSpecialistMemberOutcome(scope, nullTeam.id, agentANull, { status: "done", ts: T1 }, { homeDir, getAgent: getAgentNull });
  const closedNull = await recordSpecialistMemberOutcome(scope, nullTeam.id, agentBNull, { status: "done", ts: T3 }, { homeDir, getAgent: getAgentNull });
  assert.equal(closedNull.autoClosed, true, "real absence (null / 404) for done member must not wedge closure");
  assert.equal(closedNull.team.state, "closed");
});

test("rn-abc539a540a5 M3: reconcileSpecialistTeams holds open when A is in rework, records A FAIL on reconcile, and closes after A rework PASS", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T05:00:00.000Z";
  const T1 = "2027-01-01T05:02:00.000Z";
  const T2 = "2027-01-01T05:05:00.000Z";
  const T3 = "2027-01-01T05:06:00.000Z";
  const T4 = "2027-01-01T05:08:00.000Z";
  const T5 = "2027-01-01T05:10:00.000Z";

  const agentA = "rn-m3rg-recA01";
  const agentB = "rn-m3rg-recB01";
  const agents = new Map([
    [agentA, makeAgent(agentA, { status: "idle", lastPromptAt: T0 })],
    [agentB, makeAgent(agentB, { status: "idle", lastPromptAt: T0 })],
  ]);
  const reports = new Map();
  const archived = [];
  const getAgent = async (id) => agents.get(id) ?? null;
  const getDoneReport = async (id) => reports.get(id) ?? null;
  const archiveAgent = async (id) => {
    archived.push(id);
    return { archived: true };
  };

  const spawned = await recordChatDelegationSpawn(
    scope,
    { agentId: agentA, profile: "Implement", title: "Reconcile A", dispatchKey: "chat:rework-reconcile-1" },
    { homeDir, now: () => Date.parse(T0) },
  );
  const teamId = spawned.team.id;
  await addSpecialistMember(
    scope,
    teamId,
    { memberId: "m-b", role: "reviewer", profile: "Review", title: "Reconcile B", agentId: agentB },
    { homeDir, now: () => Date.parse(T0) },
  );

  // A finishes at T1.
  await recordChatDelegationOutcome(scope, agentA, { status: "done", ts: T1 }, { homeDir, specialistTeamId: teamId, getAgent });

  // A is sent back for rework at T2; B finishes at T3 (report available on boot reconcile).
  agents.set(agentA, makeAgent(agentA, { status: "idle", lastPromptAt: T2 }));
  reports.set(agentA, { status: "done", summary: "stale T1 done", ts: T1 });
  reports.set(agentB, { status: "done", summary: "B done at T3", ts: T3 });

  await reconcileSpecialistTeams(scope, { homeDir, getAgent, getDoneReport, archiveAgent });

  const afterRec1 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterRec1?.state, "open", "boot reconcile must not close team while A has rework prompt T2 > T1");
  assert.equal(afterRec1?.members.find((m) => m.agentId === agentB)?.status, "done");
  assert.deepEqual(archived, []);

  // A's rework finishes with FAIL at T4 -> boot reconcile must record A's FAIL.
  reports.set(agentA, { status: "failed", summary: "A rework failed at T4", ts: T4 });
  await reconcileSpecialistTeams(scope, { homeDir, getAgent, getDoneReport, archiveAgent });

  const afterRec2 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterRec2?.state, "open", "resumable A FAIL keeps team open");
  assert.equal(afterRec2?.members.find((m) => m.agentId === agentA)?.status, "failed");
  assert.equal(afterRec2?.members.find((m) => m.agentId === agentA)?.completedAt, T4);

  // A's subsequent rework succeeds at T5 >= T2 -> boot reconcile closes the team cleanly.
  reports.set(agentA, { status: "done", summary: "A rework done at T5", ts: T5 });
  await reconcileSpecialistTeams(scope, { homeDir, getAgent, getDoneReport, archiveAgent });

  const afterRec3 = getSpecialistTeam(scope, teamId, { homeDir });
  assert.equal(afterRec3?.state, "closed", "eventual rework completion must close team on reconcile");
  assert.equal(afterRec3?.outcome, "completed");
  assert.deepEqual(archived.sort(), [agentA, agentB].sort());
});

test("rn-abc539a540a5 M3: concurrent A FAIL arriving during B's getAgent check prevents stale Phase-3 closure", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T06:00:00.000Z";
  const T1 = "2027-01-01T06:02:00.000Z";
  const T3 = "2027-01-01T06:06:00.000Z";
  const T4 = "2027-01-01T06:07:00.000Z";

  const agentA = "rn-m3rg-raceA01";
  const agentB = "rn-m3rg-raceB01";

  const { team } = await dispatchSpecialistTeam(
    scope,
    {
      name: "Concurrent race team",
      dispatchKey: "chat:rework-race-1",
      members: [
        { memberId: "m-a", role: "implementer", profile: "Implement", agentId: agentA },
        { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentB },
      ],
    },
    { homeDir, now: () => Date.parse(T0) },
  );

  await recordSpecialistMemberOutcome(scope, team.id, agentA, { status: "done", ts: T1 }, { homeDir });

  // While B is checking A's live state, A concurrently records FAIL at T4.
  let injectedFail = false;
  const racyGetAgent = async (id) => {
    if (id === agentA && !injectedFail) {
      injectedFail = true;
      await recordSpecialistMemberOutcome(
        scope,
        team.id,
        agentA,
        { status: "failed", summary: "concurrent A FAIL", ts: T4 },
        { homeDir },
      );
    }
    return makeAgent(id, { status: "idle", lastPromptAt: T0 });
  };

  const resB = await recordSpecialistMemberOutcome(
    scope,
    team.id,
    agentB,
    { status: "done", summary: "B done", ts: T3 },
    { homeDir, getAgent: racyGetAgent },
  );
  assert.equal(resB.autoClosed, false, "Phase 3 re-check must abort closure if A failed concurrently");
  const latest = getSpecialistTeam(scope, team.id, { homeDir });
  assert.equal(latest?.state, "open");
  assert.equal(latest?.members.find((m) => m.agentId === agentA)?.status, "failed");
  assert.equal(latest?.members.find((m) => m.agentId === agentB)?.status, "done");
});

test("rn-abc539a540a5 M3: superseded member does not block closure of active done members", async (t) => {
  const { homeDir, scope } = makeSandbox(t);
  const T0 = "2027-01-01T07:00:00.000Z";
  const T1 = "2027-01-01T07:02:00.000Z";
  const T2 = "2027-01-01T07:05:00.000Z";
  const T3 = "2027-01-01T07:06:00.000Z";

  const agentA1 = "rn-m3rg-supA1";
  const agentA2 = "rn-m3rg-supA2";
  const agentB = "rn-m3rg-supB1";

  const { team } = await dispatchSpecialistTeam(
    scope,
    {
      name: "Superseded isolation team",
      dispatchKey: "chat:rework-superseded-1",
      members: [
        { memberId: "m-a1", role: "implementer", profile: "Implement", agentId: agentA1 },
        { memberId: "m-b", role: "reviewer", profile: "Review", agentId: agentB },
      ],
    },
    { homeDir, now: () => Date.parse(T0) },
  );

  await recordSpecialistMemberOutcome(scope, team.id, agentA1, { status: "done", ts: T1 }, { homeDir });
  await addSpecialistMember(
    scope,
    team.id,
    { memberId: "m-a2", role: "implementer", profile: "Implement", agentId: agentA2, supersedesAgentId: agentA1 },
    { homeDir, now: () => Date.parse(T1) },
  );
  await recordSpecialistMemberOutcome(scope, team.id, agentA2, { status: "done", ts: T2 }, { homeDir });

  // Superseded A1 has error/rework state, while active A2 and B are cleanly idle with old prompts.
  const getAgent = async (id) => {
    if (id === agentA1) return makeAgent(agentA1, { status: "error", lastPromptAt: T3 });
    return makeAgent(id, { status: "idle", lastPromptAt: T0 });
  };

  const resB = await recordSpecialistMemberOutcome(
    scope,
    team.id,
    agentB,
    { status: "done", ts: T3 },
    { homeDir, getAgent },
  );
  assert.equal(resB.autoClosed, true, "superseded member must not block closure");
  assert.equal(resB.team.state, "closed");
  assert.equal(resB.team.outcome, "completed");
});
