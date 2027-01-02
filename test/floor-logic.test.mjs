import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as shellV2 from "../src/shellV2Logic.ts";
const { applyReviewVerdictsResponse, emptyReviewVerdictCache, parseSchedulerStatus } = shellV2;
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
  indexReviewEvidence,
  mapColsCount,
} from "../src/floorLogic.ts";
const evalUnitTruth = (input) => evaluateUnitTruth({
  ...input,
  evidenceIndex: input.evidenceIndex ?? indexReviewEvidence({
    matchedWorks: input.matchedWorks ?? [],
    allMembers: input.allMembers ?? [],
    reviewVerdicts: input.reviewVerdicts,
  }),
});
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
  // Map tiles remain partitioned by tileState (Live/Blocked/Needs/Ready(built-not-live)/Next-tile),
  // while header counts.moving and counts.next (+ nextSplit) match the deduped work-item drilldowns (idea-4809).
  assert.equal(m.counts.total, m.mapTiles.length);
  assert.equal(m.counts.live, m.mapTiles.filter((t) => t.tileState === "live").length);
  assert.equal(m.counts.blocked, m.mapTiles.filter((t) => t.tileState === "blocked").length);
  assert.equal(m.counts.needs, m.mapTiles.filter((t) => t.tileState === "needs").length);
  assert.equal(m.counts.builtNotLive, m.mapTiles.filter((t) => t.tileState === "ready").length);
  assert.equal(m.counts.moving, m.moving.length);
  assert.equal(m.counts.moving, 3);
  assert.equal(m.counts.next, m.nextSplit.counts.ready);
  assert.equal(m.counts.next, m.nextSplit.ready.length);
  assert.equal(m.counts.nextSplit.total, m.nextUp.length);
  assert.equal(m.counts.next, 1);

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
    reviewVerdicts: {
      "rev-fail": { line: "FAIL 6/4/0 35a4e790e", at: NOW - 5 * 60_000, branch: "feat/calm-rev-fail", unit: "calm-rev-fail" },
      "rev-pass-ready": { line: "PASS 0/0/0 abc1234", at: NOW - 4 * 60_000, branch: "feat/truly-ready", unit: "truly-ready" },
    },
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
  assert.equal(card.stepRatio, null);
  assert.equal(card.stepText, "Running tests");
  assert.deepEqual(card.chunks.map((chunk) => chunk.state), ["now"]);
  assert.equal(card.pieces.length, 0);
  assert.equal(m.inspectors[card.key].stepRatio, null);
  assert.doesNotMatch(card.stepText ?? "", /Step \d+\/\d+/);
});

test("Moving now uses the displayed worker's current run when turn metadata is missing", () => {
  const runStart = NOW - 8 * 60_000;
  const featureStart = NOW - 24 * 60 * 60_000;
  const worker = makeAgent("review-live", {
    labels: { profile: "Review", unit: "check-guard", feature: "Guard hardening" },
    createdAt: new Date(featureStart).toISOString(),
  });
  const input = {
    status: makeStatus({ work: [{
      workId: "check-guard", project: P, lane: "core", state: "review",
      dispatch: { attempts: [
        { profile: "Review", agentId: "review-old", ts: new Date(featureStart).toISOString(), outcome: "failed" },
        { profile: "Review", agentId: worker.id, ts: new Date(runStart).toISOString() },
      ] },
    }] }),
    views: [makeView([{ id: "core", members: [makeMember(worker, { agentType: "review" })] }])],
  };
  const findCard = () => build(input).moving.find((item) => item.agentId === worker.id);
  const card = findCard();
  assert.equal(card?.turnStartedAt, runStart);
  assert.equal(card.turnElapsedText, "8 min");
  assert.equal(card.startedAt, featureStart);

  input.status.work[0].dispatch.attempts[1].ts = new Date(NOW + 60_000).toISOString();
  assert.equal(findCard()?.turnElapsedText, null, "omit the turn age when no credible timestamp is available");
});

test("Moving now counts a live manual review after scheduler failures once", () => {
  const previous = makeAgent("review-8", {
    status: "error", labels: { profile: "Review", unit: "guard-check", "vs.scheduler-attempt": "attempt-8" },
  });
  const current = makeAgent("review-9", {
    labels: { profile: "Review", unit: "guard-check", "vs.review-branch": "guard-branch" },
  });
  const other = makeAgent("review-other", {
    status: "error", labels: { profile: "Review", unit: "other-check", "vs.review-branch": "guard-branch" },
  });
  const model = build({
    status: makeStatus({ work: [{
      workId: "guard-check", project: P, lane: "core", state: "review",
      dispatch: { branch: "guard-branch", attempts: Array.from({ length: 8 }, (_, i) => ({
        id: `attempt-${i + 1}`, profile: "Review", agentId: `scheduled-${i + 1}`,
        ts: new Date(NOW - (i + 1) * 60_000).toISOString(), outcome: "failed",
      })) },
    }] }),
    views: [makeView([{ id: "core", members: [previous, current, other].map((agent) => makeMember(agent, { agentType: "review" })) }])],
  });
  const card = model.moving.find((item) => item.agentId === current.id);
  assert.equal(card?.checkLoopLabel, "Check 9 · failed 8 times");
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
    reviewVerdicts: {
      "rev-sib-fail": { line: "FAIL 1/0/0 aaa1111", at: NOW - 10 * 60_000, branch: "feat/u-fail", unit: "u-fail" },
      "rev-sib-pass": { line: "PASS 0/0/0 bbb2222", at: NOW - 2 * 60_000, branch: "feat/u-pass", unit: "u-pass" },
      "rev-other-fail": { line: "FAIL 2/0/0 ddd4444", at: NOW - 1 * 60_000, branch: "feat/o-fail", unit: "o-fail" },
      "rev-other-pass": { line: "PASS 0/0/0 ccc3333", at: NOW - 8 * 60_000, branch: "feat/o-pass", unit: "o-pass" },
      "rev-stale-tip": { line: "PASS 0/0/0 1111111", at: NOW - 5 * 60_000, branch: "feat/stale", unit: "u-stale-tip" },
    },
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
          mkRev("r-fail-a", "", { unit: "unit-a", "vs.review-branch": "feat/shared", "vs.review-tip": "aaa1111" }, 10),
          mkRev("r-pass-b", "", { unit: "unit-b", "vs.review-branch": "feat/shared", "vs.review-tip": "aaa1111" }, 1),
        ],
        reviewVerdicts: {
          "r-fail-a": { line: "FAIL 1/0/0 aaa1111", at: NOW - 10 * 60_000, branch: "feat/shared", unit: "unit-a" },
          "r-pass-b": { line: "PASS 0/0/0 aaa1111", at: NOW - 1 * 60_000, branch: "feat/shared", unit: "unit-b" },
        },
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
          mkRev("r-other-br", "", { unit: "unit-br", "vs.review-branch": "feat/other", "vs.review-tip": "bbb2222" }, 1),
        ],
        reviewVerdicts: {
          "r-other-br": { line: "PASS 0/0/0 bbb2222", at: NOW - 1 * 60_000, branch: "feat/other", unit: "unit-br" },
        },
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
          mkRev("r-old-tip", "", { unit: "unit-tip", "vs.review-branch": "feat/tip", "vs.review-tip": "aaaaaaa" }, 1),
        ],
        reviewVerdicts: {
          "r-old-tip": { line: "PASS 0/0/0 aaaaaaa", at: NOW - 1 * 60_000, branch: "feat/tip", unit: "unit-tip" },
        },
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
          mkRev("r-self-tip", "", { unit: "unit-no-prov", "vs.review-branch": "feat/np", "vs.review-tip": "ccccccc" }, 1),
        ],
        reviewVerdicts: {
          "r-self-tip": { line: "PASS 0/0/0 ccccccc", at: NOW - 1 * 60_000, branch: "feat/np", unit: "unit-no-prov" },
        },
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
          mkRev("r-ok", "", { unit: "unit-ok", "vs.review-branch": "feat/ok", "vs.review-tip": "1234567" }, 1),
        ],
        reviewVerdicts: {
          "r-ok": { line: "PASS 0/0/0 1234567", at: NOW - 1 * 60_000, branch: "feat/ok", unit: "unit-ok" },
        },
      },
      expect: { state: "ready", verdict: "pass", isReady: true, isLive: false },
    },
  ];

  for (const tc of cases) {
    const got = evalUnitTruth(tc.input);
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
      name: "H3: reviewer stamped for A saying PASS 0/0/0 B is unusable (ignored -> Needs review, never Ready)",
      feature: "H3 Mismatched Sha",
      tileStatus: "Needs review",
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
      name: "H2: no writer tip, no unit label, unique branch, valid FAIL, no newer build -> In review",
      feature: "H2 Calm Dead Runner Fail",
      tileStatus: "In review",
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
      name: "H2: branch shared by two units -> stays In review (shared branch failed)",
      feature: "H2 Shared Branch",
      tileStatus: "In review",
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
    reviewVerdicts: {
      "r-h3-bad": { line: "PASS 0/0/0 bbbbbbb2222222", at: NOW - 5 * 60_000, branch: "feat/h3-bad", unit: "w-h3-bad", assignedTip: "aaaaaaa1111111" },
      "r-h3-good": { line: "PASS 0/0/0 ccccccc3333333", at: NOW - 5 * 60_000, branch: "feat/h3-good", unit: "w-h3-good", assignedTip: "ccccccc3333333" },
      "rn-0e4ec29c62ff": { line: "FAIL 1/0/0 7dd1e0016c1bb3cda6c86d68ce34bbff3b1a7023", at: NOW - 15 * 60_000, branch: "solid-w39-calm-dead-runner", assignedTip: "7dd1e0016c1bb3cda6c86d68ce34bbff3b1a7023", startedAt: NOW - 20 * 60_000 },
      "r-h2-pass": { line: "PASS 0/0/0 9999999", at: NOW - 15 * 60_000, branch: "feat/h2-pass", assignedTip: "9999999abcdef0", startedAt: NOW - 20 * 60_000 },
      "r-h2-rebuilt": { line: "FAIL 1/0/0 8888888", at: NOW - 15 * 60_000, branch: "feat/h2-rebuilt", assignedTip: "8888888abcdef0", startedAt: NOW - 20 * 60_000 },
      "r-h2-shared": { line: "FAIL 1/0/0 7777777", at: NOW - 15 * 60_000, branch: "feat/h2-shared", assignedTip: "7777777abcdef0", startedAt: NOW - 20 * 60_000 },
      "r-m1-fail": { line: "FAIL 1/0/0 ddddddd4444444", at: NOW - 5 * 60_000, branch: "feat/m1-fail", unit: "w-m1-fail", assignedTip: "ddddddd4444444" },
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
  })));
  const statusWithVerdicts = {
    ...status,
    reviewVerdicts: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [
      `rn-calm-${i}`,
      { line: `FAIL 1/0/0 abcdef${i}000000`, at: NOW - (90 - i) * 60_000 },
    ])),
  };
  const activeBuilder = makeMember(makeAgent("rn-calm-b", {
    status: "idle",
    title: `Solid485 · fix ${branch}`,
    createdAt: new Date(NOW - 100 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 95 * 60_000).toISOString(),
    labels: { role: "worker", lane: "solid", team: P, profile: "Implement", branch },
  }));
  const m = build({ status: statusWithVerdicts, views: [makeView([{ id: "solid", members: [activeBuilder, ...revMembers] }])] });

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
  assert.equal(moving.failedChecks, 8, "8 prior recorded FAIL verdicts counted without lastMessage");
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
  const shaRes = evalUnitTruth({
    pieceKey: "sha:9988776",
    matchedWorks: [],
    historyUnits,
    historyIndex,
    allMembers: [],
  });
  const shaFull = evalUnitTruth({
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
  });
  const revFail = makeAgent("rn-r7fail", {
    status: "idle",
    provider: "gemini",
    updatedAt: new Date(NOW - 1_000).toISOString(),
    labels: { role: "worker", profile: "Review", unit: "r7-fail", "vs.review-tip": "bbbb111122223333444455556666777788889999", "vs.review-branch": "feat/r7-fail" },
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
    reviewVerdicts: {
      "rn-r7pass": { line: `PASS 0/0/0 ${sha}`, at: NOW - 1_000, branch: "feat/r7-ready", unit: "r7-ready" },
      "rn-r7fail": { line: "FAIL 1/0/0 bbbb111122223333444455556666777788889999", at: NOW - 1_000, branch: "feat/r7-fail", unit: "r7-fail" },
    },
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

  // idea-4809 + idea-4829: captured 12-27 snapshot has no unitIds on its 7 promises.
  // One stale part-landed promise whose tile is already confirmed 15/15 live/built with no
  // contradicting older-revision work (prop-d56fb784 Timeline Redux) is cleared from
  // nextSplit.unknown; prop-abb052f4 (Try/Ship, rev 2 awaiting-start with no rev 2 evidence,
  // only an untagged history unit) stays unknown alongside the 5 other unlinked/needs-review
  // promises (5 confirmed ready laneNext rows remain).
  assert.equal(m.counts.next, 5);
  assert.equal(m.counts.nextSplit.ready, 5);
  assert.equal(m.counts.nextSplit.held, 55);
  assert.equal(m.counts.nextSplit.waiting, 0);
  assert.equal(m.counts.nextSplit.owner, 0);
  assert.equal(m.counts.nextSplit.unknown, 6);
  assert.equal(m.counts.nextSplit.total, m.nextUp.length);
  assert.equal(m.counts.next, m.nextSplit.ready.length);
  assert.equal(m.counts.live, 54);
  assert.equal(m.counts.moving, m.moving.length);
  assert.equal(m.counts.moving, 1);
  assert.equal(m.counts.blocked, 10);
  assert.equal(m.counts.needs, 0);
  assert.equal(m.counts.builtNotLive, 0);
  const nextTiles = m.mapTiles.filter((t) => t.tileState === "next");
  for (const t of nextTiles) {
    assert.equal(isForbiddenNextStatus(t.statusText), false, `Tile "${t.title}" with status "${t.statusText}" must not be counted in Next`);
  }
  assert.equal(m.mapTiles.find((t) => t.title === "Calm Restarts S5")?.tileState, "landed");
  assert.equal(m.mapTiles.find((t) => t.title === "Storybook works from an Obsidian vault")?.tileState, "landed");
  // Live, Blocked, Needs, and built-not-live keep tileState meanings; Moving and Next match their deduped lists.
  assert.equal(m.counts.live, m.mapTiles.filter((t) => t.tileState === "live").length);
  assert.equal(m.counts.blocked, m.mapTiles.filter((t) => t.tileState === "blocked").length);
  assert.equal(m.counts.needs, m.mapTiles.filter((t) => t.tileState === "needs").length);
  assert.equal(m.counts.builtNotLive, m.mapTiles.filter((t) => t.tileState === "ready").length);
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

test("round 9 H1: newer unrecorded or unknown review never falls back to an older PASS", () => {
  const tip = "aaa1111deadbeef";
  const olderPass = makeAgent("rev-old-pass", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 120_000).toISOString(),
    updatedAt: new Date(NOW - 90_000).toISOString(),
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r9-h1", branch: "feat/r9-h1", "vs.review-tip": tip, feature: "Stale Ready Feature" },
  });
  const newerTrunc = makeAgent("rev-new-trunc", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    lastMessage: `PASS 0/0/0 ${tip}`,
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r9-h1", branch: "feat/r9-h1", "vs.review-tip": tip, feature: "Stale Ready Feature" },
  });
  const status = makeStatus({
    reviewVerdicts: {
      "rev-old-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 90_000 },
    },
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
  assert.equal(mTrunc.readyStrip.some((r) => r.title.includes("Stale Ready Feature")), false, "unrecorded newer review must block Ready");
  assert.equal(tileTrunc.tileState, "needs-review");
  assert.equal(tileTrunc.statusText, "In review");
  assert.match(tileTrunc.stepText ?? "", /unknown|still in review/i);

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
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-prov", branch: "feat/prov", "vs.review-tip": "oldtip0000", feature: "Prov Feature" },
  });
  const res = evalUnitTruth({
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
    reviewVerdicts: { "rev-old-sha": { line: "PASS 0/0/0 oldtip0000", at: NOW - 10_000 } },
  });
  assert.equal(res.writerTip, "newtip1111");
  assert.equal(res.isReady, false, "PASS for old SHA must NOT satisfy newer writerProvenance tip");
});

test("round 10 H1: metadata update on older PASS never beats newer unrecorded review; scheduler unparseable is unknown", () => {
  const tip = "bbb2222deadbeef";
  const olderPassMetaBumped = makeAgent("rev-r10-old-pass", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 180_000).toISOString(),
    lastPromptAt: new Date(NOW - 170_000).toISOString(),
    updatedAt: new Date(NOW - 5_000).toISOString(), // metadata bump AFTER newer unrecorded review
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r10-h1", branch: "feat/r10-h1", "vs.review-tip": tip, feature: "Meta Bumped Feature" },
  });
  const newerTrunc = makeAgent("rev-r10-new-trunc", {
    status: "idle",
    agentType: "review",
    createdAt: new Date(NOW - 60_000).toISOString(),
    lastPromptAt: new Date(NOW - 55_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    labels: { role: "worker", profile: "review", lane: "core", team: P, unit: "u-r10-h1", branch: "feat/r10-h1", "vs.review-tip": tip, feature: "Meta Bumped Feature" },
  });
  const status = makeStatus({
    reviewVerdicts: {
      "rev-r10-old-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 170_000 },
    },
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
  const unpTruth = evalUnitTruth({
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

test("round 10: numeric Map Inspect order, job-scoped card, stalled reason, and urgent Unblock", () => {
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

  assert.deepEqual(card.pieces, [], "the job has no recorded substeps");
  assert.deepEqual(card.chunks.map((chunk) => chunk.state), ["now"]);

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

test("round 13 H1/M1/M2: Floor uses only status.reviewVerdicts (never lastMessage), and running/unrecorded/wrong-tip/cancelled are not Ready", () => {
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const otherTip = "9999ffff8888eeee7777dddd6666cccc5555bbbb";
  const branch = "feat/r13-verdict";
  const unitId = "u-r13-verdict";
  const checkReady = (agentObj, reviewVerdicts) => {
    const m = build({
      status: makeStatus({
        ...(reviewVerdicts ? { reviewVerdicts } : {}),
        work: [{
          workId: unitId,
          project: P,
          lane: "core",
          state: "done",
          nextAction: "R13 Verdict Unit",
          publish: { state: "unpublished", sha: tip },
          writerProvenance: [{ sha: tip }],
          dispatch: { branch, attempts: [{ agentId: "b-r13", profile: "implement", tip, ts: new Date(NOW - 60_000).toISOString() }] },
        }],
        laneNext: { [`${P}/core`]: [{ id: unitId, status: "done", goal: "R13 Verdict Unit", feature: "R13 Verdict Feature", branch, inRunningVersion: false }] },
      }),
      views: [makeView([{ id: "core", members: [makeMember(agentObj, { agentType: "review" })] }])],
    });
    const tile = m.mapTiles.find((t) => t.title === "R13 Verdict Feature");
    return {
      ready: m.readyStrip.some((c) => c.title.includes("R13 Verdict")),
      statusText: tile?.statusText ?? "",
    };
  };
  const revBase = (id, over = {}) => makeAgent(id, {
    status: "idle",
    title: "Review - Gemini",
    createdAt: new Date(NOW - 50_000).toISOString(),
    updatedAt: new Date(NOW - 10_000).toISOString(),
    labels: { role: "worker", lane: "core", team: P, profile: "Review", unit: unitId, "vs.review-branch": branch, "vs.review-tip": tip },
    ...over,
  });

  // Recorded FAIL with later PASS text in lastMessage -> NOT Ready, Review failed.
  const failWithPassMsg = checkReady(
    revBase("rn-r13-fail", { lastMessage: `PASS 0/0/0 ${tip}\nLooks good` }),
    { "rn-r13-fail": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 15_000, branch, unit: unitId } },
  );
  assert.equal(failWithPassMsg.ready, false, "recorded FAIL with PASS lastMessage must not be Ready");
  assert.equal(failWithPassMsg.statusText, "Review failed");

  // Recorded PASS for exact tip (no lastMessage) -> Ready.
  const passExact = checkReady(
    revBase("rn-r13-pass"),
    { "rn-r13-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 15_000, branch, unit: unitId } },
  );
  assert.equal(passExact.ready, true, "recorded PASS for exact tip must be Ready");

  // Recorded PASS for another commit -> NOT Ready.
  const passOther = checkReady(
    revBase("rn-r13-other"),
    { "rn-r13-other": { line: `PASS 0/0/0 ${otherTip}`, at: NOW - 15_000, branch, unit: unitId } },
  );
  assert.equal(passOther.ready, false, "recorded PASS for another commit must not be Ready");

  // No recorded entry (even with PASS lastMessage) -> NOT Ready (still in review).
  const noRecord = checkReady(
    revBase("rn-r13-none", { lastMessage: `PASS 0/0/0 ${tip}` }),
    {},
  );
  assert.equal(noRecord.ready, false, "no recorded entry must not be Ready");
  assert.equal(noRecord.statusText, "In review");

  // Running reviewer (even with prior recorded PASS) -> NOT Ready.
  const runningRev = checkReady(
    revBase("rn-r13-run", { status: "running", lastMessage: `PASS 0/0/0 ${tip}` }),
    { "rn-r13-run": { line: `PASS 0/0/0 ${tip}`, at: NOW - 15_000, branch, unit: unitId } },
  );
  assert.equal(runningRev.ready, false, "running reviewer must not be Ready");

  // Cancelled with PASS text and requiresAttention: true (no recorded entry) -> NOT Ready.
  const cancelledAttn = checkReady(
    revBase("rn-r13-cancel", { requiresAttention: true, attentionReason: "finished", lastMessage: `PASS 0/0/0 ${tip}` }),
    {},
  );
  assert.equal(cancelledAttn.ready, false, "cancelled reviewer with PASS lastMessage and requiresAttention must not be Ready");

  // Client status reader drops malformed reviewVerdicts entries and keeps valid ones.
  const parsed = parseSchedulerStatus({
    projects: {},
    work: [],
    reviewVerdicts: {
      good: { line: `PASS 0/0/0 ${tip}`, at: NOW },
      badLineType: { line: 42, at: NOW },
      badMultiline: { line: `PASS 0/0/0 ${tip}\nextra`, at: NOW },
      badAtType: { line: `PASS 0/0/0 ${tip}`, at: "now" },
      badAtNeg: { line: `PASS 0/0/0 ${tip}`, at: -1 },
      badNull: null,
    },
  });
  assert.deepEqual(parsed?.reviewVerdicts, { good: { line: `PASS 0/0/0 ${tip}`, at: NOW } });
});

test("round 13 M3: 201 events in one row and 2 events with storage full both stay hidden after Dismiss and reload", () => {
  const mkManyEventsModel = (count, isHiddenFn) => {
    const members = Array.from({ length: count }, (_, i) =>
      makeMember(makeAgent(`ag-r13-m3-${i}`, {
        status: "error",
        errorTurnId: `turn-${i}`,
        lastError: `Error ${i}`,
        labels: { role: "worker", lane: "core", team: P, "vs.work-id": "u-r13-m3", unit: "u-r13-m3", feature: "R13 Many Events" },
      })),
    );
    return build({
      status: makeStatus({
        work: [{
          workId: "u-r13-m3",
          project: P,
          lane: "core",
          state: "blocked",
          nextAction: "R13 Many Events",
          dispatch: {
            attempts: Array.from({ length: count }, (_, i) => ({
              id: `att-r13-m3-${i}`,
              agentId: `ag-r13-m3-${i}`,
              ts: new Date(NOW - (count - i) * 1000).toISOString(),
              outcome: "failed",
            })),
          },
        }],
        laneNext: { [`${P}/core`]: [{ id: "u-r13-m3", status: "blocked", goal: "R13 Many Events", feature: "R13 Many Events" }] },
      }),
      views: [makeView([{ id: "core", members }])],
      ...(isHiddenFn ? { isHidden: isHiddenFn } : {}),
    });
  };

  resetAttentionLocal();
  try {
    // 201 events in one row
    const initial201 = mkManyEventsModel(201);
    const ub201 = initial201.unblock.find((u) => u.title === "R13 Many Events" && u.kind === "failed");
    assert.ok(ub201 && ub201.dismissEntries.length >= 201, `expected >=201 dismiss entries, got ${ub201?.dismissEntries?.length}`);
    for (const e of ub201.dismissEntries) dismissLocal(e.id, e.signature);
    const saved201 = JSON.stringify(snapshotAttentionLocal(NOW));
    resetAttentionLocal();
    loadAttentionLocal(saved201, NOW);
    const afterReload201 = mkManyEventsModel(201, (id, sig) => isLocallyHidden(id, sig, NOW));
    assert.equal(afterReload201.unblock.some((u) => u.title === "R13 Many Events"), false, "201-event row must stay hidden after reload");
    assert.equal(afterReload201.dismissedUnblock.some((u) => u.title === "R13 Many Events"), true);

    // 2 events with storage already full (2000 entries, older event of row at index 0)
    resetAttentionLocal();
    const initial2 = mkManyEventsModel(2);
    const ub2 = initial2.unblock.find((u) => u.title === "R13 Many Events" && u.kind === "failed");
    assert.ok(ub2 && ub2.dismissEntries.length >= 2);
    // Pre-fill storage with older entry of the row FIRST, then 1999 filler entries -> 2000 total.
    const fullSeed = { [ub2.dismissEntries[0].id]: ub2.dismissEntries[0].signature };
    for (let i = 0; i < 1999; i++) {
      fullSeed[`floor:ub:h:${String(i).padStart(16, "0")}`] = `h:${String(i).padStart(16, "a")}`;
    }
    loadAttentionLocal(JSON.stringify({ snoozed: {}, dismissed: fullSeed, unread: [] }), NOW);
    // Re-dismiss all entries of the row (simulating clicking Dismiss on the row when storage is full).
    for (const e of ub2.dismissEntries) dismissLocal(e.id, e.signature);
    const saved2 = JSON.stringify(snapshotAttentionLocal(NOW));
    resetAttentionLocal();
    loadAttentionLocal(saved2, NOW);
    const afterReload2 = mkManyEventsModel(2, (id, sig) => isLocallyHidden(id, sig, NOW));
    assert.equal(afterReload2.unblock.some((u) => u.title === "R13 Many Events"), false, "2-event row with full storage must stay hidden after reload");
    assert.equal(afterReload2.dismissedUnblock.some((u) => u.title === "R13 Many Events"), true);
  } finally {
    resetAttentionLocal();
  }
});

test("round 13 M4: dismissing compiler error then adding another worker's fixture error shows fixture error in Unblock and Inspect", () => {
  resetAttentionLocal();
  try {
    const compilerWorker = makeMember(makeAgent("ag-r13-compile", {
      status: "error",
      errorTurnId: "turn-compile-1",
      lastError: "BUILD_FAILED: TypeScript compiler error in foo.ts",
      labels: { role: "worker", lane: "core", team: P, "vs.work-id": "u-r13-m4", unit: "u-r13-m4", feature: "R13 M4 Reason" },
    }));
    const mkModel = (members, isHiddenFn) => build({
      status: makeStatus({
        work: [{
          workId: "u-r13-m4",
          project: P,
          lane: "core",
          state: "blocked",
          nextAction: "R13 M4 Reason",
          dispatch: {
            attempts: members.map((m, i) => ({
              id: `att-r13-m4-${i}`,
              agentId: m.agent.id,
              ts: new Date(NOW - (10 - i) * 1000).toISOString(),
              outcome: "failed",
            })),
          },
        }],
        laneNext: { [`${P}/core`]: [{ id: "u-r13-m4", status: "blocked", goal: "R13 M4 Reason", feature: "R13 M4 Reason" }] },
      }),
      views: [makeView([{ id: "core", members }])],
      ...(isHiddenFn ? { isHidden: isHiddenFn } : {}),
    });

    const before = mkModel([compilerWorker]);
    const beforeUb = before.unblock.find((u) => u.title === "R13 M4 Reason" && u.kind === "failed");
    assert.ok(beforeUb);
    for (const e of beforeUb.dismissEntries) dismissLocal(e.id, e.signature);

    const fixtureWorker = makeMember(makeAgent("ag-r13-fixture", {
      status: "error",
      errorTurnId: "turn-fixture-2",
      lastError: "Fixture mismatch while loading seed snapshot",
      labels: { role: "worker", lane: "core", team: P, "vs.work-id": "u-r13-m4", unit: "u-r13-m4", feature: "R13 M4 Reason" },
    }));
    const after = mkModel([compilerWorker, fixtureWorker], (id, sig) => isLocallyHidden(id, sig, NOW));
    const afterUb = after.unblock.find((u) => u.title === "R13 M4 Reason" && u.kind === "failed");
    assert.ok(afterUb, "row must resurface for the new worker's error");
    const afterInsp = after.inspectors[afterUb.key];
    assert.ok(afterInsp);
    assert.match(afterUb.reason ?? "", /fixture mismatch/i, `Unblock should show fixture error, got: ${afterUb.reason}`);
    assert.equal(afterInsp.reason, afterUb.reason, "Inspect and Unblock must agree on the new failure reason");

    // Row-level reason/reasonCode and dismissed work item codes are also excluded when another event is dismissed.
    const wCompile = {
      workId: "u-r13-m4-wcompile",
      project: P,
      lane: "core",
      state: "blocked",
      nextAction: "R13 M4 Two Works",
      blockReason: "BUILD_FAILED: TypeScript compiler error",
      dispatch: { attempts: [{ id: "att-wc-1", agentId: "ag-wc-1", ts: new Date(NOW - 10_000).toISOString(), outcome: "failed" }] },
    };
    const wFixture = {
      workId: "u-r13-m4-wfixture",
      project: P,
      lane: "core",
      state: "blocked",
      nextAction: "R13 M4 Two Works",
      blockReason: "Fixture mismatch in snapshot",
      dispatch: { attempts: [{ id: "att-wf-1", agentId: "ag-wf-1", ts: new Date(NOW - 5_000).toISOString(), outcome: "failed" }] },
    };
    const mkTwo = (works, isHiddenFn) => build({
      status: makeStatus({
        work: works,
        laneNext: { [`${P}/core`]: works.map((w) => ({ id: w.workId, status: "blocked", goal: "R13 M4 Two Works", feature: "R13 M4 Two Works" })) },
      }),
      views: [makeView([{ id: "core", members: [] }])],
      ...(isHiddenFn ? { isHidden: isHiddenFn } : {}),
    });
    const mTwoBefore = mkTwo([wCompile]);
    const ubTwoBefore = mTwoBefore.unblock.find((u) => u.title === "R13 M4 Two Works" && u.kind === "failed");
    assert.ok(ubTwoBefore);
    for (const e of ubTwoBefore.dismissEntries) dismissLocal(e.id, e.signature);
    const mTwoAfter = mkTwo([wCompile, wFixture], (id, sig) => isLocallyHidden(id, sig, NOW));
    const ubTwoAfter = mTwoAfter.unblock.find((u) => u.title === "R13 M4 Two Works" && u.kind === "failed");
    assert.ok(ubTwoAfter);
    const inspTwoAfter = mTwoAfter.inspectors[ubTwoAfter.key];
    assert.match(ubTwoAfter.reason ?? "", /fixture mismatch/i, `expected fixture reason from active work item, got: ${ubTwoAfter.reason}`);
    assert.equal(inspTwoAfter.reason, ubTwoAfter.reason, "Inspect and Unblock must agree");
  } finally {
    resetAttentionLocal();
  }
});

test("round 17 M1: applyReviewVerdictsResponse keeps ref on same rev, replaces on new map, guards older server and project switch", () => {
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const initialMap = {
    a: { line: `PASS 0/0/0 ${tip}`, at: 100, unit: "u-a" },
    b: { line: `FAIL 1/0/0 ${tip}`, at: 200 },
  };
  const step1 = applyReviewVerdictsResponse(emptyReviewVerdictCache("proj-a"), "proj-a", {
    reviewVerdictsRev: "rev-1",
    reviewVerdicts: initialMap,
  });
  assert.equal(step1.cache.projectId, "proj-a");
  assert.equal(step1.cache.rev, "rev-1");
  assert.equal(step1.cache.map, initialMap);
  assert.equal(step1.statusPatch.reviewVerdicts, initialMap);
  assert.equal(step1.statusPatch.reviewVerdictsStale, false);

  // Same rev, no map sent: keeps the exact same map object reference.
  const sameRev = applyReviewVerdictsResponse(step1.cache, "proj-a", {
    reviewVerdictsRev: "rev-1",
  });
  assert.equal(sameRev.cache, step1.cache);
  assert.equal(sameRev.cache.map, initialMap);
  assert.equal(sameRev.statusPatch.reviewVerdicts, initialMap);
  assert.equal(sameRev.statusPatch.reviewVerdictsStale, false);

  // Missing verdicts and missing rev (older server): must not wipe kept map, marks stale, next request asks for everything.
  const olderServer = applyReviewVerdictsResponse(step1.cache, "proj-a", {});
  assert.equal(olderServer.cache.map, initialMap);
  assert.equal(olderServer.cache.rev, "");
  assert.equal(olderServer.statusPatch.reviewVerdicts, initialMap);
  assert.equal(olderServer.statusPatch.reviewVerdictsStale, true);

  // A different advertised revision invalidates the old snapshot even if the new map was missing.
  const mismatched = applyReviewVerdictsResponse(step1.cache, "proj-a", { reviewVerdictsRev: "rev-other" });
  assert.equal(mismatched.cache.map, undefined);
  assert.equal(mismatched.cache.rev, "");
  assert.equal(mismatched.statusPatch.reviewVerdicts, undefined);
  assert.equal(mismatched.statusPatch.reviewVerdictsStale, true);

  // Full map in answer REPLACES kept map (removed verdict disappears) and clears stale.
  const replacedMap = { c: { line: `PASS 0/0/0 ${tip}`, at: 250 } };
  const replaced = applyReviewVerdictsResponse(step1.cache, "proj-a", {
    reviewVerdictsRev: "rev-2",
    reviewVerdicts: replacedMap,
  });
  assert.equal(replaced.cache.rev, "rev-2");
  assert.equal(replaced.cache.map, replacedMap);
  assert.equal(replaced.cache.map.a, undefined);
  assert.equal(replaced.statusPatch.reviewVerdictsStale, false);

  // Empty map in answer with rev REPLACES kept map with empty map.
  const emptied = applyReviewVerdictsResponse(replaced.cache, "proj-a", {
    reviewVerdictsRev: "rev-empty",
    reviewVerdicts: {},
  });
  assert.equal(emptied.cache.rev, "rev-empty");
  assert.deepEqual(emptied.cache.map, {});
  assert.equal(emptied.statusPatch.reviewVerdictsStale, false);

  // Project switch never leaks previous project's map under the new project; never received = undefined (unavailable) and stale.
  const switched = applyReviewVerdictsResponse(step1.cache, "proj-b", {});
  assert.equal(switched.cache.projectId, "proj-b");
  assert.equal(switched.cache.rev, "");
  assert.equal(switched.cache.map, undefined);
  assert.equal(switched.statusPatch.reviewVerdicts, undefined);
  assert.equal(switched.statusPatch.reviewVerdictsStale, true);
});

test("round 14 M1 / round 17 M2: parseSchedulerStatus preserves optional branch, profile, and unit and tolerates their absence", () => {
  const tip = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const parsed = parseSchedulerStatus({
    projects: {},
    work: [],
    reviewVerdictsRev: "abc123",
    reviewVerdicts: {
      full: { line: `FAIL 0/1/0 ${tip}`, at: 100, branch: "feat/a", profile: "Review - Gemini", unit: "  u-1  " },
      bare: { line: `PASS 0/0/0 ${tip}`, at: 200 },
      bad: { line: `PASS 0/0/0 ${tip}`, at: 300, branch: 123, profile: "   ", unit: "  " },
    },
  });
  assert.equal(parsed?.reviewVerdictsRev, "abc123");
  assert.deepEqual(parsed?.reviewVerdicts, {
    full: { line: `FAIL 0/1/0 ${tip}`, at: 100, branch: "feat/a", profile: "Review - Gemini", unit: "u-1" },
    bare: { line: `PASS 0/0/0 ${tip}`, at: 200 },
    bad: { line: `PASS 0/0/0 ${tip}`, at: 300 },
  });
  // Explicit empty map is preserved so a truncated/wiped log clears the client map.
  const emptyParsed = parseSchedulerStatus({ projects: {}, work: [], reviewVerdictsRev: "rev-0", reviewVerdicts: {} });
  assert.deepEqual(emptyParsed?.reviewVerdicts, {});
  assert.equal(emptyParsed?.reviewVerdictsRev, "rev-0");
});

test("round 14 M1: archiving a reviewer preserves recorded verdicts without letting UX/wrong-branch/wrong-tip/shared-branch leak", () => {
  const tip = "aaa1111";
  const otherTip = "bbb2222";
  const mkRev = (id, labels, ageMin, over = {}) => makeMember(
    makeAgent(id, {
      status: "idle",
      agentType: "review",
      createdAt: new Date(NOW - (ageMin + 5) * 60_000).toISOString(),
      updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
      lastUserMessageAt: new Date(NOW - ageMin * 60_000).toISOString(),
      labels: { profile: "Review", ...labels },
      ...over,
    }),
    { agentType: "review" },
  );
  const baseWork = (id, br, sha) => ({
    workId: id,
    project: P,
    lane: "core",
    state: "done",
    writerProvenance: [{ sha }],
    dispatch: { branch: br, attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
  });

  // 1. Older PASS (live) + newer FAIL (archived/off-roster) -> still review-failed
  const failArchived = evalUnitTruth({
    pieceKey: "next:core:u-m1-fail",
    planUnit: { id: "u-m1-fail", status: "done", branch: "feat/m1-fail", inRunningVersion: false },
    matchedWorks: [baseWork("u-m1-fail", "feat/m1-fail", tip)],
    historyUnits: [{ unit: "u-m1-fail", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-pass", { unit: "u-m1-fail", "vs.review-branch": "feat/m1-fail", "vs.review-tip": tip }, 10)],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/m1-fail", profile: "Review - Gemini" },
      "r-fail-gone": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/m1-fail", profile: "Review - Gemini" },
    },
  });
  assert.equal(failArchived.state, "review-failed", "archiving the failed reviewer must keep review-failed");

  // 2. Older FAIL (live) + newer PASS (archived/off-roster) -> still ready
  const passArchived = evalUnitTruth({
    pieceKey: "next:core:u-m1-pass",
    planUnit: { id: "u-m1-pass", status: "done", branch: "feat/m1-pass", inRunningVersion: false },
    matchedWorks: [baseWork("u-m1-pass", "feat/m1-pass", tip)],
    historyUnits: [{ unit: "u-m1-pass", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-fail", { unit: "u-m1-pass", "vs.review-branch": "feat/m1-pass", "vs.review-tip": tip }, 10)],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/m1-pass", profile: "Review" },
      "r-pass-gone": { line: `PASS 0/0/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/m1-pass", profile: "Review - Opus", chainScope: "ordinary" },
    },
  });
  assert.equal(passArchived.state, "ready", "archiving the passer must keep ready");

  // 3. Archived FAIL on another tip, another branch, no branch, or from UX Review / Implement: ignored
  const ignoredFails = evalUnitTruth({
    pieceKey: "next:core:u-m1-ign",
    planUnit: { id: "u-m1-ign", status: "done", branch: "feat/m1-ign", inRunningVersion: false },
    matchedWorks: [baseWork("u-m1-ign", "feat/m1-ign", tip)],
    historyUnits: [{ unit: "u-m1-ign", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-pass-ok", { unit: "u-m1-ign", "vs.review-branch": "feat/m1-ign", "vs.review-tip": tip }, 10)],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-pass-ok": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/m1-ign", profile: "Review" },
      "r-other-tip": { line: `FAIL 1/0/0 ${otherTip}`, at: NOW - 4 * 60_000, branch: "feat/m1-ign", profile: "Review" },
      "r-other-br": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 3 * 60_000, branch: "feat/other", profile: "Review" },
      "r-no-br": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 2 * 60_000, profile: "Review" },
      "r-ux": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 1 * 60_000, branch: "feat/m1-ign", profile: "UX Review" },
    },
  });
  assert.equal(ignoredFails.state, "ready", "ignored archived FAILs must not override PASS");

  // 4. Shared branch: FAIL prevents Ready (unknown/needs-review), PASS is ignored
  const sharedFail = evalUnitTruth({
    pieceKey: "next:core:u-m1-shared-f",
    planUnit: { id: "u-m1-shared-f", status: "done", branch: "feat/shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-m1-shared-f", "feat/shared", tip)],
    historyUnits: [{ unit: "u-m1-shared-f", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-pass", { unit: "u-m1-shared-f", "vs.review-branch": "feat/shared", "vs.review-tip": tip }, 10)],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-live-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/shared", profile: "Review" },
      "r-shared-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/shared", profile: "Review" },
    },
  });
  assert.equal(sharedFail.isReady, false, "shared-branch archived FAIL must prevent Ready");
  assert.equal(sharedFail.state, "needs-review", "shared-branch archived FAIL counts as unknown");

  const sharedPass = evalUnitTruth({
    pieceKey: "next:core:u-m1-shared-p",
    planUnit: { id: "u-m1-shared-p", status: "done", branch: "feat/shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-m1-shared-p", "feat/shared", tip)],
    historyUnits: [{ unit: "u-m1-shared-p", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-shared-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/shared", profile: "Review" },
    },
  });
  assert.equal(sharedPass.state, "needs-review", "shared-branch archived PASS must be ignored");

  // 5. Fallback (no writer tip, branchUnitCount === 1): newest off-roster FAIL without later build -> unknown; PASS ignored
  const fbFail = evalUnitTruth({
    pieceKey: "next:core:u-m1-fb-f",
    planUnit: { id: "u-m1-fb-f", status: "done", branch: "feat/fb-f", inRunningVersion: false },
    matchedWorks: [{ workId: "u-m1-fb-f", project: P, lane: "core", state: "done", dispatch: { branch: "feat/fb-f", attempts: [] } }],
    historyUnits: [{ unit: "u-m1-fb-f", builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-fb-live-pass", { "vs.review-branch": "feat/fb-f", "vs.review-tip": tip }, 15)],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-fb-live-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 15 * 60_000, branch: "feat/fb-f", profile: "Review" },
      "r-fb-arch-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/fb-f", profile: "Review" },
    },
  });
  assert.equal(fbFail.isReady, false, "fallback newest archived FAIL must block Ready");
  assert.equal(fbFail.state, "needs-review", "fallback archived FAIL counts as unknown");

  const fbPass = evalUnitTruth({
    pieceKey: "next:core:u-m1-fb-p",
    planUnit: { id: "u-m1-fb-p", status: "done", branch: "feat/fb-p", inRunningVersion: false },
    matchedWorks: [{ workId: "u-m1-fb-p", project: P, lane: "core", state: "done", dispatch: { branch: "feat/fb-p", attempts: [] } }],
    historyUnits: [{ unit: "u-m1-fb-p", builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-fb-arch-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/fb-p", profile: "Review" },
    },
  });
  assert.equal(fbPass.state, "needs-review", "fallback archived PASS must be ignored");

  // Fallback: build attempt after archived FAIL clears it
  const fbBuiltAfter = evalUnitTruth({
    pieceKey: "next:core:u-m1-fb-b",
    planUnit: { id: "u-m1-fb-b", status: "done", branch: "feat/fb-b", inRunningVersion: false },
    matchedWorks: [{
      workId: "u-m1-fb-b",
      project: P,
      lane: "core",
      state: "done",
      dispatch: {
        branch: "feat/fb-b",
        attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 2 * 60_000).toISOString() }],
      },
    }],
    historyUnits: [{ unit: "u-m1-fb-b", builtAt: NOW - 30 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-fb-old-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/fb-b", profile: "Review" },
    },
  });
  assert.equal(fbBuiltAfter.reviewNote, undefined, "build attempt after archived FAIL clears unknown note");
});

test("round 14 M2: recorded verdict orders by rec.at, not follow-up prompt time; running follow-up stays in review", () => {
  const tip = "ccc3333";
  const mkRev = (id, status, lastUserMin, labels = {}, createdMin = 20) => makeMember(
    makeAgent(id, {
      status,
      agentType: "review",
      createdAt: new Date(NOW - createdMin * 60_000).toISOString(),
      updatedAt: new Date(NOW - lastUserMin * 60_000).toISOString(),
      lastUserMessageAt: new Date(NOW - lastUserMin * 60_000).toISOString(),
      labels: { profile: "Review", unit: "u-m2", "vs.review-branch": "feat/m2", "vs.review-tip": tip, ...labels },
    }),
    { agentType: "review" },
  );
  const baseWork = {
    workId: "u-m2",
    project: P,
    lane: "core",
    state: "done",
    writerProvenance: [{ sha: tip }],
    dispatch: { branch: "feat/m2", attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
  };
  const verdicts = {
    "r-pass-1": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/m2", profile: "Review" },
    "r-fail-2": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/m2", profile: "Review" },
  };

  // Cancelled/answered follow-up on r-pass-1 (idle, lastUserMessageAt past r-fail-2): still review-failed
  const cancelledFollowUp = evalUnitTruth({
    pieceKey: "next:core:u-m2",
    planUnit: { id: "u-m2", status: "done", branch: "feat/m2", inRunningVersion: false },
    matchedWorks: [baseWork],
    historyUnits: [{ unit: "u-m2", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-pass-1", "idle", 1), mkRev("r-fail-2", "idle", 5)],
    branchUnitCount: 1,
    reviewVerdicts: verdicts,
  });
  assert.equal(cancelledFollowUp.state, "review-failed", "follow-up prompt without new verdict must not let old PASS outrank newer FAIL");

  // Under r18, a listed reviewer never gets a different verdict from its recorded verdict: r-pass-1 keeps PASS at -10m, so r-fail-2 at -5m wins.
  const runningFollowUp = evalUnitTruth({
    pieceKey: "next:core:u-m2",
    planUnit: { id: "u-m2", status: "done", branch: "feat/m2", inRunningVersion: false },
    matchedWorks: [baseWork],
    historyUnits: [{ unit: "u-m2", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-pass-1", "running", 1), mkRev("r-fail-2", "idle", 5)],
    branchUnitCount: 1,
    reviewVerdicts: verdicts,
  });
  assert.equal(runningFollowUp.state, "review-failed", "recorded verdicts decide identically regardless of live member status");
  assert.equal(runningFollowUp.isReady, false);

  // Fallback branch (no writer tip): same ordering by rec.at
  const fbCancelled = evalUnitTruth({
    pieceKey: "next:core:u-m2-fb",
    planUnit: { id: "u-m2-fb", status: "done", branch: "feat/m2-fb", inRunningVersion: false },
    matchedWorks: [{ workId: "u-m2-fb", project: P, lane: "core", state: "done", dispatch: { branch: "feat/m2-fb", attempts: [] } }],
    historyUnits: [{ unit: "u-m2-fb", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [
      mkRev("r-pass-1", "idle", 1, { unit: "", "vs.review-branch": "feat/m2-fb" }),
      mkRev("r-fail-2", "idle", 5, { unit: "", "vs.review-branch": "feat/m2-fb" }),
    ],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-pass-1": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/m2-fb", profile: "Review", startedAt: NOW - 20 * 60_000 },
      "r-fail-2": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/m2-fb", profile: "Review", startedAt: NOW - 20 * 60_000 },
    },
  });
  assert.equal(fbCancelled.state, "needs-review", "fallback branch orders recorded verdicts by rec.at with the unified needs-review fail note");
  assert.equal(fbCancelled.isReady, false);
  assert.equal(fbCancelled.reviewNote, "Latest recorded verdict failed — still in review");
});

test("round 17 M1: timelineSchedulerQuery sends verdictsRev only when project is set and sent", () => {
  const noProj = shellV2.timelineSchedulerQuery({ projectId: "", includeProjectParam: true, includeVerdicts: true, verdictsRev: "" });
  assert.equal(noProj.sendVerdicts, false);
  assert.equal(noProj.url.includes("verdictsRev"), false, "no project must not send verdictsRev");

  const noProjParam = shellV2.timelineSchedulerQuery({ projectId: "proj-a", includeProjectParam: false, includeVerdicts: true, verdictsRev: "abc" });
  assert.equal(noProjParam.sendVerdicts, false);
  assert.equal(noProjParam.url.includes("verdictsRev"), false, "missing project param must not send verdictsRev");

  const emptyRev = shellV2.timelineSchedulerQuery({ projectId: "proj-a", includeProjectParam: true, includeVerdicts: true, verdictsRev: "" });
  assert.equal(emptyRev.sendVerdicts, true);
  assert.equal(emptyRev.url, "/__vibesquad/scheduler/status?project=proj-a&verdictsRev=");

  const withRev = shellV2.timelineSchedulerQuery({ projectId: "proj-a", includeProjectParam: true, includeVerdicts: true, verdictsRev: " deadbeef " });
  assert.equal(withRev.sendVerdicts, true);
  assert.equal(withRev.url, "/__vibesquad/scheduler/status?project=proj-a&verdictsRev=deadbeef");

  const noVerdicts = shellV2.timelineSchedulerQuery({ projectId: "proj-a", includeProjectParam: true, includeVerdicts: false, verdictsRev: "abc" });
  assert.equal(noVerdicts.sendVerdicts, false);
  assert.equal(noVerdicts.url, "/__vibesquad/scheduler/status?project=proj-a");
});

test("round 15 M1: shared-branch off-roster FAIL is never outranked by a newer PASS, cleared by a new tip", () => {
  const tip1 = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const tip2 = "2222bbbb3333cccc4444dddd5555eeee6666ffff";
  const mkRev = (id, labels, ageMin) => makeMember(
    makeAgent(id, {
      status: "idle",
      agentType: "review",
      createdAt: new Date(NOW - (ageMin + 5) * 60_000).toISOString(),
      updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
      lastUserMessageAt: new Date(NOW - ageMin * 60_000).toISOString(),
      labels: { profile: "Review", ...labels },
    }),
    { agentType: "review" },
  );
  const baseWork = (id, br, sha) => ({
    workId: id,
    project: P,
    lane: "core",
    state: "done",
    writerProvenance: [{ sha }],
    dispatch: { branch: br, attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
  });

  // Two-unit branch: FAIL newer -> not Ready (needs-review with shared-branch note)
  const failNewer = evalUnitTruth({
    pieceKey: "next:core:u-r15-m1",
    planUnit: { id: "u-r15-m1", status: "done", branch: "feat/r15-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r15-m1", "feat/r15-shared", tip1)],
    historyUnits: [{ unit: "u-r15-m1", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-pass", { unit: "u-r15-m1", "vs.review-branch": "feat/r15-shared", "vs.review-tip": tip1 }, 10)],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-live-pass": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r15-shared", unit: "u-r15-m1", profile: "Review" },
      "r-shared-fail": { line: `FAIL 0/1/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r15-shared", profile: "Review" },
    },
  });
  assert.equal(failNewer.isReady, false);
  assert.equal(failNewer.state, "needs-review");
  assert.match(failNewer.reviewNote ?? "", /shared branch failed/i);

  // Two-unit branch: PASS newer -> still not Ready (needs-review with shared-branch note)
  const passNewer = evalUnitTruth({
    pieceKey: "next:core:u-r15-m1",
    planUnit: { id: "u-r15-m1", status: "done", branch: "feat/r15-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r15-m1", "feat/r15-shared", tip1)],
    historyUnits: [{ unit: "u-r15-m1", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-pass", { unit: "u-r15-m1", "vs.review-branch": "feat/r15-shared", "vs.review-tip": tip1 }, 2)],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-live-pass": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 2 * 60_000, branch: "feat/r15-shared", unit: "u-r15-m1", profile: "Review" },
      "r-shared-fail": { line: `FAIL 0/1/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r15-shared", profile: "Review" },
    },
  });
  assert.equal(passNewer.isReady, false, "newer unit PASS must not outrank unresolved shared-branch FAIL");
  assert.equal(passNewer.state, "needs-review");
  assert.match(passNewer.reviewNote ?? "", /shared branch failed/i);

  // Two-unit branch: sort gives fail -> fail stays
  const sortFail = evalUnitTruth({
    pieceKey: "next:core:u-r15-m1",
    planUnit: { id: "u-r15-m1", status: "done", branch: "feat/r15-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r15-m1", "feat/r15-shared", tip1)],
    historyUnits: [{ unit: "u-r15-m1", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-fail", { unit: "u-r15-m1", "vs.review-branch": "feat/r15-shared", "vs.review-tip": tip1 }, 12)],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-live-fail": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 12 * 60_000, branch: "feat/r15-shared", unit: "u-r15-m1", profile: "Review" },
      "r-shared-fail": { line: `FAIL 0/1/0 ${tip1}`, at: NOW - 2 * 60_000, branch: "feat/r15-shared", profile: "Review" },
    },
  });
  assert.equal(sortFail.state, "review-failed");

  // New writer tip clears the shared-branch FAIL; unit's own PASS makes it Ready
  const newTip = evalUnitTruth({
    pieceKey: "next:core:u-r15-m1",
    planUnit: { id: "u-r15-m1", status: "done", branch: "feat/r15-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r15-m1", "feat/r15-shared", tip2)],
    historyUnits: [{ unit: "u-r15-m1", builtAt: NOW - 1 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-pass-2", { unit: "u-r15-m1", "vs.review-branch": "feat/r15-shared", "vs.review-tip": tip2 }, 1)],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-live-pass-2": { line: `PASS 0/0/0 ${tip2}`, at: NOW - 30_000, branch: "feat/r15-shared", unit: "u-r15-m1", profile: "Review" },
      "r-shared-fail": { line: `FAIL 0/1/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r15-shared", profile: "Review" },
    },
  });
  assert.equal(newTip.isReady, true, "new writer tip must clear stale shared-branch FAIL");
  assert.equal(newTip.state, "ready");

  // One-unit branch still allows newer PASS to beat older off-roster FAIL
  const oneUnit = evalUnitTruth({
    pieceKey: "next:core:u-r15-m1-one",
    planUnit: { id: "u-r15-m1-one", status: "done", branch: "feat/r15-one", inRunningVersion: false },
    matchedWorks: [baseWork("u-r15-m1-one", "feat/r15-one", tip1)],
    historyUnits: [{ unit: "u-r15-m1-one", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [mkRev("r-live-pass", { unit: "u-r15-m1-one", "vs.review-branch": "feat/r15-one", "vs.review-tip": tip1 }, 2)],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-live-pass": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 2 * 60_000, branch: "feat/r15-one", profile: "Review" },
      "r-arch-fail": { line: `FAIL 0/1/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r15-one", profile: "Review" },
    },
  });
  assert.equal(oneUnit.isReady, true, "one-unit branch behaves as before");
  assert.equal(oneUnit.state, "ready");
});

test("round 15 M2: recovered verdict ranks by doneAt while paging/cursor use at (scheduler + parse + merge + floor model)", async () => {
  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-floor-r15-m2-"));
  try {
    const tip = "3333cccc4444dddd5555eeee6666ffff77770000";
    // 1:05, 1:08, 1:10 PM ET (EST = UTC-5) on 2026-12-27
    const t105 = Date.parse("2026-12-27T18:05:00.000Z");
    const t108 = Date.parse("2026-12-27T18:08:00.000Z");
    const t109 = Date.parse("2026-12-27T18:09:00.000Z");
    const t110 = Date.parse("2026-12-27T18:10:00.000Z");
    fs.mkdirSync(path.join(tmpHome, "teams", P), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, "teams.json"), JSON.stringify({
      teams: [{ id: P, name: P, lanes: [{ id: "core" }] }],
    }));
    fs.writeFileSync(path.join(tmpHome, "teams", P, "log.jsonl"), [
      {
        ts: new Date(t108).toISOString(),
        agent: "dg-1",
        type: "done",
        text: "fail",
        verdict: { reviewer: "rv-fail", profile: "Review", branch: "feat/r15-m2", line: `FAIL 0/1/0 ${tip}` },
      },
      {
        ts: new Date(t110).toISOString(),
        completedAt: new Date(t105).toISOString(),
        agent: "dg-2",
        type: "done",
        text: "late recovered pass",
        verdict: { reviewer: "rv-pass", profile: "Review", branch: "feat/r15-m2", line: `PASS 0/0/0 ${tip}` },
      },
    ].map(e => JSON.stringify(e)).join("\n") + "\n");

    const raw = schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: "" });
    const parsed = parseSchedulerStatus(raw);
    assert.ok(parsed?.reviewVerdicts);
    assert.equal(typeof parsed?.reviewVerdictsRev, "string");
    assert.equal(parsed.reviewVerdicts["rv-pass"].at, t110);
    assert.equal(parsed.reviewVerdicts["rv-pass"].doneAt, t105);
    assert.equal(parsed.reviewVerdicts["rv-fail"].at, t108);
    assert.equal(parsed.reviewVerdicts["rv-fail"].doneAt, undefined);

    // Real scheduler read -> model: PASS finished 1:05 (appended 1:10) must NOT outrank FAIL at 1:08
    const mkRev = (id, createdAtMs) => makeMember(
      makeAgent(id, {
        status: "idle",
        agentType: "review",
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(createdAtMs).toISOString(),
        lastUserMessageAt: new Date(createdAtMs).toISOString(),
        labels: { profile: "Review", unit: "u-r15-m2", "vs.review-branch": "feat/r15-m2", "vs.review-tip": tip },
      }),
      { agentType: "review" },
    );
    const truth = evalUnitTruth({
      pieceKey: "next:core:u-r15-m2",
      planUnit: { id: "u-r15-m2", status: "done", branch: "feat/r15-m2", inRunningVersion: false },
      matchedWorks: [{
        workId: "u-r15-m2",
        project: P,
        lane: "core",
        state: "done",
        writerProvenance: [{ sha: tip }],
        dispatch: { branch: "feat/r15-m2", attempts: [{ profile: "Implement", outcome: "written", ts: new Date(t105 - 10 * 60_000).toISOString() }] },
      }],
      historyUnits: [{ unit: "u-r15-m2", builtAt: t105 - 10 * 60_000, landedAt: null, inRunningVersion: false }],
      allMembers: [mkRev("rv-pass", t105 - 60_000), mkRev("rv-fail", t108 - 60_000)],
      branchUnitCount: 1,
      reviewVerdicts: parsed.reviewVerdicts,
    });
    assert.equal(truth.state, "review-failed", "recovered PASS finished 1:05 must not outrank FAIL at 1:08");
    assert.equal(truth.isReady, false);

    // Warm client with matching rev gets no map; after append, rev changes and full map arrives.
    const sameRaw = schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: parsed.reviewVerdictsRev });
    assert.equal(sameRaw.reviewVerdicts, undefined);
    assert.equal(sameRaw.reviewVerdictsRev, parsed.reviewVerdictsRev);

    // Fallback (no writer tip): build-after-review check uses doneAt (build at 1:07 is after FAIL finished at 1:05, even though appended at 1:10)
    const fbAfterBuild = evalUnitTruth({
      pieceKey: "next:core:u-r15-m2-fb",
      planUnit: { id: "u-r15-m2-fb", status: "done", branch: "feat/r15-m2-fb", inRunningVersion: false },
      matchedWorks: [{
        workId: "u-r15-m2-fb",
        project: P,
        lane: "core",
        state: "done",
        dispatch: { branch: "feat/r15-m2-fb", attempts: [{ profile: "Implement", outcome: "written", ts: new Date(t105 + 2 * 60_000).toISOString() }] },
      }],
      historyUnits: [{ unit: "u-r15-m2-fb", builtAt: t105 + 2 * 60_000, landedAt: null, inRunningVersion: false }],
      allMembers: [],
      branchUnitCount: 1,
      reviewVerdicts: {
        "rv-old-fail": { line: `FAIL 0/1/0 ${tip}`, at: t110, doneAt: t105, branch: "feat/r15-m2-fb", profile: "Review" },
      },
    });
    assert.equal(fbAfterBuild.reviewNote, undefined, "build after doneAt must suppress stale off-roster fallback FAIL");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("round 17 M1: 11-minute replay through real log, schedulerStatus, and client cache keeps warm and cold tabs in agreement", async () => {
  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "vs-floor-r17-m1-"));
  try {
    const tip = "4444aaaa5555bbbb6666cccc7777dddd8888eeee";
    // 1:05, 1:06, 1:08, 1:19 PM ET (EST = UTC-5) on 2026-12-27
    const t105 = Date.parse("2026-12-27T18:05:00.000Z");
    const t106 = Date.parse("2026-12-27T18:06:00.000Z");
    const t108 = Date.parse("2026-12-27T18:08:00.000Z");
    const t119 = Date.parse("2026-12-27T18:19:00.000Z");

    fs.mkdirSync(path.join(tmpHome, "teams", P), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, "teams.json"), JSON.stringify({
      teams: [{ id: P, name: P, lanes: [{ id: "core" }] }],
    }));
    const logPath = path.join(tmpHome, "teams", P, "log.jsonl");
    // Initial: earlier PASS at 1:05 puts unit in Ready; unrelated verdict 14 minutes later at 1:19
    fs.writeFileSync(logPath, [
      {
        ts: new Date(t105).toISOString(),
        agent: "dg-1",
        type: "done",
        text: "pass",
        verdict: { reviewer: "rv-pass", profile: "Review", branch: "feat/r17-m1", line: `PASS 0/0/0 ${tip}` },
      },
      {
        ts: new Date(t119).toISOString(),
        agent: "dg-2",
        type: "done",
        text: "other",
        verdict: { reviewer: "rv-other", profile: "Review", branch: "feat/other", line: `PASS 0/0/0 ${tip}` },
      },
    ].map(e => JSON.stringify(e)).join("\n") + "\n");

    const mkRev = (id, br, createdAtMs) => makeMember(
      makeAgent(id, {
        status: "idle",
        agentType: "review",
        createdAt: new Date(createdAtMs).toISOString(),
        updatedAt: new Date(createdAtMs).toISOString(),
        lastUserMessageAt: new Date(createdAtMs).toISOString(),
        labels: { profile: "Review", unit: "u-r17-m1", "vs.review-branch": br, "vs.review-tip": tip },
      }),
      { agentType: "review" },
    );
    const evalWith = (reviewVerdicts, members) => evalUnitTruth({
      pieceKey: "next:core:u-r17-m1",
      planUnit: { id: "u-r17-m1", status: "done", branch: "feat/r17-m1", inRunningVersion: false },
      matchedWorks: [{
        workId: "u-r17-m1",
        project: P,
        lane: "core",
        state: "done",
        writerProvenance: [{ sha: tip }],
        dispatch: { branch: "feat/r17-m1", attempts: [{ profile: "Implement", outcome: "written", ts: new Date(t105 - 10 * 60_000).toISOString() }] },
      }],
      historyUnits: [{ unit: "u-r17-m1", builtAt: t105 - 10 * 60_000, landedAt: null, inRunningVersion: false }],
      allMembers: members,
      branchUnitCount: 1,
      reviewVerdicts,
    });

    const passRev = mkRev("rv-pass", "feat/r17-m1", t105 - 60_000);
    const failRev = mkRev("rv-fail", "feat/r17-m1", t106 - 60_000);

    // Cold initial load
    const q1 = shellV2.timelineSchedulerQuery({ projectId: P, includeProjectParam: true, includeVerdicts: true, verdictsRev: "" });
    const initParsed = parseSchedulerStatus(schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: new URLSearchParams(q1.query).get("verdictsRev") }));
    const step1 = applyReviewVerdictsResponse(emptyReviewVerdictCache(P), P, initParsed);
    assert.equal(evalWith(step1.cache.map, [passRev]).state, "ready");

    // Unchanged log: no map sent, exact same map object reference kept
    const q2 = shellV2.timelineSchedulerQuery({ projectId: P, includeProjectParam: true, includeVerdicts: true, verdictsRev: step1.cache.rev });
    const unchangedRaw = schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: new URLSearchParams(q2.query).get("verdictsRev") });
    assert.equal(unchangedRaw.reviewVerdicts, undefined, "unchanged log must not resend map");
    assert.equal(unchangedRaw.reviewVerdictsRev, step1.cache.rev);
    const step2 = applyReviewVerdictsResponse(step1.cache, P, parseSchedulerStatus(unchangedRaw));
    assert.equal(step2.cache.map, step1.cache.map, "same rev must keep exact same map reference");

    // 11-minute gap append: sweep began at 1:08 and appends recovered FAIL completed at 1:06
    fs.appendFileSync(logPath, JSON.stringify({
      ts: new Date(t108).toISOString(),
      completedAt: new Date(t106).toISOString(),
      agent: "dg-3",
      type: "done",
      text: "recovered fail",
      verdict: { reviewer: "rv-fail", profile: "Review", branch: "feat/r17-m1", line: `FAIL 0/1/0 ${tip}` },
    }) + "\n");

    const q3 = shellV2.timelineSchedulerQuery({ projectId: P, includeProjectParam: true, includeVerdicts: true, verdictsRev: step2.cache.rev });
    const warmParsed = parseSchedulerStatus(schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: new URLSearchParams(q3.query).get("verdictsRev") }));
    assert.ok(warmParsed?.reviewVerdicts, "changed log must resend full map");
    const step3 = applyReviewVerdictsResponse(step2.cache, P, warmParsed);
    assert.notEqual(step3.cache.rev, step2.cache.rev);
    assert.equal(evalWith(step3.cache.map, [passRev, failRev]).state, "review-failed", "warm tab sees recovered FAIL 11 min behind newest ts");

    const coldParsed = parseSchedulerStatus(schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: "" }));
    assert.deepEqual(step3.cache.map, coldParsed?.reviewVerdicts, "warm and cold maps must match exactly");
    assert.equal(evalWith(coldParsed?.reviewVerdicts, [passRev, failRev]).state, "review-failed");

    // Shortened/rewritten log: removed verdict disappears on warm tab
    fs.writeFileSync(logPath, JSON.stringify({
      ts: new Date(t105).toISOString(),
      agent: "dg-1",
      type: "done",
      text: "pass",
      verdict: { reviewer: "rv-pass", profile: "Review", branch: "feat/r17-m1", line: `PASS 0/0/0 ${tip}` },
    }) + "\n");
    const q4 = shellV2.timelineSchedulerQuery({ projectId: P, includeProjectParam: true, includeVerdicts: true, verdictsRev: step3.cache.rev });
    const rewriteParsed = parseSchedulerStatus(schedulerStatus({ homeDir: tmpHome, project: P, verdictsRev: new URLSearchParams(q4.query).get("verdictsRev") }));
    const step4 = applyReviewVerdictsResponse(step3.cache, P, rewriteParsed);
    assert.equal(step4.cache.map["rv-fail"], undefined, "removed verdict must disappear after rewrite");
    assert.equal(evalWith(step4.cache.map, [passRev]).state, "ready");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("round 17 M2: two units on shared branch keep unit-labeled PASS/FAIL scoped after archive and never double-count live", () => {
  const tip = "6666aaaa7777bbbb8888cccc9999dddd0000eeee";
  const mkRev = (id, labels, ageMin) => makeMember(
    makeAgent(id, {
      status: "idle",
      agentType: "review",
      createdAt: new Date(NOW - (ageMin + 5) * 60_000).toISOString(),
      updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
      lastUserMessageAt: new Date(NOW - ageMin * 60_000).toISOString(),
      labels: { profile: "Review", ...labels },
    }),
    { agentType: "review" },
  );
  const baseWork = (id, br, sha) => ({
    workId: id,
    project: P,
    lane: "core",
    state: "done",
    writerProvenance: sha ? [{ sha }] : [],
    dispatch: { branch: br, attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
  });
  const evalUnit = (id, members, verdicts) => evalUnitTruth({
    pieceKey: `next:core:${id}`,
    planUnit: { id, status: "done", branch: "feat/r17-shared", inRunningVersion: false },
    matchedWorks: [baseWork(id, "feat/r17-shared", tip)],
    historyUnits: [{ unit: id, builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: members,
    branchUnitCount: 2,
    reviewVerdicts: verdicts,
  });

  // Unit-labeled PASS for unit A on a shared branch
  const passA = mkRev("r-a-pass", { unit: "u-a", "vs.review-branch": "feat/r17-shared", "vs.review-tip": tip }, 10);
  const passVerdicts = {
    "r-a-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/r17-shared", profile: "Review", unit: "u-a", chainScope: "ordinary" },
  };
  assert.equal(evalUnit("u-a", [passA], passVerdicts).state, "ready", "live unit-a PASS is Ready");
  assert.equal(evalUnit("u-b", [passA], passVerdicts).state, "needs-review", "live unit-a PASS leaves unit-b untouched");
  assert.equal(evalUnit("u-a", [], passVerdicts).state, "ready", "archived unit-a PASS stays Ready");
  assert.equal(evalUnit("u-b", [], passVerdicts).state, "needs-review", "archived unit-a PASS leaves unit-b untouched");

  // Unit-labeled FAIL for unit A on a shared branch
  const failA = mkRev("r-a-fail", { unit: "u-a", "vs.review-branch": "feat/r17-shared", "vs.review-tip": tip }, 5);
  const failVerdicts = {
    "r-a-fail": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/r17-shared", profile: "Review", unit: "u-a" },
  };
  assert.equal(evalUnit("u-a", [failA], failVerdicts).state, "review-failed", "live unit-a FAIL fails unit-a");
  assert.equal(evalUnit("u-b", [failA], failVerdicts).state, "needs-review", "live unit-a FAIL leaves unit-b untouched");
  assert.equal(evalUnit("u-a", [], failVerdicts).state, "review-failed", "archived unit-a FAIL stays review-failed");
  assert.equal(evalUnit("u-b", [], failVerdicts).state, "needs-review", "archived unit-a FAIL leaves unit-b untouched");

  // Live reviewer with unit label whose status is running is NOT double-counted through the recorded verdict path
  const runningPassA = makeMember(
    makeAgent("r-a-run", {
      status: "running",
      agentType: "review",
      createdAt: new Date(NOW - 2 * 60_000).toISOString(),
      labels: { profile: "Review", unit: "u-a", "vs.review-branch": "feat/r17-shared", "vs.review-tip": tip },
    }),
    { agentType: "review" },
  );
  // Under r18, a listed reviewer never gets a different verdict from its recorded verdict.
  const runVerdicts = {
    "r-a-run": { line: `PASS 0/0/0 ${tip}`, at: NOW - 1 * 60_000, branch: "feat/r17-shared", profile: "Review", unit: "u-a" },
  };
  assert.equal(evalUnit("u-a", [runningPassA], runVerdicts).isReady, true, "listed reviewer uses the same verdict as its record");
});

test("round 16 M2: live branch-only FAIL matches archived behavior on shared branch; unit-labeled stays scoped; no-tip fallback avoids double count", () => {
  const tip = "5555aaaa6666bbbb7777cccc8888dddd9999eeee";
  const mkRev = (id, labels, ageMin) => makeMember(
    makeAgent(id, {
      status: "idle",
      agentType: "review",
      createdAt: new Date(NOW - (ageMin + 5) * 60_000).toISOString(),
      updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
      lastUserMessageAt: new Date(NOW - ageMin * 60_000).toISOString(),
      labels: { profile: "Review", ...labels },
    }),
    { agentType: "review" },
  );
  const baseWork = (id, br, sha) => ({
    workId: id,
    project: P,
    lane: "core",
    state: "done",
    writerProvenance: sha ? [{ sha }] : [],
    dispatch: { branch: br, attempts: [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 30 * 60_000).toISOString() }] },
  });

  const livePass = mkRev("r-unit-pass", { unit: "u-r16-m2-a", "vs.review-branch": "feat/r16-shared", "vs.review-tip": tip }, 10);
  const liveBranchOnlyFail = mkRev("r-branch-fail", { "vs.review-branch": "feat/r16-shared", "vs.review-tip": tip }, 4);
  const verdicts = {
    "r-unit-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/r16-shared", profile: "Review" },
    "r-branch-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 4 * 60_000, branch: "feat/r16-shared", profile: "Review" },
  };

  // Shared branch: live branch-only FAIL must produce same result as after archiving
  const beforeArchive = evalUnitTruth({
    pieceKey: "next:core:u-r16-m2-a",
    planUnit: { id: "u-r16-m2-a", status: "done", branch: "feat/r16-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r16-m2-a", "feat/r16-shared", tip)],
    historyUnits: [{ unit: "u-r16-m2-a", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [livePass, liveBranchOnlyFail],
    branchUnitCount: 2,
    reviewVerdicts: verdicts,
  });
  const afterArchive = evalUnitTruth({
    pieceKey: "next:core:u-r16-m2-a",
    planUnit: { id: "u-r16-m2-a", status: "done", branch: "feat/r16-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r16-m2-a", "feat/r16-shared", tip)],
    historyUnits: [{ unit: "u-r16-m2-a", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [livePass],
    branchUnitCount: 2,
    reviewVerdicts: verdicts,
  });
  assert.equal(beforeArchive.isReady, false, "live branch-only FAIL on shared branch must not be Ready");
  assert.equal(beforeArchive.state, afterArchive.state, "archiving branch-only reviewer must not change state");
  assert.equal(beforeArchive.reviewNote, afterArchive.reviewNote, "archiving branch-only reviewer must not change reviewNote");

  // A live unit-labeled reviewer for sibling unit B must still NOT affect unit A
  const siblingUnitFail = mkRev("r-unit-b-fail", { unit: "u-r16-m2-b", "vs.review-branch": "feat/r16-shared", "vs.review-tip": tip }, 2);
  const unitLabelScoped = evalUnitTruth({
    pieceKey: "next:core:u-r16-m2-a",
    planUnit: { id: "u-r16-m2-a", status: "done", branch: "feat/r16-shared", inRunningVersion: false },
    matchedWorks: [baseWork("u-r16-m2-a", "feat/r16-shared", tip)],
    historyUnits: [{ unit: "u-r16-m2-a", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [livePass, siblingUnitFail],
    branchUnitCount: 2,
    reviewVerdicts: {
      "r-unit-pass": { line: `PASS 0/0/0 ${tip}`, at: NOW - 10 * 60_000, branch: "feat/r16-shared", unit: "u-r16-m2-a", profile: "Review" },
      "r-unit-b-fail": { line: `FAIL 0/1/0 ${tip}`, at: NOW - 2 * 60_000, branch: "feat/r16-shared", unit: "u-r16-m2-b", profile: "Review" },
    },
  });
  assert.equal(unitLabelScoped.isReady, true, "live unit-labeled reviewer for sibling unit stays scoped");
  assert.equal(unitLabelScoped.state, "ready");

  // No-writer-tip fallback on a 1-unit branch: live branch-only FAIL is reported once via live path (review-failed), not shadowed by fallback unknown
  const noTipLiveFail = mkRev("r-notip-fail", { "vs.review-branch": "feat/r16-notip", "vs.review-tip": tip }, 5);
  const noTip = evalUnitTruth({
    pieceKey: "next:core:u-r16-notip",
    planUnit: { id: "u-r16-notip", status: "done", branch: "feat/r16-notip", inRunningVersion: false },
    matchedWorks: [baseWork("u-r16-notip", "feat/r16-notip", null)],
    historyUnits: [{ unit: "u-r16-notip", builtAt: NOW - 25 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [noTipLiveFail],
    branchUnitCount: 1,
    reviewVerdicts: {
      "r-notip-fail": { line: `FAIL 1/0/0 ${tip}`, at: NOW - 5 * 60_000, branch: "feat/r16-notip", profile: "Review" },
    },
  });
  // No-writer-tip fallback on a 1-unit branch: FAIL uses the same needs-review note whether listed or archived (r18 M2).
  assert.equal(noTip.state, "needs-review");
  assert.equal(noTip.isReady, false);
  assert.equal(noTip.reviewNote, "Latest recorded verdict failed — still in review");
});

test("round 18: listed vs archived parity table, M2, M3, M4, and M1 cold/warm client", () => {
  const tip1 = "1111aaaa2222bbbb3333cccc4444dddd5555eeee";
  const tip0 = "0000aaaa2222bbbb3333cccc4444dddd5555eeee";
  const mkRev = (id, labels, ageMin, extra = {}) => makeMember(
    makeAgent(id, {
      status: extra.status ?? "idle",
      title: extra.title ?? id,
      agentType: extra.agentType ?? "review",
      createdAt: new Date(NOW - (ageMin + 5) * 60_000).toISOString(),
      updatedAt: new Date(NOW - ageMin * 60_000).toISOString(),
      labels: { ...(extra.noProfile ? {} : { profile: "Review" }), ...labels },
    }),
    { agentType: extra.agentType ?? "review" },
  );
  const work = (id, br, sha, attempts = []) => ({
    workId: id, project: P, lane: "core", state: "done",
    writerProvenance: sha ? [{ sha }] : [],
    dispatch: { branch: br, attempts },
  });
  const baseHist = (id, builtMin = 25) => [{ unit: id, builtAt: NOW - builtMin * 60_000, landedAt: null, inRunningVersion: false }];

  const rows = [
    {
      name: "unit PASS",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 2,
        reviewVerdicts: { "r1": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18", unit: "crane", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review", chainScope: "ordinary" } },
      },
      members: [mkRev("r1", { unit: "crane", "vs.review-branch": "feat/r18", "vs.review-tip": tip1 }, 5)],
      expect: { state: "ready", isReady: true, reviewNote: undefined },
    },
    {
      name: "unit FAIL",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 2,
        reviewVerdicts: { "r1": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18", unit: "crane", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { unit: "crane", "vs.review-branch": "feat/r18", "vs.review-tip": tip1 }, 5)],
      expect: { state: "review-failed", isReady: false, reviewNote: undefined },
    },
    {
      name: "branch-only PASS on one-unit branch",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-one", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-one", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 1,
        reviewVerdicts: { "r1": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-one", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review", chainScope: "ordinary" } },
      },
      members: [mkRev("r1", { "vs.review-branch": "feat/r18-one", "vs.review-tip": tip1 }, 5)],
      expect: { state: "ready", isReady: true, reviewNote: undefined },
    },
    {
      name: "branch-only FAIL on one-unit branch",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-one", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-one", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 1,
        reviewVerdicts: { "r1": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-one", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { "vs.review-branch": "feat/r18-one", "vs.review-tip": tip1 }, 5)],
      expect: { state: "review-failed", isReady: false, reviewNote: undefined },
    },
    {
      name: "branch-only PASS on two-unit branch",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-two", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-two", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 2,
        reviewVerdicts: { "r1": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-two", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { "vs.review-branch": "feat/r18-two", "vs.review-tip": tip1 }, 5)],
      expect: { state: "needs-review", isReady: false, reviewNote: undefined },
    },
    {
      name: "branch-only FAIL on two-unit branch",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-two", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-two", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 2,
        reviewVerdicts: { "r1": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-two", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { "vs.review-branch": "feat/r18-two", "vs.review-tip": tip1 }, 5)],
      expect: { state: "needs-review", isReady: false, reviewNote: "Latest recorded verdict on this shared branch failed — still in review" },
    },
    {
      name: "title-qualified reviewer PASS (M3a)",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-title", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-title", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 2,
        reviewVerdicts: { "r-title": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-title", unit: "crane", assignedTip: tip1, startedAt: NOW - 10 * 60_000, chainScope: "ordinary" } },
      },
      members: [mkRev("r-title", { unit: "crane", "vs.review-branch": "feat/r18-title", "vs.review-tip": tip1 }, 5, { title: "Review - Gemini", noProfile: true })],
      expect: { state: "ready", isReady: true, reviewNote: undefined },
    },
    {
      name: "wrong assigned tip PASS ignored",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-at", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-at", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 1,
        reviewVerdicts: { "r-bad": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-at", unit: "crane", assignedTip: tip0, startedAt: NOW - 10 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r-bad", { unit: "crane", "vs.review-branch": "feat/r18-at", "vs.review-tip": tip0 }, 5)],
      expect: { state: "needs-review", isReady: false, reviewNote: undefined },
    },
    {
      name: "wrong assigned tip FAIL ignored (M3b)",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-at", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-at", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 1,
        reviewVerdicts: {
          "r-good": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r18-at", unit: "crane", assignedTip: tip1, startedAt: NOW - 15 * 60_000, profile: "Review", chainScope: "ordinary" },
          "r-bad": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-at", unit: "crane", assignedTip: tip0, startedAt: NOW - 10 * 60_000, profile: "Review" },
        },
      },
      members: [
        mkRev("r-good", { unit: "crane", "vs.review-branch": "feat/r18-at", "vs.review-tip": tip1 }, 10),
        mkRev("r-bad", { unit: "crane", "vs.review-branch": "feat/r18-at", "vs.review-tip": tip0 }, 5),
      ],
      expect: { state: "ready", isReady: true, reviewNote: undefined },
    },
    {
      name: "older branch-only PASS + newer unit FAIL without writer tip (M2)",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-m2", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-m2", "")], historyUnits: baseHist("crane"), branchUnitCount: 1,
        reviewVerdicts: {
          "r-pass": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 15 * 60_000, branch: "feat/r18-m2", assignedTip: tip1, startedAt: NOW - 20 * 60_000, profile: "Review" },
          "r-fail": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-m2", unit: "crane", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" },
        },
      },
      members: [
        mkRev("r-pass", { "vs.review-branch": "feat/r18-m2", "vs.review-tip": tip1 }, 15),
        mkRev("r-fail", { unit: "crane", "vs.review-branch": "feat/r18-m2", "vs.review-tip": tip1 }, 5),
      ],
      expect: { state: "needs-review", isReady: false, reviewNote: "Latest recorded verdict failed — still in review" },
    },
    {
      name: "build after review clears PASS (with writer tip)",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-b", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-b", tip1, [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 2 * 60_000).toISOString() }])],
        historyUnits: baseHist("crane", 2), branchUnitCount: 1,
        reviewVerdicts: { "r1": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r18-b", unit: "crane", assignedTip: tip1, startedAt: NOW - 15 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { unit: "crane", "vs.review-branch": "feat/r18-b", "vs.review-tip": tip1 }, 10)],
      expect: { state: "needs-review", isReady: false, reviewNote: undefined },
    },
    {
      name: "build after review clears FAIL (no writer tip)",
      input: {
        pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-b2", inRunningVersion: false },
        matchedWorks: [work("crane", "feat/r18-b2", "", [{ profile: "Implement", outcome: "written", ts: new Date(NOW - 2 * 60_000).toISOString() }])],
        historyUnits: baseHist("crane", 25), branchUnitCount: 1,
        reviewVerdicts: { "r1": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 10 * 60_000, branch: "feat/r18-b2", unit: "crane", assignedTip: tip1, startedAt: NOW - 15 * 60_000, profile: "Review" } },
      },
      members: [mkRev("r1", { unit: "crane", "vs.review-branch": "feat/r18-b2", "vs.review-tip": tip1 }, 10)],
      expect: { state: "needs-review", isReady: false, reviewNote: undefined },
    },
  ];

  for (const row of rows) {
    const listed = evalUnitTruth({ ...row.input, allMembers: row.members });
    const archived = evalUnitTruth({ ...row.input, allMembers: [] });
    assert.equal(listed.state, row.expect.state, `${row.name} (listed state)`);
    assert.equal(listed.isReady, row.expect.isReady, `${row.name} (listed isReady)`);
    assert.equal(listed.reviewNote, row.expect.reviewNote, `${row.name} (listed reviewNote)`);
    assert.equal(archived.state, listed.state, `${row.name} (archived === listed state)`);
    assert.equal(archived.isReady, listed.isReady, `${row.name} (archived === listed isReady)`);
    assert.equal(archived.reviewNote, listed.reviewNote, `${row.name} (archived === listed reviewNote)`);
  }

  // Old record without startedAt (no writer tip): record speaks only for itself, so needs-review both listed and archived.
  const oldNoStart = {
    pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-old", inRunningVersion: false },
    matchedWorks: [work("crane", "feat/r18-old", "")], historyUnits: baseHist("crane"), branchUnitCount: 1,
    reviewVerdicts: { "r-old": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-old", unit: "crane", profile: "Review" } },
  };
  assert.equal(evalUnitTruth({ ...oldNoStart, allMembers: [mkRev("r-old", { unit: "crane", "vs.review-branch": "feat/r18-old", "vs.review-tip": tip1 }, 5)] }).state, "needs-review");
  assert.equal(evalUnitTruth({ ...oldNoStart, allMembers: [] }).state, "needs-review");

  // M4: managed PASS 0/1/0 settled as failed (OPEN_FINDINGS) + its own record -> Review failed, listed and archived (with completion time from record).
  const m4Base = {
    pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-m4", inRunningVersion: false },
    matchedWorks: [work("crane", "feat/r18-m4", tip1, [
      { id: "att-1", agentId: "r-m4", profile: "Review", branch: "feat/r18-m4", tip: tip1, outcome: "failed", reason: "OPEN_FINDINGS", ts: new Date(NOW - 10 * 60_000).toISOString() },
    ])],
    historyUnits: baseHist("crane"), branchUnitCount: 1,
    reviewVerdicts: {
      "r-m4": { line: `PASS 0/1/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-m4", unit: "crane", attempt: "att-1", assignedTip: tip1, startedAt: NOW - 10 * 60_000, profile: "Review" },
    },
  };
  const m4Rev = mkRev("r-m4", { unit: "crane", "vs.review-branch": "feat/r18-m4", "vs.review-tip": tip1, "vs.scheduler-attempt": "att-1" }, 5);
  assert.equal(evalUnitTruth({ ...m4Base, allMembers: [m4Rev] }).state, "review-failed");
  assert.equal(evalUnitTruth({ ...m4Base, allMembers: [] }).state, "review-failed");
  // Same M4 with old record lacking `attempt`, matched via unique agentId.
  const m4Legacy = { ...m4Base, reviewVerdicts: { "r-m4": { line: `PASS 0/1/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-m4", unit: "crane", profile: "Review" } } };
  assert.equal(evalUnitTruth({ ...m4Legacy, allMembers: [m4Rev] }).state, "review-failed");
  assert.equal(evalUnitTruth({ ...m4Legacy, allMembers: [] }).state, "review-failed");

  // M4 completion time: failed attempt started at -10m, finished at -4m (from record) beats an unrelated PASS completed at -6m.
  const m4Time = {
    ...m4Base,
    reviewVerdicts: {
      "r-m4": { line: `PASS 0/1/0 ${tip1}`, at: NOW - 4 * 60_000, branch: "feat/r18-m4", unit: "crane", attempt: "att-1", assignedTip: tip1, profile: "Review" },
      "r-other": { line: `PASS 0/0/0 ${tip1}`, at: NOW - 6 * 60_000, branch: "feat/r18-m4", unit: "crane", assignedTip: tip1, profile: "Review" },
    },
  };
  assert.equal(evalUnitTruth({ ...m4Time, allMembers: [] }).state, "review-failed");

  // M1: cold client (reviewVerdicts undefined) is never Ready and shows unavailable note; warm client through omitted response keeps Review failed.
  const cold = applyReviewVerdictsResponse(emptyReviewVerdictCache(P), P, {});
  assert.equal(cold.statusPatch.reviewVerdicts, undefined);
  const coldTruth = evalUnitTruth({
    pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-m1", inRunningVersion: false },
    matchedWorks: [work("crane", "feat/r18-m1", tip1, [{ id: "att-p", profile: "Review", branch: "feat/r18-m1", tip: tip1, outcome: "passed", ts: new Date(NOW - 5 * 60_000).toISOString() }])],
    historyUnits: baseHist("crane"), branchUnitCount: 1, allMembers: [],
    reviewVerdicts: cold.statusPatch.reviewVerdicts,
  });
  assert.equal(coldTruth.isReady, false);
  assert.equal(coldTruth.state, "needs-review");
  assert.equal(coldTruth.reviewNote, "Review results unavailable right now");

  const warm1 = applyReviewVerdictsResponse(emptyReviewVerdictCache(P), P, {
    reviewVerdictsRev: "rev-1",
    reviewVerdicts: { "r-fail": { line: `FAIL 1/0/0 ${tip1}`, at: NOW - 5 * 60_000, branch: "feat/r18-m1", unit: "crane", assignedTip: tip1 } },
  });
  const warmErr = applyReviewVerdictsResponse(warm1.cache, P, {});
  const warmTruth = evalUnitTruth({
    pieceKey: "next:core:crane", planUnit: { id: "crane", status: "done", branch: "feat/r18-m1", inRunningVersion: false },
    matchedWorks: [work("crane", "feat/r18-m1", tip1)], historyUnits: baseHist("crane"), branchUnitCount: 1, allMembers: [],
    reviewVerdicts: warmErr.statusPatch.reviewVerdicts,
  });
  assert.equal(warmTruth.state, "review-failed");
  assert.equal(warmTruth.isReady, false);
});

test("round 18 follow-up: buildFloorModel reads reviewVerdicts once per model (not units x records) and keeps branchless attempt fallback", () => {
  const UNITS = 20;
  const RECORDS = 50;
  const laneNext = [];
  const works = [];
  const histUnits = [];
  for (let i = 0; i < UNITS; i++) {
    const id = `perf-u-${i}`;
    const br = `feat/perf-${i % 10}`;
    const tip = (i + 1).toString(16).padStart(40, "a");
    laneNext.push({ id, status: "done", goal: `Perf ${i}`, feature: `PerfFeat ${i}`, branch: br, inRunningVersion: false });
    works.push({
      workId: id, project: P, lane: "core", state: "done",
      writerProvenance: [{ sha: tip }],
      dispatch: { branch: br, attempts: [] },
    });
    histUnits.push({ unit: id, feature: `PerfFeat ${i}`, builtAt: NOW - 60_000, landedAt: null, inRunningVersion: false });
  }
  // One unit whose managed attempt and work both lack a branch: must fall back to planUnit.branch.
  const noBrTip = "9999aaaa8888bbbb7777cccc6666dddd5555eeee";
  laneNext.unshift({ id: "perf-nobr", status: "done", goal: "NoBranch", feature: "PerfNoBr", branch: "feat/perf-nobr", inRunningVersion: false });
  works.push({
    workId: "perf-nobr", project: P, lane: "core", state: "done",
    writerProvenance: [{ sha: noBrTip }],
    dispatch: { attempts: [{ id: "att-nobr", profile: "Review", tip: noBrTip, outcome: "failed", ts: new Date(NOW - 10_000).toISOString() }] },
  });
  histUnits.push({ unit: "perf-nobr", feature: "PerfNoBr", builtAt: NOW - 60_000, landedAt: null, inRunningVersion: false });

  const rawVerdicts = {};
  for (let i = 0; i < RECORDS; i++) {
    const uIdx = i % UNITS;
    const tip = (uIdx + 1).toString(16).padStart(40, "a");
    rawVerdicts[`perf-rv-${i}`] = {
      line: `PASS 0/0/0 ${tip}`, at: NOW - 30_000, branch: `feat/perf-${uIdx % 10}`, unit: `perf-u-${uIdx}`, assignedTip: tip, profile: "Review",
    };
  }
  let ownKeyCalls = 0;
  let recordGets = 0;
  const reviewVerdicts = new Proxy(rawVerdicts, {
    ownKeys(t) { ownKeyCalls++; return Reflect.ownKeys(t); },
    get(t, k, r) { if (typeof k === "string" && Object.hasOwn(t, k)) recordGets++; return Reflect.get(t, k, r); },
  });
  const m = build({
    status: makeStatus({
      work: works,
      laneNext: { [`${P}/core`]: laneNext },
      reviewVerdicts,
      history: { generatedAt: NOW, runningVersionState: "checked", units: histUnits },
    }),
    views: [makeView([{ id: "core", members: [] }])],
  });
  assert.equal(ownKeyCalls, 1, `expected reviewVerdicts to be walked once, got ${ownKeyCalls}`);
  assert.equal(recordGets, RECORDS, `expected ${RECORDS} record reads, got ${recordGets}`);
  const noBrTile = m.mapTiles.find((t) => t.title.toLowerCase() === "perfnobr");
  assert.ok(noBrTile, `missing PerfNoBr tile in ${m.mapTiles.map((t) => t.title).join(", ")}`);
  assert.equal(noBrTile.statusText, "Review failed", "branchless attempt must fall back to unit branch");
});

test("round 19: three independent sources, one evaluation path, and stale/unreadable verdict log", async () => {
  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const { attestedVerdict } = await import("../server/verdict.mjs");
  const tmpHome = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "vs-floor-r19-"));
  const logDir = path.join(tmpHome, "teams", P);
  const logFile = path.join(logDir, "log.jsonl");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(tmpHome, "teams.json"), JSON.stringify({ teams: [{ id: P, lanes: [{ id: "core" }] }] }));
  const br = "feat/pier", otherBr = "feat/pier-old";
  const tip = "a".repeat(40), oldTip = "b".repeat(40);
  const iso = (min) => new Date(NOW + min * 60_000).toISOString();
  const mkRev = (id, labels = {}) => makeMember(makeAgent(id, {
    title: "Review - Gemini", status: "idle", agentType: "review",
    createdAt: iso(-25), updatedAt: iso(-18), lastActivityAt: iso(-18),
    provider: "gemini", model: "gemini-3-pro-preview",
    labels: { team: P, lane: "core", role: "worker", profile: "Review", unit: "crane", branch: br, "vs.review-branch": br, "vs.review-tip": tip, ...labels },
  }), { agentType: "review" });
  const attest = (m, verb, min, target = tip, counts = verb === "PASS" ? "0/0/0" : "0/1/0") => ({
    type: "done", agent: m.agent.id, ts: iso(min),
    verdict: attestedVerdict({ worker: m.agent, workerText: `${verb} ${counts} ${target}`, chainScope: { ok: true, reason: "ordinary" } }),
  });
  let cache = emptyReviewVerdictCache(P);
  const writeLog = (...lines) => {
    fs.writeFileSync(logFile + ".new", lines.map((l) => JSON.stringify(l) + "\n").join(""));
    fs.renameSync(logFile + ".new", logFile);
    cache = emptyReviewVerdictCache(P);
  };
  const poll = () => {
    const raw = schedulerStatus({ homeDir: tmpHome, rootDir: tmpHome, project: P, verdictsRev: cache.rev });
    const parsed = parseSchedulerStatus(raw);
    const applied = applyReviewVerdictsResponse(cache, P, parsed);
    cache = applied.cache;
    return { raw, patch: applied.statusPatch };
  };
  const mkWork = (id, attempts = [], extra = {}) => ({
    workId: id, project: P, lane: "core", state: "done", nextAction: id,
    writerProvenance: [{ sha: tip, branch: br }], dispatch: { branch: br, attempts }, ...extra,
  });
  const mkAtt = (id, agentId, outcome, min, extra = {}) => ({ id, agentId, profile: "Review", outcome, tip, ts: iso(min), ...extra });
  const mkUnit = (id, unitBr = br) => ({ id, goal: id, feature: id, status: "done", branch: unitBr, inRunningVersion: false });
  const runModel = ({ patch, members = [], units = [mkUnit("crane")], works = [mkWork("crane")] }) => {
    const m = build({
      status: makeStatus({
        work: works,
        laneNext: { [`${P}/core`]: units },
        history: { runningVersionState: "checked", units: units.map((u) => ({ unit: u.id, builtAt: NOW - 35 * 60_000, landedAt: null, inRunningVersion: false })) },
        ...patch,
      }),
      views: [makeView([{ id: "core", members }])],
    });
    const evidenceIndex = indexReviewEvidence({ matchedWorks: works.filter((w) => w.project === P), allMembers: members, reviewVerdicts: patch.reviewVerdicts });
    const direct = units.map((u) => {
      const t = evaluateUnitTruth({
        pieceKey: `next:core:${u.id}`, planUnit: u, matchedWorks: works.filter((w) => w.project === P && w.workId === u.id),
        historyUnits: [{ unit: u.id, builtAt: NOW - 35 * 60_000, landedAt: null, inRunningVersion: false }],
        allMembers: members, branchUnitCount: units.filter((v) => v.branch === u.branch).length,
        reviewVerdicts: patch.reviewVerdicts, reviewVerdictsStale: patch.reviewVerdictsStale, evidenceIndex,
      });
      return [u.id, t.state, t.reviewNote ?? null];
    });
    return { ready: m.readyStrip.map((t) => t.title), tiles: m.mapTiles.map((t) => [t.title, t.statusText]), direct };
  };

  try {
    const pass = attest(mkRev("pass"), "PASS", -15);
    const fail = attest(mkRev("fail"), "FAIL", -10);

    // 1a. Warm PASS, newer FAIL appended, log unreadable (EACCES): no Ready, unavailable note; recovery shows Review failed.
    writeLog(pass);
    const p1 = poll();
    assert.equal(p1.patch.reviewVerdictsStale, false);
    assert.deepEqual(runModel({ patch: p1.patch }).ready, ["Crane"]);
    fs.appendFileSync(logFile, JSON.stringify(fail) + "\n");
    fs.chmodSync(logDir, 0);
    try {
      const errPoll = poll();
      assert.equal("reviewVerdicts" in errPoll.raw, false);
      assert.equal("reviewVerdictsRev" in errPoll.raw, false);
      assert.equal(errPoll.patch.reviewVerdictsStale, true);
      const staleModel = runModel({ patch: errPoll.patch });
      assert.deepEqual(staleModel.ready, []);
      assert.deepEqual(staleModel.tiles, [["Crane", "In review"]]);
      assert.deepEqual(staleModel.direct, [["crane", "needs-review", "Review results unavailable right now"]]);
    } finally { fs.chmodSync(logDir, 0o700); }
    const recPoll = poll();
    assert.equal(recPoll.patch.reviewVerdictsStale, false);
    assert.deepEqual(runModel({ patch: recPoll.patch }).tiles, [["Crane", "Review failed"]]);

    // 1b. Warm FAIL, log unreadable (EACCES): Review failed throughout.
    writeLog(pass, fail);
    const f1 = poll();
    assert.deepEqual(runModel({ patch: f1.patch }).tiles, [["Crane", "Review failed"]]);
    fs.chmodSync(logDir, 0);
    try {
      const fErr = poll();
      assert.equal(fErr.patch.reviewVerdictsStale, true);
      assert.deepEqual(runModel({ patch: fErr.patch }).tiles, [["Crane", "Review failed"]]);
      assert.deepEqual(runModel({ patch: fErr.patch }).ready, []);
    } finally { fs.chmodSync(logDir, 0o700); }

    // 2. Listed and archived match for conflict, relabelled sibling unit, title-only PASS, and wrong assigned tip.
    const conflict = mkRev("conflict", { branch: otherBr });
    writeLog(attest(conflict, "PASS", -15));
    const cp = poll().patch;
    assert.deepEqual(runModel({ patch: cp, members: [conflict] }).ready, ["Crane"]);
    assert.deepEqual(runModel({ patch: cp, members: [] }).ready, ["Crane"]);

    const moved = mkRev("moved");
    writeLog(attest(moved, "PASS", -15));
    const mp = poll().patch;
    const relabelled = mkRev("moved", { unit: "bumpers" });
    const twoUnits = [mkUnit("crane"), mkUnit("bumpers")];
    const twoWorks = [mkWork("crane"), mkWork("bumpers")];
    assert.deepEqual(runModel({ patch: mp, units: twoUnits, works: twoWorks, members: [relabelled] }).ready, ["Crane"]);
    assert.deepEqual(runModel({ patch: mp, units: twoUnits, works: twoWorks, members: [] }).ready, ["Crane"]);

    const titleOnly = mkRev("title", { profile: undefined });
    writeLog(attest(titleOnly, "PASS", -15));
    const tp = poll().patch;
    assert.deepEqual(runModel({ patch: tp, units: twoUnits, members: [titleOnly] }).ready, ["Crane"]);
    assert.deepEqual(runModel({ patch: tp, units: twoUnits, members: [] }).ready, ["Crane"]);

    const wrongTip = mkRev("wrong", { "vs.review-tip": oldTip });
    writeLog(pass, attest(wrongTip, "FAIL", -10));
    const wp = poll().patch;
    assert.deepEqual(runModel({ patch: wp, members: [mkRev("wrong")] }).ready, ["Crane"]);
    assert.deepEqual(runModel({ patch: wp, members: [] }).ready, ["Crane"]);

    // 3a. Shared branch with old managed FAIL and its old-shape record (no attempt, no unit): skipped, scheduler speaks.
    const oldShared = attest(mkRev("old-shared-review", { unit: "" }), "FAIL", -9);
    writeLog(pass, oldShared);
    const sp = poll().patch;
    const sharedRes = runModel({
      patch: sp, units: twoUnits,
      works: [mkWork("crane"), mkWork("bumpers", [mkAtt("old-bumpers-attempt", "old-shared-review", "failed", -18)])],
    });
    assert.deepEqual(sharedRes.ready, ["Crane"]);
    assert.deepEqual(sharedRes.tiles, [["Bumpers", "Review failed"], ["Crane", "Built, not live"]]);
    assert.deepEqual(sharedRes.direct, [["crane", "ready", null], ["bumpers", "review-failed", null]]);

    // 3b. One agent in two attempts with old-shape record (no attempt): record skipped, scheduler speaks for both.
    const legacy = mkRev("twice", { unit: "bumpers", branch: otherBr, "vs.review-branch": otherBr });
    writeLog(attest(legacy, "PASS", -5));
    const lp = poll().patch;
    const twiceWorks = [
      mkWork("crane", [mkAtt("twice-a", "twice", "passed", -20)]),
      mkWork("bumpers", [], { dispatch: { branch: otherBr, attempts: [mkAtt("twice-b", "twice", "failed", -10)] } }),
    ];
    const twiceRes = runModel({ patch: lp, units: [mkUnit("crane"), mkUnit("bumpers", otherBr)], works: twiceWorks });
    assert.deepEqual(twiceRes.ready, ["Crane"]);
    assert.deepEqual(twiceRes.tiles, [["Bumpers", "Review failed"], ["Crane", "Built, not live"]]);
    assert.deepEqual(twiceRes.direct, [["crane", "ready", null], ["bumpers", "review-failed", null]]);

    // 3c. Branchless attempt whose record names another branch: stays branchless under its own unit (Crane Ready).
    const offBr = mkRev("branchless-off", { "vs.scheduler-attempt": "branchless-off", branch: otherBr, "vs.review-branch": otherBr });
    writeLog(attest(offBr, "PASS", -10));
    const bp = poll().patch;
    const offBrRes = runModel({ patch: bp, works: [mkWork("crane", [], { dispatch: { attempts: [mkAtt("branchless-off", "branchless-off", "passed", -20)] } })] });
    assert.deepEqual(offBrRes.ready, ["Crane"]);
    assert.deepEqual(offBrRes.direct, [["crane", "ready", null]]);

    // 4. Current PASS shows Ready for both a scheduler attempt and a recorded verdict.
    writeLog();
    const emptyPatch = poll().patch;
    assert.deepEqual(runModel({ patch: emptyPatch, works: [mkWork("crane", [mkAtt("att-pass", "sched-rev", "passed", -10)])] }).ready, ["Crane"]);
    writeLog(pass);
    assert.deepEqual(runModel({ patch: poll().patch }).ready, ["Crane"]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("floor-reachable item 5: branch/unit-id moving names prefer shared feature label, strip w<digits>-, and disambiguate duplicates", () => {
  // 1. Real cases from owner screenshots 4.png with shared feature labels (exact casing kept).
  const withFeat = build({
    views: [
      makeView([
        {
          id: "dock",
          name: "Dock",
          members: [
            makeMember(makeAgent("rev-agy", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/agy-mcp-guard`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "agy-mcp-guard", branch: "agy-mcp-guard", feature: "MCP Tool Guard" },
            })),
            makeMember(makeAgent("rev-mutex", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-restart-mutex`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-restart-mutex", branch: "solid-w42-restart-mutex", feature: "One restart at a time" },
            })),
          ],
        },
      ]),
    ],
    status: makeStatus({
      work: [
        { workId: "agy-mcp-guard", project: P, lane: "dock", state: "review", nextAction: "agy-mcp-guard", dispatch: { attempts: [{ agentId: "rev-agy", ts: new Date(NOW - 5 * 60_000).toISOString() }] } },
        { workId: "solid-w42-restart-mutex", project: P, lane: "dock", state: "review", nextAction: "solid-w42-restart-mutex", dispatch: { attempts: [{ agentId: "rev-mutex", ts: new Date(NOW - 4 * 60_000).toISOString() }] } },
      ],
      laneNext: {
        [`${P}/dock`]: [
          { id: "solid-w42-restart-mutex-part1", status: "done", goal: "Part 1 of One restart at a time", feature: "One restart at a time" },
          { id: "solid-w42-restart-mutex", status: "running", goal: "solid-w42-restart-mutex", feature: "One restart at a time" },
        ],
      },
    }),
  });
  const agyCard = withFeat.moving.find(m => m.agentId === "rev-agy");
  const mutexCard = withFeat.moving.find(m => m.agentId === "rev-mutex");
  assert.equal(agyCard?.title, "MCP Tool Guard");
  assert.equal(mutexCard?.title, "One restart at a time");
  assert.equal(withFeat.inspectors[agyCard.key]?.title, "MCP Tool Guard");
  assert.equal(withFeat.inspectors[mutexCard.key]?.title, "One restart at a time");
  assert.deepEqual(
    withFeat.checkingStrip.map(c => c.title).sort(),
    ["MCP Tool Guard", "One restart at a time"],
  );
  assert.deepEqual(mutexCard.pieces, [], "a sibling feature piece does not create a step list");

  // 2. When no title/feature exists at all, drop leading w<digits>- after solid-.
  const noFeat = build({
    views: [
      makeView([
        {
          id: "dock",
          name: "Dock",
          members: [
            makeMember(makeAgent("rev-agy-2", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/agy-mcp-guard`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "agy-mcp-guard", branch: "agy-mcp-guard" },
            })),
            makeMember(makeAgent("rev-mutex-2", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-restart-mutex`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-restart-mutex", branch: "solid-w42-restart-mutex" },
            })),
          ],
        },
      ]),
    ],
    status: makeStatus({
      work: [
        { workId: "agy-mcp-guard", project: P, lane: "dock", state: "review", nextAction: "agy-mcp-guard", dispatch: { attempts: [{ agentId: "rev-agy-2", ts: new Date(NOW - 5 * 60_000).toISOString() }] } },
        { workId: "solid-w42-restart-mutex", project: P, lane: "dock", state: "review", nextAction: "solid-w42-restart-mutex", dispatch: { attempts: [{ agentId: "rev-mutex-2", ts: new Date(NOW - 4 * 60_000).toISOString() }] } },
      ],
    }),
  });
  assert.equal(noFeat.moving.find(m => m.agentId === "rev-agy-2")?.title, "Agy mcp guard");
  assert.equal(noFeat.moving.find(m => m.agentId === "rev-mutex-2")?.title, "Restart mutex");
  assert.deepEqual(
    noFeat.checkingStrip.map(c => c.title).sort(),
    ["Agy mcp guard", "Restart mutex"],
  );

  // 3. Two distinct cards resolving to the same title get disambiguated with unit words after " · ".
  const dupes = build({
    views: [
      makeView([
        {
          id: "dock",
          name: "Dock",
          members: [
            makeMember(makeAgent("rev-dup-a", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-restart-mutex`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-restart-mutex", branch: "solid-w42-restart-mutex", feature: "Restart Safety" },
            })),
            makeMember(makeAgent("rev-dup-b", {
              provider: "codex",
              model: "gpt-5",
              title: "Reviewer",
              cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-lock-order`,
              labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-lock-order", branch: "solid-w42-lock-order", "vs.promise-ref": "prop-rs" },
            })),
          ],
        },
      ]),
    ],
    promises: [
      { id: "prop-rs", title: "Restart Safety", detail: "Keep lock ordering safe.", order: 1, updatedAt: new Date(NOW - 5 * 60_000).toISOString(), groups: [], parts: [] },
    ],
    status: makeStatus({
      promises: [
        { proposalId: "prop-rs", project: P, lane: "dock", title: "Restart Safety", state: "active", workIds: ["solid-w42-lock-order"] },
      ],
      work: [
        { workId: "solid-w42-restart-mutex", project: P, lane: "dock", state: "review", nextAction: "solid-w42-restart-mutex", dispatch: { attempts: [{ agentId: "rev-dup-a", ts: new Date(NOW - 5 * 60_000).toISOString() }] } },
        { workId: "solid-w42-lock-order", project: P, lane: "dock", state: "review", promiseRef: "prop-rs", nextAction: "solid-w42-lock-order", dispatch: { attempts: [{ agentId: "rev-dup-b", ts: new Date(NOW - 4 * 60_000).toISOString() }] } },
      ],
    }),
  });
  const dupTitles = dupes.moving.map(m => m.title).sort();
  assert.deepEqual(dupTitles, ["Restart Safety · Lock order", "Restart Safety · Restart mutex"]);
  assert.deepEqual(dupes.checkingStrip.map(c => c.title).sort(), dupTitles);
});

test("Floor doing: label wins, newest running worker wins, fallback to lastLine, jargon-only gives null, no title repeat", () => {
  // 1. labels.doing wins over lastMessage.
  const labelWins = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [makeMember(makeAgent("w-doing-1", {
        status: "running",
        lastMessage: "Old assistant line from earlier turn.",
        createdAt: new Date(NOW - 5 * 60_000).toISOString(),
        labels: {
          team: P, lane: "dock", role: "worker", unit: "floor-doing-a",
          feature: "Scroll Reach",
          doing: "Fixing the Floor lists so every card can be reached by scrolling. Next it takes screenshots.",
        },
      }))],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-a", project: P, lane: "dock", state: "active", nextAction: "Scroll Reach", dispatch: { attempts: [{ agentId: "w-doing-1", ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
    }),
  });
  const c1 = labelWins.moving.find(m => m.agentId === "w-doing-1");
  assert.equal(c1?.doing, "Fixing the Floor lists so every card can be reached by scrolling. Next it takes screenshots.");
  assert.equal(labelWins.inspectors[c1.key]?.doing, c1.doing);
  assert.equal(labelWins.inspectors[c1.key]?.lastLine, "Old assistant line from earlier turn.");

  // 2. Newest running worker wins when several running workers have doing labels; idle newer worker ignored.
  const newestWins = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [
        makeMember(makeAgent("w-old-run", {
          status: "running",
          createdAt: new Date(NOW - 20 * 60_000).toISOString(),
          labels: {
            team: P, lane: "dock", role: "worker", unit: "floor-doing-multi",
            feature: "Multi Worker",
            doing: "Older worker was updating the layout.",
          },
        })),
        makeMember(makeAgent("w-new-run", {
          status: "running",
          createdAt: new Date(NOW - 2 * 60_000).toISOString(),
          labels: {
            team: P, lane: "dock", role: "worker", unit: "floor-doing-multi",
            feature: "Multi Worker",
            doing: "Newer reviewer is checking the scrolling changes.",
          },
        })),
        makeMember(makeAgent("w-newest-idle", {
          status: "idle",
          createdAt: new Date(NOW - 30_000).toISOString(),
          labels: {
            team: P, lane: "dock", role: "worker", unit: "floor-doing-multi",
            feature: "Multi Worker",
            doing: "Idle worker should not win.",
          },
        })),
      ],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-multi", project: P, lane: "dock", state: "active", nextAction: "Multi Worker", dispatch: { attempts: [{ agentId: "w-old-run", ts: new Date(NOW - 20 * 60_000).toISOString() }, { agentId: "w-new-run", ts: new Date(NOW - 2 * 60_000).toISOString() }] } }],
    }),
  });
  const c2 = newestWins.moving.find(m => m.title === "Multi Worker");
  assert.equal(c2?.doing, "Newer reviewer is checking the scrolling changes.");

  // 3. Fallback to lastMeaningfulLineForRow when no running worker has labels.doing.
  const fallback = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [makeMember(makeAgent("w-fb", {
        status: "running",
        lastMessage: "Retaking the light and phone screenshots now.",
        labels: { team: P, lane: "dock", role: "worker", unit: "floor-doing-fb", feature: "Shot Refresh" },
      }))],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-fb", project: P, lane: "dock", state: "active", nextAction: "Shot Refresh", dispatch: { attempts: [{ agentId: "w-fb", ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
    }),
  });
  const c3 = fallback.moving.find(m => m.agentId === "w-fb");
  assert.equal(c3?.doing, "Retaking the light and phone screenshots now.");

  // 4. Jargon-only (ids, hashes, verdict lines, paths, markdown) gives null.
  const jargonCases = [
    "PASS 0/0/0 (rn-abc12345)",
    "FAIL 1/2/0 — src/FloorView.tsx:42",
    "rn-deadbeef12 8c81a5084d8dc1c335dcfa55fafd76c2cf2f28b9",
    "`src/floorLogic.ts`",
    "/home/alice/.vibesquad/worktrees/app/feat/file.mjs",
    "C:\\Users\\alice\\repo\\src\\main.ts",
    "## **8c81a5084** `idea-3993` prop-09954ade",
    "VERDICT: PASS",
  ];
  for (const [i, text] of jargonCases.entries()) {
    const res = build({
      views: [makeView([{
        id: "dock",
        name: "Dock",
        members: [makeMember(makeAgent(`w-jargon-${i}`, {
          status: "running",
          lastMessage: text,
          labels: { team: P, lane: "dock", role: "worker", unit: `floor-doing-jargon-${i}`, feature: `Jargon Case ${i}`, doing: text },
        }))],
      }])],
      status: makeStatus({
        work: [{ workId: `floor-doing-jargon-${i}`, project: P, lane: "dock", state: "active", nextAction: `Jargon Case ${i}`, dispatch: { attempts: [{ agentId: `w-jargon-${i}`, ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
      }),
    });
    const card = res.moving.find(m => m.agentId === `w-jargon-${i}`);
    assert.equal(card?.doing, null, `jargon case ${JSON.stringify(text)} should give null, got ${JSON.stringify(card?.doing)}`);
  }

  // 5. Markdown / id / path inside a readable sentence gets cleaned cleanly.
  const mixed = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [makeMember(makeAgent("w-clean", {
        status: "running",
        labels: {
          team: P, lane: "dock", role: "worker", unit: "floor-doing-clean", feature: "Clean Text",
          doing: "Checking **scroll cues** in [Floor view](https://example.com) now.",
        },
      }))],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-clean", project: P, lane: "dock", state: "active", nextAction: "Clean Text", dispatch: { attempts: [{ agentId: "w-clean", ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
    }),
  });
  assert.equal(mixed.moving.find(m => m.agentId === "w-clean")?.doing, "Checking scroll cues in Floor view now.");

  // 6. Never repeat the card's title (falls back to clean lastLine, else null).
  const repeatNoFallback = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [makeMember(makeAgent("w-rep-1", {
        status: "running",
        labels: { team: P, lane: "dock", role: "worker", unit: "floor-doing-rep1", feature: "Beacon Mirror", doing: "Beacon Mirror" },
      }))],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-rep1", project: P, lane: "dock", state: "active", nextAction: "Beacon Mirror", dispatch: { attempts: [{ agentId: "w-rep-1", ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
    }),
  });
  assert.equal(repeatNoFallback.moving.find(m => m.agentId === "w-rep-1")?.doing, null);

  const repeatWithFallback = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [makeMember(makeAgent("w-rep-2", {
        status: "running",
        lastMessage: "Calibrating the upper mirror angle.",
        labels: { team: P, lane: "dock", role: "worker", unit: "floor-doing-rep2", feature: "Beacon Mirror", doing: "beacon mirror!" },
      }))],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-doing-rep2", project: P, lane: "dock", state: "active", nextAction: "Beacon Mirror", dispatch: { attempts: [{ agentId: "w-rep-2", ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
    }),
  });
  assert.equal(repeatWithFallback.moving.find(m => m.agentId === "w-rep-2")?.doing, "Calibrating the upper mirror angle.");
});

test("Floor doing M3: short verdict, backslash rel path, HTML tags, plain pass kept", () => {
  // M3: short verdict lines give null through both labels.doing and lastMessage fallback.
  for (const [i, text] of ["PASS L deadbeef", "FAIL H deadbeef", "PASS L 8c81a5084", "PASS deadbeef"].entries()) {
    for (const via of ["label", "message"]) {
      const res = build({
        views: [makeView([{
          id: "dock",
          name: "Dock",
          members: [makeMember(makeAgent(`w-v-${via}-${i}`, {
            status: "running",
            ...(via === "message" ? { lastMessage: text } : {}),
            labels: {
              team: P, lane: "dock", role: "worker",
              unit: `floor-m3-v-${via}-${i}`, feature: `Verdict ${via} ${i}`,
              ...(via === "label" ? { doing: text } : {}),
            },
          }))],
        }])],
        status: makeStatus({
          work: [{ workId: `floor-m3-v-${via}-${i}`, project: P, lane: "dock", state: "active", nextAction: `Verdict ${via} ${i}`, dispatch: { attempts: [{ agentId: `w-v-${via}-${i}`, ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
        }),
      });
      const card = res.moving.find(m => m.agentId === `w-v-${via}-${i}`);
      assert.equal(card?.doing, null, `M3 ${via} ${JSON.stringify(text)} should give null, got ${JSON.stringify(card?.doing)}`);
    }
  }

  // M3: relative backslash path stripped like forward slash; HTML tags removed keeping text; plain "pass" kept.
  const sanitizeCases = [
    ["Checking src\\FloorView.tsx now.", "Checking now."],
    ["Reviewing <b>scroll cues</b> now.", "Reviewing scroll cues now."],
    ["Checking the scroll pass across desktop sizes.", "Checking the scroll pass across desktop sizes."],
    ["Pass the scroll state into the observer.", "Pass the scroll state into the observer."],
    ["Comparing a < b and c > d safely.", "Comparing a < b and c > d safely."],
  ];
  for (const [i, [input, expected]] of sanitizeCases.entries()) {
    for (const via of ["label", "message"]) {
      const res = build({
        views: [makeView([{
          id: "dock",
          name: "Dock",
          members: [makeMember(makeAgent(`w-s-${via}-${i}`, {
            status: "running",
            ...(via === "message" ? { lastMessage: input } : {}),
            labels: {
              team: P, lane: "dock", role: "worker",
              unit: `floor-m3-s-${via}-${i}`, feature: `Sanitize ${via} ${i}`,
              ...(via === "label" ? { doing: input } : {}),
            },
          }))],
        }])],
        status: makeStatus({
          work: [{ workId: `floor-m3-s-${via}-${i}`, project: P, lane: "dock", state: "active", nextAction: `Sanitize ${via} ${i}`, dispatch: { attempts: [{ agentId: `w-s-${via}-${i}`, ts: new Date(NOW - 5 * 60_000).toISOString() }] } }],
        }),
      });
      const card = res.moving.find(m => m.agentId === `w-s-${via}-${i}`);
      assert.equal(card?.doing, expected, `M3 ${via} ${JSON.stringify(input)}`);
    }
  }
});

test("Floor doing M4: judge only the newest running worker (doing label, then own lastMessage, then row fallback)", () => {
  // M4: newest running worker has no doing label but has lastMessage -> uses its own lastMessage, never older worker's doing label.
  const m4Msg = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [
        makeMember(makeAgent("w-m4-old", {
          status: "running",
          createdAt: new Date(NOW - 20 * 60_000).toISOString(),
          labels: { team: P, lane: "dock", role: "worker", unit: "floor-m4-a", feature: "M4 Message", doing: "Older worker stale label." },
        })),
        makeMember(makeAgent("w-m4-new", {
          status: "running",
          createdAt: new Date(NOW - 2 * 60_000).toISOString(),
          lastMessage: "Checking the new review findings.",
          labels: { team: P, lane: "dock", role: "worker", unit: "floor-m4-a", feature: "M4 Message" },
        })),
      ],
    }])],
    status: makeStatus({
      work: [{ workId: "floor-m4-a", project: P, lane: "dock", state: "active", nextAction: "M4 Message", dispatch: { attempts: [{ agentId: "w-m4-old", ts: new Date(NOW - 20 * 60_000).toISOString() }, { agentId: "w-m4-new", ts: new Date(NOW - 2 * 60_000).toISOString() }] } }],
    }),
  });
  assert.equal(m4Msg.moving.find(m => m.title === "M4 Message")?.doing, "Checking the new review findings.");

  // M4: newest running worker has neither doing label nor lastMessage -> shows nothing (no older worker label, no checkpoint).
  const m4Fallback = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [
        makeMember(makeAgent("w-m4b-old", {
          status: "running",
          createdAt: new Date(NOW - 20 * 60_000).toISOString(),
          labels: { team: P, lane: "dock", role: "worker", unit: "floor-m4-b", feature: "M4 Fallback", doing: "Older worker stale label." },
        })),
        makeMember(makeAgent("w-m4b-new", {
          status: "running",
          createdAt: new Date(NOW - 2 * 60_000).toISOString(),
          labels: { team: P, lane: "dock", role: "worker", unit: "floor-m4-b", feature: "M4 Fallback" },
        })),
      ],
    }])],
    status: makeStatus({
      work: [{
        workId: "floor-m4-b", project: P, lane: "dock", state: "active", nextAction: "M4 Fallback",
        checkpoints: [{ ts: new Date(NOW - 1 * 60_000).toISOString(), summary: "Running targeted scroll checks." }],
        dispatch: { attempts: [{ agentId: "w-m4b-old", ts: new Date(NOW - 20 * 60_000).toISOString() }, { agentId: "w-m4b-new", ts: new Date(NOW - 2 * 60_000).toISOString() }] },
      }],
    }),
  });
  assert.equal(m4Fallback.moving.find(m => m.title === "M4 Fallback")?.doing, null);
});

test("Floor M5: week-numbered duplicate moving cards stay distinct without touching non-colliding cards", () => {
  const res = build({
    views: [makeView([{
      id: "dock",
      name: "Dock",
      members: [
        makeMember(makeAgent("rev-w41", {
          provider: "codex", model: "gpt-5", title: "Reviewer",
          cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w41-restart-mutex`,
          labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w41-restart-mutex", branch: "solid-w41-restart-mutex", feature: "Restart Safety" },
        })),
        makeMember(makeAgent("rev-w42", {
          provider: "codex", model: "gpt-5", title: "Reviewer",
          cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-restart-mutex`,
          labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-restart-mutex", branch: "solid-w42-restart-mutex", "vs.promise-ref": "prop-rs-2" },
        })),
        makeMember(makeAgent("rev-other", {
          provider: "codex", model: "gpt-5", title: "Reviewer",
          cwd: `/home/u/.vibesquad/worktrees/${P}/solid-w42-lock-order`,
          labels: { team: P, lane: "dock", role: "worker", profile: "review", unit: "solid-w42-lock-order", branch: "solid-w42-lock-order", "vs.promise-ref": "prop-rs-3" },
        })),
      ],
    }])],
    promises: [
      { id: "prop-rs-2", title: "Restart Safety", detail: "Keep mutex safe.", order: 1, updatedAt: new Date(NOW - 5 * 60_000).toISOString(), groups: [], parts: [] },
      { id: "prop-rs-3", title: "Restart Safety", detail: "Keep lock ordering safe.", order: 2, updatedAt: new Date(NOW - 4 * 60_000).toISOString(), groups: [], parts: [] },
    ],
    status: makeStatus({
      promises: [
        { proposalId: "prop-rs-2", project: P, lane: "dock", title: "Restart Safety", state: "active", workIds: ["solid-w42-restart-mutex"] },
        { proposalId: "prop-rs-3", project: P, lane: "dock", title: "Restart Safety", state: "active", workIds: ["solid-w42-lock-order"] },
      ],
      work: [
        { workId: "solid-w41-restart-mutex", project: P, lane: "dock", state: "review", nextAction: "solid-w41-restart-mutex", dispatch: { attempts: [{ agentId: "rev-w41", ts: new Date(NOW - 5 * 60_000).toISOString() }] } },
        { workId: "solid-w42-restart-mutex", project: P, lane: "dock", state: "review", promiseRef: "prop-rs-2", nextAction: "solid-w42-restart-mutex", dispatch: { attempts: [{ agentId: "rev-w42", ts: new Date(NOW - 4 * 60_000).toISOString() }] } },
        { workId: "solid-w42-lock-order", project: P, lane: "dock", state: "review", promiseRef: "prop-rs-3", nextAction: "solid-w42-lock-order", dispatch: { attempts: [{ agentId: "rev-other", ts: new Date(NOW - 3 * 60_000).toISOString() }] } },
      ],
    }),
  });
  const titles = res.moving.map(m => m.title).sort();
  assert.equal(new Set(titles).size, 3, `expected 3 distinct titles, got ${JSON.stringify(titles)}`);
  assert.deepEqual(titles, [
    "Restart Safety · Lock order",
    "Restart Safety · Restart mutex · W41",
    "Restart Safety · Restart mutex · W42",
  ]);
  assert.deepEqual(res.checkingStrip.map(c => c.title).sort(), titles);
  for (const m of res.moving) {
    assert.equal(res.inspectors[m.key]?.title, m.title);
  }
});

test("Floor followup M1/M2: running worker uses only its own message; stopped row uses newest checkpoint or next; sanitize before flattening", () => {
  const mkRunningRow = ({ id, oldMsg, newMsg, newDoing, createdMinsAgo = 2, turnMinsAgo = 2, checkpoints = [], nextAction = `Followup M2 ${id}` }) => {
    const res = build({
      views: [makeView([{
        id: "dock",
        name: "Dock",
        members: [
          makeMember(makeAgent(`w-${id}-old`, {
            status: "idle",
            createdAt: new Date(NOW - 40 * 60_000).toISOString(),
            updatedAt: new Date(NOW - 30_000).toISOString(),
            lastActivityAt: new Date(NOW - 10_000).toISOString(),
            ...(oldMsg !== undefined ? { lastMessage: oldMsg } : {}),
            labels: { team: P, lane: "dock", role: "worker", unit: `floor-f-m2-${id}`, feature: `Followup M2 ${id}` },
          })),
          makeMember(makeAgent(`w-${id}-new`, {
            status: "running",
            createdAt: new Date(NOW - createdMinsAgo * 60_000).toISOString(),
            updatedAt: new Date(NOW - 30_000).toISOString(),
            lastActivityAt: new Date(NOW - 30_000).toISOString(),
            activeTurn: { turnId: `t-${id}`, startedAt: new Date(NOW - turnMinsAgo * 60_000).toISOString() },
            ...(newMsg !== undefined ? { lastMessage: newMsg } : {}),
            labels: {
              team: P, lane: "dock", role: "worker", unit: `floor-f-m2-${id}`, feature: `Followup M2 ${id}`,
              ...(newDoing !== undefined ? { doing: newDoing } : {}),
            },
          })),
        ],
      }])],
      status: makeStatus({
        work: [{
          workId: `floor-f-m2-${id}`,
          project: P,
          lane: "dock",
          state: "active",
          nextAction,
          checkpoints,
          dispatch: {
            attempts: [
              { agentId: `w-${id}-old`, ts: new Date(NOW - 40 * 60_000).toISOString() },
              { agentId: `w-${id}-new`, ts: new Date(NOW - createdMinsAgo * 60_000).toISOString() },
            ],
          },
        }],
      }),
    });
    const card = res.moving.find(m => m.title === `Followup M2 ${id}`);
    return { doing: card?.doing ?? null, lastLine: card?.lastLine ?? null };
  };

  // Running worker with no doing and no own lastMessage: never shows checkpoints (old or new) or another worker's message.
  const noOwn = mkRunningRow({
    id: "no-own",
    oldMsg: "Working on the earlier layout",
    checkpoints: [{ ts: new Date(NOW - 60_000).toISOString(), summary: "Checking the current work." }],
  });
  assert.deepEqual(noOwn, { doing: null, lastLine: null });

  // Reviewer M2 fixture: worker created 30 min ago, restarted 10 min ago, checkpoint 20 min old -> never shows.
  const restarted = mkRunningRow({
    id: "restarted",
    createdMinsAgo: 30,
    turnMinsAgo: 10,
    checkpoints: [{ ts: new Date(NOW - 20 * 60_000).toISOString(), summary: "Old checkpoint from previous turn." }],
  });
  assert.deepEqual(restarted, { doing: null, lastLine: null });

  // Running worker whose own lastMessage is unreadable (only code fence) shows nothing rather than old checkpoint.
  const unreadableOwn = mkRunningRow({
    id: "unreadable-own",
    oldMsg: "Working on the earlier layout",
    newMsg: "```js\nconst rawCode = buildFloorModel;\n```",
    checkpoints: [{ ts: new Date(NOW - 60_000).toISOString(), summary: "Checking the current work." }],
  });
  assert.deepEqual(unreadableOwn, { doing: null, lastLine: null });

  // Running worker with spawn doing sentence still wins over own lastMessage and checkpoint.
  const doingWins = mkRunningRow({
    id: "doing-wins",
    newDoing: "Refining the short window scroll pass.",
    newMsg: "Earlier assistant reply.",
    checkpoints: [{ ts: new Date(NOW - 60_000).toISOString(), summary: "Checkpoint summary." }],
  });
  assert.deepEqual(doingWins, { doing: "Refining the short window scroll pass.", lastLine: "Earlier assistant reply." });

  // Running worker with code fence / verdict hash in own lastMessage strips before flattening.
  const fenceMsg = mkRunningRow({
    id: "fence-msg",
    newMsg: "Checking the layout.\n```js\nconst rawCode = buildFloorModel\n```",
  });
  assert.deepEqual(fenceMsg, { doing: "Checking the layout.", lastLine: "Checking the layout." });

  // No running worker: inspect lastLine from checkpoints (newest by ts) or next; sanitize multi-line before flattening.
  const runStoppedRow = ({ id, checkpoints = [], nextAction = `Stopped M1 ${id}` }) => {
    const res = build({
      views: [makeView([{
        id: "dock",
        name: "Dock",
        members: [],
      }])],
      status: makeStatus({
        work: [{
          workId: `floor-f-m1-${id}`,
          project: P,
          lane: "dock",
          state: "blocked",
          blockReason: "DISPATCH_STALE",
          nextAction,
          checkpoints,
          dispatch: { status: "blocked", reason: "DISPATCH_STALE", attempts: [{ ts: new Date(NOW - 30_000).toISOString(), outcome: "failed" }] },
        }],
      }),
    });
    const ub = res.unblock.find(u => u.workId === `floor-f-m1-${id}`);
    assert.ok(ub, `expected unblock row for ${id}`);
    return res.inspectors[ub.key]?.lastLine ?? null;
  };

  // Reviewer M1 fixtures: code fence and verdict hash stripped before line breaks are flattened.
  assert.equal(
    runStoppedRow({
      id: "code-fence",
      checkpoints: [
        { ts: new Date(NOW - 5 * 60_000).toISOString(), summary: "Testing the layout." },
        { ts: new Date(NOW - 1 * 60_000).toISOString(), summary: "Checking the layout.\n```js\nconst rawCode = buildFloorModel\n```" },
      ],
    }),
    "Checking the layout.",
  );
  assert.equal(
    runStoppedRow({
      id: "verdict-hash",
      checkpoints: [
        { ts: new Date(NOW - 5 * 60_000).toISOString(), summary: "Testing the layout." },
        { ts: new Date(NOW - 1 * 60_000).toISOString(), summary: "Checking the layout.\nPASS 0/0/0 deadbeef" },
      ],
    }),
    "Checking the layout.",
  );
  // Newest checkpoint sanitizes to nothing -> falls through to row.next (never to an older checkpoint).
  // (Two sentences ensure featureTimelineLogic puts nextAction into row.next rather than treating it as a short title.)
  assert.equal(
    runStoppedRow({
      id: "newest-empty",
      nextAction: "Older fallback next sentence. Then check the layout again.",
      checkpoints: [
        { ts: new Date(NOW - 5 * 60_000).toISOString(), summary: "Older readable checkpoint." },
        { ts: new Date(NOW - 1 * 60_000).toISOString(), summary: "```js\nconst rawCode = buildFloorModel\n```" },
      ],
    }),
    "Older fallback next sentence. Then check the layout again.",
  );
  // Newest checkpoint is bare status word `idle` -> falls through to row.next (never to an older checkpoint).
  assert.equal(
    runStoppedRow({
      id: "newest-idle",
      nextAction: "Check the layout. Then retry the scroll test.",
      checkpoints: [
        { ts: new Date(NOW - 5 * 60_000).toISOString(), summary: "Older readable checkpoint." },
        { ts: new Date(NOW - 1 * 60_000).toISOString(), summary: "idle" },
      ],
    }),
    "Check the layout. Then retry the scroll test.",
  );
  // M1: newest checkpoint has a blank/whitespace/missing summary -> pick newest by time FIRST, then fall through to row.next.
  for (const [label, summary, reverse] of [
    ["blank-after", "", false],
    ["blank-before", "", true],
    ["spaces-after", "   \n  ", false],
    ["missing-after", undefined, false],
  ]) {
    const older = { ts: new Date(NOW - 5 * 60_000).toISOString(), summary: "Older readable checkpoint." };
    const newest = summary === undefined
      ? { ts: new Date(NOW - 1 * 60_000).toISOString() }
      : { ts: new Date(NOW - 1 * 60_000).toISOString(), summary };
    assert.equal(
      runStoppedRow({
        id: `newest-${label}`,
        nextAction: "Check the layout. Then retry the scroll test.",
        checkpoints: reverse ? [newest, older] : [older, newest],
      }),
      "Check the layout. Then retry the scroll test.",
      `M1 ${label}: blank newest checkpoint must use row.next, never older checkpoint`,
    );
  }
  // No checkpoints -> falls back to sanitized row.next.
  // (Note: featureTimelineLogic.ts:305 flattens raw work.nextAction before it reaches row.next;
  // digits-bearing commit hashes and PASS/FAIL counters are still stripped by cleanDoingText.)
  assert.equal(
    runStoppedRow({
      id: "next-fallback",
      nextAction: "Checking the layout. PASS 0/0/0 8c81a5084",
      checkpoints: [],
    }),
    "Checking the layout.",
  );
});

test("Floor followup L1: bold/italic Markdown verdict line before sentence drops verdict and hash", () => {
  const cases = [
    ["**PASS 0/0/0 deadbeef**\nChecking the scroll position.", "Checking the scroll position."],
    ["**PASS L deadbeef**\nChecking the scroll position.", "Checking the scroll position."],
    ["*FAIL 1/0/0 deadbeef*\nFixing the scroll position.", "Fixing the scroll position."],
    ["__PASS deadbeef__\nChecking the scroll position.", "Checking the scroll position."],
    ["**PASS 0/0/0** deadbeef\nChecking the scroll position.", "Checking the scroll position."],
  ];
  for (const [i, [input, expected]] of cases.entries()) {
    for (const via of ["label", "message"]) {
      const res = build({
        views: [makeView([{
          id: "dock",
          name: "Dock",
          members: [makeMember(makeAgent(`w-l1-${via}-${i}`, {
            status: "running",
            ...(via === "message" ? { lastMessage: input } : {}),
            labels: {
              team: P, lane: "dock", role: "worker",
              unit: `floor-f-l1-${via}-${i}`, feature: `Followup L1 ${via} ${i}`,
              ...(via === "label" ? { doing: input } : {}),
            },
          }))],
        }])],
        status: makeStatus({
          work: [{
            workId: `floor-f-l1-${via}-${i}`, project: P, lane: "dock", state: "active",
            nextAction: `Followup L1 ${via} ${i}`,
            dispatch: { attempts: [{ agentId: `w-l1-${via}-${i}`, ts: new Date(NOW - 5 * 60_000).toISOString() }] },
          }],
        }),
      });
      const card = res.moving.find(m => m.agentId === `w-l1-${via}-${i}`);
      assert.equal(card?.doing, expected, `L1 ${via} ${JSON.stringify(input)}`);
    }
  }
});

test("stale coming/proposal entry for a landed 15-part feature is excluded from nextSplit.unknown while unlinked unknown stays visible", () => {
  const partCount = 15;
  const landedWork = Array.from({ length: partCount }, (_, i) => ({
    workId: `tr-part-${i + 1}`,
    project: P,
    lane: "dock",
    state: "done",
    promiseRef: "timeline-redux",
    nextAction: `Timeline part ${i + 1}`,
    publish: { state: "published", finishedAt: new Date(NOW - (30 - i) * 60_000).toISOString(), sha: `abc00${i.toString(16).padStart(2, "0")}` },
  }));
  const historyUnits = Array.from({ length: partCount }, (_, i) => ({
    unit: `tr-part-${i + 1}`,
    workId: `tr-part-${i + 1}`,
    promiseId: "timeline-redux",
    feature: "Timeline Redux",
    writerStartAt: NOW - (90 - i) * 60_000,
    lastEventAt: NOW - (30 - i) * 60_000,
    landedAt: NOW - (30 - i) * 60_000,
    landedSha: `abc00${i.toString(16).padStart(2, "0")}`,
    inRunningVersion: i < 10 ? true : "unknown",
  }));
  const status = makeStatus({
    promises: [
      {
        proposalId: "timeline-redux",
        project: P,
        lane: "dock",
        title: "Timeline Redux",
        revision: 1,
        state: "in-progress",
        workIds: landedWork.map(w => w.workId),
      },
      {
        proposalId: "mystery-future",
        project: P,
        lane: "dock",
        title: "Mystery Future",
        revision: 1,
        state: "queued",
        workIds: [],
      },
    ],
    work: landedWork,
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: historyUnits,
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "dock", name: "Dock", members: [] }])],
  });
  assert.equal(m.nextSplit.unknown.some(n => /Timeline Redux/i.test(n.title)), false, "landed Timeline Redux must not appear in nextSplit.unknown");
  assert.equal(m.nextUp.some(n => /Timeline Redux/i.test(n.title)), false, "landed Timeline Redux must not appear in nextUp");
  assert.equal(m.approved.some(a => /Timeline Redux/i.test(a.title)), false, "landed Timeline Redux must not appear in approved");
  assert.equal(m.nextSplit.unknown.some(n => /Mystery Future/i.test(n.title)), true, "genuinely unknown promise must stay in nextSplit.unknown");
});
