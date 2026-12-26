import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../server/file-lock.mjs";
import { createWork, getWork, holdHere, checkpointWork, readSchedulerState, retireWork, setProjectPosture } from "../server/studio-scheduler.mjs";
import { markWorkBlocked, unblockWork, markExploreEvidenceReady, recordOwnerReaction, recordWorkSpend,
  checkStudioSpawnGate, allocateSlots, setStudioCaps, studioSlots } from "../server/studio-allocator.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";

const now = "2026-12-14T00:00:00.000Z";
function setup() {
  const homeDir = mkdtempSync(join(tmpdir(), "studio-slots-"));
  return { homeDir, rootDir: homeDir, baseDir: homeDir, now, appendLog() {} };
}
const create = (opts, project, extra = {}) => createWork({ project, lane: "art", kind: "deliver", ...extra }, opts);
const gate = (opts, team, extra = {}) => checkStudioSpawnGate({ ...opts, role: "worker", team, lane: "ART", ...extra });
const ids = opts => studioSlots(opts).slots.map(w => w.workId);
const stateFile = opts => join(opts.homeDir, "studio-scheduler", "state.json");

test("five projects share three Deliver and two Explore slots, with paired experiments", async () => {
  const opts = setup();
  const queued = {};
  for (const project of ["A", "a", "B", "C", "D", "E"]) queued[project] = await create(opts, project);
  for (const project of ["A", "A", "D"]) await create(opts, project, { kind: "explore" });
  const { slots } = await allocateSlots(opts);
  assert.deepEqual(slots.map(w => w.project), ["A", "B", "C", "A", "A"]);
  // idea-3135: a plain dispatch needs no slot; naming the queued work still does.
  assert.equal(gate(opts, "D").allowed, true);
  assert.equal(gate(opts, "D").workId, undefined);
  assert.equal(gate(opts, "D", { workId: queued.D.workId }).code, "NO_STUDIO_SLOT");
  assert.equal(gate(opts, "a", { kind: "deliver" }).workId, slots[0].workId);
  assert.equal(gate(opts, "a", { kind: "explore" }).code, "WORK_ID_REQUIRED");
  assert.equal(gate(opts, "A", { workId: slots[4].workId }).allowed, true);
  assert.equal(gate(opts, "b", { workId: slots[4].workId }).allowed, false);
  assert.equal(gate(opts, "B", { promiseRef: "proposal:foo" }).allowed, false);
  await assert.rejects(setStudioCaps({ deliverSlots: 2 }, opts), /below active/);
  await assert.rejects(create(opts, "D", { state: "active" }), /exhausted/);
});

test("a new Push waits for the active item's own checkpoint and preserves position", async () => {
  const opts = setup();
  await setStudioCaps({ deliverSlots: 1 }, opts);
  const a = await create(opts, "a", { nextAction: "verify" });
  await checkpointWork(a.workId, { summary: "old" }, opts);
  const b = await create(opts, "b");
  await setProjectPosture({ project: "B", posture: "push" }, opts);
  await allocateSlots(opts);
  assert.deepEqual(ids(opts), [a.workId]);
  const old = await checkpointWork(a.workId, { summary: "saved" }, opts);
  assert.equal(old.state, "queued");
  assert.equal(old.displacedBy, b.workId);
  assert.deepEqual(ids(opts), [b.workId]);
  assert.equal(gate(opts, "A", { workId: a.workId }).allowed, false);
  assert.equal(gate(opts, "A").allowed, true); // idea-3135: plain dispatch, no slot needed
  assert.equal(old.nextAction, "verify");
  assert.deepEqual(studioSlots(opts).displacements[0].checkpoint, old.checkpoints.at(-1));
});

test("authorized Maintain deadlines displace Push only at risk, with bounded tagged audit", async () => {
  for (const [deadlineAt, pushDeadline] of [["2026-12-14T02:00:00Z"], ["2026-12-14T07:00:00Z", "2026-12-14T09:00:00Z"]]) {
    const opts = setup();
    opts.authorizePromiseFn = () => ({ authorized: true, revision: 2, deadlineAt, kind: "deliver" });
    await setStudioCaps({ deliverSlots: 1 }, opts);
    await setProjectPosture({ project: "a", posture: "push" }, opts);
    const a = await create(opts, "a", { deadlineAt: pushDeadline });
    const b = await create(opts, "b", { promiseRef: "proposal:p" });
    assert.deepEqual(ids(opts), [a.workId]);
    const old = await checkpointWork(a.workId, { nextAction: "resume" }, opts);
    assert.equal(old.displacedBy, b.workId);
    assert.equal(old.displacedAt, now);
    const state = readSchedulerState(opts);
    assert.equal(state.displacements[0].nextAction, "resume");
    assert.ok(state.events.some(e => e.event === "displaced" && e.text.endsWith("promise=- kind=deliver work=" + a.workId)));
    assert.deepEqual(ids(opts), [b.workId]);
  }
});

test("block transfers immediately past dependent work, replays a failed release outside lock and restores eligibility", async () => {
  const opts = setup();
  await setStudioCaps({ deliverSlots: 1 }, opts);
  const a = await create(opts, "a");
  await create(opts, "b", { dependencies: [a.workId] });
  const c = await create(opts, "c");
  const body = { reason: "waiting", nextAction: "run", directionRef: "dir", lastPlayableRef: "pv", idempotencyKey: "block" };
  let calls = 0;
  opts.releaseWorkersFn = async job => {
    await withFileLock(stateFile(opts), () => {}, { timeoutMs: 0 });
    assert.equal(job.workId, a.workId);
    assert.deepEqual(ids(opts), [c.workId]);
    if (!calls++) throw Error("retry");
  };
  // I2: the block commits; the failed release stays pending (never a throw) and the replay retries it.
  assert.equal((await markWorkBlocked(a.workId, body, opts)).state, "blocked");
  assert.equal(readSchedulerState(opts).pending.a.release, true);
  const blocked = await markWorkBlocked(a.workId, body, opts);
  assert.equal(blocked.checkpoints.length, 1);
  assert.equal(blocked.checkpoints[0].lastPlayableRef, "pv");
  assert.equal(calls, 2);
  assert.deepEqual(readSchedulerState(opts).pending, {});
  await assert.rejects(unblockWork(a.workId, body, opts), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal((await unblockWork(a.workId, { reason: "fixed" }, opts)).state, "queued");
  delete opts.releaseWorkersFn;
  await markWorkBlocked(c.workId, opts);
  assert.deepEqual(ids(opts), [a.workId]);
});

test("Explore evidence releases before reaction, keeps evidence immutable and frees the slot", async () => {
  const opts = setup();
  await setStudioCaps({ exploreSlots: 1 }, opts);
  const a = await create(opts, "a", { kind: "explore" });
  const b = await create(opts, "b", { kind: "explore" });
  const released = [];
  const body = { summary: "proof", evidenceRefs: ["evidence:evd_123456"] };
  const stopped = await markExploreEvidenceReady(a.workId, { ...opts, ...body, releaseWorkersFn: job => released.push(job.workId) });
  assert.deepEqual(released, [a.workId]);
  assert.deepEqual(ids(opts), [b.workId]);
  assert.equal(stopped.ownerReaction, null);
  assert.equal(stopped.state, "evidence-ready");
  assert.deepEqual(stopped.exploreOutcome, { ...body, recordedAt: now, stopReason: "evidence-ready" });
  const reacted = await recordOwnerReaction(a.workId, { reaction: "keep", note: "good" }, opts);
  assert.equal(reacted.ownerReaction.reaction, "keep");
  assert.deepEqual(reacted.exploreOutcome, stopped.exploreOutcome);
});

test("real proposal artifact authorization, stale revision on spawn and allocation", async () => {
  const opts = setup();
  const owner = { kind: "owner", id: "owner-1" };
  const promise = { kind: "deliver", direction: "ship", accountableLead: "art",
    acceptanceScene: "preview", completionCondition: "approved", spendingLimit: { maxUsd: 2 } };
  const edit = title => upsertProposal("a", "art", { title, id: "p", promise }, owner, opts.rootDir, opts.baseDir);
  await edit("first");
  const a = await create(opts, "a", { promiseRef: "proposal:p" });
  assert.equal((await allocateSlots(opts)).denied[0].code, "PROMISE_NOT_AUTHORIZED");
  await authorizeProposalBuild("a", "art", { proposalId: "p", revision: 1 }, owner, opts.rootDir, opts.baseDir);
  assert.deepEqual((await allocateSlots(opts)).slots.map(w => w.workId), [a.workId]);
  assert.equal(gate(opts, "A", { promiseRef: "proposal:p" }).workId, a.workId);
  await edit("second");
  assert.equal(gate(opts, "A", { promiseRef: "proposal:p" }).code, "PROMISE_STALE");
  assert.equal(gate(opts, "A", { workId: a.workId }).code, "PROMISE_STALE");
  // idea-3135 H1: a plain dispatch never inherits the stale promise work.
  assert.equal(gate(opts, "A").allowed, true);
  assert.equal(gate(opts, "A").workId, undefined);
  assert.equal((await allocateSlots(opts)).denied[0].code, "PROMISE_STALE");
  assert.deepEqual(ids(opts), []);
  assert.equal((await allocateSlots(opts)).denied[0].code, "PROMISE_STALE");
  await authorizeProposalBuild("a", "art", { proposalId: "p", revision: 2 }, owner, opts.rootDir, opts.baseDir);
  assert.equal((await allocateSlots(opts)).slots[0].authRevision, 2);
  assert.equal((await recordWorkSpend(a.workId, { usd: 2 }, opts)).state, "held");
});

test("live Explore promise enforces kind, deadline priority and token limit", async () => {
  const opts = setup();
  const owner = { kind: "owner", id: "owner-1" };
  const promise = { kind: "explore", curiosity: "palette", experiment: "compare two swatches",
    deadlineAt: "2026-12-14T01:00:00Z", spendingLimit: { maxTokens: 10 } };
  await upsertProposal("a", "art", { title: "color", id: "p", promise }, owner, opts.rootDir, opts.baseDir);
  await authorizeProposalBuild("a", "art", { proposalId: "p", revision: 1 }, owner, opts.rootDir, opts.baseDir);
  await setStudioCaps({ exploreSlots: 1 }, opts);
  await setProjectPosture({ project: "b", posture: "push" }, opts);
  const push = await create(opts, "b", { kind: "explore" });
  const trial = await create(opts, "a", { kind: "explore", promiseRef: "proposal:p" });
  const wrong = await create(opts, "a", { promiseRef: "proposal:p" });
  assert.deepEqual((await allocateSlots(opts)).denied, [{ workId: wrong.workId, code: "PROMISE_NOT_AUTHORIZED" }]);
  assert.deepEqual(ids(opts), [push.workId]);
  await checkpointWork(push.workId, {}, opts);
  assert.deepEqual(ids(opts), [trial.workId]);
  assert.equal(gate(opts, "a", { workId: trial.workId }).allowed, true);
  const stopped = await recordWorkSpend(trial.workId, { tokens: 10 }, opts);
  assert.equal(stopped.state, "evidence-ready");
  assert.equal(stopped.stopReason, "spend-cap");
  assert.deepEqual(ids(opts), [push.workId]);
});

test("work and promise limits apply independently, with canonical spend replay", async () => {
  const opts = setup();
  opts.authorizePromiseFn = () => ({ authorized: true, revision: 1, kind: "explore", spendingLimit: { maxTokens: 10 } });
  const a = await create(opts, "a", { promiseRef: "proposal:p", kind: "explore", spendingLimit: { maxUsd: 5 } });
  await create(opts, "b", { promiseRef: "proposal:p" });
  assert.equal((await allocateSlots(opts)).denied[0].code, "PROMISE_NOT_AUTHORIZED");
  await recordWorkSpend(a.workId, { tokens: 9, usd: 2, idempotencyKey: "cost" }, opts);
  await recordWorkSpend(a.workId, { idempotencyKey: "cost", usd: 2, tokens: 9 }, opts);
  await assert.rejects(recordWorkSpend(a.workId, { idempotencyKey: "cost", usd: 3 }, opts), { status: 409 });
  assert.equal(getWork(a.workId, opts).spend.tokens, 9);
  const w = await recordWorkSpend(a.workId, { tokens: 1 }, opts);
  assert.equal(w.state, "evidence-ready");
  assert.equal(w.exploreOutcome.stopReason, "spend-cap");
  assert.equal(w.ownerReaction, null);
  assert.deepEqual(ids(opts), []);
});

test("cap denies role routing and idle kick, allows ideas and utility, corrupt state fails closed", async () => {
  const opts = setup();
  const a = await create(opts, "a");
  await create(opts, "b", { kind: "explore" });
  await setStudioCaps({ spendCapUsd: 1 }, opts);
  let clock = Date.now();
  const sent = [];
  const kick = createIdleLaneKick({
    baseHome: opts.homeDir, rootDir: opts.rootDir, now: () => clock,
    teams: () => [{ id: "b", lanes: [{ id: "b", hub: true }, { id: "art" }] }],
    listAgents: async () => [{ id: "rn-art", status: "idle", labels: { team: "b", lane: "art", role: "lead" } }],
    openNeedsYou: () => false, openWork: () => ["build"], armedOwners: async () => new Set(),
    log() {}, send: async id => sent.push(id),
  });
  await kick.tick();
  clock += 660000;
  await recordWorkSpend(a.workId, { usd: 1 }, opts);
  assert.throws(() => roleSpawnProfile("Implement", { ...opts, team: "A", lane: "art" }), { code: "SPEND_CAP", spawnRefused: true });
  await kick.tick();
  assert.deepEqual(sent, []);
  assert.equal(gate(opts, "A", { kind: "idea" }).allowed, true);
  assert.equal(gate(opts, "A", { role: "brainstorm" }).allowed, true);
  assert.equal(gate(opts, "A", { role: "utility" }).allowed, true);
  writeFileSync(stateFile(opts), "{");
  assert.equal(gate(opts, "A").code, "STUDIO_STATE_INVALID");
  assert.equal(gate(opts, "A", { kind: "idea" }).allowed, true);
});

test("environment overrides, a distant deadline and per-project cap changes", async t => {
  const opts = setup();
  const vars = { VS_STUDIO_DELIVER_SLOTS: "1", VS_STUDIO_EXPLORE_SLOTS: "0",
    VS_STUDIO_PROJECT_SPEND_CAP_USD: "12", VS_STUDIO_SPEND_CAP_USD: "20", VS_STUDIO_MAX_DELIVER_PER_PROJECT: "2" };
  t.after(() => { for (const key of Object.keys(vars)) delete process.env[key]; });
  Object.assign(process.env, vars);
  await setStudioCaps({ deliverSlots: 2, exploreSlots: 1 }, opts);
  await setProjectPosture({ project: "push", posture: "push" }, opts);
  const a = await create(opts, "push");
  await create(opts, "maintain", { deadlineAt: "2026-12-14T03:00:00Z" });
  await create(opts, "experiment", { kind: "explore" });
  await checkpointWork(a.workId, {}, opts);
  assert.deepEqual(ids(opts), [a.workId]);
  assert.equal(studioSlots(opts).config.maxDeliverPerProject, 2);
  assert.equal(studioSlots(opts).config.spendCapUsd, 20);
  assert.equal(studioSlots(opts).config.projectSpendCapUsd, 12);
  await setStudioCaps({ project: "PUSH", spendingLimit: { maxMinutes: 2 } }, opts);
  await recordWorkSpend(a.workId, { minutes: 2 }, opts);
  assert.equal(gate(opts, "push").code, "SPEND_CAP");
  assert.equal(studioSlots(opts).slots[0].project, "maintain");
  await assert.rejects(recordWorkSpend(a.workId, { usd: -1 }, opts), /invalid spend/);
});

test("multi-work release retries only unfinished effects, while another project acquires a slot", async () => {
  const opts = setup();
  const a = await create(opts, "a", { kind: "explore" });
  const b = await create(opts, "a", { kind: "explore" });
  const c = await create(opts, "c", { kind: "explore" });
  await allocateSlots(opts);
  const calls = [];
  opts.releaseWorkersFn = async ({ workId }) => {
    calls.push(workId);
    assert.deepEqual(ids(opts), [c.workId]);
    if (calls.length === 2) throw Error("runner offline");
  };
  const caps = { project: "a", spendCapUsd: 0, idempotencyKey: "stop-pair" };
  await setStudioCaps(caps, opts); // commits; the failed second effect stays pending for the replay
  assert.equal(readSchedulerState(opts).pending.a.effects.length, 1);
  await setStudioCaps(caps, opts);
  assert.deepEqual(calls, [a.workId, b.workId, b.workId]);
  assert.deepEqual(readSchedulerState(opts).pending, {});
  await assert.rejects(setStudioCaps({ ...caps, spendCapUsd: 1 }, opts), { code: "IDEMPOTENCY_CONFLICT" });
});

test("a hold and a revoked sibling grant drain both sets of runner RPCs outside the state lock", async () => {
  const opts = setup();
  opts.authorizePromiseFn = () => ({ authorized: true, revision: 1, kind: "explore" });
  const a = await create(opts, "a", { kind: "explore" });
  const b = await create(opts, "a", { kind: "explore", promiseRef: "proposal:trial" });
  await allocateSlots(opts);
  const calls = [];
  const rpc = action => async id => {
    await withFileLock(stateFile(opts), () => {}, { timeoutMs: 0 });
    calls.push(action + id);
  };
  opts.backend = {
    listAgents: async () => [a, b].map((w, id) => ({ id, status: "running",
      labels: { role: "worker", team: "A", lane: "ART", "vs.work-id": w.workId } })),
    cancelAgent: rpc("cancel"), updateAgent: rpc("update"), archiveAgent: rpc("archive"),
  };
  opts.authorizePromiseFn = () => ({ authorized: false });
  await holdHere({ workId: a.workId }, opts);
  assert.deepEqual(calls, ["cancel0", "update0", "archive0", "cancel1", "update1", "archive1"]);
  assert.deepEqual(readSchedulerState(opts).pending, {});
});

test("idea-3145: plain dispatch checks dependency eligibility and pending release before attaching legacy active work", async () => {
  const opts = setup();
  const dep = await create(opts, "a", { lane: "dep" });
  const w = await create(opts, "a", { state: "active", dependencies: [dep.workId] });
  const blocked = gate(opts, "a");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, "DEPENDENCY_PENDING");
  assert.equal(blocked.workId, undefined);

  const roBlocked = gate(opts, "a", { role: "review", profile: "Review" });
  assert.equal(roBlocked.allowed, false);
  assert.equal(roBlocked.code, "DEPENDENCY_PENDING");
  assert.equal(roBlocked.workId, undefined);

  await retireWork(dep.workId, { outcome: "merged", verificationSha: "a".repeat(40) }, opts);
  const allowed = gate(opts, "a");
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.workId, w.workId);

  const state = readSchedulerState(opts);
  state.pending.a = { id: "rel-1", project: "a", release: true, workId: w.workId };
  writeFileSync(stateFile(opts), JSON.stringify(state));
  const pending = gate(opts, "a");
  assert.equal(pending.allowed, false);
  assert.equal(pending.code, "RELEASE_PENDING");
  assert.equal(pending.workId, undefined);
});
