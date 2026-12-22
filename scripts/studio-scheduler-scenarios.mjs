import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import {
  allocateSlots, checkStudioSpawnGate, markExploreEvidenceReady, markWorkBlocked,
  recordWorkSpend, setStudioCaps, studioSlots, unblockWork,
} from "../server/studio-allocator.mjs";
import {
  checkpointWork, createWork, isWorkWakeBlocked, getWork, holdHere, listWork, parkProject, readSchedulerState,
  resumeProject, setProjectPosture, unhold,
} from "../server/studio-scheduler.mjs";
import { assertAuthorizedPromise, authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { withFileLock } from "../server/file-lock.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { laneControllerOf, patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { routingRun } from "./studio-routing-scenario.mjs";
import { assertKeepDirSafe, realRegistryPaths, registryFingerprints } from "./studio-scenario-guard.mjs";
import { createLeadHandoffCoordinator } from "../server/lead-handoff.mjs";
import { seedDefaultPack } from "../server/vibesquad-api.mjs";
import { addInboxCardsAsync, readInboxCards } from "../server/inbox.mjs";
import { getEvidence, registerEvidence } from "../server/evidence.mjs";
import { getJudgingSession, pinJudgingSession, registerVersion } from "../server/playable-versions.mjs";
import { createRestartRequestLoop, requestPath } from "../server/restart-request.mjs";
import { runWaveDryRun } from "./wave-loop-scenario.mjs";
import { fileURLToPath } from "node:url";

const minute = 60_000;
const lane = "art";
const pilotProject = "vibesquad";
const modLane = "model-agnostic-ops";
const siblingLane = "sibling-classic";
const tip = "abcd1234";
const owner = { kind: "owner", id: "owner-1" };
const iso = ms => new Date(ms).toISOString();

async function fixture(homeDir, scenario, duration, liveMs) {
  const pilot = scenario === "pilot" || scenario === "routing";
  const fixtureLane = pilot ? modLane : lane;
  const laneId = fixtureLane;
  const projects = scenario === "3h" ? ["a", "b", "c", "d", "e"] : pilot ? [pilotProject] : ["a", "b"];
  const teams = projects.map(id => ({ id, posture: "maintain",
    lanes: [{ id, hub: true }, { id: laneId }, ...(pilot ? [{ id: siblingLane }] : [])] }));
  const durationMs = liveMs ?? duration * minute;
  const unit = durationMs / duration;
  const monotonicStart = performance.now();
  const start = liveMs == null ? Date.parse("2026-12-14T00:00:00Z") : Date.now();
  let now = start;
  const opts = { homeDir, rootDir: homeDir, baseDir: homeDir, now: () => now };
  await writeFile(join(homeDir, "teams.json"), JSON.stringify({ teams }));

  const workers = new Map();
  const releases = [];
  const slotsAtCancellation = new Map();
  const stateFile = join(homeDir, "studio-scheduler", "state.json");
  opts.backend = {
    async listAgents() {
      // Acquiring the scheduler state lock here fails if release runs inside the transaction.
      await withFileLock(stateFile, () => {}, { timeoutMs: 0 });
      return [...workers.values()];
    },
    async cancelAgent(id) {
      const workId = workers.get(id).labels["vs.work-id"];
      const activeIds = studioSlots(opts).slots.map(w => w.workId);
      assert.ok(!activeIds.includes(workId), "released worker still has a slot");
      slotsAtCancellation.set(workId, activeIds);
    },
    async updateAgent(id, { labels }) {
      const worker = workers.get(id);
      releases.push({ workId: worker.labels["vs.work-id"], event: labels["vs.scheduler-release"] });
    },
    async archiveAgent(id) { assert.ok(workers.delete(id)); },
  };

  const starting = new Map();
  const summary = {
    scenario, minutes: duration, promisesStarted: 0, promisesAccounted: 0, peakDeliver: 0, peakExplore: 0,
    peakDeliverPerProject: 0, slotChecks: 0, leakedSlots: 0, spendCapChecks: 0, spendCapOverruns: 0,
    handoffs: 0, restartsReconciled: 0, restartTipRejections: 0, telemetry: { O1: 0, O3: 0, E17: 0 },
  };
  const slots = () => studioSlots(opts).slots;
  const work = id => getWork(id, opts);
  const gate = (project, extra) => checkStudioSpawnGate({ ...opts, team: project, lane: laneId, role: "worker", ...extra });
  const checkpoint = (id, input) => checkpointWork(id, input, opts);
  const add = async (project, name, { kind = "deliver", deadlineAt, maxTokens = 100, lane: laneId = fixtureLane, ...position } = {}) => {
    const spendingLimit = { maxUsd: 4, maxTokens };
    const promise = kind === "deliver"
      ? { kind, direction: "verify build", accountableLead: laneId, acceptanceScene: "preview", completionCondition: "verified" }
      : { kind, curiosity: "compare layouts", experiment: "compare two previews" };
    const args = [opts.rootDir, opts.baseDir];
    upsertProposal(project, laneId, { id: name, title: name, promise: { ...promise, deadlineAt, spendingLimit } }, owner, ...args);
    authorizeProposalBuild(project, laneId, { proposalId: name, revision: 1 }, owner, ...args);
    const auth = assertAuthorizedPromise(project, laneId, name, ...args);
    assert.equal(auth.authorized, true);
    assert.equal(auth.kind, kind);
    const input = {
      project, lane: laneId, kind, promiseRef: `proposal:${name}`, idempotencyKey: `start-${name}`,
      verificationSha: tip, nextAction: "verify preview", writerProvenance: [{ agentId: "writer-1", sha: tip }], ...position,
    };
    const created = await createWork(input, opts);
    starting.set(created.workId, { input, auth });
    return created.workId;
  };

  function inspect() {
    const state = readSchedulerState(opts);
    const all = Object.values(state.work);
    const active = all.filter(w => w.state === "active");
    assert.deepEqual([...state.slots].sort(), active.map(w => w.workId).sort(), "slot ledger must match active work exactly");
    assert.deepEqual(state.pending, {}, "release effects must drain");
    for (const { labels } of workers.values()) {
      assert.ok(state.slots.includes(labels["vs.work-id"]), "worker survived the loss of its slot");
    }
    const deliver = active.filter(w => w.kind === "deliver");
    const explore = active.length - deliver.length;
    const perProject = Math.max(0, ...projects.map(p => deliver.filter(w => w.project === p).length));
    assert.ok(deliver.length <= (scenario === "3h" ? 3 : 1));
    assert.ok(explore <= 2);
    assert.ok(perProject <= 1);
    summary.peakDeliver = Math.max(summary.peakDeliver, deliver.length);
    summary.peakExplore = Math.max(summary.peakExplore, explore);
    summary.peakDeliverPerProject = Math.max(summary.peakDeliverPerProject, perProject);
    summary.slotChecks++;
    const check = (spend, limit) => {
      for (const [dimension, max] of Object.entries(limit)) {
        const field = dimension[3].toLowerCase() + dimension.slice(4);
        assert.ok((spend?.[field] ?? 0) <= max, `${dimension} overrun`);
        summary.spendCapChecks++;
      }
    };
    check(state.spend, { maxUsd: state.config.spendCapUsd });
    for (const project of Object.values(state.projects)) check(project.spend, { maxUsd: state.config.projectSpendCapUsd });
    for (const w of all) check(w.spend, starting.get(w.workId).auth.spendingLimit);
  }

  async function advance(target, phases) {
    for (let elapsed = 1; elapsed <= target; elapsed++) {
      if (liveMs != null) {
        const wait = monotonicStart + elapsed * unit - performance.now();
        if (wait > 0) await delay(Math.ceil(wait));
      }
      now = liveMs == null ? start + elapsed * minute : Date.now();
      await allocateSlots({}, opts);
      await phases[elapsed]?.();
      inspect();
    }
  }

  function attach(id) {
    const { project } = work(id);
    assert.equal(gate(project, { workId: id, lane: work(id).lane }).allowed, true);
    assert.ok(!workers.has(id));
    workers.set(id, { id, status: "running", labels: { team: project, lane: work(id).lane, role: "worker", "vs.work-id": id } });
  }

  async function spend(id, delta) {
    assert.equal(gate(work(id).project, { workId: id }).allowed, true);
    return recordWorkSpend(id, delta, opts);
  }

  async function finish(expected) {
    inspect();
    const state = readSchedulerState(opts);
    const actual = listWork(opts);
    assert.equal(actual.length, starting.size);
    assert.deepEqual(Object.keys(expected).sort(), [...starting.keys()].sort());
    for (const w of actual) {
      const { input, auth } = starting.get(w.workId);
      assert.equal(w.promiseRef, input.promiseRef);
      assert.equal(w.kind, auth.kind);
      assert.equal(w.state, expected[w.workId]);
      if (w.state === "active") assert.equal(w.authRevision, auth.revision);
      summary.promisesAccounted++;
    }
    summary.promisesStarted = starting.size;

    const logDir = join(homeDir, "logs");
    const logs = [];
    for (const file of await readdir(logDir)) {
      const lines = (await readFile(join(logDir, file), "utf8")).trim().split("\n");
      logs.push(...lines.filter(Boolean).map(line => JSON.parse(line)));
    }
    const schedulerLogs = logs.filter(e => e.agent === "scheduler").map(e => e.text);
    assert.deepEqual(schedulerLogs.sort(), state.events.map(e => e.text).sort());
    for (const event of state.events) {
      if (["park", "resume", "hold", "unhold"].includes(event.event)) summary.telemetry.O3++;
      if (!event.workId) continue;
      const { input } = starting.get(event.workId);
      assert.ok(event.text.includes(`promise=${input.promiseRef.slice(9)} kind=${input.kind}`));
      assert.ok(event.text.includes(`work=${event.workId}`));
      summary.telemetry.O1++;
    }
    return summary;
  }

  await setStudioCaps({ deliverSlots: scenario === "3h" ? 3 : 1, exploreSlots: 2,
    maxDeliverPerProject: 1, spendCapUsd: scenario === "lifecycle" ? 1 : 12, projectSpendCapUsd: 4,
    deadlinePreemptWindowMs: Math.round(120 * unit) }, opts);
  return { opts, minutes: duration, liveWorkers: () => [...workers.values()], start, unit, teams, summary, promises: starting, add, work, slots, gate, checkpoint, advance, attach, spend, finish, inspect, releases, slotsAtCancellation };
}

async function oneHour(f) {
  const { opts, add, work, slots, checkpoint, advance, attach, spend, finish, inspect, releases, slotsAtCancellation } = f;
  const a = await add("a", "deliver-a");
  const b = await add("b", "deliver-b");
  assert.deepEqual(slots().map(w => w.workId), [a]);
  attach(a);
  inspect();
  let saved;
  await advance(60, {
    10: async () => {
      await spend(a, { minutes: 10, usd: 1 });
      saved = await markWorkBlocked(a, { reason: "Awaiting review", nextAction: "Verify opening scene" }, opts);
      assert.equal(saved.checkpoints.length, 1);
      assert.equal(saved.checkpoints[0].nextAction, saved.nextAction);
      assert.deepEqual(releases, [{ workId: a, event: "block" }]);
      assert.deepEqual(slotsAtCancellation.get(a), [b]);
      assert.deepEqual(slots().map(w => w.workId), [b]);
      attach(b);
    },
    35: async () => {
      await spend(b, { minutes: 25, usd: 1 });
      const progressed = await checkpoint(b, { nextAction: "Review second scene" });
      assert.equal(progressed.spend.minutes, 25);
      assert.equal(progressed.checkpoints.length, 1);
    },
    60: async () => {
      assert.equal(work(a).state, "blocked");
      assert.deepEqual(work(a).spend, saved.spend);
      const eligible = await unblockWork(a, { reason: "Review received" }, opts);
      assert.equal(eligible.state, "queued");
      await holdHere({ workId: b }, opts);
      assert.deepEqual(slots().map(w => w.workId), [a]);
      const resumed = work(a);
      for (const field of ["workId", "nextAction", "writerProvenance", "verificationSha", "checkpoints"]) {
        assert.deepEqual(resumed[field], saved[field], field);
      }
      attach(a);
      await checkpoint(a, { writerProvenance: [{ agentId: "writer-2", sha: tip }] });
      assert.deepEqual(work(a).writerProvenance.slice(0, -1), saved.writerProvenance);
      assert.equal(work(a).writerProvenance.at(-1).agentId, "writer-2");
      assert.equal(work(a).verificationSha, tip);
    },
  });
  return finish({ [a]: "active", [b]: "held" });
}

async function handoff(f, lead, id, ordinal) {
  const { opts, work, checkpoint, summary } = f;
  const before = work(id);
  assert.equal(before.state, "active");
  const profilesPath = join(opts.homeDir, "profiles.json");
  seedDefaultPack(profilesPath);
  const coordinator = createLeadHandoffCoordinator({
    rootDir: opts.rootDir, baseHome: opts.homeDir, profilesPath,
    listAgents: async () => [lead], createAgent: async spec => ({ ...spec, id: `rn-lead-${ordinal}` }),
    setLabels: async () => {}, sendMessage: async () => {},
  });
  const { successor, prompt, packetPath } = await coordinator.spawnSuccessor({
    oldLead: lead, trigger: "manual", forceSynthesize: true,
  });
  assert.equal(successor.labels["vs.work-id"], id, JSON.stringify(successor.labels));
  assert.equal(successor.labels["vs.verification-sha"], tip);
  assert.equal(successor.labels["vs.warm"], undefined);
  assert.equal(successor.labels["vs.idle-min"], undefined);
  for (const text of [prompt, await readFile(packetPath, "utf8")]) {
    for (const ref of [id, before.promiseRef, before.nextAction, tip, before.checkpoints.at(-1).id]) {
      assert.ok(text.includes(ref), `handoff omitted ${ref}`);
    }
  }
  const { input } = f.promises.get(id);
  assert.equal((await createWork(input, opts)).workId, id, "handoff must replay original work");
  const update = { writerProvenance: [{ agentId: successor.id, sha: tip }], idempotencyKey: `takeover-${ordinal}` };
  const saved = await checkpoint(id, update);
  assert.deepEqual(await checkpoint(id, update), saved);
  assert.equal(saved.checkpoints.length, before.checkpoints.length + 1);
  assert.deepEqual(saved.writerProvenance.slice(0, -1), before.writerProvenance);
  assert.equal(saved.writerProvenance.at(-1).agentId, successor.id);
  assert.equal(saved.verificationSha, tip);
  summary.handoffs++;
  return { ...successor, status: "idle" };
}

async function restart(f, lead, id, sequence, { idleMs = 60 * minute, mismatch = false } = {}) {
  const { opts, work, summary, teams } = f;
  const now = opts.now();
  const at = iso(now);
  const before = work(id);
  assert.equal(before.state, "active");
  const stamp = { commit: mismatch ? "deadbeef" : tip };
  const lastProgressAt = iso(now - idleMs);
  const current = { id: `rr-soak-${sequence}`, tip, team: "b", lane, state: "firing",
    workId: id, firedAt: at, createdAt: at, requestedBy: lead.id };
  await writeFile(requestPath(opts.homeDir), JSON.stringify({ current }));
  await writeFile(join(opts.homeDir, `restart-soak-${sequence}.json`),
    JSON.stringify({ ok: true, startedAt: at, finishedAt: at }));

  const commands = [], labels = [];
  const loop = createRestartRequestLoop({
    home: opts.homeDir, rootDir: opts.rootDir, now: opts.now, warmSessionMinIdleMs: 60 * minute,
    teams: () => teams, listAgents: async () => [{ ...lead, lastProgressAt }], stampOf: () => stamp,
    runVs: async args => { commands.push(args); return { ok: true }; },
    updateLeadLabels: async (target, patch) => labels.push([target, patch]),
  });
  const result = await loop.tick();
  const persisted = JSON.parse(await readFile(requestPath(opts.homeDir), "utf8")).current;
  assert.equal(persisted.state, result.state);
  assert.deepEqual(work(id), before);
  if (mismatch) {
    assert.equal(result.state, "aborted");
    assert.equal(persisted.result.ok, false);
    assert.equal(persisted.result.stampCommit, stamp.commit);
    assert.deepEqual(labels, []);
    summary.restartTipRejections++;
    return;
  }

  // Deliver is full with authorized work waiting at both restarts.
  const warm = idleMs >= 60 * minute ? "60" : "keep";
  assert.equal(result.state, "done");
  assert.equal(persisted.result.ok, true);
  await loop.tick();
  assert.deepEqual(labels, [[lead.id, { "vs.work-id": id, "vs.warm": warm, "vs.idle-min": String(Math.floor(idleMs / minute)) }]]);
  const sends = commands.filter(args => args[0] === "send");
  assert.equal(sends.length, 1);
  assert.equal(sends[0][1], lead.id);
  assert.match(sends[0][2], /restart-done/);
  assert.equal(sends[0][2].includes(before.checkpoints.at(-1).id), warm === "60");
  assert.equal(commands.filter(args => args[0] === "log" && args[2].includes("restart-done")).length, 1);

  summary.restartsReconciled++;
  summary.telemetry.E17 += labels.length;
}

async function threeHours(f) {
  const { opts, start, unit, add, work, gate, checkpoint, advance, attach, spend, finish, inspect } = f;
  const a = await add("a", "deliver-a");
  const b = await add("b", "deliver-b");
  const c = await add("c", "deliver-c");
  const d = await add("d", "deliver-d");
  const e = await add("e", "deliver-e", { deadlineAt: iso(start + 150 * unit) });
  const trial = await add("d", "explore-layout", { kind: "explore" });
  const capped = await add("d", "explore-color", { kind: "explore", maxTokens: 10 });
  for (const id of [a, b, c, trial, capped]) attach(id);
  inspect();
  let lead = { id: "rn-lead-1", title: "Art1", status: "idle", cwd: opts.rootDir,
    labels: { team: "b", lane, role: "lead", ord: "1", profile: "Lead" } };

  async function displace(from, to, nextAction) {
    assert.equal(work(from).state, "active");
    assert.equal(work(to).state, "queued");
    await checkpoint(from, { nextAction });
    const displaced = work(from);
    assert.equal(displaced.state, "queued");
    assert.equal(displaced.displacedBy, to);
    assert.equal(displaced.displacedAt, iso(opts.now()));
    assert.deepEqual(studioSlots(opts).displacements.at(-1), {
      workId: from, displacedBy: to, displacedAt: displaced.displacedAt,
      checkpoint: displaced.checkpoints.at(-1), nextAction,
    });
    attach(to);
  }

  await advance(180, {
    10: async () => {
      await setProjectPosture({ project: "d", posture: "push" }, opts);
      await spend(a, { usd: 1 });
      await displace(a, d, "Resume first preview");
      await setProjectPosture({ project: "b", posture: "push" }, opts);
    },
    35: async () => {
      await spend(d, { usd: 1 });
      await displace(d, e, "Resume Push preview");
    },
    40: async () => {
      const evidence = await registerEvidence({ project: "d", kind: "capture", promiseRef: work(trial).promiseRef }, opts);
      const evidenceRefs = [`evidence:${evidence.evidenceId}`];
      const stopped = await markExploreEvidenceReady(trial, { summary: "Layout captured", evidenceRefs }, opts);
      assert.match(evidenceRefs[0], /^evidence:evd_/);
      assert.deepEqual(getEvidence("d", evidence.evidenceId, opts), evidence);
      assert.deepEqual(stopped.exploreOutcome, { summary: "Layout captured", evidenceRefs,
        stopReason: "evidence-ready", recordedAt: iso(opts.now()) });
      assert.equal(stopped.ownerReaction, null);
      assert.equal(gate("d", { workId: trial }).allowed, false);
    },
    50: async () => {
      const stopped = await spend(capped, { tokens: 10 });
      assert.equal(stopped.state, "evidence-ready");
      assert.equal(stopped.spend.tokens, 10);
      assert.equal(stopped.exploreOutcome.stopReason, "spend-cap");
      assert.deepEqual(stopped.exploreOutcome.evidenceRefs, []);
      assert.equal(stopped.ownerReaction, null);
      assert.equal(gate("d", { workId: capped }).allowed, false);
    },
    60: async () => {
      await checkpoint(b, { summary: "Verified before handoff" });
      lead = await handoff(f, lead, b, 2);
    },
    80: async () => { await restart(f, lead, b, 1, { idleMs: 60 * minute - 1 }); },
    95: async () => { lead = await handoff(f, lead, b, 3); },
    120: async () => { await restart(f, lead, b, 2); },
    140: async () => { await restart(f, lead, b, 3, { mismatch: true }); },
    150: async () => {
      await parkProject({ project: "c" }, opts);
      assert.equal(work(c).state, "parked");
      assert.equal(work(d).nextAction, "Resume Push preview");
      attach(d);
    },
    180: async () => {
      for (const id of [b, d, e]) await spend(id, { usd: 1, minutes: 10 });
    },
  });
  assert.deepEqual(f.summary.peakDeliver, 3);
  assert.deepEqual(f.summary.peakExplore, 2);
  return finish({ [a]: "queued", [b]: "active", [c]: "parked", [d]: "active", [e]: "active",
    [trial]: "evidence-ready", [capped]: "evidence-ready" });
}

async function lifecycle(f) {
  const { opts, start, unit, teams, add, work, gate, attach, spend, checkpoint, advance, finish, releases } = f;
  const version = await registerVersion({ project: "a", commit: tip, kind: "ref" }, opts);
  await pinJudgingSession("a", version.versionId, opts);
  const position = { lastPlayableRef: `version:${version.versionId}`, directionRef: "direction:opening", nextAction: "Review frame 12" };
  const a = await add("a", "deliver-a", position);
  const b = await add("b", "deliver-b");
  attach(a);

  async function checkWake(id, expected, unanswered = false) {
    const w = work(id);
    const sends = [];
    const kick = createIdleLaneKick({
      rootDir: opts.rootDir, baseHome: opts.homeDir, now: opts.now, teams: () => teams, idleMs: 10 * unit,
      listAgents: async () => [{
        id: "rn-idle", status: "idle", lastProgressAt: iso(start),
        labels: { team: w.project, lane, role: "lead" },
      }],
      openNeedsYou: () => unanswered, armedOwners: async () => new Set(),
      openWork: () => [{ text: w.nextAction, workId: id, promiseRef: w.promiseRef, kind: w.kind }],
      send: async target => sends.push(target), log() {},
    });
    await kick.tick();
    assert.deepEqual(sends, expected ? ["rn-idle"] : []);
  }

  function checkPosition(record) {
    for (const [key, value] of Object.entries(position)) assert.equal(record[key], value);
  }

  let blocked;
  await advance(60, {
    12: async () => {
      await checkWake(a, true);
      blocked = await markWorkBlocked(a, { reason: "Which opening should we use?" }, opts);
      assert.equal(gate("a", { workId: a }).allowed, false);
      attach(b);
      await spend(b, { minutes: 5 });
      await checkWake(a, false, true);
    },
    23: async () => {
      await checkWake(a, false);
      assert.deepEqual(work(a).spend, blocked.spend);
      assert.equal(work(a).spend?.minutes ?? 0, 0);
      await unblockWork(a, {}, opts);
      await holdHere({ workId: b }, opts);
      attach(a);
      await checkpoint(a, { summary: "Opening selected" });
    },
    30: async () => {
      const reviewPosition = { objectRef: "scene:opening", cursor: "frame 12" };
      await parkProject({ project: "a", reviewPosition }, opts);
      assert.equal(work(a).state, "parked");
      const saved = work(a).checkpoints.at(-1);
      assert.equal(saved.summary, "park");
      checkPosition(saved);
      assert.deepEqual(releases.at(-1), { workId: a, event: "park" });
      const parked = getJudgingSession("a", opts);
      assert.equal(parked.parked.active, true);
      assert.deepEqual(parked.parked.protectedVersionIds, [version.versionId]);
      assert.ok(parked.contextRefs.includes(`work:${a}`));
      await checkWake(a, false);

      await resumeProject({ project: "a" }, opts);
      const resumed = getJudgingSession("a", opts);
      assert.equal(resumed.parked.active, false);
      assert.deepEqual(resumed.parked.protectedVersionIds, []);
      assert.equal(resumed.pinnedVersionId, version.versionId);
      assert.deepEqual(resumed.reviewPosition, parked.reviewPosition);
      assert.deepEqual(resumed.contextRefs, parked.contextRefs);
      assert.deepEqual(work(a).checkpoints.at(-1), saved);
      checkPosition(work(a));
      await checkWake(a, true);
      attach(a);
    },
    40: async () => {
      for (const target of [{ project: "a" }, { workId: a }]) {
        const count = work(a).checkpoints.length;
        await holdHere(target, opts);
        assert.equal(work(a).checkpoints.length, count + 1);
        const saved = work(a).checkpoints.at(-1);
        assert.equal(saved.summary, "hold");
        checkPosition(saved);
        assert.deepEqual(releases.at(-1), { workId: a, event: "hold" });
        await checkWake(a, false);
        await unhold(target, opts);
        assert.deepEqual(work(a).checkpoints.at(-1), saved);
        checkPosition(work(a));
        await checkWake(a, true);
        attach(a);
      }
    },
    60: async () => {
      await spend(a, { usd: 1 });
      assert.equal(gate("a", { workId: a }).code, "SPEND_CAP");
      const before = readSchedulerState(opts);
      checkPosition(work(a));
      assert.equal(gate("b", { kind: "idea" }).allowed, true);
      const capture = await addInboxCardsAsync({
        baseHome: opts.homeDir, ideas: ["Try a different title treatment"],
      }, opts.rootDir, { teamId: "b", laneId: lane, meta: { kind: "idea" } });
      assert.equal(capture.added.length, 1);
      const [card] = readInboxCards(opts.homeDir);
      assert.equal(card.id, capture.added[0].id);
      assert.equal(card.kind, "idea");
      assert.equal(card.teamId, "b");
      assert.deepEqual(readSchedulerState(opts), before, "switching projects for a tangent changed work position");
    },
  });
  const result = await finish({ [a]: "held", [b]: "held" });
  assert.equal(result.telemetry.O3, 7);
  return result;
}

// Owner-approved One Chat W1 dry run (docs/PLAN_ONE_CHAT_W1.md): flip @mod to one-chat through the teams PATCH code path,
// run WF1 work, force a Reject flip back to classic at 50% of the duration. Isolated fixture registry only.
async function pilotRun(f) {
  const { opts, work, slots, checkpoint, advance, attach, spend, finish, add, summary } = f;
  const { homeDir } = opts;
  assert.equal(process.env.VIBESQUAD_TEAMS_FILE, join(homeDir, "teams.json"), "pilot must use the fixture registry");

  const patch = controller => patchTeamsRegistryAsync({
    op: "setLaneController", teamId: pilotProject, laneId: modLane, controller }, homeDir);
  const registry = async () => JSON.parse(await readFile(join(homeDir, "teams.json"), "utf8"));
  const siblingBefore = (await registry()).teams[0].lanes.find(l => l.id === siblingLane);
  assert.equal(laneControllerOf(pilotProject, siblingLane, await registry()), "classic");

  const mod = await add(pilotProject, "wf1-mod");
  const sib = await add(pilotProject, "explore-sibling", { kind: "explore", lane: siblingLane });
  attach(mod);
  attach(sib);

  const sent = [];
  const leads = [modLane, siblingLane].map(id => ({ id, status: "idle", labels: { team: pilotProject, lane: id, role: "lead" } }));
  const kick = createIdleLaneKick({
    rootDir: homeDir, baseHome: homeDir, idleMs: 0, listAgents: () => [...leads, ...f.liveWorkers()],
    openWork: () => [], armedOwners: () => new Set(), openNeedsYou: () => false,
    send: (id, text) => sent.push({ id, text }), log() {}, now: opts.now,
  });
  const modGate = role => isWorkWakeBlocked({ project: pilotProject, lane: modLane, role }, opts);
  const sibGate = role => isWorkWakeBlocked({ project: pilotProject, lane: siblingLane, role }, opts);
  const flipTo = async controller => {
    const result = await patch(controller);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(laneControllerOf(pilotProject, modLane, result.body), controller);
    assert.equal(laneControllerOf(pilotProject, siblingLane, result.body), "classic");
    assert.deepEqual(result.body.teams[0].lanes.find(l => l.id === siblingLane), siblingBefore);
  };

  // Lost-work check: every work record, the scheduler state and every live WF1 worker must survive each flip unchanged.
  const snapshot = () => ({
    workers: structuredClone([...f.liveWorkers()]),
    work: structuredClone(readSchedulerState(opts).work),
    state: JSON.stringify(readSchedulerState(opts)),
  });
  summary.lostWork = 0;
  const checkNoLoss = (before, flip) => {
    const after = snapshot();
    const liveIds = new Set(after.workers.map(w => w.id));
    const lost = before.workers.filter(w => !liveIds.has(w.id)).length +
      Object.keys(before.work).filter(id => !after.work[id]).length;
    summary.lostWork += lost;
    assert.equal(lost, 0, `${flip} lost ${lost} work items or workers`);
    assert.deepEqual(after.workers, before.workers, `WF1 workers changed across the ${flip} flip`);
    assert.deepEqual(after.work, before.work, `work records changed across the ${flip} flip`);
    assert.equal(after.state, before.state, `scheduler state disturbed by the ${flip} flip`);
  };

  const half = Math.round(f.minutes / 2);
  let fixtureRollbackMs, saved;
  await advance(f.minutes, {
    5: async () => {
      const beforeFlip = snapshot();
      await flipTo("one-chat");
      checkNoLoss(beforeFlip, "one-chat");
      assert.equal(modGate("lead"), true);
      assert.equal(modGate("worker"), false);
      assert.equal(sibGate("lead"), false);
      await kick.tick();
    },
    [Math.round(half / 2)]: async () => {
      await spend(mod, { minutes: 10, usd: 1 });
      await checkpoint(mod, { nextAction: "wf1 progress A" });
    },
    [half]: async () => {
      await spend(mod, { minutes: 5, usd: 1 });
      saved = await checkpoint(mod, { nextAction: "wf1 verify build" });
      const beforeRollback = snapshot();
      // fixtureRollbackMs is fixture-only: one registry patch plus two manual ticks with a synchronous fake sender.
      // It proves nothing about production restore latency (real sender, 60s tick scheduling, wall clock): W2-3 drill.
      const t0 = performance.now();
      await flipTo("classic");
      await kick.tick();
      await kick.tick();
      fixtureRollbackMs = Math.round(performance.now() - t0);
      assert.equal(modGate("lead"), false);
      assert.equal(sent.length, 1, `lead re-primed ${sent.length} times`);
      assert.equal(sent[0].id, modLane);
      for (const ref of [mod, saved.checkpoints.at(-1).id, "wf1 verify build"]) assert.ok(sent[0].text.includes(ref), `re-prime omitted ${ref}`);
      checkNoLoss(beforeRollback, "classic rollback");
      summary.reprimes = sent.length;
      summary.fixtureRollbackMs = fixtureRollbackMs;
      summary.productionRollbackTiming = "not claimed: measured by the W2-3 drill (real sender, real ticks, wall clock)";
    },
    [half + 5]: async () => {
      await kick.tick();
      assert.equal(sent.length, 1, "re-prime repeated after rollback");
      await checkpoint(mod, { nextAction: "wf1 post-rollback" });
    },
  });
  assert.equal(laneControllerOf(pilotProject, modLane, await registry()), "classic");
  assert.deepEqual(slots().map(w => w.workId).sort(), [mod, sib].sort());
  summary.siblingPolicy = "not exercised (project-wide hold/park needs sibling-lane policy)";
  return finish({ [mod]: "active", [sib]: "active" });
}

const scenarios = {
  "1h": { duration: 60, run: oneHour },
  "3h": { duration: 180, run: threeHours },
  lifecycle: { duration: 60, run: lifecycle },
  pilot: { duration: 60, run: pilotRun },
  routing: { duration: 60, run: routingRun },
  // Feature waves F1 dry-run on the fake backend: 3 units, unit 2 fails twice and parks, 1 and 3 merge ff, master untouched.
  wave: { duration: 1, run: () => runWaveDryRun() },
};
export const scenarioNames = Object.keys(scenarios);

// Run scenarios sequentially. Registry consumers without a home override use this process-wide path.
// realEnv/realBefore: a caller that replaced the env (soak CLI -> hermetic.mjs) passes the original env and the
// fingerprints it took before any setup, so the guard covers the registries the operator actually configured.
export async function runStudioScenario(name, { liveMs, keepDir, realEnv, realBefore: callerBefore = {}, sabotage } = {}) {
  const { duration, run } = scenarios[name];
  // Armed before any fixture setup (including --keep-dir creation): every configured real registry path.
  const envs = realEnv ? [realEnv, process.env] : [process.env];
  const realRegistries = [...new Set(envs.flatMap(env => realRegistryPaths(env)))];
  const realBefore = { ...(await registryFingerprints(realRegistries)), ...callerBefore };
  let homeDir;
  if (keepDir) {
    assertKeepDirSafe(keepDir, envs); // raw value: resolve() would drop ".." segments before the check
    homeDir = resolve(keepDir);
    await mkdir(homeDir, { recursive: true });
    if ((await readdir(homeDir)).length !== 0) {
      throw new Error(`--keep-dir must be an empty directory: ${homeDir}`);
    }
  } else {
    homeDir = await mkdtemp(join(tmpdir(), "studio-scenario-"));
  }
  const previousTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  process.env.VIBESQUAD_TEAMS_FILE = join(homeDir, "teams.json");
  try {
    const f = await fixture(homeDir, name, duration, liveMs);
    f.sabotage = sabotage; // routing only: test hook that feeds a check's negative control a good input
    f.realRegistries = realRegistries;
    f.realBefore = realBefore;
    const result = await run(f);
    const realAfter = await registryFingerprints(realRegistries);
    const touched = realRegistries.filter(p => realAfter[p] !== realBefore[p]);
    result.realRegistryWrites = touched.length;
    result.realRegistriesChecked = realRegistries.length;
    if (touched.length) throw new Error(`real registry written during the ${name} scenario: ${touched.join(", ")}`);
    return keepDir ? { ...result, homeDir } : result;
  } finally {
    if (previousTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = previousTeamsFile;
    if (!keepDir) await rm(homeDir, { recursive: true, force: true });
  }
}

// Executable: `node scripts/studio-scheduler-scenarios.mjs [name...]` (default: wave). Exits 0 only if every run passes.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : ["wave"];
  for (const name of names) {
    if (!scenarios[name]) throw new Error(`unknown scenario ${name}; one of ${scenarioNames.join(", ")}`);
    console.log(JSON.stringify(await runStudioScenario(name)));
  }
}
