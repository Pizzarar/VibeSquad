import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, REPO_ROOT, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import {
  __getSuiteProgressStateForTest,
  __resetSuiteProgressStoreForTest,
  formatSuiteProgress,
  isFreshSuiteEvidence,
  isQuietOnlyStall,
  matchSuiteProgressForSelection,
  parseSuiteProgressSnapshot,
  projectRowsForSuiteProgress,
  projectTimingForSuiteMatch,
  refreshSuiteProgress,
  selectProjectSuiteProgress,
  SUITE_EVENT_FRESH_MS,
  SUITE_QUEUE_FRESH_MS,
} from "../src/suiteProgressStore.ts";
import { buildFeatureDetailModel } from "../src/featureDetailLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const SHOTS = process.env.SUITE_PROGRESS_SHOTS || "";

const NOW = Date.now();
const KEY_W1 = "w_0123456789abcdef";
const KEY_W2 = "w_fedcba9876543210";
const KEY_R1 = "r_1111222233334444";
const KEY_R2 = "r_5555666677778888";

function makeAgent(overrides = {}) {
  const id = overrides.id ?? "rn-w1";
  return {
    id,
    provider: "claude",
    cwd: "/workspace/project",
    model: null,
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW - 10_000).toISOString(),
    lastUserMessageAt: null,
    status: "running",
    capabilities: {},
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Desk1 · Verify suite queue recovery",
    labels: {
      team: "vibesquad",
      lane: "desk",
      role: "worker",
      job: "verify-suite-queue-recovery",
      feature: "Suite progress",
      "vs.work-id": "work-suite",
    },
    ...overrides,
  };
}

function makeWork(overrides = {}) {
  return {
    workId: "work-suite",
    project: "vibesquad",
    lane: "desk",
    state: "active",
    nextAction: "Verify suite queue recovery",
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW - 900_000).toISOString(),
    dispatch: {
      attempts: [{ agentId: "rn-w1", ts: new Date(NOW - 1_800_000).toISOString() }],
    },
    ...overrides,
  };
}

// ─── Pure DTO, Format, Matcher, Projection & Poll Semantics ──────────────────

test("parseSuiteProgressSnapshot allowlists fields and drops invalid or active-archived entries", () => {
  const parsed = parseSuiteProgressSnapshot({
    available: true,
    observedAt: NOW,
    queueTotal: 3,
    items: [
      {
        key: KEY_R1,
        phase: "running",
        agentId: "rn-w1",
        team: "VibeSquad",
        lane: "DESK",
        workId: "work-suite",
        archived: false,
        full: true,
        startedAt: NOW - 1_320_000,
        lastEventAt: NOW - 4_000,
        filesSeen: 127,
        filesSeenIncomplete: false,
        rawPid: 99999,
        secretPath: "/home/secret/file",
      },
      // Active item attributed only to an archived roster record -> dropped.
      {
        key: KEY_W1,
        phase: "waiting",
        agentId: "rn-arch",
        team: "vibesquad",
        lane: "desk",
        workId: "work-old",
        archived: true,
        full: true,
        joinedAt: NOW - 60_000,
        beatAt: NOW - 5_000,
        position: 1,
        total: 2,
      },
      // Finished archived item -> kept.
      {
        key: KEY_R2,
        phase: "finished",
        agentId: "rn-arch",
        team: "vibesquad",
        lane: "desk",
        workId: "work-old",
        archived: true,
        full: true,
        startedAt: NOW - 300_000,
        finishedAt: NOW - 60_000,
        result: { tests: 10, pass: 10, fail: 0, failingFileCount: 0, exitCode: 0, signal: null, incomplete: false, orphaned: false, died: false },
      },
      // Bad opaque key -> dropped.
      { key: "queue-raw-id", phase: "waiting", agentId: "rn-w1", team: "vibesquad", archived: false },
    ],
  });
  assert.equal(parsed?.available, true);
  assert.equal(parsed?.queueTotal, 3);
  assert.equal(parsed?.items.length, 2);
  assert.equal(parsed?.items[0].team, "vibesquad");
  assert.equal("rawPid" in parsed.items[0], false);
  assert.equal("secretPath" in parsed.items[0], false);
  assert.equal(parsed?.items[1].archived, true);
  assert.equal(parsed?.items[1].phase, "finished");
});

test("formatSuiteProgress produces exact owner-facing copy without inventing data", () => {
  assert.deepEqual(
    formatSuiteProgress(
      { key: KEY_W1, phase: "waiting", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, joinedAt: NOW - 1_080_000, beatAt: NOW - 12_000, position: 2, total: 3 },
      NOW,
    ),
    {
      headline: "Waiting for suite slot · #2 of 3",
      meta: ["18m 0s elapsed", "Queue heartbeat 12s ago"],
      tone: "waiting",
    },
  );
  assert.deepEqual(
    formatSuiteProgress(
      { key: KEY_R1, phase: "running", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, startedAt: NOW - 1_320_000, lastEventAt: NOW - 4_000, filesSeen: 127, filesSeenIncomplete: false },
      NOW,
    ),
    {
      headline: "Running suite · 127 files seen",
      meta: ["22m 0s elapsed", "Last test event 4s ago"],
      tone: "ok",
    },
  );
  assert.deepEqual(
    formatSuiteProgress(
      { key: KEY_R1, phase: "running", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, startedAt: NOW - 360_000, lastEventAt: null, filesSeen: null, filesSeenIncomplete: true },
      NOW,
    ),
    {
      headline: "Running suite",
      meta: ["6m 0s elapsed", "Last test event unavailable"],
      tone: "ok",
    },
  );
  assert.deepEqual(
    formatSuiteProgress(
      { key: KEY_R1, phase: "stale", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, reason: "holder-died", lastEventAt: NOW - 180_000 },
      NOW,
    ),
    {
      headline: "Suite holder exited before recording a result",
      meta: ["Last test event 3m 0s ago"],
      tone: "stale",
    },
  );
  assert.equal(
    formatSuiteProgress(
      { key: KEY_R1, phase: "acquired", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, startedAt: NOW - 9_000 },
      NOW,
      { lastKnown: true },
    ).headline,
    "Last known · Suite slot acquired",
  );
});

test("matchSuiteProgressForSelection enforces exact work, current attempt, timing, multi-piece narrowing, and uniqueness", () => {
  const work = makeWork();
  const agent = makeAgent();
  const runItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-suite",
    archived: false,
    full: true,
    startedAt: NOW - 600_000,
    lastEventAt: NOW - 5_000,
    filesSeen: 12,
  };

  // Exact match.
  const ok = matchSuiteProgressForSelection({
    items: [runItem],
    projectId: "vibesquad",
    rowKey: "work:work-suite",
    rowWorkIds: ["work-suite"],
    rowAgentIds: ["rn-w1"],
    work: [work],
    agents: [agent],
  });
  assert.equal(ok?.item.key, KEY_R1);
  assert.equal(ok?.workId, "work-suite");

  // Cross-project suppressed.
  assert.equal(
    matchSuiteProgressForSelection({
      items: [{ ...runItem, team: "other-project" }],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [agent],
    }),
    null,
  );

  // Synthetic / hold / overflow row without workIds suppressed.
  assert.equal(
    matchSuiteProgressForSelection({
      items: [runItem],
      projectId: "vibesquad",
      rowKey: "hold-overflow:desk",
      rowWorkIds: [],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [agent],
    }),
    null,
  );

  // Superseded / historical attempt suppressed.
  const supersededWork = makeWork({
    dispatch: {
      attempts: [
        { agentId: "rn-w1", ts: new Date(NOW - 2_400_000).toISOString(), outcome: "failed" },
        { agentId: "rn-w2", ts: new Date(NOW - 900_000).toISOString() },
      ],
    },
  });
  assert.equal(
    matchSuiteProgressForSelection({
      items: [runItem],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1", "rn-w2"],
      work: [supersededWork],
      agents: [agent, makeAgent({ id: "rn-w2" })],
    }),
    null,
  );

  // Conflicting dispatch & label suppressed.
  const conflictAgent = makeAgent({ labels: { ...agent.labels, "vs.work-id": "work-other" } });
  assert.equal(
    matchSuiteProgressForSelection({
      items: [{ ...runItem, workId: "work-other" }],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [conflictAgent],
    }),
    null,
  );

  // Suite joinedAt OR startedAt predating proven current attempt rejected (validate both).
  const preAttempt = { ...runItem, joinedAt: NOW - 2_000_000, startedAt: NOW - 600_000 };
  assert.equal(
    matchSuiteProgressForSelection({
      items: [preAttempt],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [agent],
    }),
    null,
  );
  const preStarted = { ...runItem, joinedAt: NOW - 1_000_000, startedAt: NOW - 1_900_000 };
  assert.equal(
    matchSuiteProgressForSelection({
      items: [preStarted],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [agent],
    }),
    null,
  );

  // Ambiguous: two simultaneous waits by the same agent -> card suppressed, both remain in Traffic.
  const wait1 = { key: KEY_W1, phase: "waiting", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: "work-suite", archived: false, full: true, joinedAt: NOW - 60_000, beatAt: NOW - 5_000, position: 1, total: 2 };
  const wait2 = { ...wait1, key: KEY_W2, position: 2 };
  assert.equal(selectProjectSuiteProgress([wait1, wait2], "vibesquad").length, 2);
  assert.equal(
    matchSuiteProgressForSelection({
      items: [wait1, wait2],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [agent],
    }),
    null,
  );

  // Multi-piece narrowing: piece A matches rn-w1 (unit-a); sister piece B (unit-b, rn-w2) suppresses readout.
  const unitAAgent = makeAgent({ id: "rn-w1", labels: { ...agent.labels, unit: "unit-a" } });
  const unitBAgent = makeAgent({ id: "rn-w2", labels: { ...agent.labels, unit: "unit-b", "vs.work-id": "work-b" } });
  assert.equal(
    matchSuiteProgressForSelection({
      items: [runItem],
      projectId: "vibesquad",
      rowKey: "feat:suite-progress",
      rowWorkIds: ["work-suite", "work-b"],
      rowAgentIds: ["rn-w1"],
      pieceUnit: "unit-a",
      multiPiece: true,
      work: [work, makeWork({ workId: "work-b", dispatch: { attempts: [{ agentId: "rn-w2", ts: new Date(NOW - 1_000_000).toISOString() }] } })],
      agents: [unitAAgent, unitBAgent],
    })?.item.key,
    KEY_R1,
  );
  assert.equal(
    matchSuiteProgressForSelection({
      items: [runItem],
      projectId: "vibesquad",
      rowKey: "feat:suite-progress",
      rowWorkIds: ["work-suite", "work-b"],
      rowAgentIds: ["rn-w2"],
      pieceUnit: "unit-b",
      multiPiece: true,
      work: [work, makeWork({ workId: "work-b", dispatch: { attempts: [{ agentId: "rn-w2", ts: new Date(NOW - 1_000_000).toISOString() }] } })],
      agents: [unitAAgent, unitBAgent],
    }),
    null,
  );

  // Archived agent allowed for finished/stale, never active.
  const finishedArchived = { ...runItem, phase: "finished", archived: true, finishedAt: NOW - 10_000, result: { tests: 5, pass: 5, fail: 0, failingFileCount: 0, exitCode: 0, signal: null, incomplete: false, orphaned: false, died: false } };
  assert.equal(
    matchSuiteProgressForSelection({
      items: [finishedArchived],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [makeAgent({ archivedAt: new Date(NOW - 5_000).toISOString() })],
    })?.item.phase,
    "finished",
  );
  assert.equal(
    matchSuiteProgressForSelection({
      items: [{ ...runItem, archived: true }],
      projectId: "vibesquad",
      rowKey: "work:work-suite",
      rowWorkIds: ["work-suite"],
      rowAgentIds: ["rn-w1"],
      work: [work],
      agents: [makeAgent({ archivedAt: new Date(NOW - 5_000).toISOString() })],
    }),
    null,
  );
});

test("quiet-only projection clears only matched agent's quiet stall while keeping sibling, tool-ceiling, errors, holds, and deps", () => {
  const quietAgent = makeAgent({ id: "rn-w1", updatedAt: new Date(NOW - 12 * 60_000).toISOString() });
  const toolCeilingAgent = makeAgent({
    id: "rn-tool",
    updatedAt: new Date(NOW - 12 * 60_000).toISOString(),
    openToolSince: NOW - 70 * 60_000,
    openToolName: "Bash npm test",
  });
  const permAgent = makeAgent({ id: "rn-perm", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), pendingPermissions: [{ id: "p1", provider: "claude", name: "Bash", kind: "tool" }] });
  const errAgent = makeAgent({ id: "rn-err", status: "error", lastError: "Boom" });

  assert.equal(isQuietOnlyStall(quietAgent, NOW), true);
  assert.equal(isQuietOnlyStall(toolCeilingAgent, NOW), false);
  assert.equal(isQuietOnlyStall(permAgent, NOW), false);
  assert.equal(isQuietOnlyStall(errAgent, NOW), false);

  const freshRunning = { key: KEY_R1, phase: "running", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: "work-suite", archived: false, full: true, startedAt: NOW - 15 * 60_000, lastEventAt: NOW - 5_000, filesSeen: 40 };
  const freshWaiting = { key: KEY_W1, phase: "waiting", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: "work-suite", archived: false, full: true, joinedAt: NOW - 15 * 60_000, beatAt: NOW - 15_000, position: 1, total: 2 };
  const staleWaiting = { ...freshWaiting, beatAt: NOW - (SUITE_QUEUE_FRESH_MS + 5_000) };
  const staleRunning = { ...freshRunning, lastEventAt: NOW - (SUITE_EVENT_FRESH_MS + 5_000) };
  const noEventRunning = { ...freshRunning, lastEventAt: null };

  assert.equal(isFreshSuiteEvidence(freshRunning, NOW, true), true);
  assert.equal(isFreshSuiteEvidence(freshRunning, NOW, false), false);
  assert.equal(isFreshSuiteEvidence(freshWaiting, NOW, true), true);
  assert.equal(isFreshSuiteEvidence(staleWaiting, NOW, true), false);
  assert.equal(isFreshSuiteEvidence(staleRunning, NOW, true), false);
  assert.equal(isFreshSuiteEvidence(noEventRunning, NOW, true), false);

  // Sibling stalled worker keeps row frozen while matched worker badge clears.
  const twoWorkerTiming = {
    key: "work:work-suite",
    kind: null,
    startedAt: NOW - 20 * 60_000,
    endedAt: null,
    lastSignAt: NOW - 12 * 60_000,
    frozenMs: 12 * 60_000,
    providers: ["Claude"],
    isChecking: false,
    agentBadges: [
      { id: "rn-w1", role: "worker", frozen: true },
      { id: "rn-tool", role: "worker", frozen: true },
    ],
    estimate: { bucket: null, samples: 0, medianMs: null, projectedEndMs: null, placedAfterMs: null, label: "no guess yet" },
    dependsOn: [],
    holdsUp: [],
  };
  const projTwo = projectTimingForSuiteMatch({
    timing: twoWorkerTiming,
    row: { state: "running", stopped: false },
    matched: { item: freshRunning, workId: "work-suite", agentId: "rn-w1", rowKey: "work:work-suite" },
    agentsById: new Map([["rn-w1", quietAgent], ["rn-tool", toolCeilingAgent]]),
    now: NOW,
    feedLive: true,
  });
  assert.equal(projTwo.clearedQuietBadge, true);
  assert.equal(projTwo.clearedQuietFrozen, false);
  assert.equal(projTwo.timing?.agentBadges[0].frozen, false);
  assert.equal(projTwo.timing?.agentBadges[1].frozen, true);
  assert.equal(projTwo.timing?.frozenMs, 12 * 60_000);

  // Original timing untouched.
  assert.equal(twoWorkerTiming.agentBadges[0].frozen, true);

  // FeatureDetailModel integration: quiet-only match clears bad tone + "Nobody is moving it forward", preserves real dependency.
  const view = {
    team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk Redesign" }] },
    members: [{ kind: "worker", laneId: "desk", agent: quietAgent }],
    lanes: [{ lane: { id: "desk", name: "Desk Redesign" }, members: [{ kind: "worker", laneId: "desk", agent: quietAgent }] }],
  };
  const status = {
    projects: { vibesquad: { waveNumber: 1 } },
    work: [
      makeWork({ dependencies: ["work-dep"] }),
      makeWork({ workId: "work-dep", nextAction: "Auth schema", state: "active" }),
    ],
    laneNext: {},
    promises: [],
  };
  const withoutSuite = buildFeatureDetailModel({
    featureKey: "work:work-suite",
    projectId: "vibesquad",
    status,
    pending: [],
    view,
    now: NOW,
    live: true,
  });
  assert.equal(withoutSuite.stageTone, "bad");
  assert.equal(withoutSuite.holdUp?.kind, "stopped");
  assert.match(withoutSuite.holdUp?.text ?? "", /Nobody is moving it forward/);
  assert.equal(withoutSuite.workers[0].frozen, true);

  const withSuite = buildFeatureDetailModel({
    featureKey: "work:work-suite",
    projectId: "vibesquad",
    status,
    pending: [],
    view,
    now: NOW,
    live: true,
    suiteProgressItems: [freshRunning],
    suiteProgressLive: true,
  });
  assert.equal(withSuite.stageTone, "ok");
  assert.notEqual(withSuite.holdUp?.kind, "stopped");
  assert.equal(withSuite.holdUp?.kind, "waits");
  assert.equal(withSuite.workers[0].frozen, false);
  assert.equal(withSuite.workers[0].activity, "Building");
  assert.equal(withSuite.suiteProgress?.item.key, KEY_R1);

  // Feed loss drops the quiet override.
  const feedDown = buildFeatureDetailModel({
    featureKey: "work:work-suite",
    projectId: "vibesquad",
    status,
    pending: [],
    view,
    now: NOW,
    live: true,
    suiteProgressItems: [freshRunning],
    suiteProgressLive: false,
  });
  assert.equal(feedDown.stageTone, "bad");
  assert.equal(feedDown.holdUp?.kind, "stopped");

  // M2: planPicture diagram/list/count updates the affected exact work item while preserving genuine sibling error/held state.
  const planErrAgent = makeAgent({
    id: "rn-err",
    status: "error",
    lastError: "Assertion failed on build",
    attention: { tone: "error", reason: "Assertion failed on build" },
    updatedAt: new Date(NOW - 12 * 60_000).toISOString(),
    labels: { team: "vibesquad", lane: "desk", role: "worker", job: "suite-error", feature: "Suite progress", unit: "unit-err", "vs.work-id": "work-err" },
  });
  const planView = {
    team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk Redesign" }] },
    members: [
      { kind: "worker", laneId: "desk", agent: { ...quietAgent, labels: { ...quietAgent.labels, unit: "unit-suite" } } },
      { kind: "worker", laneId: "desk", agent: planErrAgent },
    ],
    lanes: [{
      lane: { id: "desk", name: "Desk Redesign" },
      members: [
        { kind: "worker", laneId: "desk", agent: { ...quietAgent, labels: { ...quietAgent.labels, unit: "unit-suite" } } },
        { kind: "worker", laneId: "desk", agent: planErrAgent },
      ],
    }],
  };
  const planStatus = {
    projects: { vibesquad: { waveNumber: 1 } },
    work: [
      makeWork({ workId: "work-suite", nextAction: "Verify suite queue recovery" }),
      makeWork({ workId: "work-err", state: "blocked", reason: "Assertion failed on build", nextAction: "Hard error sibling", dispatch: { attempts: [{ agentId: "rn-err", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
      makeWork({ workId: "work-held", state: "held", nextAction: "Held sibling", heldAt: new Date(NOW - 600_000).toISOString() }),
    ],
    laneNext: {},
    promises: [],
  };
  const planWithSuite = buildFeatureDetailModel({
    featureKey: "work:work-suite",
    projectId: "vibesquad",
    status: planStatus,
    pending: [],
    view: planView,
    now: NOW,
    live: true,
    suiteProgressItems: [freshRunning],
    suiteProgressLive: true,
  });
  const affectedPiece = planWithSuite.planPicture.pieces.find(p => p.title.includes("Verify suite queue recovery"));
  const errPiece = planWithSuite.planPicture.pieces.find(p => p.title.includes("Hard error sibling"));
  assert.equal(affectedPiece?.state, "building", "affected exact-work piece should project to building in planPicture");
  assert.equal(affectedPiece?.stateLabel, "Building");
  assert.equal(errPiece?.state, "stuck", "genuine errored sibling must remain stuck in planPicture");
  assert.equal(planWithSuite.planPicture.legend.find(l => l.state === "building")?.count, 1);
  assert.equal(planWithSuite.planPicture.legend.find(l => l.state === "stuck")?.count, 1);
});

test("projectRowsForSuiteProgress applies fresh evidence before grouping while isolating siblings, holds, blocks, auth, errors, and ambiguity", () => {
  const quietA = makeAgent({ id: "rn-w1", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "a", feature: "Suite progress", unit: "unit-a", "vs.work-id": "work-a" } });
  const quietB = makeAgent({ id: "rn-w2", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "b", feature: "Suite progress", unit: "unit-b", "vs.work-id": "work-b" } });
  const toolCeiling = makeAgent({ id: "rn-tool", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), openToolSince: NOW - 70 * 60_000, openToolName: "Bash npm test", labels: { team: "vibesquad", lane: "desk", role: "worker", job: "tool", "vs.work-id": "work-tool" } });
  const authAgent = makeAgent({ id: "rn-auth", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), pendingPermissions: [{ id: "p1", provider: "claude", name: "Bash", kind: "tool" }], labels: { team: "vibesquad", lane: "desk", role: "worker", job: "auth", "vs.work-id": "work-auth" } });
  const errAgent = makeAgent({ id: "rn-err", status: "error", lastError: "Boom", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "err", "vs.work-id": "work-err" } });
  const blockedAgent = makeAgent({ id: "rn-blk", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "blk", "vs.work-id": "work-blk" } });
  const sharedAgent = makeAgent({ id: "rn-shared", updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "shared", unit: "unit-s1", "vs.work-id": "work-s1" } });

  const makeRowTiming = (key, agentIds, plainReason = "Stalled: no update for 12m") => ({
    key,
    kind: null,
    startedAt: NOW - 20 * 60_000,
    endedAt: null,
    lastSignAt: NOW - 12 * 60_000,
    frozenMs: 12 * 60_000,
    plainReason,
    providers: ["Claude"],
    isChecking: false,
    agentBadges: agentIds.map(id => ({ id, role: "worker", frozen: true })),
    estimate: { bucket: null, samples: 0, medianMs: null, projectedEndMs: null, placedAfterMs: null, label: "no guess yet" },
    dependsOn: [],
    holdsUp: [],
  });

  const work = [
    makeWork({ workId: "work-a", dispatch: { attempts: [{ agentId: "rn-w1", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-b", dispatch: { attempts: [{ agentId: "rn-w2", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-tool", dispatch: { attempts: [{ agentId: "rn-tool", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-auth", dispatch: { attempts: [{ agentId: "rn-auth", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-err", dispatch: { attempts: [{ agentId: "rn-err", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-blk", state: "blocked", dispatch: { attempts: [{ agentId: "rn-blk", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-s1", dispatch: { attempts: [{ agentId: "rn-shared", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
    makeWork({ workId: "work-s2", dispatch: { attempts: [{ agentId: "rn-shared", ts: new Date(NOW - 1_800_000).toISOString() }] } }),
  ];
  const agents = [quietA, quietB, toolCeiling, authAgent, errAgent, blockedAgent, sharedAgent];
  const agentsById = new Map(agents.map(a => [a.id, a]));
  const suiteItems = [
    { key: KEY_R1, phase: "running", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: "work-a", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 42 },
    { key: KEY_R2, phase: "running", agentId: "rn-tool", team: "vibesquad", lane: "desk", workId: "work-tool", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 12 },
    { key: "r_2222333344445555", phase: "running", agentId: "rn-auth", team: "vibesquad", lane: "desk", workId: "work-auth", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 8 },
    { key: "r_3333444455556666", phase: "running", agentId: "rn-err", team: "vibesquad", lane: "desk", workId: "work-err", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 3 },
    { key: "r_4444555566667777", phase: "running", agentId: "rn-blk", team: "vibesquad", lane: "desk", workId: "work-blk", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 4 },
    { key: "r_5555666677779999", phase: "running", agentId: "rn-shared", team: "vibesquad", lane: "desk", workId: "work-s1", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 9 },
  ];
  const timingRows = {
    "work:work-a": makeRowTiming("work:work-a", ["rn-w1"]),
    "feat:mixed": makeRowTiming("feat:mixed", ["rn-w1", "rn-w2"]),
    "work:work-tool": makeRowTiming("work:work-tool", ["rn-tool"]),
    "work:work-auth": makeRowTiming("work:work-auth", ["rn-auth"]),
    "work:work-err": makeRowTiming("work:work-err", ["rn-err"]),
    "work:work-blk": makeRowTiming("work:work-blk", ["rn-blk"]),
    "feat:shared-ambig": makeRowTiming("feat:shared-ambig", ["rn-shared"]),
  };
  const featureRows = [
    { key: "work:work-a", workIds: ["work-a"], state: "running", stopped: false, errors: [] },
    { key: "feat:mixed", workIds: ["work-a", "work-b"], state: "running", stopped: false, errors: [] },
    { key: "work:work-tool", workIds: ["work-tool"], state: "running", stopped: false, errors: [] },
    { key: "work:work-auth", workIds: ["work-auth"], state: "needs-owner", stopped: false, errors: [] },
    { key: "work:work-err", workIds: ["work-err"], state: "errored", stopped: false, errors: [{ id: "rn-err" }] },
    { key: "work:work-blk", workIds: ["work-blk"], state: "running", stopped: true, errors: [] },
    { key: "feat:shared-ambig", workIds: ["work-s1", "work-s2"], state: "running", stopped: false, errors: [] },
  ];
  const piecesByRow = new Map([
    ["work:work-a", [{ key: "work:work-a", rowKey: "work:work-a", state: "frozen", agentIds: ["rn-w1"], unit: "unit-a" }]],
    ["feat:mixed", [
      { key: "feat:mixed#unit-a", rowKey: "feat:mixed", state: "frozen", agentIds: ["rn-w1"], unit: "unit-a" },
      { key: "feat:mixed#unit-b", rowKey: "feat:mixed", state: "frozen", agentIds: ["rn-w2"], unit: "unit-b" },
    ]],
    ["work:work-tool", [{ key: "work:work-tool", rowKey: "work:work-tool", state: "frozen", agentIds: ["rn-tool"] }]],
    ["work:work-auth", [{ key: "work:work-auth", rowKey: "work:work-auth", state: "frozen", agentIds: ["rn-auth"], hasActionableItems: true }]],
    ["work:work-err", [{ key: "work:work-err", rowKey: "work:work-err", state: "frozen", agentIds: ["rn-err"] }]],
    ["work:work-blk", [{ key: "work:work-blk", rowKey: "work:work-blk", state: "frozen", agentIds: ["rn-blk"] }]],
    ["feat:shared-ambig", [
      { key: "feat:shared-ambig#unit-s1", rowKey: "feat:shared-ambig", state: "frozen", agentIds: ["rn-shared"], unit: "unit-s1" },
      { key: "feat:shared-ambig#unit-s2", rowKey: "feat:shared-ambig", state: "frozen", agentIds: ["rn-shared"], unit: "unit-s2" },
    ]],
  ]);

  const res = projectRowsForSuiteProgress({ timingRows, featureRows, piecesByRow, suiteItems, projectId: "vibesquad", work, agents, agentsById, now: NOW, feedLive: true });
  assert.equal(res.changed, true);
  // Single-piece quiet-only row clears completely.
  assert.equal(res.rows["work:work-a"].frozenMs, null);
  assert.equal(res.rows["work:work-a"].plainReason, undefined);
  assert.equal(res.rows["work:work-a"].agentBadges[0].frozen, false);
  assert.equal(res.clearedFrozenRowKeys.has("work:work-a"), true);
  // Multi-piece row clears only matched agent A; sibling B and row frozenMs stay frozen.
  assert.equal(res.rows["feat:mixed"].agentBadges.find(b => b.id === "rn-w1")?.frozen, false);
  assert.equal(res.rows["feat:mixed"].agentBadges.find(b => b.id === "rn-w2")?.frozen, true);
  assert.equal(res.rows["feat:mixed"].frozenMs, 12 * 60_000);
  assert.equal(res.clearedFrozenRowKeys.has("feat:mixed"), false);
  // Tool-ceiling, auth/permission, hard-error, blocked, and ambiguous shared-agent rows stay untouched.
  for (const key of ["work:work-tool", "work:work-auth", "work:work-err", "work:work-blk", "feat:shared-ambig"]) {
    assert.equal(res.rows[key], timingRows[key], `${key} must remain unprojected`);
  }
  // Originals untouched.
  assert.equal(timingRows["work:work-a"].frozenMs, 12 * 60_000);
  assert.equal(timingRows["feat:mixed"].agentBadges[0].frozen, true);

  // Feed loss or expired event drops all overrides.
  assert.equal(projectRowsForSuiteProgress({ timingRows, featureRows, piecesByRow, suiteItems, projectId: "vibesquad", work, agents, agentsById, now: NOW, feedLive: false }).changed, false);
  const expired = [{ ...suiteItems[0], lastEventAt: NOW - (SUITE_EVENT_FRESH_MS + 5_000) }];
  assert.equal(projectRowsForSuiteProgress({ timingRows, featureRows, piecesByRow, suiteItems: expired, projectId: "vibesquad", work, agents, agentsById, now: NOW, feedLive: true }).changed, false);

  // When both pieces on a shared row match fresh suite evidence, both badges and row frozenMs clear.
  const bothItems = [
    suiteItems[0],
    { key: "r_6666777788880000", phase: "running", agentId: "rn-w2", team: "vibesquad", lane: "desk", workId: "work-b", archived: false, full: true, startedAt: NOW - 600_000, lastEventAt: NOW - 5_000, filesSeen: 21 },
  ];
  const bothRes = projectRowsForSuiteProgress({ timingRows: { "feat:mixed": timingRows["feat:mixed"] }, featureRows: [featureRows[1]], piecesByRow, suiteItems: bothItems, projectId: "vibesquad", work, agents, agentsById, now: NOW, feedLive: true });
  assert.equal(bothRes.rows["feat:mixed"].agentBadges.every(b => !b.frozen), true);
  assert.equal(bothRes.rows["feat:mixed"].frozenMs, null);
  assert.equal(bothRes.clearedFrozenRowKeys.has("feat:mixed"), true);
});

test("refreshSuiteProgress rejects out-of-order snapshots and preserves error state", async () => {
  __resetSuiteProgressStoreForTest();
  const origFetch = globalThis.fetch;
  try {
    let call = 0;
    let resolveFirst;
    globalThis.fetch = () => {
      call += 1;
      if (call === 1) {
        return new Promise(resolve => { resolveFirst = resolve; });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ available: true, observedAt: NOW + 10_000, queueTotal: 1, items: [] }),
      });
    };
    const p1 = refreshSuiteProgress();
    const p2 = refreshSuiteProgress();
    await p2;
    assert.equal(__getSuiteProgressStateForTest().live, true);
    assert.equal(__getSuiteProgressStateForTest().observedAt, NOW + 10_000);
    assert.equal(__getSuiteProgressStateForTest().queueTotal, 1);

    resolveFirst({
      ok: true,
      json: () => Promise.resolve({
        available: true,
        observedAt: NOW,
        queueTotal: 9,
        items: [{ key: KEY_W1, phase: "waiting", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: null, archived: false, full: true, joinedAt: NOW - 1000, beatAt: NOW - 500, position: 1, total: 1 }],
      }),
    });
    await p1;
    assert.equal(__getSuiteProgressStateForTest().live, true);
    assert.equal(__getSuiteProgressStateForTest().observedAt, NOW + 10_000);
    assert.equal(__getSuiteProgressStateForTest().queueTotal, 1);
    assert.equal(__getSuiteProgressStateForTest().items.length, 0);

    // Now test transport loss (real in-order 503 preserves last-known snapshot fields).
    globalThis.fetch = () => Promise.resolve({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ unavailableReason: "roster-unavailable" }),
    });
    await refreshSuiteProgress();
    const errState = __getSuiteProgressStateForTest();
    assert.equal(errState.live, false);
    assert.equal(errState.loaded, true);
    assert.equal(errState.error, true);
    assert.equal(errState.unavailableReason, "roster-unavailable");
    assert.equal(errState.observedAt, NOW + 10_000);
    assert.equal(errState.queueTotal, 1);
  } finally {
    globalThis.fetch = origFetch;
    __resetSuiteProgressStoreForTest();
  }
});

test("refreshSuiteProgress drops late gated error bodies after newer live success and preserves in-order errors", async () => {
  __resetSuiteProgressStoreForTest();
  const origFetch = globalThis.fetch;
  const freshItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 600_000,
    lastEventAt: NOW - 2_000,
    filesSeen: 140,
    filesSeenIncomplete: false,
  };
  const makeDeferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  try {
    // 1. Late 503 body RESOLVES after newer 200 live snapshot succeeds.
    for (const mode of ["resolve", "reject", "abort-reject"]) {
      __resetSuiteProgressStoreForTest();
      const bodyGate = makeDeferred();
      const enteredBody = makeDeferred();
      let call = 0;
      const observedAt = NOW + 20_000;
      globalThis.fetch = () => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            ok: false,
            status: 503,
            json: () => {
              enteredBody.resolve();
              return bodyGate.promise;
            },
          });
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ available: true, observedAt, queueTotal: 0, items: [freshItem] }),
        });
      };

      const pOld = refreshSuiteProgress();
      await enteredBody.promise;
      const pNew = refreshSuiteProgress();
      await pNew;

      const beforeRelease = __getSuiteProgressStateForTest();
      assert.equal(beforeRelease.live, true, `${mode}: newer poll should be live`);
      assert.equal(beforeRelease.error, false, `${mode}: newer poll should clear error`);
      assert.equal(beforeRelease.observedAt, observedAt);
      assert.equal(beforeRelease.items.length, 1);
      assert.equal(beforeRelease.items[0].filesSeen, 140);

      if (mode === "resolve") {
        bodyGate.resolve({ unavailableReason: "late-503-reason" });
      } else if (mode === "reject") {
        bodyGate.reject(new Error("late body read failed"));
      } else {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        bodyGate.reject(abortErr);
      }
      await pOld;

      const afterRelease = __getSuiteProgressStateForTest();
      assert.equal(afterRelease.live, true, `${mode}: late error body must not clobber live state`);
      assert.equal(afterRelease.error, false, `${mode}: late error body must not set error`);
      assert.equal(afterRelease.unavailableReason, null, `${mode}: late error body must not set reason`);
      assert.equal(afterRelease.observedAt, observedAt, `${mode}: newest observedAt retained`);
      assert.equal(afterRelease.items.length, 1, `${mode}: newest items retained`);
      assert.equal(afterRelease.items[0].filesSeen, 140);
    }

    // 2. Superseded in-flight error body cannot publish while newer poll is still pending (even without AbortController).
    {
      __resetSuiteProgressStoreForTest();
      const origAbortController = globalThis.AbortController;
      globalThis.AbortController = undefined;
      try {
        const oldBody = makeDeferred();
        const oldEntered = makeDeferred();
        const newFetch = makeDeferred();
        let call = 0;
        globalThis.fetch = () => {
          call += 1;
          if (call === 1) {
            return Promise.resolve({
              ok: false,
              status: 503,
              json: () => {
                oldEntered.resolve();
                return oldBody.promise;
              },
            });
          }
          return newFetch.promise;
        };
        const pOld = refreshSuiteProgress();
        await oldEntered.promise;
        const pNew = refreshSuiteProgress();

        oldBody.resolve({ unavailableReason: "superseded-pending" });
        await pOld;
        assert.equal(__getSuiteProgressStateForTest().loaded, false, "superseded 503 must not publish before newer poll settles");

        newFetch.resolve({
          ok: true,
          json: () => Promise.resolve({ available: true, observedAt: NOW + 25_000, queueTotal: 0, items: [freshItem] }),
        });
        await pNew;
        const finalState = __getSuiteProgressStateForTest();
        assert.equal(finalState.live, true);
        assert.equal(finalState.error, false);
        assert.equal(finalState.observedAt, NOW + 25_000);
        assert.equal(finalState.items[0].filesSeen, 140);
      } finally {
        globalThis.AbortController = origAbortController;
      }
    }

    // 3. Real in-order 503 (resolved reason + rejected body) and genuine offline error still drop live and retain Last known items.
    globalThis.fetch = () => Promise.resolve({
      ok: false,
      status: 503,
      json: () => Promise.resolve({ unavailableReason: "source-unavailable" }),
    });
    await refreshSuiteProgress();
    let st = __getSuiteProgressStateForTest();
    assert.equal(st.live, false);
    assert.equal(st.loaded, true);
    assert.equal(st.error, true);
    assert.equal(st.unavailableReason, "source-unavailable");
    assert.equal(st.items[0]?.filesSeen, 140);

    globalThis.fetch = () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ available: true, observedAt: NOW + 30_000, queueTotal: 0, items: [freshItem] }),
    });
    await refreshSuiteProgress();
    assert.equal(__getSuiteProgressStateForTest().live, true);

    globalThis.fetch = () => Promise.resolve({
      ok: false,
      status: 503,
      json: () => Promise.reject(new SyntaxError("bad json")),
    });
    await refreshSuiteProgress();
    st = __getSuiteProgressStateForTest();
    assert.equal(st.live, false);
    assert.equal(st.error, true);
    assert.equal(st.unavailableReason, "source-unavailable");
    assert.equal(st.items[0]?.filesSeen, 140);

    globalThis.fetch = () => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ available: true, observedAt: NOW + 35_000, queueTotal: 0, items: [freshItem] }),
    });
    await refreshSuiteProgress();
    assert.equal(__getSuiteProgressStateForTest().live, true);

    globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
    await refreshSuiteProgress();
    st = __getSuiteProgressStateForTest();
    assert.equal(st.live, false);
    assert.equal(st.error, true);
    assert.equal(st.unavailableReason, "network-error");
    assert.equal(st.items[0]?.filesSeen, 140);
  } finally {
    globalThis.fetch = origFetch;
    __resetSuiteProgressStoreForTest();
  }
});

// ─── Real Browser Checks (1440px, 390px, 320px) ───────────────────────────────

function makeBrowserFixture({ suiteItems, suiteAvailable = true, suiteStatus = 200, skin = "final-mock", extraAgents = [], extraWork = [], extraTeams = [] }) {
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "hub", name: "Hub", hub: true },
        { id: "desk", name: "Desk Redesign" },
      ],
    },
    ...extraTeams,
  ];
  const baseAgent = { provider: "claude", cwd: "/workspace/project" };
  const agents = [
    { ...baseAgent, id: "rn-overlord", title: "Overlord", status: "idle", createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 10_000).toISOString(), labels: { team: "vibesquad", lane: "hub", role: "lead" } },
    {
      ...baseAgent,
      id: "rn-w1",
      title: "Desk1 · Suite progress piece A",
      status: "running",
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      updatedAt: new Date(NOW - 12 * 60_000).toISOString(), // quiet-only (>10m, no open tool)
      labels: { team: "vibesquad", lane: "desk", role: "worker", job: "suite-progress-a", feature: "Suite progress", unit: "unit-a", "vs.work-id": "work-a" },
    },
    {
      ...baseAgent,
      id: "rn-w2",
      title: "Desk2 · Suite progress piece B",
      status: "running",
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      updatedAt: new Date(NOW - 5_000).toISOString(),
      labels: { team: "vibesquad", lane: "desk", role: "worker", job: "suite-progress-b", feature: "Suite progress", unit: "unit-b", "vs.work-id": "work-b" },
    },
    {
      ...baseAgent,
      id: "rn-err",
      title: "Desk3 · Hard error task",
      status: "error",
      lastError: "Assertion failed on live build",
      createdAt: new Date(NOW - 3_600_000).toISOString(),
      updatedAt: new Date(NOW - 12 * 60_000).toISOString(),
      labels: { team: "vibesquad", lane: "desk", role: "worker", job: "hard-error-task", feature: "Hard error", "vs.work-id": "work-err" },
    },
    ...extraAgents,
  ];
  const work = [
    { workId: "work-a", project: "vibesquad", lane: "desk", state: "active", nextAction: "Suite progress piece A", dispatch: { attempts: [{ agentId: "rn-w1", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-b", project: "vibesquad", lane: "desk", state: "active", nextAction: "Suite progress piece B", dispatch: { attempts: [{ agentId: "rn-w2", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-err", project: "vibesquad", lane: "desk", state: "active", nextAction: "Hard error task", dispatch: { attempts: [{ agentId: "rn-err", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-hold", project: "vibesquad", lane: "desk", state: "held", nextAction: "Parked work item", heldAt: new Date(NOW - 600_000).toISOString() },
    ...extraWork,
  ];
  const status = {
    ok: true,
    projects: { vibesquad: { waveNumber: 1 }, ...Object.fromEntries(extraTeams.map(t => [t.id, { waveNumber: 1 }])) },
    work,
    laneNext: {},
    promises: [],
  };
  let currentSuite = { status: suiteStatus, body: { available: suiteAvailable, observedAt: NOW, queueTotal: suiteItems.filter(i => i.phase === "waiting").length, items: suiteItems } };
  const routeHandlers = [
    ["**/api/teams", r => r.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, r => r.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", r => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", r => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: teams.map(t => t.id) } })],
    ["**/__vibesquad/runner/status", r => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/scheduler/status*", r => r.fulfill({ json: status })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, r => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/leave(?:\?|$)/, r => r.fulfill({ json: { projects: [{ id: "vibesquad", keepBuilding: false }] } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, r => r.fulfill({ json: { ok: true, cards: [] } })],
    ["**/__vibesquad/decisions", r => r.fulfill({ json: { items: [] } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, r => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    ["**/__vibesquad/proposals/find?*", r => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/__vibesquad\/runner\/suite-progress(?:\?|$)/, r => r.fulfill({ status: currentSuite.status, json: currentSuite.body })],
    [/\/runner\/agents\/[^/]+\/timeline\?/, r => r.fulfill({ json: { entries: [], hasOlder: false } })],
  ];
  const viewPref = skin === "final-mock" ? "timeline" : "features";
  const initScript = `
    localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.theme", "dark");
    localStorage.setItem("vs.timeline.promiseView.v2", ${JSON.stringify(viewPref)});
    localStorage.setItem("vs.timeline.calm.v1", "0");
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
  `;
  return { routeHandlers, initScript, setSuite: next => { currentSuite = next; } };
}

// withBrowserSession starts workTimeoutMs after slot acquisition so queue waits never consume the test budget (idea-4522 / idea-4688 / idea-4939).
for (const width of [1440, 390, 320]) {
  test(`browser (${width}px): default Normal Gantt, Agent Traffic (0 history + keyboard), matching text, multi-piece switch, no overflow`, { skip }, async t => {
    const runningItem = {
      key: KEY_R1,
      phase: "running",
      agentId: "rn-w1",
      team: "vibesquad",
      lane: "desk",
      workId: "work-a",
      archived: false,
      full: true,
      startedAt: NOW - 1_320_000,
      lastEventAt: NOW - 4_000,
      filesSeen: 127,
      filesSeenIncomplete: false,
    };
    const otherProjectItem = {
      key: KEY_W2,
      phase: "waiting",
      agentId: "rn-other",
      team: "other-proj",
      lane: "desk",
      workId: "work-other",
      archived: false,
      full: true,
      joinedAt: NOW - 600_000,
      beatAt: NOW - 10_000,
      position: 2,
      total: 3,
    };
    const fixture = makeBrowserFixture({ suiteItems: [runningItem, otherProjectItem], skin: "final-mock" });
    const narrowPane = width <= 600;
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        // Windows <= 600px render the phone shell (which has no Timeline Gantt); test narrow Gantt in a matching pane width
        // (same pattern as test/timeline-mock-gantt-browser.test.mjs) and verify the actual phone shell viewport separately below.
        contextOptions: { viewport: { width: narrowPane ? 760 : width, height: narrowPane ? 1100 : 900 }, colorScheme: "dark" },
        initScript: fixture.initScript,
        routeHandlers: fixture.routeHandlers,
        url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
      });
      await page.locator('[data-skin-view="final-mock"]').waitFor({ timeout: 15_000 });
      if (narrowPane) {
        await page.addStyleTag({ content: `.fg-win { width: ${width}px !important; flex: none !important; }` });
      }
      await page.waitForTimeout(1000);

      // Zero horizontal overflow check.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `horizontal overflow ${overflow}px at ${width}px`);

      // Before ANY selection/click: Gantt must already project Piece A to Building (never Frozen / Ask what happened).
      const featureRow = page.locator(".fg-row").filter({ hasText: "Suite progress" }).first();
      await featureRow.waitFor({ timeout: 10_000 });
      await page.waitForFunction(() => {
        const row = [...document.querySelectorAll(".fg-row")].find(el => el.textContent?.includes("Suite progress"));
        const seg = row?.querySelector('.fg-bar .fg-seg[title^="Suite progress piece A:"]');
        return seg?.getAttribute("data-state") === "building";
      }, null, { timeout: 10_000 });
      assert.equal(await featureRow.getAttribute("data-cat"), "moving", "unselected Suite progress row must be moving");
      assert.equal(await featureRow.locator(".fg-frozen-badge").count(), 0, "no false frozen badge before selection");
      assert.match(await featureRow.locator(".fg-row-sub").innerText(), /^2 building$/i, "row subtitle must read 2 building before selection");
      const initialSegA = featureRow.locator('.fg-bar .fg-seg[title^="Suite progress piece A:"]');
      assert.equal(await initialSegA.getAttribute("data-state"), "building", "bar segment A must be building before selection");
      assert.equal(await initialSegA.getAttribute("title"), "Suite progress piece A: Building");
      assert.equal(await page.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText(), "1", "KPI moving count before selection");
      assert.equal(await page.getByTestId("fg-kpi-frozen").locator(".fg-kpi-num").innerText(), "1", "KPI frozen count keeps real Hard error only");
      const initialSelectedText = await page.getByTestId("fg-selected").innerText();
      assert.equal(await page.locator('[data-testid="fg-selected"] [data-testid="suite-progress-row"]').count(), 0, "no card match while group has no picked piece");
      assert.doesNotMatch(initialSelectedText, /Stopped\. No reason recorded|Stalled:\s*no update|Ask what happened/i, "no false intervention cue before selection");
      const initialErrRow = page.locator(".fg-row").filter({ hasText: "Hard error" }).first();
      if (await initialErrRow.isVisible()) {
        assert.equal(await initialErrRow.getAttribute("data-cat"), "frozen", "real hard error row stays frozen before selection");
      }
      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        if (narrowPane) {
          await page.getByTestId("feature-gantt").screenshot({ path: path.join(SHOTS, `gantt-initial-${width}.png`) });
        } else {
          await page.screenshot({ path: path.join(SHOTS, `gantt-initial-${width}.png`) });
        }
      }

      // On narrow layouts, open the chat drawer when checking Agent Traffic.
      const chatSwitch = page.getByTestId("shell-v2-chat-switch");
      const openChatForTraffic = async () => {
        if (await chatSwitch.isVisible()) {
          const label = (await chatSwitch.innerText()).trim();
          if (/^Open\b/i.test(label)) await chatSwitch.click();
        }
      };
      const closeChatIfNeeded = async () => {
        if (await chatSwitch.isVisible()) {
          const label = (await chatSwitch.innerText()).trim();
          if (/^Back to page/i.test(label)) await chatSwitch.click();
        }
      };

      // Agent Traffic portal button visible even with 0 historical messages, count unchanged (0).
      await openChatForTraffic();
      const trafficBtn = page.getByRole("button", { name: /^Agent traffic 0$/ });
      await trafficBtn.waitFor({ timeout: 10_000 });
      await trafficBtn.focus();
      await page.keyboard.press("Enter");
      const trafficSuite = page.locator(".shell-v2-chat-traffic [data-testid='suite-progress-row']");
      await trafficSuite.first().waitFor({ timeout: 10_000 });
      assert.equal(await trafficSuite.count(), 1, "only vibesquad suite row shown (no cross-project bleed)");
      const trafficHeadline = await trafficSuite.first().locator(".sp-headline").innerText();
      assert.equal(trafficHeadline, "Running suite · 127 files seen");
      const trafficOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(trafficOverflow <= 1, `traffic overflow ${trafficOverflow}px at ${width}px`);

      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, `gantt-traffic-${width}.png`) });
      }

      // Close chat on narrow viewports so we can interact with Gantt.
      await closeChatIfNeeded();

      // Multi-piece feature row "Suite progress": verify Piece A is already Building and NO card match until a piece is picked.
      const expandedPieces = page.locator(".fg-pieces");
      if (!(await expandedPieces.isVisible())) await featureRow.click();
      await expandedPieces.waitFor({ timeout: 5_000 });
      const pieceA = page.locator(".fg-piece").filter({ hasText: "Suite progress piece A" }).first();
      assert.equal(await pieceA.getAttribute("data-state"), "building", "expanded piece A must already be building before pick");
      assert.equal(await pieceA.locator(".fg-piece-state").innerText(), "Building");
      assert.equal(await page.locator('[data-testid="fg-selected"] [data-testid="suite-progress-row"]').count(), 0, "no card match while group has no picked piece");

      // Pick Piece A -> exact match + matches Traffic headline.
      await pieceA.click();
      const cardSuite = page.locator('[data-testid="fg-selected"] [data-testid="suite-progress-row"]');
      await cardSuite.waitFor({ timeout: 5_000 });
      assert.equal(await cardSuite.locator(".sp-headline").innerText(), trafficHeadline);
      assert.doesNotMatch(await page.getByTestId("fg-selected").innerText(), /Stopped\. No reason recorded|Ask what happened/i);

      // M1: pressed piece button AND bar segment must also project to Building (never Frozen).
      assert.equal(await pieceA.getAttribute("data-state"), "building", "pressed piece A button must reflect building");
      assert.equal(await pieceA.locator(".fg-piece-state").innerText(), "Building", "pressed piece A state label must read Building");
      const segA = featureRow.locator('.fg-bar .fg-seg[title^="Suite progress piece A:"]');
      assert.equal(await segA.getAttribute("data-state"), "building", "bar segment for piece A must reflect building");
      assert.equal(await segA.getAttribute("title"), "Suite progress piece A: Building", "bar segment tooltip for piece A must read Building");
      assert.equal(await featureRow.locator(".fg-frozen-badge").count(), 0, "no false frozen badge on row for quiet-only piece A");

      // L1: when both suite readout and last-agent activity age show in Gantt footer, clarify the agent source.
      const dlText = await page.locator('[data-testid="fg-selected"] .fg-dl').innerText().catch(() => "");
      if (/Last .*activity/i.test(dlText)) {
        assert.match(dlText, /Last agent activity/i, "agent activity age must say 'Last agent activity' alongside suite readout");
      }

      // Negative case: unrelated real hard error row stays frozen/error.
      const errRow = page.locator(".fg-row").filter({ hasText: "Hard error" }).first();
      if (await errRow.isVisible()) {
        assert.equal(await errRow.getAttribute("data-cat"), "frozen", "real hard error row must stay frozen");
      }

      // Switch to sister Piece B -> readout clears, while Piece A STAYS Building (never flips back to Frozen).
      const pieceB = page.locator(".fg-piece").filter({ hasText: "Suite progress piece B" }).first();
      await pieceB.click();
      await page.waitForTimeout(200);
      assert.equal(await cardSuite.count(), 0, "sister piece B must suppress Piece A's suite readout");
      assert.equal(await pieceA.getAttribute("data-state"), "building", "unselected piece A stays building after switching to sibling B");
      assert.equal(await pieceA.locator(".fg-piece-state").innerText(), "Building");
      assert.equal(await segA.getAttribute("data-state"), "building", "bar segment A stays building after switching to sibling B");
      assert.equal(await featureRow.locator(".fg-frozen-badge").count(), 0, "row has no false frozen badge after switching to sibling B");

      // Re-pick Piece A for screenshot and verify pane scroll width.
      await pieceA.click();
      await cardSuite.waitFor({ timeout: 5_000 });
      assert.equal(await pieceA.getAttribute("data-state"), "building");
      if (narrowPane) {
        const paneOverflow = await page.locator(".fg-win").evaluate(el => el.scrollWidth - el.clientWidth);
        assert.ok(paneOverflow <= 1, `gantt pane overflow ${paneOverflow}px at ${width}px`);
        if (SHOTS) {
          await page.getByTestId("feature-gantt").screenshot({ path: path.join(SHOTS, `gantt-selected-${width}.png`) });
        }
      } else if (SHOTS) {
        await page.screenshot({ path: path.join(SHOTS, `gantt-selected-${width}.png`) });
      }

      const finalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(finalOverflow <= 1, `final overflow ${finalOverflow}px at ${width}px`);
    });
  });
}

test("browser (1440px): Gantt pre-selection solo + sibling isolation, suite expiry recovers Frozen, and feed loss shows Last known", { skip }, async t => {
  const runningItemA = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const runningItemSolo = {
    key: KEY_R2,
    phase: "running",
    agentId: "rn-solo",
    team: "vibesquad",
    lane: "desk",
    workId: "work-solo",
    archived: false,
    full: true,
    startedAt: NOW - 900_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 44,
    filesSeenIncomplete: false,
  };
  const ambigWait1 = {
    key: KEY_W1,
    phase: "waiting",
    agentId: "rn-ambig",
    team: "vibesquad",
    lane: "desk",
    workId: "work-ambig",
    archived: false,
    full: true,
    joinedAt: NOW - 300_000,
    beatAt: NOW - 5_000,
    position: 1,
    total: 2,
  };
  const ambigWait2 = { ...ambigWait1, key: KEY_W2, position: 2 };
  const blockedSuite = {
    key: "r_4444555566667777",
    phase: "running",
    agentId: "rn-blk",
    team: "vibesquad",
    lane: "desk",
    workId: "work-blk",
    archived: false,
    full: true,
    startedAt: NOW - 600_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 10,
    filesSeenIncomplete: false,
  };
  const extraAgents = [
    { provider: "claude", cwd: "/workspace/project", id: "rn-solo", title: "Desk5 · Solo suite check", status: "running", createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "solo-suite-check", feature: "Solo suite", "vs.work-id": "work-solo" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-tool", title: "Desk6 · Tool ceiling stall", status: "running", openToolSince: NOW - 70 * 60_000, openToolName: "Bash npm test", createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "tool-ceiling-stall", feature: "Tool stall", "vs.work-id": "work-tool" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-auth", title: "Desk7 · Auth prompt", status: "running", pendingPermissions: [{ id: "p-auth", provider: "claude", name: "Bash", kind: "tool" }], createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "auth-prompt", feature: "Auth prompt", "vs.work-id": "work-auth" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-blk", title: "Desk8 · Blocked suite", status: "running", createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "blocked-suite", feature: "Blocked suite", "vs.work-id": "work-blk" } },
    { provider: "claude", cwd: "/workspace/project", id: "rn-ambig", title: "Desk9 · Ambiguous waits", status: "running", createdAt: new Date(NOW - 3_600_000).toISOString(), updatedAt: new Date(NOW - 12 * 60_000).toISOString(), labels: { team: "vibesquad", lane: "desk", role: "worker", job: "ambiguous-waits", feature: "Ambiguous waits", "vs.work-id": "work-ambig" } },
  ];
  const extraWork = [
    { workId: "work-solo", project: "vibesquad", lane: "desk", state: "active", nextAction: "Solo suite check", dispatch: { attempts: [{ agentId: "rn-solo", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-tool", project: "vibesquad", lane: "desk", state: "active", nextAction: "Tool ceiling stall", dispatch: { attempts: [{ agentId: "rn-tool", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-auth", project: "vibesquad", lane: "desk", state: "active", nextAction: "Auth prompt", dispatch: { attempts: [{ agentId: "rn-auth", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-blk", project: "vibesquad", lane: "desk", state: "blocked", nextAction: "Blocked suite", dispatch: { attempts: [{ agentId: "rn-blk", ts: new Date(NOW - 1_800_000).toISOString() }] } },
    { workId: "work-ambig", project: "vibesquad", lane: "desk", state: "active", nextAction: "Ambiguous waits", dispatch: { attempts: [{ agentId: "rn-ambig", ts: new Date(NOW - 1_800_000).toISOString() }] } },
  ];
  const fixture = makeBrowserFixture({
    suiteItems: [runningItemA, runningItemSolo, ambigWait1, ambigWait2, blockedSuite],
    skin: "final-mock",
    extraAgents,
    extraWork,
  });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const solo = [...document.querySelectorAll(".fg-row")].find(el => el.textContent?.includes("Solo suite"));
      return solo?.getAttribute("data-cat") === "moving";
    }, null, { timeout: 10_000 });

    const rowOf = (name) => gantt.locator(".fg-row").filter({ hasText: name }).first();
    // Unambiguous healthy suites are Moving before ANY click (default Calm view).
    assert.equal(await rowOf("Suite progress").getAttribute("data-cat"), "moving");
    assert.equal(await rowOf("Solo suite").getAttribute("data-cat"), "moving");
    assert.equal(await rowOf("Auth prompt").getAttribute("data-cat"), "waiting");
    assert.equal(await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText(), "2");
    assert.equal(await gantt.getByTestId("fg-kpi-frozen").locator(".fg-kpi-num").innerText(), "4");
    // Unrelated / ambiguous / blocked / tool-ceiling / hard-error rows stay Frozen behind the Frozen filter.
    await gantt.getByTestId("fg-kpi-frozen").click();
    assert.equal(await rowOf("Hard error").getAttribute("data-cat"), "frozen");
    assert.equal(await rowOf("Tool stall").getAttribute("data-cat"), "frozen");
    assert.equal(await rowOf("Blocked suite").getAttribute("data-cat"), "frozen");
    assert.equal(await rowOf("Ambiguous waits").getAttribute("data-cat"), "frozen");
    await gantt.getByTestId("fg-filter-clear").click();

    // Expire suite evidence (lastEventAt older than SUITE_EVENT_FRESH_MS) -> recover true Frozen + Ask what happened.
    const expiredA = { ...runningItemA, lastEventAt: NOW - (SUITE_EVENT_FRESH_MS + 5_000) };
    const expiredSolo = { ...runningItemSolo, lastEventAt: NOW - (SUITE_EVENT_FRESH_MS + 5_000) };
    fixture.setSuite({
      status: 200,
      body: { available: true, observedAt: NOW + 10_000, queueTotal: 2, items: [expiredA, expiredSolo, ambigWait1, ambigWait2, blockedSuite] },
    });
    await page.waitForFunction(() => {
      const num = document.querySelector('[data-testid="fg-kpi-frozen"] .fg-kpi-num');
      return num?.textContent === "5";
    }, null, { timeout: 10_000 });
    assert.equal(await gantt.getByTestId("fg-kpi-moving").locator(".fg-kpi-num").innerText(), "1");
    assert.equal(await rowOf("Suite progress").locator(".fg-frozen-badge").innerText(), "1 frozen", "expired Piece A restores frozen badge");
    const pieceA = gantt.locator(".fg-piece").filter({ hasText: "Suite progress piece A" }).first();
    if (!(await pieceA.isVisible())) await rowOf("Suite progress").click();
    await pieceA.waitFor({ timeout: 5_000 });
    assert.equal(await pieceA.getAttribute("data-state"), "frozen", "expired suite evidence must recover true frozen on piece A");
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /Ask what happened/i, "expired suite evidence must restore Ask what happened cue");
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "gantt-expired-1440.png") });
    }

    // Restore fresh suite, select Piece A, then simulate feed loss -> card shows Last known while quiet override drops.
    fixture.setSuite({
      status: 200,
      body: { available: true, observedAt: NOW + 20_000, queueTotal: 2, items: [runningItemA, runningItemSolo, ambigWait1, ambigWait2, blockedSuite] },
    });
    await page.waitForFunction(() => {
      const p = [...document.querySelectorAll(".fg-piece")].find(el => el.textContent?.includes("Suite progress piece A"));
      return p?.getAttribute("data-state") === "building";
    }, null, { timeout: 10_000 });
    await pieceA.click();
    const cardSuite = gantt.locator('[data-testid="fg-selected"] [data-testid="suite-progress-row"]');
    await cardSuite.waitFor({ timeout: 5_000 });
    assert.equal(await cardSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");

    fixture.setSuite({
      status: 503,
      body: { available: false, observedAt: NOW + 30_000, unavailableReason: "source-unavailable", queueTotal: 0, items: [] },
    });
    await page.waitForFunction(() => {
      const h = document.querySelector('[data-testid="fg-selected"] [data-testid="suite-progress-row"] .sp-headline');
      return h?.textContent?.startsWith("Last known · ");
    }, null, { timeout: 10_000 });
    assert.equal(await cardSuite.locator(".sp-headline").innerText(), "Last known · Running suite · 127 files seen");
    assert.equal(await pieceA.getAttribute("data-state"), "frozen", "feed loss must drop quiet override and restore frozen");
    assert.match(await gantt.getByTestId("fg-selected").innerText(), /Ask what happened/i, "feed loss must restore Ask what happened");
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, "gantt-last-known-1440.png") });
    }
  });
});

test("browser (1440px, 320px): skin-off FeatureTimelineView + FeatureDetailView + feed loss + stale holder", { skip }, async t => {
  const runningItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const fixture = makeBrowserFixture({ suiteItems: [runningItem], skin: "off" });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    await page.getByTestId("feature-timeline").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1200);

    // Select Piece A in skin-off FeatureTimelineView.
    await page.locator(".fx-name", { hasText: "Suite progress piece A" }).first().click();
    const fxSuite = page.locator('[data-testid="fx-detail"] [data-testid="suite-progress-row"]');
    await fxSuite.waitFor({ timeout: 10_000 });
    assert.equal(await fxSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "fx-detail-1440.png") });
    }

    // Check 320px overflow on skin-off Timeline.
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(200);
    const overflow320 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow320 <= 1, `skin-off fx-detail overflow ${overflow320}px at 320px`);

    // Check Agent Traffic in skin-off mode (inline button, 0 history, shows vibesquad suite row).
    await page.setViewportSize({ width: 1440, height: 900 });
    const inlineTraffic = page.getByRole("button", { name: /^Agent traffic \(0\)$/ });
    await inlineTraffic.waitFor({ timeout: 10_000 });
    await inlineTraffic.focus();
    await page.keyboard.press("Enter");
    const inlineSuite = page.locator(".shell-v2-chat-traffic [data-testid='suite-progress-row']");
    await inlineSuite.waitFor({ timeout: 5_000 });
    assert.equal(await inlineSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");
  });
});

test("browser (1440px, 320px): FeatureDetailView opened from Gantt + feed loss marks Last known", { skip }, async t => {
  const runningItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const fixture = makeBrowserFixture({ suiteItems: [runningItem], skin: "final-mock" });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(800);
    const featureRow = gantt.locator(".fg-row").filter({ hasText: "Suite progress" }).first();
    const pieceA = gantt.locator(".fg-piece").filter({ hasText: "Suite progress piece A" }).first();
    if (!(await pieceA.isVisible())) await featureRow.click();
    await pieceA.waitFor({ timeout: 5_000 });
    await pieceA.click();
    await gantt.getByTestId("fg-open-feature").click();

    const detail = page.getByTestId("feature-detail");
    await detail.waitFor({ timeout: 15_000 });
    const fdSuite = detail.locator('[data-testid="suite-progress-row"]').first();
    await fdSuite.waitFor({ timeout: 10_000 });
    assert.equal(await fdSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");
    assert.match(await detail.getByTestId("fd-on-it").innerText(), /On it now/i);
    assert.doesNotMatch(await detail.innerText(), /Nobody is moving it forward/i);

    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "feature-detail-1440.png") });
    }

    // Simulate feed loss -> prior value marked "Last known" and quiet override drops.
    fixture.setSuite({ status: 503, body: { available: false, observedAt: NOW + 5_000, unavailableReason: "source-unavailable", queueTotal: 0, items: [] } });
    await page.waitForTimeout(5_600);
    assert.match(await fdSuite.locator(".sp-headline").innerText(), /^Last known · Running suite · 127 files seen$/);

    // Check 320px overflow on Feature detail.
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(200);
    const fdOverflow320 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(fdOverflow320 <= 1, `feature-detail overflow ${fdOverflow320}px at 320px`);
    if (SHOTS) {
      await page.screenshot({ path: path.join(SHOTS, "feature-detail-320.png") });
    }
  });
});

// ─── M2: Browser Feature Plan diagram/list/count ──────────────────────────────

test("browser (1440px): FeatureDetailView plan diagram/list/count updates exact piece and preserves sibling error", { skip }, async t => {
  const runningItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const errSibling = {
    provider: "claude",
    cwd: "/workspace/project",
    id: "rn-err-sib",
    title: "Desk4 · Hard error sibling",
    status: "error",
    lastError: "Assertion failed on sibling build",
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW - 12 * 60_000).toISOString(),
    labels: { team: "vibesquad", lane: "desk", role: "worker", job: "suite-err-sib", feature: "Suite progress", unit: "unit-err-sib", "vs.work-id": "work-err-sib" },
  };
  const errSiblingWork = {
    workId: "work-err-sib",
    project: "vibesquad",
    lane: "desk",
    state: "active",
    nextAction: "Hard error sibling",
    dispatch: { attempts: [{ agentId: "rn-err-sib", ts: new Date(NOW - 1_800_000).toISOString() }] },
  };
  const fixture = makeBrowserFixture({
    suiteItems: [runningItem],
    skin: "final-mock",
    extraAgents: [errSibling],
    extraWork: [errSiblingWork],
  });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=feature%3Awork%3Awork-a",
    });
    const detail = page.getByTestId("feature-detail");
    await detail.waitFor({ timeout: 15_000 });
    await detail.locator('[data-testid="suite-progress-row"]').first().waitFor({ timeout: 10_000 });

    const planPicture = detail.getByTestId("fd-plan-picture");
    await planPicture.waitFor({ timeout: 10_000 });
    const legendText = await planPicture.locator(".fd-plan-legend").innerText();
    // Piece A (projected quiet-only -> Building) + Piece B (running sibling -> Building) + Hard error sibling (genuine error -> Stuck).
    assert.match(legendText, /2\s+Building/i, `expected 2 Building in legend, got: ${legendText}`);
    assert.match(legendText, /1\s+Stuck/i, `expected 1 Stuck (genuine sibling error) in legend, got: ${legendText}`);

    const linesText = await detail.getByTestId("fd-plan-lines").innerText();
    assert.match(linesText, /Suite progress piece A[\s\S]*Building/i);
    assert.match(linesText, /Suite progress piece B[\s\S]*Building/i);
    assert.match(linesText, /Hard error sibling[\s\S]*Stuck/i);
    if (SHOTS) {
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, "feature-plan-1440.png") });
    }
  });
});

// ─── M3: Native PhoneCockpit Timeline/Floor (390px, 320px) + Feature Route ───

for (const width of [390, 320]) {
  test(`browser phone (${width}px): native PhoneCockpit Floor inspector shows suite readout, clears false Stalled, routes Open feature, and handles negatives`, { skip }, async t => {
    const height = width === 390 ? 844 : 700;
    const runningItem = {
      key: KEY_R1,
      phase: "running",
      agentId: "rn-w1",
      team: "vibesquad",
      lane: "desk",
      workId: "work-a",
      archived: false,
      full: true,
      startedAt: NOW - 1_320_000,
      lastEventAt: NOW - 4_000,
      filesSeen: 127,
      filesSeenIncomplete: false,
    };
    const fixture = makeBrowserFixture({ suiteItems: [runningItem], skin: "final-mock" });
    const phoneInit = fixture.initScript.replace(
      'localStorage.setItem("vs.timeline.promiseView.v2", "timeline");',
      'localStorage.setItem("vs.timeline.promiseView.v2", "floor");\n    sessionStorage.setItem("vs.phone.shellTab", "Timeline");',
    );
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        contextOptions: { viewport: { width, height }, colorScheme: "dark" },
        initScript: phoneInit,
        routeHandlers: fixture.routeHandlers,
        url: baseUrl + "/?team=vibesquad",
      });
      await page.getByTestId("phone-cockpit").waitFor({ timeout: 15_000 });
      await page.getByTestId("phone-floor-shell").waitFor({ timeout: 15_000 });
      await page.waitForTimeout(1000);

      // Zero overflow on Floor shell.
      const floorOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(floorOverflow <= 1, `phone floor overflow ${floorOverflow}px at ${width}px`);

      // Piece A moving card must show BUILDING (never STALLED) while fresh suite progress is live on the default split Floor.
      const cardA = page.getByTestId("floor-oc-work:work-a");
      await cardA.waitFor({ timeout: 10_000 });
      const cardAText = await cardA.innerText();
      assert.doesNotMatch(cardAText, /\bSTALLED\b/i, `phone Floor moving card A must not read STALLED: ${cardAText}`);
      assert.match(cardAText, /\bBUILDING\b/i, `phone Floor moving card A should read BUILDING: ${cardAText}`);

      // Open default split Floor detail drawer for Piece A.
      await cardA.locator('.floor-oc-card[role="button"]').click();
      const drawer = page.getByTestId("floor-split-drawer");
      await drawer.waitFor({ timeout: 5_000 });
      const drawerSuite = drawer.locator('[data-testid="suite-progress-row"]');
      await drawerSuite.waitFor({ timeout: 5_000 });
      assert.equal(await drawerSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");
      const drawerText = await drawer.innerText();
      assert.doesNotMatch(drawerText, /\bStalled\b|\bFrozen\b|Ask what happened/i, `phone Floor drawer A must not show false Stalled/Frozen/Ask: ${drawerText}`);
      // L1: when both agent age and suite readout are shown, label must say Last agent activity.
      if (/Last .*activ/i.test(drawerText)) {
        assert.match(drawerText, /Last agent activity:/i, `phone Floor drawer must clarify Last agent activity: ${drawerText}`);
      }

      const drawerOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(drawerOverflow <= 1, `phone floor drawer overflow ${drawerOverflow}px at ${width}px`);

      if (SHOTS) {
        fs.mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: path.join(SHOTS, `phone-floor-inspector-${width}.png`) });
      }

      // M3 Part B: Tap "Try / Open" -> routes to native FeatureDetailView for exact row work-a, NOT finished worker Overlord or synthetic group key.
      const openFeatBtn = drawer.getByTestId("floor-split-try");
      await openFeatBtn.waitFor({ timeout: 5_000 });
      await openFeatBtn.click();
      const detail = page.getByTestId("feature-detail");
      await detail.waitFor({ timeout: 10_000 });
      assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0, "must never fall through to finished worker Overlord");
      assert.equal(new URL(page.url()).searchParams.get("agent"), "feature:work:work-a", "Try / Open must target exact row key work:work-a");
      const fdSuite = detail.locator('[data-testid="suite-progress-row"]').first();
      await fdSuite.waitFor({ timeout: 10_000 });
      assert.equal(await fdSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");
      const fdOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(fdOverflow <= 1, `phone feature-detail overflow ${fdOverflow}px at ${width}px`);

      if (SHOTS) {
        await page.screenshot({ path: path.join(SHOTS, `phone-feature-detail-${width}.png`) });
      }

      // Back returns cleanly to Phone Timeline/Floor.
      await detail.getByTestId("fd-back").click();
      await page.getByTestId("phone-floor-shell").waitFor({ timeout: 10_000 });

      // Negative cases on default split phone Floor: real hard error stays FAILED · LEAD, stale/feed loss restores STALLED.
      const errCard = page.getByTestId("floor-oc-work:work-err");
      await errCard.waitFor({ timeout: 5_000 });
      assert.match(await errCard.innerText(), /FAILED/i, "real hard error must stay FAILED on phone Floor");
      await errCard.locator('.floor-oc-card[role="button"]').click();
      await drawer.waitFor({ timeout: 5_000 });
      const errDrawerText = await drawer.innerText();
      assert.match(errDrawerText, /FAILED|Assertion failed on live build/i, `real hard error must keep failure detail: ${errDrawerText}`);
      await drawer.getByTestId("floor-split-drawer-close").click();

      // Classic Floor tab still preserves inspector suite readout, hard-error Ask what happened, and Open feature routing.
      const ensureClassicCardA = async () => {
        const classicCard = page.getByTestId("floor-station-work:work-a");
        const moreMoving = page.getByTestId("floor-moving-more");
        await page.getByTestId("floor-moving").waitFor({ timeout: 10_000 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        if (await moreMoving.isVisible()) await moreMoving.click();
        await classicCard.waitFor({ timeout: 10_000 });
        return classicCard;
      };
      await page.getByTestId("floor-page-classic").click();
      const classicCardA = await ensureClassicCardA();
      assert.match(await classicCardA.innerText(), /\bBUILDING\b/i, "Classic Floor moving card A should read BUILDING");
      await classicCardA.click();
      const insp = page.getByTestId("floor-inspector");
      await insp.waitFor({ timeout: 5_000 });
      assert.equal(await insp.locator('[data-testid="suite-progress-row"] .sp-headline').innerText(), "Running suite · 127 files seen");
      const inspText = await insp.innerText();
      assert.doesNotMatch(inspText, /\bStalled\b|\bFrozen\b|Ask what happened/i);
      if (/Last .*activ/i.test(inspText)) {
        assert.match(inspText, /Last agent activity:/i);
      }
      await insp.getByTestId("floor-inspector-close").click();
      const classicErrCard = page.locator(".floor-unblock-row").filter({ hasText: "Hard error task" }).first();
      await classicErrCard.waitFor({ timeout: 5_000 });
      await classicErrCard.click();
      await insp.waitFor({ timeout: 5_000 });
      assert.match(await insp.innerText(), /Failed|Ask what happened/i, "Classic Floor hard error must keep Failed/Ask what happened");
      await insp.getByTestId("floor-inspector-close").click();

      // Simulate stale holder -> quiet override drops and STALLED returns on Piece A (Classic and default Split).
      fixture.setSuite({
        status: 200,
        body: {
          available: true,
          observedAt: NOW + 10_000,
          queueTotal: 0,
          items: [{ key: KEY_R1, phase: "stale", agentId: "rn-w1", team: "vibesquad", lane: "desk", workId: "work-a", archived: false, full: true, reason: "holder-died", lastEventAt: NOW - 180_000 }],
        },
      });
      await page.waitForTimeout(5_600);
      const staleClassicA = await ensureClassicCardA();
      assert.match(await staleClassicA.innerText(), /\bSTALLED\b/i, "stale suite holder must restore STALLED on Classic Floor");
      await staleClassicA.click();
      await insp.waitFor({ timeout: 5_000 });
      assert.equal(await insp.locator('[data-testid="suite-progress-row"] .sp-headline').innerText(), "Suite holder exited before recording a result");
      await insp.getByTestId("floor-inspector-close").click();

      await page.getByTestId("floor-page-split").click();
      const staleSplitA = page.getByTestId("floor-oc-work:work-a");
      await staleSplitA.waitFor({ timeout: 5_000 });
      assert.match(await staleSplitA.innerText(), /\bSTALLED\b/i, "stale suite holder must restore STALLED on default split Floor");
      await staleSplitA.locator('.floor-oc-card[role="button"]').click();
      await drawer.waitFor({ timeout: 5_000 });
      assert.equal(await drawer.locator('[data-testid="suite-progress-row"] .sp-headline').innerText(), "Suite holder exited before recording a result");
    });
  });
}

// ─── L2: Stable polite announcer node across waiting -> running ───────────────

test("browser (1440px): stable polite live announcer persists across waiting -> running and elapsed stays silent", { skip }, async t => {
  const waitingItem = {
    key: KEY_W1,
    phase: "waiting",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    joinedAt: NOW - 60_000,
    beatAt: NOW - 4_000,
    position: 1,
    total: 2,
  };
  const runningItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 10_000,
    lastEventAt: NOW - 2_000,
    filesSeen: 42,
    filesSeenIncomplete: false,
  };
  const fixture = makeBrowserFixture({ suiteItems: [waitingItem], skin: "final-mock" });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Atimeline",
    });
    await page.locator('[data-skin-view="final-mock"]').waitFor({ timeout: 15_000 });
    const trafficBtn = page.getByRole("button", { name: /^Agent traffic 0$/ });
    await trafficBtn.waitFor({ timeout: 10_000 });
    await trafficBtn.click();

    const listAnnouncer = page.getByTestId("suite-progress-live");
    await listAnnouncer.waitFor({ timeout: 10_000 });
    assert.equal(await listAnnouncer.getAttribute("role"), "status");
    assert.equal(await listAnnouncer.getAttribute("aria-live"), "polite");
    const initialText = await listAnnouncer.innerText();
    assert.equal(initialText, "Waiting for suite slot · #1 of 2");
    assert.doesNotMatch(initialText, /elapsed|heartbeat/i, "announcer must not include elapsed or heartbeat");

    // Capture exact DOM node identity before waiting -> running key swap.
    await page.evaluate(() => {
      window.__spListLiveNode = document.querySelector('[data-testid="suite-progress-live"]');
    });

    // Wait >1.5s to verify ticking elapsed seconds do not alter announcer text.
    await page.waitForTimeout(1_600);
    assert.equal(await listAnnouncer.innerText(), initialText, "elapsed ticks must stay silent in live announcer");

    // Transition waiting (w_...) -> running (r_...).
    fixture.setSuite({
      status: 200,
      body: { available: true, observedAt: NOW + 10_000, queueTotal: 0, items: [runningItem] },
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="suite-progress-live"]')?.textContent === "Running suite · 42 files seen",
      null,
      { timeout: 10_000 },
    );
    const sameListNode = await page.evaluate(() => window.__spListLiveNode === document.querySelector('[data-testid="suite-progress-live"]'));
    assert.equal(sameListNode, true, "SuiteProgressList polite announcer DOM node must stay identical across waiting -> running");
    await page.waitForTimeout(1_600);
    assert.equal(await listAnnouncer.innerText(), "Running suite · 42 files seen", "running elapsed ticks must stay silent");
  });
});

// ─── M3 Part B cold deep link check ───────────────────────────────────────────

test("browser phone (390px): cold ?agent=feature:... link opens FeatureDetailView instead of Overlord finished note", { skip }, async t => {
  const fixture = makeBrowserFixture({ suiteItems: [], skin: "final-mock" });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark" },
      initScript: fixture.initScript,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&agent=feature%3Awork%3Awork-a",
    });
    const detail = page.getByTestId("feature-detail");
    await detail.waitFor({ timeout: 15_000 });
    assert.equal(await page.getByTestId("phone-worker-finished-note").count(), 0);
    assert.equal(await page.getByTestId("phone-worker-head").count(), 0);
    assert.match(await detail.getByTestId("fd-title").innerText(), /Suite progress piece A/i);
  });
});

// ─── idea-4521: Phone FeatureDetail subbar overlap, stage labels & Timeline tab highlight ─

test("browser phone (320px, 390px × dark/light) + desktop (1440px): FeatureDetail subbar targets, stage labels, Timeline tab highlight, reload/Back/Forward, and shipped fonts", { skip }, async t => {
  const heldWork = {
    workId: "work-resume-wide",
    project: "vibesquad",
    lane: "desk",
    state: "held",
    waveNumber: 12,
    nextAction: "Wide label held feature",
    heldAt: new Date(NOW - 600_000).toISOString(),
  };
  const runningItem = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const fixture = makeBrowserFixture({ suiteItems: [runningItem], skin: "final-mock", extraWork: [heldWork] });
  const distFontsDir = path.join(REPO_ROOT, "dist", "fonts");
  const distAssetsDir = path.join(REPO_ROOT, "dist", "assets");
  const shippedFontRoute = [
    /\.(woff2?|ttf|otf|eot)(?:\?|$)/i,
    (route) => {
      const pathname = new URL(route.request().url()).pathname;
      const baseDir = pathname.startsWith("/fonts/") ? distFontsDir : pathname.startsWith("/assets/") ? distAssetsDir : null;
      const name = path.basename(pathname);
      const file = baseDir ? path.join(baseDir, name) : null;
      if (file && fs.existsSync(file)) {
        const ext = path.extname(name).toLowerCase();
        const contentType = ext === ".woff" ? "font/woff" : ext === ".ttf" ? "font/ttf" : "font/woff2";
        return route.fulfill({ status: 200, contentType, body: fs.readFileSync(file) });
      }
      return route.fulfill({ status: 200, contentType: "font/woff2", body: "" });
    },
  ];
  const subbarRoutes = [...fixture.routeHandlers, shippedFontRoute];
  const baseInit = (theme) => fixture.initScript
    .replace('localStorage.setItem("vs.theme", "dark");', `localStorage.setItem("vs.theme", ${JSON.stringify(theme)});`)
    .replace(
      'localStorage.setItem("vs.timeline.promiseView.v2", "timeline");',
      'localStorage.setItem("vs.timeline.promiseView.v2", "floor");\n    sessionStorage.setItem("vs.phone.shellTab", "Timeline");',
    );
  const assertShippedFontLoaded = async (page, label) => {
    const loaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...new Set([...document.fonts].filter(f => f.status === "loaded").map(f => f.family.replace(/^["']|["']$/g, "")))];
    });
    assert.ok(loaded.includes("Plus Jakarta Sans"), `${label}: expected shipped Plus Jakarta Sans loaded, got ${JSON.stringify(loaded)}`);
  };

  const inspectSubbarAndStages = async (page) => page.evaluate(() => {
    const rectOf = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
    };
    const overlap = (a, b) => Boolean(a && b && a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5);
    const hitSelf = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    const subbar = rectOf(".fd-subbar");
    const back = rectOf('[data-testid="fd-back"]');
    const ask = rectOf('[data-testid="fd-ask-overlord"]');
    const park = rectOf('[data-testid="fd-park"]');
    const wave = rectOf('[data-testid="fd-wave"]');
    const inside = (r) => Boolean(r && subbar && r.left >= subbar.left - 1 && r.right <= subbar.right + 1 && r.top >= subbar.top - 1 && r.bottom <= subbar.bottom + 1);
    const clippedStages = [...document.querySelectorAll(".fd-stage-label")]
      .filter(el => el.scrollWidth > el.clientWidth + 1)
      .map(el => ({ text: el.textContent, cw: el.clientWidth, sw: el.scrollWidth }));
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      subbarHeight: subbar ? Math.round(subbar.height) : 0,
      subbarOverflow: (() => {
        const s = document.querySelector(".fd-subbar");
        return s ? s.scrollWidth - s.clientWidth : 0;
      })(),
      inside: { back: inside(back), ask: inside(ask), park: inside(park), wave: inside(wave) },
      overlaps: {
        backAsk: overlap(back, ask),
        askPark: overlap(ask, park),
        parkWave: overlap(park, wave),
        backWave: overlap(back, wave),
        askWave: overlap(ask, wave),
      },
      hits: {
        back: hitSelf('[data-testid="fd-back"]'),
        ask: hitSelf('[data-testid="fd-ask-overlord"]'),
        park: hitSelf('[data-testid="fd-park"]'),
      },
      clippedStages,
      parkText: document.querySelector('[data-testid="fd-park"]')?.textContent?.trim() ?? "",
      waveText: document.querySelector('[data-testid="fd-wave"]')?.textContent?.trim() ?? "",
    };
  });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const width of [320, 390]) {
      for (const theme of ["dark", "light"]) {
        const { page } = await openPage({
          contextOptions: { viewport: { width, height: width === 320 ? 640 : 844 }, colorScheme: theme },
          initScript: baseInit(theme),
          routeHandlers: subbarRoutes,
          url: baseUrl + "/?team=vibesquad",
        });
        await page.getByTestId("phone-floor-shell").waitFor({ timeout: 15_000 });
        const cardA = page.getByTestId("floor-oc-work:work-a");
        await cardA.waitFor({ timeout: 10_000 });
        await cardA.locator('.floor-oc-card[role="button"]').click();
        const drawer = page.getByTestId("floor-split-drawer");
        await drawer.waitFor({ timeout: 5_000 });
        await drawer.getByTestId("floor-split-try").click();

        const detail = page.getByTestId("feature-detail");
        await detail.waitFor({ timeout: 10_000 });
        await detail.getByTestId("fd-park").waitFor({ timeout: 10_000 });
        await assertShippedFontLoaded(page, `${width}/${theme}`);
        await page.waitForTimeout(150);

        const assertTimelineSelected = async (step) => {
          assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "true", `${width}/${theme} (${step}): Timeline tab should be selected`);
          assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "false", `${width}/${theme} (${step}): Chat tab must not be selected`);
          assert.equal(await page.locator("#shell-v2-phone-panel").getAttribute("aria-labelledby"), "shell-v2-phone-tab-timeline", `${width}/${theme} (${step}): panel aria-labelledby`);
        };
        const assertChatSelected = async (step) => {
          assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true", `${width}/${theme} (${step}): Chat tab should be selected`);
          assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "false", `${width}/${theme} (${step}): Timeline tab must not be selected`);
          assert.equal(await page.locator("#shell-v2-phone-panel").getAttribute("aria-labelledby"), "shell-v2-phone-tab-chat", `${width}/${theme} (${step}): panel aria-labelledby`);
        };

        // Tab highlight reflects Timeline origin (not misleading Chat), and aria-labelledby agrees.
        await assertTimelineSelected("initial open");

        const m = await inspectSubbarAndStages(page);
        assert.ok(m.docOverflow <= 1, `${width}/${theme}: doc overflow ${m.docOverflow}px`);
        assert.ok(m.subbarOverflow <= 1, `${width}/${theme}: subbar overflow ${m.subbarOverflow}px`);
        assert.deepEqual(m.inside, { back: true, ask: true, park: true, wave: true }, `${width}/${theme}: all subbar items stay inside`);
        assert.deepEqual(m.overlaps, { backAsk: false, askPark: false, parkWave: false, backWave: false, askWave: false }, `${width}/${theme}: no subbar overlap`);
        assert.deepEqual(m.hits, { back: true, ask: true, park: true }, `${width}/${theme}: center pointer targets hit each button`);
        assert.deepEqual(m.clippedStages, [], `${width}/${theme}: no stage label clipping`);

        // Real pointer click at the center of Park opens and closes the confirmation banner.
        await detail.getByTestId("fd-park").click();
        await detail.getByTestId("fd-park-confirm").waitFor({ timeout: 5_000 });
        await detail.getByTestId("fd-park-no").click();
        assert.equal(await detail.getByTestId("fd-park-confirm").count(), 0);

        // M1: actual browser reload on Feature opened from Timeline restores Timeline highlight, ARIA, and Back -> Floor.
        await page.reload({ waitUntil: "domcontentloaded" });
        await detail.waitFor({ timeout: 15_000 });
        await detail.getByTestId("fd-park").waitFor({ timeout: 10_000 });
        await assertShippedFontLoaded(page, `${width}/${theme} reload`);
        assert.equal(await page.evaluate(() => Boolean(history.state?.phoneFeatureFromTimeline)), true, `${width}/${theme}: history entry retains phoneFeatureFromTimeline after reload`);
        await assertTimelineSelected("after reload");
        const mReload = await inspectSubbarAndStages(page);
        assert.deepEqual(mReload.inside, { back: true, ask: true, park: true, wave: true }, `${width}/${theme} reload: all subbar items stay inside`);
        assert.deepEqual(mReload.overlaps, { backAsk: false, askPark: false, parkWave: false, backWave: false, askWave: false }, `${width}/${theme} reload: no subbar overlap`);
        assert.deepEqual(mReload.hits, { back: true, ask: true, park: true }, `${width}/${theme} reload: center pointer targets hit each button`);
        assert.deepEqual(mReload.clippedStages, [], `${width}/${theme} reload: no stage label clipping`);

        // Back returns to Phone Floor with Timeline still highlighted.
        await detail.getByTestId("fd-back").click();
        await page.getByTestId("phone-floor-shell").waitFor({ timeout: 10_000 });
        await assertTimelineSelected("after fd-back");

        // Browser Forward returns to Feature with Timeline still highlighted, then Back returns to Floor.
        await page.goForward();
        await detail.waitFor({ timeout: 10_000 });
        await assertTimelineSelected("after goForward");
        await page.goBack();
        await page.getByTestId("phone-floor-shell").waitFor({ timeout: 10_000 });
        await assertTimelineSelected("after goBack");

        // Switching away to Chat tab clears Timeline highlight cleanly.
        await page.goForward();
        await detail.waitFor({ timeout: 10_000 });
        await assertTimelineSelected("before Chat switch");
        await page.locator("#shell-v2-phone-tab-chat").click();
        await assertChatSelected("after Chat switch");
        assert.equal(await detail.count(), 0, `${width}/${theme}: switching to Chat leaves FeatureDetail`);
        await page.close();
      }
    }

    // M1 extra: child worker opened from Timeline-origin Feature must not inherit phoneFeatureFromTimeline,
    // and cold link / mismatched stale worker history state must stay on Chat tab.
    {
      const { page } = await openPage({
        contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark" },
        initScript: baseInit("dark"),
        routeHandlers: subbarRoutes,
        url: baseUrl + "/?team=vibesquad",
      });
      await page.getByTestId("phone-floor-shell").waitFor({ timeout: 15_000 });
      const cardA = page.getByTestId("floor-oc-work:work-a");
      await cardA.waitFor({ timeout: 10_000 });
      await cardA.locator('.floor-oc-card[role="button"]').click();
      await page.getByTestId("floor-split-drawer").getByTestId("floor-split-try").click();
      const detail = page.getByTestId("feature-detail");
      await detail.waitFor({ timeout: 10_000 });
      await detail.locator(".fd-worker-name").first().waitFor({ timeout: 10_000 });
      await detail.locator(".fd-worker-name").first().click();
      await page.waitForFunction(() => new URL(location.href).searchParams.get("agent") === "rn-w1", null, { timeout: 10_000 });
      assert.equal(await page.evaluate(() => Boolean(history.state?.phoneFeatureFromTimeline)), false, "child worker must not inherit phoneFeatureFromTimeline");
      assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true");
      assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "false");
      await page.goBack();
      await detail.waitFor({ timeout: 10_000 });
      assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "true", "returning from child worker restores Feature Timeline highlight");
      await page.goBack();
      await page.getByTestId("phone-floor-shell").waitFor({ timeout: 10_000 });
      assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "true");

      // Mismatched stale phoneFeatureFromTimeline on a non-feature worker route is ignored on reload.
      await page.goto(baseUrl + "/?team=vibesquad&agent=rn-w1", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(200);
      await page.evaluate(() => history.replaceState({ phoneWorkerPushed: true, phoneFeatureFromTimeline: true }, "", location.href));
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("#shell-v2-phone-tab-chat").waitFor({ timeout: 10_000 });
      assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true", "stale flag on normal worker must keep Chat tab");
      assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "false");
      assert.equal(await page.locator("#shell-v2-phone-panel").getAttribute("aria-labelledby"), "shell-v2-phone-tab-chat");
      await page.close();
    }

    // Wider labels (Resume + Wave 12) at 320px and 390px (dark/light) with shipped fonts.
    for (const width of [320, 390]) {
      for (const theme of ["dark", "light"]) {
        const { page } = await openPage({
          contextOptions: { viewport: { width, height: width === 320 ? 640 : 844 }, colorScheme: theme },
          initScript: baseInit(theme),
          routeHandlers: subbarRoutes,
          url: baseUrl + "/?team=vibesquad&agent=feature%3Awork%3Awork-resume-wide",
        });
        const detail = page.getByTestId("feature-detail");
        await detail.waitFor({ timeout: 15_000 });
        await detail.getByTestId("fd-park").waitFor({ timeout: 10_000 });
        await assertShippedFontLoaded(page, `wide ${width}/${theme}`);
        await page.waitForTimeout(150);
        // Cold link stays on Chat tab (no phoneFeatureFromTimeline in history).
        assert.equal(await page.locator("#shell-v2-phone-tab-chat").getAttribute("aria-selected"), "true", `wide ${width}/${theme}: cold link stays on Chat`);
        assert.equal(await page.locator("#shell-v2-phone-tab-timeline").getAttribute("aria-selected"), "false", `wide ${width}/${theme}: cold link must not select Timeline`);
        const m = await inspectSubbarAndStages(page);
        assert.equal(m.parkText, "Resume");
        assert.equal(m.waveText, "Wave 12");
        assert.ok(m.docOverflow <= 1, `wide ${width}/${theme}: doc overflow ${m.docOverflow}px`);
        assert.ok(m.subbarOverflow <= 1, `wide ${width}/${theme}: subbar overflow ${m.subbarOverflow}px`);
        assert.deepEqual(m.inside, { back: true, ask: true, park: true, wave: true }, `wide ${width}/${theme}: all subbar items stay inside`);
        assert.deepEqual(m.overlaps, { backAsk: false, askPark: false, parkWave: false, backWave: false, askWave: false }, `wide ${width}/${theme}: no overlap`);
        assert.deepEqual(m.hits, { back: true, ask: true, park: true }, `wide ${width}/${theme}: center pointer targets hit each button`);
        assert.deepEqual(m.clippedStages, [], `wide ${width}/${theme}: no stage label clipping`);
        await detail.getByTestId("fd-park").click();
        await detail.getByTestId("fd-park-confirm").waitFor({ timeout: 5_000 });
        await page.close();
      }
    }

    // Desktop 1440px subbar stays single-row with no overlap or clipping for both Park and Resume + Wave 12.
    for (const [label, key, expectedPark, expectedWave] of [
      ["Park", "work-a", "Park", "Wave 1"],
      ["Resume", "work-resume-wide", "Resume", "Wave 12"],
    ]) {
      const { page } = await openPage({
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
        initScript: baseInit("dark"),
        routeHandlers: subbarRoutes,
        url: baseUrl + `/?team=vibesquad&focus=1&agent=feature%3Awork%3A${key}`,
      });
      const detail = page.getByTestId("feature-detail");
      await detail.waitFor({ timeout: 15_000 });
      // Under final-mock desktop, StationSubbar portals .fd-subbar into feature-detail-frame's shared subbar slot.
      await page.getByTestId("fd-park").waitFor({ timeout: 10_000 });
      await assertShippedFontLoaded(page, `desktop 1440 ${label}`);
      await page.waitForTimeout(150);
      const m = await inspectSubbarAndStages(page);
      assert.equal(m.parkText, expectedPark, `desktop 1440 ${label}: button label`);
      assert.equal(m.waveText, expectedWave, `desktop 1440 ${label}: wave label`);
      assert.ok(m.subbarHeight <= 36, `desktop 1440 ${label}: subbar stays single-row (${m.subbarHeight}px)`);
      assert.deepEqual(m.inside, { back: true, ask: true, park: true, wave: true });
      assert.deepEqual(m.overlaps, { backAsk: false, askPark: false, parkWave: false, backWave: false, askWave: false });
      assert.deepEqual(m.hits, { back: true, ask: true, park: true });
      assert.deepEqual(m.clippedStages, []);
      await page.getByTestId("fd-park").click();
      await detail.getByTestId("fd-park-confirm").waitFor({ timeout: 5_000 });
      await page.close();
    }
  });
});

// ─── M2 rn-b8babd58154d: Gated old error body must not override newer live poll ─

test("browser (1440px): late gated 503 body resolution or rejection does not override newer live snapshot, while real in-order 503 shows Last known", { skip }, async t => {
  const item127 = {
    key: KEY_R1,
    phase: "running",
    agentId: "rn-w1",
    team: "vibesquad",
    lane: "desk",
    workId: "work-a",
    archived: false,
    full: true,
    startedAt: NOW - 1_320_000,
    lastEventAt: NOW - 4_000,
    filesSeen: 127,
    filesSeenIncomplete: false,
  };
  const item140 = { ...item127, lastEventAt: NOW - 1_000, filesSeen: 140 };
  const item155 = { ...item127, lastEventAt: NOW - 500, filesSeen: 155 };
  const fixture = makeBrowserFixture({ suiteItems: [item127], skin: "final-mock" });

  // Wrap fetch strictly for /__vibesquad/runner/suite-progress so tests can gate response.json() deterministically.
  const pollGateInit = `${fixture.initScript}
    (() => {
      const origFetch = window.fetch.bind(window);
      const gates = [];
      let queue = [];
      window.__spGate = {
        push(step) { queue.push(step); },
        waitForBodyEntered(id) {
          return new Promise((resolve) => {
            const check = () => {
              const g = gates.find(x => x.id === id && x.entered);
              if (g) return resolve(true);
              setTimeout(check, 5);
            };
            check();
          });
        },
        release(id, mode, payload) {
          const g = gates.find(x => x.id === id);
          if (!g) throw new Error("missing gate " + id);
          if (mode === "resolve") g.resolve(payload);
          else g.reject(new Error(payload));
        },
      };
      window.fetch = function(input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        if (url.includes("/__vibesquad/runner/suite-progress") && queue.length > 0) {
          const step = queue.shift();
          if (step.kind === "gated-error") {
            const gate = { id: step.id, entered: false, resolve: null, reject: null };
            gates.push(gate);
            const promise = new Promise((res, rej) => { gate.resolve = res; gate.reject = rej; });
            return Promise.resolve({
              ok: false,
              status: step.status || 503,
              json: () => {
                gate.entered = true;
                return promise;
              },
            });
          }
          if (step.kind === "ok") {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: () => Promise.resolve(step.body),
            });
          }
          if (step.kind === "error") {
            return Promise.resolve({
              ok: false,
              status: step.status || 503,
              json: () => Promise.resolve({ unavailableReason: step.reason || "source-unavailable" }),
            });
          }
        }
        return origFetch(input, init);
      };
    })();
  `;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 60_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: pollGateInit,
      routeHandlers: fixture.routeHandlers,
      url: baseUrl + "/?team=vibesquad&focus=1&agent=feature%3Awork%3Awork-a",
    });

    const detail = page.getByTestId("feature-detail");
    await detail.waitFor({ timeout: 15_000 });
    const fdSuite = detail.locator('[data-testid="suite-progress-row"]').first();
    await fdSuite.waitFor({ timeout: 10_000 });
    assert.equal(await fdSuite.locator(".sp-headline").innerText(), "Running suite · 127 files seen");

    // Cycle 1: gated old 503 body RESOLVES after newer 200 live (140 files seen).
    await page.evaluate(({ body }) => {
      window.__spGate.push({ kind: "gated-error", id: "err-resolve", status: 503 });
      window.__spGate.push({ kind: "ok", body });
      window.dispatchEvent(new Event("focus"));
    }, { body: { available: true, observedAt: NOW + 20_000, queueTotal: 0, items: [item140] } });
    await page.evaluate(() => window.__spGate.waitForBodyEntered("err-resolve"));

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(
      () => document.querySelector('[data-testid="feature-detail"] [data-testid="suite-progress-row"] .sp-headline')?.textContent === "Running suite · 140 files seen",
      null,
      { timeout: 10_000 },
    );

    await page.evaluate(() => window.__spGate.release("err-resolve", "resolve", { unavailableReason: "late-503" }));
    await page.waitForTimeout(100);
    assert.equal(await fdSuite.locator(".sp-headline").innerText(), "Running suite · 140 files seen", "late resolved 503 must not flip live snapshot to Last known");
    assert.equal(await fdSuite.getAttribute("data-last-known"), null);
    assert.match(await detail.getByTestId("fd-on-it").innerText(), /On it now/i);

    // Cycle 2: gated old 503 body REJECTS after newer 200 live (155 files seen).
    await page.evaluate(({ body }) => {
      window.__spGate.push({ kind: "gated-error", id: "err-reject", status: 503 });
      window.__spGate.push({ kind: "ok", body });
      window.dispatchEvent(new Event("focus"));
    }, { body: { available: true, observedAt: NOW + 30_000, queueTotal: 0, items: [item155] } });
    await page.evaluate(() => window.__spGate.waitForBodyEntered("err-reject"));

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForFunction(
      () => document.querySelector('[data-testid="feature-detail"] [data-testid="suite-progress-row"] .sp-headline')?.textContent === "Running suite · 155 files seen",
      null,
      { timeout: 10_000 },
    );

    await page.evaluate(() => window.__spGate.release("err-reject", "reject", "late body read failure"));
    await page.waitForTimeout(100);
    assert.equal(await fdSuite.locator(".sp-headline").innerText(), "Running suite · 155 files seen", "late rejected 503 must not flip live snapshot to Last known");
    assert.equal(await fdSuite.getAttribute("data-last-known"), null);
    assert.match(await detail.getByTestId("fd-on-it").innerText(), /On it now/i);

    // Real in-order 503 still transitions to Last known while retaining newest snapshot (155 files seen).
    await page.evaluate(() => {
      window.__spGate.push({ kind: "error", status: 503, reason: "source-unavailable" });
      window.dispatchEvent(new Event("focus"));
    });
    await page.waitForFunction(
      () => document.querySelector('[data-testid="feature-detail"] [data-testid="suite-progress-row"] .sp-headline')?.textContent === "Last known · Running suite · 155 files seen",
      null,
      { timeout: 10_000 },
    );
    assert.equal(await fdSuite.getAttribute("data-last-known"), "true");
  });
});
