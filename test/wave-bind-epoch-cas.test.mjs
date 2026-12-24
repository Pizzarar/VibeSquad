import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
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
  waveChainTo,
} from "../server/studio-scheduler.mjs";
import {
  createWave,
  mergeUnit,
  ownerOkValid,
  readWave,
  removeWave,
  resetWaveUnit,
  setUnitOwnerOk,
  startWave,
  tick,
  wavePath,
  waveStatus,
} from "../server/wave-loop.mjs";
import { LOCAL_TOKEN_HEADER, localTokenPath, readLocalToken } from "../server/local-token.mjs";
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
  const runId = await setControllerRun(PROJECT, "mint", opts);
  await mutateWave("wave-seed", PROJECT, opts, (state) => {
    state.waves[PROJECT] = {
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
          ownerOk: { by: "owner", at: "2026-12-24T00:00:00.000Z", quote: "ok", sig: "0".repeat(64) },
          promiseRef,
          status: "running",
          bindEpoch,
          workId: null,
          spawnClaim: null,
        },
      ],
    };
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
  // Create a unit commit on u1-branch and an integration worktree so mergeUnit reaches the CAS check.
  writeFileSync(path.join(unitCwd, "u1.txt"), "u1 change\n");
  git(unitCwd, "add", "u1.txt");
  git(unitCwd, "commit", "-m", "u1 commit");
  const unitTip = git(unitCwd, "rev-parse", "HEAD");
  const intWt = path.join(dir, "wt-int");
  git(repoDir, "worktree", "add", intWt, INTEGRATION);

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
    const mergeRes = await mergeUnit(wave, uSnap, receipt, {
      opts,
      wb: {
        integrationWorktree: async () => ({ path: intWt }),
        mergeFastForward: () => { throw new Error("mergeFastForward must not run for superseded work"); },
      },
    });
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
const LIVE_WAVE_SOURCE = path.join(homedir(), ".vibesquad", "studio-scheduler", "waves", "vibesquad.json");
const serveScript = fileURLToPath(new URL("../server/serve.mjs", import.meta.url));

function loadLiveWaveSnapshotText() {
  if (existsSync(LIVE_WAVE_SOURCE)) {
    return readFileSync(LIVE_WAVE_SOURCE, "utf8");
  }
  // Fallback only if live file is absent on another host.
  return JSON.stringify({
    wave: "tab-cleanup-1222",
    project: "VibeSquad",
    lane: "feature-wave",
    base: "ddb2856b6ab03963de8cbb01c1089401a514d642",
    integrationBranch: "integration/tab-cleanup-1222",
    promiseRef: null,
    stakes: "normal",
    stakesReason: null,
    retryCap: 1,
    runId: "5ff7bb4a-297d-4a87-b8ba-8781f32dea93",
    units: [
      {
        id: "feature-timeline",
        goal: "Feature-based Timeline",
        branch: "wave-feature-timeline",
        files: ["src/ShellV2Timeline.tsx"],
        doneCheck: "",
        ownerOk: { by: "owner", at: "2026-12-22T18:31:10.713Z", quote: "yes", sig: "5".repeat(64) },
        dependsOnMerge: "desk-unknown-gate",
        promiseRef: null,
        status: "needs-owner",
        workId: "wrk_mxz1pldf_102de1",
      },
    ],
    events: [],
  }, null, 2);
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
  const liveText = loadLiveWaveSnapshotText();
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
    const intWt = path.join(homeDir, "wt-int");
    git(repoDir, "worktree", "add", intWt, snapshot.integrationBranch);
    let unitTip = null;
    const tickRes = await tick("VibeSquad", {
      ...opts,
      maxUnits: 1,
      waveBackend: {
        createWorktree: ({ branch, base }) => {
          const wt = path.join(homeDir, `wt-${branch}`);
          git(repoDir, "worktree", "add", "-b", branch, wt, base);
          return { path: wt };
        },
        integrationWorktree: () => ({ path: intWt }),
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
  const liveText = loadLiveWaveSnapshotText();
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
