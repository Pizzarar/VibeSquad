// One Chat W2-2 rebuild block B: the scheduler-side cases of onechat-w2-2 @161eadc4 (test/onechat-project-controller
// idea-2716 + 065871dc cases, test/onechat-w2-2-r5, test/onechat-w2-2-r6), ported per
// docs/lanes/studio-scheduler/W2_2_REBUILD.md §3 and named by invariant (§4):
// - kept: release scope (I3), scoped reconcile + vacated-slot bound (I8);
// - retargeted: an ambiguous registry is a whole-registry fault, 409 REGISTRY_AMBIGUOUS, grants nothing (I4);
// - rewritten: park never writes teams.json and the op commits once (I1); a legacy scope-less release cancels nothing
//   and surfaces an owner-check (I2/I3).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { laneControllerOf, patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { hasStudioSlotPressure } from "../server/studio-allocator.mjs";
import * as scheduler from "../server/studio-scheduler.mjs";

const base = { nextAction: "n", lastPlayableRef: "version:pv_1", directionRef: "direction:1" };
const site = { id: "site", direction: { polishStopped: true }, lanes: [{ id: "art" }, { id: "web" }, { id: "ui" }] };
const other = { id: "other", lanes: [{ id: "art" }] };

function setup(t, teams = [site, other]) {
  const homeDir = mkdtempSync(join(tmpdir(), "w2-2-sched-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = homeDir;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const file = join(homeDir, "teams.json");
  const writeTeams = rows => writeFileSync(file, JSON.stringify({ teams: rows }, null, 2));
  writeTeams(teams);
  const stateFile = join(homeDir, "studio-scheduler", "state.json");
  const raw = () => readFileSync(stateFile, "utf8");
  const read = () => JSON.parse(raw());
  const edit = fn => { const s = read(); fn(s); writeFileSync(stateFile, JSON.stringify(s)); };
  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const eff = (laneId, teamId = "site") => laneControllerOf(teamId, laneId, JSON.parse(readFileSync(file, "utf8")));
  return { homeDir, file, writeTeams, raw, read, edit, opts, eff };
}

// --- I3 release scope (project-controller idea-2716 cases) ----------------------------------------------------------

async function scopeSetup(t) {
  const ctx = setup(t);
  const { opts } = ctx;
  const proj = { ...base, project: "site", state: "active" };
  const art = await scheduler.createWork({ ...proj, lane: "art", kind: "deliver" }, opts);
  const web = await scheduler.createWork({ ...proj, lane: "web", kind: "explore", writerProvenance: [{ agentId: "web-writer" }] }, opts);
  // art is a one-chat lane (override), web/ui stay classic.
  assert.equal((await patchTeamsRegistryAsync({ op: "setLaneController", teamId: "site", laneId: "art", controller: "one-chat" }, ctx.homeDir)).status, 200);
  const w = (id, labels) => ({ id, status: "running", labels: { role: "worker", ...labels } });
  const agents = [
    w("art-worker", { team: "site", lane: "art", "vs.work-id": art.workId }),
    w("web-writer", { team: "site", lane: "web" }),
    w("web-adhoc", { team: "site", lane: "web" }),
    w("no-lane", { team: "site" }),
    w("lane-mismatch", { team: "site", lane: "web", "vs.work-id": art.workId }),
    w("other-team", { team: "other", lane: "art", "vs.work-id": art.workId }),
    { id: "art-lead", status: "running", labels: { team: "site", lane: "art", role: "lead" } },
  ];
  const released = [];
  opts.backend = { listAgents: async () => agents, cancelAgent: async id => released.push(id), updateAgent: async () => {}, archiveAgent: async () => {} };
  return { ...ctx, art, web, agents, released };
}

test("I3 project hold freezes scope {lanes, workIds} and releases only lane-scoped workers with work provenance", async t => {
  const { opts, art, web, released, eff } = await scopeSetup(t);
  const jobs = [];
  const r = await scheduler.holdHere({ project: "site" }, { ...opts, releaseWorkersFn: job => { jobs.push(job); } });
  assert.equal(r.held, true);
  assert.deepEqual(r.pending, []);
  assert.deepEqual(jobs[0].lanes, ["art", "ui", "web"]);
  assert.deepEqual(jobs[0].workIds.sort(), [art.workId, web.workId].sort());
  assert.equal(jobs[0].workId, null);
  await scheduler.unhold({ project: "site" }, opts);
  await scheduler.holdHere({ project: "site" }, opts);
  assert.deepEqual(released.sort(), ["art-worker", "web-writer"]);
  // Holding the project never touches a lane's controller.
  assert.equal(eff("art"), "one-chat");
  assert.equal(eff("web"), "classic");
});

test("I3 a work-targeted hold leaves classic-lane and lane-mismatched workers running", async t => {
  const { opts, art, released } = await scopeSetup(t);
  await scheduler.holdHere({ workId: art.workId }, opts);
  assert.deepEqual(released, ["art-worker"]);
});

test("I3+I1 project park is honored across controllers, cannot name a lane to dodge the Desk fence, never writes teams.json", async t => {
  const { opts, art, web, released, eff, file } = await scopeSetup(t);
  const registry = readFileSync(file, "utf8");
  const desk = { ...opts, manageSlots: true };
  // One-chat lane named: the Desk fence answers first (409); a classic lane named: refused as a lane on a project op.
  await assert.rejects(scheduler.parkProject({ project: "site", lane: "art" }, desk), { status: 409 });
  await assert.rejects(scheduler.parkProject({ project: "site", lane: "web" }, desk), /project actions cover every lane/);
  await assert.rejects(scheduler.holdHere({ project: "site", lane: "web" }, desk), /project actions cover every lane/);
  assert.equal(scheduler.getWork(art.workId, opts).state, "active");
  assert.deepEqual(released, []);
  const parked = await scheduler.parkProject({ project: "site" }, desk);
  assert.equal(parked.ok, true);
  assert.equal(scheduler.getWork(art.workId, opts).state, "parked");
  assert.equal(scheduler.getWork(web.workId, opts).state, "parked");
  assert.deepEqual(released.sort(), ["art-worker", "web-writer"]);
  assert.equal(eff("art"), "one-chat");
  assert.equal(readFileSync(file, "utf8"), registry, "park never writes teams.json");
});

test("I3 a work-ID hold releases only workers in the work's lane; lane-less needs writer provenance", async t => {
  const { opts, art, web, edit } = await scopeSetup(t);
  edit(s => { s.work[art.workId].writerProvenance = [{ agentId: "lane-less-writer" }, { agentId: "lane-less-writer-other-work" }]; });
  const w = (id, labels) => ({ id, status: "running", labels: { role: "worker", team: "site", ...labels } });
  const agents = [
    w("own", { lane: "art", "vs.work-id": art.workId }),
    w("own-upper", { lane: "ART", "vs.work-id": art.workId }),
    w("sibling", { lane: "web", "vs.work-id": art.workId }),
    w("lane-less", { "vs.work-id": art.workId }),
    w("lane-less-unlabelled", {}),
    w("lane-less-writer", { "vs.work-id": art.workId }),
    // A recorded writer of art that carries web's work id.
    w("lane-less-writer-other-work", { "vs.work-id": web.workId }),
  ];
  const released = [];
  opts.backend = { listAgents: async () => agents, cancelAgent: async id => released.push(id), updateAgent: async () => {}, archiveAgent: async () => {} };
  await scheduler.holdHere({ workId: art.workId }, opts);
  assert.deepEqual(released.sort(), ["lane-less-writer", "own", "own-upper"]);
});

// --- I2/I3 legacy scope-less release (project-controller :266,:283 + r6 MED2, rewritten) -----------------------------

for (const recoverable of [true, false]) {
  test(`I2+I3 a legacy scope-less project release (hold stamp ${recoverable ? "present" : "absent"}) cancels nothing, ` +
    "surfaces one owner-check and does not block the op", async t => {
    const { opts, read, edit, released, art } = await scopeSetup(t);
    const at = "2026-12-01T00:00:00.000Z";
    edit(s => {
      if (recoverable) {
        s.work[art.workId].heldAt = at;
        s.work[art.workId].checkpoints.push({ id: "cp_legacy", ts: at, summary: "hold", actor: "scheduler" });
      }
      s.projects.site = { ...s.projects.site, held: true, ...(recoverable && { heldAt: at }) };
      s.pending.site = { id: "legacy-job", event: "hold", project: "site", posture: "maintain", workId: null, mirror: false, release: true };
    });
    // Any later op on the project drains the legacy job first.
    const r = await scheduler.unhold({ project: "site" }, opts);
    assert.equal(r.ok, true);
    assert.equal(r.held, false, "the unhold committed");
    assert.deepEqual(released, [], "fail closed: no worker cancelled");
    assert.deepEqual(read().pending, {});
    const checks = scheduler.schedulerStatus({ ...opts, project: "site" }).ownerChecks;
    assert.deepEqual(checks.map(c => [c.id, c.project, c.code]), [["legacy-job", "site", "RELEASE_SCOPE_UNKNOWN"]]);
    assert.equal(scheduler.schedulerStatus({ ...opts, project: "other" }).ownerChecks.length, 0);
    assert.equal(typeof scheduler.recoverReleaseScope, "undefined", "no scope archaeology");
  });
}

// --- I8 scoped reconcile (project-controller review MEDIUM1 + 065871dc, r5 MED1) -------------------------------------

test("I8 a project hold reconciles and releases only its own Squad; another Squad's active work is untouched", async t => {
  const { opts, art, edit, released } = await scopeSetup(t);
  const o = await scheduler.createWork({ ...base, project: "other", lane: "art", kind: "deliver", state: "active" }, opts);
  // Studio slots on, and the other Squad's active work is not eligible right now (a pending dependency): a studio-wide
  // reconcile would demote it to queued and release its worker.
  edit(s => { s.slots = []; s.work[o.workId].dependencies = [art.workId]; });
  const agents = await opts.backend.listAgents();
  agents.push({ id: "other-worker", status: "running", labels: { role: "worker", team: "other", lane: "art", "vs.work-id": o.workId } });
  const projects = [];
  await scheduler.holdHere({ project: "site" }, { ...opts, releaseWorkersFn: async job => { projects.push(job.project); } });
  assert.equal(scheduler.getWork(o.workId, opts).state, "active", "the other Squad's work stays active");
  assert.deepEqual(projects, ["site"], "only the held Squad gets a release job");
  await scheduler.unhold({ project: "site" }, opts);
  await scheduler.holdHere({ project: "site" }, opts);
  assert.equal(scheduler.getWork(o.workId, opts).state, "active");
  assert.ok(!released.includes("other-worker"), `released ${JSON.stringify(released)}`);
  assert.deepEqual(scheduler.readSchedulerState(opts).pending, {});
});

async function transferSetup(t, { siteActive }) {
  const ctx = setup(t);
  const { opts } = ctx;
  const deliver = { ...base, kind: "deliver" };
  const s = siteActive ? await scheduler.createWork({ ...deliver, project: "site", lane: "art", state: "active" }, opts) : null;
  const o = await scheduler.createWork({ ...deliver, project: "other", lane: "art", state: "queued" }, opts);
  // One Deliver slot: with site holding it, other's queued work cannot fit until a slot is freed.
  ctx.edit(st => { st.slots = s ? [s.workId] : []; if (siteActive) st.config = { ...st.config, deliverSlots: 1 }; });
  return { ...ctx, site: s, other: o };
}

test("I8 lifecycle ops on an idle Squad with zero occupied slots leave another Squad's queued work byte-identical", async t => {
  const { opts, other: o, read } = await transferSetup(t, { siteActive: false });
  const before = read();
  const fresh = state => state.events.slice(before.events.length);
  await scheduler.holdHere({ project: "site" }, opts);
  const after = read();
  assert.equal(JSON.stringify(after.work[o.workId]), JSON.stringify(before.work[o.workId]));
  assert.deepEqual(after.slots, before.slots);
  assert.deepEqual(after.denied ?? [], before.denied ?? []);
  assert.ok(!fresh(after).some(e => e.project === "other"), JSON.stringify(fresh(after)));
  await scheduler.unhold({ project: "site" }, opts);
  await scheduler.setProjectPosture({ project: "site", posture: "park" }, opts);
  await scheduler.setProjectPosture({ project: "site", posture: "push" }, opts);
  const final = read();
  assert.equal(JSON.stringify(final.work[o.workId]), JSON.stringify(before.work[o.workId]));
  assert.ok(!fresh(final).some(e => e.project === "other"), JSON.stringify(fresh(final)));
});

test("I8 a hold that frees a slot transfers exactly that slot to another Squad's queued work", async t => {
  const { opts, site: s, other: o, read } = await transferSetup(t, { siteActive: true });
  await scheduler.holdHere({ project: "site" }, opts);
  const after = read();
  assert.notEqual(after.work[s.workId].state, "active", "the held Squad vacated its slot");
  assert.equal(after.work[o.workId].state, "active", "the freed Deliver slot goes to the waiting Squad");
  assert.deepEqual(after.slots, [o.workId]);
});

const two = [{ id: "alpha", lanes: [{ id: "a1" }] }, { id: "beta", lanes: [{ id: "b1" }] }];
const deliver = { ...base, kind: "deliver" };

test("I8 holding Alpha's only active item while Alpha refills its slot grants Beta nothing", async t => {
  const { opts, read, edit } = setup(t, two);
  const held = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, opts);
  const refill = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "queued" }, opts);
  const beta = await scheduler.createWork({ ...deliver, project: "beta", lane: "b1", state: "queued" }, opts);
  edit(s => { s.slots = [held.workId]; });
  const before = read();
  await scheduler.holdHere({ workId: held.workId }, opts);
  const after = read();
  assert.deepEqual([held, refill, beta].map(w => after.work[w.workId].state), ["held", "active", "queued"]);
  assert.deepEqual(after.slots, [refill.workId], "Alpha still occupies exactly one slot; Beta none");
  assert.equal(JSON.stringify(after.work[beta.workId]), JSON.stringify(before.work[beta.workId]));
  assert.ok(!after.events.slice(before.events.length).some(e => e.project === "beta"));
});

test("I8 the vacated-slot bound holds whatever the priority order", async t => {
  const { opts, read, edit } = setup(t, two);
  const held = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, opts);
  const beta = await scheduler.createWork({ ...deliver, project: "beta", lane: "b1", state: "queued" }, opts);
  const refill = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "queued" }, opts);
  edit(s => { s.slots = [held.workId]; s.work[beta.workId].createdAt = "2000-01-01T00:00:00.000Z"; });
  await scheduler.holdHere({ workId: held.workId }, opts);
  const after = read();
  assert.deepEqual([held, refill, beta].map(w => after.work[w.workId].state), ["held", "active", "queued"]);
  // With one shared Deliver slot, Beta (first in line) takes the slot Alpha vacated and Alpha's refill cannot fit.
  const tight = setup(t, two);
  const h2 = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, tight.opts);
  const b2 = await scheduler.createWork({ ...deliver, project: "beta", lane: "b1", state: "queued" }, tight.opts);
  const r2 = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "queued" }, tight.opts);
  tight.edit(s => { s.slots = [h2.workId]; s.config = { ...s.config, deliverSlots: 1 }; });
  await scheduler.holdHere({ workId: h2.workId }, tight.opts);
  const t2 = tight.read();
  assert.deepEqual([h2, r2, b2].map(w => t2.work[w.workId].state), ["held", "queued", "active"]);
  assert.deepEqual(t2.slots, [b2.workId]);
});

// --- I4 whole-registry fault (r5 MED2, r6 LOW pressure, retargeted) ---------------------------------------------------

test("I4 a faulted registry refuses every lifecycle op with 409 REGISTRY_AMBIGUOUS and grants nothing", async t => {
  const { opts, read, edit, writeTeams, raw } = setup(t, two);
  const a = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, opts);
  const b = await scheduler.createWork({ ...deliver, project: "beta", lane: "b1", state: "queued" }, opts);
  edit(s => { s.slots = [a.workId]; s.config = { ...s.config, deliverSlots: 1 }; });
  const incumbent = () => read().work[a.workId];
  assert.equal(hasStudioSlotPressure(read(), incumbent(), opts), true, "control: Beta's queued work is pressure");
  // A legacy registry gains a case-colliding `BETA` row after the work exists.
  writeTeams([...two, { id: "BETA", lanes: [] }]);
  const before = raw();
  for (const op of [() => scheduler.holdHere({ project: "beta" }, opts), () => scheduler.holdHere({ workId: a.workId }, opts),
    () => scheduler.parkProject({ project: "alpha" }, opts), () => scheduler.resumeProject({ project: "alpha" }, opts),
    () => scheduler.unhold({ project: "alpha" }, opts)]) {
    await assert.rejects(op(), { status: 409, code: "REGISTRY_AMBIGUOUS" });
    assert.equal(raw(), before, "nothing committed");
  }
  assert.equal(hasStudioSlotPressure(read(), incumbent(), opts), false, "a faulted registry is never pressure");
  // Allocation is a write entry too: refused at the same boundary, so nothing can be granted.
  await assert.rejects(scheduler.allocateSlots({}, opts), { status: 409, code: "REGISTRY_AMBIGUOUS" });
  const after = read();
  assert.equal(after.work[b.workId].state, "queued", "nothing granted");
  assert.equal(after.work[a.workId].state, "active", "the incumbent keeps running");
});

// --- I1 park commits once, never writes teams.json (r5 MED3, r6 MED1, rewritten) --------------------------------------

test("I1 park/posture/resume commit once in state.json and never write teams.json, even on an invalid registry", async t => {
  const badBeta = { id: "beta", lanes: [], direction: { priority: "sideways" } };
  const { opts, read, edit, file } = setup(t, [{ id: "alpha", lanes: [{ id: "a1" }] }, badBeta]);
  const a = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, opts);
  edit(s => { s.slots = [a.workId]; });
  const registry = readFileSync(file, "utf8");
  const mtime = statSync(file).mtimeMs;
  const calls = [];
  const spy = { ...opts, releaseWorkersFn: async job => { calls.push(job.event); } };
  const parked = await scheduler.parkProject({ project: "alpha" }, spy);
  assert.deepEqual([parked.ok, parked.posture, parked.pending], [true, "park", []]);
  assert.equal(read().work[a.workId].state, "parked");
  assert.equal(read().projects.alpha.posture, "park");
  assert.deepEqual(calls, ["park"], "the release ran once");
  await scheduler.setProjectPosture({ project: "alpha", posture: "push" }, spy);
  await scheduler.parkProject({ project: "alpha" }, spy);
  await scheduler.resumeProject({ project: "alpha" }, spy);
  assert.equal(read().projects.alpha.posture, "maintain");
  assert.deepEqual(read().pending, {});
  assert.equal(readFileSync(file, "utf8"), registry, "teams.json byte-identical");
  assert.equal(statSync(file).mtimeMs, mtime, "teams.json never rewritten");
});

test("I1+I2 a park whose release fails is still committed; the failure is a pending outcome retried by the next op", async t => {
  const { opts, read, edit, file } = setup(t, two);
  const a = await scheduler.createWork({ ...deliver, project: "alpha", lane: "a1", state: "active" }, opts);
  edit(s => { s.slots = [a.workId]; });
  const registry = readFileSync(file, "utf8");
  const parked = await scheduler.parkProject({ project: "alpha" }, { ...opts, releaseWorkersFn: async () => { throw new Error("runner offline"); } });
  assert.equal(parked.ok, true);
  assert.deepEqual(parked.pending.map(o => [o.effect, o.status, o.error.message]), [["release", "failed", "runner offline"]]);
  assert.equal(read().work[a.workId].state, "parked");
  assert.equal(read().pending.alpha.release, true);
  const calls = [];
  const resumed = await scheduler.resumeProject({ project: "alpha" }, { ...opts, releaseWorkersFn: async job => { calls.push(job.event); } });
  assert.equal(resumed.ok, true);
  assert.deepEqual(calls, ["park"], "the next op retried the park's release once, before committing");
  assert.deepEqual(read().pending, {});
  assert.equal(readFileSync(file, "utf8"), registry);
});

test("I1 a project with no registry row still parks (state only)", async t => {
  const { opts, read } = setup(t, [{ id: "beta", lanes: [] }]);
  const a = await scheduler.createWork({ ...deliver, project: "gamma", lane: "g1", state: "queued" }, opts);
  await scheduler.parkProject({ project: "gamma" }, opts);
  assert.equal(read().projects.gamma.posture, "park");
  assert.equal(read().work[a.workId].state, "queued");
});
