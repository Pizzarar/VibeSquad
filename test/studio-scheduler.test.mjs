import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import fs, { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "../server/file-lock.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { getJudgingSession, getVersion, pinJudgingSession, registerVersion, updateReviewPosition } from "../server/playable-versions.mjs";
import * as scheduler from "../server/studio-scheduler.mjs";
import { attestedVerdict, entryVerdict } from "../server/verdict.mjs";
import { createLeadHandoffCoordinator, seedDefaultPack } from "../server/vibesquad-api.mjs";
import { applyReviewVerdictsResponse, emptyReviewVerdictCache } from "../src/shellV2Logic.ts";
import { applyFolderOp } from "../server/teams-file.mjs";
import { startRestartRequestLoop, requestPath, planUnattendedLeadReconstruction, stepRequest, WARM_SESSION_MIN_IDLE_MS } from "../server/restart-request.mjs";

const position = { nextAction: "test", lastPlayableRef: "version:pv_1", directionRef: "direction:1" };
const input = { project: "site", lane: "art", kind: "deliver", state: "active", promiseRef: "proposal:p1",
  authRevision: 2, verificationSha: "abcd1234", dependencies: ["wrk_dep"], ...position,
  writerProvenance: [{ agentId: "a", family: "x", model: "m", branch: "one", sha: "abcd1234" }] };

function setup() {
  const homeDir = mkdtempSync(join(tmpdir(), "studio-"));
  const cfg = { teams: [{ id: "site", lanes: [{ id: "art" }], folder: "Studio" }], folders: [{ name: "Studio", asleep: false }] };
  writeFileSync(join(homeDir, "teams.json"), JSON.stringify(cfg));
  return { homeDir, rootDir: homeDir };
}

test("concurrent creation and checkpoint replay across lead succession and reload", async () => {
  const opts = setup();
  const create = { ...input, idempotencyKey: "init" };
  const [w, replay] = await Promise.all([scheduler.createWork(create, opts), scheduler.createWork(create, opts)]);
  assert.deepEqual(replay, w);
  assert.match(w.workId, /^wrk_[a-z0-9]+_[0-9a-f]{6}$/);
  const update = { summary: "new build", writerProvenance: [{ agentId: "b" }], idempotencyKey: "cp" };
  const saved = await scheduler.checkpointWork(w.workId, update, opts);
  const log = readFileSync(join(opts.homeDir, "logs", "site--art.jsonl"), "utf8");
  assert.equal(log.trim().split("\n").length, 2);
  assert.ok(log.includes(scheduler.formatWorkLogTag(saved)));
  const profilesPath = join(opts.homeDir, "profiles.json");
  seedDefaultPack(profilesPath);
  const oldLead = { id: "rn-old", title: "Art1", status: "idle", cwd: opts.rootDir,
    labels: { team: "site", lane: "art", role: "lead", ord: "1", profile: "Lead" } };
  const coordinator = createLeadHandoffCoordinator({
    rootDir: opts.rootDir, baseHome: opts.homeDir, profilesPath, listAgents: async () => [oldLead],
    createAgent: async spec => ({ ...spec, id: "rn-next" }), setLabels: async () => {}, sendMessage: async () => {},
  });
  const result = await coordinator.spawnSuccessor({ oldLead, trigger: "manual", forceSynthesize: true });
  assert.equal(result.successor.labels["vs.work-id"], w.workId);
  assert.equal(result.successor.labels["vs.warm"], undefined);
  assert.equal(result.successor.labels["vs.idle-min"], undefined);
  for (const text of [readFileSync(result.packetPath, "utf8"), result.prompt]) {
    for (const value of [w.workId, w.promiseRef, '"authRevision":2', w.verificationSha, saved.checkpoints[0].id, ...Object.values(position)]) {
      assert.ok(text.includes(value), value);
    }
  }
  const fresh = await import("../server/studio-scheduler.mjs?restart");
  assert.deepEqual(await fresh.createWork(create, opts), w);
  assert.deepEqual(await fresh.checkpointWork(w.workId, update, opts), saved);
  assert.deepEqual(fresh.listWork(opts), [saved]);
  assert.deepEqual(saved.writerProvenance.map(x => x.agentId), ["a", "b"]);
  assert.equal(saved.checkpoints.length, 1);
});

test("hold, unhold, park and resume preserve position and emit O1/O3 once per operation", async () => {
  const releases = [], logs = [];
  const opts = { ...setup(), appendLog: e => logs.push(e.text), releaseWorkersFn: job => releases.push(job.event) };
  const w = await scheduler.createWork(input, opts);
  assert.equal(scheduler.formatWorkLogTag(w), "promise=p1 kind=deliver work=" + w.workId);
  assert.ok(logs[0].endsWith(scheduler.formatWorkLogTag(w)));
  for (const [event, fn] of Object.entries({ hold: scheduler.holdHere, unhold: scheduler.unhold,
    park: scheduler.parkProject, resume: scheduler.resumeProject })) {
    const params = { project: "site", idempotencyKey: event, posture: "push" };
    const result = await fn(params, opts);
    assert.deepEqual(await fn(params, opts), result);
    assert.equal(scheduler.isWorkWakeBlocked(w, opts), ["hold", "park"].includes(event));
    assert.equal(scheduler.isProjectHeld("site", opts), event === "hold");
    const item = scheduler.getWork(w.workId, opts);
    if (event === "park") assert.equal(item.state, "parked");
    const last = scheduler.readSchedulerState(opts).events.at(-1);
    assert.equal(last.event, event);
    assert.equal(logs.at(-1), 'event=' + event + ' ts=' + last.ts + ' project=site work=' + w.workId + ' promise=p1 kind=deliver');
  }
  assert.deepEqual(releases, ["hold", "park"]);
  const item = scheduler.getWork(w.workId, opts);
  assert.equal(item.state, "queued");
  assert.ok(item.heldAt && item.parkedAt && item.resumedAt);
  assert.equal(item.checkpoints.length, 2);
  for (const cp of [...item.checkpoints, item]) for (const [key, value] of Object.entries(position)) assert.equal(cp[key], value);
  // I1: park/resume never write teams.json; posture lives in state.json only.
  const cfg = JSON.parse(readFileSync(join(opts.homeDir, "teams.json")));
  assert.equal(cfg.teams[0].posture, undefined);
  assert.equal(cfg.teams[0].folder, "Studio");
  assert.equal(scheduler.readSchedulerState(opts).projects.site.posture, "push");
  assert.equal(applyFolderOp({ op: "setTeamPosture", teamId: "site", posture: "park" }, cfg.teams, []).status, 400);
  cfg.folders[0].asleep = true;
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify(cfg));
  assert.equal(scheduler.isWorkWakeBlocked(w, opts), true);
  await assert.rejects(scheduler.createWork(input, opts), /cannot wake/);
});

test("park and resume preserve the live judging cursor, work context and incoming builds", async () => {
  const opts = setup();
  const project = "site";
  const work = await scheduler.createWork(input, opts);
  const register = commit => registerVersion({ project, commit, kind: "ref" }, opts);
  const pinned = await register("1234567");
  await pinJudgingSession(project, pinned.versionId, opts);
  const extra = await register("2345678");
  await updateReviewPosition(project, { contextRefs: ["scene:opening"] }, opts);
  const reviewPosition = { objectRef: "scene:opening", cursor: "frame 12" };
  const park = { project, reviewPosition, extraVersionIds: [extra.versionId], idempotencyKey: "park" };
  await scheduler.parkProject(park, opts);
  const saved = getJudgingSession(project, opts);
  assert.equal(saved.parked.active, true);
  assert.deepEqual(saved.parked.protectedVersionIds, [pinned.versionId, extra.versionId]);
  assert.deepEqual(getVersion(project, extra.versionId, opts).protectedBy, ["session:park"]);
  assert.deepEqual(saved.contextRefs, ["scene:opening", "work:" + work.workId, input.promiseRef]);
  assert.equal(saved.reviewPosition.cursor, reviewPosition.cursor);

  const incoming = await register("3456789");
  await scheduler.resumeProject({ project }, opts);
  await scheduler.parkProject(park, opts); // Replaying the original request must not re-park.
  const resumed = getJudgingSession(project, opts);
  assert.equal(resumed.parked.active, false);
  assert.ok(resumed.parked.resumedAt);
  assert.deepEqual(resumed.parked.protectedVersionIds, []);
  assert.deepEqual(getVersion(project, extra.versionId, opts).protectedBy, []);
  assert.equal(resumed.pinnedVersionId, pinned.versionId);
  assert.deepEqual(resumed.reviewPosition, saved.reviewPosition);
  assert.deepEqual(resumed.contextRefs, saved.contextRefs);
  assert.deepEqual(resumed.incomingVersionIds, [extra.versionId, incoming.versionId]);
});

test("invalid judging input replays its error without blocking a corrected park", async () => {
  const opts = setup();
  const project = "site";
  const work = await scheduler.createWork(input, opts);
  const version = await registerVersion({ project, commit: "abcdef0", kind: "ref" }, opts);
  const bad = { project, extraVersionIds: ["pv_missing"], idempotencyKey: "bad" };
  // I2: the park commits; the bad judging input is an effect outcome (dropped, 400), never a throw, and replays the same.
  for (let i = 0; i < 2; i++) {
    const parked = await scheduler.parkProject(bad, opts);
    assert.equal(parked.ok, true);
    assert.equal(parked.posture, "park");
    assert.deepEqual(parked.pending.map(o => [o.effect, o.status, o.error.code, o.error.status]),
      [["judging", "dropped", "VERSION_NOT_FOUND", 400]]);
  }
  assert.deepEqual(scheduler.readSchedulerState(opts).pending, {});
  await scheduler.parkProject({ project, extraVersionIds: [version.versionId] }, opts);
  const saved = getJudgingSession(project, opts);
  assert.deepEqual(saved.contextRefs, ["work:" + work.workId, input.promiseRef]);
  assert.deepEqual(saved.parked.protectedVersionIds, [version.versionId]);
});

test("work hold releases only its own worker, stays held across project resume, retries failed release", async () => {
  const opts = setup();
  const w = await scheduler.createWork(input, opts);
  const other = await scheduler.createWork({ ...input, kind: "explore" }, opts);
  const calls = [];
  opts.backend = {
    listAgents: async () => ["worker", "lead", "worker"].map((role, id) => ({
      // Dispatched workers carry their lane (studio-scheduler dispatch labels); a lane-less one needs writer provenance.
      id, labels: { team: "site", lane: "art", role, "vs.work-id": id === 2 ? other.workId : w.workId },
    })),
    cancelAgent: async id => calls.push(["cancel", id]),
    updateAgent: async id => calls.push(["update", id]),
    archiveAgent: async id => calls.push(["archive", id]),
  };
  const params = { workId: w.workId, idempotencyKey: "hold" };
  const first = await scheduler.holdHere(params, { ...opts, releaseWorkersFn: () => { throw new Error("offline"); } });
  assert.equal(first.ok, true);
  assert.equal(first.state, "held");
  assert.deepEqual(first.pending.map(o => [o.effect, o.status, o.error.message]), [["release", "failed", "offline"]]);
  await scheduler.createWork({ ...input, project: "separate" }, opts);
  assert.deepEqual(calls, [], "a mutation in another project must not retry the failed release");
  const held = await scheduler.holdHere(params, opts);
  assert.equal(held.checkpoints.length, 1);
  assert.deepEqual(calls, [["cancel", 0], ["update", 0], ["archive", 0]]);
  await scheduler.resumeProject({ project: "site" }, opts);
  assert.equal(scheduler.isWorkWakeBlocked(w, opts), true);
  assert.equal(scheduler.isWorkWakeBlocked(other, opts), false);
  await scheduler.unhold({ workId: w.workId }, opts);
  assert.equal(scheduler.isWorkWakeBlocked(w, opts), false);
});

test("firing requires a pinned, verified active SHA and a matching stamp", () => {
  const at = new Date().toISOString();
  for (const [sha, commit, state] of [["abcd1234", "abcd1234", "done"], ["abcd1234", null, "aborted"],
    [null, "abcd1234", "aborted"], ["ffff1234", "abcd1234", "aborted"]]) {
    const req = { id: "r", team: "site", state: "firing", tip: "master", sync: { ok: true, commit: "abcd1234" }, firedAt: at };
    stepRequest(req, { results: [{ ok: true, startedAt: at }], stamp: { commit },
      workRecords: [{ ...input, verificationSha: sha, workId: "work1" }] });
    assert.equal(req.state, state);
    if (state === "aborted") assert.match(req.abortReason, /verificationSha mismatch.*work1/);
  }
});

test("idea-2684: a work item parked during drain still pins its named restart only", () => {
  const at = new Date().toISOString();
  const parked = { ...input, workId: "parked", state: "parked", verificationSha: "deadbeef" };
  for (const workId of [undefined, parked.workId]) {
    const req = { id: "r", team: input.project, lane: input.lane, state: "firing", tip: input.verificationSha, firedAt: at, workId };
    stepRequest(req, { results: [{ ok: true, startedAt: at }], stamp: { commit: req.tip },
      workRecords: [{ ...input, workId: "active" }, parked] });
    assert.equal(req.state, workId ? "aborted" : "done");
    if (workId) assert.match(req.abortReason, /verificationSha mismatch.*parked=deadbeef/);
  }
});

test("unscoped restarts verify only VibeSquad work and match project and lane case-insensitively", () => {
  const at = new Date().toISOString();
  const verify = (team, workRecords) => {
    const req = { id: "r", team, lane: "ART", state: "firing", tip: "abcd1234", firedAt: at };
    stepRequest(req, { results: [{ ok: true, startedAt: at }], stamp: { commit: req.tip }, workRecords });
    return req.state;
  };
  const other = { ...input, workId: "other", verificationSha: "deadbeef" };
  const local = { ...other, project: "VibeSquad", workId: "local" };
  assert.equal(verify("", [other]), "done");
  assert.equal(verify("", [other, local]), "aborted");
  assert.equal(verify("vibesquad", [local]), "aborted");
  assert.equal(verify("vibesquad", [{ ...local, lane: "other" }]), "done");
});

test("E17 keeps verified sessions warm and releases long-idle leads first under pressure", () => {
  assert.equal(WARM_SESSION_MIN_IDLE_MS, 3_600_000);
  const now = Date.now(), verifiedTip = input.verificationSha;
  const liveSession = { live: true, lastActiveAt: now - WARM_SESSION_MIN_IDLE_MS, verificationSha: verifiedTip };
  const check = (extra, arm, minutes) => {
    const plan = planUnattendedLeadReconstruction(input, { now, verifiedTip, liveSession, ...extra });
    assert.equal(plan.mode, arm === "keep" ? "warm" : "checkpoint");
    assert.equal(plan.labels["vs.warm"], arm);
    assert.equal(plan.labels["vs.idle-min"], minutes);
  };
  check({ now: now + 1 }, "keep", "60");
  check({ slotPressure: true, now: now - 1 }, "keep", "59");
  check({ slotPressure: true }, "60", "60");
  check({ slotPressure: true, warmSessionMinIdleMs: 7_200_000 }, "keep", "60");
  const previous = process.env.VS_WARM_SESSION_MIN_IDLE_MS;
  try {
    process.env.VS_WARM_SESSION_MIN_IDLE_MS = "7200000";
    check({ slotPressure: true }, "keep", "60");
  } finally {
    if (previous == null) delete process.env.VS_WARM_SESSION_MIN_IDLE_MS;
    else process.env.VS_WARM_SESSION_MIN_IDLE_MS = previous;
  }
  check({ slotPressure: true, liveSession: { ...liveSession, lastActiveAt: null } }, "keep");
  for (const extra of [{ liveSession: null }, { verifiedTip: null }, { verifiedTip: "deadbeef" },
    { liveSession: { ...liveSession, live: false } }, { liveSession: { ...liveSession, verificationSha: "deadbeef" } }]) {
    check(extra, "fallback");
    check({ ...extra, slotPressure: true }, "fallback");
  }
});

const waiting = { project: "other", lane: "art", kind: "deliver" };
for (const { name, absent, slots = 1, peer, queued, idle = 60, status = "idle", mismatch, arm = "keep" } of [
  { name: "no scheduler state", absent: true },
  { name: "free slot with a project-capped queue", slots: 2, queued: { ...waiting, project: "site" } },
  { name: "full without a queue" },
  { name: "full but another project would still be capped", slots: 2, peer: "other", queued: waiting },
  { name: "full with a queue for this project", slots: 2, peer: "other", queued: { ...waiting, project: "site" }, arm: "60" },
  { name: "full with a pending dependency", queued: { ...waiting, dependencies: ["wrk_dep"] } },
  { name: "full with an unauthorized promise", queued: { ...waiting, promiseRef: "proposal:missing" } },
  { name: "full with demand in another pool", queued: { ...waiting, kind: "explore" } },
  { name: "full with eligible work just before the idle threshold", queued: waiting, idle: 59 },
  { name: "full with a running lead", queued: waiting, status: "running" },
  { name: "full with eligible work at the idle threshold", queued: waiting, arm: "60" },
  { name: "full with a mismatched session", queued: waiting, mismatch: true, arm: "fallback" },
]) {
  test("production restart loop: " + name, async () => {
    const opts = setup();
    let saved;
    if (!absent) {
      await scheduler.setStudioCaps({ deliverSlots: slots, exploreSlots: 0 }, opts);
      const w = await scheduler.createWork({ ...input, lane: "ART", promiseRef: null, dependencies: [] }, opts);
      saved = await scheduler.checkpointWork(w.workId, { summary: "restore" }, opts);
      if (peer) await scheduler.createWork({ project: peer, lane: "build", kind: "deliver", state: "active" }, opts);
      if (queued) assert.equal((await scheduler.createWork(queued, opts)).state, "queued");
    }
    const before = scheduler.readSchedulerState(opts);
    const now = Date.now(), at = new Date(now).toISOString();
    const lead = { id: "rn-art", status, lastProgressAt: new Date(now - idle * 60_000).toISOString(),
      labels: { team: "site", lane: "art", role: "lead", "vs.work-id": saved?.workId,
        "vs.verification-sha": mismatch ? "deadbeef" : saved?.verificationSha } };
    if (mismatch) lead.labels["vs.idle-min"] = "75";
    const current = { id: "rr-test", tip: input.verificationSha, team: "site", lane: "art", state: "firing",
      firedAt: at, createdAt: at, requestedBy: lead.id };
    writeFileSync(requestPath(opts.homeDir), JSON.stringify({ current }));
    writeFileSync(join(opts.homeDir, "restart-test.json"), JSON.stringify({ ok: true, startedAt: at, finishedAt: at }));
    const sends = [], labels = [], logs = [];
    const loop = await startRestartRequestLoop({
      home: opts.homeDir, now: () => now, teams: () => [{ id: "site", lanes: [{ id: "art" }] }],
      stampOf: () => ({ commit: input.verificationSha }), log: line => logs.push(line),
      runVs: async args => { if (args[0] === "send") sends.push(args[2]); return { ok: true }; },
      backend: {
        listAgents: async () => [lead], rc: { request: async () => ({}) },
        updateAgent: async (id, patch) => labels.push([id, patch.labels]),
      },
    });
    try {
      assert.equal((await loop.tick()).state, "done");
      await loop.tick();
    } finally { loop.stop(); }
    assert.deepEqual(logs, []);
    assert.equal(sends.length, 1);
    const expected = { "vs.work-id": saved?.workId, "vs.warm": arm };
    expected["vs.idle-min"] = arm === "fallback" ? "" : String(idle);
    assert.deepEqual(labels, absent ? [] : [[lead.id, expected]]);
    if (saved) assert.equal(sends[0].includes(saved.checkpoints[0].id), arm !== "keep");
    else assert.doesNotMatch(sends[0], /Resume wrk_/);
    assert.deepEqual(scheduler.readSchedulerState(opts), before);
  });
}

test("idle lane automation waits through work and project holds and park until resume", async () => {
  const opts = setup();
  const { workId } = await scheduler.createWork(input, opts);
  let now = Date.now();
  const sent = [];
  const kick = createIdleLaneKick({
    baseHome: opts.homeDir, rootDir: opts.rootDir, now: () => now,
    teams: () => [{ id: "site", lanes: [{ id: "site", hub: true }, { id: "art" }] }],
    listAgents: async () => [{ id: "rn-art", status: "idle", labels: { team: "site", lane: "art", role: "lead" } }],
    openNeedsYou: () => false, openWork: () => ["build"], armedOwners: async () => new Set(),
    log: () => {}, send: async id => sent.push(id),
  });
  await kick.tick();
  now += 660000;
  await scheduler.holdHere({ workId }, opts);
  await kick.tick();
  await scheduler.unhold({ workId }, opts);
  await scheduler.holdHere({ project: "site" }, opts);
  await kick.tick();
  await scheduler.parkProject({ project: "site" }, opts);
  await scheduler.unhold({ project: "site" }, opts);
  await kick.tick();
  assert.deepEqual(sent, []);
  await scheduler.resumeProject({ project: "site" }, opts);
  await kick.tick();
  assert.deepEqual(sent, ["rn-art"]);
});

test("replay binds keys to the operation and canonical request including nested fields", async () => {
  const opts = setup();
  const create = { ...input, idempotencyKey: "same" };
  const work = await scheduler.createWork(create, opts);
  const reverse = obj => Object.fromEntries(Object.entries(obj).reverse());
  assert.deepEqual(await scheduler.createWork(reverse({ ...create, writerProvenance: create.writerProvenance.map(reverse) }), opts), work);
  const conflict = { status: 409, code: "IDEMPOTENCY_CONFLICT" };
  await assert.rejects(scheduler.createWork({ ...create, lane: "new" }, opts), conflict);
  const params = { project: "site", idempotencyKey: "toggle" };
  await scheduler.holdHere(params, opts);
  await assert.rejects(scheduler.unhold(params, opts), conflict);
  assert.equal(scheduler.isProjectHeld("site", opts), true);
  assert.deepEqual(scheduler.listWork(opts).map(w => w.workId), [work.workId]);
});

test("a failed park retries only the unfinished release", async () => {
  const opts = setup();
  const params = { project: "site", idempotencyKey: "park" };
  const offline = () => { throw new Error("offline"); };
  const first = await scheduler.parkProject(params, { ...opts, releaseWorkersFn: offline });
  assert.equal(first.ok, true);
  assert.deepEqual(first.pending.map(o => [o.effect, o.status]), [["release", "failed"]]);
  assert.equal(scheduler.readSchedulerState(opts).projects.site.posture, "park");
  const { site } = scheduler.readSchedulerState(opts).pending;
  assert.equal(site.mirror, undefined);
  assert.equal(site.release, true);
  const retried = await scheduler.parkProject(params, { ...opts, releaseWorkersFn: () => {} });
  assert.deepEqual(retried.pending, []);
  assert.deepEqual(scheduler.readSchedulerState(opts).pending, {});
});

test("slow release leaves the state lock free and serializes retries only for its project", async () => {
  const opts = setup();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let calls = 0;
  opts.releaseWorkersFn = async () => { calls++; started.resolve(); await finish.promise; };
  const params = { project: "site", idempotencyKey: "pause" };
  const hold = scheduler.holdHere(params, opts);
  await started.promise;
  const replay = scheduler.holdHere(params, opts);
  try {
    await withFileLock(join(opts.homeDir, "studio-scheduler", "state.json"), () => {}, { timeoutMs: 0 });
    assert.equal(scheduler.readSchedulerState(opts).pending.site.release, true);
    await scheduler.createWork({ ...input, project: "other" }, opts);
  } finally {
    finish.resolve();
    assert.deepEqual(await replay, await hold);
  }
  assert.equal(calls, 1);
  assert.deepEqual(scheduler.readSchedulerState(opts).pending, {});
  assert.equal(scheduler.listWork(opts)[0].project, "other");
});

test("wake checks tolerate malformed labels and corrupt state while writes stay strict", async () => {
  const opts = setup();
  await scheduler.createWork(input, opts);
  for (const project of ["bad team!", null, undefined, 7]) {
    assert.equal(scheduler.isWorkWakeBlocked({ project }, opts), false);
  }
  const file = join(opts.homeDir, "studio-scheduler", "state.json");
  writeFileSync(file, "{bad");
  assert.equal(scheduler.isWorkWakeBlocked(input, opts), false);
  assert.deepEqual(scheduler.wakeState(opts), { projects: {}, work: {} });
  await assert.rejects(scheduler.createWork(input, opts), /Unreadable/);
  assert.equal(readFileSync(file, "utf8"), "{bad");
});

test("round 13: schedulerStatus reviewVerdicts returns newest attested entry per reviewer, scoped to Squads, with no message text", () => {
  const opts = setup();
  const cfg = {
    teams: [
      { id: "site", lanes: [{ id: "art" }], folder: "Studio" },
      { id: "other", lanes: [{ id: "core" }], folder: "Other" },
    ],
    folders: [{ name: "Studio", asleep: false }, { name: "Other", asleep: false }],
  };
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify(cfg));
  mkdirSync(join(opts.homeDir, "teams", "site"), { recursive: true });
  mkdirSync(join(opts.homeDir, "teams", "other"), { recursive: true });

  const tip1 = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const tip2 = "2222bbbb3333cccc4444dddd5555eeee6666ffff";
  const secretMsg = "SECRET_BODY_TEXT_SHOULD_NEVER_APPEAR";

  const siteEntries = [
    // Older attested FAIL for rv-a
    { ts: "2026-12-27T10:00:00.000Z", agent: "dg-1", type: "done", text: secretMsg, verdict: { reviewer: "rv-a", line: `FAIL 1/0/0 ${tip1} ${secretMsg}` } },
    // Newer attested PASS for rv-a
    { ts: "2026-12-27T10:05:00.000Z", agent: "dg-1", type: "done", text: secretMsg, verdict: { reviewer: "rv-a", line: `PASS 0/0/0 ${tip1}` } },
    // Out-of-order timestamps: rv-b has newer ts earlier in file, older ts later in file
    { ts: "2026-12-27T10:10:00.000Z", agent: "dg-1", type: "done", text: secretMsg, verdict: { reviewer: "rv-b", line: `FAIL 2/0/0 ${tip2}` } },
    { ts: "2026-12-27T10:02:00.000Z", agent: "dg-1", type: "done", text: secretMsg, verdict: { reviewer: "rv-b", line: `PASS 0/0/0 ${tip2}` } },
    // Unattested done entry whose text looks like a verdict
    { ts: "2026-12-27T10:20:00.000Z", agent: "rv-unattested", type: "done", text: `PASS 0/0/0 ${tip1}` },
    // Non-done entry with a verdict object must be ignored
    { ts: "2026-12-27T10:21:00.000Z", agent: "rv-nondone", type: "note", text: secretMsg, verdict: { reviewer: "rv-nondone", line: `PASS 0/0/0 ${tip1}` } },
  ];
  const otherEntries = [
    { ts: "2026-12-27T10:15:00.000Z", agent: "dg-2", type: "done", text: secretMsg, verdict: { reviewer: "rv-other", line: `PASS 0/0/0 ${tip1}` } },
  ];
  writeFileSync(join(opts.homeDir, "teams", "site", "log.jsonl"), siteEntries.map(e => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(opts.homeDir, "teams", "other", "log.jsonl"), otherEntries.map(e => JSON.stringify(e)).join("\n") + "\n");

  const st = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.ok(st.reviewVerdicts, "expected reviewVerdicts map on schedulerStatus");
  assert.equal(typeof st.reviewVerdictsRev, "string", "expected reviewVerdictsRev on schedulerStatus");
  assert.deepEqual(st.reviewVerdicts["rv-a"], { line: `PASS 0/0/0 ${tip1}`, at: Date.parse("2026-12-27T10:05:00.000Z") });
  assert.deepEqual(st.reviewVerdicts["rv-b"], { line: `FAIL 2/0/0 ${tip2}`, at: Date.parse("2026-12-27T10:10:00.000Z") });
  assert.equal(st.reviewVerdicts["rv-unattested"], undefined, "unattested text must give nothing");
  assert.equal(st.reviewVerdicts["rv-nondone"], undefined, "non-done entry must give nothing");
  assert.equal(st.reviewVerdicts["rv-other"], undefined, "another Squad's entry must not appear");
  assert.equal(JSON.stringify(st.reviewVerdicts).includes(secretMsg), false, "no message text in reviewVerdicts payload");

  // Unscoped status includes both registered Squads when verdictsRev="" is requested.
  const all = scheduler.schedulerStatus({ ...opts, verdictsRev: "" });
  assert.equal(all.reviewVerdicts?.["rv-a"]?.line, `PASS 0/0/0 ${tip1}`);
  assert.equal(all.reviewVerdicts?.["rv-other"]?.line, `PASS 0/0/0 ${tip1}`);

  // Appending a newer verdict updates the cached result.
  const updatedSite = [
    ...siteEntries,
    { ts: "2026-12-27T10:30:00.000Z", agent: "dg-1", type: "done", text: secretMsg, verdict: { reviewer: "rv-a", line: `FAIL 1/0/0 ${tip1}` } },
  ];
  writeFileSync(join(opts.homeDir, "teams", "site", "log.jsonl"), updatedSite.map(e => JSON.stringify(e)).join("\n") + "\n");
  const st2 = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(st2.reviewVerdicts["rv-a"], { line: `FAIL 1/0/0 ${tip1}`, at: Date.parse("2026-12-27T10:30:00.000Z") });
});

test("round 14 M1 / round 17 M2: reviewVerdicts carries optional branch, profile, and unit when present", () => {
  const opts = setup();
  const cfg = {
    teams: [{ id: "site", lanes: [{ id: "art" }], folder: "Studio" }],
    folders: [{ name: "Studio", asleep: false }],
  };
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify(cfg));
  mkdirSync(join(opts.homeDir, "teams", "site"), { recursive: true });
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const entries = [
    {
      ts: "2026-12-27T11:00:00.000Z",
      agent: "dg-1",
      type: "done",
      text: "done",
      verdict: { reviewer: "rv-full", profile: "Review - Gemini", branch: "feat/keep", unit: "  unit-a  ", line: `FAIL 0/1/0 ${tip}` },
    },
    {
      ts: "2026-12-27T11:01:00.000Z",
      agent: "dg-1",
      type: "done",
      text: "done",
      verdict: { reviewer: "rv-ux", profile: "UX Review", branch: "feat/keep", line: `FAIL 0/1/0 ${tip}` },
    },
    {
      ts: "2026-12-27T11:02:00.000Z",
      agent: "dg-1",
      type: "done",
      text: "done",
      verdict: { reviewer: "rv-bare", profile: null, branch: "  ", unit: "   ", line: `PASS 0/0/0 ${tip}` },
    },
  ];
  writeFileSync(join(opts.homeDir, "teams", "site", "log.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
  const st = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(st.reviewVerdicts["rv-full"], {
    line: `FAIL 0/1/0 ${tip}`,
    at: Date.parse("2026-12-27T11:00:00.000Z"),
    branch: "feat/keep",
    profile: "Review - Gemini",
    unit: "unit-a",
  });
  assert.deepEqual(st.reviewVerdicts["rv-ux"], {
    line: `FAIL 0/1/0 ${tip}`,
    at: Date.parse("2026-12-27T11:01:00.000Z"),
    branch: "feat/keep",
    profile: "UX Review",
  });
  assert.deepEqual(st.reviewVerdicts["rv-bare"], {
    line: `PASS 0/0/0 ${tip}`,
    at: Date.parse("2026-12-27T11:02:00.000Z"),
  });
});

test("round 13b / round 17 M1: log cache, append, partial line, truncation, inode replacement, multibyte boundary, failed read, and verdictsRev gating", () => {
  const opts = setup();
  const teamDir = join(opts.homeDir, "teams", "site");
  mkdirSync(teamDir, { recursive: true });
  const logFile = join(teamDir, "log.jsonl");
  const tip1 = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const tip2 = "2222bbbb3333cccc4444dddd5555eeee6666ffff";
  const t1 = Date.parse("2026-12-27T10:00:00.000Z");
  const t2 = Date.parse("2026-12-27T10:05:00.000Z");
  const t3 = Date.parse("2026-12-27T10:10:00.000Z");
  const t4 = Date.parse("2026-12-27T10:15:00.000Z");
  const lineOf = (obj) => JSON.stringify(obj) + "\n";

  const spyReads = (fn, { failOnReadCall = 0 } = {}) => {
    const origOpen = fs.openSync;
    const origRead = fs.readSync;
    let opens = 0;
    let bytes = 0;
    let readCalls = 0;
    fs.openSync = function (...a) {
      if (a[0] === logFile) opens++;
      return origOpen.apply(this, a);
    };
    fs.readSync = function (...a) {
      readCalls++;
      if (failOnReadCall && readCalls === failOnReadCall) throw new Error("simulated EIO");
      const n = origRead.apply(this, a);
      bytes += n;
      return n;
    };
    try {
      return { result: fn(), opens, bytes, readCalls };
    } finally {
      fs.openSync = origOpen;
      fs.readSync = origRead;
    }
  };

  // Build > 64 KB initial file with a multibyte UTF-8 character straddling the 65536-byte chunk boundary.
  const fillerBase = lineOf({ ts: "2026-12-27T09:00:00.000Z", type: "note", text: "a".repeat(200) });
  let initial = lineOf({ ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-1", line: `PASS 0/0/0 ${tip1}` } });
  // Equal-timestamp tie: later line must win.
  initial += lineOf({ ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-tie", line: `FAIL 1/0/0 ${tip1}` } });
  initial += lineOf({ ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-tie", line: `PASS 0/0/0 ${tip1}` } });
  while (Buffer.byteLength(initial) < 65000) initial += fillerBase;
  const prefixLen = Buffer.byteLength(JSON.stringify({ ts: new Date(t2).toISOString(), type: "done", text: "" }));
  // Position a 4-byte emoji ("🚀" = F0 9F 9A 80) right across byte 65536.
  const padBytes = Math.max(0, 65536 - Buffer.byteLength(initial) - (prefixLen - 2) - 2);
  const crossLine = lineOf({
    ts: new Date(t2).toISOString(),
    type: "done",
    text: "x".repeat(padBytes) + "🚀é日本語",
    verdict: { reviewer: "rv-mb", line: `PASS 0/0/0 ${tip2}` },
  });
  // Sanity: confirm a multibyte char is genuinely split across the 65536-byte boundary.
  const crossBuf = Buffer.from(initial + crossLine);
  assert.ok(crossBuf[65535] >= 0x80 && crossBuf[65536] >= 0x80, `expected UTF-8 multibyte byte across 65536 boundary`);
  writeFileSync(logFile, crossBuf);

  // Without verdictsRev (or with non-string values): fields omitted and log is never opened or read.
  for (const bad of [undefined, null, -5, Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
    const r = spyReads(() => scheduler.schedulerStatus({
      ...opts,
      project: "site",
      ...(bad === undefined ? {} : { verdictsRev: bad }),
    }));
    assert.equal(r.result.reviewVerdicts, undefined, `verdictsRev=${String(bad)} must omit reviewVerdicts`);
    assert.equal(r.result.reviewVerdictsRev, undefined, `verdictsRev=${String(bad)} must omit reviewVerdictsRev`);
    assert.equal(r.opens, 0, `verdictsRev=${String(bad)} must not open log`);
    assert.equal(r.bytes, 0, `verdictsRev=${String(bad)} must not read log`);
  }

  // First read with verdictsRev="": full read, multibyte line decoded, equal-ts tie resolved to later line.
  const first = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" }));
  assert.ok(first.bytes >= crossBuf.length, "initial read should read the file");
  assert.equal(typeof first.result.reviewVerdictsRev, "string");
  assert.deepEqual(first.result.reviewVerdicts["rv-1"], { line: `PASS 0/0/0 ${tip1}`, at: t1 });
  assert.deepEqual(first.result.reviewVerdicts["rv-tie"], { line: `PASS 0/0/0 ${tip1}`, at: t1 });
  assert.deepEqual(first.result.reviewVerdicts["rv-mb"], { line: `PASS 0/0/0 ${tip2}`, at: t2 });

  // Unchanged file with matching rev: opened for fstat, zero readSync calls, zero bytes read, no map sent.
  const warm = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: first.result.reviewVerdictsRev }));
  assert.equal(warm.opens, 1);
  assert.equal(warm.readCalls, 0);
  assert.equal(warm.bytes, 0);
  assert.equal(warm.result.reviewVerdicts, undefined);
  assert.equal(warm.result.reviewVerdictsRev, first.result.reviewVerdictsRev);

  // Unknown rev returns full map and current rev.
  const unknownRev = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "stale-rev" });
  assert.equal(unknownRev.reviewVerdictsRev, first.result.reviewVerdictsRev);
  assert.deepEqual(Object.keys(unknownRev.reviewVerdicts).sort(), ["rv-1", "rv-mb", "rv-tie"]);

  // Append a non-verdict line: rev stays identical and no map is sent for matching rev.
  appendFileSync(logFile, lineOf({ ts: new Date(t2 + 1000).toISOString(), type: "note", text: "quiet note" }));
  const nonVerdict = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: first.result.reviewVerdictsRev });
  assert.equal(nonVerdict.reviewVerdicts, undefined);
  assert.equal(nonVerdict.reviewVerdictsRev, first.result.reviewVerdictsRev);

  // Append a verdict line: rescan the changed file and send the new revision and map.
  const appended = lineOf({ ts: new Date(t3).toISOString(), type: "done", verdict: { reviewer: "rv-app", line: `FAIL 2/0/0 ${tip1}` } });
  appendFileSync(logFile, appended);
  const inc = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: first.result.reviewVerdictsRev }));
  assert.equal(inc.bytes, fs.statSync(logFile).size);
  assert.notEqual(inc.result.reviewVerdictsRev, first.result.reviewVerdictsRev);
  assert.deepEqual(inc.result.reviewVerdicts["rv-app"], { line: `FAIL 2/0/0 ${tip1}`, at: t3 });
  assert.deepEqual(inc.result.reviewVerdicts["rv-1"], { line: `PASS 0/0/0 ${tip1}`, at: t1 });

  // Equal-timestamp tie across append boundary: appended line wins.
  const tieAppend = lineOf({ ts: new Date(t3).toISOString(), type: "done", verdict: { reviewer: "rv-app", line: `PASS 0/0/0 ${tip1}` } });
  appendFileSync(logFile, tieAppend);
  const incTie = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: inc.result.reviewVerdictsRev });
  assert.notEqual(incTie.reviewVerdictsRev, inc.result.reviewVerdictsRev);
  assert.deepEqual(incTie.reviewVerdicts["rv-app"], { line: `PASS 0/0/0 ${tip1}`, at: t3 });

  // Failed reads omit both verdict fields. The next read retries the changed file.
  const failAppend = lineOf({ ts: new Date(t4).toISOString(), type: "done", verdict: { reviewer: "rv-after-fail", line: `PASS 0/0/0 ${tip2}` } });
  appendFileSync(logFile, failAppend);
  const failed = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" }), { failOnReadCall: 1 });
  assert.equal("reviewVerdicts" in failed.result, false);
  assert.equal("reviewVerdictsRev" in failed.result, false);
  const retried = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" }));
  assert.equal(retried.bytes, fs.statSync(logFile).size, "retry reads the changed file");
  assert.deepEqual(retried.result.reviewVerdicts["rv-after-fail"], { line: `PASS 0/0/0 ${tip2}`, at: t4 });

  // Partial line (no trailing newline) stays unread until its newline arrives.
  const partFull = JSON.stringify({ ts: new Date(t4 + 1000).toISOString(), type: "done", verdict: { reviewer: "rv-part", line: `PASS 0/0/0 ${tip2}` } });
  const splitAt = Math.floor(partFull.length / 2);
  appendFileSync(logFile, partFull.slice(0, splitAt));
  const part1 = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.equal(part1.reviewVerdicts["rv-part"], undefined, "partial line must not be emitted");
  assert.deepEqual(part1.reviewVerdicts["rv-after-fail"], { line: `PASS 0/0/0 ${tip2}`, at: t4 });
  appendFileSync(logFile, partFull.slice(splitAt) + "\n");
  const part2 = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(part2.reviewVerdicts["rv-part"], { line: `PASS 0/0/0 ${tip2}`, at: t4 + 1000 });

  // Truncation (size < offset) triggers full rebuild and removes old verdicts.
  const truncLine = lineOf({ ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-trunc", line: `PASS 0/0/0 ${tip1}` } });
  writeFileSync(logFile, truncLine);
  const truncRes = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: part2.reviewVerdictsRev }));
  assert.equal(truncRes.bytes, Buffer.byteLength(truncLine));
  assert.notEqual(truncRes.result.reviewVerdictsRev, part2.reviewVerdictsRev);
  assert.deepEqual(Object.keys(truncRes.result.reviewVerdicts), ["rv-trunc"]);

  // Truncating to empty log sends empty map with a new rev so client clears removed verdicts.
  writeFileSync(logFile, "");
  const emptyRes = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: truncRes.result.reviewVerdictsRev });
  assert.notEqual(emptyRes.reviewVerdictsRev, truncRes.result.reviewVerdictsRev);
  assert.deepEqual(emptyRes.reviewVerdicts, {});

  // Replacement with a new inode triggers full rebuild even when new file is >= old offset.
  writeFileSync(logFile, truncLine);
  const beforeRot = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  const tmpFile = join(teamDir, "log.jsonl.new");
  const rotContent = fillerBase + lineOf({ ts: new Date(t2).toISOString(), type: "done", verdict: { reviewer: "rv-rot", line: `FAIL 1/0/0 ${tip2}` } });
  assert.ok(Buffer.byteLength(rotContent) >= Buffer.byteLength(truncLine));
  writeFileSync(tmpFile, rotContent);
  renameSync(tmpFile, logFile);
  const rotRes = spyReads(() => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: beforeRot.reviewVerdictsRev }));
  assert.equal(rotRes.bytes, Buffer.byteLength(rotContent));
  assert.deepEqual(Object.keys(rotRes.result.reviewVerdicts), ["rv-rot"]);
});

test("idea-4006: schedulerStatus ignores a FIFO verdict log without blocking", { skip: process.platform === "win32" }, t => {
  const opts = setup();
  const teamDir = join(opts.homeDir, "teams", "site");
  mkdirSync(teamDir, { recursive: true });
  const log = join(teamDir, "log.jsonl");
  const pipe = join(teamDir, "verdict-pipe");
  try {
    execFileSync("mkfifo", [pipe]);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return t.skip("mkfifo is unavailable");
  }
  const schedulerUrl = new URL("../server/studio-scheduler.mjs", import.meta.url).href;
  const code = `
    import assert from "node:assert/strict";
    import { renameSync, symlinkSync, writeFileSync } from "node:fs";
    import { schedulerStatus } from ${JSON.stringify(schedulerUrl)};
    const opts = ${JSON.stringify({ ...opts, project: "site", verdictsRev: "" })};
    const log = ${JSON.stringify(log)};
    const pipe = ${JSON.stringify(pipe)};
    writeFileSync(log, JSON.stringify({ type: "done", verdict: { reviewer: "rv", line: "PASS 0/0/0 abcd1234" } }) + "\\n");
    const warm = schedulerStatus(opts);
    assert.deepEqual(Object.keys(warm.reviewVerdicts), ["rv"]);
    symlinkSync(pipe, log + ".link");
    renameSync(log + ".link", log);
    assert.deepEqual(schedulerStatus({ ...opts, verdictsRev: warm.reviewVerdictsRev }).reviewVerdicts, {});
    renameSync(pipe, log);
    assert.deepEqual(schedulerStatus(opts).reviewVerdicts, {});
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 5000 });
});

test("idea-3992: same-mtime rewrites and replacements drop removed verdicts in a warm tab", () => {
  const opts = setup();
  const teamDir = join(opts.homeDir, "teams", "site");
  mkdirSync(teamDir, { recursive: true });
  const log = join(teamDir, "log.jsonl");
  const stamp = new Date("2026-12-27T10:00:00Z");
  const line = reviewer => JSON.stringify({ type: "done", verdict: { reviewer, line: "PASS 0/0/0 abcd1234" } }) + "\n";
  const read = verdictsRev => scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev });
  const poll = cache => applyReviewVerdictsResponse(cache, "site", read(cache.rev));
  writeFileSync(log, line("rv-a"));
  fs.utimesSync(log, stamp, stamp);
  const initial = poll(emptyReviewVerdictCache("site"));
  const original = fs.statSync(log);
  assert.deepEqual(Object.keys(initial.statusPatch.reviewVerdicts), ["rv-a"]);

  writeFileSync(log, line("rv-b"));
  fs.utimesSync(log, stamp, stamp);
  const rewritten = fs.statSync(log);
  assert.deepEqual([rewritten.ino, rewritten.size, rewritten.mtimeMs], [original.ino, original.size, original.mtimeMs]);
  const sameSize = poll(initial.cache);
  assert.notEqual(sameSize.cache.rev, initial.cache.rev);
  assert.deepEqual(Object.keys(sameSize.statusPatch.reviewVerdicts), ["rv-b"]);

  writeFileSync(log, line("rv-c") + line("rv-d"));
  const grown = poll(sameSize.cache);
  assert.deepEqual(Object.keys(grown.statusPatch.reviewVerdicts), ["rv-c", "rv-d"]);

  writeFileSync(log + ".new", line("rv-e") + line("rv-f"));
  fs.utimesSync(log + ".new", stamp, stamp);
  fs.utimesSync(log, stamp, stamp);
  renameSync(log + ".new", log);
  const replaced = poll(grown.cache);
  assert.deepEqual(Object.keys(replaced.statusPatch.reviewVerdicts), ["rv-e", "rv-f"]);

  fs.unlinkSync(log);
  const removed = poll(replaced.cache);
  assert.deepEqual(removed.statusPatch.reviewVerdicts, {});
  assert.equal(removed.statusPatch.reviewVerdictsStale, false);
});

test("round 15 M2: reviewVerdicts keeps at=ts for paging, emits doneAt when completedAt differs, ranks by completion time", () => {
  const opts = setup();
  mkdirSync(join(opts.homeDir, "teams", "site"), { recursive: true });
  const tip = "4444dddd5555eeee6666ffff7777000088881111";
  const t105 = Date.parse("2026-12-27T18:05:00.000Z");
  const t108 = Date.parse("2026-12-27T18:08:00.000Z");
  const t109 = Date.parse("2026-12-27T18:09:00.000Z");
  const t110 = Date.parse("2026-12-27T18:10:00.000Z");
  const entries = [
    {
      ts: new Date(t108).toISOString(),
      agent: "dg-1",
      type: "done",
      text: "fail 1:08",
      verdict: { reviewer: "rv-fail", profile: "Review", branch: "feat/m2", line: `FAIL 0/1/0 ${tip}` },
    },
    {
      ts: new Date(t110).toISOString(),
      completedAt: new Date(t105).toISOString(),
      agent: "dg-2",
      type: "done",
      text: "late pass",
      verdict: { reviewer: "rv-pass", profile: "Review", branch: "feat/m2", line: `PASS 0/0/0 ${tip}` },
    },
    // Same reviewer: newer verdict at 1:08, then older recovered verdict completed 1:05 appended at 1:10
    {
      ts: new Date(t108).toISOString(),
      agent: "dg-3",
      type: "done",
      text: "newer fail",
      verdict: { reviewer: "rv-same", profile: "Review", branch: "feat/m2", line: `FAIL 1/0/0 ${tip}` },
    },
    {
      ts: new Date(t110).toISOString(),
      completedAt: new Date(t105).toISOString(),
      agent: "dg-4",
      type: "done",
      text: "older recovered pass",
      verdict: { reviewer: "rv-same", profile: "Review", branch: "feat/m2", line: `PASS 0/0/0 ${tip}` },
    },
    // completedAt equals ts: doneAt omitted
    {
      ts: new Date(t108).toISOString(),
      completedAt: new Date(t108).toISOString(),
      agent: "dg-5",
      type: "done",
      text: "same ts",
      verdict: { reviewer: "rv-eq", profile: "Review", branch: "feat/m2", line: `PASS 0/0/0 ${tip}` },
    },
  ];
  writeFileSync(join(opts.homeDir, "teams", "site", "log.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");

  const full = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(full.reviewVerdicts["rv-fail"], {
    line: `FAIL 0/1/0 ${tip}`,
    at: t108,
    branch: "feat/m2",
    profile: "Review",
  });
  assert.deepEqual(full.reviewVerdicts["rv-pass"], {
    line: `PASS 0/0/0 ${tip}`,
    at: t110,
    doneAt: t105,
    branch: "feat/m2",
    profile: "Review",
  });
  assert.deepEqual(full.reviewVerdicts["rv-same"], {
    line: `FAIL 1/0/0 ${tip}`,
    at: t108,
    branch: "feat/m2",
    profile: "Review",
  }, "older recovered line appended after newer verdict must not replace it");
  assert.equal("doneAt" in full.reviewVerdicts["rv-eq"], false, "doneAt omitted when completedAt === ts");

  // Matching rev returns rev only and no map; stale rev returns full map.
  const same = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: full.reviewVerdictsRev });
  assert.equal(same.reviewVerdicts, undefined);
  assert.equal(same.reviewVerdictsRev, full.reviewVerdictsRev);
  const stale = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "stale" });
  assert.equal(stale.reviewVerdictsRev, full.reviewVerdictsRev);
  assert.equal(stale.reviewVerdicts["rv-pass"].doneAt, t105);
});

test("round 18 M1 & fields: attestedVerdict/entryVerdict/schedulerStatus carry assigned_tip, attempt, started_at; EACCES keeps warm or omits cold; multi-Squad unavailable if any fails; ENOENT empty", () => {
  const opts = setup();
  const cfg = JSON.parse(readFileSync(join(opts.homeDir, "teams.json"), "utf8"));
  cfg.teams.push({ id: "app", lanes: [{ id: "core" }], folder: "Studio" });
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify(cfg));
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const tip0 = "0000aaaa2222bbbb3333cccc4444dddd5555eeee";
  const t1 = Date.parse("2026-12-27T10:00:00.000Z");
  const startedIso = "2026-12-27T09:50:00.000Z";
  const siteDir = join(opts.homeDir, "teams", "site");
  const appDir = join(opts.homeDir, "teams", "app");
  mkdirSync(siteDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });

  // Missing file (ENOENT) = real empty map + rev.
  const enoent = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(enoent.reviewVerdicts, {});
  assert.equal(typeof enoent.reviewVerdictsRev, "string");
  assert.ok(enoent.reviewVerdictsRev.length > 0);

  // attestedVerdict + entryVerdict carry assigned_tip, attempt, started_at (and leave existing callers unchanged when absent).
  const att = attestedVerdict({
    worker: {
      id: "rv-fields",
      profile: "Review",
      createdAt: startedIso,
      labels: { profile: "Review", unit: "crane", "vs.review-branch": "feat/r18", "vs.review-tip": tip, "vs.scheduler-attempt": "att-42" },
    },
    workerText: `FAIL 1/0/0 ${tip}`,
  });
  assert.equal(att.unit, "crane");
  assert.equal(att.assigned_tip, tip);
  assert.equal(att.attempt, "att-42");
  assert.equal(att.started_at, startedIso);
  const ev = entryVerdict({ type: "done", verdict: att });
  assert.equal(ev.unit, "crane");
  assert.equal(ev.assignedTip, tip);
  assert.equal(ev.attempt, "att-42");
  assert.equal(ev.startedAt, startedIso);

  // Cold EACCES on app (never cached): omits both reviewVerdicts and reviewVerdictsRev, never throws.
  writeFileSync(join(appDir, "log.jsonl"), JSON.stringify({ ts: new Date(t1).toISOString(), type: "done", verdict: { reviewer: "rv-app", line: `FAIL 1/0/0 ${tip}` } }) + "\n");
  chmodSync(appDir, 0o000);
  try {
    const coldErr = scheduler.schedulerStatus({ ...opts, project: "app", verdictsRev: "" });
    assert.equal("reviewVerdicts" in coldErr, false);
    assert.equal("reviewVerdictsRev" in coldErr, false);
  } finally {
    chmodSync(appDir, 0o755);
  }

  // Write attested entry to site; verify schedulerStatus carries fields and hashes them.
  const siteLog = join(siteDir, "log.jsonl");
  writeFileSync(siteLog, JSON.stringify({ ts: new Date(t1).toISOString(), type: "done", verdict: att }) + "\n");
  const warm = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.deepEqual(warm.reviewVerdicts["rv-fields"], {
    line: `FAIL 1/0/0 ${tip}`,
    at: t1,
    branch: "feat/r18",
    profile: "Review",
    unit: "crane",
    assignedTip: tip,
    attempt: "att-42",
    startedAt: Date.parse(startedIso),
  });

  // Warm EACCES on site omits both reviewVerdicts and reviewVerdictsRev (never serves stale cached snapshot); multi-Squad query with EACCES is also unavailable.
  chmodSync(siteDir, 0o000);
  chmodSync(appDir, 0o000);
  try {
    const warmErr = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
    assert.equal("reviewVerdicts" in warmErr, false);
    assert.equal("reviewVerdictsRev" in warmErr, false);
    const warmErrWithRev = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: warm.reviewVerdictsRev });
    assert.equal("reviewVerdicts" in warmErrWithRev, false);
    assert.equal("reviewVerdictsRev" in warmErrWithRev, false);
    const multiErr = scheduler.schedulerStatus({ ...opts, verdictsRev: "" });
    assert.equal("reviewVerdicts" in multiErr, false);
    assert.equal("reviewVerdictsRev" in multiErr, false);
  } finally {
    chmodSync(siteDir, 0o755);
    chmodSync(appDir, 0o755);
  }

  // Recovery works and changing assigned_tip changes rev.
  writeFileSync(siteLog, JSON.stringify({ ts: new Date(t1).toISOString(), type: "done", verdict: { ...att, assigned_tip: tip0 } }) + "\n");
  const recovered = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: warm.reviewVerdictsRev });
  assert.notEqual(recovered.reviewVerdictsRev, warm.reviewVerdictsRev);
  assert.equal(recovered.reviewVerdicts["rv-fields"].assignedTip, tip0);
});

test("round 20 M2: chmod 000 on warm log file itself returns unavailable and client stale; restore recovers; unchanged cache has zero readSync calls", {
  skip: typeof process.getuid === "function" && process.getuid() === 0 ? "running as root ignores chmod 000" : false,
}, () => {
  const opts = setup();
  const teamDir = join(opts.homeDir, "teams", "site");
  const logFile = join(teamDir, "log.jsonl");
  mkdirSync(teamDir, { recursive: true });
  const tip = "2222aaaa3333bbbb4444cccc5555dddd6666eeee";
  const t1 = Date.parse("2026-12-27T11:00:00.000Z");
  writeFileSync(logFile, JSON.stringify({
    ts: new Date(t1).toISOString(),
    type: "done",
    verdict: { reviewer: "rv-r20", profile: "Review", branch: "feat/r20", unit: "crane", line: `PASS 0/0/0 ${tip}` },
  }) + "\n");

  const warm = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
  assert.equal(warm.reviewVerdicts["rv-r20"]?.line, `PASS 0/0/0 ${tip}`);
  let applied = applyReviewVerdictsResponse(emptyReviewVerdictCache("site"), "site", warm);
  assert.equal(applied.statusPatch.reviewVerdictsStale, false);
  let clientCache = applied.cache;

  // Unchanged file: must open to verify access via fstat, with zero readSync calls.
  const origOpen = fs.openSync;
  const origRead = fs.readSync;
  let opens = 0;
  let readCalls = 0;
  fs.openSync = function (...a) {
    if (a[0] === logFile) opens++;
    return origOpen.apply(this, a);
  };
  fs.readSync = function (...a) {
    readCalls++;
    return origRead.apply(this, a);
  };
  let unchanged;
  try {
    unchanged = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: clientCache.rev });
  } finally {
    fs.openSync = origOpen;
    fs.readSync = origRead;
  }
  assert.equal(opens, 1, "unchanged file must still be opened before confirming cache");
  assert.equal(readCalls, 0, "unchanged file must perform zero readSync calls");
  assert.equal(unchanged.reviewVerdicts, undefined);
  assert.equal(unchanged.reviewVerdictsRev, clientCache.rev);

  // chmod 000 on the log file itself while parent directory remains searchable/readable.
  chmodSync(logFile, 0o000);
  try {
    const deniedRev = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: clientCache.rev });
    assert.equal("reviewVerdicts" in deniedRev, false, "chmod 000 must omit reviewVerdicts");
    assert.equal("reviewVerdictsRev" in deniedRev, false, "chmod 000 must omit reviewVerdictsRev");
    const deniedFull = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: "" });
    assert.equal("reviewVerdicts" in deniedFull, false, "chmod 000 with empty rev must omit reviewVerdicts");
    assert.equal("reviewVerdictsRev" in deniedFull, false, "chmod 000 with empty rev must omit reviewVerdictsRev");
    applied = applyReviewVerdictsResponse(clientCache, "site", deniedRev);
    assert.equal(applied.statusPatch.reviewVerdictsStale, true, "client must mark verdicts stale");
    clientCache = applied.cache;
  } finally {
    chmodSync(logFile, 0o600);
  }

  // Restore permission: PASS is confirmed again and client clears stale flag.
  const recovered = scheduler.schedulerStatus({ ...opts, project: "site", verdictsRev: clientCache.rev });
  assert.equal(recovered.reviewVerdicts["rv-r20"]?.line, `PASS 0/0/0 ${tip}`);
  applied = applyReviewVerdictsResponse(clientCache, "site", recovered);
  assert.equal(applied.statusPatch.reviewVerdictsStale, false);
  assert.equal(applied.statusPatch.reviewVerdicts["rv-r20"]?.line, `PASS 0/0/0 ${tip}`);
});

test("deferred worker release replays its persisted origin on admin calls", async () => {
  const { agentWakeFields, withWakeOrigins } = await import("../server/wake-origin.mjs");
  const opts = setup();
  const w = await scheduler.createWork(input, opts);
  const params = { workId: w.workId, idempotencyKey: "origin-retry" };
  const origin = agentWakeFields({ id: "rn-owner-lead", role: "lead", profile: "Lead" });
  await withWakeOrigins(origin, () => scheduler.holdHere(params, {
    ...opts, releaseWorkersFn: () => { throw new Error("offline"); },
  }));
  const calls = [];
  const capture = async (_, options) => calls.push(options?.wakeOrigins);
  await scheduler.holdHere(params, { ...opts, backend: {
    listAgents: async () => [{ id: "rn-w", labels: { team: "site", lane: "art", role: "worker", "vs.work-id": w.workId } }],
    cancelAgent: capture, updateAgent: async () => {}, archiveAgent: capture,
  } });
  assert.deepEqual(calls, [origin.wakeOrigins, origin.wakeOrigins]);
});
