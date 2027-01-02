import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertWaveWorkPromise,
  checkpointWork,
  createWork,
  dispatchUnit,
  getWaveMigrationStatus,
  migrateWaveState,
  mutateWave,
  mutateWaveUnitOk,
  readSchedulerState,
  rebindWaveUnit,
  resetWaveUnitEpoch,
  schedulerStatus,
  setControllerRun,
  signWaveOwnerOk,
  waveChainTo,
} from "../server/studio-scheduler.mjs";
import {
  createWave,
  mergeUnit,
  ownerOkValid,
  readWave,
  reconcileWavesOnBoot,
  removeWave,
  resetWaveUnit,
  setUnitOwnerOk,
  startWave,
  tick,
  wavePath,
  waveStatus,
} from "../server/wave-loop.mjs";
import { LOCAL_TOKEN_HEADER, localTokenPath, readLocalToken } from "../server/local-token.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { commandScheduler, parseArgs } from "../cli/vs.mjs";
import { authorizeProposalBuild, upsertProposal } from "../server/proposals.mjs";
import { makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";
import { waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import {
  checkActiveCapacity,
  checkStudioSpawnGate,
  checkStudioSpawnGateLocked,
  recordWorkSpend,
} from "../server/studio-allocator.mjs";
import { assertStudioSpawnLocked } from "../server/spawn-route.mjs";

const PROJECT = "demo";
const LANE = "feature-wave";
const WAVE = "w1";
const INTEGRATION = `integration/${WAVE}`;
const PROMISE_REF = "proposal:wave-w1-0001";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeFixture(t, { maxUsd = null } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "vs-wave-bind-b2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const homeDir = path.join(dir, "home");
  const repoDir = path.join(dir, "repo");
  const unitCwd = path.join(dir, "wt-u1");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@vibesquad.local");
  git(repoDir, "config", "user.name", "VibeSquad Test");
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "init");
  const baseSha = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "branch", INTEGRATION, baseSha);
  git(repoDir, "worktree", "add", "-b", "u1-branch", unitCwd, INTEGRATION);

  const teamsConfig = {
    teams: [
      {
        id: PROJECT,
        name: PROJECT,
        paths: [repoDir],
        lanes: [
          { id: LANE, controller: "one-chat" },
        ],
      },
    ],
  };

  const authorizePromiseFn = (_team, _lane, id) => ({
    authorized: true,
    revision: 1,
    kind: "deliver",
    targetSha: baseSha,
    ...(maxUsd != null ? { spendingLimit: { maxUsd } } : {}),
    promise: {
      kind: "deliver",
      direction: "Build wave w1",
      ...(maxUsd != null ? { spendingLimit: { maxUsd } } : {}),
    },
    proposal: {
      id,
      revision: 1,
      status: "authorized",
      targetSha: baseSha,
      buildAuthorization: { revision: 1, targetSha: baseSha },
      choices: [],
      corrections: [],
    },
  });

  const opts = {
    homeDir,
    rootDir: repoDir,
    teamsConfig,
    authorizePromiseFn,
    appendLog: () => {},
  };

  return { dir, homeDir, repoDir, unitCwd, baseSha, opts };
}

async function seedWaveAndUnit(opts, baseSha, { bindEpoch = 1, promiseRef = PROMISE_REF } = {}) {
  const tokenFile = localTokenPath(opts.homeDir);
  if (!existsSync(tokenFile)) {
    writeFileSync(tokenFile, "a".repeat(64) + "\n", { mode: 0o600 });
  }
  const token = readLocalToken(tokenFile);
  const runId = await setControllerRun(PROJECT, "mint", opts);
  await mutateWave("wave-seed", PROJECT, opts, (state) => {
    const wave = {
      wave: WAVE,
      project: PROJECT,
      lane: LANE,
      base: baseSha,
      integrationBranch: INTEGRATION,
      promiseRef,
      runId,
      units: [
        {
          id: "u1",
          goal: "Implement feature u1",
          branch: "u1-branch",
          files: ["README.md"],
          doneCheck: "",
          ownerOk: null,
          promiseRef,
          status: "running",
          bindEpoch,
          workId: null,
          spawnClaim: null,
        },
      ],
    };
    const ok = { by: "owner", at: "2026-12-24T00:00:00.000Z", quote: "ok" };
    wave.units[0].ownerOk = { ...ok, sig: signWaveOwnerOk(token, wave, wave.units[0], ok) };
    state.waves[PROJECT] = wave;
  });
  const work = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    promiseRef,
    state: "active",
    nextAction: "Implement u1",
    directionRef: `wave:${WAVE}/u1`,
    waveRef: `wave:${WAVE}/u1`,
    bindEpoch,
  }, opts);
  await mutateWave("wave-link", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].workId = work.workId;
  });
  return { runId, work };
}

function makeNonReentrantMutex() {
  const held = new Map();
  let maxConcurrent = 0;
  let active = 0;
  const events = [];
  const withWaveMutex = async (projectKey, fn) => {
    if (held.has(projectKey)) {
      throw new Error(`DEADLOCK: non-reentrant withWaveMutex re-entered for ${projectKey}`);
    }
    held.set(projectKey, true);
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    events.push(`enter:${projectKey}`);
    try {
      return await fn();
    } finally {
      events.push(`exit:${projectKey}`);
      active--;
      held.delete(projectKey);
    }
  };
  return { withWaveMutex, isHeld: (k) => held.has(k), events, getMaxConcurrent: () => maxConcurrent };
}

test("ok, unok, rebind, and reset bump bindEpoch++ and mark old workId superseded in one mutate; grant, hook, and merge refuse superseded", async (t) => {
  const { dir, repoDir, baseSha, unitCwd, opts } = makeFixture(t);
  const { runId, work: w1 } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
  // Create a unit commit on u1-branch so mergeUnit reaches the CAS check.
  writeFileSync(path.join(unitCwd, "u1.txt"), "u1 change\n");
  git(unitCwd, "add", "u1.txt");
  git(unitCwd, "commit", "-m", "u1 commit");
  const unitTip = git(unitCwd, "rev-parse", "HEAD");

  // Helper to verify grant, hook, and merge ALL refuse a superseded row with WAVE_WORK_SUPERSEDED (409).
  const assertAllThreeRefuse = async (oldWorkId, expectedCode = "WAVE_WORK_SUPERSEDED") => {
    // 1) Grant (dispatchUnit) refuses
    await assert.rejects(
      () => dispatchUnit(oldWorkId, { targetBranch: INTEGRATION, cwd: unitCwd, runId }, {
        ...opts,
        spawnWorker: async () => { throw new Error("spawnWorker must not run for superseded work"); },
        backend: {},
      }),
      (err) => err?.code === expectedCode && err?.status === 409,
      `grant must refuse ${oldWorkId} with ${expectedCode}`,
    );

    // 2) Hook (assertStudioSpawnLocked / before("agent.create")) refuses
    await assert.rejects(
      () => assertStudioSpawnLocked({
        ...opts,
        team: PROJECT,
        lane: LANE,
        role: "worker",
        profile: "Implement",
        workId: oldWorkId,
        promiseRef: PROMISE_REF,
        targetBranch: INTEGRATION,
      }),
      (err) => err?.code === expectedCode && err?.status === 409 && err?.spawnRefused === true,
      `hook must refuse ${oldWorkId} with ${expectedCode}`,
    );

    // 3) Merge (real mergeUnit path) refuses and leaves integration ref unchanged.
    const state = readSchedulerState(opts);
    const wave = state.waves[PROJECT];
    const uSnap = { ...wave.units[0], workId: oldWorkId, base: baseSha, branch: "u1-branch" };
    const receipt = { ok: true, workId: oldWorkId, branch: "u1-branch", targetBranch: INTEGRATION, base: baseSha, tip: unitTip };
    const mergeRes = await mergeUnit(wave, uSnap, receipt, { opts });
    assert.equal(mergeRes?.stop, expectedCode, `mergeUnit must refuse ${oldWorkId} with ${expectedCode}`);
    assert.equal(mergeRes?.at, "merge");
    assert.equal(git(repoDir, "rev-parse", INTEGRATION), baseSha, "integration ref must stay unchanged");
  };

  // --- Verb 1: ok ---
  const okRes = await mutateWaveUnitOk(PROJECT, "u1", { by: "owner", quote: "go u1" }, opts);
  assert.equal(okRes.bindEpoch, 2);
  assert.equal(okRes.supersededWorkId, w1.workId);
  {
    const st = readSchedulerState(opts);
    assert.equal(st.waves[PROJECT].units[0].bindEpoch, 2);
    assert.equal(st.waves[PROJECT].units[0].workId, null);
    assert.equal(st.work[w1.workId].superseded, true);
    assert.equal(st.work[w1.workId].supersededByEpoch, 2);
    assert.equal(typeof st.work[w1.workId].supersededAt, "string");
  }
  await assertAllThreeRefuse(w1.workId, "WAVE_WORK_SUPERSEDED");

  // --- Verb 2: rebind (bumps 2 -> 3 and creates fresh work w2 at epoch 3 in one mutate) ---
  const rebindRes1 = await rebindWaveUnit(PROJECT, "u1", {
    work: { nextAction: "Implement u1 rev 2", state: "active" },
  }, opts);
  assert.equal(rebindRes1.bindEpoch, 3);
  const w2 = rebindRes1.work;
  assert.equal(w2.bindEpoch, 3);
  assert.equal(w2.waveRef, `wave:${WAVE}/u1`);
  assert.equal(readSchedulerState(opts).waves[PROJECT].units[0].workId, w2.workId);

  // --- Verb 3: unok (bumps 3 -> 4 and marks w2 superseded in one mutate) ---
  const unokRes = await mutateWaveUnitOk(PROJECT, "u1", null, opts);
  assert.equal(unokRes.bindEpoch, 4);
  assert.equal(unokRes.supersededWorkId, w2.workId);
  {
    const st = readSchedulerState(opts);
    assert.equal(st.waves[PROJECT].units[0].ownerOk, null);
    assert.equal(st.waves[PROJECT].units[0].bindEpoch, 4);
    assert.equal(st.work[w2.workId].superseded, true);
    assert.equal(st.work[w2.workId].supersededByEpoch, 4);
  }
  await assertAllThreeRefuse(w2.workId, "WAVE_WORK_SUPERSEDED");

  // Rebind to create w3 at epoch 5, then rebind again to verify rebind supersedes w3 -> epoch 6 (w4).
  const rebindRes2 = await rebindWaveUnit(PROJECT, "u1", {
    work: { nextAction: "Implement u1 rev 3", state: "active" },
  }, opts);
  const w3 = rebindRes2.work;
  assert.equal(rebindRes2.bindEpoch, 5);
  const rebindRes3 = await rebindWaveUnit(PROJECT, "u1", {
    work: { nextAction: "Implement u1 rev 4", state: "active" },
  }, opts);
  assert.equal(rebindRes3.bindEpoch, 6);
  assert.equal(rebindRes3.supersededWorkId, w3.workId);
  const w4 = rebindRes3.work;
  assert.equal(readSchedulerState(opts).work[w3.workId].superseded, true);
  await assertAllThreeRefuse(w3.workId, "WAVE_WORK_SUPERSEDED");

  // --- Verb 4: reset (bumps 6 -> 7 and marks w4 superseded in one mutate) ---
  const resetRes = await resetWaveUnitEpoch(PROJECT, "u1", { branch: "u1-branch-v2" }, opts);
  assert.equal(resetRes.bindEpoch, 7);
  assert.equal(resetRes.supersededWorkId, w4.workId);
  {
    const st = readSchedulerState(opts);
    assert.equal(st.waves[PROJECT].units[0].bindEpoch, 7);
    assert.equal(st.waves[PROJECT].units[0].branch, "u1-branch-v2");
    assert.equal(st.waves[PROJECT].units[0].workId, null);
    assert.equal(st.work[w4.workId].superseded, true);
    assert.equal(st.work[w4.workId].supersededByEpoch, 7);
  }
  await assertAllThreeRefuse(w4.workId, "WAVE_WORK_SUPERSEDED");

  // Also verify stale non-superseded epoch -> WAVE_EPOCH_STALE, and missing epoch -> WAVE_EPOCH_MISSING.
  const staleWork = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    promiseRef: PROMISE_REF,
    state: "queued",
    nextAction: "Stale epoch row",
    waveRef: `wave:${WAVE}/u1`,
    bindEpoch: 6, // unit is at 7
  }, opts);
  await assertAllThreeRefuse(staleWork.workId, "WAVE_EPOCH_STALE");

  const missingEpochWork = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    promiseRef: PROMISE_REF,
    state: "queued",
    nextAction: "Pre-epoch row without bindEpoch",
    waveRef: `wave:${WAVE}/u1`,
  }, opts);
  // L2: createWork now defaults bindEpoch from the unit (7); simulate a pre-epoch row by deleting bindEpoch in state.
  assert.equal(missingEpochWork.bindEpoch, 7);
  await mutateWave("wave-strip-epoch-test", PROJECT, opts, (state) => {
    delete state.work[missingEpochWork.workId].bindEpoch;
  });
  await assertAllThreeRefuse(missingEpochWork.workId, "WAVE_EPOCH_MISSING");
});

test("before(agent.create) hook checks epoch/claim via mutate() without entering withWaveMutex", async (t) => {
  const { baseSha, unitCwd, opts } = makeFixture(t);
  const { runId, work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
  const mutex = makeNonReentrantMutex();

  // Verify server/hooks/agent-duties.ts calls assertStudioSpawnLocked and never references withWaveMutex.
  const dutiesSrc = readFileSync(fileURLToPath(new URL("../server/hooks/agent-duties.ts", import.meta.url)), "utf8");
  assert.match(dutiesSrc, /await assertStudioSpawnLocked\(/);
  assert.doesNotMatch(dutiesSrc, /withWaveMutex/);

  let hookAttemptId = null;
  let hookPassedWhileClaimOpen = false;
  let hookRefusedWrongAttempt = false;
  let hookRefusedAfterEpochBump = false;
  const cancelledAgents = [];

  // 1) Even if withWaveMutex is actively held, assertStudioSpawnLocked (the hook path) uses mutate("spawn-check")
  //    (state file lock only) and MUST NOT enter withWaveMutex (would deadlock if it did).
  await assert.rejects(
    () => dispatchUnit(work.workId, {
      targetBranch: INTEGRATION,
      cwd: unitCwd,
      runId,
      bootId: "boot-m1-test",
    }, {
      ...opts,
      withWaveMutex: mutex.withWaveMutex,
      spawnWorker: async (args) => {
        // M1: withWaveMutex MUST be released BEFORE awaiting spawnWorker.
        assert.equal(mutex.isHeld(PROJECT), false, "withWaveMutex must be released before awaiting spawnWorker");
        hookAttemptId = args.labels["vs.scheduler-attempt"];
        assert.ok(hookAttemptId, "vs.scheduler-attempt label must be present");

        // Simulate a concurrent holder of non-reentrant withWaveMutex while before("agent.create") runs.
        await mutex.withWaveMutex(PROJECT, async () => {
          // Valid epoch + matching spawnClaim.id -> hook allows via mutate("spawn-check") without deadlocking.
          const allowedWorkId = await assertStudioSpawnLocked({
            ...opts,
            team: PROJECT,
            lane: LANE,
            role: "worker",
            profile: "Implement",
            workId: work.workId,
            promiseRef: PROMISE_REF,
            dispatchAttempt: hookAttemptId,
            controllerRun: runId,
          });
          assert.equal(allowedWorkId, work.workId);
          hookPassedWhileClaimOpen = true;

          // Wrong attempt id -> hook refuses DISPATCH_STALE.
          const wrongGate = await checkStudioSpawnGateLocked({
            ...opts,
            team: PROJECT,
            lane: LANE,
            role: "worker",
            profile: "Implement",
            workId: work.workId,
            promiseRef: PROMISE_REF,
            dispatchAttempt: "wrong-attempt-id",
            controllerRun: runId,
          });
          assert.equal(wrongGate.allowed, false);
          assert.equal(wrongGate.code, "DISPATCH_STALE");
          hookRefusedWrongAttempt = true;
        });

        // Now an authority-changing verb (`ok`) runs during the spawn gap, bumping bindEpoch++ and superseding work.
        await mutateWaveUnitOk(PROJECT, "u1", { by: "owner", quote: "changed mid-spawn" }, opts);

        // Hook re-check now refuses WAVE_WORK_SUPERSEDED via mutate("spawn-check")!
        await assert.rejects(
          () => assertStudioSpawnLocked({
            ...opts,
            team: PROJECT,
            lane: LANE,
            role: "worker",
            profile: "Implement",
            workId: work.workId,
            promiseRef: PROMISE_REF,
            dispatchAttempt: hookAttemptId,
            controllerRun: runId,
          }),
          (err) => err?.code === "WAVE_WORK_SUPERSEDED" && err?.spawnRefused === true,
        );
        hookRefusedAfterEpochBump = true;

        // Even if spawnWorker returned an agent id anyway, settle re-takes withWaveMutex, refuses to bind, and cancels it.
        return { id: "agent-late-1" };
      },
      backend: {
        cancelAgent: async (id) => { cancelledAgents.push(id); },
        waitForFinish: async () => { throw new Error("waitForFinish must not run when settle refuses stale epoch"); },
      },
    }),
    (err) => err?.code === "WAVE_WORK_SUPERSEDED",
  );

  assert.equal(hookPassedWhileClaimOpen, true);
  assert.equal(hookRefusedWrongAttempt, true);
  assert.equal(hookRefusedAfterEpochBump, true);
  // H3 + M2: settle must NOT bind agentId, MUST clear spawnClaim, MUST cancel the late agent, and MUST record why.
  const finalState = readSchedulerState(opts);
  const lastStep = finalState.work[work.workId].dispatch.attempts.at(-1);
  assert.equal(lastStep.agentId, undefined);
  assert.equal(lastStep.settleRefused?.code, "WAVE_WORK_SUPERSEDED");
  assert.equal(lastStep.settleRefused?.agentId, "agent-late-1");
  assert.equal(finalState.waves[PROJECT].units[0].spawnClaim, null, "leftover spawnClaim must be cleared");
  assert.deepEqual(cancelledAgents, ["agent-late-1"], "late agent from refused settle must be cancelled");

  // H3: the next grant on the rebound unit MUST succeed (not stuck on WAVE_SPAWN_UNSETTLED).
  const rebound = await rebindWaveUnit(PROJECT, "u1", {
    work: { nextAction: "Implement u1 after mid-spawn ok", state: "active" },
  }, opts);
  await mutateWave("wave-sign-rebound-ok", PROJECT, opts, (state) => {
    const w = state.waves[PROJECT];
    const u = w.units[0];
    const token = readLocalToken(localTokenPath(opts.homeDir));
    const ok = { by: "owner", at: "2026-12-24T00:00:01.000Z", quote: "ok after rebind" };
    u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
    delete u.ownerOkStale;
  });
  await assert.rejects(
    () => dispatchUnit(rebound.work.workId, {
      targetBranch: INTEGRATION,
      cwd: unitCwd,
      runId,
      bootId: "boot-m1-next",
    }, {
      ...opts,
      withWaveMutex: mutex.withWaveMutex,
      spawnWorker: async () => ({ id: "agent-rebound-1" }),
      backend: {
        waitForFinish: async () => { throw Object.assign(new Error("STOP_AFTER_NEXT_GRANT"), { code: "STOP_AFTER_NEXT_GRANT" }); },
      },
    }),
    (err) => err?.code === "STOP_AFTER_NEXT_GRANT",
  );
  const afterNext = readSchedulerState(opts);
  assert.equal(afterNext.work[rebound.work.workId].dispatch.attempts[0].agentId, "agent-rebound-1");
  assert.equal(afterNext.waves[PROJECT].units[0].spawnClaim, null);
});

test("dispatchUnit sets spawnClaim.id = step.id and stamps vs.scheduler-attempt label", async (t) => {
  const { baseSha, unitCwd, opts } = makeFixture(t);
  const { runId, work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
  const mutex = makeNonReentrantMutex();
  const runnerInstance = { pid: 4242, startedAt: 1700000000000, lockStartedAt: 1700000000100 };

  let observedAttemptLabel = null;
  let observedClaimDuringSpawn = null;
  let observedPrompt = null;

  await assert.rejects(
    () => dispatchUnit(work.workId, {
      targetBranch: INTEGRATION,
      cwd: unitCwd,
      runId,
      bootId: "boot-l2-test",
      runnerInstance,
      brief: "docs/lanes/studio-scheduler/BRIEF.md",
    }, {
      ...opts,
      withWaveMutex: mutex.withWaveMutex,
      spawnWorker: async (args) => {
        observedAttemptLabel = args.labels["vs.scheduler-attempt"];
        observedPrompt = args.prompt;
        const st = readSchedulerState(opts);
        observedClaimDuringSpawn = st.waves[PROJECT].units[0].spawnClaim;
        return { id: "agent-l2-1" };
      },
      backend: {
        // Stop after spawn settle so we can verify spawnClaim was cleared and agentId bound.
        waitForFinish: async () => {
          throw Object.assign(new Error("STOP_AFTER_SETTLE"), { code: "STOP_AFTER_SETTLE" });
        },
      },
    }),
    (err) => err?.code === "STOP_AFTER_SETTLE",
  );

  const st = readSchedulerState(opts);
  const step = st.work[work.workId].dispatch.attempts[0];
  assert.ok(step.id, "step.id must be allocated");
  assert.equal(observedAttemptLabel, step.id, "vs.scheduler-attempt label must equal step.id");
  assert.ok(observedClaimDuringSpawn, "spawnClaim must be persisted during spawnWorker gap");
  assert.equal(observedClaimDuringSpawn.id, step.id, "spawnClaim.id must equal step.id");
  assert.equal(observedClaimDuringSpawn.workId, work.workId);
  assert.equal(observedClaimDuringSpawn.epoch, 1);
  assert.equal(observedClaimDuringSpawn.bootId, "boot-l2-test");
  assert.deepEqual(observedClaimDuringSpawn.runnerInstance, runnerInstance);
  assert.equal(typeof observedClaimDuringSpawn.claimedAt, "string");
  // Carry-over hunk (cdf9075ad): optional brief included in dispatchBrief prompt.
  assert.match(observedPrompt, /Brief \(read before coding\) "docs\/lanes\/studio-scheduler\/BRIEF\.md"/);
  // After settle succeeds, step.agentId is bound and spawnClaim is cleared.
  assert.equal(step.agentId, "agent-l2-1");
  assert.equal(st.waves[PROJECT].units[0].spawnClaim, null);
});

test("immutable waveRef/bindEpoch, waveChainTo keys on waveRef, and checkActiveCapacity enforces promise spend cap", async (t) => {
  const { baseSha, opts } = makeFixture(t, { maxUsd: 10 });
  const { work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });

  // checkpointWork cannot alter waveRef, bindEpoch, or superseded.
  await assert.rejects(
    () => checkpointWork(work.workId, { summary: "try mutate", waveRef: "wave:other/u9" }, opts),
    (err) => err?.status === 409,
  );
  await assert.rejects(
    () => checkpointWork(work.workId, { summary: "try mutate", bindEpoch: 99 }, opts),
    (err) => err?.status === 409,
  );
  await assert.rejects(
    () => checkpointWork(work.workId, { summary: "try mutate", superseded: true }, opts),
    (err) => err?.status === 409,
  );

  // waveChainTo keys on waveRef, not mutable directionRef.
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const merged = {
    workId: "wrk_m1",
    project: PROJECT,
    lane: LANE,
    promiseRef: PROMISE_REF,
    authRevision: 1,
    waveRef: `wave:${WAVE}/u0`,
    directionRef: "unrelated",
    state: "done",
    retired: { outcome: "merged" },
    dispatch: { targetBranch: INTEGRATION, base: a, attempts: [{ profile: "Review", outcome: "passed", tip: b }] },
    checkpoints: [{ verificationSha: b }],
  };
  const next = {
    workId: "wrk_m2",
    project: PROJECT,
    lane: LANE,
    promiseRef: PROMISE_REF,
    authRevision: 1,
    waveRef: `wave:${WAVE}/u1`,
    directionRef: "unrelated",
  };
  assert.deepEqual(waveChainTo({ work: { wrk_m1: merged } }, next, a, INTEGRATION, b), [b]);
  // When waveRef is present, waveChainTo keys strictly on immutable waveRef (cannot be spoofed by directionRef).
  assert.equal(waveChainTo({ work: { wrk_m1: { ...merged, waveRef: "wave:other/u0", directionRef: `wave:${WAVE}/u0` } } }, next, a, INTEGRATION, b), null);
  assert.equal(waveChainTo({ work: { wrk_m1: merged } }, { ...next, waveRef: "wave:other/u1", directionRef: `wave:${WAVE}/u1` }, a, INTEGRATION, b), null);
  // Existing pre-migration rows without waveRef still work via directionRef fallback.
  assert.deepEqual(waveChainTo({ work: { wrk_m1: { ...merged, waveRef: undefined, directionRef: `wave:${WAVE}/u0` } } }, { ...next, waveRef: undefined, directionRef: `wave:${WAVE}/u1` }, a, INTEGRATION, b), [b]);

  // Carry-over hunk (fba3f3ec8): checkActiveCapacity checks promise spend cap even without policy.autonomy / manageSlots / authorizePromiseFn.
  await recordWorkSpend(work.workId, { usd: 15 }, opts);
  const stateAfterSpend = readSchedulerState(opts);
  // Park the prior row in the snapshot so capacity fits and checkActiveCapacity reaches the promise spend-cap check.
  const stateWithSlotFree = {
    ...stateAfterSpend,
    work: { ...stateAfterSpend.work, [work.workId]: { ...stateAfterSpend.work[work.workId], state: "done" } },
  };
  const candidate = { ...work, workId: "wrk_cand", state: "queued" };
  assert.throws(
    () => checkActiveCapacity(stateWithSlotFree, candidate, { homeDir: opts.homeDir, rootDir: opts.rootDir, teamsConfig: opts.teamsConfig, authorizePromiseFn: opts.authorizePromiseFn }, opts.teamsConfig),
    (err) => err?.code === "SPEND_CAP" && err?.status === 409,
  );
  // Also exercise the else-if (w.promiseRef) branch specifically (no policy.autonomy, no manageSlots, no state.slots, no opts.authorizePromiseFn).
  const plainCandidate = { workId: "wrk_plain", project: PROJECT, lane: LANE, kind: "explore", promiseRef: null, state: "queued" };
  checkActiveCapacity({ ...stateWithSlotFree, slots: undefined }, plainCandidate, { homeDir: opts.homeDir, rootDir: opts.rootDir, teamsConfig: opts.teamsConfig }, opts.teamsConfig);
  // Verify checkStudioSpawnGate directly refuses a superseded wave work row too.
  await mutateWaveUnitOk(PROJECT, "u1", null, opts);
  const gate = checkStudioSpawnGate({ ...opts, team: PROJECT, lane: LANE, role: "worker", profile: "Implement", workId: work.workId, promiseRef: PROMISE_REF });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "WAVE_WORK_SUPERSEDED");
});

test("live wave-loop create, dispatch, and merge with mid-spawn ok clears spawnClaim, cancels late agent, and next tick merges", async (t) => {
  const f = waveFixture({ units: 1 });
  t.after(f.cleanup);

  await f.create();
  await f.ok("u1");
  await f.start();

  // M3: single writable store — no live waves/<project>.json copy exists.
  assert.equal(existsSync(wavePath(WAVE_PROJECT, f.opts)), false, "live waves/<p>.json must not be written");
  assert.equal(f.state().waves[WAVE_PROJECT].units[0].bindEpoch, 1);

  const agents = new Map();
  const cancelled = [];
  let firedMidSpawnOk = false;

  const spawnWorker = async ({ cwd, profile, labels }) => {
    const id = `rn-live-${agents.size + 1}`;
    const writer = profile === "Implement";
    if (writer && !firedMidSpawnOk) {
      firedMidSpawnOk = true;
      // Mid-spawn: claim is open, mutex is released — live owner `setUnitOwnerOk` lands!
      const during = f.state().waves[WAVE_PROJECT].units[0];
      assert.equal(during.spawnClaim?.id, labels["vs.scheduler-attempt"], "spawnClaim must be open during spawn");
      await setUnitOwnerOk(WAVE_PROJECT, "u1", { by: "owner", quote: "mid-spawn re-ok" }, f.opts);
      // H3: live ok cleared spawnClaim and bumped bindEpoch in the same mutate().
      const afterOk = f.state().waves[WAVE_PROJECT].units[0];
      assert.equal(afterOk.bindEpoch, 2);
      assert.equal(afterOk.spawnClaim, null, "mid-spawn ok must clear unit.spawnClaim");
      assert.equal(f.state().work[labels["vs.work-id"]].superseded, true);
      // Late agent still returns an id; settle must refuse bind and cancel it.
      agents.set(id, { id, labels: { ...labels, profile, role: "worker" }, provider: "codex", model: "gpt-5.4" });
      return { id };
    }
    if (writer) {
      writeFileSync(path.join(cwd, `${labels["vs.work-id"]}.txt`), `${id}\n`);
      f.git("-C", cwd, "add", "-A");
      f.git("-C", cwd, "commit", "-qm", id);
    }
    agents.set(id, {
      id,
      labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude",
      model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: {
        createdRespawnOf: null,
        respawnOfMalformed: false,
        respawnOfMutated: false,
        createdRespawnedAs: false,
        respawnedAsMutated: false,
        targetStampSeen: false,
      },
    });
    return { id };
  };

  const backend = {
    listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
    waitForFinish: async (id) => ({ status: "idle", agent: agents.get(id) }),
    cancelAgent: async (id) => { cancelled.push(id); },
    fetchAgentTimeline: async (id) => {
      const l = agents.get(id).labels;
      return { entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${l["vs.review-base"]}..${l["vs.review-tip"]}` } }] };
    },
  };

  // Use the real production dispatch path (defaultWaveBackend.dispatch -> dispatchUnit + withWaveMutex).
  delete f.opts.waveBackend.dispatch;

  // Tick 1: mid-spawn ok supersedes u1's first work row; settle refuses and cancels rn-live-1; integration untouched.
  const tick1 = await f.tick({ backend, spawnWorker });
  assert.equal(tick1.ok, false);
  assert.equal(tick1.code, "WAVE_WORK_SUPERSEDED");
  assert.deepEqual(cancelled, ["rn-live-1"], "late agent from refused settle must be cancelled");
  assert.equal(f.state().waves[WAVE_PROJECT].units[0].spawnClaim, null, "spawnClaim must remain cleared");
  assert.equal(f.ref(f.integration), f.master, "integration branch must not move on superseded attempt");

  // Tick 2: next grant on the rebound unit (bindEpoch 2) succeeds, runs Implement + Review, and merges cleanly.
  const tick2 = await f.tick({ backend, spawnWorker });
  assert.equal(tick2.ok, true, JSON.stringify(tick2));
  const u1 = f.unit("u1");
  assert.equal(u1.status, "merged", u1.reason);
  assert.equal(u1.bindEpoch, 2);
  assert.equal(f.ref(f.integration), u1.tip);
  assert.notEqual(u1.tip, f.master);
});

test("live mergeUnit refuses superseded work row even when a passed receipt exists", async (t) => {
  const f = waveFixture({ units: 1 });
  t.after(f.cleanup);

  await f.create();
  await f.ok("u1");
  await f.start();

  // After dispatch returns a valid passed receipt, owner unok supersedes the work row right before mergeUnit.
  f.hooks.afterDispatch = async () => {
    await setUnitOwnerOk(WAVE_PROJECT, "u1", null, f.opts);
  };

  const out = await f.tick();
  assert.equal(out.ok, false);
  assert.equal(out.code, "WAVE_WORK_SUPERSEDED");
  assert.equal(out.events.at(-1).at, "merge");
  assert.equal(f.ref(f.integration), f.master, "integration branch must NOT move after supersede");
  assert.notEqual(f.unit("u1").status, "merged");
});

test("idempotent boot migration upgrades existing no-epoch rows and archives legacy waves/<p>.json", async (t) => {
  const { homeDir, baseSha, opts } = makeFixture(t);
  const statePath = path.join(homeDir, "studio-scheduler", "state.json");
  const legacyWaveFile = wavePath(PROJECT, opts);
  mkdirSync(path.dirname(legacyWaveFile), { recursive: true });
  const token = "b".repeat(64);
  writeFileSync(localTokenPath(homeDir), token + "\n", { mode: 0o600 });

  // Sign a REAL pre-epoch ownerOk whose HMAC is cryptographically valid for bindEpoch=0,
  // so this test proves ownerOkStale enforcement (not a bad HMAC) causes tick to wait.
  const okAt = "2026-12-20T00:00:00.000Z";
  const okQuote = "legacy ok";
  const preEpochPayload = JSON.stringify([
    PROJECT.toLowerCase(), WAVE, baseSha, INTEGRATION, "u1", 0,
    "Legacy unit", "u1-branch", ["README.md"], "", [], "owner", okAt, okQuote,
  ]);
  const realSig = createHmac("sha256", token).update(preEpochPayload).digest("hex");

  // Seed a pre-epoch legacy waves/<p>.json (no bindEpoch on unit, real signed ownerOk) and a pre-epoch work row in state.json
  // with only directionRef (no waveRef, no bindEpoch, no superseded).
  writeFileSync(legacyWaveFile, JSON.stringify({
    wave: WAVE,
    project: PROJECT,
    lane: LANE,
    base: baseSha,
    integrationBranch: INTEGRATION,
    promiseRef: PROMISE_REF,
    runId: "run-legacy",
    units: [
      {
        id: "u1",
        goal: "Legacy unit",
        branch: "u1-branch",
        files: ["README.md"],
        doneCheck: "",
        ownerOk: { by: "owner", at: okAt, quote: okQuote, sig: realSig },
        promiseRef: PROMISE_REF,
        status: "running",
        workId: "wrk_legacy_1",
      },
    ],
    events: [],
  }));
  writeFileSync(statePath, JSON.stringify({
    projects: { [PROJECT]: { project: PROJECT, posture: "maintain", controllerRun: { id: "run-legacy", setAt: okAt } } },
    work: {
      wrk_legacy_1: {
        workId: "wrk_legacy_1",
        project: PROJECT,
        lane: LANE,
        kind: "deliver",
        promiseRef: PROMISE_REF,
        authRevision: 1,
        dependencies: [],
        checkpoints: [],
        writerProvenance: [],
        state: "active",
        directionRef: `wave:${WAVE}/u1`,
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
  }));

  // Before migration: no-epoch row is refused WAVE_EPOCH_MISSING.
  const before = readSchedulerState(opts);
  assert.throws(
    () => assertWaveWorkPromise(before, before.work.wrk_legacy_1),
    (err) => err?.code === "WAVE_EPOCH_MISSING" && err?.status === 409,
  );

  // Run boot migration.
  const first = await migrateWaveState(opts);
  assert.equal(first.changed, true);
  assert.deepEqual(first.importedWaves, [PROJECT]);
  assert.deepEqual(first.migratedWork, ["wrk_legacy_1"]);
  assert.equal(first.archivedFiles.length, 1);
  assert.equal(existsSync(legacyWaveFile), false, "legacy waves/<p>.json must be archived away");
  assert.ok(
    readdirSync(path.dirname(legacyWaveFile)).some(n => n.startsWith(`${PROJECT}.pre-epoch-`) && n.endsWith(".json")),
    "archived .pre-epoch-<ts>.json must exist",
  );

  // After migration: wave is in state.waves, unit has bindEpoch=0 and ownerOkStale=true, row has waveRef/bindEpoch/superseded=false.
  const after = readSchedulerState(opts);
  const migratedUnit = after.waves[PROJECT].units[0];
  const migratedRow = after.work.wrk_legacy_1;
  assert.equal(migratedUnit.bindEpoch, 0);
  assert.equal(migratedUnit.ownerOkStale, true);
  assert.equal(ownerOkValid(after.waves[PROJECT], migratedUnit, opts), false, "real signed pre-epoch ok must be rejected while ownerOkStale is set");
  assert.equal(migratedRow.waveRef, `wave:${WAVE}/u1`);
  assert.equal(migratedRow.bindEpoch, 0);
  assert.equal(migratedRow.superseded, false);
  // Migrated row now passes assertWaveWorkPromise!
  const check = assertWaveWorkPromise(after, migratedRow);
  assert.equal(check.bindEpoch, 0);

  // Start the wave so controller-run authority is valid, then tick MUST wait for a fresh owner ok
  // and MUST NOT dispatch with the stale pre-epoch ok.
  await startWave(PROJECT, opts);
  let dispatchCalled = false;
  const tickRes = await tick(PROJECT, {
    ...opts,
    waveBackend: {
      dispatch: async () => { dispatchCalled = true; throw new Error("must not dispatch with stale pre-epoch ok"); },
    },
  });
  assert.equal(tickRes.ok, true, JSON.stringify(tickRes));
  assert.equal(tickRes.idle, "no-runnable-unit");
  assert.equal(dispatchCalled, false, "tick must wait for a fresh owner ok");
  assert.ok(tickRes.events.some(e => e.event === "waiting-ok" && e.unit === "u1"), "tick must emit waiting-ok for u1");

  // Once the owner grants a fresh ok, ownerOkStale is cleared and ownerOkValid becomes true.
  await setUnitOwnerOk(PROJECT, "u1", { by: "owner", quote: "fresh ok after migration" }, opts);
  const refreshed = readSchedulerState(opts).waves[PROJECT];
  assert.equal(refreshed.units[0].ownerOkStale, undefined);
  assert.equal(ownerOkValid(refreshed, refreshed.units[0], opts), true);

  // Idempotency: running migrateWaveState a second time makes no changes.
  const second = await migrateWaveState(opts);
  assert.equal(second.changed, false);
  assert.deepEqual(second.importedWaves, []);
  assert.deepEqual(second.migratedWork, []);
  assert.deepEqual(second.archivedFiles, []);
  assert.equal(readSchedulerState(opts).waves[PROJECT].units[0].bindEpoch, 1);
});

const VS_TEST_TMP_BASE = path.join(homedir(), ".cache", "vs-test-tmp", "wave-bind-b2");
const VENDORED_WAVE_FIXTURE = fileURLToPath(new URL("./fixtures/wave-vibesquad-snapshot.json", import.meta.url));
const serveScript = fileURLToPath(new URL("../server/serve.mjs", import.meta.url));

function loadVendoredWaveSnapshotText() {
  return readFileSync(VENDORED_WAVE_FIXTURE, "utf8");
}

function makeTempWaveHome(t, prefix) {
  mkdirSync(VS_TEST_TMP_BASE, { recursive: true });
  const homeDir = mkdtempSync(path.join(VS_TEST_TMP_BASE, `${prefix}-`));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const wavesDir = path.join(homeDir, "studio-scheduler", "waves");
  mkdirSync(wavesDir, { recursive: true });
  writeFileSync(localTokenPath(homeDir), "a".repeat(64) + "\n", { mode: 0o600 });
  return { homeDir, wavesDir, statePath: path.join(homeDir, "studio-scheduler", "state.json") };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitForOutput(child, pattern, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}; output:\n${out}`));
    }, timeoutMs);
    const onData = (chunk) => {
      out += chunk.toString("utf8");
      if (pattern.test(out)) {
        cleanup();
        resolve(out);
      }
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(new Error(`Process exited early (code=${code} signal=${signal}) before matching ${pattern}; output:\n${out}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", onExit);
  });
}

function httpJson(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers: {
        ...(payload != null ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { raw += c; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, body: raw, json });
      });
    });
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

test("M2/H1: crash at each migration step (before state write, between write and read-back, between read-back and archive) keeps source untouched and recovers cleanly", async (t) => {
  const liveText = loadVendoredWaveSnapshotText();
  const liveParsed = JSON.parse(liveText);
  assert.equal(liveParsed.wave, "tab-cleanup-1222");

  const steps = [
    { name: "beforeStateWrite", expectStateHasWave: false },
    { name: "afterStateWriteBeforeReadBack", expectStateHasWave: true },
    { name: "afterReadBackBeforeArchive", expectStateHasWave: true },
  ];

  for (const step of steps) {
    const { homeDir, wavesDir, statePath } = makeTempWaveHome(t, `mig-crash-${step.name}`);
    const legacyFile = path.join(wavesDir, "vibesquad.json");
    writeFileSync(legacyFile, liveText);
    const opts = { homeDir, rootDir: homeDir, teamsConfig: { teams: [{ id: "VibeSquad", paths: [homeDir], lanes: [{ id: LANE }] }] } };

    // Before migration lands: CLI wave writes (createWave) refuse WAVE_MIGRATION_REQUIRED.
    await assert.rejects(
      () => createWave({
        wave: "new-wave",
        project: "VibeSquad",
        base: liveParsed.base,
        units: [{ id: "u1", goal: "g", branch: "b1" }],
      }, opts),
      (err) => err?.code === "WAVE_MIGRATION_REQUIRED",
      `createWave must refuse before migration (${step.name})`,
    );

    // Trigger simulated crash at this exact step.
    await assert.rejects(
      () => migrateWaveState({
        ...opts,
        _migrationHooks: {
          [step.name]: () => { throw new Error(`simulated crash at ${step.name}`); },
        },
      }),
      (err) => err?.code === "WAVE_MIGRATION_FAILED",
      `migrateWaveState must surface WAVE_MIGRATION_FAILED on ${step.name}`,
    );

    // Source waves/vibesquad.json MUST stay untouched and NOT archived!
    assert.equal(existsSync(legacyFile), true, `source waves/vibesquad.json must remain after crash at ${step.name}`);
    assert.equal(readFileSync(legacyFile, "utf8"), liveText, `source waves/vibesquad.json must be byte-unchanged (${step.name})`);
    assert.equal(
      readdirSync(wavesDir).some(n => n.includes(".pre-epoch-")),
      false,
      `must not archive before full verification (${step.name})`,
    );

    // Check state.json reflects whether the atomic write happened before the crash.
    const afterCrashState = existsSync(statePath) ? readSchedulerState(opts) : null;
    assert.equal(Boolean(afterCrashState?.waves?.vibesquad), step.expectStateHasWave, `state.waves presence after ${step.name}`);

    // While failed, wave subsystem fails closed: tick refuses WAVE_MIGRATION_FAILED and status shows the error.
    const migStatus = getWaveMigrationStatus(opts);
    assert.equal(migStatus.ok, false);
    assert.equal(migStatus.code, "WAVE_MIGRATION_FAILED");
    const status = schedulerStatus({ ...opts, project: "VibeSquad" });
    assert.equal(status.waveMigration.ok, false);
    assert.equal(status.waveMigration.code, "WAVE_MIGRATION_FAILED");
    const tickRes = await tick("VibeSquad", opts);
    assert.equal(tickRes.ok, false);
    assert.equal(tickRes.code, "WAVE_MIGRATION_FAILED");

    // Recovery: next migrateWaveState completes, verifies read-back equality, and archives legacy file.
    const recovered = await migrateWaveState(opts);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.archivedFiles.length, 1);
    assert.equal(existsSync(legacyFile), false, `legacy file must be archived after recovery (${step.name})`);
    assert.ok(
      readdirSync(wavesDir).some(n => n.startsWith("vibesquad.pre-epoch-") && n.endsWith(".json")),
      `archived .pre-epoch file must exist after recovery (${step.name})`,
    );
    const finalState = readSchedulerState(opts);
    assert.equal(finalState.waves.vibesquad.wave, "tab-cleanup-1222");
    assert.equal(finalState.waves.vibesquad.units.length, liveParsed.units.length);
    assert.equal(getWaveMigrationStatus(opts).ok, true);
  }

  // L1: after copy-based import of tab-cleanup-1222, seed a directionRef-only work row and drive tick, ok, and merge.
  {
    const { homeDir, wavesDir, statePath } = makeTempWaveHome(t, "mig-tab-cleanup-e2e");
    const repoDir = path.join(homeDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, "init", "-b", "main");
    git(repoDir, "config", "user.email", "test@vibesquad.local");
    git(repoDir, "config", "user.name", "VibeSquad Test");
    writeFileSync(path.join(repoDir, "README.md"), "tab-cleanup\n");
    git(repoDir, "add", "README.md");
    git(repoDir, "commit", "-m", "init");
    const baseSha = git(repoDir, "rev-parse", "HEAD");
    git(repoDir, "branch", liveParsed.integrationBranch, baseSha);

    // Copy the live snapshot with our temp repo's baseSha and a runnable pending unit (keeping its id/branch).
    const snapshot = JSON.parse(liveText);
    snapshot.base = baseSha;
    snapshot.promiseRef = "proposal:wave-tab-cleanup-1222";
    const targetUnit = snapshot.units[0];
    targetUnit.status = "pending";
    targetUnit.dependsOnMerge = null;
    targetUnit.workId = null;
    writeFileSync(path.join(wavesDir, "vibesquad.json"), JSON.stringify(snapshot, null, 2));

    // Seed a directionRef-only pre-epoch work row alongside it.
    writeFileSync(statePath, JSON.stringify({
      projects: {},
      work: {
        wrk_tab_legacy_1: {
          workId: "wrk_tab_legacy_1",
          project: "VibeSquad",
          lane: LANE,
          kind: "deliver",
          promiseRef: snapshot.promiseRef,
          authRevision: 1,
          dependencies: [],
          checkpoints: [],
          writerProvenance: [],
          state: "active",
          directionRef: `wave:${snapshot.wave}/${targetUnit.id}`,
        },
      },
      events: [],
      opLog: {},
      opOrder: [],
      pending: {},
    }));

    const opts = {
      homeDir,
      rootDir: repoDir,
      teamsConfig: { teams: [{ id: "VibeSquad", name: "VibeSquad", paths: [repoDir], lanes: [{ id: LANE, controller: "one-chat" }] }] },
      authorizePromiseFn: (_team, _lane, id) => ({
        authorized: true,
        revision: 1,
        kind: "deliver",
        targetSha: baseSha,
        promise: { kind: "deliver", direction: "tab-cleanup" },
        proposal: { id, revision: 1, status: "authorized", targetSha: baseSha, buildAuthorization: { revision: 1, targetSha: baseSha }, choices: [], corrections: [] },
      }),
      appendLog: () => {},
    };

    const mig = await migrateWaveState(opts);
    assert.equal(mig.ok, true);
    assert.ok(mig.migratedWork.includes("wrk_tab_legacy_1"), "directionRef-only row must be backfilled");
    const afterMig = readSchedulerState(opts);
    assert.equal(afterMig.work.wrk_tab_legacy_1.waveRef, `wave:${snapshot.wave}/${targetUnit.id}`);
    assert.equal(afterMig.work.wrk_tab_legacy_1.bindEpoch, 0);

    // Start wave, give fresh owner ok (clearing ownerOkStale), and drive tick -> dispatch -> merge.
    await startWave("VibeSquad", opts);
    await setUnitOwnerOk("VibeSquad", targetUnit.id, { by: "owner", quote: "ship imported unit" }, opts);
    let unitTip = null;
    const tickRes = await tick("VibeSquad", {
      ...opts,
      bootId: "boot-tab-cleanup-e2e",
      maxUnits: 1,
      waveBackend: {
        createWorktree: ({ branch, base }) => {
          const wt = path.join(homeDir, `wt-${branch}`);
          git(repoDir, "worktree", "add", "-b", branch, wt, base);
          return { path: wt };
        },
        dispatch: async (workId, input) => {
          writeFileSync(path.join(input.cwd, "imported.txt"), "done\n");
          git(input.cwd, "add", "imported.txt");
          git(input.cwd, "commit", "-m", "imported unit work");
          unitTip = git(input.cwd, "rev-parse", "HEAD");
          return { ok: true, workId, branch: targetUnit.branch, targetBranch: snapshot.integrationBranch, base: baseSha, tip: unitTip };
        },
      },
    });
    assert.equal(tickRes.ok, true, JSON.stringify(tickRes));
    const afterTick = readSchedulerState(opts).waves.vibesquad;
    const mergedUnit = afterTick.units.find(u => u.id === targetUnit.id);
    assert.equal(mergedUnit.status, "merged", mergedUnit.reason);
    assert.equal(mergedUnit.tip, unitTip);
    assert.equal(git(repoDir, "rev-parse", snapshot.integrationBranch), unitTip);
  }
});

test("M2/H1: state/file disagreement leaves both untouched, refuses grants, tick, and CLI writes with WAVE_STORE_CONFLICT, and flags needs-owner in status", async (t) => {
  const liveText = loadVendoredWaveSnapshotText();
  const liveParsed = JSON.parse(liveText);
  const { homeDir, wavesDir, statePath } = makeTempWaveHome(t, "mig-conflict");
  const legacyFile = path.join(wavesDir, "vibesquad.json");
  writeFileSync(legacyFile, liveText);

  // Seed a disagreeing state.waves.vibesquad alongside the live waves/vibesquad.json file.
  const conflictingState = {
    projects: {},
    work: {
      wrk_conflict_1: {
        workId: "wrk_conflict_1",
        project: "VibeSquad",
        lane: LANE,
        kind: "deliver",
        promiseRef: null,
        authRevision: 1,
        dependencies: [],
        checkpoints: [],
        writerProvenance: [],
        state: "active",
        waveRef: "wave:other-wave/u1",
        bindEpoch: 0,
        superseded: false,
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {
      vibesquad: {
        wave: "other-wave",
        project: "VibeSquad",
        lane: LANE,
        base: liveParsed.base,
        integrationBranch: "integration/other-wave",
        promiseRef: null,
        runId: "run-other",
        units: [{ id: "u1", goal: "Different wave", branch: "other-b1", files: [], doneCheck: "", ownerOk: null, status: "pending", bindEpoch: 0, spawnClaim: null }],
        events: [],
      },
    },
  };
  writeFileSync(statePath, JSON.stringify(conflictingState) + "\n");
  const opts = {
    homeDir,
    rootDir: homeDir,
    env: {},
    teamsConfig: { teams: [{ id: "VibeSquad", paths: [homeDir], lanes: [{ id: LANE }] }] },
  };

  // Run migrateWaveState: must leave BOTH untouched and NOT archive the legacy file!
  const mig = await migrateWaveState(opts);
  assert.equal(mig.ok, true);
  assert.equal(mig.archivedFiles.length, 0, "disagreeing legacy file must NEVER be archived");
  assert.equal(existsSync(legacyFile), true, "legacy waves/vibesquad.json must remain on disk");
  assert.equal(readFileSync(legacyFile, "utf8"), liveText, "legacy waves/vibesquad.json must remain byte-unchanged");
  assert.equal(readSchedulerState(opts).waves.vibesquad.wave, "other-wave", "state.waves.vibesquad must remain untouched");
  assert.equal(mig.conflicts.vibesquad.code, "WAVE_STORE_CONFLICT");
  assert.equal(mig.conflicts.vibesquad.status, "needs-owner");

  // Status flags needs-owner with WAVE_STORE_CONFLICT.
  const st = schedulerStatus({ ...opts, project: "VibeSquad" });
  assert.equal(st.waveMigration.conflicts.vibesquad.code, "WAVE_STORE_CONFLICT");
  assert.ok(
    st.ownerChecks.some(c => c.code === "WAVE_STORE_CONFLICT" && c.status === "needs-owner" && c.project === "vibesquad"),
    `expected needs-owner WAVE_STORE_CONFLICT in ownerChecks; saw ${JSON.stringify(st.ownerChecks)}`,
  );
  const ws = waveStatus("VibeSquad", opts);
  assert.equal(ws.needsOwner, true);
  assert.equal(ws.conflict.code, "WAVE_STORE_CONFLICT");

  // Grants refuse WAVE_STORE_CONFLICT.
  const stateNow = readSchedulerState(opts);
  assert.throws(
    () => assertWaveWorkPromise(stateNow, stateNow.work.wrk_conflict_1, undefined, { homeDir }),
    (err) => err?.code === "WAVE_STORE_CONFLICT" && err?.status === 409,
  );

  // Tick refuses WAVE_STORE_CONFLICT.
  const tickRes = await tick("VibeSquad", opts);
  assert.equal(tickRes.ok, false);
  assert.equal(tickRes.code, "WAVE_STORE_CONFLICT");

  // CLI wave writes refuse WAVE_STORE_CONFLICT.
  await assert.rejects(
    () => createWave({ wave: "third-wave", project: "VibeSquad", base: liveParsed.base, units: [{ id: "u1", goal: "g", branch: "b3" }] }, opts),
    (err) => err?.code === "WAVE_STORE_CONFLICT",
  );
  await assert.rejects(
    () => startWave("VibeSquad", opts),
    (err) => err?.code === "WAVE_STORE_CONFLICT",
  );
  await assert.rejects(
    () => setUnitOwnerOk("VibeSquad", "u1", { by: "owner", quote: "ok" }, opts),
    (err) => err?.code === "WAVE_STORE_CONFLICT",
  );
  await assert.rejects(
    () => removeWave("VibeSquad", opts),
    (err) => err?.code === "WAVE_STORE_CONFLICT",
  );
});

test("M2/H2: corrupt waves file keeps real serve.mjs child alive on /api/health while wave routes refuse WAVE_MIGRATION_FAILED", async (t) => {
  const { homeDir, wavesDir } = makeTempWaveHome(t, "mig-corrupt-serve");
  const corruptFile = path.join(wavesDir, "vibesquad.json");
  const corruptText = "{ not-valid-json";
  writeFileSync(corruptFile, corruptText);

  const port = await getFreePort();
  const child = spawn(process.execPath, [serveScript], {
    env: {
      ...process.env,
      VIBESQUAD_HOME: homeDir,
      VIBESQUAD_PORT: String(port),
      VIBESQUAD_LAN: "0",
      VIBESQUAD_START_RUNNER: "0",
      VS_RUNNER_HOOKS: "0",
      VS_QUOTA_ALERT: "0",
      VS_USAGE_WEEKLY: "0",
      VS_CREDIT_GUARD: "0",
      VS_GO_USAGE: "0",
      VS_GROK_USAGE: "0",
      VS_USAGE_WARM: "0",
      VS_TOKEN_WATCH: "0",
      VS_TOKEN_FLAG_SWEEP: "0",
      VS_SEAT_RECOVERY: "0",
      VS_DISK_ALARM: "0",
      VS_IDLE_KICK: "0",
      VS_TEMP_TTL: "0",
      VS_WORKTREE_AUTOSWEEP: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGTERM");
  });

  // Server MUST boot and never crash-loop on corrupt wave file.
  await waitForOutput(child, /VibeSquad serving/);

  // /api/health answers (200 when dist/index.html is built, or 503 distReady:false in an unbuilt worktree — either way the server is alive and serving health JSON).
  const health = await httpJson(port, "GET", "/api/health");
  assert.ok(
    health.status === 200 || (health.status === 503 && health.json?.distReady === false),
    `expected /api/health alive response, got ${health.status}: ${health.body}`,
  );
  assert.equal(health.json?.port, port);

  // Wave routes refuse with WAVE_MIGRATION_FAILED.
  const token = readLocalToken(localTokenPath(homeDir));
  const authHeaders = { [LOCAL_TOKEN_HEADER]: token };
  const waveGet = await httpJson(port, "GET", "/__vibesquad/scheduler/waves/vibesquad", { headers: authHeaders });
  assert.equal(waveGet.status, 503, `expected wave GET 503, got ${waveGet.status}: ${waveGet.body}`);
  assert.equal(waveGet.json?.code, "WAVE_MIGRATION_FAILED");

  const waveTick = await httpJson(port, "POST", "/__vibesquad/scheduler/waves/vibesquad/tick", { headers: authHeaders, body: {} });
  assert.equal(waveTick.status, 503, `expected wave tick POST 503, got ${waveTick.status}: ${waveTick.body}`);
  assert.equal(waveTick.json?.code, "WAVE_MIGRATION_FAILED");

  // Scheduler status surfaces the migration failure visibly.
  const statusRes = await httpJson(port, "GET", "/__vibesquad/scheduler/status", { headers: authHeaders });
  assert.equal(statusRes.status, 200, `expected status 200, got ${statusRes.status}: ${statusRes.body}`);
  assert.equal(statusRes.json?.waveMigration?.ok, false);
  assert.equal(statusRes.json?.waveMigration?.code, "WAVE_MIGRATION_FAILED");
  assert.ok(
    statusRes.json?.ownerChecks?.some(c => c.code === "WAVE_MIGRATION_FAILED"),
    `expected WAVE_MIGRATION_FAILED in ownerChecks; saw ${JSON.stringify(statusRes.json?.ownerChecks)}`,
  );

  // Corrupt source file stays in place completely untouched.
  assert.equal(existsSync(corruptFile), true);
  assert.equal(readFileSync(corruptFile, "utf8"), corruptText);
});

test("M1/M2: cancel failure keeps spawnClaim cancel-pending, refuses grants, surfaces in status, and later tick retry clears claim and merges", async (t) => {
  const f = waveFixture({ units: 1 });
  t.after(f.cleanup);

  await f.create();
  await f.ok("u1");
  await f.start();

  const agents = new Map();
  let cancelAttempts = 0;
  let allowCancel = false;
  let firedMidSpawnOk = false;

  const spawnWorker = async ({ cwd, profile, labels }) => {
    const id = `rn-cancel-${agents.size + 1}`;
    const writer = profile === "Implement";
    if (writer && !firedMidSpawnOk) {
      firedMidSpawnOk = true;
      await setUnitOwnerOk(WAVE_PROJECT, "u1", { by: "owner", quote: "mid-spawn re-ok for cancel-fail test" }, f.opts);
      agents.set(id, { id, status: "running", labels: { ...labels, profile, role: "worker" }, provider: "codex", model: "gpt-5.4" });
      return { id };
    }
    if (writer) {
      writeFileSync(path.join(cwd, `${labels["vs.work-id"]}.txt`), `${id}\n`);
      f.git("-C", cwd, "add", "-A");
      f.git("-C", cwd, "commit", "-qm", id);
    }
    agents.set(id, {
      id,
      status: "idle",
      labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude",
      model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: {
        createdRespawnOf: null,
        respawnOfMalformed: false,
        respawnOfMutated: false,
        createdRespawnedAs: false,
        respawnedAsMutated: false,
        targetStampSeen: false,
      },
    });
    return { id };
  };

  const backend = {
    listAgents: async () => [...agents.values()],
    waitForFinish: async (id) => ({ status: "idle", agent: agents.get(id) }),
    cancelAgent: async (id) => {
      cancelAttempts++;
      if (!allowCancel) throw new Error("runner transient 503 during cancel");
      agents.delete(id);
    },
    fetchAgentTimeline: async (id) => {
      const l = agents.get(id).labels;
      return { entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${l["vs.review-base"]}..${l["vs.review-tip"]}` } }] };
    },
  };

  delete f.opts.waveBackend.dispatch;

  // Tick 1: mid-spawn ok supersedes row; cancelAgent throws -> spawnClaim stays cancel-pending with lateAgentId.
  const tick1 = await f.tick({ backend, spawnWorker });
  assert.equal(tick1.ok, false);
  assert.equal(tick1.code, "WAVE_WORK_SUPERSEDED");
  assert.equal(cancelAttempts, 1);

  const pendingClaim = f.state().waves[WAVE_PROJECT].units[0].spawnClaim;
  assert.ok(pendingClaim, "spawnClaim must be kept when cancel fails");
  assert.equal(pendingClaim.status, "cancel-pending");
  assert.equal(pendingClaim.cancelPending, true);
  assert.equal(pendingClaim.lateAgentId, "rn-cancel-1");
  assert.match(pendingClaim.lastCancelError, /transient 503/);
  assert.equal(pendingClaim.cancelAttempts, 1);

  // Visible in schedulerStatus and waveStatus.
  const st = schedulerStatus({ ...f.opts, project: WAVE_PROJECT });
  assert.equal(st.wavePendingCancels.length, 1);
  assert.equal(st.wavePendingCancels[0].lateAgentId, "rn-cancel-1");
  assert.equal(st.wavePendingCancels[0].status, "cancel-pending");
  assert.ok(st.ownerChecks.some(c => c.kind === "wave-cancel-pending" && c.lateAgentId === "rn-cancel-1"));
  const ws = waveStatus(WAVE_PROJECT, f.opts);
  assert.equal(ws.pendingCancels.length, 1);
  assert.equal(ws.pendingCancels[0].lateAgentId, "rn-cancel-1");

  // Tick 2: cancel STILL fails -> retry attempted, claim stays cancel-pending, grant refused WAVE_SPAWN_UNSETTLED.
  const tick2 = await f.tick({ backend, spawnWorker });
  assert.equal(tick2.ok, false);
  assert.equal(tick2.code, "WAVE_SPAWN_UNSETTLED");
  assert.equal(cancelAttempts, 2);
  assert.equal(f.state().waves[WAVE_PROJECT].units[0].spawnClaim.cancelPending, true);
  assert.equal(f.state().waves[WAVE_PROJECT].units[0].spawnClaim.cancelAttempts, 2);
  assert.equal(agents.size, 1, "no new worker may be spawned while cancel-pending");

  // Tick 3: cancel now succeeds -> retry clears spawnClaim, unit dispatches on bindEpoch 2, and merges cleanly!
  allowCancel = true;
  const tick3 = await f.tick({ backend, spawnWorker });
  assert.equal(tick3.ok, true, JSON.stringify(tick3));
  assert.equal(cancelAttempts, 3);
  const u1 = f.unit("u1");
  assert.equal(u1.status, "merged", u1.reason);
  assert.equal(u1.spawnClaim, null);
  assert.equal(u1.bindEpoch, 2);
  assert.equal(f.ref(f.integration), u1.tip);
  assert.equal(schedulerStatus({ ...f.opts, project: WAVE_PROJECT }).wavePendingCancels.length, 0);
});

test("L2: createWork defaults bindEpoch from unit or 0 whenever waveRef is set via directionRef", async (t) => {
  const { opts } = makeFixture(t);
  await mutateWave("wave-seed", PROJECT, opts, (state) => {
    state.waves[PROJECT] = {
      wave: WAVE,
      project: PROJECT,
      lane: LANE,
      base: "a".repeat(40),
      integrationBranch: INTEGRATION,
      promiseRef: PROMISE_REF,
      runId: "run-l2",
      units: [
        { id: "u1", goal: "g1", branch: "b1", files: [], doneCheck: "", ownerOk: null, status: "pending", bindEpoch: 3, spawnClaim: null },
      ],
      events: [],
    };
  });

  // When unit exists in state.waves, bindEpoch defaults from unit.bindEpoch (3).
  const wExisting = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    directionRef: `wave:${WAVE}/u1`,
    nextAction: "test unit epoch default",
  }, opts);
  assert.equal(wExisting.waveRef, `wave:${WAVE}/u1`);
  assert.equal(wExisting.bindEpoch, 3);
  assert.equal(wExisting.superseded, false);

  // When unit does not exist in state.waves, bindEpoch defaults to 0.
  const wUnknown = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    directionRef: `wave:${WAVE}/u-missing`,
    nextAction: "test fallback 0 default",
  }, opts);
  assert.equal(wUnknown.waveRef, `wave:${WAVE}/u-missing`);
  assert.equal(wUnknown.bindEpoch, 0);
  assert.equal(wUnknown.superseded, false);
});

test("L1: wave migration tests use vendored fixture under test/fixtures/ and never read live ~/.vibesquad waves file", () => {
  assert.equal(existsSync(VENDORED_WAVE_FIXTURE), true, "vendored fixture must exist under test/fixtures/");
  const parsed = JSON.parse(loadVendoredWaveSnapshotText());
  assert.equal(parsed.wave, "tab-cleanup-1222");
  assert.equal(parsed.project, "VibeSquad");
  assert.ok(Array.isArray(parsed.units) && parsed.units.length >= 1);

  const testSource = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const liveJoinRe = new RegExp(`path\\.join\\(\\s*homedir\\(\\)\\s*,\\s*["']\\.${"vibesquad"}["']`);
  assert.equal(
    liveJoinRe.test(testSource),
    false,
    "test/wave-bind-epoch-cas.test.mjs must never read from live home waves directory",
  );
  assert.equal(
    testSource.includes("LIVE_WAVE_" + "SOURCE"),
    false,
    "live wave source constant must be removed in favor of VENDORED_WAVE_FIXTURE",
  );
});

async function startDispatchTestServer(t, { repoDir, homeDir, teamsConfig, authorizePromiseFn, spawnWorker, backend }) {
  const token = getLocalToken();
  writeFileSync(localTokenPath(homeDir), token + "\n", { mode: 0o600 });
  const api = createVibesquadMiddleware(repoDir, {
    homeDir,
    teamsConfig,
    authorizePromiseFn,
    backend: backend ?? { listAgents: async () => [], hookHost: async () => true },
    spawnWorker,
  });
  const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  return { port, token, fetch: makeNo4180Fetch(port) };
}

async function seedMigratedStaleOkFixture(t) {
  const fx = makeFixture(t);
  const { homeDir, baseSha, opts } = fx;
  const statePath = path.join(homeDir, "studio-scheduler", "state.json");
  const legacyWaveFile = wavePath(PROJECT, opts);
  mkdirSync(path.dirname(legacyWaveFile), { recursive: true });
  const token = getLocalToken();
  writeFileSync(localTokenPath(homeDir), token + "\n", { mode: 0o600 });

  const okAt = "2026-12-20T00:00:00.000Z";
  const okQuote = "legacy pre-epoch ok";
  const preEpochWave = {
    wave: WAVE,
    project: PROJECT,
    lane: LANE,
    base: baseSha,
    integrationBranch: INTEGRATION,
    promiseRef: PROMISE_REF,
    runId: "run-legacy",
    units: [
      {
        id: "u1",
        goal: "Legacy unit",
        branch: "u1-branch",
        files: ["README.md"],
        doneCheck: "",
        ownerOk: null,
        promiseRef: PROMISE_REF,
        status: "running",
        workId: "wrk_legacy_a1b2c3",
      },
    ],
    events: [],
  };
  const okObj = { by: "owner", at: okAt, quote: okQuote };
  const realSig = signWaveOwnerOk(token, preEpochWave, { ...preEpochWave.units[0], bindEpoch: 0 }, okObj);
  preEpochWave.units[0].ownerOk = { ...okObj, sig: realSig };
  writeFileSync(legacyWaveFile, JSON.stringify(preEpochWave));

  writeFileSync(statePath, JSON.stringify({
    projects: { [PROJECT]: { project: PROJECT, posture: "maintain", controllerRun: { runId: "run-legacy", mintedAt: okAt } } },
    work: {
      wrk_legacy_a1b2c3: {
        workId: "wrk_legacy_a1b2c3",
        project: PROJECT,
        lane: LANE,
        kind: "deliver",
        promiseRef: PROMISE_REF,
        authRevision: 1,
        targetSha: baseSha,
        nextAction: "Legacy unit",
        dependencies: [],
        checkpoints: [],
        writerProvenance: [],
        state: "active",
        directionRef: `wave:${WAVE}/u1`,
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
  }));

  const mig = await migrateWaveState(opts);
  assert.equal(mig.changed, true);
  const st = readSchedulerState(opts);
  assert.equal(st.waves[PROJECT].units[0].ownerOkStale, true);
  assert.equal(ownerOkValid(st.waves[PROJECT], st.waves[PROJECT].units[0], opts), false);
  return { ...fx, workId: "wrk_legacy_a1b2c3", runId: "run-legacy" };
}

test("H1(a): migrated stale-ok and missing-ok wave rows are refused at dispatchUnit and HTTP POST /work/:id/dispatch with waiting-ok", async (t) => {
  const { repoDir, homeDir, unitCwd, opts, workId, runId } = await seedMigratedStaleOkFixture(t);
  let spawnCount = 0;
  const spawnWorker = async () => {
    spawnCount++;
    return { id: "agent-should-not-spawn" };
  };

  // 1) dispatchUnit refuses migrated stale-ok row with waiting-ok (409) and never spawns.
  await assert.rejects(
    () => dispatchUnit(workId, { targetBranch: INTEGRATION, cwd: unitCwd, runId }, {
      ...opts,
      spawnWorker,
      backend: {},
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  assert.equal(spawnCount, 0);

  // 2) HTTP POST /__vibesquad/scheduler/work/:id/dispatch through real middleware refuses stale-ok row with 409 waiting-ok.
  const { port, token } = await startDispatchTestServer(t, {
    repoDir,
    homeDir,
    teamsConfig: opts.teamsConfig,
    authorizePromiseFn: opts.authorizePromiseFn,
    spawnWorker,
  });
  const resStale = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch: INTEGRATION, runId }),
  });
  const bodyStale = await resStale.json();
  assert.equal(resStale.status, 409, JSON.stringify(bodyStale));
  assert.equal(bodyStale.ok, false);
  assert.equal(bodyStale.code, "waiting-ok");
  assert.equal(spawnCount, 0);

  // 3) Missing ownerOk (ownerOk: null) is also refused at both dispatchUnit and HTTP POST /work/:id/dispatch with waiting-ok.
  await mutateWave("wave-clear-ok-direct", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].ownerOk = null;
    delete state.waves[PROJECT].units[0].ownerOkStale;
  });
  await assert.rejects(
    () => dispatchUnit(workId, { targetBranch: INTEGRATION, cwd: unitCwd, runId }, {
      ...opts,
      spawnWorker,
      backend: {},
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  const resMissing = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch: INTEGRATION, runId }),
  });
  const bodyMissing = await resMissing.json();
  assert.equal(resMissing.status, 409, JSON.stringify(bodyMissing));
  assert.equal(bodyMissing.ok, false);
  assert.equal(bodyMissing.code, "waiting-ok");
  assert.equal(spawnCount, 0);
});

test("H1(b): before(agent.create) hook refuses spawn for stale-ok and missing-ok wave rows with waiting-ok", async (t) => {
  const { opts, workId, runId } = await seedMigratedStaleOkFixture(t);

  // Seed an open dispatch attempt + matching spawnClaim so we also test the opts.dispatchAttempt hook branch.
  const attemptId = "att-stale-ok-1";
  await mutateWave("wave-seed-attempt", PROJECT, opts, (state) => {
    const w = state.work[workId];
    w.dispatch = {
      cwd: "/tmp/unused",
      targetBranch: INTEGRATION,
      revision: 1,
      targetSha: w.targetSha,
      nextAction: w.nextAction,
      branch: "u1-branch",
      base: w.targetSha,
      attempts: [{ id: attemptId, profile: "Implement", tip: w.targetSha, ts: "2026-12-24T00:00:00.000Z", runId }],
    };
    state.waves[PROJECT].units[0].spawnClaim = {
      id: attemptId,
      workId,
      epoch: 0,
      claimedAt: "2026-12-24T00:00:00.000Z",
    };
  });

  // Stale-ok: both dispatchAttempt and explicit workId hook checks refuse with waiting-ok.
  await assert.rejects(
    () => assertStudioSpawnLocked({
      ...opts,
      team: PROJECT,
      lane: LANE,
      role: "worker",
      profile: "Implement",
      workId,
      promiseRef: PROMISE_REF,
      dispatchAttempt: attemptId,
      controllerRun: runId,
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  await assert.rejects(
    () => assertStudioSpawnLocked({
      ...opts,
      team: PROJECT,
      lane: LANE,
      role: "worker",
      profile: "Implement",
      workId,
      promiseRef: PROMISE_REF,
      targetBranch: INTEGRATION,
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );

  // Missing-ok (ownerOk: null): both hook branches refuse with waiting-ok.
  await mutateWave("wave-clear-ok-hook", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].ownerOk = null;
    delete state.waves[PROJECT].units[0].ownerOkStale;
  });
  await assert.rejects(
    () => assertStudioSpawnLocked({
      ...opts,
      team: PROJECT,
      lane: LANE,
      role: "worker",
      profile: "Implement",
      workId,
      promiseRef: PROMISE_REF,
      dispatchAttempt: attemptId,
      controllerRun: runId,
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  const gate = await checkStudioSpawnGateLocked({
    ...opts,
    team: PROJECT,
    lane: LANE,
    role: "worker",
    profile: "Implement",
    workId,
    promiseRef: PROMISE_REF,
    targetBranch: INTEGRATION,
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.code, "waiting-ok");
});

test("H1(c): wave unit with a fresh valid ownerOk dispatches via dispatchUnit, HTTP POST /work/:id/dispatch, and passes the spawn hook", async (t) => {
  const { repoDir, homeDir, unitCwd, opts, runId } = await seedMigratedStaleOkFixture(t);

  // Grant a fresh owner ok (clears ownerOkStale, bumps bindEpoch -> 1, signs new HMAC).
  await setUnitOwnerOk(PROJECT, "u1", { by: "owner", quote: "fresh ok" }, opts);
  const freshEpoch = readSchedulerState(opts).waves[PROJECT].units[0].bindEpoch;
  assert.equal(freshEpoch, 1);

  const freshWork = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    promiseRef: PROMISE_REF,
    state: "active",
    nextAction: "Legacy unit with fresh ok",
    directionRef: `wave:${WAVE}/u1`,
    waveRef: `wave:${WAVE}/u1`,
    bindEpoch: freshEpoch,
  }, opts);
  await mutateWave("wave-link-fresh", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].workId = freshWork.workId;
  });

  // 1) dispatchUnit grants and passes the spawn hook inside spawnWorker.
  let hookPassed = false;
  await assert.rejects(
    () => dispatchUnit(freshWork.workId, { targetBranch: INTEGRATION, cwd: unitCwd, runId }, {
      ...opts,
      spawnWorker: async (args) => {
        const allowedId = await assertStudioSpawnLocked({
          ...opts,
          team: PROJECT,
          lane: LANE,
          role: "worker",
          profile: "Implement",
          workId: freshWork.workId,
          promiseRef: PROMISE_REF,
          dispatchAttempt: args.labels["vs.scheduler-attempt"],
          controllerRun: runId,
        });
        assert.equal(allowedId, freshWork.workId);
        hookPassed = true;
        return { id: "agent-fresh-1" };
      },
      backend: {
        waitForFinish: async () => { throw Object.assign(new Error("STOP_AFTER_GRANT"), { code: "STOP_AFTER_GRANT" }); },
      },
    }),
    (err) => err?.code === "STOP_AFTER_GRANT",
  );
  assert.equal(hookPassed, true);

  // 2) HTTP POST /__vibesquad/scheduler/work/:id/dispatch succeeds for a fresh valid ok row.
  await setUnitOwnerOk(PROJECT, "u1", { by: "owner", quote: "fresh ok for http" }, opts);
  const httpEpoch = readSchedulerState(opts).waves[PROJECT].units[0].bindEpoch;
  const httpWork = await createWork({
    project: PROJECT,
    lane: LANE,
    kind: "deliver",
    promiseRef: PROMISE_REF,
    state: "active",
    nextAction: "HTTP fresh ok unit",
    directionRef: `wave:${WAVE}/u1`,
    waveRef: `wave:${WAVE}/u1`,
    bindEpoch: httpEpoch,
  }, opts);
  await mutateWave("wave-link-http", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].workId = httpWork.workId;
  });

  let httpSpawned = false;
  const { port, token } = await startDispatchTestServer(t, {
    repoDir,
    homeDir,
    teamsConfig: opts.teamsConfig,
    authorizePromiseFn: opts.authorizePromiseFn,
    spawnWorker: async () => {
      httpSpawned = true;
      return { id: "agent-http-fresh-1" };
    },
    backend: {
      hookHost: async () => true,
      waitForFinish: async () => { throw Object.assign(new Error("STOP_HTTP_GRANT"), { code: "STOP_HTTP_GRANT" }); },
    },
  });
  const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${httpWork.workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch: INTEGRATION, runId }),
  });
  // spawnWorker ran and settled; waitForFinish threw STOP_HTTP_GRANT (500), proving grant + spawn succeeded.
  assert.equal(httpSpawned, true, `expected spawnWorker to run (HTTP ${res.status})`);
});

test("H1(d): non-wave work row dispatches via dispatchUnit, HTTP POST /work/:id/dispatch, and passes the spawn hook without any ownerOk", async (t) => {
  const { dir, repoDir, homeDir, baseSha, opts } = makeFixture(t);
  const runId = await setControllerRun(PROJECT, "mint", opts);
  const nonWaveLane = "build";
  const nonWaveTarget = "dev";
  const nonWaveCwd = path.join(dir, "wt-nonwave");
  git(repoDir, "branch", nonWaveTarget, baseSha);
  git(repoDir, "worktree", "add", "-b", "feat/non-wave", nonWaveCwd, nonWaveTarget);

  const teamsConfig = {
    teams: [
      {
        id: PROJECT,
        name: PROJECT,
        paths: [repoDir],
        lanes: [
          { id: LANE, controller: "one-chat" },
          { id: nonWaveLane, controller: "one-chat" },
        ],
      },
    ],
  };
  const nonWaveOpts = { ...opts, teamsConfig };

  const nonWaveWork = await createWork({
    project: PROJECT,
    lane: nonWaveLane,
    kind: "deliver",
    promiseRef: "proposal:non-wave-1",
    state: "active",
    nextAction: "Build non-wave feature",
  }, nonWaveOpts);

  // 1) dispatchUnit grants and passes the spawn hook without any wave or ownerOk.
  let hookPassed = false;
  await assert.rejects(
    () => dispatchUnit(nonWaveWork.workId, { targetBranch: nonWaveTarget, cwd: nonWaveCwd, runId }, {
      ...nonWaveOpts,
      spawnWorker: async (args) => {
        const allowedId = await assertStudioSpawnLocked({
          ...nonWaveOpts,
          team: PROJECT,
          lane: nonWaveLane,
          role: "worker",
          profile: "Implement",
          workId: nonWaveWork.workId,
          promiseRef: "proposal:non-wave-1",
          dispatchAttempt: args.labels["vs.scheduler-attempt"],
          controllerRun: runId,
        });
        assert.equal(allowedId, nonWaveWork.workId);
        hookPassed = true;
        return { id: "agent-nonwave-1" };
      },
      backend: {
        waitForFinish: async () => { throw Object.assign(new Error("STOP_NONWAVE"), { code: "STOP_NONWAVE" }); },
      },
    }),
    (err) => err?.code === "STOP_NONWAVE",
  );
  assert.equal(hookPassed, true);

  // 2) HTTP POST /__vibesquad/scheduler/work/:id/dispatch also grants and spawns a non-wave work row.
  const fx2 = makeFixture(t);
  const runId2 = await setControllerRun(PROJECT, "mint", fx2.opts);
  const nonWaveCwd2 = path.join(fx2.dir, "wt-nonwave-2");
  git(fx2.repoDir, "branch", nonWaveTarget, fx2.baseSha);
  git(fx2.repoDir, "worktree", "add", "-b", "feat/non-wave-2", nonWaveCwd2, nonWaveTarget);
  const teamsConfig2 = {
    teams: [
      {
        id: PROJECT,
        name: PROJECT,
        paths: [fx2.repoDir],
        lanes: [{ id: nonWaveLane, controller: "one-chat" }],
      },
    ],
  };
  const nonWaveWork2 = await createWork({
    project: PROJECT,
    lane: nonWaveLane,
    kind: "deliver",
    promiseRef: "proposal:non-wave-2",
    state: "active",
    nextAction: "Build non-wave feature via HTTP",
  }, { ...fx2.opts, teamsConfig: teamsConfig2 });
  let httpSpawned = false;
  const { port, token } = await startDispatchTestServer(t, {
    repoDir: fx2.repoDir,
    homeDir: fx2.homeDir,
    teamsConfig: teamsConfig2,
    authorizePromiseFn: fx2.opts.authorizePromiseFn,
    spawnWorker: async () => {
      httpSpawned = true;
      return { id: "agent-nonwave-http-1" };
    },
    backend: {
      hookHost: async () => true,
      waitForFinish: async () => { throw Object.assign(new Error("STOP_NONWAVE_HTTP"), { code: "STOP_NONWAVE_HTTP" }); },
    },
  });
  const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${nonWaveWork2.workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: nonWaveCwd2, targetBranch: nonWaveTarget, runId: runId2 }),
  });
  assert.equal(httpSpawned, true, `expected non-wave HTTP dispatch to spawn (HTTP ${res.status})`);
});

test("H1-matrix(http): HTTP POST /work/:id/dispatch refuses superseded and stale-epoch wave rows with 409", async (t) => {
  const { repoDir, homeDir, unitCwd, baseSha, opts } = makeFixture(t);
  const { runId, work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
  let spawnCount = 0;
  const { port, token } = await startDispatchTestServer(t, {
    repoDir,
    homeDir,
    teamsConfig: opts.teamsConfig,
    authorizePromiseFn: opts.authorizePromiseFn,
    spawnWorker: async () => { spawnCount++; return { id: "agent-nope" }; },
  });

  // Case A: stale-epoch row (unit bindEpoch bumped past work.bindEpoch, row not marked superseded).
  await mutateWave("wave-bump-epoch-only", PROJECT, opts, (state) => {
    const w = state.waves[PROJECT];
    const u = w.units[0];
    u.bindEpoch = 2;
    const ok = { by: "owner", at: "2026-12-24T00:00:02.000Z", quote: "ok e2" };
    u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
  });
  const resEpoch = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${work.workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch: INTEGRATION, runId }),
  });
  const bodyEpoch = await resEpoch.json();
  assert.equal(resEpoch.status, 409, JSON.stringify(bodyEpoch));
  assert.equal(bodyEpoch.code, "WAVE_EPOCH_STALE");

  // Case B: superseded row (via setUnitOwnerOk).
  await setUnitOwnerOk(PROJECT, "u1", { by: "owner", quote: "supersede via ok" }, opts);
  const resSup = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${work.workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch: INTEGRATION, runId }),
  });
  const bodySup = await resSup.json();
  assert.equal(resSup.status, 409, JSON.stringify(bodySup));
  assert.equal(bodySup.code, "WAVE_WORK_SUPERSEDED");
  assert.equal(spawnCount, 0);
});

test("H1-matrix(cli): CLI vs scheduler work dispatch and wave tick refuse missing-ok, stale-ok, and superseded/stale-epoch wave rows over HTTP", async (t) => {
  const { repoDir, homeDir, unitCwd, opts, workId, runId } = await seedMigratedStaleOkFixture(t);
  let spawnCount = 0;
  const { port, fetch: guardedFetch } = await startDispatchTestServer(t, {
    repoDir,
    homeDir,
    teamsConfig: opts.teamsConfig,
    authorizePromiseFn: opts.authorizePromiseFn,
    spawnWorker: async () => { spawnCount++; return { id: "agent-cli-nope" }; },
  });
  const cliCtx = {
    env: { VIBESQUAD_HOME: homeDir, VIBESQUAD_PORT: String(port) },
    rootDir: repoDir,
    fetch: guardedFetch,
  };
  const runCli = async (...argv) => {
    const flags = parseArgs(["scheduler", ...argv, "--json"]);
    flags._.shift();
    let buf = "";
    await commandScheduler(flags, cliCtx, s => { buf += s; });
    return JSON.parse(buf);
  };

  // (2) stale-ok: CLI work dispatch refuses waiting-ok; CLI wave tick does not spawn and emits waiting-ok.
  await assert.rejects(
    () => runCli("work", "dispatch", workId, "--cwd", unitCwd, "--target-branch", INTEGRATION, "--run-id", runId),
    /waiting-ok|owner ok is missing or stale|409/,
  );
  const tickStaleOut = await runCli("wave", "tick", PROJECT);
  assert.equal(tickStaleOut.ok, true);
  assert.equal(tickStaleOut.idle, "no-runnable-unit");
  assert.ok(tickStaleOut.events.some(e => e.event === "waiting-ok" && e.unit === "u1"));

  // (1) missing-ok: CLI work dispatch refuses waiting-ok; CLI wave tick emits waiting-ok.
  await mutateWave("wave-cli-clear-ok", PROJECT, opts, (state) => {
    state.waves[PROJECT].units[0].ownerOk = null;
    delete state.waves[PROJECT].units[0].ownerOkStale;
  });
  await assert.rejects(
    () => runCli("work", "dispatch", workId, "--cwd", unitCwd, "--target-branch", INTEGRATION, "--run-id", runId),
    /waiting-ok|owner ok is missing or stale|409/,
  );
  const tickMissingOut = await runCli("wave", "tick", PROJECT);
  assert.equal(tickMissingOut.ok, true);
  assert.equal(tickMissingOut.idle, "no-runnable-unit");

  // (3) superseded row: fresh ok supersedes workId -> CLI work dispatch refuses WAVE_WORK_SUPERSEDED.
  await setUnitOwnerOk(PROJECT, "u1", { by: "owner", quote: "fresh ok supersedes old work" }, opts);
  await assert.rejects(
    () => runCli("work", "dispatch", workId, "--cwd", unitCwd, "--target-branch", INTEGRATION, "--run-id", runId),
    /WAVE_WORK_SUPERSEDED|409/,
  );
  assert.equal(spawnCount, 0);
});

test("H1-matrix(retry-resume): pending resume, retryCap re-dispatch, and post-spawn settle refuse missing-ok, stale-ok, and superseded/stale-epoch wave rows", async (t) => {
  const { baseSha, unitCwd, opts } = makeFixture(t);
  const { runId, work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
  const token = readLocalToken(localTokenPath(opts.homeDir));

  // Helper to seed an existing dispatch state (either pending attempt or failed attempt ready for retryCap re-dispatch).
  const seedAttempt = async (outcome) => {
    await mutateWave("wave-seed-retry-resume", PROJECT, opts, (state) => {
      const w = state.work[work.workId];
      const u = state.waves[PROJECT].units[0];
      u.bindEpoch = 1;
      u.workId = work.workId;
      w.bindEpoch = 1;
      delete w.superseded;
      w.dispatch = {
        cwd: unitCwd,
        targetBranch: INTEGRATION,
        revision: 1,
        targetSha: baseSha,
        retryCap: 2,
        stakes: "normal",
        stakesReason: undefined,
        nextAction: w.nextAction,
        branch: "u1-branch",
        base: baseSha,
        priorRetries: 0,
        attempts: [{
          id: "att-prior-1",
          profile: "Implement",
          tip: baseSha,
          ts: "2026-12-24T00:00:00.000Z",
          runId,
          agentId: "agent-prior-1",
          ...(outcome ? { outcome } : {}),
        }],
      };
    });
  };

  for (const mode of ["pending", "failed"]) {
    // (1) missing ownerOk
    await seedAttempt(mode === "pending" ? null : "failed");
    await mutateWave("wave-rr-missing", PROJECT, opts, (state) => {
      state.waves[PROJECT].units[0].ownerOk = null;
      delete state.waves[PROJECT].units[0].ownerOkStale;
    });
    await assert.rejects(
      () => dispatchUnit(work.workId, { targetBranch: INTEGRATION, cwd: unitCwd, retryCap: 2, runId }, {
        ...opts,
        spawnWorker: async () => { throw new Error("must not spawn"); },
        backend: { waitForFinish: async () => { throw new Error("must not wait"); } },
      }),
      (err) => err?.code === "waiting-ok" && err?.status === 409,
      `${mode} must refuse missing ownerOk`,
    );

    // (2) stale ownerOk (ownerOkStale = true with real sig)
    await seedAttempt(mode === "pending" ? null : "failed");
    await mutateWave("wave-rr-stale", PROJECT, opts, (state) => {
      const w = state.waves[PROJECT];
      const u = w.units[0];
      const ok = { by: "owner", at: "2026-12-24T00:00:00.000Z", quote: "ok" };
      u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
      u.ownerOkStale = true;
    });
    await assert.rejects(
      () => dispatchUnit(work.workId, { targetBranch: INTEGRATION, cwd: unitCwd, retryCap: 2, runId }, {
        ...opts,
        spawnWorker: async () => { throw new Error("must not spawn"); },
        backend: { waitForFinish: async () => { throw new Error("must not wait"); } },
      }),
      (err) => err?.code === "waiting-ok" && err?.status === 409,
      `${mode} must refuse stale ownerOk`,
    );

    // (3) stale epoch / superseded
    await seedAttempt(mode === "pending" ? null : "failed");
    await mutateWave("wave-rr-superseded", PROJECT, opts, (state) => {
      const w = state.waves[PROJECT];
      const u = w.units[0];
      delete u.ownerOkStale;
      u.bindEpoch = 2;
      const ok = { by: "owner", at: "2026-12-24T00:00:00.000Z", quote: "ok e2" };
      u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
      state.work[work.workId].superseded = true;
    });
    await assert.rejects(
      () => dispatchUnit(work.workId, { targetBranch: INTEGRATION, cwd: unitCwd, retryCap: 2, runId }, {
        ...opts,
        spawnWorker: async () => { throw new Error("must not spawn"); },
        backend: { waitForFinish: async () => { throw new Error("must not wait"); } },
      }),
      (err) => err?.code === "WAVE_WORK_SUPERSEDED" && err?.status === 409,
      `${mode} must refuse superseded work row`,
    );
  }

  // Post-spawn settle: if ownerOk becomes stale during the spawn gap, settle refuses waiting-ok and cancels late agent.
  const fx2 = makeFixture(t);
  const { runId: runId2, work: w2 } = await seedWaveAndUnit(fx2.opts, fx2.baseSha, { bindEpoch: 1 });
  const cancelled = [];
  await assert.rejects(
    () => dispatchUnit(w2.workId, { targetBranch: INTEGRATION, cwd: fx2.unitCwd, runId: runId2 }, {
      ...fx2.opts,
      spawnWorker: async () => {
        await mutateWave("wave-stale-mid-spawn", PROJECT, fx2.opts, (state) => {
          state.waves[PROJECT].units[0].ownerOkStale = true;
        });
        return { id: "agent-late-stale-ok" };
      },
      backend: {
        cancelAgent: async (id) => { cancelled.push(id); },
        waitForFinish: async () => { throw new Error("must not wait after settle refusal"); },
      },
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409,
  );
  assert.deepEqual(cancelled, ["agent-late-stale-ok"]);
  assert.equal(readSchedulerState(fx2.opts).work[w2.workId].dispatch.attempts[0].agentId, undefined);
});

test("H1-matrix(reconcile-C2): reconcileWavesOnBoot C2 refuses to bind old-boot spawnClaim and cancels late agent on missing-ok, stale-ok, or superseded/stale-epoch row", async (t) => {
  const cases = [
    {
      name: "missing-ok",
      mutateUnit: (w, u) => { u.ownerOk = null; delete u.ownerOkStale; },
      expectedCode: "waiting-ok",
    },
    {
      name: "stale-ok",
      mutateUnit: (_w, u) => { u.ownerOkStale = true; },
      expectedCode: "waiting-ok",
    },
    {
      name: "superseded",
      mutateUnit: (_w, _u, st, workId) => { st.work[workId].superseded = true; },
      expectedCode: "WAVE_WORK_SUPERSEDED",
    },
    {
      name: "stale-epoch",
      mutateUnit: (w, u, _st, _workId, token) => {
        u.bindEpoch = 2;
        const ok = { by: "owner", at: "2026-12-24T00:00:05.000Z", quote: "ok e2" };
        u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
      },
      expectedCode: "WAVE_EPOCH_STALE",
    },
  ];

  for (const tc of cases) {
    const { baseSha, opts } = makeFixture(t);
    const { work } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });
    const token = readLocalToken(localTokenPath(opts.homeDir));

    await mutateWave(`wave-c2-${tc.name}`, PROJECT, opts, (state) => {
      const w = state.waves[PROJECT];
      const u = w.units[0];
      state.work[work.workId].dispatch = {
        cwd: "/tmp/unused",
        targetBranch: INTEGRATION,
        base: baseSha,
        branch: "u1-branch",
        attempts: [{ id: `att-c2-${tc.name}`, profile: "Implement", tip: baseSha, ts: "2026-12-24T00:00:00Z" }],
      };
      u.spawnClaim = {
        id: `att-c2-${tc.name}`,
        workId: work.workId,
        epoch: 1,
        bootId: "boot-old",
        claimedAt: "2026-12-24T00:00:00Z",
      };
      tc.mutateUnit(w, u, state, work.workId, token);
    });

    const cancelled = [];
    const rep = await reconcileWavesOnBoot({
      ...opts,
      bootId: "boot-new",
      backend: {
        listAgents: async () => [{ id: `rn-c2-${tc.name}`, labels: { "vs.scheduler-attempt": `att-c2-${tc.name}` } }],
        cancelAgent: async (id) => { cancelled.push(id); },
      },
    });
    assert.equal(rep.ok, false, `${tc.name}: reconcile must report error`);
    assert.ok(rep.errors.some(e => e.code === tc.expectedCode), `${tc.name}: expected ${tc.expectedCode}, got ${JSON.stringify(rep.errors)}`);
    assert.equal(
      readSchedulerState(opts).work[work.workId].dispatch.attempts[0].agentId,
      undefined,
      `${tc.name}: C2 must NOT bind step.agentId`,
    );
    assert.deepEqual(cancelled, [`rn-c2-${tc.name}`], `${tc.name}: C2 must cancel late agent`);
  }
});

test("H1-matrix(tick): tick and dispatchUnit refuse missing-ok, stale-ok, stale-epoch, and superseded running unit with 0 spawns", async (t) => {
  const cases = [
    {
      name: "missing-ok",
      mutate: (state) => {
        state.waves[WAVE_PROJECT].units[0].ownerOk = null;
        delete state.waves[WAVE_PROJECT].units[0].ownerOkStale;
      },
      tickWaiting: true,
      dispatchCode: "waiting-ok",
    },
    {
      name: "stale-ok",
      mutate: (state, _workId, token) => {
        const w = state.waves[WAVE_PROJECT];
        const u = w.units[0];
        const ok = { by: "owner", at: "2026-12-20T00:00:00.000Z", quote: "pre-epoch ok" };
        u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
        u.ownerOkStale = true;
      },
      tickWaiting: true,
      dispatchCode: "waiting-ok",
    },
    {
      name: "stale-epoch",
      mutate: (state, _workId, token) => {
        const w = state.waves[WAVE_PROJECT];
        const u = w.units[0];
        u.bindEpoch = u.bindEpoch + 1;
        delete u.ownerOkStale;
        const ok = { by: "owner", at: "2026-12-24T00:00:05.000Z", quote: "ok next epoch" };
        u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
      },
      tickCode: "WAVE_EPOCH_STALE",
      dispatchCode: "WAVE_EPOCH_STALE",
    },
    {
      name: "superseded",
      mutate: (state, workId) => {
        state.work[workId].superseded = true;
      },
      tickCode: "WAVE_WORK_SUPERSEDED",
      dispatchCode: "WAVE_WORK_SUPERSEDED",
    },
  ];

  const tmpBase = path.join(homedir(), ".cache", "vs-test-tmp", "wave-bind-tests-followup");
  mkdirSync(tmpBase, { recursive: true });
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tmpBase;
  try {
    for (const tc of cases) {
      const f = waveFixture({ units: 1 });
      t.after(f.cleanup);
      assert.ok(f.dir.startsWith(tmpBase + path.sep), `${tc.name}: expected temp root under ${tmpBase}, got ${f.dir}`);
      await f.create();
      await f.okAll();
      await f.start();
      const unit = f.unit("u1");
      const runId = f.state().waves[WAVE_PROJECT].runId;
      const w = await createWork({
        project: WAVE_PROJECT,
        lane: LANE,
        kind: "deliver",
        promiseRef: f.unitDefs[0].promiseRef,
        state: "active",
        nextAction: `${tc.name} tick work`,
        directionRef: "wave:w1/u1",
        waveRef: "wave:w1/u1",
        bindEpoch: unit.bindEpoch,
      }, f.opts);

      const wtDir = path.join(f.dir, `wt-tick-${tc.name}`);
      git(f.repo, "worktree", "add", "-b", unit.branch, wtDir, f.integration);
      const token = readLocalToken(localTokenPath(f.opts.homeDir));

      await mutateWave(`wave-tick-${tc.name}`, WAVE_PROJECT, f.opts, (state) => {
        const u = state.waves[WAVE_PROJECT].units[0];
        u.status = "running";
        u.workId = w.workId;
        u.base = f.master;
        u.worktree = wtDir;
        tc.mutate(state, w.workId, token);
      });

      if (tc.name === "stale-ok") {
        // Prove ownerOkStale (not a bad HMAC) is what causes the refusal.
        const st = readSchedulerState(f.opts);
        const u = st.waves[WAVE_PROJECT].units[0];
        const unsignedWave = st.waves[WAVE_PROJECT];
        assert.equal(ownerOkValid(unsignedWave, u, f.opts), false);
        assert.equal(ownerOkValid(unsignedWave, { ...u, ownerOkStale: undefined }, f.opts), true);
      }

      let spawnCount = 0;
      const spawnWorker = async () => { spawnCount++; return { id: `agent-tick-${tc.name}-nope` }; };

      // 1) Drive through tick with real dispatchUnit.
      const out = await tick(WAVE_PROJECT, {
        ...f.opts,
        waveBackend: { ...f.opts.waveBackend, dispatch: dispatchUnit },
        spawnWorker,
        backend: {},
      });
      if (tc.tickWaiting) {
        assert.equal(out.ok, true, `${tc.name}: ${JSON.stringify(out)}`);
        assert.equal(out.idle, "no-runnable-unit", `${tc.name}: ${JSON.stringify(out)}`);
        assert.ok(
          out.events.some(e => e.event === "waiting-ok" && e.unit === "u1"),
          `${tc.name}: expected waiting-ok event, got ${JSON.stringify(out.events)}`,
        );
      } else {
        assert.equal(out.ok, false, `${tc.name}: ${JSON.stringify(out)}`);
        assert.equal(out.code, tc.tickCode, `${tc.name}: ${JSON.stringify(out)}`);
      }
      assert.equal(spawnCount, 0, `${tc.name}: tick must not spawn`);

      // 2) Drive the same row directly through dispatchUnit.
      await assert.rejects(
        () => dispatchUnit(w.workId, { targetBranch: f.integration, cwd: wtDir, runId }, {
          ...f.opts,
          spawnWorker,
          backend: {},
        }),
        (err) => err?.code === tc.dispatchCode && err?.status === 409,
        `${tc.name}: dispatchUnit must refuse with ${tc.dispatchCode} (409)`,
      );
      assert.equal(spawnCount, 0, `${tc.name}: dispatchUnit must not spawn`);
    }
  } finally {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
  }
});

async function runTabCleanupImportRefusalCase(t, { withRealHmac = false } = {}) {
  const snapshotText = loadVendoredWaveSnapshotText();
  const snapshot = JSON.parse(snapshotText);
  assert.equal(snapshot.wave, "tab-cleanup-1222");
  assert.equal(snapshot.project, "VibeSquad");
  assert.equal(snapshot.units[0].id, "feature-timeline");
  assert.equal(snapshot.units[0].status, "needs-owner");

  const tmpBase = path.join(homedir(), ".cache", "vs-test-tmp", "wave-bind-tests-followup");
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(path.join(tmpBase, withRealHmac ? "tab-cleanup-l2-hmac-" : "tab-cleanup-l2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const homeDir = path.join(dir, "home");
  const wavesDir = path.join(homeDir, "studio-scheduler", "waves");
  const statePath = path.join(homeDir, "studio-scheduler", "state.json");
  const repoDir = path.join(dir, "repo");
  const targetBranch = snapshot.integrationBranch;
  const unit = snapshot.units[0];
  const workId = unit.workId;
  const unitCwd = path.join(dir, `wt-${unit.branch}`);
  mkdirSync(wavesDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const token = getLocalToken();
  writeFileSync(localTokenPath(homeDir), token + "\n", { mode: 0o600 });

  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@vibesquad.local");
  git(repoDir, "config", "user.name", "VibeSquad Test");
  writeFileSync(path.join(repoDir, "README.md"), "tab-cleanup-1222\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "init");
  const repoHead = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "branch", targetBranch, repoHead);
  git(repoDir, "worktree", "add", "-b", unit.branch, unitCwd, targetBranch);

  // Either write the UNMODIFIED vendored snapshot bytes, or a companion copy carrying a REAL pre-epoch HMAC
  // under the temp home token so ownerOkStale (not the dummy 64-'5' sig) is proven to be the active gate.
  const legacyWaveFile = path.join(wavesDir, "vibesquad.json");
  if (withRealHmac) {
    const preEpoch = JSON.parse(snapshotText);
    const u0 = preEpoch.units[0];
    const okObj = { by: u0.ownerOk.by, at: u0.ownerOk.at, quote: u0.ownerOk.quote };
    u0.ownerOk = { ...okObj, sig: signWaveOwnerOk(token, preEpoch, { ...u0, bindEpoch: 0 }, okObj) };
    writeFileSync(legacyWaveFile, JSON.stringify(preEpoch));
  } else {
    writeFileSync(legacyWaveFile, snapshotText);
  }

  // Seed the matching pre-epoch work row (directionRef only: no waveRef, no bindEpoch, no superseded).
  writeFileSync(statePath, JSON.stringify({
    projects: {
      vibesquad: {
        project: snapshot.project,
        posture: "maintain",
        controllerRun: { runId: snapshot.runId, mintedAt: "2026-12-22T18:36:47.786Z", reason: "legacy" },
      },
    },
    work: {
      [workId]: {
        workId,
        project: snapshot.project,
        lane: snapshot.lane,
        kind: "deliver",
        promiseRef: null,
        authRevision: 1,
        targetSha: repoHead,
        nextAction: unit.goal,
        dependencies: [],
        checkpoints: [],
        writerProvenance: [],
        state: "active",
        directionRef: `wave:${snapshot.wave}/${unit.id}`,
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
  }));

  const teamsConfig = {
    teams: [
      {
        id: snapshot.project,
        name: snapshot.project,
        paths: [repoDir],
        lanes: [{ id: snapshot.lane, controller: "one-chat" }],
      },
    ],
  };
  const opts = {
    homeDir,
    rootDir: repoDir,
    teamsConfig,
    authorizePromiseFn: () => ({ authorized: false, revision: 0 }),
    appendLog: () => {},
  };

  // Boot migration on the imported legacy file.
  const mig = await migrateWaveState(opts);
  assert.equal(mig.ok, true);
  assert.deepEqual(mig.importedWaves, ["vibesquad"]);
  assert.deepEqual(mig.migratedWork, [workId]);
  assert.equal(mig.archivedFiles.length, 1);
  assert.equal(existsSync(legacyWaveFile), false);
  assert.ok(readdirSync(wavesDir).some(n => n.startsWith("vibesquad.pre-epoch-") && n.endsWith(".json")));

  const migratedState = readSchedulerState(opts);
  const migratedWave = migratedState.waves.vibesquad;
  const migratedUnit = migratedWave.units[0];
  const migratedWork = migratedState.work[workId];
  assert.equal(migratedUnit.id, "feature-timeline");
  assert.equal(migratedUnit.status, "needs-owner");
  assert.equal(migratedUnit.bindEpoch, 0);
  assert.equal(migratedUnit.ownerOkStale, true);
  assert.equal(ownerOkValid(migratedWave, migratedUnit, opts), false);
  if (withRealHmac) {
    // Prove clearing ownerOkStale makes the real pre-epoch HMAC valid again.
    assert.equal(ownerOkValid(migratedWave, { ...migratedUnit, ownerOkStale: undefined }, opts), true);
  }
  assert.equal(migratedWork.waveRef, "wave:tab-cleanup-1222/feature-timeline");
  assert.equal(migratedWork.bindEpoch, 0);
  assert.equal(migratedWork.superseded, false);

  let spawnCount = 0;
  const spawnWorker = async () => {
    spawnCount++;
    return { id: "agent-tab-cleanup-should-not-spawn" };
  };

  // 1) HTTP dispatch through hermetic server (no port 4180) refuses imported stale row with 409 waiting-ok.
  const { port, fetch: guardedFetch } = await startDispatchTestServer(t, {
    repoDir,
    homeDir,
    teamsConfig,
    authorizePromiseFn: opts.authorizePromiseFn,
    spawnWorker,
  });
  const httpRes = await guardedFetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/work/${workId}/dispatch`, {
    method: "POST",
    headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
    body: JSON.stringify({ cwd: unitCwd, targetBranch, runId: snapshot.runId }),
  });
  const httpBody = await httpRes.json();
  assert.equal(httpRes.status, 409, JSON.stringify(httpBody));
  assert.equal(httpBody.ok, false);
  assert.equal(httpBody.code, "waiting-ok");
  assert.equal(spawnCount, 0);

  // 2) Spawn hook refuses both direct workId check and dispatchAttempt check with waiting-ok.
  await assert.rejects(
    () => assertStudioSpawnLocked({
      ...opts,
      team: snapshot.project,
      lane: snapshot.lane,
      role: "worker",
      profile: "Implement",
      workId,
      promiseRef: null,
      targetBranch,
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  const attemptId = withRealHmac ? "att-tab-cleanup-c2-hmac" : "att-tab-cleanup-c2";
  await mutateWave("wave-tab-cleanup-seed-claim", snapshot.project, opts, (state) => {
    const w = state.work[workId];
    w.dispatch = {
      cwd: unitCwd,
      targetBranch,
      revision: 1,
      targetSha: repoHead,
      nextAction: w.nextAction,
      branch: unit.branch,
      base: repoHead,
      attempts: [{ id: attemptId, profile: "Implement", tip: repoHead, ts: "2026-12-22T18:36:50.000Z", runId: snapshot.runId }],
    };
    state.waves.vibesquad.units[0].spawnClaim = {
      id: attemptId,
      workId,
      epoch: 0,
      bootId: "boot-old",
      claimedAt: "2026-12-22T18:36:50.000Z",
    };
  });
  await assert.rejects(
    () => assertStudioSpawnLocked({
      ...opts,
      team: snapshot.project,
      lane: snapshot.lane,
      role: "worker",
      profile: "Implement",
      workId,
      promiseRef: null,
      dispatchAttempt: attemptId,
      controllerRun: snapshot.runId,
    }),
    (err) => err?.code === "waiting-ok" && err?.status === 409 && err?.spawnRefused === true,
  );
  assert.equal(spawnCount, 0);

  // 3) Reconcile C2 refuses to bind old-boot spawnClaim, reports waiting-ok, and cancels late agent.
  const lateAgentId = withRealHmac ? "rn-tab-cleanup-c2-hmac" : "rn-tab-cleanup-c2";
  const cancelled = [];
  const rec = await reconcileWavesOnBoot({
    ...opts,
    bootId: "boot-new",
    backend: {
      listAgents: async () => [{ id: lateAgentId, labels: { "vs.scheduler-attempt": attemptId } }],
      cancelAgent: async (id) => { cancelled.push(id); },
    },
  });
  assert.equal(rec.ok, false, JSON.stringify(rec));
  assert.ok(
    rec.errors.some(e => e.project === snapshot.project && e.unit === "feature-timeline" && e.code === "waiting-ok" && e.status === 409),
    JSON.stringify(rec.errors),
  );
  assert.equal(readSchedulerState(opts).work[workId].dispatch.attempts[0].agentId, undefined);
  assert.deepEqual(cancelled, [lateAgentId]);
  assert.equal(spawnCount, 0);

  // 4) Tick once feature-timeline is runnable (status: running, still carrying migrated ownerOkStale=true) emits waiting-ok and never spawns.
  await mutateWave("wave-tab-cleanup-resume-stale", snapshot.project, opts, (state) => {
    const u = state.waves.vibesquad.units[0];
    u.status = "running";
    u.base = repoHead;
    u.worktree = unitCwd;
    u.spawnClaim = null;
  });
  const tickRunning = await tick(snapshot.project, {
    ...opts,
    waveBackend: { dispatch: dispatchUnit },
    spawnWorker,
    backend: {},
  });
  assert.equal(tickRunning.ok, true, JSON.stringify(tickRunning));
  assert.equal(tickRunning.idle, "no-runnable-unit");
  assert.ok(
    tickRunning.events.some(e => e.event === "waiting-ok" && e.unit === "feature-timeline"),
    JSON.stringify(tickRunning.events),
  );
  assert.equal(readSchedulerState(opts).waves.vibesquad.units[0].waiting, "waiting-ok");
  assert.equal(spawnCount, 0);
}

test("L2: vendored tab-cleanup-1222 unmodified import refuses feature-timeline across HTTP dispatch, spawn hook, reconcile C2, and runnable tick with waiting-ok and 0 spawns", async (t) => {
  await runTabCleanupImportRefusalCase(t, { withRealHmac: false });
});

test("L2(real-hmac): imported tab-cleanup-1222 row with valid pre-epoch HMAC is refused solely by ownerOkStale across HTTP dispatch, spawn hook, reconcile C2, and runnable tick with waiting-ok and 0 spawns", async (t) => {
  await runTabCleanupImportRefusalCase(t, { withRealHmac: true });
});

test("real-wiring(no opts.spawnWorker): HTTP work dispatch, wave tick, retry/resume spawn through createContext+VS_TOOLS.spawn_worker; missing/stale/superseded/stale-epoch refuse with 0 spawns", async (t) => {
  // Build an outermost-only fake runner backend (only createAgent/listAgents/waitForFinish/fetchAgentTimeline/hookHost).
  // No opts.spawnWorker and no waveBackend.dispatch are injected: requests traverse createVibesquadMiddleware ->
  // makeServerSpawnWorker -> createContext -> VS_TOOLS.spawn_worker.run -> backend.createAgent.
  function makeRealWiringEnv(t, { failFirstReview = false, interruptRetryWait = false } = {}) {
    const fx = makeFixture(t);
    const { dir, homeDir, repoDir, unitCwd, baseSha, opts } = fx;
    const token = getLocalToken();
    writeFileSync(localTokenPath(homeDir), token + "\n", { mode: 0o600 });
    writeFileSync(path.join(homeDir, "teams.json"), JSON.stringify(opts.teamsConfig));
    writeFileSync(path.join(repoDir, ".git/info/exclude"), "/docs/lanes/\n");
    const owner = { kind: "owner", id: "owner" };
    const proposalId = PROMISE_REF.replace(/^proposal:/, "");
    upsertProposal(PROJECT, LANE, {
      id: proposalId,
      title: "Wave w1 unit u1",
      promise: {
        kind: "deliver",
        direction: "Build wave w1",
        accountableLead: "lead",
        acceptanceScene: "Passes",
        completionCondition: "Merged",
        spendingLimit: { maxTokens: 10 },
      },
    }, owner, repoDir);
    authorizeProposalBuild(PROJECT, LANE, {
      proposalId,
      revision: 1,
      targetSha: baseSha,
    }, owner, repoDir);

    const spawns = [];
    const agents = new Map();
    let reviewCount = 0;
    let interrupted = false;

    const backend = {
      hookHost: async () => ({}),
      listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
      createAgent: async ({ config, labels }) => {
        spawns.push({ profile: labels?.profile, cwd: config?.cwd, labels: { ...labels } });
        const id = `fake-rn-${spawns.length}`;
        const writer = labels?.profile === "Implement";
        if (writer) {
          git(config.cwd, "commit", "-qm", `unit-commit-${spawns.length}`, "--allow-empty");
        }
        const agent = {
          id,
          status: "idle",
          labels: { ...labels, role: "worker" },
          provider: writer ? "codex" : "claude",
          model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
          cwd: config?.cwd,
          chainProvenance: {
            createdRespawnOf: null,
            respawnOfMalformed: false,
            respawnOfMutated: false,
            createdRespawnedAs: false,
            respawnedAsMutated: false,
            targetStampSeen: false,
          },
        };
        agents.set(id, agent);
        return agent;
      },
      waitForFinish: async (id) => {
        const agent = agents.get(id);
        if (interruptRetryWait && !interrupted && agent.labels.profile === "Implement" && spawns.length >= 3) {
          interrupted = true;
          throw new Error("connection lost during retry wait");
        }
        return { status: "idle", agent };
      },
      fetchAgentTimeline: async (id) => {
        const agent = agents.get(id);
        const range = `${agent.labels["vs.review-base"]}..${agent.labels["vs.review-tip"]}`;
        let text = `PASS 0/0/0 ${range}`;
        if (agent.labels.profile === "Review") {
          reviewCount++;
          if (failFirstReview && reviewCount === 1) text = `FAIL 1/0/0 ${range}\nNeeds fix`;
        }
        return { entries: [{ item: { type: "assistant_message", text } }] };
      },
    };

    const waveBackend = {
      createWorktree: ({ branch, base }) => {
        const wt = path.join(dir, `wt-tick-${branch.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
        git(repoDir, "worktree", "add", "-b", branch, wt, base);
        return { path: wt };
      },
      removeWorktree: () => {},
    };

    const api = createVibesquadMiddleware(repoDir, {
      homeDir,
      bootId: "boot-real-wiring",
      teamsConfig: opts.teamsConfig,
      authorizePromiseFn: opts.authorizePromiseFn,
      backend,
      waveBackend,
      appendLog: () => {},
      releaseWorkersFn: () => {},
      // Deliberately NO spawnWorker override: exercises real makeServerSpawnWorker -> createContext -> VS_TOOLS.spawn_worker.run.
    });
    const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
    return (async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => server.close());
      const port = server.address().port;
      const guardedFetch = makeNo4180Fetch(port);
      const post = (route, body = {}) => guardedFetch(`http://127.0.0.1:${port}/__vibesquad/scheduler${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", [LOCAL_TOKEN_HEADER]: token },
        body: JSON.stringify(body),
      });
      return { fx, port, token, spawns, agents, post, guardedFetch };
    })();
  }

  // 1) Real HTTP `work dispatch` spawns Implement + Review via createContext + VS_TOOLS.spawn_worker.run.
  {
    const { fx, spawns, post } = await makeRealWiringEnv(t);
    const { runId, work } = await seedWaveAndUnit(fx.opts, fx.baseSha, { bindEpoch: 1 });
    const res = await post(`/work/${work.workId}/dispatch`, {
      cwd: fx.unitCwd,
      targetBranch: INTEGRATION,
      runId,
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(spawns.map(s => s.profile), ["Implement", "Review"]);
    assert.equal(body.reviewer, "fake-rn-2");
  }

  // 2) Real HTTP `wave tick` (no waveBackend.dispatch, no opts.spawnWorker) spawns Implement + Review and merges.
  {
    const { fx, spawns, post } = await makeRealWiringEnv(t);
    const createRes = await post(`/waves/${PROJECT}/create`, {
      wave: WAVE,
      project: PROJECT,
      base: fx.baseSha,
      integrationBranch: INTEGRATION,
      units: [{
        id: "u1",
        lane: LANE,
        branch: "wave/w1/u1-real-tick",
        promiseRef: PROMISE_REF,
        goal: "Real-wiring tick unit",
      }],
    });
    assert.equal(createRes.status, 200, await createRes.clone().text());
    const okRes = await post(`/waves/${PROJECT}/units/u1/ok`, { by: "owner", quote: "go real tick" });
    assert.equal(okRes.status, 200, await okRes.clone().text());
    const startRes = await post(`/waves/${PROJECT}/start`, {});
    assert.equal(startRes.status, 200, await startRes.clone().text());

    const tickRes = await post(`/waves/${PROJECT}/tick`, {});
    const tickBody = await tickRes.json();
    assert.equal(tickRes.status, 200, JSON.stringify(tickBody));
    assert.equal(tickBody.ok, true, JSON.stringify(tickBody));
    assert.deepEqual(spawns.map(s => s.profile), ["Implement", "Review"]);
    assert.equal(readWave(PROJECT, fx.opts).units[0].status, "merged");
  }

  // 3) Real HTTP retry + resume: first Review FAILs -> retry Implement wait is interrupted -> second HTTP dispatch resumes & spawns final Review.
  {
    const { fx, spawns, post } = await makeRealWiringEnv(t, { failFirstReview: true, interruptRetryWait: true });
    const { runId, work } = await seedWaveAndUnit(fx.opts, fx.baseSha, { bindEpoch: 1 });
    const first = await post(`/work/${work.workId}/dispatch`, {
      cwd: fx.unitCwd,
      targetBranch: INTEGRATION,
      retryCap: 1,
      runId,
    });
    assert.equal(first.status, 500, "interrupted retry wait surfaces as error leaving pending retry attempt");
    assert.deepEqual(spawns.map(s => s.profile), ["Implement", "Review", "Implement"]);

    const resumed = await post(`/work/${work.workId}/dispatch`, {
      cwd: fx.unitCwd,
      targetBranch: INTEGRATION,
      retryCap: 1,
      runId,
    });
    const body = await resumed.json();
    assert.equal(resumed.status, 200, JSON.stringify(body));
    assert.deepEqual(spawns.map(s => s.profile), ["Implement", "Review", "Implement", "Review"]);
    assert.equal(body.reviewer, "fake-rn-4");
  }

  // 4) Refusals through the same real HTTP server path: missing ok, stale ok (ownerOkStale + bad HMAC), superseded, stale-epoch -> 0 spawns.
  const refusalCases = [
    {
      name: "missing-ok",
      mutate: (state) => { state.waves[PROJECT].units[0].ownerOk = null; },
      checkTickWaiting: true,
    },
    {
      name: "stale-ok-flag",
      mutate: (state) => { state.waves[PROJECT].units[0].ownerOkStale = true; },
      checkTickWaiting: true,
    },
    {
      name: "stale-ok-bad-hmac",
      mutate: (state) => { state.waves[PROJECT].units[0].ownerOk = { ...state.waves[PROJECT].units[0].ownerOk, sig: "0".repeat(64) }; },
      checkTickWaiting: true,
    },
    {
      name: "superseded",
      mutate: (state, workId) => { state.work[workId].superseded = true; },
      expectedCode: "WAVE_WORK_SUPERSEDED",
    },
    {
      name: "stale-epoch",
      mutate: (state, _workId, token) => {
        const w = state.waves[PROJECT];
        const u = w.units[0];
        u.bindEpoch = 2;
        const ok = { by: "owner", at: "2026-12-24T00:00:05.000Z", quote: "ok epoch 2" };
        u.ownerOk = { ...ok, sig: signWaveOwnerOk(token, w, u, ok) };
      },
      expectedCode: "WAVE_EPOCH_STALE",
    },
  ];

  for (const rc of refusalCases) {
    const { fx, token, spawns, post } = await makeRealWiringEnv(t);
    const { runId, work } = await seedWaveAndUnit(fx.opts, fx.baseSha, { bindEpoch: 1 });
    await mutateWave(`wave-real-refuse-${rc.name}`, PROJECT, fx.opts, (state) => {
      rc.mutate(state, work.workId, token);
    });

    const dispRes = await post(`/work/${work.workId}/dispatch`, {
      cwd: fx.unitCwd,
      targetBranch: INTEGRATION,
      runId,
    });
    const dispBody = await dispRes.json();
    assert.equal(dispRes.status, 409, `${rc.name}: expected 409, got ${dispRes.status} ${JSON.stringify(dispBody)}`);
    if (rc.expectedCode) {
      assert.equal(dispBody.code, rc.expectedCode, `${rc.name}: expected code ${rc.expectedCode}, got ${JSON.stringify(dispBody)}`);
    }
    if (rc.checkTickWaiting) {
      const tickRes = await post(`/waves/${PROJECT}/tick`, {});
      const tickBody = await tickRes.json();
      assert.equal(tickRes.status, 200, `${rc.name}: tick status ${JSON.stringify(tickBody)}`);
      assert.equal(tickBody.idle, "no-runnable-unit", `${rc.name}: tick must stay idle`);
      assert.ok(tickBody.events.some(e => e.event === "waiting-ok" && e.unit === "u1"), `${rc.name}: expected waiting-ok`);
    }
    assert.equal(spawns.length, 0, `${rc.name}: backend.createAgent must not be called`);
  }
});
