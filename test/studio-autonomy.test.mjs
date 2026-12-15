import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTONOMY_LIVE, allocateSlots, checkStudioSpawnGate, setStudioCaps } from "../server/studio-allocator.mjs";
import { checkpointWork, createWork, holdHere, readSchedulerState, setProjectPosture } from "../server/studio-scheduler.mjs";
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

async function authorize(opts) {
  const owner = { kind: "owner", id: "owner" };
  for (const promise of [
    { kind: "deliver", direction: "ship", accountableLead: lane, acceptanceScene: "preview", completionCondition: "approved" },
    { kind: "explore", curiosity: "palette", experiment: "compare two swatches" },
  ]) {
    const id = promise.kind;
    await upsertProposal(project, lane, { title: id, id, promise: { ...promise, spendingLimit: { maxUsd: 2 } } },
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
    assert.equal(gate(opts, { callerIsHub: true, callerRole: "lead" }).code, "INERT_THINKING_SPACE");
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

test("health permits recorded maintenance and validated deadlines, including a promise deadline", async () => {
  for (const extra of [{ maintenance: true }, { deadlineAt: now }, { promiseRef: "proposal:repair" }]) {
    const opts = setup("health");
    opts.authorizePromiseFn = () => ({ authorized: true, revision: 1, kind: "deliver", deadlineAt: now });
    const { workId } = await createWork({ project, lane, kind: "deliver", ...extra }, opts);
    assert.equal((await allocateSlots(opts)).slots[0].workId, workId);
    assert.equal(gate(opts, { workId }).allowed, true);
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
    ["PROJECT_PAUSED", opts => setMode(opts, "build", {}, { folder: "Backlog" })],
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

test("missing target team still applies the caller project's direction before role routing", t => {
  const opts = setup("leave");
  const previous = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = join(opts.homeDir, "teams.json");
  t.after(() => {
    if (previous === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = previous;
  });
  assert.throws(() => roleSpawnProfile("Implement", { callerTeam: project, lane }),
    { code: "AUTONOMY_LEAVE", spawnRefused: true });
  assert.equal(gate(opts, { profile: "Research" }).code, "AUTONOMY_LEAVE");
  assert.equal(gate(opts, { team: "other", callerTeam: project }).allowed, true);
});

test("idle kick applies maintenance metadata only to the selected item", async () => {
  const opts = setup("health");
  const k = idle(opts, lane, () => [{ text: "feature" }, { text: "repair", maintenance: true }]);
  assert.deepEqual(await k.tick(), [{ lane, item: "repair", action: "kick" }]);
  assert.equal(gate(opts).code, "AUTONOMY_HEALTH_ONLY");
});
