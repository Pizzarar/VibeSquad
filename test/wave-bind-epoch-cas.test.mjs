import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertWaveWorkPromise,
  checkpointWork,
  createWork,
  dispatchUnit,
  migrateWaveState,
  mutateWave,
  mutateWaveUnitOk,
  readSchedulerState,
  rebindWaveUnit,
  resetWaveUnitEpoch,
  setControllerRun,
  waveChainTo,
} from "../server/studio-scheduler.mjs";
import {
  createWave,
  ownerOkValid,
  readWave,
  resetWaveUnit,
  setUnitOwnerOk,
  startWave,
  tick,
  wavePath,
} from "../server/wave-loop.mjs";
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
  const { baseSha, unitCwd, opts } = makeFixture(t);
  const { runId, work: w1 } = await seedWaveAndUnit(opts, baseSha, { bindEpoch: 1 });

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

    // 3) Merge (assertWaveWorkPromise with stage: "merge") refuses
    const state = readSchedulerState(opts);
    assert.throws(
      () => assertWaveWorkPromise(state, state.work[oldWorkId], undefined, { stage: "merge" }),
      (err) => err?.code === expectedCode && err?.status === 409,
      `merge must refuse ${oldWorkId} with ${expectedCode}`,
    );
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

  // Seed a pre-epoch legacy waves/<p>.json (no bindEpoch on unit, legacy ownerOk) and a pre-epoch work row in state.json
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
        ownerOk: { by: "owner", at: "2026-12-20T00:00:00.000Z", quote: "legacy ok", sig: "a".repeat(64) },
        promiseRef: PROMISE_REF,
        status: "running",
        workId: "wrk_legacy_1",
      },
    ],
    events: [],
  }));
  writeFileSync(statePath, JSON.stringify({
    projects: {},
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
  assert.equal(ownerOkValid(after.waves[PROJECT], migratedUnit, opts), false, "pre-epoch ok must be stale");
  assert.equal(migratedRow.waveRef, `wave:${WAVE}/u1`);
  assert.equal(migratedRow.bindEpoch, 0);
  assert.equal(migratedRow.superseded, false);
  // Migrated row now passes assertWaveWorkPromise!
  const check = assertWaveWorkPromise(after, migratedRow);
  assert.equal(check.bindEpoch, 0);

  // Idempotency: running migrateWaveState a second time makes no changes.
  const second = await migrateWaveState(opts);
  assert.equal(second.changed, false);
  assert.deepEqual(second.importedWaves, []);
  assert.deepEqual(second.migratedWork, []);
  assert.deepEqual(second.archivedFiles, []);
  assert.equal(readSchedulerState(opts).waves[PROJECT].units[0].bindEpoch, 0);
});
