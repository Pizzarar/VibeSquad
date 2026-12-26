import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTONOMY_LIVE, allocateSlots, checkStudioSpawnGate, setStudioCaps } from "../server/studio-allocator.mjs";
import { checkpointWork, createWork, holdHere, readSchedulerState, resumeProject, setProjectPosture } from "../server/studio-scheduler.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { assertStudioSpawn, roleSpawnProfile } from "../server/spawn-route.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";

const project = "studio", lane = "art", now = "2026-12-15T12:00:00Z";
const deliver = { project, lane, kind: "deliver", promiseRef: "proposal:deliver" };
const explore = { project, lane, kind: "explore", promiseRef: "proposal:explore" };
const bug = { project, lane: "repairs", kind: "deliver" };
const registry = { id: project, lanes: [{ id: project, hub: true }, { id: lane }, { id: bug.lane, kind: "bug" }] };
const modes = [
  // mode, Deliver refusal, Explore refusal, bug lane refusal
  [null, null, null, null],
  ["build", null, null, null],
  ["explore", "AUTONOMY_EXPLORE_ONLY", null, "AUTONOMY_EXPLORE_ONLY"],
  ["health", "AUTONOMY_HEALTH_ONLY", "AUTONOMY_HEALTH_ONLY", null],
  ["leave", "AUTONOMY_LEAVE", "AUTONOMY_LEAVE", "AUTONOMY_LEAVE"],
];

function setMode(opts, autonomy, direction = {}, team = {}) {
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify({
    teams: [{ ...registry, ...team, direction: { ...(autonomy && { autonomy }), ...direction } }],
  }));
}

function setup(mode) {
  const homeDir = mkdtempSync(join(tmpdir(), "autonomy-"));
  const opts = { homeDir, rootDir: homeDir, baseDir: homeDir, now, appendLog() {} };
  setMode(opts, mode);
  return opts;
}

async function authorize(opts, deadlineAt) {
  const owner = { kind: "owner", id: "owner" };
  for (const promise of [
    { kind: "deliver", direction: "ship", accountableLead: lane, acceptanceScene: "preview", completionCondition: "approved" },
    { kind: "explore", curiosity: "palette", experiment: "compare two swatches" },
  ]) {
    const id = promise.kind;
    await upsertProposal(project, lane, { title: id, id, promise: { ...promise, deadlineAt, spendingLimit: { maxUsd: 2 } } },
      owner, opts.rootDir, opts.baseDir);
    await authorizeProposalBuild(project, lane, { proposalId: id, revision: 1 }, owner, opts.rootDir, opts.baseDir);
  }
}

const spawn = (opts, extra) => ({ ...opts, team: "STUDIO", lane, role: "worker", profile: "Implement", ...extra });
const gate = (opts, extra) => checkStudioSpawnGate(spawn(opts, extra));

function idle(opts, targetLane, openWork) {
  const sent = [];
  const kick = createIdleLaneKick({
    rootDir: opts.rootDir, baseHome: opts.homeDir, now: () => Date.parse(now), idleMs: 0,
    teams: () => [registry], listAgents: async () => [
      { id: "lead", status: "idle", labels: { role: "lead", team: project, lane: targetLane } },
    ],
    armedOwners: async () => new Set(), openNeedsYou: () => false, openWork,
    log() {}, send: async id => sent.push(id),
  });
  return { ...kick, sent };
}

for (const [mode, d, e, b] of modes) {
  test(`${mode}: unmanaged launch, hub authorization, routing and direct active creation`, async () => {
    const opts = setup(mode);
    await authorize(opts);
    assert.equal(AUTONOMY_LIVE, true);
    assert.equal(gate(opts).code ?? null, d);
    assert.equal(gate(opts, { ...bug }).code ?? null, b);
    for (const [work, code] of [[deliver, d], [explore, e]]) {
      const hub = { callerRole: "lead", callerIsHub: true };
      assert.equal(gate(opts, { ...hub, ...work }).code ?? null, code);
      if (code) {
        assert.throws(() => roleSpawnProfile("Implement", spawn(opts, { ...hub, ...work })), { code, spawnRefused: true });
        await assert.rejects(createWork({ ...work, state: "active" }, opts), { code });
      }
    }
    if (d) {
      assert.throws(() => assertStudioSpawn(spawn(opts, { team: undefined, callerTeam: project, kind: "idea" })), { code: d });
      assert.equal(gate(opts, { kind: "explore", maintenance: true, deadlineAt: now }).code, d);
    }
    for (const role of ["brainstorm", "lead", "buddy"]) assert.equal(gate(opts, { role, profile: role }).allowed, true);
    if (mode !== "leave") assert.equal(gate(opts, { profile: "Research" }).allowed, true);
    // idea-3135: a hub plain dispatch (no promiseRef) gets the same verdict as a lane lead's; only the
    // owner's project direction (explore/health/leave) can refuse it, never INERT_THINKING_SPACE.
    assert.equal(gate(opts, { callerIsHub: true, callerRole: "lead" }).code ?? null, gate(opts).code ?? null);
    assert.equal(gate(opts, { callerIsHub: true, callerRole: "lead" }).code ?? null, d);
  });

  test(`${mode}: slot allocation, managed spawn, and per-item idle kicks`, async () => {
    const opts = setup(mode);
    await authorize(opts);
    const rows = [];
    for (const [work, code] of [[deliver, d], [explore, e], [bug, b]]) {
      rows.push([await createWork(work, opts), code]);
    }
    const { slots, denied } = await setStudioCaps({ maxDeliverPerProject: 2 }, opts);
    assert.equal(slots.length, rows.filter(([, code]) => !code).length);
    for (const [work, code] of rows) {
      assert.equal(denied.find(x => x.workId === work.workId)?.code ?? null, code);
      assert.equal(gate(opts, { workId: work.workId, lane: work.lane }).code ?? null, code);
      const k = idle(opts, work.lane, () => [{ text: work.kind, workId: work.workId }]);
      await k.tick();
      assert.deepEqual(k.sent, code ? [] : ["lead"]);
    }
    assert.equal(JSON.stringify(readSchedulerState(opts)).includes('"autonomy"'), false);
  });

  test(`${mode}: pre-allocation idle kick without a promise`, async () => {
    const opts = setup(mode);
    const k = idle(opts, lane, () => ["ordinary work"]);
    await k.tick();
    assert.deepEqual(k.sent, d ? [] : ["lead"]);
  });
}

test("leave takes effect before the next grant and drains an incumbent only at its checkpoint", async () => {
  const opts = setup("build");
  await authorize(opts);
  const { workId } = await createWork(deliver, opts);
  await allocateSlots(opts);
  setMode(opts, "leave");
  await createWork(explore, opts);
  const snapshot = await allocateSlots(opts);
  assert.deepEqual(snapshot.slots.map(w => w.workId), [workId]);
  assert.equal(snapshot.denied[0].code, "AUTONOMY_LEAVE");
  assert.equal(gate(opts, { workId }).code, "AUTONOMY_LEAVE");
  const paused = await checkpointWork(workId, { summary: "saved" }, opts);
  assert.equal(paused.state, "queued");
  assert.equal(paused.checkpoints.at(-1).summary, "saved");
  assert.deepEqual((await allocateSlots(opts)).slots, []);
  setMode(opts, "build");
  assert.equal((await allocateSlots(opts)).slots.length, 2);
});

test("health permits recorded maintenance and bug work with or without deadlines", async () => {
  for (const work of [{ project, lane, kind: "deliver", maintenance: true }, { ...deliver, maintenance: true }, { ...bug, deadlineAt: now }]) {
    const opts = setup("health");
    await authorize(opts, now);
    const { workId } = await createWork(work, opts);
    assert.equal((await allocateSlots(opts)).slots[0].workId, workId);
    assert.equal(gate(opts, { lane: work.lane, workId }).allowed, true);
  }
});

for (const work of [explore, deliver]) {
  test(`health refuses an authorized ${work.kind} promise with a deadline before and during allocation`, async () => {
    const opts = setup("health");
    await authorize(opts, now);
    assert.equal(gate(opts, { promiseRef: work.promiseRef }).code, "AUTONOMY_HEALTH_ONLY");
    const { workId } = await createWork(work, opts);
    const { slots, denied } = await allocateSlots(opts);
    assert.deepEqual(slots, []);
    assert.deepEqual(denied, [{ workId, code: "AUTONOMY_HEALTH_ONLY" }]);
  });
}

test("health refuses deadline-only work and Explore even on a maintenance lane", async () => {
  for (const work of [{ project, lane, kind: "deliver", deadlineAt: now }, { ...bug, kind: "explore", maintenance: true }]) {
    const opts = setup("health");
    assert.equal(gate(opts, work).code, "AUTONOMY_HEALTH_ONLY");
    const { workId } = await createWork(work, opts);
    assert.deepEqual((await allocateSlots(opts)).denied, [{ workId, code: "AUTONOMY_HEALTH_ONLY" }]);
  }
});

for (const [name, direction, team] of [
  ["Hold", { hold: { at: now, by: "owner" } }],
  ["Park priority", { priority: "park" }],
  // W2-2 R3: a teams.json `posture` is a read-only legacy seed, honored only while state.json has no posture for the
  // project (here: set before the scheduler first writes it). Resume is the only way out of a scheduler park.
  ["Park posture (legacy seed)", {}, { posture: "park" }],
]) {
  test(`unset autonomy respects ${name} for spawns, grants and idle kicks`, async () => {
    const seeded = team?.posture != null;
    const opts = setup(null);
    if (seeded) setMode(opts, null, direction, team);
    const { workId } = await createWork(bug, opts);
    setMode(opts, null, direction, team);
    assert.equal(gate(opts).code, "PROJECT_PAUSED");
    assert.equal(gate(opts, { kind: "idea" }).code, "PROJECT_PAUSED");
    assert.equal(gate(opts, { team: undefined, callerTeam: project }).code, "PROJECT_PAUSED");
    await assert.rejects(createWork({ ...bug, state: "active" }, opts), /project cannot wake/);
    const { slots, denied } = await allocateSlots(opts);
    assert.deepEqual(slots, []);
    assert.deepEqual(denied, [{ workId, code: "PROJECT_PAUSED" }]);

    const k = idle(opts, lane, () => [{ text: "idea", kind: "idea" }]);
    await k.tick();
    assert.deepEqual(k.sent, []);
    setMode(opts, null);
    if (seeded) {
      assert.equal(gate(opts).code, "PROJECT_PAUSED", "the seed is in state.json now; clearing teams.json does not resume");
      await resumeProject({ project }, opts);
    }
    // Legacy ideas still bypass the empty managed slot list once unpaused.
    assert.equal(gate(opts, { kind: "idea" }).allowed, true);
    await k.tick();
    assert.deepEqual(k.sent, ["lead"]);
    assert.equal((await allocateSlots(opts)).slots[0].workId, workId);
  });
}

test("resume grants a slot immediately unless Direction still holds or parks the project", async () => {
  for (const mode of [null, "build"]) {
    for (const [direction, paused] of [
      [{}, false],
      [{ hold: { at: now, by: "owner" } }, true],
      [{ priority: "park" }, true],
    ]) {
      const opts = setup(mode);
      const { workId } = await createWork(bug, opts);
      await allocateSlots(opts);
      await setProjectPosture({ project, posture: "park" }, opts);
      setMode(opts, mode, direction, { posture: "park" });
      await resumeProject({ project }, opts);
      const { slots, denied } = readSchedulerState(opts);
      assert.deepEqual(slots, paused ? [] : [workId]);
      assert.deepEqual(denied, paused ? [{ workId, code: "PROJECT_PAUSED" }] : []);
    }
  }
});

test("build still obeys project and studio caps, Hold here, Park and asleep folders", async () => {
  for (const [code, pause] of [
    ["SPEND_CAP", opts => setStudioCaps({ spendCapUsd: 0 }, opts)],
    ["SPEND_CAP", opts => setStudioCaps({ project, spendCapUsd: 0 }, opts)],
    ["PROJECT_PAUSED", opts => holdHere({ project }, opts)],
    ["PROJECT_PAUSED", opts => setProjectPosture({ project, posture: "park" }, opts)],
    ["PROJECT_PAUSED", opts => setMode(opts, "build", { hold: { at: now, by: "owner" } })],
    ["PROJECT_PAUSED", opts => setMode(opts, "build", { priority: "park" })],
    ["PROJECT_PAUSED", opts => setMode(opts, "build", {}, { folder: "Sleep" })],
  ]) {
    const opts = setup("build");
    await authorize(opts);
    await createWork(deliver, opts);
    await pause(opts);
    assert.equal((await allocateSlots(opts)).denied[0].code, code);
    assert.equal(gate(opts, deliver).code, code);
    const k = idle(opts, lane, () => ["work"]);
    await k.tick();
    assert.deepEqual(k.sent, []);
  }
});

test("idle kick observes live direction within the work cache and selects an authorized TASKS item", async () => {
  const opts = setup("leave");
  await authorize(opts);
  writeFileSync(join(opts.rootDir, "docs", "lanes", lane, "TASKS.json"), JSON.stringify({ units: [
    { id: "D", ...deliver }, { id: "E", ...explore },
  ] }));
  const k = idle(opts, lane);
  assert.deepEqual(await k.tick(), []);
  setMode(opts, "explore");
  assert.deepEqual(await k.tick(), [{ lane, item: "E", action: "kick" }]);
});

test("unregistered work cannot impersonate maintenance or an authorized experiment", async () => {
  const opts = setup("health");
  assert.equal(gate(opts, { lane: "maintenance" }).code, "AUTONOMY_HEALTH_ONLY");
  setMode(opts, "explore");
  assert.equal(gate(opts, { kind: "idea" }).code, "AUTONOMY_EXPLORE_ONLY");
  assert.equal(gate(opts, { promiseRef: "proposal:missing" }).code, "PROMISE_NOT_AUTHORIZED");
  assert.equal(gate(opts, { promiseRef: "invalid" }).code, "PROMISE_NOT_AUTHORIZED");
  const work = await createWork({ project, lane, kind: "explore" }, opts);
  assert.deepEqual((await allocateSlots(opts)).denied, [{ workId: work.workId, code: "AUTONOMY_EXPLORE_ONLY" }]);
  assert.equal(gate(opts, { workId: work.workId }).code, "AUTONOMY_EXPLORE_ONLY");
});

test("leave refuses read-only work and respects the target team's direction", () => {
  const opts = setup("leave");
  assert.equal(gate(opts, { profile: "Research" }).code, "AUTONOMY_LEAVE");
  assert.equal(gate(opts, { profile: "Review" }).code, "AUTONOMY_LEAVE");
  assert.equal(gate(opts, { team: "other", callerTeam: project }).allowed, true);
});

test("health ignores TASKS and inbox maintenance claims until scheduler work confirms them", async () => {
  const opts = setup("health");
  await authorize(opts);
  const claim = { maintenance: true, deadlineAt: now };
  writeFileSync(join(opts.rootDir, "docs", "lanes", lane, "TASKS.json"), JSON.stringify({
    units: [{ id: "D", ...deliver, ...claim }],
  }));
  writeFileSync(join(opts.homeDir, "inbox.json"), JSON.stringify([
    { id: "card", teamId: project, laneId: lane, title: "repair", ...claim },
  ]));
  assert.deepEqual(await idle(opts, lane).tick(), []);
  assert.equal(gate(opts, deliver).code, "AUTONOMY_HEALTH_ONLY");
  assert.equal(gate(opts).code, "AUTONOMY_HEALTH_ONLY");

  const { workId } = await createWork({ ...deliver, maintenance: true }, opts);
  await allocateSlots(opts);
  assert.deepEqual(await idle(opts, lane).tick(), [{ lane, item: "D", action: "kick" }]);
  assert.equal(gate(opts, deliver).workId, workId);
});

test("idea-2609: health ignores maintenance flags on authorization responses and promise objects", async () => {
  for (const extra of [{ maintenance: true }, { promise: { maintenance: true } }]) {
    const opts = setup("health");
    opts.authorizePromiseFn = () => ({ authorized: true, revision: 1, kind: "deliver", ...extra });
    assert.equal(gate(opts, { promiseRef: deliver.promiseRef }).code, "AUTONOMY_HEALTH_ONLY");
    const { workId } = await createWork(deliver, opts);
    const { slots, denied } = await allocateSlots(opts);
    assert.deepEqual(slots, []);
    assert.deepEqual(denied, [{ workId, code: "AUTONOMY_HEALTH_ONLY" }]);
  }
});

test("idea-3145: health plain worker dispatch refuses legacy active explore work on a maintenance lane", async () => {
  const opts = setup("build");
  await createWork({ project, lane: bug.lane, kind: "explore", state: "active" }, opts);
  setMode(opts, "health");
  const res = gate(opts, { lane: bug.lane });
  assert.equal(res.allowed, false);
  assert.equal(res.code, "AUTONOMY_HEALTH_ONLY");
  assert.equal(res.workId, undefined);
});
