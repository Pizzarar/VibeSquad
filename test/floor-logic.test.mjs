import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RunnerBackend, buildReviewVerdictSummary, scanReviewVerdict, scanReviewVerdictResult } from "../server/backend/runner-backend.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { reviewVerdict } from "../server/verdict.mjs";
import { applyRunnerEventInPlace } from "../src/runnerBridge.ts";
import {
  dismissLocal,
  isLocallyHidden,
  loadAttentionLocal,
  resetAttentionLocal,
  snapshotAttentionLocal,
  undismissLocal,
} from "../src/attentionLocal.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import {
  buildFloorModel,
  cleanFailureText,
  diffStateSignatures,
  evaluateUnitTruth,
  formatAccountFuelLine,
  formatLastActiveLabel,
  formatStartedLabel,
  formatSyncAge,
  indexHistoryUnits,
  mapColsCount,
} from "../src/floorLogic.ts";
import {
  PROMISE_VIEW_KEY,
  PROMISE_VIEW_KEY_V2,
  readPromiseViewMode,
  readTimelineViewSelection,
  writePromiseViewMode,
  writeTimelineViewSelection,
} from "../src/timelinePromiseLogic.ts";

const P = "sample-proj";
const NOW = Date.parse("2026-12-26T16:00:00Z");

const makeAgent = (id, over = {}) => ({
  id,
  status: "running",
  provider: "claude",
  model: "claude-opus-4",
  title: null,
  createdAt: new Date(NOW - 30 * 60_000).toISOString(),
  updatedAt: new Date(NOW - 60_000).toISOString(),
  lastActivityAt: new Date(NOW - 10_000).toISOString(),
  labels: {},
  cwd: `/home/u/.vibesquad/worktrees/${P}/${id}`,
  ...over,
});

const makeMember = (agent, over = {}) => ({
  agent,
  kind: "worker",
  agentType: "implement",
  attention: null,
  ...over,
});

const makeView = (lanes) => ({
  team: { id: P, name: "Sample Harbor", lanes: lanes.map((l) => ({ id: l.id, name: l.name ?? l.id })) },
  lanes: lanes.map((l) => ({ lane: { id: l.id, name: l.name ?? l.id }, members: l.members ?? [] })),
});

const makeStatus = (over = {}) => ({
  projects: {},
  work: [],
  promises: [],
  laneNext: {},
  laneBlocked: {},
  ...over,
});

function build({ status = makeStatus(), views = [], pending = [], promises = [], disconnected = false, lastSyncedMs = NOW - 2_000, now = NOW, isHidden = undefined }) {
  const timing = buildFeatureTimelineTiming({
    status,
    projectId: P,
    pending,
    views,
    now,
    history: status.history ?? null,
  });
  return buildFloorModel({
    timing,
    groupsExtra: { status, projectId: P, views, history: status.history ?? null },
    status,
    projectId: P,
    views,
    promises,
    now,
    disconnected,
    lastSyncedMs,
    ...(isHidden ? { isHidden } : {}),
  });
}

test("promise view mode defaults to floor, migrates legacy v1 once, and remembers explicit choices", () => {
  const raw = new Map();
  const store = { getItem: (k) => raw.get(k) ?? null, setItem: (k, v) => raw.set(k, v) };
  assert.equal(readPromiseViewMode(store), "floor");
  assert.equal(readTimelineViewSelection(store), "floor");
  // Legacy v1 saved choice ("map", "donut", "timeline") opens on Floor once.
  for (const legacy of ["map", "donut", "timeline"]) {
    store.setItem(PROMISE_VIEW_KEY, legacy);
    assert.equal(readPromiseViewMode(store), "floor");
  }
  // Explicit choices persisted under v2 are remembered.
  writePromiseViewMode(store, "map");
  assert.equal(readPromiseViewMode(store), "map");
  assert.equal(raw.get(PROMISE_VIEW_KEY_V2), "map");
  writeTimelineViewSelection(store, "board");
  assert.equal(readTimelineViewSelection(store), "board");
  assert.equal(readPromiseViewMode(store), "timeline");
  store.setItem(PROMISE_VIEW_KEY_V2, "invalid");
  assert.equal(readPromiseViewMode(store), "floor");
  assert.equal(readTimelineViewSelection(store), "floor");
});

test("empty project produces empty Floor with zero unblock space", () => {
  const m = build({});
  assert.equal(m.isEmpty, true);
  assert.equal(m.mapTiles.length, 0);
  assert.equal(m.unblock.length, 0);
  assert.equal(m.moving.length, 0);
  assert.equal(m.approved.length, 0);
  assert.equal(m.nextUp.length, 0);
  assert.equal(m.finished.length, 0);
  assert.equal(m.checkingStrip.length, 0);
  assert.equal(m.readyStrip.length, 0);
});

test("quiet day shows approved awaiting lead and leaves unblock empty", () => {
  const status = makeStatus({
    promises: [
      { proposalId: "prop-a", project: P, title: "Harbor Bell", state: "awaiting-start", workIds: [] },
      { proposalId: "prop-b", project: P, title: "Dock Lanterns", state: "landed", workIds: ["w-done"] },
    ],
    work: [
      {
        workId: "w-done",
        project: P,
        lane: "core",
        state: "done",
        promiseRef: "prop-b",
        nextAction: "Wire dock lanterns",
        publish: { state: "published", finishedAt: new Date(NOW - 30 * 60_000).toISOString() },
      },
    ],
    history: {
      generatedAt: NOW,
      units: [
        {
          unit: "w-done",
          feature: "Dock Lanterns",
          kind: "feature",
          writerStartAt: NOW - 90 * 60_000,
          lastEventAt: NOW - 30 * 60_000,
          landedAt: NOW - 30 * 60_000,
          landedSha: "abc1234",
          inRunningVersion: true,
          promiseId: "prop-b",
        },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  assert.equal(m.isQuiet, true);
  assert.equal(m.unblock.length, 0);
  assert.equal(m.moving.length, 0);
  assert.equal(m.approved.length, 1);
  assert.equal(m.approved[0].title, "Harbor Bell");
  assert.equal(m.approved[0].waitTag, "needs a lead");
  // No invented unlocks/detail/cap text
  assert.equal(m.approved[0].unlocksText, null);
  assert.equal(m.approved[0].detail, null);
  assert.ok(m.mapTiles.some((t) => t.title === "Dock Lanterns" && t.isLive));
});

test("blocked day separates needs-you, failed, and stalled; rework shows r2 when attempts >= 2", () => {
  const stalledAgent = makeAgent("u-stall", {
    status: "running",
    provider: "gemini",
    model: "gemini-pro",
    activeTurn: { turnId: "t1", startedAt: new Date(NOW - 20 * 60_000).toISOString() },
    lastActivityAt: new Date(NOW - 18 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 18 * 60_000).toISOString(),
    labels: { job: "Audio mixer", unit: "u-stall", feature: "Audio Mixer" },
  });
  const reworkAgent = makeAgent("u-rework", {
    status: "running",
    provider: "claude",
    model: "claude-opus-4",
    activeTurn: { turnId: "t2", startedAt: new Date(NOW - 4 * 60_000).toISOString() },
    lastMessage: "Passed 4-guest weight test; adding wobble cue",
    labels: { job: "Porch plank", unit: "u-rework", feature: "Porch Plank" },
  });
  const erroredAgent = makeAgent("u-err", {
    status: "error",
    lastError: "Counterweight solver exited non-zero",
    updatedAt: new Date(NOW - 2 * 60_000).toISOString(),
    labels: { job: "Crane swing", unit: "u-err", feature: "Crane Swing" },
  });
  const askAgent = makeAgent("u-ask", {
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    lastMessage: "Pick payout rule: flat bonus or cap",
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    labels: { job: "Payout rule", unit: "u-ask", feature: "Payout Rule" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "u-rework",
        project: P,
        lane: "core",
        state: "active",
        nextAction: "Porch plank",
        dispatch: {
          attempts: [
            { agentId: "old-a", outcome: "failed", ts: new Date(NOW - 15 * 60_000).toISOString() },
            { agentId: "u-rework", ts: new Date(NOW - 4 * 60_000).toISOString() },
          ],
        },
      },
      {
        workId: "u-stall",
        project: P,
        lane: "core",
        state: "active",
        nextAction: "Audio mixer",
        dispatch: {
          attempts: [{ agentId: "u-stall", ts: new Date(NOW - 20 * 60_000).toISOString() }],
        },
      },
    ],
  });
  const views = [
    makeView([
      {
        id: "core",
        members: [
          makeMember(stalledAgent),
          makeMember(reworkAgent),
          makeMember(erroredAgent, { attention: { tone: "error", reason: "Counterweight solver exited non-zero" } }),
          makeMember(askAgent, { attention: { tone: "permission", reason: "permission" } }),
        ],
      },
    ]),
  ];
  const m = build({ status, views, disconnected: false });
  assert.ok(m.unblock.some((u) => u.tag === "NEEDS YOU"));
  assert.ok(m.unblock.some((u) => u.tag === "FAILED"));
  assert.ok(m.unblock.some((u) => u.tag === "STALLED"));
  const failedTile = m.mapTiles.find((t) => t.title === "Crane Swing");
  assert.ok(failedTile, "failed tile present");
  assert.equal(failedTile.statusText, "Failed");

  const rw = m.moving.find((c) => c.title.includes("Porch plank"));
  assert.ok(rw, "rework card present");
  assert.equal(rw.reworkCount, 2);
  assert.equal(rw.pillLabel, "REWORK r2");
  assert.equal(rw.lastLine, "Passed 4-guest weight test; adding wobble cue");
  assert.equal(rw.workerLabel, "Builder · Opus");

  const st = m.moving.find((c) => c.title.includes("Audio mixer"));
  assert.ok(st, "stalled card present");
  assert.equal(st.stalled, true);
  assert.equal(st.pillLabel, "STALLED");

  // No per-feature spend anywhere in serialized tile/card shapes
  const json = JSON.stringify({ tiles: m.mapTiles, moving: m.moving, unblock: m.unblock, nextUp: m.nextUp });
  assert.equal(/\$\d/.test(json), false);
});

test("disconnected freezes cues and suppresses new stall markings", () => {
  const stalledAgent = makeAgent("u-quiet", {
    status: "running",
    provider: "gemini",
    activeTurn: { turnId: "t1", startedAt: new Date(NOW - 20 * 60_000).toISOString() },
    lastActivityAt: new Date(NOW - 18 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 18 * 60_000).toISOString(),
    labels: { job: "Quiet worker", unit: "u-quiet", feature: "Quiet Feature" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "u-quiet",
        project: P,
        lane: "core",
        state: "active",
        nextAction: "Quiet worker",
        dispatch: { attempts: [{ agentId: "u-quiet", ts: new Date(NOW - 20 * 60_000).toISOString() }] },
      },
    ],
  });
  const views = [makeView([{ id: "core", members: [makeMember(stalledAgent)] }])];
  const m = build({ status, views, disconnected: true, lastSyncedMs: NOW - 120_000 });
  assert.equal(m.disconnected, true);
  assert.equal(m.cuesFrozen, true);
  assert.equal(m.lastSyncedLabel, "Last synced 2 min ago");
  // Disconnected is shown in the banner + sync pill, not repeated in the ticker.
  assert.doesNotMatch(m.tickerText, /disconnected/i);
  assert.equal(m.unblock.some((u) => u.tag === "STALLED"), false);
  const mv = m.moving.find((c) => c.title.includes("Quiet worker"));
  assert.ok(mv);
  assert.equal(mv.stalled, false);
  assert.notEqual(mv.pillLabel, "STALLED");
  // Elapsed freezes at lastSyncedMs (20 min ago -> 2 min ago = 18 min), while lastSyncedLabel ticks live.
  assert.equal(mv.elapsedText, "18 min");
  assert.equal(formatSyncAge(NOW - 120_000, NOW, true), "Last synced 2 min ago");
  assert.equal(formatSyncAge(NOW - 2_000, NOW, false), "Synced just now");
});

test("18 features render all tiles in stable key order", () => {
  const laneUnits = Array.from({ length: 18 }, (_, i) => ({
    id: `feat-${String(i + 1).padStart(2, "0")}`,
    status: i < 5 ? "done" : i < 8 ? "running" : "todo",
    goal: `Build feature ${i + 1}`,
    feature: `Feature ${String(i + 1).padStart(2, "0")}`,
  }));
  const status = makeStatus({ laneNext: { [`${P}/core`]: laneUnits } });
  const views = [makeView([{ id: "core", members: [] }])];
  const m = build({ status, views });
  assert.equal(m.mapTiles.length, 18);
  const keys = m.mapTiles.map((t) => t.key);
  assert.deepEqual(keys, [...keys].sort((a, b) => a.localeCompare(b, "en")));
});

test("unmapped work collapses into one Unmapped tile sorted last (never matched by wording)", () => {
  const linked = makeAgent("u-linked", {
    status: "running",
    labels: { job: "Harbor crane arm", unit: "u-linked", feature: "Harbor Crane" },
  });
  const loose1 = makeAgent("u-loose-1", {
    status: "running",
    labels: { job: "Harbor crane grease" }, // similar wording, NO feature/promise link!
  });
  const loose2 = makeAgent("u-loose-2", {
    status: "running",
    labels: { job: "Misc cleanup" },
  });
  const views = [makeView([{ id: "core", members: [makeMember(linked), makeMember(loose1), makeMember(loose2)] }])];
  const m = build({ status: makeStatus(), views });
  assert.equal(m.mapTiles.length, 2);
  assert.equal(m.mapTiles[0].title, "Harbor Crane");
  assert.equal(m.mapTiles[1].key, "unmapped");
  assert.equal(m.mapTiles[1].title, "Unmapped");
  assert.equal(m.mapTiles[1].isUnmapped, true);
  assert.equal(m.mapTiles[1].pieceCount, 2);
  assert.equal(m.counts.unmapped, 2);
});

test("finished promise with no open work never comes back as waiting to start", () => {
  const status = makeStatus({
    promises: [
      { proposalId: "done-prom", project: P, title: "Completed Pier", state: "landed", workIds: [] },
      { proposalId: "open-prom", project: P, title: "Next Lighthouse", state: "awaiting-start", workIds: [] },
    ],
    work: [
      {
        workId: "w-stale",
        project: P,
        lane: "core",
        state: "queued",
        promiseRef: "done-prom",
        nextAction: "Completed Pier follow-up",
        publish: { state: "published", finishedAt: new Date(NOW - 10 * 60_000).toISOString() },
      },
    ],
  });
  const views = [makeView([{ id: "core", members: [] }])];
  const m = build({ status, views });
  assert.equal(m.approved.some((a) => a.title === "Completed Pier"), false);
  assert.equal(m.nextUp.some((n) => n.title === "Completed Pier"), false);
  assert.equal(m.unblock.some((u) => u.title === "Completed Pier"), false);
  // Must not leave a waiting/planned/approved/needs tile on the project map either.
  assert.equal(m.mapTiles.some((t) => t.title.includes("Completed Pier") && !t.isLive), false);
  assert.equal(m.approved.some((a) => a.title === "Next Lighthouse"), true);
});

test("mapColsCount avoids a lone tile on the last row for 2..24 tiles", () => {
  for (let n = 2; n <= 24; n++) {
    const cols = mapColsCount(n);
    assert.ok(cols >= 1 && cols <= 7, `n=${n} cols=${cols}`);
    assert.notEqual(n % cols, 1, `n=${n} cols=${cols} leaves a lone tile on the last row`);
  }
  assert.equal(mapColsCount(1), 1);
  assert.equal(mapColsCount(13) === 5 || mapColsCount(13) === 4, true);
});

test("map header counts always match visible tiles and live tiles say Live once", () => {
  const linked = makeAgent("u-linked", {
    status: "running",
    labels: { job: "Harbor crane", unit: "u-linked", feature: "Harbor Crane" },
  });
  const loose1 = makeAgent("u-loose-1", { status: "running", labels: { job: "Misc A" } });
  const loose2 = makeAgent("u-loose-2", { status: "running", labels: { job: "Misc B" } });
  const errored = makeAgent("u-err", {
    status: "error",
    lastError: "Failed step",
    labels: { job: "Winch", unit: "u-err", feature: "Winch" },
  });
  const ask = makeAgent("u-ask", {
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    labels: { job: "Toll", unit: "u-ask", feature: "Toll" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "u-live",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Bait Shed",
        publish: { state: "published", finishedAt: new Date(NOW - 20 * 60_000).toISOString() },
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-live", status: "done", goal: "Bait Shed", feature: "Bait Shed" },
        { id: "u-plan", status: "todo", goal: "Beacon", feature: "Beacon" },
      ],
    },
    history: {
      generatedAt: NOW,
      units: [
        {
          unit: "u-live",
          feature: "Bait Shed",
          kind: "feature",
          writerStartAt: NOW - 60 * 60_000,
          lastEventAt: NOW - 20 * 60_000,
          landedAt: NOW - 20 * 60_000,
          landedSha: "abc9999",
          inRunningVersion: true,
        },
      ],
    },
  });
  const views = [
    makeView([
      {
        id: "core",
        members: [
          makeMember(linked),
          makeMember(loose1),
          makeMember(loose2),
          makeMember(errored, { attention: { tone: "error", reason: "Failed step" } }),
          makeMember(ask, { attention: { tone: "permission", reason: "permission" } }),
        ],
      },
    ]),
  ];
  const m = build({ status, views });
  const sum =
    m.counts.live +
    m.counts.moving +
    m.counts.blocked +
    m.counts.needs +
    m.counts.builtNotLive +
    m.counts.next;
  assert.equal(sum, m.counts.total);
  assert.equal(m.counts.total, m.mapTiles.length);
  assert.equal(m.counts.live, m.mapTiles.filter((t) => t.tone === "live").length);
  assert.equal(m.counts.moving, m.mapTiles.filter((t) => ["building", "checking", "rework"].includes(t.tone)).length);
  assert.equal(m.counts.blocked, m.mapTiles.filter((t) => t.tone === "blocked").length);
  assert.equal(m.counts.needs, m.mapTiles.filter((t) => t.tone === "needs").length);
  assert.equal(m.counts.builtNotLive, m.mapTiles.filter((t) => t.tone === "built").length);
  assert.equal(m.counts.next, m.mapTiles.filter((t) => t.tone === "planned" || t.tone === "approved").length);

  const liveTile = m.mapTiles.find((t) => t.title.toLowerCase() === "bait shed");
  assert.ok(liveTile && liveTile.isLive);
  assert.equal(liveTile.statusText, "", "Live tile omits duplicate bottom 'Live' text");
  assert.ok(liveTile.finishTimeLabel, "Live tile carries recorded finish time");
  assert.equal(liveTile.stepText, liveTile.finishTimeLabel);
});

test("map order stays identical when statuses change", () => {
  const makeFor = (alphaState, betaState, gammaState) => {
    const status = makeStatus({
      laneNext: {
        [`${P}/core`]: [
          { id: "u-a", status: alphaState, goal: "Alpha task", feature: "Alpha Feature" },
          { id: "u-b", status: betaState, goal: "Beta task", feature: "Beta Feature" },
          { id: "u-c", status: gammaState, goal: "Gamma task", feature: "Gamma Feature" },
        ],
      },
      history: {
        generatedAt: NOW,
        units: [
          ...(gammaState === "done"
            ? [{ unit: "u-c", feature: "Gamma Feature", landedAt: NOW - 60_000, lastEventAt: NOW - 60_000, landedSha: "aaa1111" }]
            : []),
          ...(alphaState === "done"
            ? [{ unit: "u-a", feature: "Alpha Feature", landedAt: NOW - 30_000, lastEventAt: NOW - 30_000, landedSha: "bbb2222" }]
            : []),
        ],
      },
    });
    return build({ status, views: [makeView([{ id: "core", members: [] }])] });
  };
  const m1 = makeFor("todo", "blocked", "done");
  const m2 = makeFor("done", "todo", "running");
  const m3 = makeFor("blocked", "done", "todo");
  assert.deepEqual(m1.mapTiles.map((t) => t.key), m2.mapTiles.map((t) => t.key));
  assert.deepEqual(m2.mapTiles.map((t) => t.key), m3.mapTiles.map((t) => t.key));
});

test("diffStateSignatures skips first load and catches real changes", () => {
  assert.deepEqual(diffStateSignatures(null, { a: "building" }), []);
  assert.deepEqual(diffStateSignatures({ a: "building", b: "planned" }, { a: "checking", b: "planned" }), ["a"]);
});

test("formatAccountFuelLine formats account-wide fuel cleanly", () => {
  assert.equal(formatAccountFuelLine([]), null);
  assert.deepEqual(
    formatAccountFuelLine([
      { label: "Claude", leftPct: 64, tone: "mint" },
      { label: "Gemini", leftPct: 72, tone: "mint" },
    ]),
    { label: "Account-wide fuel", summary: "Claude 64% · Gemini 72%" },
  );
});

test("permission request(s) text is pluralized on Floor", () => {
  const a1 = makeAgent("a1", {
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    pendingPermissions: [{ id: "p1", toolName: "Bash", input: { command: "ls" } }],
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    labels: { job: "One ask", unit: "u1", feature: "Harbor Toll" },
  });
  const a2 = makeAgent("a2", {
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    pendingPermissions: [
      { id: "p2", toolName: "Bash", input: { command: "ls" } },
      { id: "p3", toolName: "Read", input: { path: "a" } },
    ],
    updatedAt: new Date(NOW - 4 * 60_000).toISOString(),
    labels: { job: "Two asks", unit: "u2", feature: "Night Flare" },
  });
  const m = build({
    status: makeStatus({}),
    views: [
      makeView([
        {
          id: "core",
          members: [
            makeMember(a1, { attention: { tone: "permission", reason: "1 permission request(s)" } }),
            makeMember(a2, { attention: { tone: "permission", reason: "2 permission request(s)" } }),
          ],
        },
      ]),
    ],
  });
  const ubText = m.unblock.map((u) => u.reason ?? "").join(" | ");
  const tileText = m.mapTiles.map((t) => `${t.stepText ?? ""} ${t.statusText}`).join(" | ");
  assert.doesNotMatch(`${m.tickerText} ${ubText} ${tileText}`, /request\(s\)/i);
  assert.match(ubText, /1 permission request\b/);
  assert.match(ubText, /2 permission requests\b/);
});

test("readyStrip excludes failed review, already-landed/unknown, closed/superseded, and unmapped; keeps genuinely ready", () => {
  const revFailAgent = makeAgent("rev-fail", {
    status: "idle",
    agentType: "review",
    provider: "codex",
    model: "gpt-6.2-sol",
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    lastMessage: "FAIL 6/4/0 35a4e790e\nstop paths still open",
    labels: { profile: "Review", unit: "calm-rev-fail", "vs.review-branch": "feat/calm-rev-fail", "vs.review-tip": "35a4e790e", feature: "Calm restarts dead-runner guard" },
  });
  const revPassAgent = makeAgent("rev-pass-ready", {
    status: "idle",
    agentType: "review",
    provider: "codex",
    model: "gpt-6.2-sol",
    updatedAt: new Date(NOW - 4 * 60_000).toISOString(),
    lastPromptAt: new Date(NOW - 4 * 60_000).toISOString(),
    lastMessage: "PASS 0/0/0 abc1234",
    labels: { profile: "Review", unit: "truly-ready", "vs.review-branch": "feat/truly-ready", "vs.review-tip": "abc1234", feature: "Harbor Bell Ready" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "calm-rev-fail",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Calm restarts dead-runner guard",
        writerProvenance: [{ sha: "35a4e790e", family: "gemini" }],
        dispatch: { branch: "feat/calm-rev-fail", attempts: [{ profile: "Implement", agentId: "b0", outcome: "written", ts: new Date(NOW - 40 * 60_000).toISOString() }] },
      },
      {
        workId: "truly-ready",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Harbor Bell Ready",
        writerProvenance: [{ sha: "abc1234", family: "gemini" }],
        dispatch: { branch: "feat/truly-ready", attempts: [{ profile: "Implement", agentId: "b2", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
      },
      {
        workId: "w-sup",
        project: P,
        lane: "core",
        state: "done",
        retired: { outcome: "superseded", ts: new Date(NOW - 30 * 60_000).toISOString() },
        nextAction: "Superseded batch",
      },
      {
        workId: "w-revfail",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Failed review work",
        writerProvenance: [{ sha: "def5678", family: "gemini" }],
        dispatch: {
          branch: "feat/w-revfail",
          attempts: [
            { profile: "Implement", agentId: "b1", outcome: "written", ts: new Date(NOW - 40 * 60_000).toISOString() },
            { profile: "Review", agentId: "r1", outcome: "failed", tip: "def5678", ts: new Date(NOW - 20 * 60_000).toISOString() },
          ],
        },
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "calm-rev-fail", status: "done", goal: "Calm restarts dead-runner guard", feature: "Calm restarts dead-runner guard", branch: "feat/calm-rev-fail", inRunningVersion: false },
        { id: "batch-20-live", status: "done", goal: "Batch 20 goes live", feature: "Batch 20 goes live", inRunningVersion: "unknown" },
        { id: "w-sup", status: "done", goal: "Superseded batch", feature: "Superseded batch", inRunningVersion: false },
        { id: "w-revfail", status: "done", goal: "Failed review work", feature: "Failed review work", branch: "feat/w-revfail", inRunningVersion: false },
        { id: "truly-ready", status: "done", goal: "Harbor Bell Ready", feature: "Harbor Bell Ready", branch: "feat/truly-ready", inRunningVersion: false },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "calm-rev-fail", feature: "Calm restarts dead-runner guard", kind: "fix", writerStartAt: NOW - 90 * 60_000, lastEventAt: NOW - 15 * 60_000, builtAt: NOW - 15 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "batch-20-live", feature: "Batch 20 goes live", kind: "fix", writerStartAt: NOW - 240 * 60_000, lastEventAt: NOW - 180 * 60_000, builtAt: null, landedAt: NOW - 180 * 60_000, landedSha: "ff2f72bd8", inRunningVersion: "unknown" },
        { unit: "truly-ready", feature: "Harbor Bell Ready", kind: "feature", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 10 * 60_000, builtAt: NOW - 10 * 60_000, landedAt: null, inRunningVersion: false },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(revFailAgent, { agentType: "review" }), makeMember(revPassAgent, { agentType: "review" })] }])],
  });
  const titles = m.readyStrip.map((c) => c.title.toLowerCase());
  assert.deepEqual(titles, ["harbor bell ready"]);

  // Hub finding #1: Map must reflect true state (never LIVE on unknown, never "Built, not live" / Ready on failing work)
  const landedUnknownTile = m.mapTiles.find((t) => t.title === "Batch 20 goes live");
  assert.ok(landedUnknownTile);
  assert.notEqual(landedUnknownTile.tone, "live");
  assert.equal(landedUnknownTile.isLive, false);
  assert.equal(landedUnknownTile.statusText, "Landed");
  assert.equal(m.counts.live, 0);

  const failTile = m.mapTiles.find((t) => t.title === "Calm restarts dead-runner guard");
  assert.ok(failTile);
  assert.equal(failTile.tone, "blocked");
  assert.equal(failTile.statusText, "Review failed");

  const readyTile = m.mapTiles.find((t) => t.title.toLowerCase() === "harbor bell ready");
  assert.ok(readyTile);
  assert.equal(readyTile.tone, "built");
  assert.equal(m.counts.builtNotLive, 1);
});

test("moving card separates current turn clock from total age, shows check loop, and filters unrelated steps", () => {
  const activeStart = NOW - 8.5 * 60_000;
  const totalStart = NOW - 24 * 60 * 60_000 - 15 * 60_000;
  const revAgent = makeAgent("Solid583", {
    status: "running",
    provider: "codex",
    model: "gpt-6.2-sol",
    createdAt: new Date(NOW - 10 * 60_000).toISOString(),
    activeTurn: { turnId: "t9", startedAt: new Date(activeStart).toISOString() },
    openToolName: "Running tests",
    openToolSince: NOW - 2 * 60_000,
    labels: { profile: "Review", unit: "w39-calm", feature: "Work through the saved ideas" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "w39-calm",
        project: P,
        lane: "core",
        state: "review",
        nextAction: "Calm restarts dead-runner guard",
        createdAt: new Date(totalStart).toISOString(),
        dispatch: {
          attempts: [
            ...Array.from({ length: 8 }, (_, i) => ({
              profile: "Review",
              agentId: `old-r-${i}`,
              outcome: "failed",
              ts: new Date(totalStart + i * 60 * 60_000).toISOString(),
            })),
            { profile: "Review", agentId: "Solid583", ts: new Date(activeStart).toISOString() },
          ],
        },
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "z-done-1", status: "done", goal: "Landed on origin/master", feature: "Work through the saved ideas", inRunningVersion: true },
        { id: "z-done-2", status: "done", goal: "Owner answered (batch scope)", feature: "Work through the saved ideas", inRunningVersion: true },
        { id: "z-done-3", status: "done", goal: "Unrelated completed task", feature: "Work through the saved ideas", inRunningVersion: true },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "z-done-1", feature: "Work through the saved ideas", kind: "fix", writerStartAt: totalStart, lastEventAt: totalStart + 10_000, landedAt: totalStart + 10_000, landedSha: "aaa1111", inRunningVersion: true },
        { unit: "z-done-2", feature: "Work through the saved ideas", kind: "fix", writerStartAt: totalStart, lastEventAt: totalStart + 20_000, landedAt: totalStart + 20_000, landedSha: "bbb2222", inRunningVersion: true },
        { unit: "z-done-3", feature: "Work through the saved ideas", kind: "fix", writerStartAt: totalStart, lastEventAt: totalStart + 30_000, landedAt: totalStart + 30_000, landedSha: "ccc3333", inRunningVersion: true },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(revAgent, { agentType: "review" })] }])],
  });
  const card = m.moving.find((c) => c.title.includes("Work through the saved ideas"));
  assert.ok(card);
  assert.equal(card.turnStartedAt, activeStart);
  assert.equal(card.turnElapsedText, "8 min");
  assert.equal(card.startedLabel, "Started yesterday");
  assert.equal(formatStartedLabel(NOW - 30 * 60_000, NOW)?.startsWith("Started "), true);
  assert.equal(card.checkRound, 9);
  assert.equal(card.failedChecks, 8);
  assert.equal(card.checkLoopLabel, "Check 9 · failed 8 times");
  // UX M1: Moving card counts & piece list reflect the whole feature (same as Inspect).
  assert.equal(card.stepRatio, "0 done · 4 left");
  assert.equal(card.stepText, "0 done · 4 left · Running tests");
  assert.equal(card.pieces.length, 4);
  assert.doesNotMatch(card.stepText ?? "", /Step \d+\/\d+/);
});

test("multi-step own job orders filled bars before active so Step X/Y always agrees with bars", () => {
  const bAgent = makeAgent("u-b", {
    status: "running",
    activeTurn: { turnId: "t1", startedAt: new Date(NOW - 3 * 60_000).toISOString() },
    labels: { job: "Active step", unit: "a-now", feature: "Own Multi" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "w-multi",
        project: P,
        lane: "core",
        state: "active",
        nextAction: "Own Multi",
        dispatch: { attempts: [{ agentId: "u-b", ts: new Date(NOW - 3 * 60_000).toISOString() }] },
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "a-now", status: "running", goal: "Wire frame", feature: "Own Multi" },
        { id: "b-done", status: "done", goal: "Build shell", feature: "Own Multi", inRunningVersion: true },
        { id: "c-done", status: "done", goal: "Add styles", feature: "Own Multi", inRunningVersion: true },
        { id: "d-todo", status: "todo", goal: "Check mobile", feature: "Own Multi" },
      ],
    },
  });
  // Directly put own workIds & agentIds onto a single promise row so all 4 pieces belong to this job.
  const views = [makeView([{ id: "core", members: [makeMember(bAgent)] }])];
  const m = build({
    status: {
      ...status,
      work: [
        {
          workId: "a-now",
          project: P,
          lane: "core",
          state: "active",
          promiseRef: "prop-multi",
          nextAction: "Wire frame",
          dispatch: { attempts: [{ agentId: "u-b", ts: new Date(NOW - 3 * 60_000).toISOString() }] },
        },
        { workId: "b-done", project: P, lane: "core", state: "done", promiseRef: "prop-multi", nextAction: "Build shell" },
        { workId: "c-done", project: P, lane: "core", state: "done", promiseRef: "prop-multi", nextAction: "Add styles" },
        { workId: "d-todo", project: P, lane: "core", state: "queued", promiseRef: "prop-multi", nextAction: "Check mobile" },
      ],
      promises: [
        { proposalId: "prop-multi", project: P, lane: "core", title: "Own Multi", state: "in-progress", workIds: ["a-now", "b-done", "c-done", "d-todo"] },
      ],
    },
    views,
  });
  const card = m.moving.find((c) => c.workIds.includes("a-now"));
  assert.ok(card);
  assert.equal(card.chunks.length, 4);
  const doneCount = card.chunks.filter((c) => c.state === "done").length;
  assert.equal(doneCount, 2);
  // Done bars come FIRST, then active, then pending.
  assert.deepEqual(card.chunks.map((c) => c.state), ["done", "done", "now", "pending"]);
  assert.equal(card.stepText, "2 done · 2 left");
});

test("unblock rows use Waiting for you and Paused honestly instead of false FAILED", () => {
  const realErrAgent = makeAgent("u-real-err", {
    status: "error",
    lastError: "Compile failed with exit 1",
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    labels: { job: "Real failure", unit: "u-real-err", feature: "Real Failure" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "w-fb-tl",
        project: P,
        lane: "core",
        state: "blocked",
        nextAction: "Feature-based Timeline",
        blockReason: "PROMISE_UNAUTHORIZED",
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", reasonCode: "PROMISE_UNAUTHORIZED", ts: new Date(NOW - 120 * 60_000).toISOString() },
      },
      {
        workId: "w-android",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "The Android app works and matches the new look",
        retired: { outcome: "parked", ts: new Date(NOW - 200 * 60_000).toISOString() },
      },
    ],
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(realErrAgent, { attention: { tone: "error", reason: "Compile failed with exit 1" } })] }])],
  });
  const fbTl = m.unblock.find((u) => u.title === "Feature-based Timeline");
  assert.ok(fbTl);
  assert.equal(fbTl.kind, "paused");
  assert.equal(fbTl.tag, "STOPPED");
  assert.equal(fbTl.reason, "Never started: its plan was not approved");

  const android = m.unblock.find((u) => u.title === "The Android app works and matches the new look");
  assert.ok(android);
  assert.equal(android.kind, "paused");
  assert.equal(android.tag, "PAUSED");

  const realFail = m.unblock.find((u) => u.title.toLowerCase().includes("real failure"));
  assert.ok(realFail);
  assert.equal(realFail.kind, "failed");
  assert.equal(realFail.tag, "FAILED");
});

test("H1: Ready ties verdict strictly to exact unit and build (branch/tip); no matching PASS means not Ready", () => {
  const failOldSibling = makeAgent("rev-sib-fail", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 10 * 60_000).toISOString(),
    lastMessage: "FAIL 1/0/0 aaa1111",
    labels: { profile: "Review", unit: "u-fail", branch: "feat/u-fail", "vs.review-tip": "aaa1111", feature: "Twin Feature" },
  });
  const passNewSibling = makeAgent("rev-sib-pass", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 2 * 60_000).toISOString(),
    lastPromptAt: new Date(NOW - 2 * 60_000).toISOString(),
    lastMessage: "PASS 0/0/0 bbb2222",
    labels: { profile: "Review", unit: "u-pass", branch: "feat/u-pass", "vs.review-tip": "bbb2222", feature: "Twin Feature" },
  });
  const failNewerOther = makeAgent("rev-other-fail", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 1 * 60_000).toISOString(),
    lastMessage: "FAIL 2/0/0 ddd4444",
    labels: { profile: "Review", unit: "o-fail", branch: "feat/o-fail", "vs.review-tip": "ddd4444", feature: "Other Twin" },
  });
  const passOlderOther = makeAgent("rev-other-pass", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 8 * 60_000).toISOString(),
    lastPromptAt: new Date(NOW - 8 * 60_000).toISOString(),
    lastMessage: "PASS 0/0/0 ccc3333",
    labels: { profile: "Review", unit: "o-pass", branch: "feat/o-pass", "vs.review-tip": "ccc3333", feature: "Other Twin" },
  });
  const staleTipRev = makeAgent("rev-stale-tip", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
    lastMessage: "PASS 0/0/0 1111111",
    labels: { profile: "Review", unit: "u-stale-tip", branch: "feat/stale", "vs.review-tip": "1111111", feature: "Stale Tip Feature" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "u-pass",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Pass Sibling",
        writerProvenance: [{ sha: "bbb2222", family: "gemini" }],
        dispatch: { branch: "feat/u-pass", attempts: [{ profile: "Implement", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
      },
      {
        workId: "o-pass",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Older Pass Sibling",
        writerProvenance: [{ sha: "ccc3333", family: "gemini" }],
        dispatch: { branch: "feat/o-pass", attempts: [{ profile: "Implement", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
      },
      {
        workId: "u-stale-tip",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Stale Tip Unit",
        writerProvenance: [{ sha: "9999999", family: "gemini" }],
        dispatch: { branch: "feat/stale", attempts: [{ profile: "Implement", tip: "9999999", ts: new Date(NOW - 12 * 60_000).toISOString() }] },
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-fail", status: "done", goal: "Fail Sibling", feature: "Twin Feature", branch: "feat/u-fail", inRunningVersion: false },
        { id: "u-pass", status: "done", goal: "Pass Sibling", feature: "Twin Feature", branch: "feat/u-pass", inRunningVersion: false },
        { id: "o-fail", status: "done", goal: "Newer Fail Sibling", feature: "Other Twin", branch: "feat/o-fail", inRunningVersion: false },
        { id: "o-pass", status: "done", goal: "Older Pass Sibling", feature: "Other Twin", branch: "feat/o-pass", inRunningVersion: false },
        { id: "u-no-rev", status: "done", goal: "Orphan Built Branch", feature: "No Reviewer Feature", branch: "feat/orphan", inRunningVersion: false },
        { id: "u-stale-tip", status: "done", goal: "Stale Tip Unit", feature: "Stale Tip Feature", branch: "feat/stale", inRunningVersion: false },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "u-fail", feature: "Twin Feature", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 20 * 60_000, builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "u-pass", feature: "Twin Feature", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 20 * 60_000, builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "o-fail", feature: "Other Twin", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 20 * 60_000, builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "o-pass", feature: "Other Twin", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 20 * 60_000, builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "u-no-rev", feature: "No Reviewer Feature", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 20 * 60_000, builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "u-stale-tip", feature: "Stale Tip Feature", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 12 * 60_000, builtAt: NOW - 12 * 60_000, landedAt: null, inRunningVersion: false },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{
      id: "core",
      members: [
        makeMember(failOldSibling, { agentType: "review" }),
        makeMember(passNewSibling, { agentType: "review" }),
        makeMember(failNewerOther, { agentType: "review" }),
        makeMember(passOlderOther, { agentType: "review" }),
        makeMember(staleTipRev, { agentType: "review" }),
      ],
    }])],
  });
  const readyTitles = m.readyStrip.map((c) => c.title).sort();
  assert.deepEqual(readyTitles, ["Older Pass Sibling", "Pass Sibling"]);
  // Built branch with no reviewer must NOT be counted as Ready or labeled "Built, not live".
  const orphanTile = m.mapTiles.find((t) => t.title === "No Reviewer Feature");
  assert.ok(orphanTile);
  assert.notEqual(orphanTile.tone, "built");
  assert.equal(orphanTile.statusText, "Needs review");
  const staleTile = m.mapTiles.find((t) => t.title.toLowerCase().includes("stale tip"));
  assert.ok(staleTile);
  assert.notEqual(staleTile.tone, "built");
});

test("M1: parked work with scheduler failure codes renders as FAILED, waiting codes as WAITING FOR YOU, pause codes as PAUSED", () => {
  const status = makeStatus({
    work: [
      {
        workId: "w-disp-stale",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Dispatch stale work",
        retired: { outcome: "parked", reason: "DISPATCH_STALE", ts: new Date(NOW - 30 * 60_000).toISOString() },
      },
      {
        workId: "w-merge-moved",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Merge moved work",
        retired: { outcome: "parked", reason: "MERGE_AUTHORITY_MOVED", ts: new Date(NOW - 25 * 60_000).toISOString() },
      },
      {
        workId: "w-ctrl-stale",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Controller stale work",
        retired: { outcome: "parked", reason: "CONTROLLER_STALE", ts: new Date(NOW - 20 * 60_000).toISOString() },
      },
      {
        workId: "w-auth-req",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Auth required work",
        retired: { outcome: "needs-owner", reason: "AUTHORITY_REQUIRED", ts: new Date(NOW - 15 * 60_000).toISOString() },
      },
      {
        workId: "w-int-checked",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Checked out branch work",
        retired: { outcome: "parked", reason: "INTEGRATION_BRANCH_CHECKED_OUT", ts: new Date(NOW - 10 * 60_000).toISOString() },
      },
    ],
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  const tagOf = (title) => m.unblock.find((u) => u.title === title)?.tag;
  assert.equal(tagOf("Dispatch stale work"), "FAILED");
  assert.equal(tagOf("Merge moved work"), "FAILED");
  assert.equal(tagOf("Controller stale work"), "FAILED");
  assert.equal(tagOf("Auth required work"), "WAITING FOR YOU");
  assert.equal(tagOf("Checked out branch work"), "PAUSED");
});

test("M2: two pieces running under one promise both get active bars", () => {
  const a1 = makeAgent("ag-1", {
    status: "running",
    activeTurn: { turnId: "t1", startedAt: new Date(NOW - 4 * 60_000).toISOString() },
    labels: { job: "Piece one", unit: "p-one", "vs.promise-ref": "prop-two" },
  });
  const a2 = makeAgent("ag-2", {
    status: "running",
    activeTurn: { turnId: "t2", startedAt: new Date(NOW - 2 * 60_000).toISOString() },
    labels: { job: "Piece two", unit: "p-two", "vs.promise-ref": "prop-two" },
  });
  const status = makeStatus({
    work: [
      { workId: "p-one", project: P, lane: "core", state: "active", promiseRef: "prop-two", nextAction: "Piece one", dispatch: { attempts: [{ agentId: "ag-1", ts: new Date(NOW - 4 * 60_000).toISOString() }] } },
      { workId: "p-two", project: P, lane: "core", state: "active", promiseRef: "prop-two", nextAction: "Piece two", dispatch: { attempts: [{ agentId: "ag-2", ts: new Date(NOW - 2 * 60_000).toISOString() }] } },
      { workId: "p-done", project: P, lane: "core", state: "done", promiseRef: "prop-two", nextAction: "Piece done" },
    ],
    promises: [
      { proposalId: "prop-two", project: P, lane: "core", title: "Parallel Promise", state: "in-progress", workIds: ["p-one", "p-two", "p-done"] },
    ],
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(a1), makeMember(a2)] }])],
  });
  const card = m.moving.find((c) => c.workIds.includes("p-one") && c.workIds.includes("p-two"));
  assert.ok(card);
  assert.equal(card.chunks.filter((ch) => ch.state === "now").length, 2);
  assert.deepEqual(card.chunks.map((ch) => ch.state), ["done", "now", "now"]);
});

test("L1: stalled check 9 after 8 failures keeps 'Check 9' in the card label", () => {
  const totalStart = NOW - 24 * 60 * 60_000;
  const staleRev = makeAgent("rev-stalled-9", {
    status: "running",
    agentType: "review",
    provider: "codex",
    updatedAt: new Date(NOW - 30 * 60_000).toISOString(),
    lastActivityAt: new Date(NOW - 30 * 60_000).toISOString(),
    labels: { profile: "Review", unit: "w-stall-9", feature: "Stalled Check Feature" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "w-stall-9",
        project: P,
        lane: "core",
        state: "review",
        nextAction: "Stalled check 9 unit",
        createdAt: new Date(totalStart).toISOString(),
        dispatch: {
          attempts: [
            ...Array.from({ length: 8 }, (_, i) => ({
              profile: "Review",
              agentId: `old-s-${i}`,
              outcome: "failed",
              ts: new Date(totalStart + i * 60 * 60_000).toISOString(),
            })),
            { profile: "Review", agentId: "rev-stalled-9", ts: new Date(NOW - 35 * 60_000).toISOString() },
          ],
        },
      },
    ],
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(staleRev, { agentType: "review" })] }])],
  });
  const card = m.moving.find((c) => c.agentId === "rev-stalled-9");
  assert.ok(card);
  assert.equal(card.state, "stalled");
  assert.equal(card.checkLoopLabel, "Check 9 · failed 8 times");
});

test("Hub finding #2: Next up excludes finished work, landed notes, running and cancelled units", () => {
  const status = makeStatus({
    laneNext: {
      [`${P}/core`]: [
        { id: "n-done-1", status: "done", goal: "Landed on origin/master", feature: "Saved ideas", inRunningVersion: true },
        { id: "n-done-2", status: "done", goal: "Owner answered (batch scope)", feature: "Saved ideas", inRunningVersion: true },
        { id: "n-done-3", status: "done", goal: "Completed saved idea 3", feature: "Saved ideas", inRunningVersion: true },
        { id: "n-note-todo", status: "todo", goal: "Landed on origin/master", feature: "Saved ideas" },
        { id: "n-cancelled", status: "cancelled", goal: "Cancelled plan", feature: "Saved ideas" },
        { id: "n-landed-hist", status: "todo", goal: "Already landed in history", feature: "Saved ideas" },
        { id: "n-real-todo", status: "todo", goal: "Build real next feature", feature: "Saved ideas" },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "n-landed-hist", feature: "Saved ideas", writerStartAt: NOW - 120 * 60_000, lastEventAt: NOW - 60 * 60_000, landedAt: NOW - 60 * 60_000, landedSha: "eee5555", inRunningVersion: true },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  assert.deepEqual(m.nextUp.map((n) => n.title), ["Build real next feature"]);
});

test("What finished count matches the deduplicated list, never inflated raw unit completions", () => {
  const status = makeStatus({
    laneNext: {
      [`${P}/core`]: [
        { id: "open-u", status: "running", goal: "Active feature unit", feature: "Open Feature" },
        ...Array.from({ length: 4 }, (_, i) => ({
          id: `sib-done-${i}`,
          status: "done",
          goal: `Sibling done ${i}`,
          feature: "Open Feature",
          inRunningVersion: true,
        })),
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        ...Array.from({ length: 4 }, (_, i) => ({
          unit: `sib-done-${i}`,
          feature: "Open Feature",
          writerStartAt: NOW - (90 + i) * 60_000,
          lastEventAt: NOW - (30 + i) * 60_000,
          landedAt: NOW - (30 + i) * 60_000,
          landedSha: `aaa00${i}`,
          inRunningVersion: true,
        })),
        {
          unit: "solo-landed",
          feature: "Standalone Feature",
          writerStartAt: NOW - 80 * 60_000,
          lastEventAt: NOW - 20 * 60_000,
          landedAt: NOW - 20 * 60_000,
          landedSha: "bbb999",
          inRunningVersion: true,
        },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  assert.equal(m.finished.length, 1);
  assert.equal(m.finishedTodayCount, 1);
  assert.equal(m.finished[0].title, "Standalone Feature");
});

test("live HOLD reason and stale errored agent behind newer idle agents classify as PAUSED, not FAILED", () => {
  const oldErr = makeAgent("and-old-err", {
    status: "error",
    updatedAt: new Date(NOW - 37 * 60 * 60_000).toISOString(),
    lastActivityAt: new Date(NOW - 37 * 60 * 60_000).toISOString(),
    labels: { job: "review Home and Try", unit: "w-android", feature: "The Android app works and matches the new look" },
  });
  const newerIdle = makeAgent("and-new-idle", {
    status: "idle",
    updatedAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    lastActivityAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    labels: { job: "review phone back history", unit: "w-android", feature: "The Android app works and matches the new look" },
  });
  const status = makeStatus({
    work: [
      {
        workId: "w-android",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "The Android app works and matches the new look",
        retired: { outcome: "parked", ts: new Date(NOW - 200 * 60_000).toISOString() },
        dispatch: { attempts: [{ agentId: "and-old-err", ts: new Date(NOW - 37 * 60 * 60_000).toISOString() }, { agentId: "and-new-idle", ts: new Date(NOW - 2 * 60 * 60_000).toISOString() }] },
      },
    ],
    laneBlocked: {
      [`${P}/core`]: [
        { id: "w3-w4-next", goal: "Waves 3 and 4", reason: "HOLD: Hub80 wrap-up hold active; start nothing new until lifted", feature: "Saved ideas" },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(oldErr, { attention: { tone: "error", reason: "old crash" } }), makeMember(newerIdle)] }])],
  });
  const holdItem = m.unblock.find((u) => u.title.includes("Waves 3 and 4"));
  assert.ok(holdItem);
  assert.equal(holdItem.kind, "paused");
  assert.equal(holdItem.tag, "PAUSED");

  const androidItem = m.unblock.find((u) => u.title === "The Android app works and matches the new look");
  assert.ok(androidItem);
  assert.equal(androidItem.kind, "paused");
  assert.equal(androidItem.tag, "PAUSED");
});

test("evaluateUnitTruth table: strict unit+branch+writerTip binding, landed running states, and stopped no-pickup rule", () => {
  const mkRev = (id, msg, labels, ageMin = 2) =>
    makeMember(
      makeAgent(id, {
        status: "idle",
        agentType: "review",
        updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
        lastPromptAt: new Date(NOW - ageMin * 60_000).toISOString(),
        lastMessage: msg,
        labels: { profile: "Review", ...labels },
      }),
      { agentType: "review" },
    );

  const cases = [
    {
      name: "newer PASS from a different unit on the same branch is ignored",
      input: {
        pieceKey: "next:core:unit-a",
        planUnit: { id: "unit-a", status: "done", branch: "feat/shared", inRunningVersion: false },
        matchedWorks: [{ workId: "unit-a", project: P, lane: "core", state: "done", writerProvenance: [{ sha: "aaa1111" }] }],
        historyUnits: [{ unit: "unit-a", builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: [
          mkRev("r-fail-a", "FAIL 1/0/0 aaa1111", { unit: "unit-a", "vs.review-branch": "feat/shared", "vs.review-tip": "aaa1111" }, 10),
          mkRev("r-pass-b", "PASS 0/0/0 aaa1111", { unit: "unit-b", "vs.review-branch": "feat/shared", "vs.review-tip": "aaa1111" }, 1),
        ],
      },
      expect: { state: "review-failed", verdict: "fail", isReady: false, isLive: false },
    },
    {
      name: "PASS for the same unit on a different branch is ignored",
      input: {
        pieceKey: "next:core:unit-br",
        planUnit: { id: "unit-br", status: "done", branch: "feat/real", inRunningVersion: false },
        matchedWorks: [{ workId: "unit-br", project: P, lane: "core", state: "done", writerProvenance: [{ sha: "bbb2222" }] }],
        historyUnits: [{ unit: "unit-br", builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: [
          mkRev("r-other-br", "PASS 0/0/0 bbb2222", { unit: "unit-br", "vs.review-branch": "feat/other", "vs.review-tip": "bbb2222" }, 1),
        ],
      },
      expect: { state: "needs-review", verdict: "none", isReady: false, isLive: false },
    },
    {
      name: "review at commit A when writer recorded commit B is ignored",
      input: {
        pieceKey: "next:core:unit-tip",
        planUnit: { id: "unit-tip", status: "done", branch: "feat/tip", inRunningVersion: false },
        matchedWorks: [{ workId: "unit-tip", project: P, lane: "core", state: "done", writerProvenance: [{ sha: "bbbbbbb" }] }],
        historyUnits: [{ unit: "unit-tip", builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: [
          mkRev("r-old-tip", "PASS 0/0/0 aaaaaaa", { unit: "unit-tip", "vs.review-branch": "feat/tip", "vs.review-tip": "aaaaaaa" }, 1),
        ],
      },
      expect: { state: "needs-review", verdict: "none", isReady: false, isLive: false },
    },
    {
      name: "review attempt's own tip is never used as writer build tip",
      input: {
        pieceKey: "next:core:unit-no-prov",
        planUnit: { id: "unit-no-prov", status: "done", branch: "feat/np", inRunningVersion: false },
        matchedWorks: [{
          workId: "unit-no-prov",
          project: P,
          lane: "core",
          state: "done",
          dispatch: { branch: "feat/np", attempts: [{ profile: "Review", outcome: "passed", tip: "ccccccc", ts: new Date(NOW - 5 * 60_000).toISOString() }] },
        }],
        historyUnits: [{ unit: "unit-no-prov", builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: [
          mkRev("r-self-tip", "PASS 0/0/0 ccccccc", { unit: "unit-no-prov", "vs.review-branch": "feat/np", "vs.review-tip": "ccccccc" }, 1),
        ],
      },
      expect: { state: "needs-review", verdict: "none", isReady: false, isLive: false },
    },
    {
      name: "landed + unknown is Landed (no LIVE badge, not in Live count)",
      input: {
        pieceKey: "next:core:unit-unk",
        planUnit: { id: "unit-unk", status: "done", branch: "feat/unk", inRunningVersion: "unknown" },
        matchedWorks: [],
        historyUnits: [{ unit: "unit-unk", builtAt: null, landedAt: NOW - 30 * 60_000, landedSha: "ddd4444", inRunningVersion: "unknown" }],
        allMembers: [],
      },
      expect: { state: "landed", isLanded: true, isLive: false, inRunningUnknown: true, isReady: false },
    },
    {
      name: "landed + false without review is Waiting for restart (never Ready)",
      input: {
        pieceKey: "next:core:unit-wr",
        planUnit: { id: "unit-wr", status: "done", branch: "feat/wr", inRunningVersion: false },
        matchedWorks: [],
        historyUnits: [{ unit: "unit-wr", builtAt: null, landedAt: NOW - 30 * 60_000, landedSha: "eee5555", inRunningVersion: false }],
        allMembers: [],
      },
      expect: { state: "waiting-restart", isLanded: true, isLive: false, isWaitingRestart: true, isReady: false },
    },
    {
      name: "landed + true is Live",
      input: {
        pieceKey: "next:core:unit-live",
        planUnit: { id: "unit-live", status: "done", branch: "feat/live", inRunningVersion: true },
        matchedWorks: [],
        historyUnits: [{ unit: "unit-live", builtAt: null, landedAt: NOW - 30 * 60_000, landedSha: "fff6666", inRunningVersion: true }],
        allMembers: [],
      },
      expect: { state: "live", isLanded: true, isLive: true, isReady: false },
    },
    {
      name: "exact unit + branch + writer tip PASS is Ready",
      input: {
        pieceKey: "next:core:unit-ok",
        planUnit: { id: "unit-ok", status: "done", branch: "feat/ok", inRunningVersion: false },
        matchedWorks: [{ workId: "unit-ok", project: P, lane: "core", state: "done", writerProvenance: [{ sha: "1234567" }] }],
        historyUnits: [{ unit: "unit-ok", builtAt: NOW - 20 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: [
          mkRev("r-ok", "PASS 0/0/0 1234567", { unit: "unit-ok", "vs.review-branch": "feat/ok", "vs.review-tip": "1234567" }, 1),
        ],
      },
      expect: { state: "ready", verdict: "pass", isReady: true, isLive: false },
    },
  ];

  for (const tc of cases) {
    const got = evaluateUnitTruth(tc.input);
    for (const [k, v] of Object.entries(tc.expect)) {
      assert.equal(got[k], v, `${tc.name}: expected ${k}=${String(v)}, got ${String(got[k])}`);
    }
  }

  // End-to-end buildFloorModel check: parked no-pickup with the idle reviewer GONE from the roster is still PAUSED,
  // and landed+unknown / landed+false tiles stay honest on Map, counts, and readyStrip.
  const oldErrGoneRev = makeAgent("gone-err", {
    status: "error",
    updatedAt: new Date(NOW - 37 * 60 * 60_000).toISOString(),
    labels: { job: "review Home", unit: "w-parked-nopick", feature: "Parked No Pickup" },
  });
  const m = build({
    status: makeStatus({
      work: [
        {
          workId: "w-parked-nopick",
          project: P,
          lane: "core",
          state: "parked",
          nextAction: "Parked No Pickup",
          retired: { outcome: "parked", ts: new Date(NOW - 200 * 60_000).toISOString() },
          dispatch: { attempts: [{ agentId: "gone-err", ts: new Date(NOW - 37 * 60 * 60_000).toISOString() }] },
        },
      ],
      laneNext: {
        [`${P}/core`]: [
          { id: "u-landed-unk", status: "done", goal: "Landed Unknown Feature", feature: "Landed Unknown Feature", inRunningVersion: "unknown" },
          { id: "u-landed-wr", status: "done", goal: "Waiting Restart Feature", feature: "Waiting Restart Feature", inRunningVersion: false },
        ],
      },
      history: {
        generatedAt: NOW,
        runningVersionState: "checked",
        units: [
          { unit: "u-landed-unk", feature: "Landed Unknown Feature", landedAt: NOW - 20 * 60_000, landedSha: "a1b2c3d", inRunningVersion: "unknown" },
          { unit: "u-landed-wr", feature: "Waiting Restart Feature", landedAt: NOW - 15 * 60_000, landedSha: "d3c2b1a", inRunningVersion: false },
        ],
      },
    }),
    views: [makeView([{ id: "core", members: [makeMember(oldErrGoneRev, { attention: { tone: "error", reason: "old crash" } })] }])],
  });
  const parkedUb = m.unblock.find((u) => u.title === "Parked No Pickup");
  assert.ok(parkedUb);
  assert.equal(parkedUb.tag, "PAUSED", "parked no-pickup with idle reviewer gone from roster must be PAUSED");
  assert.equal(parkedUb.kind, "paused");

  const unkTile = m.mapTiles.find((t) => t.title === "Landed Unknown Feature");
  assert.ok(unkTile);
  assert.equal(unkTile.isLive, false);
  assert.equal(unkTile.statusText, "Landed");
  const wrTile = m.mapTiles.find((t) => t.title === "Waiting Restart Feature");
  assert.ok(wrTile);
  assert.equal(wrTile.isLive, false);
  assert.equal(wrTile.statusText, "Waiting for restart");
  assert.equal(m.counts.live, 0);
  assert.equal(m.readyStrip.length, 0);
});

test("round 4 table: every Floor surface agrees on H1, H2, H3, M1, and M2", () => {
  const mkRev = (id, msg, labels, createdMinAgo = 15, updatedMinAgo = 5) =>
    makeMember(
      makeAgent(id, {
        status: "idle",
        agentType: "review",
        createdAt: new Date(NOW - createdMinAgo * 60_000).toISOString(),
        updatedAt: new Date(NOW - updatedMinAgo * 60_000).toISOString(),
        lastMessage: msg,
        labels: { profile: "Review", ...labels },
      }),
      { agentType: "review" },
    );
  const mkBuilder = (id, branch, createdMinAgo, updatedMinAgo) =>
    makeMember(
      makeAgent(id, {
        status: "idle",
        createdAt: new Date(NOW - createdMinAgo * 60_000).toISOString(),
        updatedAt: new Date(NOW - updatedMinAgo * 60_000).toISOString(),
        labels: { profile: "Implement", role: "worker", branch },
      }),
    );

  // Build one model containing every round-4 case and assert agreement across:
  // Ready strip, Project Map tile, Live count, Unblock, What finished, and inspectors.
  const cases = [
    {
      name: "H1: landed + inRunningVersion=false is Waiting for restart across Map, Live count, What finished, and inspector",
      feature: "H1 Waiting Restart",
      tileStatus: "Waiting for restart",
      tileLive: false,
      inReady: false,
      finishedIsLive: false,
      finishedSub: "Waiting for restart",
      inspBadge: "Waiting for restart",
      unblockTag: null,
    },
    {
      name: "H1: landed + inRunningVersion=unknown is Landed across Map, Live count, What finished, and inspector",
      feature: "H1 Landed Unknown",
      tileStatus: "Landed",
      tileLive: false,
      inReady: false,
      finishedIsLive: false,
      finishedSub: "Landed",
      inspBadge: "Landed",
      unblockTag: null,
    },
    {
      name: "H1: landed + inRunningVersion=true is Live across Map, Live count, What finished, and inspector",
      feature: "H1 Truly Live",
      tileStatus: "",
      tileLive: true,
      inReady: false,
      finishedIsLive: true,
      finishedSub: "Live",
      inspBadge: "Live",
      unblockTag: null,
    },
    {
      name: "M2: published work with history.workRunning=true and no landing record is Live and counted in Live",
      feature: "M2 WorkRunning Live",
      tileStatus: "",
      tileLive: true,
      inReady: false,
      finishedIsLive: true,
      finishedSub: "Live",
      inspBadge: "Live",
      unblockTag: null,
    },
    {
      name: "H3: reviewer stamped for A saying PASS 0/0/0 B is unusable (stays In review, never Ready)",
      feature: "H3 Mismatched Sha",
      tileStatus: "In review",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "H3: reviewer with valid PASS 0/0/0 matching stamp is Ready",
      feature: "H3 Matching Sha",
      tileStatus: "Built, not live",
      tileLive: false,
      inReady: true,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "H2: no writer tip, no unit label, unique branch, valid FAIL, no newer build -> Review failed",
      feature: "H2 Calm Dead Runner Fail",
      tileStatus: "Review failed",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "H2: no writer tip, no unit label, unique branch, valid PASS, no newer build -> Ready",
      feature: "H2 Branch Pass Ready",
      tileStatus: "Built, not live",
      tileLive: false,
      inReady: true,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "H2: build started after review started -> stays Needs review",
      feature: "H2 Rebuilt After Review",
      tileStatus: "Needs review",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "H2: branch shared by two units -> stays Needs review",
      feature: "H2 Shared Branch",
      tileStatus: "Needs review",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "M1: planned sibling does not hide failed review on tile",
      feature: "M1 Planned Sibling Fail",
      tileStatus: "Review failed",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: null,
    },
    {
      name: "Unblock parity: parked row with no failure code is PAUSED",
      feature: "Unblock Paused Feature",
      tileStatus: "Paused",
      tileLive: false,
      inReady: false,
      finishedIsLive: null,
      unblockTag: "PAUSED",
    },
  ];

  const status = makeStatus({
    work: [
      {
        workId: "w-m2-pub",
        project: P,
        lane: "core",
        state: "done",
        promiseRef: "prop-m2-live",
        nextAction: "M2 WorkRunning Live",
        publish: { state: "published", finishedAt: new Date(NOW - 10 * 60_000).toISOString() },
      },
      {
        workId: "w-h3-bad",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "H3 Mismatched Sha",
        writerProvenance: [{ sha: "aaaaaaa1111111" }],
        dispatch: { branch: "feat/h3-bad", attempts: [{ profile: "Implement", ts: new Date(NOW - 40 * 60_000).toISOString() }] },
      },
      {
        workId: "w-h3-good",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "H3 Matching Sha",
        writerProvenance: [{ sha: "ccccccc3333333" }],
        dispatch: { branch: "feat/h3-good", attempts: [{ profile: "Implement", ts: new Date(NOW - 40 * 60_000).toISOString() }] },
      },
      {
        workId: "w-m1-fail",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "M1 Failed Piece",
        writerProvenance: [{ sha: "ddddddd4444444" }],
        dispatch: { branch: "feat/m1-fail", attempts: [{ profile: "Implement", ts: new Date(NOW - 40 * 60_000).toISOString() }] },
      },
      {
        workId: "w-ub-paused",
        project: P,
        lane: "core",
        state: "parked",
        nextAction: "Unblock Paused Feature",
        retired: { outcome: "parked", ts: new Date(NOW - 60 * 60_000).toISOString() },
      },
    ],
    promises: [
      { proposalId: "prop-m2-live", project: P, lane: "core", title: "M2 WorkRunning Live", state: "landed", workIds: ["w-m2-pub"] },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "w-h3-bad", status: "done", goal: "H3 Mismatched Sha", feature: "H3 Mismatched Sha", branch: "feat/h3-bad", inRunningVersion: false },
        { id: "w-h3-good", status: "done", goal: "H3 Matching Sha", feature: "H3 Matching Sha", branch: "feat/h3-good", inRunningVersion: false },
        { id: "solid-w39-calm-dead-runner", status: "done", goal: "H2 Calm Dead Runner Fail", feature: "H2 Calm Dead Runner Fail", branch: "solid-w39-calm-dead-runner", inRunningVersion: false },
        { id: "h2-pass-u", status: "done", goal: "H2 Branch Pass Ready", feature: "H2 Branch Pass Ready", branch: "feat/h2-pass", inRunningVersion: false },
        { id: "h2-rebuilt-u", status: "done", goal: "H2 Rebuilt After Review", feature: "H2 Rebuilt After Review", branch: "feat/h2-rebuilt", inRunningVersion: false },
        { id: "h2-shared-a", status: "done", goal: "H2 Shared Branch", feature: "H2 Shared Branch", branch: "feat/h2-shared", inRunningVersion: false },
        { id: "h2-shared-b", status: "todo", goal: "H2 Shared Branch Other", feature: "Other Shared", branch: "feat/h2-shared" },
        { id: "w-m1-fail", status: "done", goal: "M1 Failed Piece", feature: "M1 Planned Sibling Fail", branch: "feat/m1-fail", inRunningVersion: false },
        { id: "m1-todo", status: "todo", goal: "M1 Planned Sibling", feature: "M1 Planned Sibling Fail" },
      ],
    },
    laneFeatureUnits: {
      [`${P}/core`]: [
        { id: "h1-wr", status: "done", goal: "H1 Waiting Restart", feature: "H1 Waiting Restart", inRunningVersion: false },
        { id: "h1-unk", status: "done", goal: "H1 Landed Unknown", feature: "H1 Landed Unknown", inRunningVersion: "unknown" },
        { id: "h1-live", status: "done", goal: "H1 Truly Live", feature: "H1 Truly Live", inRunningVersion: true },
        { id: "w-ub-paused", status: "blocked", goal: "Unblock Paused Feature", feature: "Unblock Paused Feature" },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      workRunning: { "w-m2-pub": true },
      units: [
        { unit: "h1-wr", feature: "H1 Waiting Restart", writerStartAt: NOW - 40 * 60_000, lastEventAt: NOW - 20 * 60_000, landedAt: NOW - 20 * 60_000, landedSha: "1110001", inRunningVersion: false },
        { unit: "h1-unk", feature: "H1 Landed Unknown", writerStartAt: NOW - 38 * 60_000, lastEventAt: NOW - 18 * 60_000, landedAt: NOW - 18 * 60_000, landedSha: "1110002", inRunningVersion: "unknown" },
        { unit: "h1-live", feature: "H1 Truly Live", writerStartAt: NOW - 36 * 60_000, lastEventAt: NOW - 16 * 60_000, landedAt: NOW - 16 * 60_000, landedSha: "1110003", inRunningVersion: true },
        { unit: "w-h3-bad", feature: "H3 Mismatched Sha", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "w-h3-good", feature: "H3 Matching Sha", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "solid-w39-calm-dead-runner", feature: "H2 Calm Dead Runner Fail", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "h2-pass-u", feature: "H2 Branch Pass Ready", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "h2-rebuilt-u", feature: "H2 Rebuilt After Review", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "h2-shared-a", feature: "H2 Shared Branch", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        { unit: "w-m1-fail", feature: "M1 Planned Sibling Fail", writerStartAt: NOW - 50 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
      ],
    },
  });

  const members = [
    mkRev("r-h3-bad", "PASS 0/0/0 bbbbbbb2222222", { unit: "w-h3-bad", "vs.review-branch": "feat/h3-bad", "vs.review-tip": "aaaaaaa1111111" }, 10, 5),
    mkRev("r-h3-good", "PASS 0/0/0 ccccccc3333333", { unit: "w-h3-good", "vs.review-branch": "feat/h3-good", "vs.review-tip": "ccccccc3333333" }, 10, 5),
    // H2 real case: no unit label, exact branch, valid FAIL for stamped commit, earlier build finished before review started.
    mkBuilder("b-calm-old", "solid-w39-calm-dead-runner", 60, 40),
    mkRev("rn-0e4ec29c62ff", "FAIL 1/0/0 7dd1e0016c1bb3cda6c86d68ce34bbff3b1a7023", { "vs.review-branch": "solid-w39-calm-dead-runner", "vs.review-tip": "7dd1e0016c1bb3cda6c86d68ce34bbff3b1a7023" }, 20, 15),
    // H2 PASS case
    mkBuilder("b-h2-pass", "feat/h2-pass", 60, 40),
    mkRev("r-h2-pass", "PASS 0/0/0 9999999", { "vs.review-branch": "feat/h2-pass", "vs.review-tip": "9999999abcdef0" }, 20, 15),
    // H2 rebuilt after review started -> invalidates review
    mkRev("r-h2-rebuilt", "FAIL 1/0/0 8888888", { "vs.review-branch": "feat/h2-rebuilt", "vs.review-tip": "8888888abcdef0" }, 20, 15),
    mkBuilder("b-h2-newer", "feat/h2-rebuilt", 10, 5),
    // H2 shared branch -> two units share feat/h2-shared -> stays Needs review
    mkRev("r-h2-shared", "FAIL 1/0/0 7777777", { "vs.review-branch": "feat/h2-shared", "vs.review-tip": "7777777abcdef0" }, 20, 15),
    // M1 failed review on built sibling beside planned sibling
    mkRev("r-m1-fail", "FAIL 1/0/0 ddddddd4444444", { unit: "w-m1-fail", "vs.review-branch": "feat/m1-fail", "vs.review-tip": "ddddddd4444444" }, 10, 5),
  ];

  const m = build({ status, views: [makeView([{ id: "core", members }])] });
  const expectedLiveCount = cases.filter(c => c.tileLive).length;
  assert.equal(m.counts.live, expectedLiveCount, `counts.live should be ${expectedLiveCount}`);
  assert.equal(m.mapTiles.filter(t => t.tone === "live").length, expectedLiveCount);

  for (const tc of cases) {
    const wantLow = tc.feature.toLowerCase();
    const tile = m.mapTiles.find(t => t.title.toLowerCase() === wantLow);
    assert.ok(tile, `${tc.name}: missing map tile for ${tc.feature} (have: ${m.mapTiles.map(t => t.title).join(", ")})`);
    assert.equal(tile.statusText, tc.tileStatus, `${tc.name}: tile.statusText`);
    assert.equal(tile.isLive, tc.tileLive, `${tc.name}: tile.isLive`);

    const inReady = m.readyStrip.some(r => r.targetKey === tile.key);
    assert.equal(inReady, tc.inReady, `${tc.name}: readyStrip`);

    if (tc.finishedIsLive !== null) {
      const fn = m.finished.find(f => f.title.toLowerCase() === wantLow);
      assert.ok(fn, `${tc.name}: missing What finished item for ${tc.feature}`);
      assert.equal(fn.isLive, tc.finishedIsLive, `${tc.name}: finished.isLive`);
      assert.equal(fn.subLabel, tc.finishedSub, `${tc.name}: finished.subLabel`);
      const fnInsp = m.inspectors[fn.key];
      assert.ok(fnInsp, `${tc.name}: missing finished inspector`);
      assert.equal(fnInsp.badge, tc.inspBadge, `${tc.name}: finished inspector badge`);
    }

    const ub = m.unblock.find(u => u.title.toLowerCase() === wantLow);
    if (tc.unblockTag) {
      assert.ok(ub, `${tc.name}: missing unblock item`);
      assert.equal(ub.tag, tc.unblockTag, `${tc.name}: unblock tag`);
    } else {
      assert.equal(ub, undefined, `${tc.name}: unexpected unblock item`);
    }
  }
});

test("round 5 H1: real RunnerBackend.overlay emits reviewVerdict (no lastMessage) and Floor marks branch-only review as Review failed", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "floor-r5-verdict-"));
  const agentsDir = path.join(tmp, "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  try {
    const revTip = "7dd1e0016c1bb3cda6c86d68ce34bbff3b1a7023";
    const staleTip = "1111111111111111111111111111111111111111";
    const writeLog = (id, text) => {
      fs.writeFileSync(
        path.join(agentsDir, `${id}.jsonl`),
        [
          JSON.stringify({ seq: 1, type: "created", ts: NOW - 20 * 60_000 }),
          JSON.stringify({ seq: 2, type: "input", ts: NOW - 19 * 60_000, text: "review" }),
          JSON.stringify({ seq: 3, type: "output", ts: NOW - 15 * 60_000, text }),
          JSON.stringify({ seq: 4, type: "turn_done", ts: NOW - 15 * 60_000 }),
        ].join("\n") + "\n",
      );
    };
    writeLog("rn-0e4ec29c62ff", `FAIL 1/2/0 ${revTip}\n\nFound a high bug.`);
    writeLog("rn-stale", `PASS 0/0/0 ${staleTip}\n\nWrong commit.`);
    writeLog("rn-unfinished", `PASS 0/0/0 ${revTip}\n\nCONTINUE: check tests`);

    const backend = new RunnerBackend({ client: { home: tmp }, buildPrefix: () => "" });
    backend.live.known = new Map();

    const rawCalmRev = {
      id: "rn-0e4ec29c62ff",
      title: "Solid557 · full-range review of solid-w39-calm-dead-runner",
      status: "idle",
      provider: "claude",
      model: "claude-opus-4",
      cwd: "/tmp/wt",
      createdAt: new Date(NOW - 20 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 15 * 60_000).toISOString(),
      labels: {
        role: "worker",
        lane: "core",
        team: P,
        profile: "Review",
        "vs.review-branch": "solid-w39-calm-dead-runner",
        "vs.review-tip": revTip,
      },
    };
    const overlaid = backend.overlay(rawCalmRev);
    assert.equal(overlaid.lastMessage, undefined, "idle reviewer roster row must omit lastMessage");
    assert.deepEqual(overlaid.reviewVerdict, {
      verdict: "FAIL",
      high: 1,
      medium: 2,
      low: 0,
      sha: revTip,
      kind: "code",
      validForStamp: true,
    });

    const staleOverlaid = backend.overlay({
      ...rawCalmRev,
      id: "rn-stale",
      labels: { ...rawCalmRev.labels, "vs.review-tip": revTip },
    });
    assert.equal(staleOverlaid.lastMessage, undefined);
    assert.equal(staleOverlaid.reviewVerdict?.validForStamp, false, "mismatched commit must be validForStamp=false");

    const unfinishedOverlaid = backend.overlay({ ...rawCalmRev, id: "rn-unfinished" });
    assert.equal(unfinishedOverlaid.reviewVerdict, undefined, "CONTINUE: must emit no reviewVerdict");

    assert.equal(buildReviewVerdictSummary({ id: "w1", title: "Builder", labels: { profile: "Implement" } }, `PASS 0/0/0 ${revTip}`), null);

    const status = makeStatus({
      laneNext: {
        [`${P}/core`]: [
          { id: "solid-w39-calm-dead-runner", status: "done", goal: "Solid584 · fix dead runner", feature: "Calm restarts dead-runner guard", branch: "solid-w39-calm-dead-runner", inRunningVersion: false },
          { id: "m1-todo", status: "todo", goal: "Follow-up cleanup", feature: "Calm restarts dead-runner guard" },
        ],
      },
      history: {
        generatedAt: NOW,
        runningVersionState: "checked",
        units: [
          { unit: "solid-w39-calm-dead-runner", feature: "Calm restarts dead-runner guard", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        ],
      },
    });
    const oldBuilder = makeAgent("rn-old-builder", {
      status: "idle",
      title: "Solid485 · fix dead-runner",
      createdAt: new Date(NOW - 60 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 40 * 60_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, profile: "Implement", branch: "solid-w39-calm-dead-runner" },
    });
    const m = build({
      status,
      views: [makeView([{ id: "core", members: [makeMember(oldBuilder), makeMember(overlaid)] }])],
    });
    const tile = m.mapTiles.find(t => t.title === "Calm restarts dead-runner guard");
    assert.ok(tile, "expected Calm tile");
    assert.equal(tile.statusText, "Review failed", "tile must show Review failed from reviewVerdict with no lastMessage");
    const insp = m.inspectors[tile.key];
    const failedPiece = insp.pieces.find(p => p.key.includes("solid-w39-calm-dead-runner"));
    assert.ok(failedPiece, "expected failed piece in inspector");
    assert.equal(failedPiece.displayState, "Review failed", "M1: inspector piece must show Review failed, not raw built");
    assert.equal(insp.pieces[0].key, failedPiece.key, "M1: failed piece must sort first ahead of planned sibling");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("round 5 H2: verified running units stay Live when history says unknown; known conflicts never show Live", () => {
  const realIds = [
    { id: "bug-3852-handoff-caller-check", feature: "Agents cannot force another lead to hand off" },
    { id: "bug-3849-lead-no-life-cap", feature: "Leads stop handing off" },
  ];
  const status = makeStatus({
    laneFeatureUnits: {
      [`${P}/bug-chaser`]: [
        { id: "bug-3852-handoff-caller-check", status: "done", goal: "PASS 0/1/3 Bug744 rn-c2e023e06f5e, vs verdict PASS.", feature: "Agents cannot force another lead to hand off", branch: "bug-3852-handoff-caller-check", codeState: "found", inRunningVersion: true },
        { id: "bug-3849-lead-no-life-cap", status: "done", goal: "idea-3849: built c03dc1e1e by Bug734 (Gemini).", feature: "Leads stop handing off", branch: "bug-3849-lead-no-life-cap", codeState: "found", inRunningVersion: true },
        { id: "u-false-unk", status: "done", goal: "Needs restart", feature: "False beats unknown", branch: "u-false-unk", codeState: "found", inRunningVersion: false },
        { id: "u-conflict", status: "done", goal: "Conflicting booleans", feature: "Conflict never live", branch: "u-conflict", codeState: "found", inRunningVersion: true },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "bug-3852-handoff-caller-check", feature: "Agents cannot force another lead to hand off", writerStartAt: NOW - 90 * 60_000, lastEventAt: NOW - 60 * 60_000, landedAt: NOW - 40 * 60_000, landedSha: null, inRunningVersion: "unknown" },
        { unit: "bug-3849-lead-no-life-cap", feature: "Leads stop handing off", writerStartAt: NOW - 90 * 60_000, lastEventAt: NOW - 60 * 60_000, landedAt: NOW - 40 * 60_000, landedSha: null, inRunningVersion: "unknown" },
        { unit: "u-false-unk", feature: "False beats unknown", writerStartAt: NOW - 90 * 60_000, lastEventAt: NOW - 60 * 60_000, landedAt: NOW - 40 * 60_000, landedSha: null, inRunningVersion: "unknown" },
        { unit: "u-conflict", feature: "Conflict never live", writerStartAt: NOW - 90 * 60_000, lastEventAt: NOW - 60 * 60_000, landedAt: NOW - 40 * 60_000, landedSha: "abc1234", inRunningVersion: false },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "bug-chaser", members: [] }])] });
  for (const item of realIds) {
    const tile = m.mapTiles.find(t => t.title === item.feature);
    assert.ok(tile, `missing tile for ${item.id}`);
    assert.equal(tile.tone, "live", `${item.id} must stay Live`);
    assert.equal(tile.isLive, true, `${item.id} isLive`);
    const inspPiece = m.inspectors[tile.key].pieces[0];
    assert.equal(inspPiece.displayState, "Live", `${item.id} inspector piece must say Live`);
    assert.ok(!/rn-[0-9a-f]+|c03dc1e1e|PASS 0\/1\/3/i.test(inspPiece.displayTitle), `${item.id} inspector piece should use clean title, got: ${inspPiece.displayTitle}`);
  }
  assert.equal(m.counts.live, 2, "only the 2 verified live units count in Live");
  assert.equal(m.mapTiles.find(t => t.title === "False beats unknown")?.statusText, "Waiting for restart");
  assert.equal(m.mapTiles.find(t => t.title === "Conflict never live")?.isLive, false);
  assert.equal(m.mapTiles.find(t => t.title === "Conflict never live")?.statusText, "Waiting for restart");
});

test("round 5 M1 & M2: doneNoCode uses plain label with report titles cleaned, and 9 vs.review-branch reviewers show Check 9", () => {
  const status = makeStatus({
    laneFeatureUnits: {
      [`${P}/solid`]: [
        { id: "u1-shell-guard", status: "done", codeState: "missing", goal: "Landed on origin/master @71b68c4df (live after 752496f27 restart); follow-ups in batch1-followups", feature: "Work through the saved ideas" },
        { id: "u2-blocked-piece", status: "blocked", goal: "Solid24: nothing else uses the round-cap grant", feature: "Work through the saved ideas" },
      ],
    },
  });
  const branch = "solid-w39-calm-dead-runner";
  const revMembers = Array.from({ length: 9 }, (_, i) => makeMember(makeAgent(`rn-calm-${i}`, {
    status: i === 8 ? "running" : "idle",
    title: `Solid${500 + i} · full-range review of ${branch}`,
    createdAt: new Date(NOW - (90 - i * 8) * 60_000).toISOString(),
    updatedAt: new Date(NOW - (85 - i * 8) * 60_000).toISOString(),
    labels: {
      role: "worker",
      lane: "solid",
      team: P,
      profile: "Review",
      "vs.review-branch": branch,
      "vs.review-tip": `abcdef${i}000000`,
    },
    ...(i < 8 ? { reviewVerdict: { verdict: "FAIL", high: 1, medium: 0, low: 0, sha: `abcdef${i}000000`, kind: "code", validForStamp: true } } : {}),
  })));
  const activeBuilder = makeMember(makeAgent("rn-calm-b", {
    status: "idle",
    title: `Solid485 · fix ${branch}`,
    createdAt: new Date(NOW - 100 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 95 * 60_000).toISOString(),
    labels: { role: "worker", lane: "solid", team: P, profile: "Implement", branch },
  }));
  const m = build({ status, views: [makeView([{ id: "solid", members: [activeBuilder, ...revMembers] }])] });

  const solidTile = m.mapTiles.find(t => t.title === "Work through the saved ideas");
  assert.ok(solidTile);
  const pieces = m.inspectors[solidTile.key].pieces;
  const doneNoCode = pieces.find(p => p.key.includes("u1-shell-guard"));
  assert.ok(doneNoCode);
  assert.equal(doneNoCode.displayState, "Marked done, no code recorded");
  assert.equal(doneNoCode.displayTitle, "U1 shell guard");
  assert.ok(!pieces.some(p => p.displayState === "doneNoCode"), "must never emit raw doneNoCode");

  const moving = m.moving.find(x => x.checkRound === 9);
  assert.ok(moving, `expected Check 9 on branch-only reviewers, got: ${JSON.stringify(m.moving.map(x => ({ title: x.title, checkRound: x.checkRound, checkLoopLabel: x.checkLoopLabel })))}`);
  assert.match(moving.checkLoopLabel ?? "", /^Check 9/);
  assert.equal(moving.failedChecks, 8, "8 prior reviewVerdict FAILs counted without lastMessage");
});

test("round 6 H1: live running->idle upsert attaches reviewVerdict through browser reducer, and running again clears it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vs-floor-r6-h1-"));
  try {
    fs.mkdirSync(path.join(tmp, "agents"), { recursive: true });
    const revId = "rn-live-rev-1";
    const tip = "e799235001122";
    const branch = "solid-w39-calm-dead-runner";
    const logFile = path.join(tmp, "agents", `${revId}.jsonl`);
    fs.writeFileSync(logFile, [
      JSON.stringify({ type: "input", text: "review this", ts: NOW - 5 * 60_000 }),
    ].join("\n") + "\n");

    const baseRev = {
      id: revId,
      status: "running",
      provider: "claude",
      model: "claude-opus-4",
      title: "Solid510 · review dead-runner",
      turns: 1,
      createdAt: new Date(NOW - 5 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, profile: "Review", "vs.review-branch": branch, "vs.review-tip": tip },
    };
    const oldBuilder = makeAgent("rn-live-b1", {
      status: "idle",
      title: "Solid485 · fix dead-runner",
      createdAt: new Date(NOW - 60 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 40 * 60_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, profile: "Implement", branch },
    });
    const status = makeStatus({
      laneNext: {
        [`${P}/core`]: [
          { id: "solid-w39-calm-dead-runner", status: "done", goal: "Solid584 · fix dead runner", feature: "Calm restarts dead-runner guard", branch, inRunningVersion: false },
          { id: "m1-todo", status: "todo", goal: "Follow-up cleanup", feature: "Calm restarts dead-runner guard" },
        ],
      },
      history: {
        generatedAt: NOW,
        runningVersionState: "checked",
        units: [
          { unit: "solid-w39-calm-dead-runner", feature: "Calm restarts dead-runner guard", writerStartAt: NOW - 60 * 60_000, lastEventAt: NOW - 30 * 60_000, builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false },
        ],
      },
    });

    let currentAgent = { ...baseRev };
    const backend = Object.create(RunnerBackend.prototype);
    backend.rc = { home: tmp };
    backend.listeners = new Set();
    backend.lastMessageCache = new Map();
    backend.reviewVerdictCache = new Map();
    backend.live = {
      gen: 1,
      stream: {},
      hwm: new Map([[revId, 0]]),
      archived: new Set(),
      known: new Map([[revId, currentAgent]]),
      turn: new Map([[revId, { status: "running", errored: false }]]),
      tools: new Map(),
    };
    backend.fetchAgent = async () => ({ agent: { ...currentAgent } });
    backend.trackTools = async () => {};
    backend.refreshLaneWhosHere = async () => {};
    backend.noteSeen = () => {};
    backend.emitTimeline = () => {};
    backend.invalidateRosterCache = () => {};
    const emitted = [];
    backend.emitEvent = (ev) => emitted.push(ev);

    const browserRoster = new Map([[oldBuilder.id, oldBuilder], [revId, { ...currentAgent }]]);
    const floorForRoster = () => build({
      status,
      views: [makeView([{ id: "core", members: [...browserRoster.values()].map(a => makeMember(a)) }])],
    });

    // While running: no reviewVerdict, not Review failed.
    assert.notEqual(floorForRoster().mapTiles.find(t => t.title === "Calm restarts dead-runner guard")?.statusText, "Review failed");

    // Reviewer emits FAIL verdict and finishes turn (running -> idle).
    fs.appendFileSync(logFile, [
      JSON.stringify({ type: "output", text: `FAIL 6/4/0 ${tip}\n\nH1 blocker`, ts: NOW - 60_000 }),
      JSON.stringify({ type: "turn_done", ts: NOW - 59_000 }),
      JSON.stringify({ type: "status", status: "idle", ts: NOW - 58_000 }),
    ].join("\n") + "\n");
    currentAgent = { ...baseRev, status: "idle", turns: 1, updatedAt: new Date(NOW - 58_000).toISOString() };
    await backend.handleLogEvent({ id: revId, event: { seq: 1, type: "output", text: `FAIL 6/4/0 ${tip}`, ts: NOW - 60_000 } }, 1);
    await backend.handleLogEvent({ id: revId, event: { seq: 2, type: "turn_done", ts: NOW - 59_000 } }, 1);
    await backend.handleLogEvent({ id: revId, event: { seq: 3, type: "status", status: "idle", ts: NOW - 58_000 } }, 1);

    const idleUpsert = emitted.filter(e => e.kind === "agent").at(-1);
    assert.ok(idleUpsert, "expected live agent upsert on idle");
    assert.equal(idleUpsert.agent.reviewVerdict?.verdict, "FAIL");
    assert.equal(idleUpsert.agent.lastMessage, undefined, "no raw message on live upsert");
    applyRunnerEventInPlace(browserRoster, idleUpsert);
    assert.equal(
      floorForRoster().mapTiles.find(t => t.title === "Calm restarts dead-runner guard")?.statusText,
      "Review failed",
      "Floor must immediately show Review failed after live running->idle upsert",
    );

    // Reviewer starts running again: old verdict MUST be cleared on both upsert and browser reducer.
    currentAgent = { ...baseRev, status: "running", turns: 2, updatedAt: new Date(NOW - 30_000).toISOString() };
    await backend.handleLogEvent({ id: revId, event: { seq: 4, type: "input", text: "re-review", ts: NOW - 31_000 } }, 1);
    await backend.handleLogEvent({ id: revId, event: { seq: 5, type: "status", status: "running", ts: NOW - 30_000 } }, 1);

    const rerunUpsert = emitted.filter(e => e.kind === "agent").at(-1);
    assert.ok(rerunUpsert);
    assert.equal(rerunUpsert.agent.status, "running");
    assert.equal(rerunUpsert.agent.reviewVerdict, undefined, "running upsert must omit old reviewVerdict");
    applyRunnerEventInPlace(browserRoster, rerunUpsert);
    assert.equal(browserRoster.get(revId)?.reviewVerdict, undefined, "browser reducer must clear old reviewVerdict");
    assert.notEqual(
      floorForRoster().mapTiles.find(t => t.title === "Calm restarts dead-runner guard")?.statusText,
      "Review failed",
      "Floor leaves Review failed when reviewer runs again",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("round 6 H2: not-applicable runningVersionState counts landed work as Live across all surfaces, while unknown stays Landed", () => {
  const mkPayload = (runningVersionState, unitInRunning = undefined) => makeStatus({
    laneFeatureUnits: {
      [`${P}/other`]: [
        { id: "other-u1", status: "done", goal: "External squad feature", feature: "External Feature", codeState: "found" },
      ],
    },
    work: [
      {
        workId: "other-u1",
        project: P,
        lane: "other",
        state: "done",
        nextAction: "External Feature",
        publish: { state: "published", finishedAt: new Date(NOW - 20 * 60_000).toISOString() },
      },
    ],
    history: {
      generatedAt: NOW,
      runningVersionState,
      units: [
        {
          unit: "other-u1",
          workId: "other-u1",
          feature: "External Feature",
          writerStartAt: NOW - 40 * 60_000,
          lastEventAt: NOW - 20 * 60_000,
          landedAt: NOW - 20 * 60_000,
          landedSha: "def5678",
          ...(unitInRunning !== undefined ? { inRunningVersion: unitInRunning } : {}),
        },
      ],
    },
  });

  // Other Squad outside running build scope: scheduler sends not-applicable and omits inRunningVersion.
  const na = build({ status: mkPayload("not-applicable"), views: [makeView([{ id: "other", members: [] }])] });
  assert.equal(na.counts.live, 1, "not-applicable landed feature must count as 1 Live");
  assert.equal(na.mapTiles[0]?.tone, "live");
  assert.equal(na.finished.length, 1);
  assert.equal(na.finished[0]?.isLive, true, "What finished must show Live for not-applicable");
  assert.equal(na.inspectors[na.mapTiles[0].key]?.pieces[0]?.displayState, "Live");

  // Unknown running version must still show Landed (not Live).
  const unk = build({ status: mkPayload("unknown"), views: [makeView([{ id: "other", members: [] }])] });
  assert.equal(unk.counts.live, 0, "unknown must not count as Live");
  assert.equal(unk.mapTiles[0]?.statusText, "Landed");
  assert.equal(unk.finished[0]?.isLive, false);
  assert.equal(unk.finished[0]?.subLabel.startsWith("Landed"), true);

  // Explicit per-unit unknown must also stay Landed even if project is not-applicable.
  const expUnk = build({ status: mkPayload("not-applicable", "unknown"), views: [makeView([{ id: "other", members: [] }])] });
  assert.equal(expUnk.counts.live, 0);
  assert.equal(expUnk.mapTiles[0]?.statusText, "Landed");
});

test("round 6 M2 & UX: indexHistoryUnits matches full scan and Blocked/Paused inspector pieces show first goal clause", () => {
  const historyUnits = [
    { unit: "u-exact", workId: "w-exact", landedAt: NOW - 10_000, landedSha: "abc1234567890", inRunningVersion: true },
    { unit: "u-sha", landedAt: NOW - 20_000, landedSha: "99887766554433", inRunningVersion: true },
  ];
  const historyIndex = indexHistoryUnits(historyUnits);
  const shaRes = evaluateUnitTruth({
    pieceKey: "sha:9988776",
    matchedWorks: [],
    historyUnits,
    historyIndex,
    allMembers: [],
  });
  const shaFull = evaluateUnitTruth({
    pieceKey: "sha:9988776",
    matchedWorks: [],
    historyUnits,
    allMembers: [],
  });
  assert.deepEqual(shaRes, shaFull, "indexed lookup must match full-scan result");
  assert.equal(shaRes.state, "live");

  const status = makeStatus({
    laneBlocked: {
      [`${P}/core`]: [
        { id: "pzd-1", goal: "HELD until 0.5 publishes; scope and details in scratch", reason: "HOLD: wrap-up hold", feature: "Blocked Feature" },
      ],
    },
    work: [
      { workId: "blk-1", project: P, lane: "core", state: "cancelled", nextAction: "Wait for API contract" },
    ],
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "blk-1", feature: "Blocked Feature", builtAt: NOW - 10_000, landedAt: null, inRunningVersion: false },
      ],
    },
    laneFeatureUnits: {
      [`${P}/core`]: [
        { id: "pzd-1", status: "blocked", goal: "HELD until 0.5 publishes; scope and details in scratch", feature: "Blocked Feature" },
        { id: "blk-1", status: "done", codeState: "found", goal: "Wait for API contract; second clause ignored", feature: "Blocked Feature" },
        { id: "ok-1", status: "done", codeState: "found", inRunningVersion: true, goal: "Already live goal; ignore second line", feature: "Blocked Feature" },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  const tile = m.mapTiles.find(t => t.title === "Blocked Feature");
  assert.ok(tile);
  const pieces = m.inspectors[tile.key].pieces;
  const pzdPiece = pieces.find(p => p.key.includes("pzd-1"));
  assert.ok(pzdPiece);
  assert.equal(pzdPiece.displayState, "Paused");
  assert.equal(pzdPiece.displayGoal, "HELD until 0.5 publishes");
  const blkPiece = pieces.find(p => p.key.includes("blk-1"));
  assert.ok(blkPiece);
  assert.equal(blkPiece.displayState, "Blocked");
  assert.equal(blkPiece.displayGoal, "Wait for API contract");
  const okPiece = pieces.find(p => p.key.includes("ok-1"));
  assert.ok(okPiece);
  assert.equal(okPiece.displayGoal, null, "Live pieces must not show goal second line");
});

const FORBIDDEN_NEXT_LABELS = new Set([
  "landed",
  "live",
  "built",
  "ready",
  "checking",
  "review failed",
  "waiting for restart",
  "needs review",
]);

function isForbiddenNextStatus(statusText) {
  const s = String(statusText ?? "").trim().toLowerCase();
  if (!s) return false;
  if (FORBIDDEN_NEXT_LABELS.has(s)) return true;
  if (/^\d+\/\d+\s+ready$/.test(s)) return true;
  if (s.includes("review failed") || s.includes("waiting for restart")) return true;
  if (/^built,\s*not live$/.test(s)) return true;
  return false;
}

test("round 7 H1: counts follow tileState, never visual tone (Landed/Waiting/Needs review/Ready stay out of Next)", () => {
  const sha = "aaaa111122223333444455556666777788889999";
  const revPass = makeAgent("rn-r7pass", {
    status: "idle",
    provider: "gemini",
    updatedAt: new Date(NOW - 1_000).toISOString(),
    lastPromptAt: new Date(NOW - 1_000).toISOString(),
    labels: { role: "worker", profile: "Review", unit: "r7-ready", "vs.review-tip": sha, "vs.review-branch": "feat/r7-ready" },
    reviewVerdict: { verdict: "PASS", high: 0, medium: 0, low: 0, sha, kind: "code", validForStamp: true },
  });
  const revFail = makeAgent("rn-r7fail", {
    status: "idle",
    provider: "gemini",
    updatedAt: new Date(NOW - 1_000).toISOString(),
    labels: { role: "worker", profile: "Review", unit: "r7-fail", "vs.review-tip": "bbbb111122223333444455556666777788889999", "vs.review-branch": "feat/r7-fail" },
    reviewVerdict: { verdict: "FAIL", high: 1, medium: 0, low: 0, sha: "bbbb111122223333444455556666777788889999", kind: "code", validForStamp: true },
  });
  const status = makeStatus({
    laneNext: {
      [`${P}/core`]: [
        { id: "r7-todo", status: "todo", goal: "Brand new todo", feature: "R7 Next" },
      ],
    },
    laneFeatureUnits: {
      [`${P}/core`]: [
        { id: "r7-live", status: "done", codeState: "found", inRunningVersion: true, goal: "Live unit", feature: "R7 Live" },
        { id: "r7-landed", status: "done", codeState: "found", inRunningVersion: "unknown", goal: "Landed unit", feature: "R7 Landed" },
        { id: "r7-wait", status: "done", codeState: "found", inRunningVersion: false, goal: "Waiting restart unit", feature: "R7 Wait" },
        { id: "r7-nr", status: "done", codeState: "found", branch: "feat/r7-nr", goal: "Needs review unit", feature: "R7 Needs Review" },
        { id: "r7-ready", status: "done", codeState: "found", branch: "feat/r7-ready", goal: "Ready unit", feature: "R7 Ready" },
        { id: "r7-fail", status: "done", codeState: "found", branch: "feat/r7-fail", goal: "Failed review unit", feature: "R7 Fail" },
      ],
    },
    work: [
      { workId: "r7-live", project: P, lane: "core", state: "done", publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } },
      { workId: "r7-landed", project: P, lane: "core", state: "done", publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } },
      { workId: "r7-wait", project: P, lane: "core", state: "done", publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } },
      { workId: "r7-nr", project: P, lane: "core", state: "done", dispatch: { provider: "claude", branch: "feat/r7-nr", tip: "cccc111122223333444455556666777788889999" }, writerProvenance: [{ sha: "cccc111122223333444455556666777788889999" }] },
      { workId: "r7-ready", project: P, lane: "core", state: "done", dispatch: { provider: "claude", branch: "feat/r7-ready", tip: sha }, writerProvenance: [{ sha }] },
      { workId: "r7-fail", project: P, lane: "core", state: "done", dispatch: { provider: "claude", branch: "feat/r7-fail", tip: "bbbb111122223333444455556666777788889999" }, writerProvenance: [{ sha: "bbbb111122223333444455556666777788889999" }] },
    ],
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        { unit: "r7-live", feature: "R7 Live", landedAt: NOW - 5_000, inRunningVersion: true },
        { unit: "r7-landed", feature: "R7 Landed", landedAt: NOW - 5_000, inRunningVersion: "unknown" },
        { unit: "r7-wait", feature: "R7 Wait", landedAt: NOW - 5_000, inRunningVersion: false },
        { unit: "r7-nr", feature: "R7 Needs Review", builtAt: NOW - 5_000, landedAt: null, branch: "feat/r7-nr", writerTip: "cccc111122223333444455556666777788889999" },
        { unit: "r7-ready", feature: "R7 Ready", builtAt: NOW - 5_000, landedAt: null, branch: "feat/r7-ready", writerTip: sha },
        { unit: "r7-fail", feature: "R7 Fail", builtAt: NOW - 5_000, landedAt: null, branch: "feat/r7-fail", writerTip: "bbbb111122223333444455556666777788889999" },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(revPass, { agentType: "review" }), makeMember(revFail, { agentType: "review" })] }])] });
  const byTitle = new Map(m.mapTiles.map((t) => [t.title.toLowerCase(), t]));
  assert.equal(byTitle.get("r7 live")?.tileState, "live");
  assert.equal(byTitle.get("r7 landed")?.tileState, "landed");
  assert.equal(byTitle.get("r7 wait")?.tileState, "waiting-restart");
  assert.equal(byTitle.get("r7 needs review")?.tileState, "needs-review");
  assert.equal(byTitle.get("r7 ready")?.tileState, "ready");
  assert.equal(byTitle.get("r7 fail")?.tileState, "blocked");
  assert.equal(byTitle.get("r7 next")?.tileState, "next");
  assert.equal(m.counts.live, 1);
  assert.equal(m.counts.moving, 0);
  assert.equal(m.counts.blocked, 1);
  assert.equal(m.counts.needs, 0);
  assert.equal(m.counts.builtNotLive, 1);
  assert.equal(m.counts.next, 1);
});

const LIVE_DATA_DIR = path.join(os.homedir(), ".vibesquad", "scratch", "VibeSquad", "floor-refine", "live-data");
test("round 7 H1: captured live-data Next count excludes Landed, Live, Built, Ready, Checking, Review failed, and Waiting for restart", { skip: !fs.existsSync(LIVE_DATA_DIR) ? "captured live-data not present" : false }, () => {
  const teamsData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "teams.json"), "utf8"));
  const agentsData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "agents.json"), "utf8"));
  const promisesData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "promises.json"), "utf8"));
  const scheduler = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "scheduler.json"), "utf8"));
  const now = Date.parse("2026-12-27T04:25:00Z");
  const team = teamsData.teams.find((t) => t.id === "vibesquad");
  const byLane = new Map();
  for (const a of agentsData.agents) {
    const lane = a.labels?.lane ?? "_";
    if (!byLane.has(lane)) byLane.set(lane, []);
    byLane.get(lane).push({ agent: a, kind: a.labels?.role === "lead" ? "lead" : "worker", agentType: a.labels?.profile ?? null, attention: null });
  }
  const views = [{ team, lanes: (team.lanes ?? []).map((l) => ({ lane: l, members: byLane.get(l.id) ?? [] })) }];
  const timing = buildFeatureTimelineTiming({ status: scheduler, projectId: "vibesquad", pending: [], views, now, history: scheduler.history ?? null });
  const m = buildFloorModel({ timing, groupsExtra: { status: scheduler, projectId: "vibesquad", views, history: scheduler.history ?? null }, status: scheduler, projectId: "vibesquad", views, promises: promisesData.promises ?? [], now, disconnected: false, lastSyncedMs: now - 2000 });

  assert.equal(m.counts.next, 18);
  assert.equal(m.counts.live, 54);
  assert.equal(m.counts.moving, 0);
  assert.equal(m.counts.blocked, 10);
  assert.equal(m.counts.needs, 0);
  assert.equal(m.counts.builtNotLive, 0);
  const nextTiles = m.mapTiles.filter((t) => t.tileState === "next");
  assert.equal(nextTiles.length, m.counts.next);
  for (const t of nextTiles) {
    assert.equal(isForbiddenNextStatus(t.statusText), false, `Tile "${t.title}" with status "${t.statusText}" must not be counted in Next`);
  }
  assert.equal(m.mapTiles.find((t) => t.title === "Calm Restarts S5")?.tileState, "landed");
  assert.equal(m.mapTiles.find((t) => t.title === "Storybook works from an Obsidian vault")?.tileState, "landed");
  // Every header count matches tileState directly, not visual tone.
  assert.equal(m.counts.live, m.mapTiles.filter((t) => t.tileState === "live").length);
  assert.equal(m.counts.moving, m.mapTiles.filter((t) => t.tileState === "moving").length);
  assert.equal(m.counts.blocked, m.mapTiles.filter((t) => t.tileState === "blocked").length);
  assert.equal(m.counts.needs, m.mapTiles.filter((t) => t.tileState === "needs").length);
  assert.equal(m.counts.builtNotLive, m.mapTiles.filter((t) => t.tileState === "ready").length);
});

test("round 7 M1: scanReviewVerdict uses canonical multi-message turn parsing and returns null when slice misses turn start", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "floor-r7-m1-"));
  const tip = "deadbeef1234567890abcdef1234567890abcdef";
  const agent = {
    id: "rn-r7m1",
    title: "Review - Gemini",
    labels: { role: "worker", profile: "Review", "vs.review-tip": tip, "vs.review-branch": "feat/r7-m1" },
  };
  const writeLog = (name, events) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return file;
  };
  try {
    // Same turn: FAIL, tool call, then PASS for the same commit -> canonical parser says FAIL.
    const multiMsgFile = writeLog("multi-msg.jsonl", [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "output", text: `FAIL 1/0/0 ${tip}\nH1 real bug`, ts: NOW - 40_000 },
      { seq: 4, type: "tool", phase: "call", id: "t1", name: "read_file", ts: NOW - 35_000 },
      { seq: 5, type: "tool", phase: "result", id: "t1", status: "completed", ts: NOW - 30_000 },
      { seq: 6, type: "output", text: `PASS 0/0/0 ${tip}\nFollow-up note`, ts: NOW - 20_000 },
      { seq: 7, type: "turn_done", ts: NOW - 10_000 },
      { seq: 8, type: "status", status: "idle", ts: NOW - 9_000 },
    ]);
    const canonical = reviewVerdict(`FAIL 1/0/0 ${tip}\nH1 real bug\nPASS 0/0/0 ${tip}\nFollow-up note`);
    const scanned = scanReviewVerdict(multiMsgFile, agent);
    assert.ok(scanned);
    assert.equal(scanned.verdict, canonical.verdict);
    assert.equal(scanned.verdict, "FAIL");
    assert.equal(scanned.high, 1);
    assert.equal(scanned.validForStamp, true);

    // Earlier turn FAIL, new turn PASS -> only latest turn counts (PASS).
    const twoTurnsFile = writeLog("two-turns.jsonl", [
      { seq: 1, type: "created", ts: NOW - 90_000 },
      { seq: 2, type: "input", text: `Review old`, ts: NOW - 80_000 },
      { seq: 3, type: "output", text: `FAIL 1/0/0 ${tip}`, ts: NOW - 70_000 },
      { seq: 4, type: "turn_done", ts: NOW - 60_000 },
      { seq: 5, type: "status", status: "idle", ts: NOW - 59_000 },
      { seq: 6, type: "input", text: `Re-review ${tip}`, ts: NOW - 50_000 },
      { seq: 7, type: "output", text: `Note before tool`, ts: NOW - 40_000 },
      { seq: 8, type: "tool", phase: "call", id: "t2", name: "run_command", ts: NOW - 35_000 },
      { seq: 9, type: "tool", phase: "result", id: "t2", status: "completed", ts: NOW - 30_000 },
      { seq: 10, type: "output", text: `PASS 0/0/0 ${tip}`, ts: NOW - 20_000 },
      { seq: 11, type: "turn_done", ts: NOW - 10_000 },
      { seq: 12, type: "status", status: "idle", ts: NOW - 9_000 },
    ]);
    const twoTurnRes = scanReviewVerdict(twoTurnsFile, agent);
    assert.ok(twoTurnRes);
    assert.equal(twoTurnRes.verdict, "PASS");
    assert.equal(twoTurnRes.validForStamp, true);

    // Bounded slice does not reach turn start -> returns null instead of guessing PASS.
    const truncatedFile = writeLog("truncated.jsonl", [
      { seq: 1, type: "created", ts: NOW - 90_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 80_000 },
      { seq: 3, type: "output", text: `FAIL 1/0/0 ${tip}`, ts: NOW - 70_000 },
      { seq: 4, type: "tool", phase: "call", id: "t3", name: "read_file", input: "x".repeat(4000), ts: NOW - 60_000 },
      { seq: 5, type: "tool", phase: "result", id: "t3", status: "completed", ts: NOW - 50_000 },
      { seq: 6, type: "output", text: `PASS 0/0/0 ${tip}`, ts: NOW - 20_000 },
      { seq: 7, type: "turn_done", ts: NOW - 10_000 },
    ]);
    assert.equal(scanReviewVerdict(truncatedFile, agent, { maxBytes: 1024 }), null);

    // Latest turn has no output -> returns null (never leaks older turn's verdict).
    const emptyLatestFile = writeLog("empty-latest.jsonl", [
      { seq: 1, type: "created", ts: NOW - 90_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 80_000 },
      { seq: 3, type: "output", text: `PASS 0/0/0 ${tip}`, ts: NOW - 70_000 },
      { seq: 4, type: "turn_done", ts: NOW - 60_000 },
      { seq: 5, type: "input", text: "Ping", ts: NOW - 20_000 },
      { seq: 6, type: "turn_done", ts: NOW - 10_000 },
    ]);
    assert.equal(scanReviewVerdict(emptyLatestFile, agent), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("round 7 L1: GET /__vibesquad/runner/agents/:id decorates the agent via backend.overlay", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "floor-r7-l1-"));
  const agentsDir = path.join(tmpDir, "agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const tip = "feedface1234567890abcdef1234567890abcdef";
  const agentId = "rn-r7l1";
  fs.writeFileSync(
    path.join(agentsDir, `${agentId}.jsonl`),
    [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "output", text: `FAIL 1/0/0 ${tip}\nH1 bug`, ts: NOW - 40_000 },
      { seq: 4, type: "tool", phase: "call", id: "t1", name: "read_file", ts: NOW - 35_000 },
      { seq: 5, type: "tool", phase: "result", id: "t1", status: "completed", ts: NOW - 30_000 },
      { seq: 6, type: "output", text: `PASS 0/0/0 ${tip}`, ts: NOW - 20_000 },
      { seq: 7, type: "turn_done", ts: NOW - 10_000 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n",
  );
  const rawRec = {
    id: agentId,
    status: "idle",
    provider: "gemini",
    meta: {
      title: "Review - Gemini",
      labels: { role: "worker", profile: "Review", "vs.review-tip": tip, "vs.review-branch": "feat/r7-l1" },
    },
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 10_000).toISOString(),
    turns: 1,
  };
  const backend = new RunnerBackend({
    client: {
      home: tmpDir,
      request: async () => rawRec,
    },
    buildPrefix: () => "",
    hooks: false,
  });
  try {
    let sent;
    await handleRunnerApi(
      { url: `/__vibesquad/runner/agents/${agentId}`, method: "GET" },
      {},
      { readBody: async () => ({}), sendJson: (_r, code, json) => { sent = { code, json }; }, backend },
    );
    assert.equal(sent?.code, 200);
    assert.equal(sent?.json?.agent?.reviewVerdict?.verdict, "FAIL");
    assert.equal(sent?.json?.agent?.reviewVerdict?.high, 1);
    assert.equal(sent?.json?.agent?.reviewVerdict?.validForStamp, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("round 7 backlog counts: 176-piece row with 73 done shows counts, omits raw tool name, and uses proportional fill (<=12 keeps Step N/M)", () => {
  const mkBacklog = (feature, promiseId, total, doneCount, toolName) => {
    const workItems = [];
    for (let i = 0; i < total; i++) {
      const id = `${promiseId}-p-${String(i).padStart(3, "0")}`;
      workItems.push({
        workId: id,
        project: P,
        lane: "core",
        promiseRef: promiseId,
        state: i < doneCount ? "done" : i === doneCount ? "active" : "queued",
        nextAction: `Part ${i + 1}`,
        ...(i === doneCount
          ? { dispatch: { attempts: [{ agentId: `${promiseId}-worker`, ts: new Date(NOW - 60_000).toISOString() }] } }
          : {}),
        ...(i < doneCount ? { publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } } : {}),
      });
    }
    const activeWorker = makeAgent(`${promiseId}-worker`, {
      status: "running",
      activeTurn: { turnId: "t1", startedAt: new Date(NOW - 60_000).toISOString() },
      openToolName: toolName,
      openToolSince: NOW - 10_000,
      labels: { role: "worker", lane: "core", team: P, unit: `${promiseId}-p-${String(doneCount).padStart(3, "0")}` },
    });
    const status = makeStatus({
      promises: [
        {
          proposalId: promiseId,
          project: P,
          lane: "core",
          title: feature,
          state: "in-progress",
          workIds: workItems.map((w) => w.workId),
        },
      ],
      work: workItems,
      history: {
        generatedAt: NOW,
        runningVersionState: "checked",
        units: workItems.slice(0, doneCount).map((w) => ({
          unit: w.workId,
          landedAt: NOW - 5_000,
          inRunningVersion: true,
        })),
      },
    });
    return build({ status, views: [makeView([{ id: "core", members: [makeMember(activeWorker)] }])] });
  };

  // 176 pieces, 73 done, raw tool name "execute"
  const big = mkBacklog("Huge Backlog", "prom-176", 176, 73, "execute");
  const bigTile = big.mapTiles.find((t) => t.title === "Huge Backlog");
  assert.ok(bigTile, "176-piece tile must exist");
  assert.equal(bigTile.pieceCount, 176);
  assert.equal(bigTile.builtCount, 73);
  assert.equal(bigTile.stepRatio, "73 done · 103 left");
  assert.equal(bigTile.statusText, "73 done · 103 left");
  assert.doesNotMatch(bigTile.stepText ?? "", /\bexecute\b/i);
  const bigCard = big.moving.find((c) => c.workIds.includes("prom-176-p-073"));
  assert.ok(bigCard, `176-piece moving card must exist; got ${JSON.stringify(big.moving.map((c) => c.title))}`);
  assert.equal(bigCard.stepText, "73 done · 103 left");
  assert.doesNotMatch(bigCard.stepText ?? "", /Step \d+\/\d+/);
  assert.doesNotMatch(bigCard.stepText ?? "", /\bexecute\b/i);
  assert.ok(bigCard.chunks.length <= 3, `expected proportional fill (<=3 chunks), got ${bigCard.chunks.length}`);
  assert.equal(bigCard.chunks.reduce((sum, ch) => sum + (ch.weight ?? 1), 0), 176);
  const doneChunk = bigCard.chunks.find((ch) => ch.state === "done");
  assert.equal(doneChunk?.weight, 73);
  const bigInspChunks = big.inspectors[bigTile.key]?.chunks ?? [];
  assert.ok(bigInspChunks.length <= 3, `tile inspector must not draw 176 slivers, got ${bigInspChunks.length}`);
  assert.equal(bigInspChunks.reduce((sum, ch) => sum + (ch.weight ?? 1), 0), 176);

  // 12 pieces, 5 done, plain activity wording "Running tests" -> uses "5 done · 7 left" and plain activity
  const small = mkBacklog("Small Track", "prom-12", 12, 5, "Running tests");
  const smallTile = small.mapTiles.find((t) => t.title === "Small Track");
  assert.ok(smallTile, "12-piece tile must exist");
  assert.equal(smallTile.stepRatio, "5 done · 7 left");
  assert.equal(smallTile.statusText, "5 done · 7 left");
  const smallCard = small.moving.find((c) => c.workIds.includes("prom-12-p-005"));
  assert.ok(smallCard, `12-piece moving card must exist; got ${JSON.stringify(small.moving.map((c) => c.title))}`);
  assert.equal(smallCard.stepText, "5 done · 7 left · Running tests");
  assert.equal(smallCard.chunks.length, 12, "12-piece row keeps individual chunks");
});

test("round 7 dismiss & PROMISE_UNAUTHORIZED: dismiss persists, returns on changed reason/attempt, restores, never on real asks, plain wording, own pieces only", () => {
  resetAttentionLocal();
  try {
    const askAgent = makeAgent("u-real-ask", {
      status: "idle",
      requiresAttention: true,
      attentionReason: "permission",
      labels: { role: "worker", lane: "core", team: P, unit: "u-ask", feature: "Real Ask Feature" },
    });
    const baseStatus = makeStatus({
      work: [
        {
          workId: "wrk-unauth",
          project: P,
          lane: "core",
          state: "parked",
          nextAction: "Feature-based Timeline",
          blockReason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet",
          checkpoints: [{ ts: new Date(NOW - 10_000).toISOString(), summary: "wave unit needs-owner PROMISE_UNAUTHORIZED" }],
          dispatch: {
            status: "needs-owner",
            reason: "PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet",
            attempts: [{ ts: new Date(NOW - 10_000).toISOString(), profile: "implement", outcome: "failed" }],
          },
        },
        {
          workId: "wrk-other-lane",
          project: P,
          lane: "ops",
          state: "parked",
          nextAction: "Model-Agnostic Ops on hold",
          blockReason: "HOLD: waiting",
          dispatch: { status: "held", reason: "HOLD: waiting" },
        },
        {
          workId: "wrk-todo",
          project: P,
          lane: "core",
          state: "queued",
          nextAction: "Unstarted piece",
        },
      ],
      laneNext: {
        [`${P}/core`]: [
          { id: "wrk-todo", status: "todo", goal: "Unstarted piece", feature: "Plain Feature" },
        ],
      },
    });
    const views = [makeView([{ id: "core", members: [makeMember(askAgent, { attention: { tone: "permission", reason: "permission" } })] }])];

    // 1. Initial wording: PROMISE_UNAUTHORIZED with no open ask says Stopped / Never started, omits raw checkpoint line, omits unrelated unmapped rows.
    const m0 = build({ status: baseStatus, views });
    const unauth = m0.unblock.find((u) => u.title === "Feature-based Timeline");
    assert.ok(unauth, "PROMISE_UNAUTHORIZED row must appear in Unblock first");
    assert.equal(unauth.tag, "STOPPED");
    assert.equal(unauth.reason, "Never started: its plan was not approved");
    assert.ok(unauth.dismissId && unauth.dismissSignature, "stopped row must be dismissible");
    const unauthInsp = m0.inspectors[unauth.key];
    assert.equal(unauthInsp.badge, "Stopped");
    assert.equal(unauthInsp.lastLine, null, "raw 'wave unit needs-owner PROMISE_UNAUTHORIZED' must not show as lastLine");
    assert.ok(unauthInsp.pieces.every((p) => !p.displayTitle.includes("Model-Agnostic Ops")), "unrelated unmapped rows must not leak into feature inspector");

    // 2. Real open ask has NO Dismiss button metadata.
    const realAsk = m0.unblock.find((u) => u.kind === "needs-you");
    assert.ok(realAsk, "real owner ask must appear in Unblock first");
    assert.equal(realAsk.dismissId ?? null, null, "real owner ask must not be dismissible");
    assert.equal(m0.inspectors[realAsk.key]?.dismissId ?? null, null);

    // 3. notStarted renders as plain "Not started"
    const plainTile = m0.mapTiles.find((t) => t.title === "Plain Feature");
    assert.ok(plainTile);
    const plainPiece = m0.inspectors[plainTile.key]?.pieces?.[0];
    assert.equal(plainPiece?.displayState, "Not started");

    // 4. Dismiss persists via attentionLocal snapshot/reload, ignores elapsed time ticking, hides from unblock/top strip, softens map tile.
    dismissLocal(unauth.dismissId, unauth.dismissSignature);
    const saved = JSON.stringify(snapshotAttentionLocal(NOW));
    resetAttentionLocal();
    loadAttentionLocal(saved, NOW + 3600_000);
    const mHidden = build({ status: baseStatus, views, now: NOW + 3600_000, isHidden: isLocallyHidden });
    assert.equal(mHidden.unblock.some((u) => u.key === unauth.key), false, "dismissed row must leave Unblock first even after time ticks");
    assert.equal(mHidden.dismissedUnblock.length, 1);
    assert.doesNotMatch(mHidden.tickerText, /Feature-based Timeline/);

    // 5. Same event reworded STAYS dismissed (round 9 M1: dismissal tracks event identity, never wording).
    const changedReasonStatus = {
      ...baseStatus,
      work: baseStatus.work.map((w) =>
        w.workId === "wrk-unauth"
          ? {
              ...w,
              blockReason: "DISPATCH_STALE",
              dispatch: { ...w.dispatch, reason: "DISPATCH_STALE" },
            }
          : w,
      ),
    };
    const mChanged = build({ status: changedReasonStatus, views, isHidden: isLocallyHidden });
    assert.equal(mChanged.unblock.some((u) => u.title === "Feature-based Timeline"), false, "rewording the same event must stay dismissed");
    assert.equal(mChanged.dismissedUnblock.length, 1);

    // 6. New attempt brings the row back even with the same reason.
    const newAttemptStatus = {
      ...baseStatus,
      work: baseStatus.work.map((w) =>
        w.workId === "wrk-unauth"
          ? {
              ...w,
              dispatch: {
                ...w.dispatch,
                attempts: [
                  ...w.dispatch.attempts,
                  { ts: new Date(NOW + 5_000).toISOString(), profile: "implement", outcome: "failed" },
                ],
              },
            }
          : w,
      ),
    };
    const mRetry = build({ status: newAttemptStatus, views, isHidden: isLocallyHidden });
    assert.ok(mRetry.unblock.some((u) => u.title === "Feature-based Timeline"), "new attempt must resurface dismissed row");

    // 7. Restore brings back the original dismissed row.
    undismissLocal([unauth.dismissId]);
    const mRestored = build({ status: baseStatus, views, isHidden: isLocallyHidden });
    assert.ok(mRestored.unblock.some((u) => u.key === unauth.key), "restore must return dismissed row");
    assert.equal(mRestored.dismissedUnblock.length, 0);
  } finally {
    resetAttentionLocal();
  }
});

test("round 7 live-data check: Feature-based Timeline says Stopped, hides raw checkpoint line, and shows only its own piece", { skip: !fs.existsSync(LIVE_DATA_DIR) ? "captured live-data not present" : false }, () => {
  const teamsData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "teams.json"), "utf8"));
  const agentsData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "agents.json"), "utf8"));
  const promisesData = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "promises.json"), "utf8"));
  const scheduler = JSON.parse(fs.readFileSync(path.join(LIVE_DATA_DIR, "scheduler.json"), "utf8"));
  const now = Date.parse("2026-12-27T04:25:00Z");
  const team = teamsData.teams.find((t) => t.id === "vibesquad");
  const byLane = new Map();
  for (const a of agentsData.agents) {
    const lane = a.labels?.lane ?? "_";
    if (!byLane.has(lane)) byLane.set(lane, []);
    byLane.get(lane).push({ agent: a, kind: a.labels?.role === "lead" ? "lead" : "worker", agentType: a.labels?.profile ?? null, attention: null });
  }
  const views = [{ team, lanes: (team.lanes ?? []).map((l) => ({ lane: l, members: byLane.get(l.id) ?? [] })) }];
  const timing = buildFeatureTimelineTiming({ status: scheduler, projectId: "vibesquad", pending: [], views, now, history: scheduler.history ?? null });
  const m = buildFloorModel({ timing, groupsExtra: { status: scheduler, projectId: "vibesquad", views, history: scheduler.history ?? null }, status: scheduler, projectId: "vibesquad", views, promises: promisesData.promises ?? [], now, disconnected: false, lastSyncedMs: now - 2000 });
  const ub = m.unblock.find((u) => u.title === "Feature-based Timeline");
  assert.ok(ub);
  assert.equal(ub.tag, "STOPPED");
  assert.equal(ub.reason, "Never started: its plan was not approved");
  assert.ok(ub.dismissId && ub.dismissSignature);
  const insp = m.inspectors[ub.key];
  assert.equal(insp.badge, "Stopped");
  assert.doesNotMatch(insp.lastLine ?? "", /PROMISE_UNAUTHORIZED|wave unit needs-owner/i);
  assert.equal(insp.pieces.length, 1, `expected only its own 1 piece, got ${insp.pieces.length}`);
});

test("round 8: N done · N left at every size, last-active labels on cards, and plain failure reasons (never invented)", () => {
  const errAgent = (id, feat, msg, minsAgo) => makeAgent(`ag-${id}`, {
    status: "error",
    lastError: msg,
    updatedAt: new Date(NOW - minsAgo * 60_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, job: feat, unit: id, feature: feat },
  });
  const activeFast = makeAgent("ag-fast", {
    status: "running",
    activeTurn: { turnId: "t-fast", startedAt: new Date(NOW - 552 * 60_000).toISOString() },
    lastActivityAt: new Date(NOW - 12_000).toISOString(),
    updatedAt: new Date(NOW - 12_000).toISOString(),
    openToolName: "execute",
    labels: { role: "worker", lane: "core", team: P, job: "Wire the dock lamp timer", unit: "small-0", feature: "Harbor Lights" },
  });
  const activeIdle = makeAgent("ag-4m", {
    status: "running",
    activeTurn: { turnId: "t-4m", startedAt: new Date(NOW - 566 * 60_000).toISOString() },
    lastActivityAt: new Date(NOW - 4 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 4 * 60_000).toISOString(),
    openToolName: "execute",
    labels: { role: "worker", lane: "core", team: P, job: "Port the tide tables", unit: "big-0", feature: "Full Harbor Rewrite" },
  });
  const askAgent = makeAgent("ag-ask", {
    status: "idle",
    requiresAttention: true,
    attentionReason: "permission",
    updatedAt: new Date(NOW - 4 * 60_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, "needs-you": "pick", "needs-you-reason": "Pick the harbor toll rule", feature: "Harbor Toll" },
  });
  const status = makeStatus({
    work: [
      { workId: "small-0", project: P, lane: "core", state: "active", nextAction: "Wire the dock lamp timer", dispatch: { attempts: [{ agentId: "ag-fast", ts: new Date(NOW - 552 * 60_000).toISOString() }] } },
      { workId: "big-0", project: P, lane: "core", state: "active", nextAction: "Port the tide tables", dispatch: { attempts: [{ agentId: "ag-4m", ts: new Date(NOW - 566 * 60_000).toISOString() }] } },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "small-0", status: "running", goal: "Wire the dock lamp timer", feature: "Harbor Lights" },
        { id: "small-1", status: "todo", goal: "Harbor Lights piece 2", feature: "Harbor Lights" },
        { id: "small-2", status: "todo", goal: "Harbor Lights piece 3", feature: "Harbor Lights" },
        { id: "big-0", status: "running", goal: "Port the tide tables", feature: "Full Harbor Rewrite" },
        ...Array.from({ length: 175 }, (_, i) => ({ id: `big-${i + 1}`, status: "todo", goal: `Full Harbor Rewrite piece ${i + 2}`, feature: "Full Harbor Rewrite" })),
      ],
    },
  });
  const views = [
    makeView([{
      id: "core",
      members: [
        makeMember(activeFast),
        makeMember(activeIdle),
        makeMember(askAgent, { attention: { tone: "permission", reason: "Pick the harbor toll rule" } }),
        makeMember(errAgent("winch", "Anchor Winch", "Anchor winch solver exited with code 1", 3), { attention: { tone: "error", reason: "Anchor winch solver exited with code 1" } }),
        makeMember(errAgent("usage", "Chart Export", "Rate limit exceeded (429)", 5), { attention: { tone: "error", reason: "Rate limit exceeded (429)" } }),
        makeMember(errAgent("tout", "Buoy Sync", "export timed out", 6), { attention: { tone: "error", reason: "export timed out" } }),
        makeMember(errAgent("perm", "Flare Cap", "permission denied: bash", 7), { attention: { tone: "error", reason: "permission denied: bash" } }),
        makeMember(errAgent("plain", "Cargo Chute", "latch check failed twice", 8), { attention: { tone: "error", reason: "latch check failed twice" } }),
        makeMember(errAgent("kill", "Signal Rig", "Process exited (signal SIGKILL)", 9), { attention: { tone: "error", reason: "Process exited (signal SIGKILL)" } }),
        makeMember(errAgent("noreason", "Mystery Rig", "", 10), { attention: { tone: "error", reason: "" } }),
      ],
    }]),
  ];
  const m = build({ status, views });

  // 1. Progress wording: "N done · N left" at every size, never "Step N/M"
  const smallTile = m.mapTiles.find((t) => t.title === "Harbor Lights");
  const bigTile = m.mapTiles.find((t) => t.title === "Full Harbor Rewrite");
  assert.ok(smallTile && bigTile);
  assert.equal(smallTile.stepRatio, "0 done · 3 left");
  assert.equal(smallTile.statusText, "0 done · 3 left");
  assert.equal(m.inspectors[smallTile.key]?.stepRatio, "0 done · 3 left");
  assert.equal(bigTile.stepRatio, "0 done · 176 left");
  assert.equal(bigTile.statusText, "0 done · 176 left");
  assert.equal(m.inspectors[bigTile.key]?.stepRatio, "0 done · 176 left");
  for (const t of m.mapTiles) {
    assert.doesNotMatch(`${t.stepRatio ?? ""} ${t.statusText} ${t.stepText ?? ""}`, /\bStep\s+\d+\/\d+\b/);
  }

  // 2. Last active wording on cards; total age / turn age preserved for Inspect
  assert.equal(formatLastActiveLabel(NOW - 12_000, NOW, false), "active now");
  assert.equal(formatLastActiveLabel(NOW - 4 * 60_000, NOW, false), "last active 4 min ago");
  assert.equal(formatLastActiveLabel(NOW - 12_000, NOW, true), "last active < 1 min ago");
  assert.equal(formatLastActiveLabel(null, NOW, false), null);
  const fastCard = m.moving.find((c) => c.title.includes("Wire the dock lamp timer"));
  const fourMinCard = m.moving.find((c) => c.title.includes("Port the tide tables"));
  assert.ok(fastCard && fourMinCard);
  assert.equal(fastCard.lastActiveText, "active now");
  assert.equal(fourMinCard.lastActiveText, "last active 4 min ago");
  assert.ok(fastCard.turnElapsedText, "turn age kept for Inspect");
  assert.ok(fastCard.elapsedText, "total age kept for Inspect");

  // 4. Plain failure reasons on row, map tile, and Inspect; never invent a reason
  const expectFail = (feat, expectedReason) => {
    const ub = m.unblock.find((u) => u.title === feat);
    assert.ok(ub, `missing unblock row for ${feat}`);
    assert.equal(ub.kind, "failed", `${feat} must be failed`);
    assert.equal(ub.reason, expectedReason, `${feat} row reason`);
    assert.equal(m.inspectors[ub.key]?.reason, expectedReason, `${feat} inspector reason`);
    const tile = m.mapTiles.find((t) => t.title === feat);
    assert.equal(tile?.stepText, expectedReason, `${feat} tile reason`);
    assert.equal(m.inspectors[tile.key]?.reason, expectedReason, `${feat} tile inspector reason`);
  };
  expectFail("Anchor Winch", "Anchor winch solver exited with code 1");
  expectFail("Chart Export", "Rate limit exceeded (429)");
  expectFail("Buoy Sync", "Export timed out");
  expectFail("Flare Cap", "Permission denied: bash");
  expectFail("Cargo Chute", "Latch check failed twice");
  expectFail("Signal Rig", "Process exited (signal SIGKILL)");
  expectFail("Mystery Rig", "Stopped with an error");

  // Keep: real owner ask can never be dismissed
  const askUb = m.unblock.find((u) => u.kind === "needs-you");
  assert.ok(askUb, `expected needs-you unblock item; got ${JSON.stringify(m.unblock.map((u) => [u.kind, u.title]))}`);
  assert.equal(askUb.kind, "needs-you");
  assert.equal(askUb.dismissId ?? null, null);
});

test("round 8 code review H1: truncated >1MB review turn never falls back to trailing PASS or Ready", () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-r8-h1-"));
  try {
    const tip = "abc1234deadbeef";
    const revAgent = makeAgent("rev-trunc", {
      status: "idle",
      agentType: "review",
      updatedAt: new Date(NOW - 60_000).toISOString(),
      lastMessage: `PASS 0/0/0 ${tip}`,
      labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-h1", branch: "feat/u-h1", "vs.review-tip": tip, feature: "Truncated Review" },
    });
    const logDir = path.join(tmpDir, "agents");
    fs.mkdirSync(logDir, { recursive: true });
    const logPath = path.join(logDir, "rev-trunc.jsonl");
    const pad = "x".repeat(1200 * 1024);
    const lines = [
      JSON.stringify({ type: "input", ts: new Date(NOW - 120_000).toISOString(), text: "Review tip" }),
      JSON.stringify({ type: "output", ts: new Date(NOW - 110_000).toISOString(), text: `FAIL 1/0/0 ${tip}` }),
      JSON.stringify({ type: "tool", ts: new Date(NOW - 100_000).toISOString(), name: "execute", output: pad }),
      JSON.stringify({ type: "output", ts: new Date(NOW - 60_000).toISOString(), text: `PASS 0/0/0 ${tip}` }),
      JSON.stringify({ type: "turn_done", ts: new Date(NOW - 59_000).toISOString() }),
    ];
    fs.writeFileSync(logPath, lines.join("\n") + "\n", "utf8");

    const backend = new RunnerBackend({ client: { home: tmpDir }, buildPrefix: () => "" });
    backend.live.known.set("rev-trunc", revAgent);
    const decorated = backend._withReviewVerdict(revAgent);
    assert.equal(decorated.reviewVerdict ?? null, null, "truncated turn must not emit a verdict");
    assert.equal(decorated.reviewVerdictTruncated, true, "truncated turn must mark reviewVerdictTruncated");

    const status = makeStatus({
      work: [{
        workId: "u-h1",
        project: P,
        lane: "core",
        state: "done",
        nextAction: "Truncated Review",
        publish: { state: "unpublished", sha: tip },
        dispatch: { branch: "feat/u-h1", attempts: [{ agentId: "w-h1", profile: "implement", ts: new Date(NOW - 200_000).toISOString() }] },
      }],
      laneNext: { [`${P}/core`]: [{ id: "u-h1", status: "done", branch: "feat/u-h1", goal: "Truncated Review", feature: "Truncated Review" }] },
    });
    const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(decorated, { agentType: "review" })] }])] });
    assert.equal(m.readyStrip.some((r) => r.title.includes("Truncated Review")), false, "truncated review must never appear in Ready");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("round 8 code review M2/M3/M4/M5/L2/L3: raw dismiss detail, sibling failure, row-only Inspect, shared done/left count, tool prefix filter, real numbered list", () => {
  resetAttentionLocal();
  try {
    // M2: DISPATCH_STALE detail change within the same attempt must resurface a dismissed row.
    const mkStale = (detail) => makeStatus({
      work: [{
        workId: "w-m2",
        project: P,
        lane: "core",
        state: "blocked",
        nextAction: "Stale Unit",
        blockReason: `DISPATCH_STALE · ${detail}`,
        dispatch: { status: "blocked", reason: `DISPATCH_STALE · ${detail}`, attempts: [{ ts: new Date(NOW - 30_000).toISOString(), profile: "implement", outcome: "failed" }] },
      }],
      laneNext: { [`${P}/core`]: [{ id: "w-m2", status: "blocked", goal: "Stale Unit", feature: "Stale Feature" }] },
    });
    const m2a = build({ status: mkStale("branch was replaced"), views: [makeView([{ id: "core", members: [] }])] });
    const ub2a = m2a.unblock.find((u) => u.title === "Stale Unit");
    assert.ok(ub2a?.dismissId && ub2a?.dismissSignature);
    dismissLocal(ub2a.dismissId, ub2a.dismissSignature);
    const m2b = build({ status: mkStale("dependency was cancelled"), views: [makeView([{ id: "core", members: [] }])], isHidden: isLocallyHidden });
    assert.equal(m2b.unblock.some((u) => u.title === "Stale Unit"), false, "reworded same DISPATCH_STALE event stays dismissed (R9 M1)");
    resetAttentionLocal();

    // M3 & M4: shared named feature with stalled Alpha and failed Beta.
    const alphaWorker = makeAgent("ag-alpha", {
      status: "running",
      lastActivityAt: new Date(NOW - 60 * 60_000).toISOString(),
      updatedAt: new Date(NOW - 60 * 60_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, job: "Alpha piece", unit: "alpha-u", feature: "Shared Feature" },
    });
    const betaWorker = makeAgent("ag-beta", {
      status: "error",
      lastError: "Alpha sibling boom exited with code 1",
      updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, job: "Beta piece", unit: "beta-u", feature: "Shared Feature" },
    });
    const m3Status = makeStatus({
      work: [
        { workId: "alpha-u", project: P, lane: "core", state: "active", nextAction: "Alpha piece", dispatch: { attempts: [{ agentId: "ag-alpha", ts: new Date(NOW - 60 * 60_000).toISOString() }] } },
        { workId: "beta-u", project: P, lane: "core", state: "blocked", nextAction: "Beta piece", blockReason: "WORKTREE_CREATE_FAILED", dispatch: { attempts: [{ agentId: "ag-beta", ts: new Date(NOW - 5 * 60_000).toISOString(), outcome: "failed" }] } },
      ],
      laneNext: {
        [`${P}/core`]: [
          { id: "alpha-u", status: "running", goal: "Alpha piece", feature: "Shared Feature" },
          { id: "beta-u", status: "blocked", goal: "Beta piece", feature: "Shared Feature" },
        ],
      },
    });
    const m3Views = [makeView([{ id: "core", members: [makeMember(alphaWorker), makeMember(betaWorker, { attention: { tone: "error", reason: "Alpha sibling boom exited with code 1" } })] }])];
    const m3a = build({ status: m3Status, views: m3Views });
    const alphaUb = m3a.unblock.find((u) => u.title === "Alpha piece");
    const betaUb = m3a.unblock.find((u) => u.title === "Beta piece");
    assert.ok(alphaUb && betaUb, "both Alpha and Beta must appear in Unblock");
    // M4: Inspecting Beta shows ONLY Beta's piece, never sibling Alpha.
    assert.equal(m3a.inspectors[betaUb.key]?.pieces.length, 1, "M4: Beta Inspect must list only Beta's piece");
    assert.equal(m3a.inspectors[alphaUb.key]?.pieces.length, 1, "M4: Alpha Inspect must list only Alpha's piece");
    // M3: Dismissing Alpha stall must NOT conceal failed Beta on the Map tile.
    dismissLocal(alphaUb.dismissId, alphaUb.dismissSignature);
    const m3b = build({ status: m3Status, views: m3Views, isHidden: isLocallyHidden });
    const sharedTile = m3b.mapTiles.find((t) => t.title === "Shared Feature");
    assert.equal(sharedTile?.tileState, "blocked", "M3: dismissing stalled sibling must keep tile blocked when Beta is still failed");
    assert.equal(sharedTile?.statusText, "Failed");
    resetAttentionLocal();

    // M5, L2, L3: 14-piece row with 5 live, 1 skipped (doneNoCode via laneNext codeState="missing"), 1 active (raw tool "execute: npm run typecheck"), 7 unfinished.
    const workItems = [];
    const laneNextItems = [];
    const historyUnits = [];
    for (let i = 0; i < 14; i++) {
      const id = `m5-${String(i).padStart(2, "0")}`;
      const isLive = i < 5;
      const isSkipped = i === 5;
      const isActive = i === 6;
      const isBlocked = i === 7;
      if (isSkipped) {
        laneNextItems.push({ id, status: "done", codeState: "missing", goal: `Real piece ${i + 1}`, feature: "Count Parity" });
      } else {
        workItems.push({
          workId: id,
          project: P,
          lane: "core",
          promiseRef: "prom-m5",
          state: isLive ? "done" : isActive ? "active" : isBlocked ? "blocked" : "queued",
          nextAction: `Real piece ${i + 1}`,
          ...(isActive ? { dispatch: { attempts: [{ agentId: "ag-m5", ts: new Date(NOW - 30_000).toISOString() }] } } : {}),
          ...(isLive ? { publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } } : {}),
        });
      }
      if (isLive) historyUnits.push({ unit: id, landedAt: NOW - 5_000, inRunningVersion: true });
    }
    const m5Worker = makeAgent("ag-m5", {
      status: "running",
      activeTurn: { turnId: "t1", startedAt: new Date(NOW - 30_000).toISOString() },
      openToolName: "execute: npm run typecheck",
      openToolSince: NOW - 10_000,
      labels: { role: "worker", lane: "core", team: P, unit: "m5-06" },
    });
    const m5Status = makeStatus({
      promises: [{ proposalId: "prom-m5", project: P, lane: "core", title: "Count Parity", state: "in-progress", workIds: [...workItems.map((w) => w.workId), "m5-05"] }],
      work: workItems,
      laneNext: { [`${P}/core`]: laneNextItems },
      history: { generatedAt: NOW, runningVersionState: "checked", units: historyUnits },
    });
    const m5 = build({ status: m5Status, views: [makeView([{ id: "core", members: [makeMember(m5Worker)] }])] });
    const m5Tile = m5.mapTiles.find((t) => t.title === "Count Parity");
    const m5Card = m5.moving.find((c) => c.workIds.includes("m5-06"));
    assert.ok(m5Tile && m5Card);
    // M5: Map, Moving, and Inspect bar all agree on 5 done · 9 left (doneNoCode is NOT counted as done).
    assert.equal(m5Tile.stepRatio, "5 done · 9 left", "M5: Map count");
    assert.equal(m5Card.stepText, "5 done · 9 left", "M5/L2: Moving count omits raw tool title");
    assert.equal(m5Card.chunks.find((ch) => ch.state === "done")?.weight, 5, "M5: Moving bar done weight matches 5");
    assert.equal(m5.inspectors[m5Tile.key]?.chunks.find((ch) => ch.state === "done")?.weight, 5, "M5: Inspect bar done weight matches 5");
    // L2: raw tool title "execute: npm run typecheck" never appears on Map or Moving.
    assert.doesNotMatch(`${m5Tile.stepText ?? ""} ${m5Card.stepText ?? ""}`, /execute:|npm run typecheck/i);
    // L3: numbered pieces list contains ONLY real piece names, never summary segments like "8 left" or "7 left".
    assert.ok(m5Card.pieces.length > 0);
    assert.equal(m5Card.pieces.some((p) => /^\d+\s+(?:left|done|active)$/i.test(p.title)), false, `L3: summary label leaked into numbered list: ${JSON.stringify(m5Card.pieces.map((p) => p.title))}`);
  } finally {
    resetAttentionLocal();
  }
});

test("round 9 H1: newer truncated or unknown review never falls back to an older PASS", () => {
  const tip = "aaa1111deadbeef";
  const olderPass = makeAgent("rev-old-pass", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 120_000).toISOString(),
    updatedAt: new Date(NOW - 90_000).toISOString(),
    reviewVerdict: { verdict: "PASS", high: 0, medium: 0, low: 0, sha: tip, kind: "code", validForStamp: true },
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r9-h1", branch: "feat/r9-h1", "vs.review-tip": tip, feature: "Stale Ready Feature" },
  });
  const newerTrunc = makeAgent("rev-new-trunc", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    reviewVerdictTruncated: true,
    lastMessage: `PASS 0/0/0 ${tip}`,
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r9-h1", branch: "feat/r9-h1", "vs.review-tip": tip, feature: "Stale Ready Feature" },
  });
  const status = makeStatus({
    work: [{
      workId: "u-r9-h1",
      project: P,
      lane: "core",
      state: "done",
      nextAction: "Stale Ready Feature",
      publish: { state: "unpublished", sha: tip },
      writerProvenance: [{ sha: tip, family: "claude" }],
      dispatch: { branch: "feat/r9-h1", attempts: [{ agentId: "w-r9-h1", profile: "implement", ts: new Date(NOW - 180_000).toISOString() }] },
    }],
    laneNext: { [`${P}/core`]: [{ id: "u-r9-h1", status: "done", branch: "feat/r9-h1", goal: "Stale Ready Feature", feature: "Stale Ready Feature" }] },
  });
  const mTrunc = build({ status, views: [makeView([{ id: "core", members: [makeMember(olderPass, { agentType: "review" }), makeMember(newerTrunc, { agentType: "review" })] }])] });
  const tileTrunc = mTrunc.mapTiles.find((t) => t.title === "Stale Ready Feature");
  assert.ok(tileTrunc);
  assert.equal(mTrunc.readyStrip.some((r) => r.title.includes("Stale Ready Feature")), false, "truncated newer review must block Ready");
  assert.equal(tileTrunc.tileState, "needs-review");
  assert.equal(tileTrunc.statusText, "In review");
  assert.match(tileTrunc.stepText ?? "", /too long|still in review/i);

  const newerUnknown = makeAgent("rev-new-unk", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 20_000).toISOString(),
    lastMessage: "No verdict line here",
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r9-h1", branch: "feat/r9-h1", "vs.review-tip": tip, feature: "Stale Ready Feature" },
  });
  const mUnk = build({ status, views: [makeView([{ id: "core", members: [makeMember(olderPass, { agentType: "review" }), makeMember(newerUnknown, { agentType: "review" })] }])] });
  assert.equal(mUnk.readyStrip.some((r) => r.title.includes("Stale Ready Feature")), false, "unknown newer review must block Ready");
});

test("round 9 H2: failure text redacts secrets and caps size once; dismissal storage keeps short id only and drops legacy entries", () => {
  resetAttentionLocal();
  try {
    const fakeToken = "sk_live_FAKE9876543210secretXYZ";
    const huge = `Error: Authorization: Bearer ${fakeToken} failed while syncing. ` + "payload ".repeat(800_000);
    const worker = makeAgent("ag-sec", {
      status: "error",
      errorTurnId: "turn-sec-1",
      lastError: huge,
      updatedAt: new Date(NOW - 30_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: "u-sec", feature: "Secret Feature" },
    });
    const status = makeStatus({
      work: [{ workId: "u-sec", project: P, lane: "core", state: "blocked", nextAction: "Secret Feature", dispatch: { attempts: [{ agentId: "ag-sec", ts: new Date(NOW - 30_000).toISOString(), outcome: "failed" }] } }],
      laneNext: { [`${P}/core`]: [{ id: "u-sec", status: "blocked", goal: "Secret Feature", feature: "Secret Feature" }] },
    });
    const views = [makeView([{ id: "core", members: [makeMember(worker, { attention: { tone: "error", reason: huge } })] }])];
    const m = build({ status, views });
    const ub = m.unblock.find((u) => u.title === "Secret Feature");
    const tile = m.mapTiles.find((t) => t.title === "Secret Feature");
    assert.ok(ub && tile);
    assert.equal(ub.reason?.includes(fakeToken), false, "token must never appear in Unblock");
    assert.equal(tile.stepText?.includes(fakeToken), false, "token must never appear on Map tile");
    assert.equal(m.inspectors[ub.key]?.reason?.includes(fakeToken), false, "token must never appear in Inspect");
    assert.equal(m.inspectors[tile.key]?.reason?.includes(fakeToken), false, "token must never appear in Tile Inspect");
    assert.ok((ub.reason ?? "").length <= 240, "failure reason must be capped");
    assert.match(ub.reason ?? "", /\[REDACTED\]/);

    dismissLocal(ub.dismissId, ub.dismissSignature);
    const snap = JSON.stringify(snapshotAttentionLocal(NOW));
    assert.equal(snap.includes(fakeToken), false, "storage must never contain token");
    assert.ok(snap.length < 512, `storage payload must be tiny, got ${snap.length}`);

    // Legacy JSON-array dismissal containing failure text must not crash and must be purged on load.
    const legacy = JSON.stringify({
      snoozed: {},
      dismissed: {
        "floor:ub:vibesquad:old": JSON.stringify(["failed", "ERR", huge.slice(0, 5000)]),
        "non-floor-id": "ok-sig",
      },
      unread: [],
    });
    const dropped = loadAttentionLocal(legacy, NOW);
    assert.equal(dropped, true, "legacy Floor dismissal must be flagged as dropped");
    const afterLoad = snapshotAttentionLocal(NOW);
    assert.equal("floor:ub:vibesquad:old" in afterLoad.dismissed, false, "legacy Floor entry must not stay in storage");
    assert.equal(afterLoad.dismissed["non-floor-id"], "ok-sig", "non-Floor entries must be preserved");

    // Round 10 M5: long failure reason with NO early sentence break must hit the 240-char cap.
    const noBreakLong = `Error: Authorization: Bearer ${fakeToken} ` + "overflowword ".repeat(60);
    assert.equal(/[.!?]/.test(noBreakLong.slice(0, 400)), false, "fixture must have no early sentence break");
    const capped = cleanFailureText(noBreakLong);
    assert.ok(capped.length <= 240, `cleanFailureText must cap at 240 chars, got ${capped.length}`);
    assert.ok(capped.endsWith("…"), `capped text must end with ellipsis, got tail ${JSON.stringify(capped.slice(-20))}`);
    assert.equal(capped.includes(fakeToken), false, "capped text must redact bearer token");
    assert.match(capped, /\[REDACTED\]/);

    // Round 10 M5: storage-backed migration writeback on module load (fresh process with mocked localStorage).
    const writebackScript = `
      const data = new Map([["vs.attention-local.v1", ${JSON.stringify(legacy)}]]);
      const writes = [];
      globalThis.localStorage = {
        getItem: (k) => data.get(k) ?? null,
        setItem: (k, v) => { writes.push([k, v]); data.set(k, v); },
        removeItem: (k) => data.delete(k),
      };
      await import(${JSON.stringify(path.resolve("src/attentionLocal.ts"))});
      console.log(JSON.stringify({ writes, stored: data.get("vs.attention-local.v1") ?? null }));
    `;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", writebackScript], { encoding: "utf8" });
    const parsed = JSON.parse(out.trim());
    assert.ok(parsed.writes.length >= 1, "migration must write back cleaned snapshot to localStorage");
    const stored = JSON.parse(parsed.stored);
    assert.equal("floor:ub:vibesquad:old" in stored.dismissed, false, "persisted storage must drop legacy Floor entry");
    assert.equal(parsed.stored.includes(fakeToken), false, "persisted storage must drop secret token");
    assert.equal(stored.dismissed["non-floor-id"], "ok-sig", "persisted storage must preserve non-Floor entries");
  } finally {
    resetAttentionLocal();
  }
});

test("round 9 M1: dismissal tracks worker+event/turn id (reworded stays dismissed; new failed turn resurfaces with same text)", () => {
  resetAttentionLocal();
  try {
    const mk = (turnId, errorText, updatedIso) => {
      const a = makeAgent("ag-m1", {
        status: "error",
        errorTurnId: turnId,
        lastError: errorText,
        updatedAt: updatedIso,
        labels: { role: "worker", lane: "core", team: P, unit: "u-m1", feature: "Turn Identity" },
      });
      return {
        views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: errorText } })] }])],
        status: makeStatus({
          work: [{ workId: "u-m1", project: P, lane: "core", state: "blocked", nextAction: "Turn Identity", blockReason: `DISPATCH_STALE: ${errorText}`, dispatch: { attempts: [{ id: "att-1", agentId: "ag-m1", ts: new Date(NOW - 60_000).toISOString(), outcome: "failed" }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-m1", status: "blocked", goal: "Turn Identity", feature: "Turn Identity" }] },
        }),
      };
    };
    const t0 = new Date(NOW - 60_000).toISOString();
    const first = mk("turn-100", "First wording of error", t0);
    const m1 = build(first);
    const ub1 = m1.unblock.find((u) => u.title === "Turn Identity");
    assert.ok(ub1?.dismissId && ub1?.dismissSignature);
    dismissUb(ub1);

    // Same event reworded -> stays dismissed
    const reworded = mk("turn-100", "Completely different wording", t0);
    const m2 = build({ ...reworded, isHidden: isLocallyHidden });
    assert.equal(m2.unblock.some((u) => u.title === "Turn Identity"), false, "reworded same event must stay dismissed");

    // New failed turn with IDENTICAL wording -> shows again
    const newTurn = mk("turn-101", "First wording of error", t0);
    const m3 = build({ ...newTurn, isHidden: isLocallyHidden });
    assert.equal(m3.unblock.some((u) => u.title === "Turn Identity"), true, "new failed turn with identical text must resurface");
  } finally {
    resetAttentionLocal();
  }
});

test("round 9 M2: dismissing Alpha updates shared Map tile and Inspect reason to Beta's failure", () => {
  resetAttentionLocal();
  try {
    const alpha = makeAgent("ag-a", {
      status: "error",
      errorTurnId: "t-a1",
      lastError: "Alpha disk failure",
      updatedAt: new Date(NOW - 50_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: "u-a", feature: "Dual Fail" },
    });
    const beta = makeAgent("ag-b", {
      status: "error",
      errorTurnId: "t-b1",
      lastError: "Beta network failure",
      updatedAt: new Date(NOW - 30_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: "u-b", feature: "Dual Fail" },
    });
    const status = makeStatus({
      work: [
        { workId: "u-a", project: P, lane: "core", state: "blocked", nextAction: "Alpha piece", dispatch: { attempts: [{ id: "aa", agentId: "ag-a", ts: new Date(NOW - 50_000).toISOString(), outcome: "failed" }] } },
        { workId: "u-b", project: P, lane: "core", state: "blocked", nextAction: "Beta piece", dispatch: { attempts: [{ id: "bb", agentId: "ag-b", ts: new Date(NOW - 30_000).toISOString(), outcome: "failed" }] } },
      ],
      laneNext: {
        [`${P}/core`]: [
          { id: "u-a", status: "blocked", goal: "Alpha piece", feature: "Dual Fail" },
          { id: "u-b", status: "blocked", goal: "Beta piece", feature: "Dual Fail" },
        ],
      },
    });
    const views = [makeView([{ id: "core", members: [makeMember(alpha, { attention: { tone: "error", reason: "Alpha disk failure" } }), makeMember(beta, { attention: { tone: "error", reason: "Beta network failure" } })] }])];
    const m1 = build({ status, views });
    const tile1 = m1.mapTiles.find((t) => t.title === "Dual Fail");
    assert.equal(tile1?.stepText, "Alpha disk failure", "before dismiss, Alpha is the active failure reason on shared tile");
    assert.equal(m1.inspectors[tile1.key]?.reason, "Alpha disk failure");
    const alphaUb = m1.unblock.find((u) => u.title === "Alpha piece");
    assert.ok(alphaUb?.dismissId && alphaUb?.dismissSignature);
    dismissUb(alphaUb);

    const m2 = build({ status, views, isHidden: isLocallyHidden });
    const tile = m2.mapTiles.find((t) => t.title === "Dual Fail");
    assert.ok(tile);
    assert.equal(m2.unblock.map((u) => u.title).includes("Alpha piece"), false);
    assert.equal(m2.unblock.map((u) => u.title).includes("Beta piece"), true);
    assert.equal(tile.stepText, "Beta network failure", "shared tile must show Beta after Alpha dismissed");
    assert.equal(m2.inspectors[tile.key]?.reason, "Beta network failure", "shared tile Inspect must show Beta after Alpha dismissed");
  } finally {
    resetAttentionLocal();
  }
});

test("round 9 M3: recorded failure always gets an Unblock entry even while a sibling is running", () => {
  const runner = makeAgent("ag-sib-run", {
    status: "running",
    activeTurn: { turnId: "t-run", startedAt: new Date(NOW - 20_000).toISOString() },
    lastActivityAt: new Date(NOW - 5_000).toISOString(),
    updatedAt: new Date(NOW - 5_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-sib", feature: "Shared Running Row" },
  });
  const failed = makeAgent("ag-sib-err", {
    status: "error",
    errorTurnId: "t-err",
    lastError: "Sibling crashed hard",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-sib", feature: "Shared Running Row" },
  });
  const status = makeStatus({
    work: [
      { workId: "u-sib", project: P, lane: "core", state: "active", nextAction: "Shared Running Row", dispatch: { attempts: [{ agentId: "ag-sib-run", ts: new Date(NOW - 20_000).toISOString() }, { agentId: "ag-sib-err", ts: new Date(NOW - 10_000).toISOString() }] } },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-sib", status: "running", goal: "Shared Running Row", feature: "Shared Running Row" },
      ],
    },
  });
  const views = [makeView([{ id: "core", members: [makeMember(runner), makeMember(failed, { attention: { tone: "error", reason: "Sibling crashed hard" } })] }])];
  const m = build({ status, views });
  assert.ok(m.moving.some((c) => c.title.includes("Shared Running Row")), "feature still shows as Building in Moving");
  const ub = m.unblock.find((u) => u.title.includes("Shared Running Row"));
  assert.ok(ub, "recorded sibling failure must always get an Unblock entry");
  assert.equal(ub.kind, "failed");
  assert.equal(ub.reason, "Sibling crashed hard");
});

test("round 9 M4: failure wording never guesses causes from free-text keywords", () => {
  const cancelled = makeAgent("ag-m4-c", {
    status: "error",
    lastError: "The request was cancelled by the owner before its timeout",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-m4-c", feature: "Owner Cancel" },
  });
  const empty = makeAgent("ag-m4-e", {
    status: "error",
    lastError: "",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-m4-e", feature: "Empty Error" },
  });
  const status = makeStatus({
    work: [
      { workId: "u-m4-c", project: P, lane: "core", state: "blocked", nextAction: "Owner Cancel", dispatch: { attempts: [{ agentId: "ag-m4-c", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } },
      { workId: "u-m4-e", project: P, lane: "core", state: "blocked", nextAction: "Empty Error", dispatch: { attempts: [{ agentId: "ag-m4-e", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-m4-c", status: "blocked", goal: "Owner Cancel", feature: "Owner Cancel" },
        { id: "u-m4-e", status: "blocked", goal: "Empty Error", feature: "Empty Error" },
      ],
    },
  });
  const views = [makeView([{ id: "core", members: [makeMember(cancelled, { attention: { tone: "error", reason: "The request was cancelled by the owner before its timeout" } }), makeMember(empty, { attention: { tone: "error", reason: "" } })] }])];
  const m = build({ status, views });
  assert.equal(m.unblock.find((u) => u.title === "Owner Cancel")?.reason, "The request was cancelled by the owner before its timeout");
  assert.equal(m.unblock.find((u) => u.title === "Empty Error")?.reason, "Stopped with an error");
});

test("round 9 M5: last active picks newest of owner message, turn start, and agent update", () => {
  const cases = [
    {
      label: "lastUserMessageAt newest",
      updatedAt: NOW - 60_000,
      lastUserMessageAt: NOW - 5_000,
      turnStartedAt: NOW - 20_000,
      expected: NOW - 5_000,
    },
    {
      label: "activeTurn.startedAt newest",
      updatedAt: NOW - 60_000,
      lastUserMessageAt: NOW - 30_000,
      turnStartedAt: NOW - 7_000,
      expected: NOW - 7_000,
    },
    {
      label: "updatedAt newest",
      updatedAt: NOW - 9_000,
      lastUserMessageAt: NOW - 40_000,
      turnStartedAt: NOW - 50_000,
      expected: NOW - 9_000,
    },
  ];
  for (const c of cases) {
    const a = makeAgent("ag-m5-act", {
      status: "running",
      updatedAt: new Date(c.updatedAt).toISOString(),
      lastActivityAt: undefined,
      lastUserMessageAt: new Date(c.lastUserMessageAt).toISOString(),
      activeTurn: { turnId: "t-now", startedAt: new Date(c.turnStartedAt).toISOString() },
      labels: { role: "worker", lane: "core", team: P, unit: "u-m5-act", feature: "Recent Turn" },
    });
    const status = makeStatus({
      work: [{ workId: "u-m5-act", project: P, lane: "core", state: "active", nextAction: "Recent Turn", dispatch: { attempts: [{ agentId: "ag-m5-act", ts: new Date(NOW - 10 * 60_000).toISOString() }] } }],
      laneNext: { [`${P}/core`]: [{ id: "u-m5-act", status: "running", goal: "Recent Turn", feature: "Recent Turn" }] },
    });
    const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(a)] }])] });
    const card = m.moving.find((x) => x.title === "Recent Turn");
    assert.ok(card, c.label);
    assert.equal(card.lastActiveAt, c.expected, `${c.label}: lastActiveAt must pick newest distinct timestamp`);
    assert.equal(card.lastActiveText === "active now" || card.lastActiveText === "last active < 1 min ago", true, c.label);
  }
});

test("round 9 L1 & UX m4/m6: bar hover matches row count, Unblock times are labeled, Inspect pieces sort numerically", () => {
  const items = [];
  const laneNext = [];
  const hist = [];
  for (let i = 0; i < 176; i++) {
    const id = `bk-${i + 1}`;
    const isLive = i < 73;
    const isActive = i === 73;
    items.push({
      workId: id,
      project: P,
      lane: "core",
      promiseRef: "prom-r9-176",
      state: isLive ? "done" : isActive ? "active" : "queued",
      nextAction: `piece ${i + 1}`,
      ...(isActive ? { dispatch: { attempts: [{ agentId: "ag-176", ts: new Date(NOW - 15_000).toISOString() }] } } : {}),
      ...(isLive ? { publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } } : {}),
    });
    laneNext.push({ id, status: isLive ? "done" : isActive ? "running" : "todo", goal: `piece ${i + 1}`, feature: "Big 176" });
    if (isLive) hist.push({ unit: id, landedAt: NOW - 5_000, inRunningVersion: true });
  }
  const w176 = makeAgent("ag-176", {
    status: "running",
    activeTurn: { turnId: "t-176", startedAt: new Date(NOW - 15_000).toISOString() },
    labels: { role: "worker", lane: "core", team: P, unit: "bk-74" },
  });
  const errA = makeAgent("ag-err-age", {
    status: "error",
    lastError: "Disk full",
    updatedAt: new Date(NOW - 61 * 60_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-err-age", feature: "Age Test" },
  });
  const status = makeStatus({
    promises: [{ proposalId: "prom-r9-176", project: P, lane: "core", title: "Big 176", state: "in-progress", workIds: items.map((w) => w.workId) }],
    work: [...items, { workId: "u-err-age", project: P, lane: "core", state: "blocked", nextAction: "Age Test", dispatch: { attempts: [{ agentId: "ag-err-age", ts: new Date(NOW - 61 * 60_000).toISOString(), outcome: "failed" }] } }],
    laneNext: { [`${P}/core`]: [...laneNext, { id: "u-err-age", status: "blocked", goal: "Age Test", feature: "Age Test" }] },
    history: { generatedAt: NOW, runningVersionState: "checked", units: hist },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(w176), makeMember(errA, { attention: { tone: "error", reason: "Disk full" } })] }])] });
  const card = m.moving.find((c) => c.workIds.includes("bk-74"));
  const tile = m.mapTiles.find((t) => t.title === "Big 176");
  assert.ok(card && tile);
  // L1 & UX M1: same count everywhere, no "102 left" on any chunk segment
  assert.equal(card.stepRatio, "73 done · 103 left");
  assert.equal(tile.stepRatio, "73 done · 103 left");
  assert.equal(card.chunksTitle, "73 done · 103 left");
  assert.equal(m.inspectors[tile.key]?.chunksTitle, "73 done · 103 left");
  for (const ch of card.chunks) {
    assert.doesNotMatch(ch.label, /\b102 left\b/);
    assert.match(ch.label, /73 done · 103 left/);
  }
  // m4: Unblock age labels
  const ub = m.unblock.find((u) => u.title === "Age Test");
  assert.ok(ub?.ageText);
  assert.match(ub.ageText, /^stopped .+ ago$/);
  // m6: Numeric piece ordering in Inspect (same-urgency pieces: "Piece 75" before "Piece 100")
  const pendingTitles = (m.inspectors[tile.key]?.pieces ?? []).filter((p) => p.displayState === "Not started").map((p) => p.displayTitle);
  const idx75 = pendingTitles.findIndex((t) => /piece 75$/i.test(t));
  const idx100 = pendingTitles.findIndex((t) => /piece 100$/i.test(t));
  assert.ok(idx75 >= 0 && idx100 >= 0 && idx75 < idx100, `expected piece 75 before piece 100, got ${idx75} vs ${idx100} in ${JSON.stringify(pendingTitles.slice(0, 10))}`);
});

test("round 9 M6: prior M5 (real doneNoCode piece) and prior H1 (writerProvenance tip) guards fail independently", () => {
  // Prior M5 with real doneNoCode piece (via laneFeatureUnits so it doesn't enter timeline.coming)
  const mDnc = build({
    status: makeStatus({
      work: [{ workId: "dnc-1", project: P, lane: "core", state: "active", nextAction: "Active code piece", dispatch: { attempts: [{ agentId: "ag-dnc", ts: new Date(NOW - 10_000).toISOString() }] } }],
      laneNext: {
        [`${P}/core`]: [
          { id: "dnc-1", status: "running", goal: "Active code piece", feature: "Real DNC" },
          { id: "dnc-2", status: "todo", goal: "Pending code piece", feature: "Real DNC" },
        ],
      },
      laneFeatureUnits: {
        [`${P}/core`]: [
          { id: "dnc-0", status: "done", codeState: "missing", goal: "Skipped doc piece", feature: "Real DNC" },
        ],
      },
      history: { generatedAt: NOW, runningVersionState: "checked", units: [] },
    }),
    views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-dnc", { status: "running", activeTurn: { turnId: "t1", startedAt: new Date(NOW - 10_000).toISOString() }, labels: { role: "worker", lane: "core", team: P, unit: "dnc-1", feature: "Real DNC" } }))] }])],
  });
  const dncTile = mDnc.mapTiles.find((t) => t.title === "Real DNC");
  assert.ok(dncTile);
  assert.equal(dncTile.pieces.some((p) => p.state === "doneNoCode"), true, "fixture must contain a real doneNoCode piece");
  assert.equal(dncTile.stepRatio, "0 done · 3 left", "doneNoCode must NOT be counted as done");

  // Prior H1 with writerProvenance tip (reviewer stamped for old SHA must NOT make piece Ready)
  const revOld = makeAgent("rev-old-sha", {
    status: "idle",
    agentType: "review",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    reviewVerdict: { verdict: "PASS", high: 0, medium: 0, low: 0, sha: "oldtip0000", kind: "code", validForStamp: true },
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-prov", branch: "feat/prov", "vs.review-tip": "oldtip0000", feature: "Prov Feature" },
  });
  const res = evaluateUnitTruth({
    pieceKey: "u-prov",
    pieceState: "built",
    planUnit: { id: "u-prov", status: "done", branch: "feat/prov" },
    matchedWorks: [{
      workId: "u-prov",
      project: P,
      lane: "core",
      state: "done",
      writerProvenance: [{ sha: "newtip1111", family: "claude" }],
      dispatch: { branch: "feat/prov", attempts: [{ agentId: "w-prov", profile: "implement", ts: new Date(NOW - 60_000).toISOString() }] },
    }],
    historyUnits: [],
    allMembers: [makeMember(revOld, { agentType: "review" })],
  });
  assert.equal(res.writerTip, "newtip1111");
  assert.equal(res.isReady, false, "PASS for old SHA must NOT satisfy newer writerProvenance tip");
});

test("round 10 H1: metadata update on older PASS never beats newer truncated review; scheduler unparseable is unknown", () => {
  const tip = "bbb2222deadbeef";
  const olderPassMetaBumped = makeAgent("rev-r10-old-pass", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 180_000).toISOString(),
    lastPromptAt: new Date(NOW - 170_000).toISOString(),
    updatedAt: new Date(NOW - 5_000).toISOString(), // metadata bump AFTER newer truncated review
    reviewVerdict: { verdict: "PASS", high: 0, medium: 0, low: 0, sha: tip, kind: "code", validForStamp: true },
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r10-h1", branch: "feat/r10-h1", "vs.review-tip": tip, feature: "Meta Bumped Feature" },
  });
  const newerTrunc = makeAgent("rev-r10-new-trunc", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 60_000).toISOString(),
    lastPromptAt: new Date(NOW - 55_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    reviewVerdictTruncated: true,
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r10-h1", branch: "feat/r10-h1", "vs.review-tip": tip, feature: "Meta Bumped Feature" },
  });
  const status = makeStatus({
    work: [{
      workId: "u-r10-h1",
      project: P,
      lane: "core",
      state: "done",
      nextAction: "Meta Bumped Feature",
      publish: { state: "unpublished", sha: tip },
      writerProvenance: [{ sha: tip, family: "claude" }],
      dispatch: { branch: "feat/r10-h1", attempts: [{ agentId: "w-r10-h1", profile: "implement", ts: new Date(NOW - 240_000).toISOString() }] },
    }],
    laneNext: { [`${P}/core`]: [{ id: "u-r10-h1", status: "done", branch: "feat/r10-h1", goal: "Meta Bumped Feature", feature: "Meta Bumped Feature" }] },
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [makeMember(olderPassMetaBumped, { agentType: "review" }), makeMember(newerTrunc, { agentType: "review" })] }])],
  });
  const tile = m.mapTiles.find((t) => t.title === "Meta Bumped Feature");
  assert.ok(tile);
  assert.equal(m.readyStrip.some((r) => r.title.includes("Meta Bumped Feature")), false, "metadata-bumped older PASS must NOT restore Ready");
  assert.equal(tile.tileState, "needs-review");
  assert.equal(tile.statusText, "In review");

  // Scheduler unparseable outcome counts as unknown: not Ready, not fail, shown as still in review.
  const unpTruth = evaluateUnitTruth({
    pieceKey: "u-r10-unp",
    pieceState: "built",
    planUnit: { id: "u-r10-unp", status: "done", branch: "feat/r10-unp" },
    matchedWorks: [{
      workId: "u-r10-unp",
      project: P,
      lane: "core",
      state: "done",
      writerProvenance: [{ sha: tip, family: "claude" }],
      dispatch: {
        branch: "feat/r10-unp",
        attempts: [
          { agentId: "w-unp", profile: "implement", ts: new Date(NOW - 120_000).toISOString() },
          { agentId: "rev-unp-pass", profile: "review", branch: "feat/r10-unp", tip, outcome: "passed", ts: new Date(NOW - 90_000).toISOString() },
          { agentId: "rev-unp-bad", profile: "review", branch: "feat/r10-unp", tip, outcome: "unparseable", ts: new Date(NOW - 30_000).toISOString() },
        ],
      },
    }],
    historyUnits: [],
    allMembers: [],
  });
  assert.equal(unpTruth.isReady, false, "unparseable outcome must NOT be Ready");
  assert.equal(unpTruth.verdict, "none", "unparseable outcome must count as unknown (verdict none)");
  assert.equal(unpTruth.state, "needs-review");
  assert.match(unpTruth.reviewNote ?? "", /still in review/i);
});

test("round 10 H2: table test proves synthetic bearer token never appears in any Floor free-text field, Inspect view, or storage", () => {
  resetAttentionLocal();
  try {
    const token = "sk_live_R10SYNTH_0011223344secret";
    const bearer = `Authorization: Bearer ${token}`;
    const cases = [
      { field: "checkpoint summary", apply: () => ({
        status: makeStatus({
          work: [{ workId: "u-cp", project: P, lane: "core", state: "blocked", nextAction: "Checkpoint Secret", checkpoints: [{ ts: new Date(NOW - 10_000).toISOString(), summary: `Failed syncing ${bearer} right now` }], dispatch: { attempts: [{ id: "att-cp", agentId: "ag-cp", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-cp", status: "blocked", goal: "Checkpoint Secret", feature: "Checkpoint Secret" }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-cp", { status: "error", errorTurnId: "t-cp", lastError: "", lastMessage: "", labels: { role: "worker", lane: "core", team: P, unit: "u-cp", feature: "Checkpoint Secret" } }))] }])],
      }) },
      { field: "agent lastMessage", apply: () => ({
        status: makeStatus({
          work: [{ workId: "u-lm", project: P, lane: "core", state: "blocked", nextAction: "Message Secret", dispatch: { attempts: [{ id: "att-lm", agentId: "ag-lm", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-lm", status: "blocked", goal: "Message Secret", feature: "Message Secret" }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-lm", { status: "error", errorTurnId: "t-lm", lastError: "", lastMessage: `Retrying with ${bearer} failed`, labels: { role: "worker", lane: "core", team: P, unit: "u-lm", feature: "Message Secret" } }))] }])],
      }) },
      { field: "failure reason", apply: () => ({
        status: makeStatus({
          work: [{ workId: "u-rs", project: P, lane: "core", state: "blocked", nextAction: "Reason Secret", blockReason: `Bad auth ${bearer} denied`, dispatch: { attempts: [{ id: "att-rs", agentId: "ag-rs", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-rs", status: "blocked", goal: "Reason Secret", feature: "Reason Secret" }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-rs", { status: "error", errorTurnId: "t-rs", lastError: `Bad auth ${bearer} denied`, labels: { role: "worker", lane: "core", team: P, unit: "u-rs", feature: "Reason Secret" } }), { attention: { tone: "error", reason: `Bad auth ${bearer} denied` } })] }])],
      }) },
      { field: "title from failure / piece / goal / feature", storageOnly: true, apply: () => ({
        status: makeStatus({
          work: [{ workId: `u-tt-${token}`, project: P, lane: "core", state: "blocked", title: `Title ${bearer}`, nextAction: `Next ${bearer}`, blockReason: `Bad auth ${bearer}`, dispatch: { attempts: [{ id: `att-tt-${token}`, agentId: `ag-tt-${token}`, ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } }],
          laneNext: { [`${P}/core`]: [{ id: `u-tt-${token}`, status: "blocked", goal: `Goal ${bearer}`, feature: `Feat ${bearer}` }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent(`ag-tt-${token}`, { status: "error", errorTurnId: `t-tt-${token}`, lastError: `Stopped ${bearer}`, labels: { role: "worker", lane: "core", team: P, unit: `u-tt-${token}`, feature: `Feat ${bearer}` } }))] }])],
      }) },
      { field: "owner ask / actionableItems", apply: () => ({
        status: makeStatus({
          work: [{ workId: "u-ak", project: P, lane: "core", state: "held", nextAction: "Ask Secret", dispatch: { attempts: [{ id: "att-ak", agentId: "ag-ak", ts: new Date(NOW - 10_000).toISOString() }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-ak", status: "blocked", goal: "Ask Secret", feature: "Ask Secret" }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-ak", { status: "idle", labels: { role: "worker", lane: "core", team: P, unit: "u-ak", feature: "Ask Secret", "needs-you": "pick", "needs-you-reason": `Approve ${bearer} now` } }), { attention: { tone: "needs-owner", reason: `Approve ${bearer} now` } })] }])],
      }) },
      { field: "hover step activity (tool name)", apply: () => ({
        status: makeStatus({
          work: [{ workId: "u-tl", project: P, lane: "core", state: "active", nextAction: "Tool Secret", dispatch: { attempts: [{ id: "att-tl", agentId: "ag-tl", ts: new Date(NOW - 10_000).toISOString() }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-tl", status: "running", goal: "Tool Secret", feature: "Tool Secret" }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(makeAgent("ag-tl", { status: "running", openToolName: `Checking ${bearer}`, openToolSince: NOW - 5_000, activeTurn: { turnId: "t-tl", startedAt: new Date(NOW - 10_000).toISOString() }, labels: { role: "worker", lane: "core", team: P, unit: "u-tl", feature: "Tool Secret" } }))] }])],
      }) },
    ];

    const leaks = [];
    for (const c of cases) {
      resetAttentionLocal();
      const m = build(c.apply());
      const serializedModel = JSON.stringify({
        mapTiles: m.mapTiles,
        unblock: m.unblock,
        dismissedUnblock: m.dismissedUnblock,
        moving: m.moving,
        approved: m.approved,
        nextUp: m.nextUp,
        finished: m.finished,
        checkingStrip: m.checkingStrip,
        readyStrip: m.readyStrip,
        tickerText: m.tickerText,
        feed: m.feed,
        inspectors: m.inspectors,
      });
      if (!c.storageOnly && serializedModel.includes(token)) leaks.push(`${c.field} (model/inspect)`);
      if (c.storageOnly) {
        for (const ub of m.unblock) {
          if (ub.reason?.includes(token)) leaks.push(`${c.field} (reason)`);
          if (m.inspectors[ub.key]?.lastLine?.includes(token)) leaks.push(`${c.field} (lastLine)`);
        }
      }
      for (const ub of m.unblock) {
        if (ub.dismissId && ub.dismissSignature) dismissLocal(ub.dismissId, ub.dismissSignature);
      }
      const serializedStorage = JSON.stringify(snapshotAttentionLocal(NOW));
      if (serializedStorage.includes(token)) leaks.push(`${c.field} (storage)`);
    }
    assert.deepEqual(leaks, [], `synthetic bearer token leaked in: ${leaks.join(", ")}`);
  } finally {
    resetAttentionLocal();
  }
});

test("round 10 M1: unrelated pending dispatch never changes failure dismissal signature", () => {
  resetAttentionLocal();
  try {
    const mk = (attempts, updatedAtIso) => {
      const a = makeAgent("ag-r10-m1", {
        status: "error",
        errorTurnId: "turn-r10-m1",
        lastError: "Worker crashed",
        updatedAt: new Date(NOW - 60_000).toISOString(),
        labels: { role: "worker", lane: "core", team: P, unit: "u-r10-m1", feature: "Pending Ignore" },
      });
      return {
        views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: "Worker crashed" } })] }])],
        status: makeStatus({
          work: [{ workId: "u-r10-m1", project: P, lane: "core", state: "blocked", nextAction: "Pending Ignore", updatedAt: updatedAtIso, dispatch: { attempts } }],
          laneNext: { [`${P}/core`]: [{ id: "u-r10-m1", status: "blocked", goal: "Pending Ignore", feature: "Pending Ignore" }] },
        }),
      };
    };
    // Worker failure with same errorTurnId and NO recorded failed work attempt yet:
    // adding an unrelated pending dispatch attempt (and bumping work.updatedAt) must NOT resurface it.
    const base = mk([{ id: "att-start-1", agentId: "ag-r10-m1", ts: new Date(NOW - 60_000).toISOString() }], new Date(NOW - 60_000).toISOString());
    const m1 = build(base);
    const ub1 = m1.unblock.find((u) => u.title === "Pending Ignore");
    assert.ok(ub1?.dismissId && ub1?.dismissSignature);
    dismissUb(ub1);

    // Add unrelated pending dispatch attempt (and bump work.updatedAt).
    const withPending = mk([
      { id: "att-start-1", agentId: "ag-r10-m1", ts: new Date(NOW - 60_000).toISOString() },
      { id: "att-pending-2", agentId: "ag-other", ts: new Date(NOW - 10_000).toISOString(), outcome: "pending" },
    ], new Date(NOW - 10_000).toISOString());
    const m2 = build({ ...withPending, isHidden: isLocallyHidden });
    assert.equal(m2.unblock.some((u) => u.title === "Pending Ignore"), false, "pending dispatch must NOT resurface dismissed failure");
    const dism2 = m2.dismissedUnblock.find((u) => u.title === "Pending Ignore");
    assert.equal(dism2?.dismissSignature, ub1.dismissSignature, "signature must exclude pending dispatch");
  } finally {
    resetAttentionLocal();
  }
});

test("round 10 M3: held row with owner ask and recorded failure emits two separately keyed entries", () => {
  resetAttentionLocal();
  try {
    const a = makeAgent("ag-r10-m3", {
      status: "error",
      errorTurnId: "t-r10-m3",
      lastError: "Disk full while saving",
      updatedAt: new Date(NOW - 20_000).toISOString(),
      labels: {
        role: "worker",
        lane: "core",
        team: P,
        unit: "u-r10-m3",
        feature: "Ask And Fail",
        "needs-you": "pick",
        "needs-you-reason": "Choose retry target A or B",
      },
    });
    const status = makeStatus({
      work: [{
        workId: "u-r10-m3",
        project: P,
        lane: "core",
        state: "held",
        heldAt: new Date(NOW - 30_000).toISOString(),
        nextAction: "Ask And Fail",
        dispatch: { attempts: [{ id: "att-m3", agentId: "ag-r10-m3", ts: new Date(NOW - 20_000).toISOString(), outcome: "failed" }] },
      }],
      laneNext: { [`${P}/core`]: [{ id: "u-r10-m3", status: "blocked", goal: "Ask And Fail", feature: "Ask And Fail" }] },
    });
    const m = build({
      status,
      views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: "Disk full while saving" } })] }])],
    });
    const entries = m.unblock.filter((u) => u.title === "Ask And Fail");
    assert.equal(entries.length, 2, `expected ask + failure entries, got ${JSON.stringify(entries.map((e) => ({ key: e.key, kind: e.kind })))}`);
    const ask = entries.find((e) => e.kind === "needs-you");
    const fail = entries.find((e) => e.kind === "failed");
    assert.ok(ask && fail);
    assert.notEqual(ask.key, fail.key, "ask and failure must have distinct keys");
    assert.equal(ask.dismissId, undefined, "ask must not be dismissible");
    assert.ok(fail.dismissId && fail.dismissSignature, "failure must have its own Dismiss");

    dismissUb(fail);
    const after = build({
      status,
      views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: "Disk full while saving" } })] }])],
      isHidden: isLocallyHidden,
    });
    assert.equal(after.unblock.filter((u) => u.title === "Ask And Fail" && u.kind === "needs-you").length, 1, "ask must remain visible after dismissing failure");
    assert.equal(after.unblock.filter((u) => u.title === "Ask And Fail" && u.kind === "failed").length, 0, "failure must be hidden after dismissing");
  } finally {
    resetAttentionLocal();
  }
});

test("round 10 M4: recorded code beats generic text and free text never creates Waiting or Decide", () => {
  // Free text saying "needs a fresh OK" must NOT turn a recorded failure into Waiting / Decide.
  const freeOk = makeAgent("ag-r10-m4-ok", {
    status: "error",
    errorTurnId: "t-m4-ok",
    lastError: "Registry needs a fresh OK before retry",
    updatedAt: new Date(NOW - 20_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-m4-ok", feature: "Free Text OK" },
  });
  // Mixed running row with generic worker text AND recorded DISPATCH_STALE code.
  const mixedRun = makeAgent("ag-r10-m4-run", {
    status: "running",
    activeTurn: { turnId: "t-run", startedAt: new Date(NOW - 20_000).toISOString() },
    labels: { role: "worker", lane: "core", team: P, unit: "u-m4-code", feature: "Code Wins" },
  });
  const mixedErr = makeAgent("ag-r10-m4-err", {
    status: "error",
    errorTurnId: "t-m4-err",
    lastError: "Worker exited unexpectedly",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-m4-code", feature: "Code Wins" },
  });
  const status = makeStatus({
    work: [
      { workId: "u-m4-ok", project: P, lane: "core", state: "blocked", nextAction: "Free Text OK", blockReason: "Registry needs a fresh OK before retry", dispatch: { attempts: [{ id: "a1", agentId: "ag-r10-m4-ok", ts: new Date(NOW - 20_000).toISOString(), outcome: "failed" }] } },
      { workId: "u-m4-code", project: P, lane: "core", state: "active", nextAction: "Code Wins", blockReason: "DISPATCH_STALE: snapshot moved", dispatch: { attempts: [{ id: "a2", agentId: "ag-r10-m4-run", ts: new Date(NOW - 20_000).toISOString() }, { id: "a3", agentId: "ag-r10-m4-err", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-m4-ok", status: "blocked", goal: "Free Text OK", feature: "Free Text OK" },
        { id: "u-m4-code", status: "running", goal: "Code Wins", feature: "Code Wins" },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "core", members: [
      makeMember(freeOk, { attention: { tone: "error", reason: "Registry needs a fresh OK before retry" } }),
      makeMember(mixedRun),
      makeMember(mixedErr, { attention: { tone: "error", reason: "Worker exited unexpectedly" } }),
    ] }])],
  });
  const okUb = m.unblock.find((u) => u.title === "Free Text OK");
  assert.ok(okUb);
  assert.equal(okUb.kind, "failed", "free text must NOT turn recorded failure into waiting");
  assert.equal(okUb.actionKind, "inspect", "free text must NOT grant a Decide action");
  assert.equal(okUb.actionLabel, "Inspect");

  const codeUb = m.unblock.find((u) => u.title === "Code Wins");
  assert.ok(codeUb);
  assert.equal(codeUb.reason, "The work changed before this run could start", "recorded DISPATCH_STALE code must beat generic worker error text");
});

test("round 10 L1, m1, m5, m6, m7: numeric Inspect order, feature title, stalled card reason, >4 piece list, urgent Unblock ahead of 6th question", () => {
  const items = [];
  const laneNext = [];
  const hist = [];
  for (let i = 0; i < 176; i++) {
    const id = `bk-${i + 1}`;
    const isLive = i < 73;
    const isActive = i === 73;
    items.push({
      workId: id,
      project: P,
      lane: "core",
      state: isLive ? "done" : isActive ? "active" : "queued",
      nextAction: isActive ? "Port the tide tables" : `Full Harbor piece ${i + 1}`,
      ...(isActive ? { dispatch: { attempts: [{ agentId: "ag-r10-176", ts: new Date(NOW - 15_000).toISOString() }] } } : {}),
      ...(isLive ? { publish: { state: "published", finishedAt: new Date(NOW - 5_000).toISOString() } } : {}),
    });
    laneNext.push({ id, status: isLive ? "done" : isActive ? "running" : "todo", goal: isActive ? "Port the tide tables" : `Full Harbor piece ${i + 1}`, feature: "Full Harbor" });
    if (isLive) hist.push({ unit: id, landedAt: NOW - 5_000, inRunningVersion: true });
  }
  const w176 = makeAgent("ag-r10-176", {
    status: "running",
    activeTurn: { turnId: "t-176", startedAt: new Date(NOW - 15_000).toISOString() },
    labels: { role: "worker", lane: "core", team: P, unit: "bk-74", feature: "Full Harbor" },
  });
  // m5: stalled feature with no pieces
  const stalledA = makeAgent("ag-r10-stall", {
    status: "running",
    activeTurn: { turnId: "t-stall", startedAt: new Date(NOW - 90 * 60_000).toISOString() },
    lastActivityAt: new Date(NOW - 90 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 90 * 60_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-stall-solo", feature: "Floor refinement" },
  });
  // m7: 6 questions + 1 failed row -> failed row must sort ahead of 6th question (visible in top 5)
  const qMembers = Array.from({ length: 6 }, (_, i) => makeMember(makeAgent(`ag-q-${i}`, {
    status: "idle",
    updatedAt: new Date(NOW - (i + 1) * 60_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: `u-q-${i}`, feature: `Question ${i + 1}`, "needs-you": "pick", "needs-you-reason": `Pick option ${i + 1}` },
  })));
  const failM7 = makeMember(makeAgent("ag-fail-m7", {
    status: "error",
    errorTurnId: "t-fm7",
    lastError: "Disk full",
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, unit: "u-fail-m7", feature: "Urgent Fail" },
  }), { attention: { tone: "error", reason: "Disk full" } });
  const status = makeStatus({
    work: [
      ...items,
      { workId: "u-stall-solo", project: P, lane: "core", state: "active", nextAction: "Floor refinement", dispatch: { attempts: [{ agentId: "ag-r10-stall", ts: new Date(NOW - 90 * 60_000).toISOString() }] } },
      { workId: "u-fail-m7", project: P, lane: "core", state: "blocked", nextAction: "Urgent Fail", dispatch: { attempts: [{ id: "afm7", agentId: "ag-fail-m7", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] } },
    ],
    laneNext: { [`${P}/core`]: [...laneNext, { id: "u-stall-solo", status: "running", goal: "Floor refinement", feature: "Floor refinement" }, { id: "u-fail-m7", status: "blocked", goal: "Urgent Fail", feature: "Urgent Fail" }] },
    history: { generatedAt: NOW, runningVersionState: "checked", units: hist },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(w176), makeMember(stalledA), ...qMembers, failM7] }])] });
  const tile = m.mapTiles.find((t) => t.title === "Full Harbor");
  const card = m.moving.find((c) => c.workIds.includes("bk-74"));
  assert.ok(tile && card);

  // L1: Inspect lists numbered pieces by number always (piece 1 before piece 74 before piece 100).
  const titles = (m.inspectors[tile.key]?.pieces ?? []).map((p) => p.displayTitle);
  const idx1 = titles.findIndex((t) => /piece 1$/i.test(t));
  const idx74 = titles.findIndex((t) => /tide tables/i.test(t));
  const idx75 = titles.findIndex((t) => /piece 75$/i.test(t));
  const idx100 = titles.findIndex((t) => /piece 100$/i.test(t));
  assert.ok(idx1 >= 0 && idx74 >= 0 && idx75 >= 0 && idx100 >= 0, `expected all pieces in Inspect`);
  assert.ok(idx1 < idx74 && idx74 < idx75 && idx75 < idx100, `L1: expected piece 1 < 74 < 75 < 100, got ${idx1}, ${idx74}, ${idx75}, ${idx100}`);

  // m1: card exposes featureTitle when different from job title.
  assert.equal(card.featureTitle, "Full Harbor");

  // m6: >4 piece card lists current piece first, then next ones by number; finished pieces omitted.
  assert.equal(card.pieces[0]?.state === "now" || card.pieces[0]?.state === "stalled", true, "m6: current piece must be first");
  assert.match(card.pieces[0]?.title ?? "", /tide tables/i);
  assert.match(card.pieces[1]?.title ?? "", /piece 75$/i);
  assert.equal(card.pieces.some((p) => p.state === "done"), false, "m6: finished pieces must be omitted while others remain");

  // m5: stalled feature with no pieces carries its reason on the moving card.
  const stalledCard = m.moving.find((c) => c.title === "Floor refinement");
  assert.ok(stalledCard?.stalled, "expected stalled Floor refinement card");
  assert.ok(stalledCard?.reason, "m5: stalled card must expose shared reason");

  // m7: failed/stalled rows sort ahead of the 6th question so Dismiss stays inside top 5.
  const failIdx = m.unblock.findIndex((u) => u.title === "Urgent Fail");
  assert.ok(failIdx >= 0 && failIdx < 5, `m7: failed row must be in top 5 ahead of 6th question, got index ${failIdx} of ${JSON.stringify(m.unblock.map((u) => `${u.kind}:${u.title}`))}`);
});

test("round 11 H1: bearer token in title, row key, worker id, and work id stays absent from localStorage; legacy readable floor entries dropped on load", () => {
  resetAttentionLocal();
  try {
    const token = "sk_live_R11SYNTH_99887766secret";
    // Title-keyed row (no workId) so row.key itself contains the bearer token.
    const titleKeyedAgent = makeAgent(`worker-${token}`, {
      status: "error",
      errorTurnId: `turn-${token}`,
      lastError: `Auth failed Bearer ${token}`,
      updatedAt: new Date(NOW - 20_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, feature: `Bearer ${token} Title` },
    });
    // Work-keyed row where workId also contains the bearer token.
    const workKeyedAgent = makeAgent(`ag-wk-${token}`, {
      status: "idle",
      updatedAt: new Date(NOW - 15_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: `wrk-${token}`, feature: "Work Token Feature" },
    });
    const status = makeStatus({
      work: [{
        workId: `wrk-${token}`,
        project: P,
        lane: "core",
        state: "blocked",
        nextAction: `Work Token Feature ${token}`,
        blockReason: `Failed Authorization: Bearer ${token}`,
        dispatch: { attempts: [{ id: `att-${token}`, agentId: `ag-wk-${token}`, ts: new Date(NOW - 15_000).toISOString(), outcome: "failed" }] },
      }],
      laneNext: {
        [`${P}/core`]: [{ id: `wrk-${token}`, status: "blocked", goal: `Work Token Feature ${token}`, feature: "Work Token Feature" }],
      },
    });
    const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(titleKeyedAgent, { attention: { tone: "error", reason: `Auth failed Bearer ${token}` } }), makeMember(workKeyedAgent)] }])] });
    assert.ok(m.unblock.length >= 2, `expected at least 2 unblock entries, got ${m.unblock.length}`);
    assert.ok(m.unblock.some((u) => u.rowKey.toLowerCase().includes(token.toLowerCase())), "fixture must include a row whose rowKey carries the token");
    assert.ok(m.unblock.some((u) => (u.workId ?? "").includes(token)), "fixture must include a row whose workId carries the token");
    for (const ub of m.unblock) {
      dismissUb(ub);
    }
    const stored = JSON.stringify(snapshotAttentionLocal(NOW));
    assert.equal(stored.toLowerCase().includes(token.toLowerCase()), false, `localStorage must never contain synthetic bearer token, got: ${stored}`);

    // Legacy readable floor entries (readable key or readable signature) must be dropped on load; other entries stay untouched.
    const legacy = JSON.stringify({
      snoozed: {},
      dismissed: {
        "floor:ub:vibesquad:readable-title-key": "h:0123456789abcdef",
        "floor:ub:vibesquad:h:0123456789abcdef": "a:ag-1:t:turn-1",
        "floor:ub:vibesquad:readable:fail": "a:ag-1:at:123",
        "non-floor-id": "ok-sig",
      },
      unread: [],
    });
    const dropped = loadAttentionLocal(legacy, NOW);
    assert.equal(dropped, true, "legacy readable Floor entries must be flagged as dropped");
    const afterLoad = snapshotAttentionLocal(NOW);
    assert.deepEqual(afterLoad.dismissed, { "non-floor-id": "ok-sig" }, "only non-Floor entry may survive load");
  } finally {
    resetAttentionLocal();
  }
});

test("round 11 M1: one dismissal identity per failure; answering ask, unparseable review, or rename stays hidden; new failed turn resurfaces", () => {
  resetAttentionLocal();
  try {
    const mk = ({ hasAsk, attempts, turnId, title = "Stable Feature", workId = "u-r11-m1" }) => {
      const labels = {
        role: "worker",
        lane: "core",
        team: P,
        unit: workId,
        feature: title,
        ...(hasAsk ? { "needs-you": "pick", "needs-you-reason": "Choose A or B" } : {}),
      };
      const a = makeAgent("ag-r11-m1", {
        status: "error",
        errorTurnId: turnId,
        lastError: "Disk full while writing ledger",
        updatedAt: new Date(NOW - 30_000).toISOString(),
        labels,
      });
      return {
        status: makeStatus({
          work: [{
            workId,
            project: P,
            lane: "core",
            state: hasAsk ? "held" : "blocked",
            nextAction: title,
            dispatch: { attempts },
          }],
          laneNext: { [`${P}/core`]: [{ id: workId, status: "blocked", goal: title, feature: title }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: "Disk full while writing ledger" } })] }])],
      };
    };

    const baseAttempt = { id: "att-base", agentId: "ag-r11-m1", ts: new Date(NOW - 30_000).toISOString(), outcome: "failed" };
    const mAsk = build(mk({ hasAsk: true, attempts: [baseAttempt], turnId: "t-r11-1" }));
    const failWithAsk = mAsk.unblock.find((u) => u.kind === "failed");
    assert.ok(failWithAsk?.dismissId && failWithAsk?.dismissSignature);
    dismissUb(failWithAsk);

    // Same failure with question cleared keeps all event tokens and stays hidden.
    const mCleared = build({ ...mk({ hasAsk: false, attempts: [baseAttempt], turnId: "t-r11-1" }), isHidden: isLocallyHidden });
    assert.equal(mCleared.unblock.some((u) => u.kind === "failed"), false, "answering question must keep dismissed failure hidden");
    const dismCleared = mCleared.dismissedUnblock.find((u) => u.kind === "failed");
    assert.deepEqual(dismCleared?.dismissEntries, failWithAsk.dismissEntries, "dismissEntries must be identical with or without question");

    // Unparseable review attempt does not enter signature or resurface dismissed worker failure.
    const unparseableRev = { id: "rev-unp-1", agentId: "rev-x", profile: "review", ts: new Date(NOW - 5_000).toISOString(), outcome: "unparseable" };
    const mUnp = build({ ...mk({ hasAsk: false, attempts: [baseAttempt, unparseableRev], turnId: "t-r11-1" }), isHidden: isLocallyHidden });
    assert.equal(mUnp.unblock.some((u) => u.kind === "failed"), false, "unparseable review must not resurface dismissed failure");
    assert.deepEqual(mUnp.dismissedUnblock.find((u) => u.kind === "failed")?.dismissEntries, failWithAsk.dismissEntries, "unparseable review must not change dismissEntries");

    // Renamed title on same work keeps dismissed failure hidden.
    const mRenamed = build({ ...mk({ hasAsk: false, attempts: [baseAttempt], turnId: "t-r11-1", title: "Renamed Feature" }), isHidden: isLocallyHidden });
    assert.equal(mRenamed.unblock.some((u) => u.kind === "failed"), false, "renaming title must keep dismissed failure hidden");

    // New failed turn resurfaces the failure.
    const mNewTurn = build({ ...mk({ hasAsk: false, attempts: [baseAttempt], turnId: "t-r11-2" }), isHidden: isLocallyHidden });
    assert.equal(mNewTurn.unblock.some((u) => u.kind === "failed"), true, "new failed turn must resurface dismissed failure");
  } finally {
    resetAttentionLocal();
  }
});

test("round 11 M2: held row with ask and failed attempt (worker absent) shows both entries; older failed attempt then running is not a failure", () => {
  resetAttentionLocal();
  try {
    // Worker ag-gone is NOT in the roster.
    const askHolder = makeAgent("ag-ask-only", {
      status: "idle",
      updatedAt: new Date(NOW - 20_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: "u-r11-m2", feature: "Absent Worker Fail", "needs-you": "pick", "needs-you-reason": "Approve retry?" },
    });
    const status = makeStatus({
      work: [{
        workId: "u-r11-m2",
        project: P,
        lane: "core",
        state: "held",
        heldAt: new Date(NOW - 25_000).toISOString(),
        nextAction: "Absent Worker Fail",
        blockReason: "Previous worker crashed out",
        dispatch: { attempts: [{ id: "att-gone", agentId: "ag-gone", ts: new Date(NOW - 20_000).toISOString(), outcome: "failed" }] },
      }],
      laneNext: { [`${P}/core`]: [{ id: "u-r11-m2", status: "blocked", goal: "Absent Worker Fail", feature: "Absent Worker Fail" }] },
    });
    const m = build({ status, views: [makeView([{ id: "core", members: [makeMember(askHolder)] }])] });
    const entries = m.unblock.filter((u) => u.title === "Absent Worker Fail");
    assert.equal(entries.length, 2, `expected ask + failure entries, got ${JSON.stringify(entries.map((e) => `${e.kind}:${e.key}`))}`);
    const fail = entries.find((e) => e.kind === "failed");
    const ask = entries.find((e) => e.kind === "needs-you");
    assert.ok(fail && ask);
    assert.equal(fail.actionLabel, "Inspect");
    assert.ok(fail.dismissId && fail.dismissSignature);

    // Dismissing failure hides only failure; ask remains.
    dismissUb(fail);
    const after = build({ status, views: [makeView([{ id: "core", members: [makeMember(askHolder)] }])], isHidden: isLocallyHidden });
    assert.equal(after.unblock.filter((u) => u.title === "Absent Worker Fail" && u.kind === "failed").length, 0);
    assert.equal(after.unblock.filter((u) => u.title === "Absent Worker Fail" && u.kind === "needs-you").length, 1);

    // Older failed attempt followed by a running attempt (no worker in error) -> NO failure entry.
    const statusRecovered = makeStatus({
      work: [{
        workId: "u-r11-m2-ok",
        project: P,
        lane: "core",
        state: "held",
        heldAt: new Date(NOW - 5_000).toISOString(),
        nextAction: "Recovered Attempt",
        dispatch: {
          attempts: [
            { id: "att-old-fail", agentId: "ag-gone-1", ts: new Date(NOW - 60_000).toISOString(), outcome: "failed" },
            { id: "att-now-run", agentId: "ag-gone-2", ts: new Date(NOW - 10_000).toISOString() },
          ],
        },
      }],
      laneNext: { [`${P}/core`]: [{ id: "u-r11-m2-ok", status: "blocked", goal: "Recovered Attempt", feature: "Recovered Attempt" }] },
    });
    const askHolder2 = makeAgent("ag-ask-only-2", {
      status: "idle",
      updatedAt: new Date(NOW - 5_000).toISOString(),
      labels: { role: "worker", lane: "core", team: P, unit: "u-r11-m2-ok", feature: "Recovered Attempt", "needs-you": "pick", "needs-you-reason": "Approve launch?" },
    });
    const mRec = build({ status: statusRecovered, views: [makeView([{ id: "core", members: [makeMember(askHolder2)] }])] });
    assert.equal(mRec.unblock.filter((u) => u.title === "Recovered Attempt" && u.kind === "failed").length, 0, "older failed attempt followed by running one must not create a failure entry");
    assert.equal(mRec.unblock.filter((u) => u.title === "Recovered Attempt" && u.kind === "needs-you").length, 1);
  } finally {
    resetAttentionLocal();
  }
});

test("round 11 M3: 'Basic Accessibility' stays whole in Map and Next up", () => {
  const status = makeStatus({
    work: [
      { workId: "u-a11y-1", project: P, lane: "core", state: "queued", nextAction: "Basic Accessibility" },
      { workId: "u-a11y-2", project: P, lane: "core", state: "queued", nextAction: "Basic Accessibility step 2" },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-a11y-1", status: "todo", goal: "Basic Accessibility", feature: "Basic Accessibility" },
        { id: "u-a11y-2", status: "todo", goal: "Basic Accessibility step 2", feature: "Basic Accessibility" },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  const tile = m.mapTiles.find((t) => t.title === "Basic Accessibility");
  const next = m.nextUp.find((n) => n.title === "Basic Accessibility");
  assert.ok(tile, `expected Map tile titled "Basic Accessibility", got ${JSON.stringify(m.mapTiles.map((t) => t.title))}`);
  assert.ok(next, `expected Next up item titled "Basic Accessibility", got ${JSON.stringify(m.nextUp.map((n) => n.title))}`);
  assert.equal(JSON.stringify(tile).includes("[REDACTED]"), false);
  assert.equal(JSON.stringify(next).includes("[REDACTED]"), false);
});

const dismissEntriesOf = (ub) =>
  Array.isArray(ub?.dismissEntries) && ub.dismissEntries.length > 0
    ? ub.dismissEntries
    : ub?.dismissId && ub?.dismissSignature
      ? [{ id: ub.dismissId, signature: ub.dismissSignature }]
      : [];

const dismissUb = (ub) => {
  const entries = dismissEntriesOf(ub);
  for (const e of entries) dismissLocal(e.id, e.signature);
  return entries.map((e) => e.id);
};

test("round 12 H1: work.title with bearer credential falls through to clean piece name; clean work.title still shows", () => {
  const token = "sk_live_R12WORKTITLE_987654321secret";
  const status = makeStatus({
    work: [
      {
        workId: "u-r12-sec",
        project: P,
        lane: "core",
        state: "active",
        title: `Authorization: Bearer ${token}`,
        nextAction: "Clean Harbor Bell",
      },
      {
        workId: "u-r12-ok",
        project: P,
        lane: "core",
        state: "active",
        title: "Clean Dock Lanterns",
        nextAction: "Old Lantern Note",
      },
    ],
    laneNext: {
      [`${P}/core`]: [
        { id: "u-r12-sec", status: "running", goal: "Clean Harbor Bell", feature: "Harbor Bell" },
        { id: "u-r12-ok", status: "running", goal: "Old Lantern Note", feature: "Dock Lanterns" },
      ],
    },
  });
  const m = build({ status, views: [makeView([{ id: "core", members: [] }])] });
  const secTile = m.mapTiles.find((t) => t.title === "Harbor Bell");
  const okTile = m.mapTiles.find((t) => t.title === "Dock Lanterns");
  assert.ok(secTile && okTile);
  const secPiece = m.inspectors[secTile.key]?.pieces?.find((p) => p.key.includes("u-r12-sec"));
  const okPiece = m.inspectors[okTile.key]?.pieces?.find((p) => p.key.includes("u-r12-ok"));
  assert.ok(secPiece && okPiece);
  assert.equal(secPiece.displayTitle, "Clean Harbor Bell", "work.title with bearer token must fall through to clean piece name");
  assert.equal(secPiece.displayTitle.includes(token), false);
  assert.equal(secPiece.displayTitle.includes("[REDACTED]"), false);
  assert.equal(okPiece.displayTitle, "Clean Dock Lanterns", "clean work.title must still show");
});

test("round 12 M1+M2: per-event dismissal survives rename, archiving failed worker, and answering ask; new failed turn returns; Undo restores; no project/title/worker/work id in localStorage", () => {
  resetAttentionLocal();
  try {
    // 1. Roster-only feature rename keeps dismissed failure hidden; Undo restores.
    const mkRosterOnly = (feature, errorTurnId = "t-ro-1") => {
      const a = makeAgent("ag-r12-ro", {
        status: "error",
        errorTurnId,
        lastError: "Syntax failure in harbor parser",
        updatedAt: new Date(NOW - 20_000).toISOString(),
        labels: { role: "worker", lane: "core", team: P, feature },
      });
      return { views: [makeView([{ id: "core", members: [makeMember(a, { attention: { tone: "error", reason: "Syntax failure in harbor parser" } })] }])] };
    };
    const mOld = build(mkRosterOnly("Old Harbor"));
    const ubOld = mOld.unblock.find((u) => u.title === "Old Harbor");
    assert.ok(ubOld);
    const idsOld = dismissUb(ubOld);
    const mRenamed = build({ ...mkRosterOnly("New Harbor"), isHidden: isLocallyHidden });
    assert.equal(mRenamed.unblock.some((u) => u.title === "New Harbor"), false, "renaming roster-only feature must keep dismissed failure hidden");
    assert.equal(mRenamed.dismissedUnblock.length, 1);
    undismissLocal(idsOld);
    const mRenUndo = build({ ...mkRosterOnly("New Harbor"), isHidden: isLocallyHidden });
    assert.equal(mRenUndo.unblock.some((u) => u.title === "New Harbor"), true, "Undo must restore renamed row");

    // 2. Archiving failed worker while its failed attempt remains keeps row hidden; answering ask keeps hidden; new failed turn returns; Undo restores.
    resetAttentionLocal();
    const workId = "wrk-r12-arc";
    const workerId = "ag-r12-arc";
    const askId = "ag-r12-ask";
    const title = "Ledger Archive Case";
    const mkDual = ({ includeFailedWorker, hasAsk, turnId = "t-arc-1" }) => {
      const members = [];
      if (includeFailedWorker) {
        members.push(makeMember(makeAgent(workerId, {
          status: "error",
          errorTurnId: turnId,
          lastError: "Disk full on ledger",
          updatedAt: new Date(NOW - 20_000).toISOString(),
          labels: { role: "worker", lane: "core", team: P, unit: workId, feature: title },
        }), { attention: { tone: "error", reason: "Disk full on ledger" } }));
      }
      if (hasAsk) {
        members.push(makeMember(makeAgent(askId, {
          status: "idle",
          updatedAt: new Date(NOW - 10_000).toISOString(),
          labels: { role: "worker", lane: "core", team: P, unit: workId, feature: title, "needs-you": "pick", "needs-you-reason": "Approve retry?" },
        })));
      }
      return {
        status: makeStatus({
          work: [{
            workId,
            project: P,
            lane: "core",
            state: hasAsk ? "held" : "blocked",
            nextAction: title,
            blockReason: "WORKTREE_CREATE_FAILED",
            dispatch: { attempts: [{ id: "att-r12-arc", agentId: workerId, ts: new Date(NOW - 20_000).toISOString(), outcome: "failed" }] },
          }],
          laneNext: { [`${P}/core`]: [{ id: workId, status: "blocked", goal: title, feature: title }] },
        }),
        views: [makeView([{ id: "core", members }])],
      };
    };

    const mDual = build(mkDual({ includeFailedWorker: true, hasAsk: true }));
    const failDual = mDual.unblock.find((u) => u.title === title && u.kind === "failed");
    assert.ok(failDual);
    const idsDual = dismissUb(failDual);

    // M2: no part of project id, title, worker id, or work id in localStorage.
    const storedLow = JSON.stringify(snapshotAttentionLocal(NOW)).toLowerCase();
    for (const forbidden of [P, title, workerId, workId]) {
      assert.equal(storedLow.includes(forbidden.toLowerCase()), false, `localStorage must not contain "${forbidden}", got: ${storedLow}`);
    }

    // Archive failed worker while failed attempt remains -> still hidden.
    const mArchived = build({ ...mkDual({ includeFailedWorker: false, hasAsk: true }), isHidden: isLocallyHidden });
    assert.equal(mArchived.unblock.some((u) => u.title === title && u.kind === "failed"), false, "archiving failed worker with attempt remaining must stay hidden");
    assert.equal(mArchived.unblock.some((u) => u.title === title && u.kind === "needs-you"), true, "ask stays visible");
    assert.equal(mArchived.dismissedUnblock.length, 1, "dismissed count stays per row");

    // Answer the question -> still hidden.
    const mAnswered = build({ ...mkDual({ includeFailedWorker: false, hasAsk: false }), isHidden: isLocallyHidden });
    assert.equal(mAnswered.unblock.some((u) => u.title === title && u.kind === "failed"), false, "answering question must stay hidden");

    // New failed turn -> comes back.
    const mNewTurn = build({ ...mkDual({ includeFailedWorker: true, hasAsk: false, turnId: "t-arc-2" }), isHidden: isLocallyHidden });
    assert.equal(mNewTurn.unblock.some((u) => u.title === title && u.kind === "failed"), true, "new failed turn must resurface");

    // Undo restores after archive and after answer.
    undismissLocal(idsDual);
    assert.equal(build({ ...mkDual({ includeFailedWorker: false, hasAsk: true }), isHidden: isLocallyHidden }).unblock.some((u) => u.title === title && u.kind === "failed"), true, "Undo must restore archived-worker row");
    assert.equal(build({ ...mkDual({ includeFailedWorker: false, hasAsk: false }), isHidden: isLocallyHidden }).unblock.some((u) => u.title === title && u.kind === "failed"), true, "Undo must restore answered-ask row");

    // Stalled row with work id survives rename.
    resetAttentionLocal();
    const mkStalled = (feature) => {
      const a = makeAgent("ag-r12-stall", {
        status: "running",
        activeTurn: { turnId: "ts", startedAt: new Date(NOW - 30 * 60_000).toISOString() },
        lastActivityAt: new Date(NOW - 30 * 60_000).toISOString(),
        updatedAt: new Date(NOW - 30 * 60_000).toISOString(),
        labels: { role: "worker", lane: "core", team: P, unit: "u-r12-stall", feature },
      });
      return {
        status: makeStatus({
          work: [{ workId: "u-r12-stall", project: P, lane: "core", state: "active", nextAction: feature, dispatch: { attempts: [{ agentId: "ag-r12-stall", ts: new Date(NOW - 30 * 60_000).toISOString() }] } }],
          laneNext: { [`${P}/core`]: [{ id: "u-r12-stall", status: "running", goal: feature, feature }] },
        }),
        views: [makeView([{ id: "core", members: [makeMember(a)] }])],
      };
    };
    const mSt1 = build(mkStalled("Old Stall Name"));
    const ubSt = mSt1.unblock.find((u) => u.kind === "stalled");
    assert.ok(ubSt);
    const idsSt = dismissUb(ubSt);
    assert.equal(build({ ...mkStalled("New Stall Name"), isHidden: isLocallyHidden }).unblock.some((u) => u.kind === "stalled"), false, "stalled row with work id must stay hidden after rename");
    undismissLocal(idsSt);
    assert.equal(build({ ...mkStalled("New Stall Name"), isHidden: isLocallyHidden }).unblock.some((u) => u.kind === "stalled"), true, "Undo must restore stalled row");

    // Legacy round 11 entry with readable project id is dropped on load.
    const dropped = loadAttentionLocal(JSON.stringify({
      snoozed: {},
      dismissed: {
        "floor:ub:sample-proj:h:66852f42fc76f89a": "h:0123456789abcdef",
        "non-floor-keep": "ok",
      },
      unread: [],
    }), NOW);
    assert.equal(dropped, true, "round 11 entry with readable project id must be dropped on load");
    assert.deepEqual(snapshotAttentionLocal(NOW).dismissed, { "non-floor-keep": "ok" });
  } finally {
    resetAttentionLocal();
  }
});

test("round 12 M3: four failures with questions on the first three keep the fourth failure in top 5 (not behind +N more)", () => {
  const members = [];
  const work = [];
  const laneNext = [];
  for (let i = 1; i <= 4; i++) {
    const id = `u-r12-m3-${i}`;
    const feat = `Failure Feature ${i}`;
    const hasAsk = i <= 3;
    members.push(makeMember(makeAgent(`ag-r12-m3-${i}`, {
      status: "error",
      errorTurnId: `t-m3-${i}`,
      lastError: `Disk full ${i}`,
      updatedAt: new Date(NOW - (30 - i) * 1000).toISOString(),
      labels: {
        role: "worker",
        lane: "core",
        team: P,
        unit: id,
        feature: feat,
        ...(hasAsk ? { "needs-you": "pick", "needs-you-reason": `Choose option ${i}` } : {}),
      },
    }), { attention: { tone: "error", reason: `Disk full ${i}` } }));
    work.push({
      workId: id,
      project: P,
      lane: "core",
      state: hasAsk ? "held" : "blocked",
      nextAction: feat,
      dispatch: { attempts: [{ id: `att-m3-${i}`, agentId: `ag-r12-m3-${i}`, ts: new Date(NOW - (30 - i) * 1000).toISOString(), outcome: "failed" }] },
    });
    laneNext.push({ id, status: "blocked", goal: feat, feature: feat });
  }
  const m = build({
    status: makeStatus({ work, laneNext: { [`${P}/core`]: laneNext } }),
    views: [makeView([{ id: "core", members }])],
  });
  const fourthIdx = m.unblock.findIndex((u) => u.title === "Failure Feature 4" && u.kind === "failed");
  assert.ok(fourthIdx >= 0 && fourthIdx < 5, `fourth failure must be inside top 5 (round 10: index 4, not round 11: index 6), got ${fourthIdx} of ${JSON.stringify(m.unblock.map((u) => `${u.kind}:${u.title}`))}`);
  assert.equal(fourthIdx, 4, `expected fourth failure at index 4 (round 10 m7 ordering), got ${fourthIdx}`);
});

test("round 12 M4: PASS text followed by cancelled, errored, or unfinished turn yields no verdict and is not Ready; normal end is Ready", () => {
  const tmpDir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "floor-r12-m4-"));
  const tip = "cafebabe1234567890abcdef1234567890abcdef";
  const branch = "feat/r12-m4";
  const writeLog = (name, events) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return file;
  };
  const reviewer = (id, file) => {
    const base = {
      id,
      title: "Review - Gemini",
      status: "idle",
      labels: { role: "worker", lane: "core", team: P, profile: "Review", unit: "u-r12-m4", "vs.review-branch": branch, "vs.review-tip": tip },
    };
    const res = scanReviewVerdictResult(file, base);
    return { base, res };
  };
  const isReadyWith = (agentObj) => {
    const m = build({
      status: makeStatus({
        work: [{
          workId: "u-r12-m4",
          project: P,
          lane: "core",
          state: "done",
          nextAction: "M4 Unit",
          publish: { state: "unpublished", sha: tip },
          writerProvenance: [{ sha: tip }],
          dispatch: { branch, attempts: [{ agentId: "b-m4", profile: "implement", tip, ts: new Date(NOW - 60_000).toISOString() }] },
        }],
        laneNext: { [`${P}/core`]: [{ id: "u-r12-m4", status: "done", goal: "M4 Unit", feature: "M4 Feature", branch, inRunningVersion: false }] },
      }),
      views: [makeView([{ id: "core", members: [makeMember({ ...agentObj, createdAt: new Date(NOW - 50_000).toISOString(), updatedAt: new Date(NOW - 10_000).toISOString() })] }])],
    });
    return m.readyStrip.some((c) => c.title.includes("M4"));
  };
  try {
    const cancelledFile = writeLog("cancelled.jsonl", [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "status", status: "running", ts: NOW - 49_000 },
      { seq: 4, type: "output", text: `PASS 0/0/0 ${tip}\nLooks good`, ts: NOW - 30_000 },
      { seq: 5, type: "turn_done", stopReason: "cancelled", ts: NOW - 20_000 },
      { seq: 6, type: "status", status: "idle", ts: NOW - 19_000 },
    ]);
    const cancelled = reviewer("rn-r12-cancel", cancelledFile);
    assert.equal(cancelled.res.verdict, null, "cancelled turn must emit no verdict");
    assert.equal(isReadyWith(cancelled.base), false, "cancelled review must not make build Ready");

    const erroredFile = writeLog("errored.jsonl", [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "status", status: "running", ts: NOW - 49_000 },
      { seq: 4, type: "output", text: `PASS 0/0/0 ${tip}\nLooks good`, ts: NOW - 30_000 },
      { seq: 5, type: "error", message: "provider reset", ts: NOW - 25_000 },
      { seq: 6, type: "turn_done", ts: NOW - 20_000 },
      { seq: 7, type: "status", status: "idle", ts: NOW - 19_000 },
    ]);
    const errored = reviewer("rn-r12-err", erroredFile);
    assert.equal(errored.res.verdict, null, "errored turn must emit no verdict");
    assert.equal(isReadyWith(errored.base), false, "errored review must not make build Ready");

    const runningFile = writeLog("running.jsonl", [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "status", status: "running", ts: NOW - 49_000 },
      { seq: 4, type: "output", text: `PASS 0/0/0 ${tip}\nStill writing…`, ts: NOW - 30_000 },
    ]);
    const running = reviewer("rn-r12-run", runningFile);
    assert.equal(running.res.verdict, null, "unfinished turn must emit no verdict");
    assert.equal(isReadyWith(running.base), false, "unfinished review must not make build Ready");

    const okFile = writeLog("ok.jsonl", [
      { seq: 1, type: "created", ts: NOW - 60_000 },
      { seq: 2, type: "input", text: `Review ${tip}`, ts: NOW - 50_000 },
      { seq: 3, type: "status", status: "running", ts: NOW - 49_000 },
      { seq: 4, type: "output", text: `PASS 0/0/0 ${tip}\nAll good`, ts: NOW - 30_000 },
      { seq: 5, type: "turn_done", stopReason: "end_turn", ts: NOW - 20_000 },
      { seq: 6, type: "status", status: "idle", ts: NOW - 19_000 },
    ]);
    const ok = reviewer("rn-r12-ok", okFile);
    assert.equal(ok.res.verdict?.verdict, "PASS");
    assert.equal(ok.res.verdict?.validForStamp, true);
    assert.equal(isReadyWith({ ...ok.base, reviewVerdict: ok.res.verdict }), true, "normal completed PASS must make build Ready");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
