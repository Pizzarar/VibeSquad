import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import * as scheduler from "../server/studio-scheduler.mjs";
import { createLeadHandoffCoordinator, seedDefaultPack } from "../server/vibesquad-api.mjs";
import { applyFolderOp } from "../server/teams-file.mjs";
import { createRestartRequestLoop, requestPath, planUnattendedLeadReconstruction, stepRequest, WARM_SESSION_TRIAL_MS } from "../server/restart-request.mjs";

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
  assert.equal(result.successor.labels["vs.warm"], "0");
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
  const cfg = JSON.parse(readFileSync(join(opts.homeDir, "teams.json")));
  assert.equal(cfg.teams[0].posture, "push");
  assert.equal(cfg.teams[0].folder, "Studio");
  assert.equal(applyFolderOp({ op: "setTeamPosture", teamId: "site", posture: "bad" }, cfg.teams, []).status, 400);
  cfg.folders[0].asleep = true;
  writeFileSync(join(opts.homeDir, "teams.json"), JSON.stringify(cfg));
  assert.equal(scheduler.isWorkWakeBlocked(w, opts), true);
  await assert.rejects(scheduler.createWork(input, opts), /cannot wake/);
});

test("work hold releases only its own worker, stays held across project resume, retries failed release", async () => {
  const opts = setup();
  const w = await scheduler.createWork(input, opts);
  const other = await scheduler.createWork({ ...input, kind: "explore" }, opts);
  const calls = [];
  opts.backend = {
    listAgents: async () => ["worker", "lead", "worker"].map((role, id) => ({
      id, labels: { team: "site", role, "vs.work-id": id === 2 ? other.workId : w.workId },
    })),
    cancelAgent: async id => calls.push(["cancel", id]),
    updateAgent: async id => calls.push(["update", id]),
    archiveAgent: async id => calls.push(["archive", id]),
  };
  const params = { workId: w.workId, idempotencyKey: "hold" };
  await assert.rejects(scheduler.holdHere(params, { ...opts, releaseWorkersFn: () => { throw new Error("offline"); } }), /offline/);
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
    const req = { id: "r", state: "firing", tip: "master", sync: { ok: true, commit: "abcd1234" }, firedAt: at };
    stepRequest(req, { results: [{ ok: true, startedAt: at }], stamp: { commit },
      workRecords: [{ ...input, verificationSha: sha, workId: "work1" }] });
    assert.equal(req.state, state);
    if (state === "aborted") assert.match(req.abortReason, /verificationSha mismatch.*work1/);
  }
});

test("only a live verified session inside the trial gets vs.warm=10", () => {
  assert.equal(WARM_SESSION_TRIAL_MS, 600000);
  const now = Date.now(), verifiedTip = input.verificationSha;
  const liveSession = { live: true, lastActiveAt: now - 599999, verificationSha: verifiedTip };
  const plan = extra => planUnattendedLeadReconstruction(input, { now, verifiedTip, liveSession, ...extra });
  assert.equal(plan().mode, "warm");
  assert.equal(plan().labels["vs.warm"], "10");
  for (const extra of [{ liveSession: null }, { now: now + 1 }, { warmSessionTrialMs: 0 }, { verifiedTip: "deadbeef" },
    { liveSession: { ...liveSession, live: false } }, { liveSession: { ...liveSession, verificationSha: "deadbeef" } }]) {
    assert.equal(plan(extra).mode, "checkpoint");
    assert.equal(plan(extra).labels["vs.warm"], "0");
  }
});

test("restart loop reads durable work before waking the lead and stamps the selected mode", async () => {
  for (const age of [1, WARM_SESSION_TRIAL_MS + 1]) {
    const opts = setup();
    const w = await scheduler.createWork(input, opts);
    const saved = await scheduler.checkpointWork(w.workId, { summary: "restore" }, opts);
    const now = Date.now(), at = new Date(now).toISOString();
    const lead = { id: "rn-art", status: "idle", lastProgressAt: new Date(now - age).toISOString(),
      labels: { team: "site", lane: "art", role: "lead", "vs.work-id": w.workId, "vs.verification-sha": w.verificationSha } };
    const current = { id: "rr-test", tip: input.verificationSha, team: "site", lane: "art", state: "firing",
      firedAt: at, createdAt: at, requestedBy: lead.id };
    writeFileSync(requestPath(opts.homeDir), JSON.stringify({ current }));
    writeFileSync(join(opts.homeDir, "restart-test.json"), JSON.stringify({ ok: true, startedAt: at, finishedAt: at }));
    const sends = [], labels = [];
    const loop = createRestartRequestLoop({
      home: opts.homeDir, now: () => now, teams: () => [{ id: "site", lanes: [{ id: "art" }] }],
      listAgents: async () => [lead], stampOf: () => ({ commit: input.verificationSha }),
      runVs: async args => { if (args[0] === "send") sends.push(args[2]); return { ok: true }; },
      updateLeadLabels: async (id, patch) => labels.push([id, patch]),
    });
    assert.equal((await loop.tick()).state, "done");
    await loop.tick();
    assert.equal(sends.length, 1);
    assert.deepEqual(labels, [[lead.id, { "vs.work-id": w.workId, "vs.warm": age === 1 ? "10" : "0" }]]);
    assert.equal(sends[0].includes(saved.checkpoints[0].id), age !== 1);
    assert.deepEqual(scheduler.listWork(opts), [saved]);
  }
});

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
