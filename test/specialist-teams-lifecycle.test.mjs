// Disposable end-to-end fixture: one One Chat conversation dispatches two concurrent
// specialist teams, closes each automatically on completion without persistent lanes,
// and preserves both conversation history and unrelated pending work.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addCommitment,
  holdCommitment,
  listCommitments,
  markReady,
  transitionCommitment,
} from "../server/commitments.mjs";
import { buildContextChips } from "../server/context-chips.mjs";
import { laneControllerOf } from "../server/teams-file.mjs";
import {
  addSpecialistMember,
  closeSpecialistTeam,
  dispatchSpecialistTeam,
  getSpecialistTeam,
  listSpecialistTeams,
  recordSpecialistMemberOutcome,
  SPECIALIST_TEAM_ERROR_CODES,
  specialistTeamsStorePath,
  summarizeSpecialistTeams,
} from "../server/specialist-teams.mjs";

function makeDisposableFixture(t) {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-specialist-e2e-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));

  const projectId = "demo";
  const hubLaneId = "demo";
  const scope = { teamId: projectId, laneId: hubLaneId };

  // One Chat project with ONLY the hub lane (zero persistent feature lanes).
  const initialRegistry = {
    teams: [
      {
        id: projectId,
        controller: "one-chat",
        lanes: [{ id: hubLaneId, hub: true }],
      },
    ],
  };
  const teamsFile = join(homeDir, "teams.json");
  const initialRegistryRaw = JSON.stringify(initialRegistry, null, 2) + "\n";
  writeFileSync(teamsFile, initialRegistryRaw, "utf8");

  // Disposable in-memory runner roster & append-only history log.
  let seq = 0;
  const agents = new Map();
  const archivedCalls = [];
  const logEntries = [];

  const spawnWorker = async ({ teamId, laneId, specialistTeamId, role, profile, title, labels }) => {
    const id = `wrk_${++seq}`;
    agents.set(id, {
      id,
      title,
      status: "running",
      archivedAt: null,
      labels: { ...labels, team: teamId, lane: laneId, specialistTeam: specialistTeamId, specialistRole: role, profile },
    });
    return { id, title };
  };

  const archiveAgent = async (agentId, meta = {}) => {
    const a = agents.get(agentId);
    assert.ok(a, `expected spawned worker ${agentId}`);
    if (!a.archivedAt) {
      a.status = "archived";
      a.archivedAt = new Date().toISOString();
    }
    archivedCalls.push({ agentId, meta });
  };

  const appendLog = async (entry) => {
    logEntries.push(entry);
  };

  const readTeams = () => JSON.parse(readFileSync(teamsFile, "utf8"));
  const readTeamsRaw = () => readFileSync(teamsFile, "utf8");
  const openWorkers = () => [...agents.values()].filter((a) => !a.archivedAt);

  return {
    homeDir,
    scope,
    teamsFile,
    initialRegistryRaw,
    agents,
    archivedCalls,
    logEntries,
    readTeams,
    readTeamsRaw,
    openWorkers,
    opts: { homeDir, spawnWorker, archiveAgent, appendLog },
    ledgerOpts: { rootDir: homeDir },
  };
}

test("end-to-end: one One Chat conversation dispatches two specialist teams, auto-closes each on completion without persistent lanes, and preserves history + pending work", async (t) => {
  const f = makeDisposableFixture(t);
  assert.equal(laneControllerOf("demo", "demo", f.readTeams()), "one-chat");
  assert.equal(f.readTeams().teams[0].lanes.length, 1, "starts with only the hub lane");

  // 1. One conversation captures 3 commitments: two to dispatch now, one held/pending for later.
  const cmtA = (await addCommitment(
    f.scope,
    { kind: "work", title: "Fix shop pacing", sourceMsgId: "msg-1", sourceIndex: 0 },
    f.ledgerOpts,
  )).commitment;
  const cmtB = (await addCommitment(
    f.scope,
    { kind: "bug", title: "Stop audio pop on transition", sourceMsgId: "msg-1", sourceIndex: 1 },
    f.ledgerOpts,
  )).commitment;
  const cmtPending = (await addCommitment(
    f.scope,
    { kind: "idea", title: "Add seasonal shop theme later", sourceMsgId: "msg-1", sourceIndex: 2 },
    f.ledgerOpts,
  )).commitment;
  await holdCommitment(f.scope, cmtPending.id, { waitReason: "owner parked for next milestone" }, f.ledgerOpts);
  await transitionCommitment(f.scope, cmtA.id, "building", { buildRevision: 1 }, f.ledgerOpts);
  await transitionCommitment(f.scope, cmtB.id, "building", { buildRevision: 1 }, f.ledgerOpts);

  // 2. Dispatch TWO concurrent specialist teams from the same One Chat conversation (no persistent lanes).
  const dispA = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Shop Pacing Specialists",
      goal: "Tune shop screen pacing and verify",
      dispatchKey: "msg-1:team-a",
      commitmentIds: [cmtA.id],
      members: [
        { role: "implementer", profile: "Implement", title: "Shop Pacing Imp" },
        { role: "reviewer", profile: "Review", title: "Shop Pacing Review" },
      ],
    },
    f.opts,
  );
  const dispB = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Audio Pop Specialists",
      goal: "Fix transition audio pop and verify",
      dispatchKey: "msg-1:team-b",
      commitmentIds: [cmtB.id],
      members: [
        { role: "implementer", profile: "Implement", title: "Audio Pop Imp" },
        { role: "reviewer", profile: "Review", title: "Audio Pop Review" },
      ],
    },
    f.opts,
  );

  assert.equal(dispA.created, true);
  assert.equal(dispB.created, true);
  assert.notEqual(dispA.team.id, dispB.team.id);
  assert.equal(f.openWorkers().length, 4, "all 4 specialists across both teams are live");
  assert.equal(listSpecialistTeams(f.scope, { open: true }, f.opts).length, 2);
  assert.equal(f.readTeamsRaw(), f.initialRegistryRaw, "teams.json untouched: zero persistent lanes created");

  // Idempotent re-dispatch with same dispatchKey spawns zero extra workers.
  const dupA = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Shop Pacing Specialists",
      dispatchKey: "msg-1:team-a",
      members: [{ role: "implementer", profile: "Implement" }],
    },
    f.opts,
  );
  assert.equal(dupA.created, false);
  assert.equal(dupA.team.id, dispA.team.id);
  assert.equal(f.openWorkers().length, 4);

  // 3. Team A's first specialist finishes: Team A stays open while its reviewer is still running; Team B untouched.
  const [aImp, aRev] = dispA.team.members;
  const [bImp, bRev] = dispB.team.members;

  const stepA1 = await recordSpecialistMemberOutcome(
    f.scope,
    dispA.team.id,
    aImp.agentId,
    { status: "done", sha: "aaaaaaa1111111", summary: "Shop pacing tuned" },
    f.opts,
  );
  assert.equal(stepA1.autoClosed, false, "Team A stays open while reviewer is still running");
  assert.equal(stepA1.team.state, "open");
  assert.equal(f.openWorkers().length, 4);

  // 4. Team A's reviewer finishes: Team A auto-closes, archives ONLY Team A's workers, keeps Team B + pending work intact.
  const stepA2 = await recordSpecialistMemberOutcome(
    f.scope,
    dispA.team.id,
    aRev.agentId,
    { status: "done", sha: "aaaaaaa1111111", verdict: "PASS 0/0/0", summary: "Independent review PASS" },
    f.opts,
  );
  assert.equal(stepA2.autoClosed, true);
  assert.equal(stepA2.team.state, "closed");
  assert.equal(stepA2.team.outcome, "completed");
  assert.ok(stepA2.team.closedAt);
  assert.deepEqual(stepA2.archivedAgents.sort(), [aImp.agentId, aRev.agentId].sort());
  assert.equal(f.openWorkers().length, 2, "only Team B's 2 workers remain live");
  assert.deepEqual(
    f.openWorkers().map((w) => w.id).sort(),
    [bImp.agentId, bRev.agentId].sort(),
  );
  assert.equal(listSpecialistTeams(f.scope, { open: true }, f.opts).length, 1);
  assert.equal(listSpecialistTeams(f.scope, { open: false }, f.opts).length, 1);

  // Mark commitment A ready_to_try on verified build; pending/held commitment stays held.
  const readyRes = await markReady(
    f.scope,
    cmtA.id,
    { sha: "aaaaaaa1111111", buildRevision: 1, buildSource: "runtime", currentStampCommit: "aaaaaaa1111111" },
    f.ledgerOpts,
  );
  assert.equal(readyRes.ready, true);

  // Repeating outcome on already-closed Team A is idempotent (no duplicate archive or log).
  const logCountAfterA = f.logEntries.length;
  const archiveCountAfterA = f.archivedCalls.length;
  const replayA = await recordSpecialistMemberOutcome(
    f.scope,
    dispA.team.id,
    aRev.agentId,
    { status: "done", summary: "duplicate delivery" },
    f.opts,
  );
  assert.equal(replayA.autoClosed, false);
  assert.equal(f.logEntries.length, logCountAfterA);
  assert.equal(f.archivedCalls.length, archiveCountAfterA);

  // 5. Team B's specialists complete concurrently -> Team B auto-closes too.
  await recordSpecialistMemberOutcome(
    f.scope,
    dispB.team.id,
    bImp.agentId,
    { status: "done", sha: "bbbbbbb2222222", summary: "Fade envelope added" },
    f.opts,
  );
  const stepB2 = await recordSpecialistMemberOutcome(
    f.scope,
    dispB.team.id,
    bRev.agentId,
    { status: "done", sha: "bbbbbbb2222222", verdict: "PASS 0/0/1", summary: "Audio check PASS" },
    f.opts,
  );
  assert.equal(stepB2.autoClosed, true);
  assert.equal(stepB2.team.state, "closed");
  assert.equal(stepB2.team.outcome, "completed");
  assert.deepEqual(stepB2.archivedAgents.sort(), [bImp.agentId, bRev.agentId].sort());

  // 6. Final verification: zero live workers, zero open teams, zero persistent lanes, full history + pending work preserved.
  assert.equal(f.openWorkers().length, 0, "all specialist workers cleanly archived on team completion");
  const summary = summarizeSpecialistTeams(f.scope, f.opts);
  assert.equal(summary.openCount, 0);
  assert.equal(summary.closedCount, 2);
  assert.deepEqual(
    summary.recentClosed.map((x) => x.name),
    ["Shop Pacing Specialists", "Audio Pop Specialists"],
  );
  assert.equal(f.readTeamsRaw(), f.initialRegistryRaw, "teams.json remained byte-for-byte unchanged (no persistent lanes)");
  assert.equal(f.readTeams().teams[0].lanes.length, 1);

  // History log preserved both opens and both closes with commitment linkage and SHAs.
  const doneLogs = f.logEntries.filter((e) => e.type === "done");
  assert.equal(doneLogs.length, 2);
  assert.deepEqual(doneLogs[0].commitmentIds, [cmtA.id]);
  assert.deepEqual(doneLogs[0].shas, ["aaaaaaa1111111", "aaaaaaa1111111"]);
  assert.deepEqual(doneLogs[1].commitmentIds, [cmtB.id]);
  assert.deepEqual(doneLogs[1].shas, ["bbbbbbb2222222", "bbbbbbb2222222"]);

  // Pending work preserved: cmtPending is still held, cmtB still building until verified, cmtA ready_to_try.
  const openCommitments = listCommitments(f.scope, { open: true }, f.ledgerOpts);
  const byId = new Map(openCommitments.map((c) => [c.id, c]));
  assert.equal(byId.get(cmtPending.id)?.state, "held");
  assert.equal(byId.get(cmtB.id)?.state, "building");
  assert.equal(byId.get(cmtA.id)?.state, "ready_to_try");

  // One Chat context chips see zero lingering open workers, preserved pending commitments, and closed team log history.
  const chips = buildContextChips({
    laneId: "demo",
    openWorkers: f.openWorkers(),
    commitments: openCommitments,
    logEntries: f.logEntries,
  });
  assert.match(chips, /## Open workers\n- none/);
  assert.match(chips, /Add seasonal shop theme later/);
  assert.match(chips, /Shop Pacing Specialists/);
  assert.match(chips, /Audio Pop Specialists/);
});

test("failure/blocker keeps team open for rework or explicit close without losing history or pending work", async (t) => {
  const f = makeDisposableFixture(t);
  const cmt = (await addCommitment(
    f.scope,
    { kind: "bug", title: "Fix flaky collision", sourceMsgId: "msg-2", sourceIndex: 0 },
    f.ledgerOpts,
  )).commitment;

  const { team } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Collision Fix Team",
      commitmentIds: [cmt.id],
      members: [
        { role: "implementer", profile: "Implement" },
        { role: "reviewer", profile: "Review" },
      ],
    },
    f.opts,
  );

  // Implementer succeeds, reviewer fails -> team must NOT auto-close as completed.
  await recordSpecialistMemberOutcome(f.scope, team.id, team.members[0].agentId, { status: "done", sha: "1234567" }, f.opts);
  const revFail = await recordSpecialistMemberOutcome(
    f.scope,
    team.id,
    team.members[1].agentId,
    { status: "failed", verdict: "FAIL 1H/0M/0L", summary: "Edge case missed" },
    f.opts,
  );
  assert.equal(revFail.autoClosed, false);
  assert.equal(revFail.team.state, "open");
  assert.equal(f.openWorkers().length, 2);

  // Add a rework fixer while open, then explicitly close as failed/cancelled if needed -> archives all 3, preserves history + commitment.
  const added = await addSpecialistMember(
    f.scope,
    team.id,
    { role: "fixer", profile: "Implement", title: "Collision Rework" },
    f.opts,
  );
  assert.equal(added.team.members.length, 3);
  assert.equal(f.openWorkers().length, 3);

  const closed = await closeSpecialistTeam(
    f.scope,
    team.id,
    { outcome: "cancelled", reason: "superseded by owner redirect" },
    f.opts,
  );
  assert.equal(closed.closed, true);
  assert.equal(closed.team.state, "closed");
  assert.equal(closed.team.outcome, "cancelled");
  assert.equal(f.openWorkers().length, 0);
  assert.equal(closed.archivedAgents.length, 3);

  // Closed team rejects new members.
  await assert.rejects(
    addSpecialistMember(f.scope, team.id, { role: "extra", profile: "Implement" }, f.opts),
    { code: SPECIALIST_TEAM_ERROR_CODES.CLOSED },
  );

  // Commitment and closed team history remain intact.
  assert.equal(listCommitments(f.scope, { open: true }, f.ledgerOpts).length, 1);
  assert.equal(getSpecialistTeam(f.scope, team.id, f.opts)?.members.length, 3);
});

test("mid-dispatch spawn failure rolls back already-spawned workers and leaves no orphaned team", async (t) => {
  const f = makeDisposableFixture(t);
  let calls = 0;
  const failingSpawn = async (req) => {
    calls++;
    if (calls === 2) throw new Error("provider quota exhausted");
    return f.opts.spawnWorker(req);
  };

  await assert.rejects(
    dispatchSpecialistTeam(
      f.scope,
      {
        name: "Partial Spawn Team",
        members: [
          { role: "implementer", profile: "Implement" },
          { role: "reviewer", profile: "Review" },
        ],
      },
      { ...f.opts, spawnWorker: failingSpawn },
    ),
    { code: SPECIALIST_TEAM_ERROR_CODES.SPAWN_FAILED },
  );

  assert.equal(f.openWorkers().length, 0, "first spawned worker rolled back");
  assert.equal(listSpecialistTeams(f.scope, {}, f.opts).length, 0, "no orphaned team persisted");
  assert.equal(f.readTeamsRaw(), f.initialRegistryRaw, "teams.json untouched");
});

test("corrupt specialist-teams store fails closed without overwriting history", async (t) => {
  const f = makeDisposableFixture(t);
  const storePath = specialistTeamsStorePath(f.scope, f.opts);
  await dispatchSpecialistTeam(
    f.scope,
    { name: "Seed Team", members: [{ role: "implementer", profile: "Implement" }] },
    f.opts,
  );
  writeFileSync(storePath, "{not-valid-json", "utf8");

  assert.throws(
    () => listSpecialistTeams(f.scope, {}, f.opts),
    { code: SPECIALIST_TEAM_ERROR_CODES.CORRUPT },
  );
  assert.equal(readFileSync(storePath, "utf8"), "{not-valid-json", "corrupt file not silently overwritten");
});

test("concurrent completions across two specialist teams preserve both closures and zero lost updates", async (t) => {
  const f = makeDisposableFixture(t);
  const [a, b] = await Promise.all([
    dispatchSpecialistTeam(
      f.scope,
      {
        name: "Parallel Team A",
        dispatchKey: "par-a",
        members: [
          { role: "implementer", profile: "Implement" },
          { role: "reviewer", profile: "Review" },
        ],
      },
      f.opts,
    ),
    dispatchSpecialistTeam(
      f.scope,
      {
        name: "Parallel Team B",
        dispatchKey: "par-b",
        members: [
          { role: "implementer", profile: "Implement" },
          { role: "reviewer", profile: "Review" },
        ],
      },
      f.opts,
    ),
  ]);

  const outcomes = await Promise.all([
    recordSpecialistMemberOutcome(f.scope, a.team.id, a.team.members[0].agentId, { status: "done", sha: "1111111" }, f.opts),
    recordSpecialistMemberOutcome(f.scope, b.team.id, b.team.members[0].agentId, { status: "done", sha: "2222222" }, f.opts),
    recordSpecialistMemberOutcome(f.scope, a.team.id, a.team.members[1].agentId, { status: "done", sha: "1111111" }, f.opts),
    recordSpecialistMemberOutcome(f.scope, b.team.id, b.team.members[1].agentId, { status: "done", sha: "2222222" }, f.opts),
  ]);

  assert.equal(outcomes.filter((r) => r.autoClosed).length, 2, "each team auto-closes exactly once");
  assert.equal(f.openWorkers().length, 0);
  assert.equal(listSpecialistTeams(f.scope, { open: true }, f.opts).length, 0);
  assert.equal(listSpecialistTeams(f.scope, { open: false }, f.opts).length, 2);
  assert.equal(f.readTeamsRaw(), f.initialRegistryRaw, "zero persistent lanes created");
});

test("zero manual lane setup + no lane-at-a-time conversion: project-only scope opens/closes temporary teams, avoids registry persistence, and preserves legacy lane work", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-specialist-nolane-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));

  // 1. Project with NO lanes configured at all (zero manual lane setup) and no teams.json writes.
  const bareHome = mkdtempSync(join(tmpdir(), "vs-specialist-bare-"));
  t.after(() => rmSync(bareHome, { recursive: true, force: true }));
  const bareTeamsFile = join(bareHome, "teams.json");
  const bareRaw = JSON.stringify({ teams: [{ id: "solo", controller: "one-chat", lanes: [] }] }, null, 2) + "\n";
  writeFileSync(bareTeamsFile, bareRaw, "utf8");

  let seq = 0;
  const agents = new Map();
  const spawnWorker = async ({ teamId, laneId, specialistTeamId, role, profile, title, labels }) => {
    const id = `tmp_${++seq}`;
    agents.set(id, { id, title, status: "running", archivedAt: null, labels: { ...labels, team: teamId, lane: laneId, specialistTeam: specialistTeamId, specialistRole: role, profile } });
    return { id, title };
  };
  const archiveAgent = async (id) => {
    const a = agents.get(id);
    if (a && !a.archivedAt) { a.status = "archived"; a.archivedAt = new Date().toISOString(); }
  };

  // Scope passes ONLY { teamId: "solo" } — no manual laneId or lane setup required.
  const bareOpts = { homeDir: bareHome, spawnWorker, archiveAgent };
  const t1 = await dispatchSpecialistTeam(
    { teamId: "solo" },
    { name: "Temp Team 1", members: [{ role: "implementer", profile: "Implement" }] },
    bareOpts,
  );
  const t2 = await dispatchSpecialistTeam(
    { teamId: "solo" },
    { name: "Temp Team 2", members: [{ role: "reviewer", profile: "Review" }] },
    bareOpts,
  );
  assert.equal(readFileSync(bareTeamsFile, "utf8"), bareRaw, "no registry persistence on open");

  await recordSpecialistMemberOutcome({ teamId: "solo" }, t1.team.id, t1.team.members[0].agentId, { status: "done", sha: "aaaa111" }, bareOpts);
  await recordSpecialistMemberOutcome({ teamId: "solo" }, t2.team.id, t2.team.members[0].agentId, { status: "done", sha: "bbbb222" }, bareOpts);

  assert.equal(listSpecialistTeams({ teamId: "solo" }, { open: true }, bareOpts).length, 0);
  assert.equal(listSpecialistTeams({ teamId: "solo" }, { open: false }, bareOpts).length, 2);
  assert.equal([...agents.values()].filter((a) => !a.archivedAt).length, 0);
  assert.equal(readFileSync(bareTeamsFile, "utf8"), bareRaw, "no registry persistence on close; lanes stay []");

  // 2. Project with legacy classic lanes holding old work: no lane-at-a-time conversion, old work preserved.
  const legacyTeamsFile = join(homeDir, "teams.json");
  const legacyRaw = JSON.stringify({
    teams: [{
      id: "studio",
      controller: "one-chat",
      lanes: [
        { id: "legacy-ui", controller: "classic" },
        { id: "legacy-bugs", controller: "classic" },
      ],
    }],
  }, null, 2) + "\n";
  writeFileSync(legacyTeamsFile, legacyRaw, "utf8");

  const oldUi = (await addCommitment(
    { teamId: "studio", laneId: "legacy-ui" },
    { kind: "work", title: "Old UI polish in progress", sourceMsgId: "old-1", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;
  const oldBug = (await addCommitment(
    { teamId: "studio", laneId: "legacy-bugs" },
    { kind: "bug", title: "Old bug held for repro", sourceMsgId: "old-2", sourceIndex: 0 },
    { rootDir: homeDir },
  )).commitment;
  await holdCommitment({ teamId: "studio", laneId: "legacy-bugs" }, oldBug.id, { waitReason: "waiting on trace" }, { rootDir: homeDir });

  // One project chat ({ teamId: "studio" }) dispatches & closes two temporary teams without touching legacy lanes.
  const studioOpts = { homeDir, spawnWorker, archiveAgent };
  const sA = await dispatchSpecialistTeam(
    { teamId: "studio" },
    { name: "Temp Perf Team", members: [{ role: "implementer", profile: "Implement" }] },
    studioOpts,
  );
  const sB = await dispatchSpecialistTeam(
    { teamId: "studio" },
    { name: "Temp Docs Team", members: [{ role: "implementer", profile: "Implement" }] },
    studioOpts,
  );
  await recordSpecialistMemberOutcome({ teamId: "studio" }, sA.team.id, sA.team.members[0].agentId, { status: "done", sha: "cccc333" }, studioOpts);
  await recordSpecialistMemberOutcome({ teamId: "studio" }, sB.team.id, sB.team.members[0].agentId, { status: "done", sha: "dddd444" }, studioOpts);

  assert.equal(readFileSync(legacyTeamsFile, "utf8"), legacyRaw, "legacy lanes untouched: no lane-at-a-time conversion or registry writes");
  assert.equal(listCommitments({ teamId: "studio", laneId: "legacy-ui" }, { open: true }, { rootDir: homeDir })[0]?.id, oldUi.id);
  const keptOldBug = listCommitments({ teamId: "studio", laneId: "legacy-bugs" }, { open: true }, { rootDir: homeDir })[0];
  assert.equal(keptOldBug?.id, oldBug.id);
  assert.equal(keptOldBug?.state, "held");
  assert.equal(listSpecialistTeams({ teamId: "studio" }, { open: true }, studioOpts).length, 0);
  assert.equal(listSpecialistTeams({ teamId: "studio" }, { open: false }, studioOpts).length, 2);
});

test("idea-4731 M4: reviewer FAIL then fresh replacement PASS without respawnOf requires positive work/review evidence and preserves history & unfinished work", async (t) => {
  const f = makeDisposableFixture(t);
  const cmt = (await addCommitment(
    f.scope,
    { kind: "work", title: "Ship auth fix", sourceMsgId: "msg-m4", sourceIndex: 0 },
    f.ledgerOpts,
  )).commitment;

  // 1. Positive case: reviewer FAIL -> implementer rework DONE (stays open) -> fresh reviewer PASS without respawnOf (same work key) -> closes [completed].
  const { team: t1 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Auth Review Team",
      commitmentIds: [cmt.id],
      members: [
        { role: "implementer", profile: "Implement", title: "Auth Imp", job: "auth-impl", unit: "auth-fix" },
        { role: "reviewer", profile: "Review - Codex", title: "Auth Review r1", job: "auth-review", unit: "auth-fix" },
      ],
    },
    f.opts,
  );
  const [imp1, rev1] = t1.members;
  await recordSpecialistMemberOutcome(f.scope, t1.id, imp1.agentId, { status: "done", sha: "1111111" }, f.opts);
  const failRes = await recordSpecialistMemberOutcome(
    f.scope,
    t1.id,
    rev1.agentId,
    { status: "failed", sha: "1111111", verdict: "FAIL 1/0/0", summary: "Missing guard" },
    f.opts,
  );
  assert.equal(failRes.autoClosed, false);
  assert.equal(failRes.team.state, "open");

  // Rework implementer joins and finishes: different role ("implementer" != "reviewer") must NOT clear reviewer failure.
  const rework = await addSpecialistMember(
    f.scope,
    t1.id,
    { role: "implementer", profile: "Implement", title: "Auth Fix r2", job: "auth-review", unit: "auth-fix" },
    f.opts,
  );
  const reworkDone = await recordSpecialistMemberOutcome(
    f.scope,
    t1.id,
    rework.member.agentId,
    { status: "done", sha: "2222222", summary: "Added guard" },
    f.opts,
  );
  assert.equal(reworkDone.autoClosed, false, "implementer done must not clear reviewer FAIL");
  assert.equal(reworkDone.team.state, "open");

  // Unfinished peer work stays running while fresh replacement reviewer passes -> team must stay open until peer finishes.
  const extraWork = await addSpecialistMember(
    f.scope,
    t1.id,
    { role: "tester", profile: "QA", title: "Auth Smoke Test", job: "auth-smoke", unit: "auth-fix" },
    f.opts,
  );
  const rev2 = await addSpecialistMember(
    f.scope,
    t1.id,
    { role: "reviewer", profile: "Review - Gemini", title: "Auth Review r2", job: "auth-review", unit: "auth-fix" },
    f.opts,
  );
  assert.equal(rev2.member.supersedesAgentId, undefined, "no respawnOf/supersedesAgentId");
  assert.equal(rev2.member.priorFailedMemberIds.includes(rev1.memberId), true);

  const rev2Pass = await recordSpecialistMemberOutcome(
    f.scope,
    t1.id,
    rev2.member.agentId,
    { status: "done", sha: "2222222", verdict: "PASS 0/0/0", summary: "Guard verified" },
    f.opts,
  );
  assert.equal(rev2Pass.autoClosed, false, "unfinished peer work keeps team open even after replacement reviewer passes");
  assert.equal(rev2Pass.team.state, "open");

  const smokeDone = await recordSpecialistMemberOutcome(
    f.scope,
    t1.id,
    extraWork.member.agentId,
    { status: "done", sha: "2222222", summary: "Smoke passed" },
    f.opts,
  );
  assert.equal(smokeDone.autoClosed, true, "team auto-closes once replacement reviewer and remaining work complete");
  assert.equal(smokeDone.team.state, "closed");
  assert.equal(smokeDone.team.outcome, "completed");
  const preservedRev1 = smokeDone.team.members.find((m) => m.agentId === rev1.agentId);
  assert.equal(preservedRev1?.status, "failed", "failed reviewer history preserved untouched");
  assert.equal(preservedRev1?.verdict, "FAIL 1/0/0");
  assert.equal(f.agents.get(rev1.agentId)?.archivedAt, null, "failed reviewer not auto-archived");
  assert.ok(f.agents.get(rev2.member.agentId)?.archivedAt, "passing replacement reviewer archived");

  // 2. Negative case: array order alone (generic/different titles, no shared work key) MUST NOT clear failure.
  const { team: t2 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "No Evidence Team",
      members: [{ role: "reviewer", profile: "Review" }],
    },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t2.id, t2.members[0].agentId, { status: "failed", summary: "FAIL" }, f.opts);
  const t2Next = await addSpecialistMember(
    f.scope,
    t2.id,
    { role: "reviewer", profile: "Review" },
    f.opts,
  );
  const t2Done = await recordSpecialistMemberOutcome(f.scope, t2.id, t2Next.member.agentId, { status: "done", summary: "PASS" }, f.opts);
  assert.equal(t2Done.autoClosed, false, "generic default title + array order alone must not clear failure");
  assert.equal(t2Done.team.state, "open");

  // 3. Negative case: conflicting job on same branch MUST NOT clear failure.
  const { team: t3 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Distinct Reviews Team",
      members: [{ role: "reviewer", profile: "Review", title: "Security Review", job: "security-review", branch: "feat-x" }],
    },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t3.id, t3.members[0].agentId, { status: "failed", summary: "FAIL security" }, f.opts);
  const t3Ux = await addSpecialistMember(
    f.scope,
    t3.id,
    { role: "reviewer", profile: "Review", title: "UX Review", job: "ux-review", branch: "feat-x" },
    f.opts,
  );
  const t3UxDone = await recordSpecialistMemberOutcome(f.scope, t3.id, t3Ux.member.agentId, { status: "done", summary: "PASS ux" }, f.opts);
  assert.equal(t3UxDone.autoClosed, false, "different review job on same branch must not clear security failure");
  assert.equal(t3UxDone.team.state, "open");

  // 4. Negative case: parallel peers started BEFORE failure MUST NOT clear failure even with same work key.
  const { team: t4 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Parallel Peers Team",
      members: [
        { role: "reviewer", profile: "Review - Codex", title: "Auth Review", job: "auth-review", unit: "auth-fix" },
        { role: "reviewer", profile: "Review - Gemini", title: "Auth Review", job: "auth-review", unit: "auth-fix" },
      ],
    },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t4.id, t4.members[0].agentId, { status: "failed", summary: "FAIL" }, f.opts);
  const t4PeerDone = await recordSpecialistMemberOutcome(f.scope, t4.id, t4.members[1].agentId, { status: "done", summary: "PASS" }, f.opts);
  assert.equal(t4PeerDone.autoClosed, false, "parallel reviewer started before failure must not clear failure");
  assert.equal(t4PeerDone.team.state, "open");

  // 5. Negative case: cancelled replacement (never passed) MUST NOT clear failure; team settles failed once both final.
  const { team: t5 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Cancelled Replacement Team",
      members: [{ role: "reviewer", profile: "Review", title: "Billing Review", job: "billing-review" }],
    },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t5.id, t5.members[0].agentId, { status: "failed", summary: "FAIL", final: false }, f.opts);
  const t5Rep = await addSpecialistMember(
    f.scope,
    t5.id,
    { role: "reviewer", profile: "Review - Gemini", title: "Billing Review", job: "billing-review" },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t5.id, t5Rep.member.agentId, { status: "cancelled", summary: "cancelled", final: true }, f.opts);
  const t5Final = await recordSpecialistMemberOutcome(f.scope, t5.id, t5.members[0].agentId, { status: "failed", summary: "abandoned", final: true }, f.opts);
  assert.equal(t5Final.autoClosed, true);
  assert.equal(t5Final.team.outcome, "failed", "cancelled replacement must not mask prior reviewer failure");

  // 6. Positive case: matching specific non-generic title (without job/unit/branch) after failure clears failure on PASS.
  const { team: t6 } = await dispatchSpecialistTeam(
    f.scope,
    {
      name: "Specific Title Team",
      members: [{ role: "reviewer", profile: "Review - Codex", title: "Checkout Tax Review" }],
    },
    f.opts,
  );
  await recordSpecialistMemberOutcome(f.scope, t6.id, t6.members[0].agentId, { status: "failed", summary: "FAIL" }, f.opts);
  const t6Rep = await addSpecialistMember(
    f.scope,
    t6.id,
    { role: "reviewer", profile: "Review - Gemini", title: "Checkout Tax Review" },
    f.opts,
  );
  const t6Pass = await recordSpecialistMemberOutcome(f.scope, t6.id, t6Rep.member.agentId, { status: "done", summary: "PASS" }, f.opts);
  assert.equal(t6Pass.autoClosed, true);
  assert.equal(t6Pass.team.outcome, "completed");
});
