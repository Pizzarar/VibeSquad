import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFloorHistorySplit,
  filterFloorHistory,
  isConfirmedLiveTile,
  plainOutcomeName,
  resolveSplitOpenFeatureKey,
  resolveSplitSuiteMatch,
} from "../src/floorHistorySplit.ts";
import { buildFloorModel, indexFloorTilesForStaleCheck, isComingRowStaleOnFinishedTiles } from "../src/floorLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";

const NOW = Date.parse("2027-01-01T16:00:00Z"); // 11:00 AM ET
const MIN = 60_000;

function emptyFloorModel(overrides = {}) {
  return {
    mapTiles: [],
    counts: { total: 0, live: 0, moving: 0, blocked: 0, needs: 0, builtNotLive: 0, next: 0, unmapped: 0 },
    unblock: [],
    dismissedUnblock: [],
    moving: [],
    approved: [],
    nextUp: [],
    finished: [],
    finishedTodayCount: 0,
    checkingStrip: [],
    readyStrip: [],
    tickerText: "",
    tickerTimeLabel: null,
    tickerTone: "system",
    feed: [],
    disconnected: false,
    cuesFrozen: false,
    lastSyncedMs: NOW,
    lastSyncedLabel: "Synced just now",
    isQuiet: true,
    isEmpty: true,
    stateSignatures: {},
    inspectors: {},
    ...overrides,
  };
}

function makeTile(id, fields = {}) {
  const pieces = fields.pieces ?? [{ key: `${id}#1`, title: "Part 1", state: "live", rowKey: `work:${id}`, agentIds: [], actionableItems: [] }];
  return {
    key: id,
    title: fields.title ?? id,
    tone: fields.tone ?? "planned",
    tileState: fields.tileState ?? "next",
    isLive: fields.isLive ?? false,
    isUnmapped: fields.isUnmapped ?? false,
    statusText: fields.statusText ?? "",
    stepText: fields.stepText ?? null,
    finishTimeLabel: fields.finishTimeLabel ?? null,
    progress: fields.progress ?? null,
    stepRatio: fields.stepRatio ?? null,
    reworkCount: null,
    pieceCount: fields.pieceCount ?? pieces.length,
    builtCount: fields.builtCount ?? pieces.filter(p => p.state === "live" || p.state === "built").length,
    rowKey: fields.rowKey ?? `work:${id}`,
    workIds: fields.workIds ?? [id],
    agentIds: fields.agentIds ?? [],
    actionableItems: [],
    pieces,
  };
}

test("isConfirmedLiveTile splits strictly by evidence, never visual tone/color", () => {
  // Visual tone="live" alone MUST NOT qualify as live.
  assert.equal(isConfirmedLiveTile({ tileState: "landed", isLive: false, pieces: [{ key: "1", title: "a", state: "live", rowKey: null, agentIds: [], actionableItems: [] }], pieceCount: 1, builtCount: 1 }), false);
  assert.equal(isConfirmedLiveTile({ tileState: "ready", isLive: false, pieces: [{ key: "1", title: "a", state: "built", rowKey: null, agentIds: [], actionableItems: [] }], pieceCount: 1, builtCount: 1 }), false);
  // tileState="live" with isLive=false fails.
  assert.equal(isConfirmedLiveTile({ tileState: "live", isLive: false, pieces: [], pieceCount: 1, builtCount: 1 }), false);
  // Held piece prevents live even if header fields say live.
  assert.equal(isConfirmedLiveTile({
    tileState: "live",
    isLive: true,
    pieces: [{ key: "1", title: "a", state: "live", hold: true, rowKey: null, agentIds: [], actionableItems: [] }],
    pieceCount: 1,
    builtCount: 1,
  }), false);
  // Open piece prevents live.
  assert.equal(isConfirmedLiveTile({
    tileState: "live",
    isLive: true,
    pieces: [
      { key: "1", title: "a", state: "live", rowKey: null, agentIds: [], actionableItems: [] },
      { key: "2", title: "b", state: "building", rowKey: null, agentIds: [], actionableItems: [] },
    ],
    pieceCount: 2,
    builtCount: 1,
  }), false);
  // Genuine confirmed live passes regardless of tone.
  assert.equal(isConfirmedLiveTile({
    tileState: "live",
    isLive: true,
    pieces: [{ key: "1", title: "a", state: "live", rowKey: null, agentIds: [], actionableItems: [] }],
    pieceCount: 1,
    builtCount: 1,
  }), true);
});

test("plainOutcomeName produces plain labels and neutral fallback for unlabeled/raw IDs", () => {
  assert.deepEqual(plainOutcomeName("Search index fix"), { title: "Search index fix", unlabeledFallback: false });
  assert.deepEqual(plainOutcomeName(""), { title: "Unlabeled task", unlabeledFallback: true });
  assert.deepEqual(plainOutcomeName("unmapped"), { title: "Unlabeled task", unlabeledFallback: true });
  assert.deepEqual(plainOutcomeName("bug-4760-floor-history"), { title: "4760 floor history", unlabeledFallback: false });
  assert.deepEqual(plainOutcomeName("deadbeef1234"), { title: "Unlabeled task", unlabeledFallback: true });
});

test("genuine blocker merges beside affected moving work ONCE with no contradictory moving/stalled state", () => {
  const rowKey = "work:sync-job";
  const model = emptyFloorModel({
    isQuiet: false,
    isEmpty: false,
    unblock: [{
      key: `ub:${rowKey}`,
      kind: "stalled",
      tag: "STALLED",
      title: "Sync job",
      reason: "Worker quiet for 18 min",
      ageText: "stalled 18 min",
      ageSinceAt: null,
      rowKey,
      workId: "sync-job",
      agentId: "a1",
      featureKey: "feat:sync",
      actionKind: "inspect",
      actionLabel: "Inspect",
      actionableItem: null,
    }],
    moving: [{
      key: `mv:${rowKey}`,
      title: "Sync job",
      state: "building",
      pillLabel: "Building",
      workerLabel: "Builder · Gemini",
      agentId: "a1",
      stepText: "Writing retry logic",
      turnStartedAt: NOW - 20 * MIN,
      turnElapsedText: "20 min",
      lastActiveAt: NOW - 18 * MIN,
      lastActiveText: "last active 18 min ago",
      startedAt: NOW - 25 * MIN,
      elapsedText: "25 min",
      startedLabel: null,
      doing: "Adding cursor checkpoint",
      lastLine: "Waiting on test run",
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      reworkCount: null,
      checkRound: null,
      failedChecks: null,
      checkLoopLabel: null,
      stalled: false,
      frozenMs: null,
      rowKey,
      workIds: ["sync-job"],
      featureKey: "feat:sync",
    }],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });
  assert.equal(split.now.length, 1, "blocker and moving work share one card");
  assert.equal(split.now[0].id, rowKey);
  assert.equal(split.now[0].motion, "still", "stalled work MUST be still, never moving");
  assert.equal(split.now[0].blocker?.kind, "stalled");
  assert.equal(split.counts.moving, 0, "stalled item must not be counted as moving");
  assert.equal(split.counts.stalled, 1);
});

test("distinguishes owner asks from lead-handled failures, and held from failed", () => {
  const model = emptyFloorModel({
    isQuiet: false,
    isEmpty: false,
    unblock: [
      { key: "ub:1", kind: "needs-you", tag: "NEEDS YOU", title: "Pick storage backend", reason: "Choose A or B", ageText: "5 min", ageSinceAt: NOW - 5 * MIN, rowKey: "work:ask", workId: "ask", agentId: null, featureKey: null, actionKind: "decide", actionLabel: "Decide", actionableItem: null },
      { key: "ub:2", kind: "failed", tag: "FAILED", title: "Flaky export test", reason: "Exit code 1", ageText: "10 min", ageSinceAt: NOW - 10 * MIN, rowKey: "work:fail", workId: "fail", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:3", kind: "paused", tag: "PAUSED", title: "Beta migration", reason: "Nobody has picked it up again.", ageText: "30 min", ageSinceAt: NOW - 30 * MIN, rowKey: "work:hold", workId: "hold", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
    ],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });
  assert.equal(split.ownerAsks.length, 1);
  assert.equal(split.ownerAsks[0].blocker?.ownerActionRequired, true);
  assert.equal(split.counts.ownerAsks, 1);
  assert.equal(split.counts.leadFailures, 1);
  assert.equal(split.counts.held, 1);

  const fail = split.byId["work:fail"];
  const hold = split.byId["work:hold"];
  assert.equal(fail.blocker?.kind, "failed");
  assert.equal(fail.blocker?.ownerActionRequired, false);
  assert.equal(hold.blocker?.kind, "held");
  assert.equal(hold.nowKind, "held");
  assert.notEqual(hold.badge, "FAILED");
  assert.doesNotMatch(hold.blocker?.summary ?? "", /nobody has picked it up/i);
  assert.doesNotMatch(hold.latestChange ?? "", /nobody has picked it up/i);
  assert.doesNotMatch(hold.evidence.detail ?? "", /nobody has picked it up/i);
});

test("mixed, held, unknown, built-awaiting-verification, unlabeled, and unplaced promises never enter History", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    mapTiles: [
      makeTile("done-confirmed", {
        title: "Confirmed landed group",
        tileState: "landed",
        isLive: false,
        pieces: [
          { key: "d1", title: "Step A", state: "built", rowKey: "work:d1", agentIds: [], actionableItems: [] },
          { key: "d2", title: "Step B", state: "live", rowKey: "work:d2", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("mixed-group", {
        title: "Mixed group",
        tileState: "next",
        pieces: [
          { key: "m1", title: "Done part", state: "built", rowKey: "work:m1", agentIds: [], actionableItems: [] },
          { key: "m2", title: "Open part", state: "notStarted", rowKey: "work:m2", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("held-group", {
        title: "Held group",
        tileState: "next",
        pieces: [
          { key: "h1", title: "Held part", state: "idle", hold: true, rowKey: "work:h1", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("unknown-group", {
        title: "Unknown group",
        tileState: "next",
        pieces: [
          { key: "u1", title: "No code part", state: "doneNoCode", rowKey: "work:u1", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("unmapped", {
        title: "Unmapped",
        isUnmapped: true,
        tileState: "needs-review",
        pieces: [
          { key: "x1", title: "", state: "built", rowKey: "work:x1", agentIds: [], actionableItems: [] },
        ],
      }),
    ],
    finished: [{
      key: "fn:work:built-only",
      title: "Built awaiting verify",
      isLive: false,
      timeLabel: "10:40 AM ET",
      endedAt: NOW - 20 * MIN,
      subLabel: "Built, not live",
      detailText: null,
      reworkCount: null,
      providerText: "Gemini",
      partCount: 1,
      rowKey: "work:built-only",
    }],
  });

  const promises = [
    {
      id: "prom-unplaced",
      title: "Voice notes export",
      detail: "Export timeline notes as markdown",
      order: 1,
      updatedAt: new Date(NOW - 10 * MIN).toISOString(),
      groups: [],
      parts: [{ id: "vn-1", title: "Markdown writer", groupId: null, pieces: [{ id: "p1", text: "Writer", done: false }], ready: false, working: [] }],
    },
  ];

  const split = buildFloorHistorySplit({ model, promises, now: NOW });
  assert.deepEqual(split.history.map(it => it.id), ["tile:done-confirmed"]);
  assert.ok(split.byId["tile:mixed-group"], "mixed group stays findable");
  assert.equal(split.byId["tile:mixed-group"].historyEligible, false);
  assert.ok(split.byId["tile:held-group"], "held group stays findable");
  assert.equal(split.byId["tile:held-group"].historyEligible, false);
  assert.ok(split.byId["tile:unknown-group"], "unknown group stays findable");
  assert.equal(split.byId["tile:unknown-group"].historyEligible, false);
  assert.ok(split.byId["tile:unmapped"], "unlabeled/unmapped group stays findable");
  assert.equal(split.byId["tile:unmapped"].unlabeledFallback, true);
  assert.ok(split.byId["work:built-only"], "built awaiting verification stays findable");
  assert.equal(split.byId["work:built-only"].bucket, "recent");
  assert.equal(split.byId["work:built-only"].historyEligible, false);
  assert.ok(split.byId["promise-unplaced:prom-unplaced"], "unplaced promise stays findable in Coming");
  assert.equal(split.byId["promise-unplaced:prom-unplaced"].bucket, "coming");
  assert.equal(split.counts.unplacedPromises, 1);
});

test("History search and local restore move item back out of History without losing counts", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: true,
    finished: [
      {
        key: "fn:work:alpha",
        title: "Search indexing speedup",
        isLive: true,
        timeLabel: "10:15 AM ET",
        endedAt: NOW - 45 * MIN,
        subLabel: "Live",
        detailText: "Gemini",
        reworkCount: null,
        providerText: "Gemini",
        partCount: 2,
        rowKey: "work:alpha",
        completionWorkId: "alpha",
      },
      {
        key: "fn:work:beta",
        title: "Archive keyboard nav",
        isLive: false,
        timeLabel: "Yesterday",
        endedAt: NOW - 30 * 60 * MIN,
        subLabel: "Landed",
        detailText: "Claude",
        reworkCount: null,
        providerText: "Claude",
        partCount: 1,
        rowKey: "work:beta",
      },
    ],
  });

  const before = buildFloorHistorySplit({ model, now: NOW });
  assert.equal(before.counts.historyConfirmed, 2);
  assert.equal(before.counts.currentTotal, 0, "confirmed history outcomes are separate from current");
  assert.equal(before.counts.allTotal, 2);
  assert.equal(filterFloorHistory(before.all, "keyboard").length, 1);
  assert.equal(filterFloorHistory(before.all, "alpha").length, 1);

  const after = buildFloorHistorySplit({ model, now: NOW, restoredHistoryKeys: new Set(["work:alpha"]) });
  assert.equal(after.counts.historyConfirmed, 1);
  assert.equal(after.counts.currentTotal, 1, "restored item returns to current count");
  assert.equal(after.counts.allTotal, 2, "All total stays identical");
  assert.equal(after.byId["work:alpha"].restoredFromHistory, true);
  assert.equal(after.byId["work:alpha"].bucket, "recent");
  assert.equal(filterFloorHistory(after.all, "alpha").length, 0);
});

test("137-item inventory counts distinct current outcomes separately from All", () => {
  const tiles = [];
  for (let i = 0; i < 60; i++) {
    tiles.push(makeTile(`done-${i}`, {
      title: `Completed feature ${i}`,
      tileState: "landed",
      isLive: false,
      pieces: [{ key: `d-${i}`, title: `Unit ${i}`, state: "built", rowKey: `work:done-${i}`, agentIds: [], actionableItems: [] }],
    }));
  }
  for (let i = 0; i < 40; i++) {
    tiles.push(makeTile(`open-${i}`, {
      title: `Active feature ${i}`,
      tileState: "moving",
      pieces: [{ key: `o-${i}`, title: `Unit ${i}`, state: "building", rowKey: `work:open-${i}`, agentIds: [], actionableItems: [] }],
    }));
  }
  for (let i = 0; i < 20; i++) {
    tiles.push(makeTile(`mixed-${i}`, {
      title: `Mixed feature ${i}`,
      tileState: "next",
      pieces: [
        { key: `mx-a-${i}`, title: `Done ${i}`, state: "built", rowKey: `work:mx-a-${i}`, agentIds: [], actionableItems: [] },
        { key: `mx-b-${i}`, title: `Todo ${i}`, state: "notStarted", rowKey: `work:mx-b-${i}`, agentIds: [], actionableItems: [] },
      ],
    }));
  }
  for (let i = 0; i < 17; i++) {
    tiles.push(makeTile(`held-${i}`, {
      title: `Held feature ${i}`,
      tileState: "next",
      pieces: [{ key: `hd-${i}`, title: `Hold ${i}`, state: "idle", hold: true, rowKey: `work:hd-${i}`, agentIds: [], actionableItems: [] }],
    }));
  }
  assert.equal(tiles.length, 137);

  const split = buildFloorHistorySplit({ model: emptyFloorModel({ mapTiles: tiles, isEmpty: false, isQuiet: false }), now: NOW });
  assert.equal(split.counts.allTotal, 137);
  assert.equal(split.counts.historyConfirmed, 60);
  assert.equal(split.counts.currentTotal, 77);
  assert.equal(split.counts.currentTotal + split.counts.historyConfirmed, split.counts.allTotal);
});

test("stale/disconnected data marks all moving work as stale (never moving)", () => {
  const model = emptyFloorModel({
    disconnected: true,
    cuesFrozen: true,
    isEmpty: false,
    isQuiet: false,
    moving: [{
      key: "mv:work:live",
      title: "Live build",
      state: "building",
      pillLabel: "Building",
      workerLabel: "Builder · Claude",
      agentId: "a1",
      stepText: "Compiling",
      turnStartedAt: NOW - 5 * MIN,
      turnElapsedText: "5 min",
      lastActiveAt: NOW - 3 * MIN,
      lastActiveText: "last active 3 min ago",
      startedAt: NOW - 10 * MIN,
      elapsedText: "10 min",
      startedLabel: null,
      doing: "Compiling assets",
      lastLine: null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      reworkCount: null,
      checkRound: null,
      failedChecks: null,
      checkLoopLabel: null,
      stalled: false,
      frozenMs: null,
      rowKey: "work:live",
      workIds: ["live"],
      featureKey: null,
    }],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });
  assert.equal(split.now[0].motion, "stale");
  assert.equal(split.counts.moving, 0);
  assert.match(split.now[0].ageText ?? "", /^stale/);
});

test("open counts add up strictly, permission asks avoid duplicates, and Coming cards carry who/age/order", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      {
        key: "ub:work:ask-1",
        kind: "needs-you",
        tag: "NEEDS YOU",
        title: "Approve dock toll rule",
        reason: "1 permission request",
        ageText: "waiting 5 min",
        ageSinceAt: NOW - 5 * MIN,
        rowKey: "work:ask-1",
        workId: "ask-1",
        agentId: "ag-ask-1",
        featureKey: null,
        actionKind: "decide",
        actionLabel: "Decide",
        actionableItem: null,
      },
      {
        key: "ub:work:hold-1",
        kind: "paused",
        tag: "PAUSED",
        title: "Dry dock schedule",
        reason: "Paused on hold",
        ageText: "held 10 min",
        ageSinceAt: NOW - 10 * MIN,
        rowKey: "work:hold-1",
        workId: "hold-1",
        agentId: null,
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
    ],
    moving: [{
      key: "mv:work:mv-1",
      title: "Boom swing calibration",
      state: "building",
      pillLabel: "BUILDING",
      workerLabel: "Builder · Gemini",
      agentId: "ag-mv-1",
      stepText: "Calibrating",
      turnStartedAt: NOW - 4 * MIN,
      turnElapsedText: "4 min",
      lastActiveAt: NOW - MIN,
      lastActiveText: "active 1 min ago",
      startedAt: NOW - 5 * MIN,
      elapsedText: "5 min",
      startedLabel: null,
      doing: "Tuning counterweight curve",
      lastLine: null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      reworkCount: null,
      checkRound: null,
      failedChecks: null,
      checkLoopLabel: null,
      stalled: false,
      frozenMs: null,
      rowKey: "work:mv-1",
      workIds: ["mv-1"],
      featureKey: "Pier Crane",
    }],
    nextUp: [{
      key: "nx:q-1",
      title: "Mist sensor wiring",
      detail: "Connect humidity sensor to horn trigger",
      scopeChips: [],
      waitKind: null,
      waitLabel: null,
      unlocksText: null,
      waitsOnText: null,
      laneLabel: "Dock",
      isApproved: false,
      laneId: "dock",
      source: "queue",
      rowKey: "work:q-1",
      awaitingOwnerOk: false,
    }],
    finished: [
      {
        key: "fn:work:built-1",
        title: "Cargo latch check",
        isLive: false,
        timeLabel: "10:45 AM ET",
        endedAt: NOW - 15 * MIN,
        subLabel: "Built, not live",
        detailText: null,
        reworkCount: null,
        providerText: "Gemini",
        partCount: 1,
        rowKey: "work:built-1",
      },
      {
        key: "fn:work:live-1",
        title: "Harbor Module 01",
        isLive: true,
        timeLabel: "10:30 AM ET",
        endedAt: NOW - 30 * MIN,
        subLabel: "Live",
        detailText: null,
        reworkCount: null,
        providerText: "Gemini",
        partCount: 1,
        rowKey: "work:live-1",
      },
    ],
  });

  const agentsById = new Map([
    ["ag-ask-1", {
      id: "ag-ask-1",
      updatedAt: new Date(NOW - 2 * MIN).toISOString(),
      lastMessage: "Drafted flat vs tiered options; paused before writing config.",
      pendingPermissions: [{
        id: "p1",
        name: "Bash",
        title: "Apply dock toll config",
        description: "Choose flat fee or tiered berth schedule",
      }],
    }],
  ]);

  const promises = [{
    id: "prom-voice",
    title: "Harbor Radio Transcript",
    detail: "Unplaced promise awaiting lane assignment.",
    order: 3,
    updatedAt: new Date(NOW - 40 * MIN).toISOString(),
    groups: [],
    parts: [{ id: "hr-1", title: "Audio capture", groupId: null, image: null, pieces: [{ id: "p4", text: "Mic buffer", done: false }], ready: false, working: [] }],
  }];

  const split = buildFloorHistorySplit({ model, promises, agentsById, now: NOW });

  // Disjoint open counts add up strictly
  assert.equal(
    split.counts.now + split.counts.coming + split.counts.recentToVerify + split.counts.recentRestored,
    split.counts.currentTotal,
  );
  assert.equal(split.counts.comingQueued + split.counts.unplacedPromises, split.counts.coming);
  assert.equal(split.counts.recentToVerify, 1);

  // Moving work sorts ahead of held so true moving work stays above the fold alongside blockers
  const mvIdx = split.activeAndBlockers.findIndex(i => i.id === "work:mv-1");
  const holdIdx = split.activeAndBlockers.findIndex(i => i.id === "work:hold-1");
  assert.ok(mvIdx >= 0 && holdIdx >= 0 && mvIdx < holdIdx, "moving work should appear before held items");

  // Permission ask carries actual action, distinct reason, and distinct latest event (never generic duplicate)
  const ask = split.byId["work:ask-1"];
  assert.equal(ask.blocker?.summary, "Bash: Apply dock toll config");
  assert.equal(ask.askReason, "Choose flat fee or tiered berth schedule");
  assert.equal(ask.latestEvent, "Drafted flat vs tiered options; paused before writing config.");
  assert.doesNotMatch(ask.evidence.detail ?? "", /permission request/i);

  // Coming unplaced promise carries who, age, order, and drops redundant "Unplaced promise" text
  const unplaced = split.byId["promise-unplaced:prom-voice"];
  assert.equal(unplaced.who, "Unassigned");
  assert.match(unplaced.ageText ?? "", /^updated 40/);
  assert.match(unplaced.step ?? "", /Order #3/);
  assert.doesNotMatch(unplaced.step ?? "", /unplaced promise/i);
  assert.equal(unplaced.latestChange, null, "redundant generic detail is omitted");

  // Consistent finished label ("LIVE" / "Live")
  const live = split.byId["work:live-1"];
  assert.equal(live.badge, "LIVE");
  assert.equal(live.evidence.label, "Live");
});

test("copy drops generic Next fallbacks and moves mixed classification to plain reason (idea-4771)", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    moving: [{
      key: "mv:work:mv-build",
      title: "Boom swing calibration",
      state: "building",
      pillLabel: "BUILDING",
      workerLabel: "Builder · Gemini",
      agentId: "ag-mv-1",
      stepText: "Working",
      turnStartedAt: NOW - 4 * MIN,
      turnElapsedText: "4 min",
      lastActiveAt: NOW - MIN,
      lastActiveText: "active 1 min ago",
      startedAt: NOW - 5 * MIN,
      elapsedText: "5 min",
      startedLabel: null,
      doing: "Tuning counterweight curve",
      lastLine: null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      reworkCount: null,
      checkRound: null,
      failedChecks: null,
      checkLoopLabel: null,
      stalled: false,
      frozenMs: null,
      rowKey: "work:mv-build",
      workIds: ["mv-build"],
      featureKey: "Pier Crane",
    }],
    unblock: [
      {
        key: "ub:work:st-1",
        kind: "stalled",
        tag: "STALLED",
        title: "Tide gauge sync",
        reason: "Worker quiet 24 min",
        ageText: "stalled 24 min",
        ageSinceAt: NOW - 24 * MIN,
        rowKey: "work:st-1",
        workId: "st-1",
        agentId: null,
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
      {
        key: "ub:work:hd-1",
        kind: "paused",
        tag: "PAUSED",
        title: "Dry dock schedule",
        reason: "On hold",
        ageText: "held 10 min",
        ageSinceAt: NOW - 10 * MIN,
        rowKey: "work:hd-1",
        workId: "hd-1",
        agentId: null,
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
    ],
    nextUp: [{
      key: "nx:q-plain",
      title: "Fog horn mist sensor",
      detail: "",
      scopeChips: [],
      waitKind: null,
      waitLabel: null,
      unlocksText: null,
      waitsOnText: null,
      laneLabel: "Dock",
      isApproved: false,
      laneId: "dock",
      source: "queue",
      rowKey: "work:q-plain",
      awaitingOwnerOk: false,
    }],
    mapTiles: [
      makeTile("mixed-crane", {
        title: "Pier Crane",
        tileState: "next",
        pieces: [
          { key: "c1", title: "Cable tension", state: "built", rowKey: "work:c1", agentIds: [], actionableItems: [] },
          { key: "c2", title: "Boom swing", state: "building", rowKey: "work:c2", agentIds: [], actionableItems: [] },
        ],
      }),
    ],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });

  // Moving work stays ahead of stalled and held (never re-ranked below)
  const mvIdx = split.activeAndBlockers.findIndex(i => i.id === "work:mv-build");
  const stIdx = split.activeAndBlockers.findIndex(i => i.id === "work:st-1");
  const hdIdx = split.activeAndBlockers.findIndex(i => i.id === "work:hd-1");
  assert.ok(mvIdx >= 0 && stIdx > mvIdx && hdIdx > mvIdx, "moving work stays ranked above stalled/held");

  // Generic "Finish current step" and "Queued" Next fallbacks are dropped
  const mv = split.byId["work:mv-build"];
  assert.equal(mv.nextStep, null);
  assert.doesNotMatch(mv.nextStep ?? "", /Finish current step/i);
  const q = split.byId["work:q-plain"];
  assert.equal(q.nextStep, null);

  // Mixed classification is moved out of nextStep into a plain reason line
  const mixed = split.byId["tile:mixed-crane"];
  assert.equal(mixed.nextStep, null);
  assert.doesNotMatch(mixed.nextStep ?? "", /Contains both done|kept out of History/i);
  assert.match(mixed.reason ?? "", /some parts still open, so it stays on Floor/i);
  assert.doesNotMatch(mixed.evidence.detail ?? "", /Contains both done and open\/held\/unknown/i);
});

test("queued Coming row with waitLabel 'queued' and no known action keeps status copy but drops Next line", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    nextUp: [{
      key: "nx:q-wait-label",
      title: "Bilge pump sensor check",
      detail: "",
      scopeChips: [],
      waitKind: "slot",
      waitLabel: "queued",
      unlocksText: null,
      waitsOnText: null,
      laneLabel: "Dock",
      isApproved: false,
      laneId: "dock",
      source: "queue",
      rowKey: "work:q-wait-label",
      awaitingOwnerOk: false,
    }],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });
  const q = split.byId["work:q-wait-label"];
  assert.ok(q, "queued row present in split model");
  assert.equal(q.badge, "QUEUED", "queued stays as status badge copy");
  assert.equal(q.step, "Queue #1", "queued stays as status step copy");
  assert.equal(q.nextStep, null, "queued waitLabel must never become Next step");
});

test("R4 live-shaped fixture: 10 pairs + 1 quad merge with children/actions/evidence, blocked/held/waiting/superseded stay separate from failed, titles prefer promise/part/tile", () => {
  const plainNames = [
    "Crane telemetry buffer", "Berth queue retry", "Fog horn threshold", "Tide chart cache",
    "Cargo manifest sync", "Winch brake monitor", "Pier lighting timer", "Mooring line check",
    "Radar sweep filter", "Fuel dock readout", "Ballast valve alarm", "Pilot boat tracker",
    "Dock gate latch", "Harbor radio log", "Buoy battery alert", "Sluice gate sensor",
    "Slipway ramp check", "Crane boom limit", "Shore power meter", "Seawall pump sync",
    "Channel depth chart", "Container seal scan", "Tug dispatch queue", "Wharf weather feed",
    "Anchor chain gauge", "Berth fender alert", "Dry dock schedule", "Icebreaker routing",
    "Beacon flash sync", "Spill boom monitor", "Customs manifest", "Quay crane lock",
  ];
  const rawGoal = (idx, label) =>
    `Fix ${label.toLowerCase()} state transition when harbor scheduler refreshes overnight after sleep cycle ${idx}`;

  const unblock = [];
  const mapTiles = [];
  const promises = [];
  const workItems = [];

  const addWork = (id, lane = "dock", extra = {}) => {
    workItems.push({ workId: id, project: "harborworks", lane, state: "blocked", blockReason: extra.blockReason ?? "status blocked", ...extra });
  };
  const addPromise = (idx, partId, unitTitle, featureName) => {
    promises.push({
      id: `prom-ls-${idx}`,
      title: featureName,
      detail: `Synthetic promise for ${featureName}`,
      order: idx,
      updatedAt: new Date(NOW - (10 + idx) * MIN).toISOString(),
      groups: [],
      parts: [{
        id: partId,
        title: unitTitle,
        groupId: null,
        features: [featureName],
        pieces: [{ id: `pc-${idx}`, text: unitTitle, done: false }],
        ready: false,
        working: [],
      }],
    });
  };
  const makeBlockedTile = (key, title, rowKey, workId, extra = {}) => ({
    key,
    title,
    tone: "blocked",
    tileState: extra.tileState ?? "blocked",
    isLive: false,
    isUnmapped: extra.isUnmapped ?? false,
    statusText: extra.statusText ?? "Blocked",
    stepText: extra.stepText ?? "Blocked by upstream unit",
    finishTimeLabel: null,
    progress: null,
    stepRatio: null,
    reworkCount: null,
    pieceCount: extra.pieces?.length ?? 2,
    builtCount: (extra.pieces ?? []).filter(p => p.state === "built" || p.state === "live").length,
    rowKey,
    workIds: [workId],
    agentIds: extra.agentIds ?? [],
    actionableItems: extra.actionableItems ?? [],
    pieces: extra.pieces ?? [
      { key: `${key}#1`, title: `${title} A`, state: "frozen", rowKey, agentIds: [], actionableItems: [] },
      { key: `${key}#2`, title: `${title} B`, state: "idle", rowKey: null, agentIds: [], actionableItems: [] },
    ],
  });

  // 1 quad (1 unblock + 3 tiles = 4 items) with distinct children, actions, and evidence
  addWork("q-01", "dock");
  addPromise(0, "part-q-01", plainNames[0], "Crane Telemetry");
  unblock.push({
    key: "ub:unit:q-01", kind: "failed", tag: "FAILED",
    title: rawGoal(0, plainNames[0]),
    reason: "status blocked", ageText: "stopped 12 min ago", ageSinceAt: NOW - 12 * MIN,
    rowKey: "unit:q-01", workId: "q-01", agentId: "ag-q-ub", featureKey: "Crane Telemetry",
    actionKind: "inspect", actionLabel: "Inspect",
    actionableItem: { key: "act-q-ub", kind: "ask", text: "Check telemetry queue", owner: "lead" },
  });
  mapTiles.push(
    makeBlockedTile("tile-q-01-a", plainNames[0], "unit:q-01", "q-01", {
      agentIds: ["ag-q-a"],
      actionableItems: [{ key: "act-q-a", kind: "ask", text: "Restart telemetry reader", owner: "lead" }],
      stepText: "Tile A evidence note",
      pieces: [
        { key: "q-01#a1", title: "Reader A", state: "frozen", rowKey: "unit:q-01", agentIds: [], actionableItems: [] },
        { key: "q-01#a2", title: "Reader B", state: "idle", rowKey: null, agentIds: [], actionableItems: [] },
      ],
    }),
    makeBlockedTile("tile-q-01-b", plainNames[0], "unit:q-01", "q-01", {
      agentIds: ["ag-q-b"],
      actionableItems: [{ key: "act-q-b", kind: "ask", text: "Verify dock fixture", owner: "lead" }],
      stepText: "Waiting on dock test fixture",
      pieces: [
        { key: "q-01#b1", title: "Fixture C", state: "idle", rowKey: null, agentIds: [], actionableItems: [] },
        { key: "q-01#b2", title: "Fixture D", state: "idle", rowKey: "unit:q-01", agentIds: [], actionableItems: [] },
      ],
    }),
    makeBlockedTile("tile-q-01-c", plainNames[0], "unit:q-01", "q-01", {
      stepText: "Tile C handoff evidence",
      pieces: [
        { key: "q-01#c1", title: "Handoff E", state: "idle", rowKey: "unit:q-01", agentIds: [], actionableItems: [] },
        { key: "q-01#c2", title: "Handoff F", state: "idle", rowKey: null, agentIds: [], actionableItems: [] },
      ],
    }),
  );

  // 10 pairs (10 unblock + 10 tiles = 20 items)
  for (let i = 1; i <= 10; i++) {
    const id = `pair-${String(i).padStart(2, "0")}`;
    const pname = plainNames[i];
    addWork(id, "dock");
    addPromise(i, `part-${id}`, pname, `Feature ${pname}`);
    unblock.push({
      key: `ub:unit:${id}`, kind: "failed", tag: "FAILED",
      title: rawGoal(i, pname),
      reason: "status blocked", ageText: `stopped ${10 + i} min ago`, ageSinceAt: NOW - (10 + i) * MIN,
      rowKey: `unit:${id}`, workId: id, agentId: null, featureKey: `Feature ${pname}`,
      actionKind: "inspect", actionLabel: "Inspect",
      actionableItem: { key: `act-${id}-ub`, kind: "ask", text: `Unblock ${id}`, owner: "lead" },
    });
    mapTiles.push(makeBlockedTile(`tile-${id}`, pname, `unit:${id}`, id, {
      stepText: `Evidence from tile ${id}`,
      actionableItems: [{ key: `act-${id}-tile`, kind: "ask", text: `Inspect tile ${id}`, owner: "lead" }],
    }));
  }

  // 16 solo unblocks (11 blocked + 1 superseded + 2 held + 1 owner-ask + 1 stalled)
  for (let i = 11; i <= 21; i++) {
    const id = `solo-${String(i - 10).padStart(2, "0")}`;
    const pname = plainNames[i];
    addWork(id, "dock");
    addPromise(i, `part-${id}`, pname, `Feature ${pname}`);
    unblock.push({
      key: `ub:unit:${id}`, kind: "failed", tag: "FAILED",
      title: rawGoal(i, pname),
      reason: "status blocked", ageText: `stopped ${20 + i} min ago`, ageSinceAt: NOW - (20 + i) * MIN,
      rowKey: `unit:${id}`, workId: id, agentId: null, featureKey: `Feature ${pname}`,
      actionKind: "inspect", actionLabel: "Inspect", actionableItem: null,
    });
  }
  addWork("solo-12", "dock", { blockReason: "SUPERSEDED by unit:solo-12b", superseded: true });
  addPromise(22, "part-solo-12", plainNames[22], `Feature ${plainNames[22]}`);
  unblock.push({
    key: "ub:unit:solo-12", kind: "failed", tag: "FAILED",
    title: `SUPERSEDED: ${rawGoal(22, plainNames[22])}`,
    reason: "SUPERSEDED by unit:solo-12b", ageText: "stopped 50 min ago", ageSinceAt: NOW - 50 * MIN,
    rowKey: "unit:solo-12", workId: "solo-12", agentId: null, featureKey: `Feature ${plainNames[22]}`,
    actionKind: "inspect", actionLabel: "Inspect", actionableItem: null,
  });
  addWork("solo-13", "dock", { blockReason: "HELD: waiting on partner lane" });
  addPromise(23, "part-solo-13", plainNames[23], `Feature ${plainNames[23]}`);
  unblock.push({
    key: "ub:unit:solo-13", kind: "failed", tag: "FAILED",
    title: `HELD: ${rawGoal(23, plainNames[23])}`,
    reason: "HELD: waiting on partner lane", ageText: "held 40 min", ageSinceAt: NOW - 40 * MIN,
    rowKey: "unit:solo-13", workId: "solo-13", agentId: null, featureKey: `Feature ${plainNames[23]}`,
    actionKind: "inspect", actionLabel: "Inspect", actionableItem: null,
  });
  addWork("solo-14", "dock", { blockReason: "HELD: parked for owner preview" });
  unblock.push({
    key: "ub:unit:solo-14", kind: "failed", tag: "FAILED",
    title: `HELD: ${plainNames[24]}`,
    reason: "HELD: parked for owner preview", ageText: "held 35 min", ageSinceAt: NOW - 35 * MIN,
    rowKey: "unit:solo-14", workId: "solo-14", agentId: null, featureKey: null,
    actionKind: "inspect", actionLabel: "Inspect", actionableItem: null,
  });
  unblock.push({
    key: "ub:unit:solo-15", kind: "needs-you", tag: "NEEDS YOU",
    title: plainNames[25],
    reason: "Pick retry window", ageText: "waiting 8 min", ageSinceAt: NOW - 8 * MIN,
    rowKey: "unit:solo-15", workId: "solo-15", agentId: null, featureKey: null,
    actionKind: "decide", actionLabel: "Decide", actionableItem: null,
  });
  unblock.push({
    key: "ub:unit:solo-16", kind: "stalled", tag: "STALLED",
    title: plainNames[26],
    reason: "Worker quiet 22 min", ageText: "stalled 22 min", ageSinceAt: null,
    rowKey: "unit:solo-16", workId: "solo-16", agentId: null, featureKey: null,
    actionKind: "inspect", actionLabel: "Inspect", actionableItem: null,
  });

  // 5 solo tiles (4 blocked + 1 mixed)
  for (let i = 27; i <= 30; i++) {
    const id = `tsolo-${String(i - 26).padStart(2, "0")}`;
    addWork(id, "dock");
    mapTiles.push(makeBlockedTile(`tile-${id}`, plainNames[i], `unit:${id}`, id));
  }
  mapTiles.push(makeBlockedTile("tile-tsolo-05", plainNames[31], "unit:tsolo-05", "tsolo-05", {
    tileState: "next",
    statusText: "Mixed",
    stepText: "1 done, 1 open",
    pieces: [
      { key: "tsolo-05#1", title: "Part A", state: "built", rowKey: "unit:tsolo-05-a", agentIds: [], actionableItems: [] },
      { key: "tsolo-05#2", title: "Part B", state: "notStarted", rowKey: "unit:tsolo-05-b", agentIds: [], actionableItems: [] },
    ],
  }));

  const split = buildFloorHistorySplit({
    model: emptyFloorModel({ mapTiles, unblock, isEmpty: false, isQuiet: false }),
    promises,
    workItems,
    projectId: "harborworks",
    now: NOW,
  });

  // 45 input items -> 32 deduplicated cards (21 singles + 10 pairs + 1 quad)
  assert.equal(split.now.length, 32);
  assert.equal(split.counts.moving, 0);
  assert.equal(split.counts.leadFailures, 0, "no real failures must be classified as failed");
  assert.equal(split.counts.blocked, 25);
  assert.equal(split.counts.waiting, 1);
  assert.equal(split.counts.held, 2);
  assert.equal(split.counts.superseded, 1);
  assert.equal(split.counts.stalled, 1);
  assert.equal(split.counts.ownerAsks, 1);
  assert.equal(split.counts.historyConfirmed, 0, "nothing promoted to History");

  // Quad kept distinct children, actions, agents, and evidence across all 4 copies
  const quad = split.byId["unit:q-01"];
  assert.ok(quad, "merged quad present");
  assert.equal(quad.parts.length, 6, "all 6 distinct child parts from tile copies preserved");
  assert.equal(quad.actionableItems?.length, 3, "all 3 distinct actions preserved");
  assert.ok(quad.rawIds.agentIds.includes("ag-q-ub") && quad.rawIds.agentIds.includes("ag-q-a") && quad.rawIds.agentIds.includes("ag-q-b"));
  assert.ok((quad.evidenceItems ?? []).some(e => /Tile A evidence note/.test(e)));
  assert.ok((quad.evidenceItems ?? []).some(e => /Waiting on dock test fixture/.test(e)));
  assert.ok((quad.evidenceItems ?? []).some(e => /Tile C handoff evidence/.test(e)));

  // Pair kept distinct actions & evidence
  const pair1 = split.byId["unit:pair-01"];
  assert.ok(pair1);
  assert.equal(pair1.actionableItems?.length, 2);
  assert.ok((pair1.evidenceItems ?? []).some(e => /Evidence from tile pair-01/.test(e)));

  // Raw goals replaced by plain names on cards while rawGoal stays preserved for the detail drawer
  assert.equal(quad.title, plainNames[0]);
  assert.match(quad.rawGoal ?? "", /overnight after sleep cycle 0/);
  assert.equal(split.byId["unit:solo-12"].title, plainNames[22]);
  assert.equal(split.byId["unit:solo-12"].nowKind, "superseded");
  assert.equal(split.byId["unit:solo-12"].badge, "SUPERSEDED");
  assert.equal(split.byId["unit:solo-13"].title, plainNames[23]);
  assert.equal(split.byId["unit:solo-13"].nowKind, "held");
  assert.equal(split.byId["unit:solo-13"].badge, "HELD");
  assert.equal(split.byId["unit:solo-14"].nowKind, "held");
  assert.equal(split.byId["tile:tile-tsolo-05"].badge, "MIXED");

  // Reconcile counts strictly without double counting
  assert.equal(
    split.counts.now + split.counts.coming + split.counts.recentDisjoint + split.counts.historyConfirmed,
    split.counts.allTotal,
  );
  assert.equal(split.counts.allTotal, 32);
});

test("dedupe keeps rowKey collisions across scopes and across different units separate, and never collapses missing/empty keys or titles", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      // Same rowKey, different lanes (dock vs hub) -> MUST stay separate
      { key: "ub:dock:shared", kind: "failed", tag: "FAILED", title: "Dock task", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:shared-scope", workId: "shared-scope", agentId: "a-dock", featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:hub:shared", kind: "failed", tag: "FAILED", title: "Hub task", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:shared-scope", workId: "shared-scope", agentId: "a-hub", featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      // Same rowKey, same lane, different underlying units -> MUST stay separate
      { key: "ub:unit-a", kind: "failed", tag: "FAILED", title: "Alpha unit", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:collided", workId: "unit-alpha", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      // Missing / empty rowKeys with identical titles -> MUST NEVER collapse
      { key: "ub:null-1", kind: "failed", tag: "FAILED", title: "Same title", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: null, workId: "n1", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:null-2", kind: "failed", tag: "FAILED", title: "Same title", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "", workId: "n2", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      // Different rowKeys with identical titles -> MUST NEVER match by title
      { key: "ub:t1", kind: "failed", tag: "FAILED", title: "Identical card name", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:title-1", workId: "title-1", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:t2", kind: "failed", tag: "FAILED", title: "Identical card name", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:title-2", workId: "title-2", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
    ],
    mapTiles: [
      makeTile("collided-tile", {
        title: "Beta unit",
        tileState: "blocked",
        statusText: "Blocked",
        rowKey: "unit:collided",
        workIds: ["unit-beta"],
        pieces: [{ key: "b#1", title: "Beta piece", state: "frozen", rowKey: "unit:collided", agentIds: [], actionableItems: [] }],
      }),
    ],
  });

  const workItems = [
    { workId: "unit-alpha", project: "harborworks", lane: "dock", state: "blocked" },
    { workId: "unit-beta", project: "harborworks", lane: "dock", state: "blocked" },
  ];
  const agentsById = new Map([
    ["a-dock", { id: "a-dock", labels: { team: "harborworks", lane: "dock" } }],
    ["a-hub", { id: "a-hub", labels: { team: "harborworks", lane: "hub" } }],
  ]);

  const split = buildFloorHistorySplit({ model, workItems, agentsById, projectId: "harborworks", now: NOW });
  assert.equal(split.now.length, 8, "all 8 non-duplicate / collided / empty-key / same-title items must stay separate");
  assert.equal(split.counts.allTotal, 8);
  assert.equal(new Set(split.now.map(i => i.id)).size, 8, "all IDs stay unique");
  assert.equal(split.counts.leadFailures, 0, "none of these blocked rows have verified failure evidence");
  assert.equal(split.counts.blocked, 8);
});

test("real failures still show as failed while blocked, held, waiting, superseded, and coming remain distinct", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      { key: "ub:rev", kind: "failed", tag: "FAILED", title: "Auth check", reason: "Review failed on r2", ageText: "5 min", ageSinceAt: null, rowKey: "unit:rev", workId: "rev", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:run", kind: "failed", tag: "FAILED", title: "Build step", reason: "Exit code 1", ageText: "5 min", ageSinceAt: null, rowKey: "unit:run", workId: "run", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:rst", kind: "failed", tag: "FAILED", title: "Runtime swap", reason: "Restart failed after landing", ageText: "5 min", ageSinceAt: null, rowKey: "unit:rst", workId: "rst", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:blk", kind: "failed", tag: "FAILED", title: "Queued unit", reason: "status blocked", ageText: "5 min", ageSinceAt: null, rowKey: "unit:blk", workId: "blk", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:hld", kind: "failed", tag: "FAILED", title: "HELD: Paused unit", reason: "HELD: owner pause", ageText: "5 min", ageSinceAt: null, rowKey: "unit:hld", workId: "hld", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:wt", kind: "failed", tag: "FAILED", title: "WAIT: Partner unit", reason: "Waiting on partner lane", ageText: "5 min", ageSinceAt: null, rowKey: "unit:wt", workId: "wt", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
      { key: "ub:sup", kind: "failed", tag: "FAILED", title: "SUPERSEDED: Old unit", reason: "SUPERSEDED by unit:new", ageText: "5 min", ageSinceAt: null, rowKey: "unit:sup", workId: "sup", agentId: null, featureKey: null, actionKind: "inspect", actionLabel: "Inspect", actionableItem: null },
    ],
    finished: [
      {
        key: "fn:rev-fail", title: "Verdict check", isLive: false, timeLabel: "10:20 AM ET", endedAt: NOW - 10 * MIN,
        subLabel: "Review failed", detailText: "Verdict: FAIL", reworkCount: null, providerText: "Sol", partCount: 1, rowKey: "unit:fn-rev",
      },
      {
        key: "fn:blk", title: "Blocked landing", isLive: false, timeLabel: "10:25 AM ET", endedAt: NOW - 5 * MIN,
        subLabel: "Blocked", detailText: "Dependency pending", reworkCount: null, providerText: "Gemini", partCount: 1, rowKey: "unit:fn-blk",
      },
      {
        key: "fn:ok", title: "Confirmed live item", isLive: true, timeLabel: "10:10 AM ET", endedAt: NOW - 20 * MIN,
        subLabel: "Live", detailText: null, reworkCount: null, providerText: "Gemini", partCount: 1, rowKey: "unit:fn-ok",
      },
    ],
    nextUp: [{
      key: "nx:1", title: "Upcoming feature", detail: "", scopeChips: [], waitKind: null, waitLabel: null,
      unlocksText: null, waitsOnText: null, laneLabel: "Dock", isApproved: false, laneId: "dock", source: "queue",
      rowKey: "unit:come-1", awaitingOwnerOk: false,
    }],
  });

  const split = buildFloorHistorySplit({ model, now: NOW, proposalsUnavailable: true });
  assert.equal(split.counts.leadFailures, 4, "3 unblock real failures + 1 Review failed finished row");
  assert.equal(split.counts.blocked, 2, "1 unblock blocked + 1 finished Blocked row");
  assert.equal(split.counts.held, 1);
  assert.equal(split.counts.waiting, 1);
  assert.equal(split.counts.superseded, 1);
  assert.equal(split.counts.coming, 1);
  assert.equal(split.counts.historyConfirmed, 1);
  assert.equal(split.counts.recentTodayConfirmed, 1, "today's confirmed item echoed in Recent is tracked separately");
  assert.equal(split.counts.recentDisjoint, 0);
  assert.equal(
    split.counts.now + split.counts.coming + split.counts.recentDisjoint + split.counts.historyConfirmed,
    split.counts.allTotal,
    "All equals disjoint bucket sum with zero double counting",
  );
  assert.equal(split.proposalsUnavailable, true);
  assert.equal(split.counts.proposalsUnavailable, true);
  assert.equal(split.counts.proposalsCount, null, "unavailable proposals must be null (unknown), never 0");
});

test("R4c (a): non-failure tile cards never show literal Failed while verified failures keep Failed", () => {
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    mapTiles: [
      makeTile("blk-tile", {
        title: "Anchor chain gauge",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: "Failed",
        rowKey: "work:blk-1",
        workIds: ["blk-1"],
        pieces: [{ key: "blk-1#1", title: "Anchor chain gauge", state: "frozen", rowKey: "work:blk-1", agentIds: [], actionableItems: [] }],
      }),
      makeTile("hld-tile", {
        title: "HELD: Tug dispatch",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: "Failed",
        rowKey: "work:hld-1",
        workIds: ["hld-1"],
        pieces: [{ key: "hld-1#1", title: "Tug dispatch", state: "frozen", rowKey: "work:hld-1", agentIds: [], actionableItems: [] }],
      }),
      makeTile("wait-tile", {
        title: "Waiting buoy check",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: "Waiting on partner lane",
        rowKey: "work:wt-1",
        workIds: ["wt-1"],
        pieces: [{ key: "wt-1#1", title: "Waiting buoy check", state: "frozen", rowKey: "work:wt-1", agentIds: [], actionableItems: [] }],
      }),
      makeTile("sup-tile", {
        title: "SUPERSEDED: Old radar",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: "Failed",
        rowKey: "work:sup-1",
        workIds: ["sup-1"],
        pieces: [{ key: "sup-1#1", title: "Old radar", state: "frozen", rowKey: "work:sup-1", agentIds: [], actionableItems: [] }],
      }),
      makeTile("real-fail-tile", {
        title: "Broken build",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: "Review failed",
        rowKey: "work:fail-1",
        workIds: ["fail-1"],
        pieces: [{ key: "fail-1#1", title: "Broken build", state: "frozen", rowKey: "work:fail-1", agentIds: [], actionableItems: [] }],
      }),
    ],
    inspectors: {
      "blk-tile": { key: "blk-tile", lastLine: "Failed", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "blk-tile", canDecide: false },
      "hld-tile": { key: "hld-tile", lastLine: "Failed", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "hld-tile", canDecide: false },
      "wait-tile": { key: "wait-tile", lastLine: "Failed", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "wait-tile", canDecide: false },
      "sup-tile": { key: "sup-tile", lastLine: "Failed", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "sup-tile", canDecide: false },
      "real-fail-tile": { key: "real-fail-tile", lastLine: "Failed", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "real-fail-tile", canDecide: false },
    },
  });

  const workItems = [
    { workId: "blk-1", project: "harborworks", lane: "dock", blockReason: "status blocked" },
    { workId: "hld-1", project: "harborworks", lane: "dock", blockReason: "HELD: waiting on owner" },
    { workId: "wt-1", project: "harborworks", lane: "dock", blockReason: "waiting on dock lane" },
    { workId: "sup-1", project: "harborworks", lane: "dock", superseded: true, blockReason: "SUPERSEDED by unit:new" },
    { workId: "fail-1", project: "harborworks", lane: "dock", dispatch: { status: "failed" }, blockReason: "Exit code 1" },
  ];

  const split = buildFloorHistorySplit({ model, workItems, projectId: "harborworks", now: NOW });
  for (const [id, expectedKind, expectedStep] of [
    ["tile:blk-tile", "blocked", "Blocked"],
    ["tile:hld-tile", "held", "On hold"],
    ["tile:wait-tile", "waiting", "Waiting on partner lane"],
    ["tile:sup-tile", "superseded", "Superseded"],
  ]) {
    const it = split.byId[id];
    assert.ok(it, `missing ${id}`);
    assert.equal(it.nowKind, expectedKind);
    assert.equal(it.step, expectedStep);
    assert.doesNotMatch(it.step ?? "", /\bfailed\b/i, `${id} step must not say Failed`);
    assert.doesNotMatch(it.latestChange ?? "", /\bfailed\b/i, `${id} latestChange must not say Failed`);
    assert.doesNotMatch(it.blocker?.tag ?? "", /\bfailed\b/i, `${id} badge must not say Failed`);
    assert.doesNotMatch(it.blocker?.summary ?? "", /\bfailed\b/i, `${id} summary must not say Failed`);
    assert.doesNotMatch(it.evidence.label, /\bfailed\b/i, `${id} evidence.label must not say Failed`);
    for (const ev of it.evidenceItems ?? []) {
      assert.doesNotMatch(ev, /\bfailed\b/i, `${id} evidenceItems must not say Failed`);
    }
  }

  const realFail = split.byId["tile:real-fail-tile"];
  assert.ok(realFail);
  assert.equal(realFail.nowKind, "failed");
  assert.equal(realFail.badge, "FAILED");
  assert.match(realFail.step ?? "", /failed/i);
});

test("R4c (b): raw goal stays out of latestChange on cards and is preserved full in rawGoal for the drawer", () => {
  const fullGoal = "Fix ballast valve alarm state transition when harbor scheduler refreshes overnight after sleep cycle 10";
  const truncGoal = "Fix ballast valve alarm state transition when harbor scheduler refreshes overni…";
  const promises = [{
    id: "prom-raw",
    title: "Feature Ballast valve alarm",
    detail: "Synthetic promise",
    order: 1,
    updatedAt: new Date(NOW - 5 * MIN).toISOString(),
    groups: [],
    parts: [{ id: "part-raw", title: "Ballast valve alarm", groupId: null, features: ["Feature Ballast valve alarm"], pieces: [{ id: "pc-1", text: "Ballast", done: false }], ready: false, working: [] }],
  }];
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    mapTiles: [
      makeTile("raw-tile", {
        title: truncGoal,
        tone: "blocked",
        tileState: "blocked",
        statusText: "Failed",
        stepText: null,
        rowKey: "work:raw-1",
        workIds: ["raw-1"],
        pieces: [{ key: "raw-1#1", title: truncGoal, state: "frozen", rowKey: "work:raw-1", agentIds: [], actionableItems: [] }],
      }),
      makeTile("note-tile", {
        title: "Harbor radio log",
        tone: "blocked",
        tileState: "blocked",
        statusText: "Blocked",
        stepText: null,
        rowKey: "work:note-1",
        workIds: ["note-1"],
        pieces: [{ key: "note-1#1", title: "Harbor radio log", state: "frozen", rowKey: "work:note-1", agentIds: [], actionableItems: [] }],
      }),
    ],
    inspectors: {
      "raw-tile": { key: "raw-tile", lastLine: fullGoal, workerLabel: null, elapsedText: null, startedAt: null, featureKey: "feature:feature ballast valve alarm", canDecide: false },
      "note-tile": { key: "note-tile", lastLine: "Tests green on branch, waiting on CI", workerLabel: null, elapsedText: null, startedAt: null, featureKey: "note-tile", canDecide: false },
    },
  });
  const workItems = [
    { workId: "raw-1", project: "harborworks", lane: "dock", blockReason: "status blocked", nextAction: fullGoal },
    { workId: "note-1", project: "harborworks", lane: "dock", blockReason: "status blocked", nextAction: "Harbor radio log" },
  ];
  const split = buildFloorHistorySplit({ model, promises, workItems, projectId: "harborworks", now: NOW });
  const rawCard = split.byId["tile:raw-tile"];
  assert.ok(rawCard);
  assert.equal(rawCard.title, "Ballast valve alarm");
  assert.equal(rawCard.latestChange, null, "raw goal must not appear in card latestChange");
  assert.equal(rawCard.rawGoal, fullGoal, "full untruncated raw goal preserved for drawer");

  const noteCard = split.byId["tile:note-tile"];
  assert.ok(noteCard);
  assert.equal(noteCard.latestChange, "Tests green on branch, waiting on CI", "distinct non-goal lastLine stays visible");
});

test("R4c (c): shared ask identity merges duplicate owner-ask copies and keeps distinct IDs, scopes, and rowKeys apart", () => {
  // 1. Merge case: same scope, same nonempty rowKey, same permission ID (perm:ag-ls-ask:p-ls)
  const mergeModel = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [{
      key: "ub:feat:retry rule",
      kind: "needs-you",
      tag: "NEEDS YOU",
      title: "Retry Rule",
      reason: "1 permission request",
      ageText: null,
      ageSinceAt: null,
      rowKey: "feat:retry rule",
      workId: null,
      agentId: "ag-ls-ask",
      featureKey: "feature:retry rule",
      actionKind: "decide",
      actionLabel: "Decide",
      actionableItem: { kind: "ask-agent", id: "ag-ls-ask", text: "1 permission request(s)" },
      actionableItems: [{ kind: "ask-agent", id: "ag-ls-ask", text: "1 permission request(s)" }],
    }],
    mapTiles: [{
      ...makeTile("feature:retry rule", {
        title: "Retry Rule",
        tone: "needs",
        tileState: "needs",
        statusText: "Needs you",
        stepText: "1 permission request",
        rowKey: "feat:retry rule",
        workIds: [],
        agentIds: ["ag-ls-ask"],
        pieces: [{ key: "feat:retry rule", title: "Retry Rule", state: "waiting", rowKey: "feat:retry rule", agentIds: ["ag-ls-ask"], actionableItems: [{ kind: "ask-agent", id: "ag-ls-ask", text: "1 permission request(s)" }] }],
      }),
      actionableItems: [{ kind: "ask-agent", id: "ag-ls-ask", text: "1 permission request(s)" }],
    }],
  });
  const agentsMerge = new Map([
    ["ag-ls-ask", {
      id: "ag-ls-ask",
      lastMessage: "Paused for owner decision on retry window.",
      pendingPermissions: [{ id: "p-ls", name: "Bash", title: "Apply retry rule", description: "Choose 5s or 15s backoff" }],
      labels: { team: "harborworks", lane: "dock" },
    }],
  ]);
  const merged = buildFloorHistorySplit({ model: mergeModel, agentsById: agentsMerge, projectId: "harborworks", now: NOW });
  assert.equal(merged.ownerAsks.length, 1, "same scope + rowKey + perm ID merges to one owner-ask card");
  assert.equal(merged.ownerAsks[0].id, "feat:retry rule");
  assert.equal(merged.ownerAsks[0].actionableItems?.length, 1);
  assert.deepEqual(merged.ownerAsks[0].rawIds.askIds, ["perm:ag-ls-ask:p-ls", "ask-agent:ag-ls-ask"]);

  // 2. Keep-apart cases: different perm IDs, different ask-agent IDs, missing specific ID, different scopes, different rowKeys
  const apartModel = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      // Same agent & rowKey, DIFFERENT perm IDs (p-1 vs p-2) -> kept apart
      {
        key: "ub:same-ag-1", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask 1", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-perm", workId: null, agentId: "ag-p1", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-p1", text: "1 permission request(s)" },
        actionableItems: [{ kind: "ask-agent", id: "ag-p1", text: "1 permission request(s)" }],
      },
      {
        key: "ub:same-ag-2", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask 2", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-perm", workId: null, agentId: "ag-p2", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-p2", text: "1 permission request(s)" },
        actionableItems: [{ kind: "ask-agent", id: "ag-p2", text: "1 permission request(s)" }],
      },
      // Same rowKey, DIFFERENT agents (no perm IDs) -> kept apart
      {
        key: "ub:diff-ag-1", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask A", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-ag", workId: null, agentId: "ag-a", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-a", text: "Need A" },
        actionableItems: [{ kind: "ask-agent", id: "ag-a", text: "Need A" }],
      },
      {
        key: "ub:diff-ag-2", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask B", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-ag", workId: null, agentId: "ag-b", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-b", text: "Need B" },
        actionableItems: [{ kind: "ask-agent", id: "ag-b", text: "Need B" }],
      },
      // Same perm/agent ID, DIFFERENT scopes (dock vs hub) -> kept apart
      {
        key: "ub:scope-1", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Dock ask", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-scope", workId: null, agentId: "ag-dock", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-shared", text: "Need dock" },
        actionableItems: [{ kind: "ask-agent", id: "ag-shared", text: "Need dock" }],
      },
      {
        key: "ub:scope-2", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Hub ask", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-diff-scope", workId: null, agentId: "ag-hub", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-shared", text: "Need hub" },
        actionableItems: [{ kind: "ask-agent", id: "ag-shared", text: "Need hub" }],
      },
      // Same ask ID, DIFFERENT rowKeys -> kept apart
      {
        key: "ub:rk-1", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask R1", ageText: null, ageSinceAt: null,
        rowKey: "feat:retry-rk-1", workId: null, agentId: "ag-rk", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-rk", text: "Need R1" },
        actionableItems: [{ kind: "ask-agent", id: "ag-rk", text: "Need R1" }],
      },
      {
        key: "ub:rk-2", kind: "needs-you", tag: "NEEDS YOU", title: "Retry Rule", reason: "Ask R2", ageText: null, ageSinceAt: null,
        rowKey: "work:retry-rk-2", workId: null, agentId: "ag-rk", featureKey: null, actionKind: "decide", actionLabel: "Decide",
        actionableItem: { kind: "ask-agent", id: "ag-rk", text: "Need R2" },
        actionableItems: [{ kind: "ask-agent", id: "ag-rk", text: "Need R2" }],
      },
    ],
  });
  const agentsApart = new Map([
    ["ag-p1", { id: "ag-p1", pendingPermissions: [{ id: "p-1" }], labels: { team: "harborworks", lane: "dock" } }],
    ["ag-p2", { id: "ag-p2", pendingPermissions: [{ id: "p-2" }], labels: { team: "harborworks", lane: "dock" } }],
    ["ag-a", { id: "ag-a", labels: { team: "harborworks", lane: "dock" } }],
    ["ag-b", { id: "ag-b", labels: { team: "harborworks", lane: "dock" } }],
    ["ag-dock", { id: "ag-dock", labels: { team: "harborworks", lane: "dock" } }],
    ["ag-hub", { id: "ag-hub", labels: { team: "harborworks", lane: "hub" } }],
    ["ag-rk", { id: "ag-rk", pendingPermissions: [{ id: "p-rk" }], labels: { team: "harborworks", lane: "dock" } }],
  ]);
  const apart = buildFloorHistorySplit({ model: apartModel, agentsById: agentsApart, projectId: "harborworks", now: NOW });
  assert.equal(apart.ownerAsks.length, 8, "all 8 different-id / different-scope / different-rowKey asks must stay separate");
  assert.equal(new Set(apart.ownerAsks.map(i => i.id)).size, 8);
});

test("M1: approved Coming row only says Ready for a lead to pick up when nextBucket is ready", () => {
  const baseNx = (id, title, nextBucket, extra = {}) => ({
    key: `nx:${id}`,
    dedupeKey: `unit:${id}`,
    nextBucket,
    title,
    detail: null,
    scopeChips: [],
    waitKind: null,
    waitLabel: null,
    unlocksText: null,
    waitsOnText: null,
    laneLabel: "Dock",
    isApproved: true,
    laneId: "dock",
    source: "promise",
    rowKey: `unit:${id}`,
    awaitingOwnerOk: false,
    ...extra,
  });

  const model = emptyFloorModel({
    approved: [
      {
        key: "ap:ready",
        title: "Quiet Ready Item",
        detail: null,
        scopeChips: [],
        unlocksText: null,
        waitsOnText: null,
        laneLabel: "Dock",
        waitTag: "needs a lead",
        nextBucket: "ready",
        laneId: "dock",
        rowKey: "unit:ap-ready",
      },
      {
        key: "ap:held",
        title: "Quiet Held Item",
        detail: null,
        scopeChips: [],
        unlocksText: null,
        waitsOnText: null,
        laneLabel: "Dock",
        waitTag: "needs a lead",
        nextBucket: "held",
        laneId: "dock",
        rowKey: "unit:ap-held",
      },
    ],
    nextUp: [
      baseNx("nx-ready", "Next Ready Item", "ready"),
      baseNx("nx-held", "Next Held Item", "held"),
      baseNx("nx-owner", "Next Owner Item", "owner"),
      baseNx("nx-waiting", "Next Waiting Item", "waiting"),
      baseNx("nx-unknown", "Next Unknown Item", "unknown"),
      baseNx("nx-waiting-label", "Next Waiting With Label", "waiting", { waitLabel: "after Hull Seal" }),
    ],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });
  assert.equal(split.byId["unit:ap-ready"]?.nextStep, "Ready for a lead to pick up");
  assert.equal(split.byId["unit:nx-ready"]?.nextStep, "Ready for a lead to pick up");

  const nonReady = [
    ["unit:ap-held", "on hold"],
    ["unit:nx-held", "on hold"],
    ["unit:nx-owner", "needs you"],
    ["unit:nx-waiting", "waiting on its dependency"],
    ["unit:nx-unknown", "state could not be determined"],
    ["unit:nx-waiting-label", "after Hull Seal"],
  ];
  for (const [id, expected] of nonReady) {
    const item = split.byId[id];
    assert.ok(item, `expected item ${id} in split`);
    assert.equal(item.nextStep, expected, `${id} nextStep`);
    assert.equal(/ready/i.test(item.nextStep ?? ""), false, `${id} nextStep must not contain Ready`);
  }
});

test("resolveSplitOpenFeatureKey routes only single-work mv/ub rows to rowKey (idea-4899 L1)", () => {
  // Single real work mv/ub rows override synthetic group featureKey.
  assert.equal(
    resolveSplitOpenFeatureKey({
      inspectKey: "mv:work:work-a",
      featureKey: "promise:p-group",
      rawIds: { rowKey: "work:work-a", tileKey: "promise:p-group", workIds: ["work-a"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }),
    "work:work-a",
  );
  assert.equal(
    resolveSplitOpenFeatureKey({
      inspectKey: "ub:work:work-err",
      featureKey: "feature:group",
      rawIds: { rowKey: "work:work-err", tileKey: "feature:group", workIds: ["work-err"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }),
    "work:work-err",
  );

  // Zero-work synthetic row keys must never override item.featureKey.
  for (const [inspectKey, rowKey, featureKey] of [
    ["ub:proposal:vibesquad:desk:prop-1", "proposal:vibesquad:desk:prop-1", null],
    ["ub:proposal:vibesquad:desk:prop-1", "proposal:vibesquad:desk:prop-1", "promise:p1"],
    ["ub:lane:desk", "lane:desk", "feature:desk"],
    ["mv:next:desk:item-1", "next:desk:item-1", "promise:p2"],
    ["mv:work:missing-id", "work:missing-id", "promise:p3"],
  ]) {
    assert.equal(
      resolveSplitOpenFeatureKey({
        inspectKey,
        featureKey,
        rawIds: { rowKey, tileKey: null, workIds: [], agentIds: [], featureKey: null, promiseId: null, partId: null },
      }),
      featureKey,
      `zero-work ${inspectKey} must fall back to featureKey`,
    );
  }

  // Multi-work mv/ub rows and non-row-inspectors keep item.featureKey.
  assert.equal(
    resolveSplitOpenFeatureKey({
      inspectKey: "ub:work:work-p1",
      featureKey: "promise:p-multi",
      rawIds: { rowKey: "work:work-p1", tileKey: "promise:p-multi", workIds: ["work-p1", "work-p2"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }),
    "promise:p-multi",
  );
  assert.equal(
    resolveSplitOpenFeatureKey({
      inspectKey: "fn:work:work-a",
      featureKey: "promise:p-solo",
      rawIds: { rowKey: "work:work-a", tileKey: "promise:p-solo", workIds: ["work-a"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }),
    "promise:p-solo",
  );
});

test("resolveSplitSuiteMatch enforces exact single-work and group isolation (idea-4899 L2)", () => {
  const matchA = { item: { key: "r_1" }, workId: "work-a", agentId: "a1", rowKey: "work:work-a" };
  const matchSolo = { item: { key: "r_2" }, workId: "work-solo", agentId: "a2", rowKey: "work:work-solo" };
  const matchSynthetic = { item: { key: "r_3" }, workId: "work-other", agentId: "a3", rowKey: "feat:collide" };
  const matchMap = new Map([
    ["work:work-a", matchA],
    ["work:work-solo", matchSolo],
    ["feat:collide", matchSynthetic],
  ]);
  const onePart = [{ key: "p1", title: "P1", stateLabel: "Built", state: "built", confirmedDone: true, isOpen: false, isHeld: false, isUnknown: false, evidence: "" }];
  const twoParts = [
    ...onePart,
    { key: "p2", title: "P2", stateLabel: "Open", state: "building", confirmedDone: false, isOpen: true, isHeld: false, isUnknown: false, evidence: "" },
  ];

  // Single moving row inside a multi-piece group still shows its own exact suite match.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "mv:work:work-a",
      parts: twoParts,
      rawIds: { rowKey: "work:work-a", tileKey: "promise:p-grp", workIds: ["work-a"], agentIds: ["a1"], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    matchA,
  );
  // Single non-moving unblock row shows its own match.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "ub:work:work-a",
      parts: [],
      rawIds: { rowKey: "work:work-a", tileKey: null, workIds: ["work-a"], agentIds: ["a1"], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    matchA,
  );
  // Single non-moving tile/finished item (<= 1 part, 1 workId) shows its own match.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "fn:work:work-solo",
      parts: onePart,
      rawIds: { rowKey: "work:work-solo", tileKey: "promise:p-solo", workIds: ["work-solo"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    matchSolo,
  );
  // Grouped non-row-inspector (parts > 1) never leaks a piece's suite match even with 1 workId.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "feat:group",
      parts: twoParts,
      rawIds: { rowKey: "work:work-a", tileKey: "feat:group", workIds: ["work-a"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    null,
  );
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "fn:work:work-solo",
      parts: twoParts,
      rawIds: { rowKey: "work:work-solo", tileKey: "feat:group", workIds: ["work-solo"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    null,
  );
  // Multi-work mv/ub rows never leak a single work item's suite match.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "ub:work:work-a",
      parts: twoParts,
      rawIds: { rowKey: "work:work-a", tileKey: "promise:p-multi", workIds: ["work-a", "work-b"], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    null,
  );
  // Zero-work rows never match even on a colliding rowKey.
  assert.equal(
    resolveSplitSuiteMatch({
      inspectKey: "ub:feat:collide",
      parts: [],
      rawIds: { rowKey: "feat:collide", tileKey: null, workIds: [], agentIds: [], featureKey: null, promiseId: null, partId: null },
    }, matchMap),
    null,
  );
  assert.equal(resolveSplitSuiteMatch(null, matchMap), null);
});

test("buildFloorModel -> buildFloorHistorySplit preserves all workIds on multi-work unblock rows (idea-4899)", () => {
  const status = {
    projects: { vibesquad: { posture: "push" } },
    work: [
      { workId: "work-p1", project: "vibesquad", lane: "desk", state: "blocked", nextAction: "Part 1", blockReason: "Exit code 1", createdAt: new Date(NOW - 60 * MIN).toISOString(), updatedAt: new Date(NOW - 10 * MIN).toISOString(), dispatch: { attempts: [] } },
      { workId: "work-p2", project: "vibesquad", lane: "desk", state: "blocked", nextAction: "Part 2", blockReason: "Exit code 1", createdAt: new Date(NOW - 60 * MIN).toISOString(), updatedAt: new Date(NOW - 10 * MIN).toISOString(), dispatch: { attempts: [] } },
      { workId: "work-q1", project: "vibesquad", lane: "desk", state: "blocked", nextAction: "Solo Q1", blockReason: "Exit code 1", createdAt: new Date(NOW - 60 * MIN).toISOString(), updatedAt: new Date(NOW - 10 * MIN).toISOString(), dispatch: { attempts: [] } },
    ],
    promises: [
      { project: "vibesquad", proposalId: "p-multi", title: "Multi Work Promise", workIds: ["work-p1", "work-p2"], state: "approved" },
    ],
    laneNext: {},
    laneFeatureUnits: {},
    history: { units: [] },
  };
  const views = [{
    team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "desk", name: "Desk" }] },
    members: [],
    lanes: [{ lane: { id: "desk", name: "Desk" }, members: [] }],
  }];
  const timing = buildFeatureTimelineTiming({ status, projectId: "vibesquad", pending: [], views, now: NOW, history: null });
  const floorModel = buildFloorModel({ timing, status, projectId: "vibesquad", views, promises: [], now: NOW, disconnected: false, lastSyncedMs: NOW });
  const split = buildFloorHistorySplit({ model: floorModel, promises: [], projectId: "vibesquad", now: NOW });

  const multiUb = floorModel.unblock.find(u => u.rowKey === "work:work-p1");
  assert.ok(multiUb, "expected multi-work unblock item");
  assert.deepEqual(multiUb.workIds, ["work-p1", "work-p2"]);

  const multiSplit = split.byId["work:work-p1"];
  assert.ok(multiSplit, "expected multi-work split item");
  assert.deepEqual(multiSplit.rawIds.workIds, ["work-p1", "work-p2"]);
  assert.equal(resolveSplitOpenFeatureKey(multiSplit), "promise:p-multi");

  const matchMap = new Map([
    ["work:work-p1", { item: { key: "r_p1" }, workId: "work-p1", agentId: "a1", rowKey: "work:work-p1" }],
    ["work:work-q1", { item: { key: "r_q1" }, workId: "work-q1", agentId: "a2", rowKey: "work:work-q1" }],
  ]);
  assert.equal(resolveSplitSuiteMatch(multiSplit, matchMap), null, "multi-work unblock row must not leak single-work suite readout");

  const soloSplit = split.byId["work:work-q1"];
  assert.ok(soloSplit, "expected single-work unblock item");
  assert.deepEqual(soloSplit.rawIds.workIds, ["work-q1"]);
  assert.equal(resolveSplitOpenFeatureKey(soloSplit), "work:work-q1");
  assert.equal(resolveSplitSuiteMatch(soloSplit, matchMap)?.workId, "work-q1");
});

test("stale UNKNOWN coming item for an already-landed/live tile moves cleanly to History instead of staying on Floor", () => {
  const trPieces = Array.from({ length: 15 }, (_, i) => ({
    key: `tr-${i + 1}`,
    title: `Timeline part ${i + 1}`,
    state: i < 10 ? "live" : "built",
    rowKey: "work:promise:timeline-redux",
    agentIds: [],
    actionableItems: [],
  }));
  const alphaPieces = Array.from({ length: 3 }, (_, i) => ({
    key: `alpha-${i + 1}`,
    title: `Alpha part ${i + 1}`,
    state: "live",
    rowKey: `work:alpha-${i + 1}`,
    agentIds: [],
    actionableItems: [],
  }));
  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    mapTiles: [
      makeTile("promise:timeline-redux", {
        title: "Timeline Redux",
        tileState: "landed",
        isLive: false,
        rowKey: "work:promise:timeline-redux",
        pieces: trPieces,
      }),
      makeTile("promise:alpha-done", {
        title: "Alpha Done",
        tileState: "live",
        isLive: true,
        rowKey: "work:alpha-1",
        pieces: alphaPieces,
      }),
      makeTile("mixed-keep", {
        title: "Mixed Feature",
        tileState: "next",
        rowKey: "work:mixed-keep",
        pieces: [
          { key: "mk-1", title: "Done part", state: "live", rowKey: "work:mixed-keep", agentIds: [], actionableItems: [] },
          { key: "mk-2", title: "Open part", state: "notStarted", rowKey: "work:mixed-keep", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("held-keep", {
        title: "Held Feature",
        tileState: "next",
        rowKey: "work:held-keep",
        pieces: [
          { key: "hk-1", title: "Held part", state: "idle", hold: true, rowKey: "work:held-keep", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("verify-keep", {
        title: "Built Awaiting Verify",
        tileState: "ready",
        rowKey: "work:verify-keep",
        pieces: [
          { key: "vk-1", title: "Built part", state: "built", rowKey: "work:verify-keep", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("dnc-keep", {
        title: "No Code Feature",
        tileState: "landed",
        rowKey: "work:dnc-keep",
        pieces: [
          { key: "dnc-1", title: "Doc note", state: "doneNoCode", rowKey: "work:dnc-keep", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("unmapped", {
        title: "Unmapped",
        isUnmapped: true,
        tileState: "live",
        isLive: true,
        rowKey: "work:unmapped-keep",
        pieces: [
          { key: "unm-1", title: "Mystery", state: "live", rowKey: "work:unmapped-keep", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("collide-done", {
        title: "Collide Done",
        tileState: "landed",
        rowKey: "work:collide",
        pieces: [
          { key: "cd-1", title: "Done", state: "built", rowKey: "work:collide", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("collide-open", {
        title: "Collide Open",
        tileState: "next",
        rowKey: "work:collide",
        pieces: [
          { key: "co-1", title: "Open", state: "notStarted", rowKey: "work:collide", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("promise:rev-prom@1", {
        title: "Rev Prom v1",
        tileState: "landed",
        rowKey: "work:rev-v1",
        pieces: [
          { key: "rp-1", title: "Done v1", state: "built", rowKey: "work:rev-v1", agentIds: [], actionableItems: [] },
        ],
      }),
      makeTile("promise:rev-prom@2", {
        title: "Rev Prom v2",
        tileState: "next",
        rowKey: "work:rev-v2",
        pieces: [
          { key: "rp-2", title: "Open v2", state: "notStarted", rowKey: "work:rev-v2", agentIds: [], actionableItems: [] },
        ],
      }),
    ],
    nextUp: [
      { key: "nx:work:promise:timeline-redux", rowKey: "work:promise:timeline-redux", title: "Timeline Redux", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:proposal:vibesquad:core:alpha-done", rowKey: "proposal:vibesquad:core:alpha-done", title: "Alpha Done", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:unknown-unstarted", rowKey: "work:unknown-unstarted", title: "Truly Unknown", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:mixed-keep", rowKey: "work:mixed-keep", title: "Mixed Feature", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:held-keep", rowKey: "work:held-keep", title: "Held Feature", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:verify-keep", rowKey: "work:verify-keep", title: "Built Awaiting Verify", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:dnc-keep", rowKey: "work:dnc-keep", title: "No Code Feature", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:unmapped-keep", rowKey: "work:unmapped-keep", title: "Unmapped Live", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:collide", rowKey: "work:collide", title: "Colliding Row", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
      { key: "nx:work:promise:rev-prom", rowKey: "work:promise:rev-prom", title: "Ambiguous Rev Promise", detail: null, waitLabel: "unknown", waitsOnText: null, unlocksText: null, laneLabel: "Core", isApproved: false, awaitingOwnerOk: false, nextBucket: "unknown" },
    ],
  });

  const split = buildFloorHistorySplit({ model, now: NOW });

  // Timeline Redux & Alpha Done are cleared off Coming/Now and land cleanly in History with all parts.
  assert.equal(split.coming.some(it => /Timeline Redux|Alpha Done/.test(it.title)), false, "landed tiles must not stay in Coming");
  assert.equal(split.now.some(it => /Timeline Redux|Alpha Done/.test(it.title)), false, "landed tiles must not stay in Now");

  const trHist = split.history.find(it => it.title === "Timeline Redux");
  assert.ok(trHist, "Timeline Redux must appear in History");
  assert.equal(trHist.badge, "LANDED");
  assert.equal(trHist.parts.length, 15);
  assert.equal(trHist.evidence.confirmedDone, true);

  const alphaHist = split.history.find(it => it.title === "Alpha Done");
  assert.ok(alphaHist, "Alpha Done must appear in History");
  assert.equal(alphaHist.badge, "LIVE");
  assert.equal(alphaHist.parts.length, 3);

  // Every non-confirmed / truly-unknown / colliding / multi-rev item MUST stay visible on Floor.
  for (const rk of [
    "work:unknown-unstarted",
    "work:mixed-keep",
    "work:held-keep",
    "work:verify-keep",
    "work:dnc-keep",
    "work:unmapped-keep",
    "work:collide",
    "work:promise:rev-prom",
  ]) {
    assert.ok(split.coming.some(it => it.id === rk), `${rk} must stay visible in Coming`);
    assert.equal(split.history.some(it => it.rawIds.rowKey === rk), false, `${rk} must NOT enter History`);
  }
});

test("queued revision 2 on landed 15-part Timeline Redux stays consistent across counts.nextSplit, nextUp, Coming, and History (H1)", () => {
  const P = "vibesquad";
  const partCount = 15;
  const landedWork = Array.from({ length: partCount }, (_, i) => ({
    workId: `tr-part-${i + 1}`,
    project: P,
    lane: "dock",
    state: "done",
    promiseRef: "timeline-redux",
    nextAction: `Timeline part ${i + 1}`,
    publish: { state: "published", finishedAt: new Date(NOW - (30 - i) * MIN).toISOString(), sha: `abc00${i.toString(16).padStart(2, "0")}` },
  }));
  const historyUnits = Array.from({ length: partCount }, (_, i) => ({
    unit: `tr-part-${i + 1}`,
    workId: `tr-part-${i + 1}`,
    promiseId: "timeline-redux",
    feature: "Timeline Redux",
    writerStartAt: NOW - (90 - i) * MIN,
    lastEventAt: NOW - (30 - i) * MIN,
    landedAt: NOW - (30 - i) * MIN,
    landedSha: `abc00${i.toString(16).padStart(2, "0")}`,
    inRunningVersion: i < 10 ? true : "unknown",
  }));
  const views = [{ team: { id: P, name: "VibeSquad", lanes: [{ id: "dock", name: "Dock" }] }, lanes: [{ lane: { id: "dock", name: "Dock" }, members: [] }] }];

  const runScenario = (promises) => {
    const status = {
      generatedAt: new Date(NOW).toISOString(),
      projects: {},
      promises,
      work: landedWork,
      history: { generatedAt: NOW, runningVersionState: "checked", units: historyUnits },
    };
    const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW, history: status.history });
    const model = buildFloorModel({ timing, groupsExtra: { status, projectId: P, views, history: status.history }, status, projectId: P, views, promises: [], now: NOW, disconnected: false, lastSyncedMs: NOW - 2000 });
    const split = buildFloorHistorySplit({ model, now: NOW, projectId: P });
    return { model, split };
  };

  // (a) Single completed revision only: excluded from counts.nextSplit, nextUp, and Coming; visible in History.
  const singleRev = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "in-progress", workIds: landedWork.map(w => w.workId) },
  ]);
  assert.equal(singleRev.model.counts.nextSplit.unknown, 0);
  assert.equal(singleRev.model.nextUp.some(n => /Timeline Redux/i.test(n.title)), false);
  assert.equal(singleRev.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(singleRev.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (b) Landed rev 1 + queued rev 2: BOTH floorLogic and floorHistorySplit keep the queued revision visible.
  const multiRev = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "in-progress", workIds: landedWork.map(w => w.workId) },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "queued", workIds: [] },
  ]);
  assert.equal(multiRev.model.counts.nextSplit.unknown, 1);
  assert.equal(multiRev.model.nextSplit.unknown.length, 1);
  assert.equal(multiRev.model.nextUp.length, 1);
  assert.deepEqual(multiRev.model.multipleRevPromiseIds, ["timeline-redux"]);
  const comingRow = multiRev.split.coming.find(it => it.id === "work:promise:timeline-redux");
  assert.ok(comingRow, "queued revision 2 must stay visible in Coming when counted in Unknown");
  assert.equal(comingRow.badge, "UNKNOWN");
  assert.ok(multiRev.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));
  assert.equal(multiRev.split.coming.length, multiRev.model.nextUp.length);

  // (c) Promise guards (multipleRevPromiseIds / openWorkPromiseIds) win even when a finished tile shares rowKey.
  const sharedRowKeyTile = makeTile("promise:timeline-redux", {
    title: "Timeline Redux",
    tileState: "landed",
    isLive: false,
    rowKey: "work:promise:timeline-redux",
    pieces: Array.from({ length: partCount }, (_, i) => ({
      key: `tr-${i + 1}`,
      title: `Timeline part ${i + 1}`,
      state: i < 10 ? "live" : "built",
      rowKey: "work:promise:timeline-redux",
      agentIds: [],
      actionableItems: [],
    })),
  });
  const sharedNextItem = {
    key: "nx:work:promise:timeline-redux",
    rowKey: "work:promise:timeline-redux",
    title: "Timeline Redux",
    detail: null,
    waitLabel: "unknown",
    waitsOnText: null,
    unlocksText: null,
    laneLabel: "Dock",
    isApproved: false,
    awaitingOwnerOk: false,
    nextBucket: "unknown",
  };
  const guardedByMultiRev = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [sharedRowKeyTile], nextUp: [sharedNextItem], multipleRevPromiseIds: ["timeline-redux"] }),
    now: NOW,
  });
  assert.ok(guardedByMultiRev.coming.some(it => it.id === "work:promise:timeline-redux"), "multipleRevPromiseIds must beat shared rowKey lookup");
  const guardedByOpenWork = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [sharedRowKeyTile], nextUp: [sharedNextItem], openWorkPromiseIds: ["timeline-redux"] }),
    now: NOW,
  });
  assert.ok(guardedByOpenWork.coming.some(it => it.id === "work:promise:timeline-redux"), "openWorkPromiseIds must beat shared rowKey lookup");
});

test("older landed revision 1 does not keep stale UNKNOWN card once all 15 parts of revision 2 finish (M1)", () => {
  const P = "vibesquad";
  const partCount = 15;
  const landedWork = Array.from({ length: partCount }, (_, i) => ({
    workId: `tr-part-${i + 1}`,
    project: P,
    lane: "dock",
    state: "done",
    promiseRef: "timeline-redux",
    nextAction: `Timeline part ${i + 1}`,
    publish: { state: "published", finishedAt: new Date(NOW - (30 - i) * MIN).toISOString(), sha: `abc00${i.toString(16).padStart(2, "0")}` },
  }));
  const historyUnits = Array.from({ length: partCount }, (_, i) => ({
    unit: `tr-part-${i + 1}`,
    workId: `tr-part-${i + 1}`,
    promiseId: "timeline-redux",
    feature: "Timeline Redux",
    writerStartAt: NOW - (90 - i) * MIN,
    lastEventAt: NOW - (30 - i) * MIN,
    landedAt: NOW - (30 - i) * MIN,
    landedSha: `abc00${i.toString(16).padStart(2, "0")}`,
    inRunningVersion: i < 10 ? true : "unknown",
  }));
  const views = [{ team: { id: P, name: "VibeSquad", lanes: [{ id: "dock", name: "Dock" }] }, lanes: [{ lane: { id: "dock", name: "Dock" }, members: [] }] }];

  const runScenario = (promises, extraWork = []) => {
    const status = {
      generatedAt: new Date(NOW).toISOString(),
      projects: {},
      promises,
      work: [...landedWork, ...extraWork],
      history: { generatedAt: NOW, runningVersionState: "checked", units: historyUnits },
    };
    const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW, history: status.history });
    const model = buildFloorModel({ timing, groupsExtra: { status, projectId: P, views, history: status.history }, status, projectId: P, views, promises: [], now: NOW, disconnected: false, lastSyncedMs: NOW - 2000 });
    const split = buildFloorHistorySplit({ model, now: NOW, projectId: P });
    return { model, split };
  };

  // (a) Landed rev 1 + rev 2 with stale state "in-progress" (all 15 parts landed, no newer rev).
  const rev2InProgressDone = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "landed", workIds: [] },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "in-progress", workIds: landedWork.map(w => w.workId) },
  ]);
  assert.equal(rev2InProgressDone.model.counts.nextSplit.unknown, 0);
  assert.equal(rev2InProgressDone.model.nextSplit.unknown.length, 0);
  assert.equal(rev2InProgressDone.model.approved.some(a => /Timeline Redux/i.test(a.title)), false);
  assert.equal(rev2InProgressDone.model.nextUp.some(n => /Timeline Redux/i.test(n.title)), false);
  assert.equal(rev2InProgressDone.model.multipleRevPromiseIds ?? undefined, undefined);
  assert.equal(rev2InProgressDone.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(rev2InProgressDone.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));
  assert.equal(rev2InProgressDone.split.coming.length, rev2InProgressDone.model.nextUp.length);

  // (b) Landed rev 1 + landed rev 2 (all 15 parts landed, no newer rev).
  const bothLanded = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "landed", workIds: [] },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "landed", workIds: landedWork.map(w => w.workId) },
  ]);
  assert.equal(bothLanded.model.counts.nextSplit.unknown, 0);
  assert.equal(bothLanded.model.nextSplit.unknown.length, 0);
  assert.equal(bothLanded.model.multipleRevPromiseIds ?? undefined, undefined);
  assert.equal(bothLanded.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(bothLanded.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (c) Landed rev 1 + rev 2 with stale state "part-landed" (all 15 parts landed, no newer rev).
  const rev2PartLandedAllDone = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "landed", workIds: [] },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "part-landed", workIds: landedWork.map(w => w.workId) },
  ]);
  assert.equal(rev2PartLandedAllDone.model.counts.nextSplit.unknown, 0);
  assert.equal(rev2PartLandedAllDone.model.multipleRevPromiseIds ?? undefined, undefined);
  assert.equal(rev2PartLandedAllDone.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(rev2PartLandedAllDone.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (d) Older stale in-progress rev 1 superseded by explicitly landed rev 2.
  const staleRev1NewerLandedRev2 = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "in-progress", workIds: [] },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "landed", workIds: landedWork.map(w => w.workId) },
  ]);
  assert.equal(staleRev1NewerLandedRev2.model.counts.nextSplit.unknown, 0);
  assert.equal(staleRev1NewerLandedRev2.model.multipleRevPromiseIds ?? undefined, undefined);
  assert.equal(staleRev1NewerLandedRev2.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(staleRev1NewerLandedRev2.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (e) Landed rev 1 + queued rev 2 (empty workIds): MUST stay visible in BOTH Unknown and Coming.
  const rev1LandedRev2Queued = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "landed", workIds: landedWork.map(w => w.workId) },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "queued", workIds: [] },
  ]);
  assert.equal(rev1LandedRev2Queued.model.counts.nextSplit.unknown, 1);
  assert.equal(rev1LandedRev2Queued.model.nextSplit.unknown.length, 1);
  assert.deepEqual(rev1LandedRev2Queued.model.multipleRevPromiseIds, ["timeline-redux"]);
  const queuedComing = rev1LandedRev2Queued.split.coming.find(it => it.id === "work:promise:timeline-redux");
  assert.ok(queuedComing, "queued rev 2 after landed rev 1 must stay visible in Coming");
  assert.equal(queuedComing.badge, "UNKNOWN");
  assert.ok(rev1LandedRev2Queued.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));
  assert.equal(rev1LandedRev2Queued.split.coming.length, rev1LandedRev2Queued.model.nextUp.length);

  // (f) Landed rev 1 + finished rev 2 + queued rev 3: MUST stay visible in BOTH Unknown and Coming.
  const rev3Queued = runScenario([
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 1, state: "landed", workIds: [] },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "in-progress", workIds: landedWork.map(w => w.workId) },
    { proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 3, state: "queued", workIds: [] },
  ]);
  assert.equal(rev3Queued.model.counts.nextSplit.unknown, 1);
  assert.deepEqual(rev3Queued.model.multipleRevPromiseIds, ["timeline-redux"]);
  assert.ok(rev3Queued.split.coming.some(it => it.id === "work:promise:timeline-redux" && it.badge === "UNKNOWN"));
  assert.equal(rev3Queued.split.coming.length, rev3Queued.model.nextUp.length);

  // (g) Versioned tiles: all finished allows cleanup; one unfinished blocks cleanup.
  const finishedRev1Tile = makeTile("promise:timeline-redux@1", {
    title: "Timeline Redux",
    tileState: "landed",
    isLive: false,
    rowKey: "work:promise:timeline-redux",
    pieces: [{ key: "tr-old", title: "Old part", state: "live", rowKey: "work:promise:timeline-redux", agentIds: [], actionableItems: [] }],
  });
  const finishedRev2Tile = makeTile("promise:timeline-redux@2", {
    title: "Timeline Redux",
    tileState: "landed",
    isLive: false,
    rowKey: "work:promise:timeline-redux@2",
    pieces: [{ key: "tr-new", title: "New part", state: "built", rowKey: "work:promise:timeline-redux@2", agentIds: [], actionableItems: [] }],
  });
  const openRev2Tile = makeTile("promise:timeline-redux@2", {
    title: "Timeline Redux",
    tileState: "planned",
    isLive: false,
    rowKey: "work:promise:timeline-redux@2",
    pieces: [{ key: "tr-new", title: "New part", state: "notStarted", rowKey: "work:promise:timeline-redux@2", agentIds: [], actionableItems: [] }],
  });
  const staleUnversionedNext = {
    key: "nx:work:promise:timeline-redux",
    rowKey: "work:promise:timeline-redux",
    title: "Timeline Redux",
    detail: null,
    waitLabel: "unknown",
    waitsOnText: null,
    unlocksText: null,
    laneLabel: "Dock",
    isApproved: false,
    awaitingOwnerOk: false,
    nextBucket: "unknown",
  };
  const bothTilesFinished = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [finishedRev1Tile, finishedRev2Tile], nextUp: [staleUnversionedNext] }),
    now: NOW,
  });
  assert.equal(bothTilesFinished.coming.some(it => it.id === "work:promise:timeline-redux"), false, "all-finished versioned tiles should allow stale Coming cleanup");
  const oneTileOpen = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [finishedRev1Tile, openRev2Tile], nextUp: [staleUnversionedNext] }),
    now: NOW,
  });
  assert.ok(oneTileOpen.coming.some(it => it.id === "work:promise:timeline-redux"), "unfinished versioned tile must keep Coming card visible");
});

test("single-current-revision queued rev 2 is never suppressed by older landed rev 1 work (H1)", () => {
  const P = "vibesquad";
  const partCount = 15;
  const makeWorks = (prefix, authRevision, count = partCount) =>
    Array.from({ length: count }, (_, i) => ({
      workId: `${prefix}-${i + 1}`,
      project: P,
      lane: "dock",
      state: "done",
      promiseRef: "timeline-redux",
      ...(authRevision !== undefined ? { authRevision } : {}),
      nextAction: `Timeline part ${i + 1}`,
      publish: { state: "published", finishedAt: new Date(NOW - (30 - i) * MIN).toISOString(), sha: `${prefix.slice(0, 3)}${i.toString(16).padStart(4, "0")}` },
    }));
  const makeHistory = (prefix, revision, count = partCount) =>
    Array.from({ length: count }, (_, i) => ({
      unit: `${prefix}-${i + 1}`,
      workId: `${prefix}-${i + 1}`,
      promiseId: "timeline-redux",
      ...(revision !== undefined ? { revision } : {}),
      feature: "Timeline Redux",
      writerStartAt: NOW - (90 - i) * MIN,
      lastEventAt: NOW - (30 - i) * MIN,
      landedAt: NOW - (30 - i) * MIN,
      landedSha: `${prefix.slice(0, 3)}${i.toString(16).padStart(4, "0")}`,
      inRunningVersion: i < 10 ? true : "unknown",
    }));
  const views = [{ team: { id: P, name: "VibeSquad", lanes: [{ id: "dock", name: "Dock" }] }, lanes: [{ lane: { id: "dock", name: "Dock" }, members: [] }] }];
  const runScenario = ({ promises, work, historyUnits }) => {
    const status = {
      generatedAt: new Date(NOW).toISOString(),
      projects: {},
      promises,
      work,
      history: { generatedAt: NOW, runningVersionState: "checked", units: historyUnits },
    };
    const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW, history: status.history });
    const model = buildFloorModel({ timing, groupsExtra: { status, projectId: P, views, history: status.history }, status, projectId: P, views, promises: [], now: NOW, disconnected: false, lastSyncedMs: NOW - 2000 });
    const split = buildFloorHistorySplit({ model, now: NOW, projectId: P });
    return { model, split };
  };

  const rev1Works = makeWorks("tr-r1", 1);
  const rev1History = makeHistory("tr-r1", 1);
  const untaggedWorks = makeWorks("tr-legacy", undefined);
  const untaggedHistory = makeHistory("tr-legacy", undefined);
  const rev2Works = makeWorks("tr-r2", 2);
  const rev2History = makeHistory("tr-r2", 2);

  // (a) Scheduler emits ONLY queued rev 2 (no rev 1 entry) + finished rev 1 works tagged authRevision: 1.
  const onlyQueuedRev2 = runScenario({
    promises: [{ proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "queued", workIds: [] }],
    work: rev1Works,
    historyUnits: rev1History,
  });
  assert.equal(onlyQueuedRev2.model.counts.nextSplit.unknown, 1);
  assert.equal(onlyQueuedRev2.model.nextSplit.unknown.length, 1);
  assert.deepEqual(onlyQueuedRev2.model.multipleRevPromiseIds, ["timeline-redux"]);
  assert.equal(onlyQueuedRev2.split.coming.length, 1);
  assert.equal(onlyQueuedRev2.split.coming[0].badge, "UNKNOWN");
  assert.ok(onlyQueuedRev2.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (b) Same with scheduler's emitted awaiting-start state (server/studio-scheduler.mjs promiseState).
  // On a quiet day, awaiting-start lands in model.approved (nextBucket: "unknown") and split.coming (UNKNOWN).
  const onlyAwaitingStartRev2 = runScenario({
    promises: [{ proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "awaiting-start", workIds: [] }],
    work: rev1Works,
    historyUnits: rev1History,
  });
  assert.deepEqual(onlyAwaitingStartRev2.model.multipleRevPromiseIds, ["timeline-redux"]);
  assert.equal(onlyAwaitingStartRev2.model.approved.length, 1);
  assert.equal(onlyAwaitingStartRev2.model.approved[0].nextBucket, "unknown");
  assert.equal(onlyAwaitingStartRev2.split.coming.length, 1);
  assert.equal(onlyAwaitingStartRev2.split.coming[0].badge, "UNKNOWN");
  assert.ok(onlyAwaitingStartRev2.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (c) Legacy untagged rev 1 works/history (omitted authRevision/revision) + ONLY queued rev 2.
  const untaggedRev1QueuedRev2 = runScenario({
    promises: [{ proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "queued", workIds: [] }],
    work: untaggedWorks,
    historyUnits: untaggedHistory,
  });
  assert.equal(untaggedRev1QueuedRev2.model.counts.nextSplit.unknown, 1);
  assert.equal(untaggedRev1QueuedRev2.model.nextSplit.unknown.length, 1);
  assert.deepEqual(untaggedRev1QueuedRev2.model.multipleRevPromiseIds, ["timeline-redux"]);
  assert.equal(untaggedRev1QueuedRev2.split.coming.length, 1);
  assert.equal(untaggedRev1QueuedRev2.split.coming[0].badge, "UNKNOWN");

  // (d) Mismatched workIds: rev 2 "in-progress" pointing only at authRevision: 1 finished works stays visible.
  // On a quiet day it sits in model.approved (nextBucket: "unknown") and split.coming (UNKNOWN).
  const mismatchedRev2WorkIds = runScenario({
    promises: [{ proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "in-progress", workIds: rev1Works.map(w => w.workId) }],
    work: rev1Works,
    historyUnits: rev1History,
  });
  assert.deepEqual(mismatchedRev2WorkIds.model.multipleRevPromiseIds, ["timeline-redux"]);
  assert.equal(mismatchedRev2WorkIds.model.approved.length, 1);
  assert.equal(mismatchedRev2WorkIds.model.approved[0].nextBucket, "unknown");
  assert.equal(mismatchedRev2WorkIds.split.coming.length, 1);
  assert.equal(mismatchedRev2WorkIds.split.coming[0].badge, "UNKNOWN");

  // (e) ONLY rev 2 in scheduler status AND all 15 rev 2 parts finished (authRevision: 2) + older landed rev 1 works -> cleared!
  const onlyFinishedRev2 = runScenario({
    promises: [{ proposalId: "timeline-redux", project: P, lane: "dock", title: "Timeline Redux", revision: 2, state: "in-progress", workIds: rev2Works.map(w => w.workId) }],
    work: [...rev1Works, ...rev2Works],
    historyUnits: [...rev1History, ...rev2History],
  });
  assert.equal(onlyFinishedRev2.model.counts.nextSplit.unknown, 0);
  assert.equal(onlyFinishedRev2.model.nextSplit.unknown.length, 0);
  assert.equal(onlyFinishedRev2.model.approved.some(a => /Timeline Redux/i.test(a.title)), false);
  assert.equal(onlyFinishedRev2.model.nextUp.some(n => /Timeline Redux/i.test(n.title)), false);
  assert.equal(onlyFinishedRev2.model.multipleRevPromiseIds ?? undefined, undefined);
  assert.equal(onlyFinishedRev2.split.coming.some(it => /Timeline Redux/i.test(it.title)), false);
  assert.ok(onlyFinishedRev2.split.history.some(it => /Timeline Redux/i.test(it.title) && (it.badge === "LANDED" || it.badge === "LIVE")));

  // (f) Direct split check: versioned coming row @2 is not suppressed by finished @1 or unversioned tile.
  const finishedRev1Tile = makeTile("promise:timeline-redux@1", {
    title: "Timeline Redux",
    tileState: "landed",
    rowKey: "work:promise:timeline-redux@2",
    pieces: [{ key: "r1", title: "Old part", state: "built", rowKey: "work:promise:timeline-redux@2", agentIds: [], actionableItems: [] }],
  });
  const unversionedTile = makeTile("promise:timeline-redux", {
    title: "Timeline Redux",
    tileState: "landed",
    rowKey: "work:promise:timeline-redux@2",
    pieces: [{ key: "r1u", title: "Legacy part", state: "built", rowKey: "work:promise:timeline-redux@2", agentIds: [], actionableItems: [] }],
  });
  const finishedRev2Tile = makeTile("promise:timeline-redux@2", {
    title: "Timeline Redux",
    tileState: "landed",
    rowKey: "work:promise:timeline-redux@2",
    pieces: [{ key: "r2", title: "New part", state: "built", rowKey: "work:promise:timeline-redux@2", agentIds: [], actionableItems: [] }],
  });
  const rev2Coming = {
    key: "nx:work:promise:timeline-redux@2",
    rowKey: "work:promise:timeline-redux@2",
    title: "Timeline Redux",
    detail: null,
    waitLabel: "unknown",
    waitsOnText: null,
    unlocksText: null,
    laneLabel: "Dock",
    isApproved: false,
    awaitingOwnerOk: false,
    nextBucket: "unknown",
  };
  assert.equal(
    buildFloorHistorySplit({ model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [finishedRev1Tile], nextUp: [rev2Coming] }), now: NOW }).coming.length,
    1,
    "finished @1 tile must not suppress @2 coming row",
  );
  assert.equal(
    buildFloorHistorySplit({ model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [unversionedTile], nextUp: [rev2Coming] }), now: NOW }).coming.length,
    1,
    "unversioned tile must not suppress @2 coming row",
  );
  assert.equal(
    buildFloorHistorySplit({ model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [finishedRev1Tile, finishedRev2Tile], nextUp: [rev2Coming] }), now: NOW }).coming.length,
    0,
    "finished @2 tile should clear @2 coming row",
  );
});

test("M1 (rn-e9532eab52b0): feature tile or different-promise tile never hides an explicit-revision coming row", () => {
  const rowKeyRev2 = "work:promise:example@2";
  const rowKeyRev1 = "work:promise:example@1";
  const makeFinishedTile = (key, rowKey) => makeTile(key, {
    title: "Example",
    tileState: "landed",
    rowKey,
    pieces: [{ key: `${key}#p1`, title: "Part", state: "built", rowKey, agentIds: [], actionableItems: [] }],
  });
  const makeComing = (rowKey) => ({
    key: `nx:${rowKey}`,
    rowKey,
    title: "Example",
    detail: null,
    waitLabel: "unknown",
    waitsOnText: null,
    unlocksText: null,
    laneLabel: "Dock",
    isApproved: false,
    awaitingOwnerOk: false,
    nextBucket: "unknown",
  });
  const run = (tile, rowKey) => buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [tile], nextUp: [makeComing(rowKey)] }),
    now: NOW,
  });

  // @2 row must NOT be hidden by feature:example or promise:other@* tiles.
  assert.equal(run(makeFinishedTile("feature:example", rowKeyRev2), rowKeyRev2).coming.length, 1, "feature:example must not hide @2 row");
  assert.equal(run(makeFinishedTile("promise:other@1", rowKeyRev2), rowKeyRev2).coming.length, 1, "promise:other@1 must not hide @2 row");
  assert.equal(run(makeFinishedTile("promise:other@2", rowKeyRev2), rowKeyRev2).coming.length, 1, "promise:other@2 must not hide @2 row");
  assert.equal(run(makeFinishedTile("promise:example@?", rowKeyRev2), rowKeyRev2).coming.length, 1, "promise:example@? must not hide @2 row");
  // @2 row IS cleared by matching finished promise:example@2 tile.
  assert.equal(run(makeFinishedTile("promise:example@2", rowKeyRev2), rowKeyRev2).coming.length, 0, "finished promise:example@2 should clear @2 row");

  // @1 row must NOT be hidden by a different promise's tile or unknown revision @?.
  assert.equal(run(makeFinishedTile("promise:other@1", rowKeyRev1), rowKeyRev1).coming.length, 1, "promise:other@1 must not hide @1 row");
  assert.equal(run(makeFinishedTile("promise:other@2", rowKeyRev1), rowKeyRev1).coming.length, 1, "promise:other@2 must not hide @1 row");
  assert.equal(run(makeFinishedTile("promise:example@?", rowKeyRev1), rowKeyRev1).coming.length, 1, "promise:example@? must not hide @1 row");
  // @1 row IS cleared by matching @1, unversioned single-rev collapse, or feature tile.
  assert.equal(run(makeFinishedTile("promise:example@1", rowKeyRev1), rowKeyRev1).coming.length, 0, "finished promise:example@1 should clear @1 row");
  assert.equal(run(makeFinishedTile("promise:example", rowKeyRev1), rowKeyRev1).coming.length, 0, "finished unversioned promise:example should clear @1 row");
  assert.equal(run(makeFinishedTile("feature:example", rowKeyRev1), rowKeyRev1).coming.length, 0, "finished feature:example should clear @1 row");
});

test("M2 (rn-e9532eab52b0): quiet-day approval with nextBucket held stays visible in Coming even on a finished tile", () => {
  const rowKey = "work:promise:held-approval";
  const finishedTile = makeTile("promise:held-approval", {
    title: "Held Approval",
    tileState: "landed",
    rowKey,
    pieces: [{ key: "ha#1", title: "Part", state: "built", rowKey, agentIds: [], actionableItems: [] }],
  });
  const makeApproval = (nextBucket) => ({
    key: `ap:${rowKey}`,
    title: "Held Approval",
    detail: "Paused by owner",
    scopeChips: [],
    unlocksText: null,
    waitsOnText: null,
    laneLabel: "Dock",
    waitTag: "needs a lead",
    nextBucket,
    laneId: "dock",
    rowKey,
  });

  const heldSplit = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, mapTiles: [finishedTile], approved: [makeApproval("held")] }),
    now: NOW,
  });
  assert.equal(heldSplit.coming.length, 1, "held quiet-day approval must stay visible in Coming");
  assert.equal(heldSplit.coming[0].badge, "HELD");
  assert.equal(heldSplit.coming[0].nowKind, "held");
  assert.equal(heldSplit.coming[0].nextStep, "on hold");

  // Contrast: stale unknown quiet-day approval on the same finished tile is still cleared.
  const unknownSplit = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, mapTiles: [finishedTile], approved: [makeApproval("unknown")] }),
    now: NOW,
  });
  assert.equal(unknownSplit.coming.length, 0, "stale unknown quiet-day approval should still be cleared by finished tile");
});

test("M1 (rn-09544305c9bc): different-promise tile never hides unversioned or @? coming rows", () => {
  const makeFinishedTile = (key, rowKey) => makeTile(key, {
    title: "Other",
    tileState: "landed",
    rowKey,
    pieces: [{ key: `${key}#p1`, title: "Part", state: "built", rowKey, agentIds: [], actionableItems: [] }],
  });
  const makeComing = (rowKey) => ({
    key: `nx:${rowKey}`,
    rowKey,
    title: "Example",
    detail: null,
    waitLabel: "unknown",
    waitsOnText: null,
    unlocksText: null,
    laneLabel: "Dock",
    isApproved: false,
    awaitingOwnerOk: false,
    nextBucket: "unknown",
  });
  const check = (tile, rowKey) => ({
    stale: isComingRowStaleOnFinishedTiles({ rowKey, index: indexFloorTilesForStaleCheck([tile]) }),
    comingCount: buildFloorHistorySplit({
      model: emptyFloorModel({ isEmpty: false, isQuiet: false, mapTiles: [tile], nextUp: [makeComing(rowKey)] }),
      now: NOW,
    }).coming.length,
  });

  // Unversioned work:promise:example must NOT be hidden by a different promise's finished tile.
  for (const otherKey of ["promise:other@1", "promise:other"]) {
    const res = check(makeFinishedTile(otherKey, "work:promise:example"), "work:promise:example");
    assert.equal(res.stale, false, `${otherKey} must not mark unversioned work:promise:example stale`);
    assert.equal(res.comingCount, 1, `${otherKey} must keep unversioned work:promise:example in Coming`);
  }

  // Unknown revision work:promise:example@? must NOT be hidden by a different promise's or numeric-rev tile.
  for (const otherKey of ["promise:other@1", "promise:other", "promise:example@1", "promise:example@2"]) {
    const res = check(makeFinishedTile(otherKey, "work:promise:example@?"), "work:promise:example@?");
    assert.equal(res.stale, false, `${otherKey} must not mark work:promise:example@? stale`);
    assert.equal(res.comingCount, 1, `${otherKey} must keep work:promise:example@? in Coming`);
  }

  // Same-promise finished tile still clears unversioned work:promise:example.
  for (const sameKey of ["promise:example", "promise:example@1"]) {
    const res = check(makeFinishedTile(sameKey, "work:promise:example"), "work:promise:example");
    assert.equal(res.stale, true, `${sameKey} should mark unversioned work:promise:example stale`);
    assert.equal(res.comingCount, 0, `${sameKey} should clear unversioned work:promise:example from Coming`);
  }
});

test("Floor signal cleanup (Now): pins live/moving work and fresh blockers; folds >2h idle/errored leads into nowStale without burying active workers or Decide asks", () => {
  const HOUR = 60 * MIN;
  const agentsById = new Map([
    ["ag-live", { id: "ag-live", status: "running", updatedAt: new Date(NOW - 5 * MIN).toISOString(), lastMessage: "Running tests" }],
    ["ag-old-running", { id: "ag-old-running", status: "running", updatedAt: new Date(NOW - 5 * HOUR).toISOString(), lastMessage: "Still compiling" }],
    ["ag-dead-lead", { id: "ag-dead-lead", status: "error", updatedAt: new Date(NOW - 8 * HOUR).toISOString(), lastError: "OAuth token expired" }],
    ["ag-stale-stall", { id: "ag-stale-stall", status: "idle", updatedAt: new Date(NOW - 4 * HOUR).toISOString(), lastMessage: "Quiet" }],
    ["ag-fresh-fail", { id: "ag-fresh-fail", status: "error", updatedAt: new Date(NOW - 30 * MIN).toISOString(), lastError: "Exit code 1" }],
    ["ag-old-ask", { id: "ag-old-ask", status: "idle", updatedAt: new Date(NOW - 12 * HOUR).toISOString(), lastMessage: "Waiting on owner" }],
  ]);

  const model = emptyFloorModel({
    isQuiet: false,
    isEmpty: false,
    moving: [
      {
        key: "mv:work:live-1",
        title: "Live feature build",
        state: "building",
        pillLabel: "Building",
        workerLabel: "Builder · Gemini",
        agentId: "ag-live",
        stepText: "Implementing API",
        turnStartedAt: NOW - 10 * MIN,
        turnElapsedText: "10 min",
        lastActiveAt: NOW - 2 * MIN,
        lastActiveText: "active 2 min ago",
        startedAt: NOW - 15 * MIN,
        elapsedText: "15 min",
        startedLabel: null,
        doing: "Writing handlers",
        lastLine: "All checks green",
        chunks: [],
        pieces: [],
        waitsOn: [],
        unblocks: [],
        reworkCount: null,
        checkRound: null,
        failedChecks: null,
        checkLoopLabel: null,
        stalled: false,
        frozenMs: null,
        rowKey: "work:live-1",
        workIds: ["live-1"],
        featureKey: "feat:live-1",
      },
    ],
    unblock: [
      {
        key: "ub:work:dead-lead",
        kind: "failed",
        tag: "FAILED",
        title: "Old OAuth-expired lead",
        reason: "Auth failed: OAuth token expired",
        ageText: "8h",
        ageSinceAt: NOW - 8 * HOUR,
        rowKey: "work:dead-lead",
        workId: "dead-lead",
        agentId: "ag-dead-lead",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
      {
        key: "ub:work:stale-stall",
        kind: "stalled",
        tag: "STALLED",
        title: "Stale stalled lead",
        reason: "Worker quiet for 4h",
        ageText: "stalled 4h",
        ageSinceAt: null,
        rowKey: "work:stale-stall",
        workId: "stale-stall",
        agentId: "ag-stale-stall",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
      {
        key: "ub:work:fresh-fail",
        kind: "failed",
        tag: "FAILED",
        title: "Fresh test failure",
        reason: "Tests failed with exit code 1",
        ageText: "30m",
        ageSinceAt: NOW - 30 * MIN,
        rowKey: "work:fresh-fail",
        workId: "fresh-fail",
        agentId: "ag-fresh-fail",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
      {
        key: "ub:work:old-ask",
        kind: "needs-you",
        tag: "NEEDS YOU",
        title: "Old hard-gate Decide ask",
        reason: "Approve production secret rotation",
        ageText: "12h",
        ageSinceAt: NOW - 12 * HOUR,
        rowKey: "work:old-ask",
        workId: "old-ask",
        agentId: "ag-old-ask",
        featureKey: null,
        actionKind: "decide",
        actionLabel: "Decide",
        actionableItem: { id: "ask-old-1", kind: "ask-agent", text: "Approve production secret rotation" },
      },
      {
        key: "ub:work:old-running",
        kind: "failed",
        tag: "FAILED",
        title: "Old blocker with running worker",
        reason: "Waiting on long build",
        ageText: "5h",
        ageSinceAt: NOW - 5 * HOUR,
        rowKey: "work:old-running",
        workId: "old-running",
        agentId: "ag-old-running",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
    ],
  });

  const split = buildFloorHistorySplit({ model, now: NOW, agentsById });

  const activeIds = new Set(split.nowActive.map(it => it.id));
  const staleIds = new Set(split.nowStale.map(it => it.id));

  assert.equal(activeIds.has("work:live-1"), true, "live moving work stays pinned in nowActive");
  assert.equal(activeIds.has("work:fresh-fail"), true, "fresh failure (<2h) stays in nowActive");
  assert.equal(activeIds.has("work:old-ask"), true, "open Decide ask is NEVER buried in nowStale even when >2h old");
  assert.equal(activeIds.has("work:old-running"), true, "item with a running agent is NEVER buried in nowStale");

  assert.equal(staleIds.has("work:dead-lead"), true, "errored lead >2h with no running worker folds into nowStale");
  assert.equal(staleIds.has("work:stale-stall"), true, "stalled lead >2h with no running worker folds into nowStale");
  assert.equal(staleIds.has("work:old-ask"), false);
  assert.equal(staleIds.has("work:live-1"), false);

  assert.equal(split.counts.nowActive, 4);
  assert.equal(split.counts.nowStale, 2);
  assert.equal(split.counts.now, 6);
  assert.equal(split.counts.nowActive + split.counts.nowStale, split.counts.now);
  assert.equal(split.counts.activeOpenTotal, 4, "activeOpenTotal excludes folded stale leads");
  assert.equal(split.counts.currentTotal, 6, "currentTotal preserves full open inventory count");
});

test("Floor signal cleanup (Coming): excludes dead terminal TASKS.json statuses and folds HELD/paused/hidden-lane backlog while keeping active upcoming items", () => {
  const projectId = "vibesquad";
  const views = [
    {
      team: {
        id: projectId,
        name: "VibeSquad",
        lanes: [
          { id: "main", name: "Main Lane" },
          { id: "art-direction", name: "Art Direction (HELD)" },
          { id: "bug-chaser", name: "Bug Chaser", bug: true },
          { id: "legacy-parked", name: "Legacy Lane", hidden: true },
        ],
      },
      members: [],
      lanes: [
        { lane: { id: "main", name: "Main Lane" }, lead: null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: [] },
        { lane: { id: "art-direction", name: "Art Direction (HELD)" }, lead: null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: [] },
        { lane: { id: "bug-chaser", name: "Bug Chaser", bug: true }, lead: null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: [] },
        { lane: { id: "legacy-parked", name: "Legacy Lane", hidden: true }, lead: null, duplicateLeads: [], brainstorm: null, duplicateBrainstorms: [], topicBrainstorms: [], members: [] },
      ],
      needsYou: 0,
      running: 0,
      unsorted: [],
    },
  ];

  const status = {
    projects: { [projectId]: { paused: false, pausedReason: null } },
    work: [],
    promises: [],
    laneNext: {
      [`${projectId}/main`]: [
        { id: "u-real-1", status: "todo", goal: "Ship Floor signal cleanup" },
        { id: "u-real-2", status: "ready", goal: "Add keyboard shortcuts" },
        { id: "u-dead-sup", status: "superseded", goal: "Old art pass v1" },
        { id: "u-dead-can", status: "cancelled", goal: "Cancelled release desk card" },
        { id: "u-dead-can2", status: "canceled", goal: "Canceled variant" },
        { id: "u-dead-drop", status: "dropped", goal: "Dropped experiment" },
        { id: "u-dead-obs", status: "obsolete", goal: "Obsolete migration" },
        { id: "u-dead-arch", status: "archived", goal: "Archived proto" },
        { id: "u-dead-comp", status: "completed", goal: "Completed old unit" },
      ],
      [`${projectId}/art-direction`]: [
        { id: "u-held-lane-1", status: "todo", goal: "HELD lane art pass" },
      ],
      [`${projectId}/bug-chaser`]: [
        { id: "u-bug-1", status: "todo", goal: "Hidden bug lane backlog item" },
      ],
    },
    laneBlocked: {
      [`${projectId}/main`]: [
        { id: "u-held-unit", goal: "Paused migration", reason: null },
      ],
    },
  };

  const timing = buildFeatureTimelineTiming({
    status,
    views,
    projectId,
    pending: [],
    now: NOW,
  });
  const model = buildFloorModel({
    timing,
    status,
    projectId,
    views,
    now: NOW,
    disconnected: false,
    lastSyncedMs: NOW,
  });

  // Dead terminal statuses MUST NOT appear in nextUp or Coming at all.
  const allNextKeys = model.nextUp.map(n => n.rowKey);
  for (const deadId of ["u-dead-sup", "u-dead-can", "u-dead-can2", "u-dead-drop", "u-dead-obs", "u-dead-arch", "u-dead-comp"]) {
    assert.equal(allNextKeys.some(k => k.includes(deadId)), false, `${deadId} must be excluded from nextUp`);
  }

  const split = buildFloorHistorySplit({ model, now: NOW, projectId, views });
  const comingAllIds = split.coming.map(c => c.id);
  for (const deadId of ["u-dead-sup", "u-dead-can", "u-dead-can2", "u-dead-drop", "u-dead-obs", "u-dead-arch", "u-dead-comp"]) {
    assert.equal(comingAllIds.some(k => k.includes(deadId)), false, `${deadId} must be excluded from Coming`);
  }

  const activeComingIds = new Set(split.comingActive.map(c => c.id));
  const backlogComingIds = new Set(split.comingBacklog.map(c => c.id));

  assert.equal(activeComingIds.has("next:main:u-real-1"), true, "real upcoming item in active lane stays visible");
  assert.equal(activeComingIds.has("next:main:u-real-2"), true, "second real upcoming item in active lane stays visible");
  assert.equal(backlogComingIds.has("next:art-direction:u-held-lane-1"), true, "HELD lane item folds into comingBacklog");
  assert.equal([...backlogComingIds].some(id => id.includes("u-held-unit")), true, "held unit folds into comingBacklog");
  assert.equal(split.counts.comingActive + split.counts.comingBacklog, split.counts.coming);
  assert.equal(split.counts.comingActive, 2);
});

test("Floor signal cleanup (Recent outcomes): keeps fresh (<24h) and restored items upfront; folds >24h and overflow outcomes into recentOlder", () => {
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  const finished = [
    // 2 fresh built-not-live (To verify) within 24h -> recentFresh
    { key: "fn:fresh-v1", rowKey: "work:fresh-v1", title: "Fresh verify 1", isLive: false, timeLabel: "10:30 AM ET", endedAt: NOW - 30 * MIN, subLabel: "Built, not live", detailText: null, reworkCount: null, providerText: "Gemini", partCount: 1 },
    { key: "fn:fresh-v2", rowKey: "work:fresh-v2", title: "Fresh verify 2", isLive: false, timeLabel: "9:00 AM ET", endedAt: NOW - 2 * HOUR, subLabel: "Built, not live", detailText: null, reworkCount: null, providerText: "Claude", partCount: 1 },
    // 2 old built-not-live (>24h ago) -> recentOlder
    { key: "fn:old-v1", rowKey: "work:old-v1", title: "Old verify 3 days ago", isLive: false, timeLabel: "Dec 29", endedAt: NOW - 3 * DAY, subLabel: "Built, not live", detailText: null, reworkCount: null, providerText: "Gemini", partCount: 1 },
    { key: "fn:old-v2", rowKey: "work:old-v2", title: "Old verify 2 days ago", isLive: false, timeLabel: "Dec 30", endedAt: NOW - 2 * DAY, subLabel: "Built, not live", detailText: null, reworkCount: null, providerText: "Codex", partCount: 1 },
    // 1 restored historical item from 5 days ago -> stays in recentFresh because owner restored it
    { key: "fn:restored-1", rowKey: "work:restored-1", title: "Owner restored item", isLive: true, timeLabel: "Dec 27", endedAt: NOW - 5 * DAY, subLabel: "Live", detailText: null, reworkCount: null, providerText: "Claude", partCount: 1 },
  ];

  const split = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, finished }),
    now: NOW,
    restoredHistoryKeys: new Set(["work:restored-1"]),
  });

  const freshIds = new Set(split.recentFresh.map(it => it.id));
  const olderIds = new Set(split.recentOlder.map(it => it.id));

  assert.equal(freshIds.has("work:restored-1"), true, "owner-restored item always stays in recentFresh");
  assert.equal(freshIds.has("work:fresh-v1"), true, "fresh <24h verify item stays in recentFresh");
  assert.equal(freshIds.has("work:fresh-v2"), true, "fresh <24h verify item stays in recentFresh");
  assert.equal(olderIds.has("work:old-v1"), true, ">24h verify item folds into recentOlder");
  assert.equal(olderIds.has("work:old-v2"), true, ">24h verify item folds into recentOlder");

  assert.equal(split.counts.recentFresh, 3);
  assert.equal(split.counts.recentOlder, 2);
  assert.equal(split.counts.recentFresh + split.counts.recentOlder, split.counts.recentOutcomes);
  assert.equal(split.counts.recentFreshToVerify, 2);
  assert.equal(split.counts.recentRestored, 1);
  assert.equal(split.counts.activeOpenTotal, 3, "activeOpenTotal counts fresh verify + restored, excluding stale >24h verify");
});

test("H1 regression: stale cutoff uses latest (Math.max) timestamp across activity, blocker, and scheduler updates (4h activity + 15m update stays active)", () => {
  const HOUR = 60 * MIN;
  const agentsById = new Map([
    [
      "ag-lead-fresh-blk",
      {
        id: "ag-lead-fresh-blk",
        status: "idle",
        lastActivityAt: new Date(NOW - 4 * HOUR).toISOString(),
        updatedAt: new Date(NOW - 4 * HOUR).toISOString(),
      },
    ],
    [
      "ag-lead-agent-upd",
      {
        id: "ag-lead-agent-upd",
        status: "idle",
        lastActivityAt: new Date(NOW - 4 * HOUR).toISOString(),
        updatedAt: new Date(NOW - 15 * MIN).toISOString(),
      },
    ],
  ]);

  const model = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      {
        key: "ub:fresh-sched",
        kind: "paused",
        tag: "BLOCKED",
        title: "Blocker updated 15m ago after 4h old activity",
        reason: "Waiting on upstream",
        ageText: "4h",
        ageSinceAt: NOW - 4 * HOUR,
        rowKey: "work:u-fresh-sched",
        workId: "u-fresh-sched",
        agentId: "ag-lead-fresh-blk",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
    ],
  });

  // Case 1: 4h-old activity + 15m-old scheduler work update -> stays active (nowActive=1, nowStale=0)
  const split = buildFloorHistorySplit({
    model,
    now: NOW,
    agentsById,
    workItems: [
      {
        workId: "u-fresh-sched",
        project: "vibesquad",
        lane: "main",
        updatedAt: new Date(NOW - 15 * MIN).toISOString(),
        createdAt: new Date(NOW - 5 * HOUR).toISOString(),
      },
    ],
  });
  assert.equal(split.counts.nowActive, 1, "item with 4h activity + 15m scheduler update stays in nowActive");
  assert.equal(split.counts.nowStale, 0, "item with 4h activity + 15m scheduler update is not folded into nowStale");
  assert.equal(split.nowActive[0]?.id, "work:u-fresh-sched");

  // Case 2: 4h-old lastActivityAt + 15m-old agent.updatedAt (no fresh work update) -> also stays active
  const modelAgentUpd = emptyFloorModel({
    isEmpty: false,
    isQuiet: false,
    unblock: [
      {
        key: "ub:agent-upd",
        kind: "failed",
        tag: "FAILED",
        title: "Agent updated 15m ago after 4h old activity",
        reason: "Exit code 1",
        ageText: "4h",
        ageSinceAt: NOW - 4 * HOUR,
        rowKey: "work:u-agent-upd",
        workId: "u-agent-upd",
        agentId: "ag-lead-agent-upd",
        featureKey: null,
        actionKind: "inspect",
        actionLabel: "Inspect",
        actionableItem: null,
      },
    ],
  });
  const splitAgentUpd = buildFloorHistorySplit({ model: modelAgentUpd, now: NOW, agentsById });
  assert.equal(splitAgentUpd.counts.nowActive, 1);
  assert.equal(splitAgentUpd.counts.nowStale, 0);

  // Case 3: Both activity and scheduler update are >2h old -> folds into nowStale
  const splitOld = buildFloorHistorySplit({
    model,
    now: NOW,
    agentsById,
    workItems: [
      {
        workId: "u-fresh-sched",
        project: "vibesquad",
        lane: "main",
        updatedAt: new Date(NOW - 3 * HOUR).toISOString(),
        createdAt: new Date(NOW - 5 * HOUR).toISOString(),
      },
    ],
  });
  assert.equal(splitOld.counts.nowActive, 0);
  assert.equal(splitOld.counts.nowStale, 1);
});

test("H2 regression: Coming cards with running workers or open owner asks never fold behind the 12-item cap", () => {
  const nextUp = [];
  // 13 ordinary queued Coming cards (12 fit in cap, 13th overflows to comingBacklog)
  for (let i = 1; i <= 13; i++) {
    nextUp.push({
      key: `nx:ord-${i}`,
      title: `Ordinary queued task ${String(i).padStart(2, "0")}`,
      detail: "",
      scopeChips: [],
      waitKind: null,
      waitLabel: null,
      unlocksText: null,
      waitsOnText: null,
      laneLabel: "Main",
      isApproved: false,
      laneId: "main",
      source: "queue",
      rowKey: `work:ord-${i}`,
      workId: `ord-${i}`,
      awaitingOwnerOk: false,
    });
  }
  // 14th card: linked to a running worker (via work dispatch attempt)
  nextUp.push({
    key: "nx:pin-running",
    title: "Pinned running worker card",
    detail: "",
    scopeChips: [],
    waitKind: null,
    waitLabel: null,
    unlocksText: null,
    waitsOnText: null,
    laneLabel: "Main",
    isApproved: false,
    laneId: "main",
    source: "queue",
    rowKey: "work:pin-running",
    workId: "pin-running",
    awaitingOwnerOk: false,
  });

  // 15th card: Coming tile with an open owner ask (canDecide=true, sorts after nextUp past position 12)
  const mapTiles = [
    {
      ...makeTile("pin-ask-tile", {
        rowKey: "work:pin-ask",
        title: "Pinned open owner ask card",
        tileState: "idle",
        statusText: "Waiting for approval",
        stepText: "Needs decision",
        pieces: [{ key: "p-ask", title: "Scope", state: "idle", hold: false }],
      }),
      actionableItems: [{ id: "ask-coming-1", kind: "needs-you", title: "Approve rollout scope", team: "vibesquad" }],
    },
  ];

  const agentsById = new Map([
    ["ag-running-coming", { id: "ag-running-coming", status: "running", updatedAt: new Date(NOW - MIN).toISOString() }],
  ]);
  const workItems = [
    {
      workId: "pin-running",
      project: "vibesquad",
      lane: "main",
      dispatch: { attempts: [{ agentId: "ag-running-coming", ts: new Date(NOW - MIN).toISOString() }] },
    },
  ];

  const split = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, nextUp, mapTiles }),
    now: NOW,
    projectId: "vibesquad",
    agentsById,
    workItems,
  });

  const activeIds = new Set(split.comingActive.map(it => it.id));
  const backlogIds = new Set(split.comingBacklog.map(it => it.id));

  assert.equal(activeIds.has("work:pin-running"), true, "Coming card linked to a running worker must stay in comingActive past the 12-item cap");
  assert.equal(activeIds.has("tile:pin-ask-tile"), true, "Coming card with an open owner ask must stay in comingActive past the 12-item cap");
  assert.equal(backlogIds.has("work:pin-running"), false);
  assert.equal(backlogIds.has("tile:pin-ask-tile"), false);
  assert.equal(split.counts.comingActive, 14, "2 pinned cards + 12 ordinary cards in comingActive");
  assert.equal(split.counts.comingBacklog, 1, "only the 13th ordinary card overflows into comingBacklog");
  assert.equal(backlogIds.has("work:ord-13"), true, "ordinary overflow card still folds into comingBacklog");
  assert.equal(split.counts.comingActive + split.counts.comingBacklog, split.counts.coming);
});

test("M1 regression: confirmed outcome 15h earlier crossing midnight ET reaches Recent without misstating it as today", () => {
  const HOUR = 60 * MIN;
  // 2026-07-09 09:00 AM EDT (midnight ET was 9 hours earlier)
  const morningEt = Date.parse("2026-07-09T13:00:00Z");
  const fifteenHoursAgo = morningEt - 15 * HOUR; // 2026-07-08 06:00 PM EDT (previous ET calendar day, within 24h)
  const twentySixHoursAgo = morningEt - 26 * HOUR; // outside rolling 24h window

  const finished = [
    {
      key: "fn:prev-eve",
      rowKey: "work:prev-eve",
      title: "Evening landing across midnight ET",
      isLive: true,
      timeLabel: "6:00 PM ET",
      endedAt: fifteenHoursAgo,
      subLabel: "Live",
      detailText: null,
      reworkCount: null,
      providerText: "Gemini",
      partCount: 1,
    },
    {
      key: "fn:too-old",
      rowKey: "work:too-old",
      title: "Landing from 26h ago",
      isLive: true,
      timeLabel: "7:00 AM ET",
      endedAt: twentySixHoursAgo,
      subLabel: "Live",
      detailText: null,
      reworkCount: null,
      providerText: "Claude",
      partCount: 1,
    },
  ];

  const split = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, finished }),
    now: morningEt,
  });

  assert.equal(split.recent.some(it => it.id === "work:prev-eve"), true, "15h-ago confirmed landing crossing midnight ET reaches Recent");
  assert.equal(split.recentFresh.some(it => it.id === "work:prev-eve"), true, "15h-ago confirmed landing stays in recentFresh");
  assert.equal(split.recent.some(it => it.id === "work:too-old"), false, "26h-ago confirmed landing stays in History only");
  assert.equal(split.counts.historyConfirmed, 2, "both confirmed landings stay in History");
  assert.equal(split.counts.recentTodayConfirmed, 0, "pre-midnight ET landing is NOT counted as today");
  assert.equal(split.counts.recentDisjoint, 0, "confirmed echoes are not double-counted in recentDisjoint");
  assert.equal(
    split.counts.now + split.counts.coming + split.counts.recentDisjoint + split.counts.historyConfirmed,
    split.counts.allTotal,
    "disjoint bucket sum invariant preserved",
  );
  assert.equal(split.counts.allTotal, 2);
});

test("H1 r2 regression: idle dispatched worker updated 12m ago keeps 4h-old lead + 4h-old dispatch blocker in nowActive", () => {
  const HOUR = 60 * MIN;
  const unblock = [
    {
      key: "ub:u-h1-r2",
      kind: "failed",
      tag: "BLOCKED",
      title: "Blocker with recently active idle dispatched worker",
      reason: "Waiting on verification follow-up",
      ageText: "4h",
      ageSinceAt: NOW - 4 * HOUR,
      rowKey: "work:u-h1-r2",
      workId: "u-h1-r2",
      workIds: ["u-h1-r2"],
      agentId: "ag-lead-4h",
      featureKey: null,
      actionKind: "inspect",
      actionLabel: "Inspect",
      actionableItem: null,
    },
  ];
  const workItems = [
    {
      workId: "u-h1-r2",
      project: "vibesquad",
      lane: "main",
      createdAt: new Date(NOW - 5 * HOUR).toISOString(),
      updatedAt: new Date(NOW - 4 * HOUR).toISOString(),
      dispatch: {
        attempts: [
          {
            agentId: "ag-worker-12m",
            ts: new Date(NOW - 4 * HOUR).toISOString(),
            dispatchedAt: new Date(NOW - 4 * HOUR).toISOString(),
            startedAt: new Date(NOW - 4 * HOUR).toISOString(),
          },
        ],
      },
    },
  ];

  // Probe: 4h-old lead + 4h-old dispatch + idle dispatched worker updated 12m ago -> stays in nowActive
  const splitFreshWorker = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, unblock }),
    now: NOW,
    projectId: "vibesquad",
    agentsById: new Map([
      ["ag-lead-4h", { id: "ag-lead-4h", status: "idle", updatedAt: new Date(NOW - 4 * HOUR).toISOString() }],
      ["ag-worker-12m", { id: "ag-worker-12m", status: "idle", updatedAt: new Date(NOW - 12 * MIN).toISOString() }],
    ]),
    workItems,
  });
  assert.equal(splitFreshWorker.counts.nowActive, 1, "blocker with idle dispatched worker updated 12m ago must stay in nowActive");
  assert.equal(splitFreshWorker.counts.nowStale, 0, "blocker must NOT fold into nowStale");
  assert.equal(splitFreshWorker.nowActive[0].id, "work:u-h1-r2");

  // Negative control: when dispatched worker is also >2h old, blocker folds into nowStale
  const splitStaleWorker = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: false, unblock }),
    now: NOW,
    projectId: "vibesquad",
    agentsById: new Map([
      ["ag-lead-4h", { id: "ag-lead-4h", status: "idle", updatedAt: new Date(NOW - 4 * HOUR).toISOString() }],
      ["ag-worker-12m", { id: "ag-worker-12m", status: "idle", updatedAt: new Date(NOW - 3 * HOUR).toISOString() }],
    ]),
    workItems,
  });
  assert.equal(splitStaleWorker.counts.nowActive, 0);
  assert.equal(splitStaleWorker.counts.nowStale, 1);
});

test("H2 r2 regression: Next row backed by a Decide-capable single-piece tile preserves canDecide, action metadata, and pinning past cap", () => {
  const nextUp = [];
  for (let i = 1; i <= 12; i++) {
    nextUp.push({
      key: `nx:ord-${i}`,
      title: `Ordinary queued task ${String(i).padStart(2, "0")}`,
      detail: "",
      scopeChips: [],
      waitKind: null,
      waitLabel: null,
      unlocksText: null,
      waitsOnText: null,
      laneLabel: "Main",
      isApproved: false,
      laneId: "main",
      source: "queue",
      rowKey: `work:ord-${i}`,
      workId: `ord-${i}`,
      awaitingOwnerOk: false,
    });
  }
  // 13th Next row consumes its matching single-piece tile which carries an owner Decide action
  nextUp.push({
    key: "nx:tile-decide",
    title: "Next row with Decide-capable tile",
    detail: "",
    scopeChips: [],
    waitKind: null,
    waitLabel: null,
    unlocksText: null,
    waitsOnText: null,
    laneLabel: "Main",
    isApproved: false,
    laneId: "main",
    source: "queue",
    rowKey: "work:tile-decide",
    workId: "tile-decide",
    awaitingOwnerOk: false,
  });
  // 14th ordinary Next row should overflow into comingBacklog
  nextUp.push({
    key: "nx:ord-13",
    title: "Ordinary queued task 13",
    detail: "",
    scopeChips: [],
    waitKind: null,
    waitLabel: null,
    unlocksText: null,
    waitsOnText: null,
    laneLabel: "Main",
    isApproved: false,
    laneId: "main",
    source: "queue",
    rowKey: "work:ord-13",
    workId: "ord-13",
    awaitingOwnerOk: false,
  });

  const decideAction = { id: "ask-tile-decide-1", kind: "needs-you", title: "Approve rollout gate", team: "vibesquad" };
  const mapTiles = [
    {
      ...makeTile("tile-decide", {
        rowKey: "work:tile-decide",
        title: "Next row with Decide-capable tile",
        tileState: "idle",
        statusText: "Waiting for decision",
        stepText: "Needs decision",
        pieces: [{ key: "p-decide", title: "Gate", state: "idle", hold: false, rowKey: "work:tile-decide", agentIds: [], actionableItems: [decideAction] }],
      }),
      actionableItems: [decideAction],
    },
  ];
  const inspectors = {
    "nx:tile-decide": {
      key: "nx:tile-decide",
      title: "Next row with Decide-capable tile",
      badge: "Ready",
      tone: "planned",
      workerLabel: null,
      stepText: null,
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: "Ready to start",
      detail: null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      featureKey: null,
      agentId: null,
      workId: null,
      actionableItem: null,
      rowKey: "work:tile-decide",
      canDecide: false,
      decideKind: null,
    },
    "tile-decide": {
      key: "tile-decide",
      title: "Next row with Decide-capable tile",
      badge: "Needs you",
      tone: "needs",
      workerLabel: null,
      stepText: "Needs decision",
      startedAt: null,
      elapsedText: null,
      lastLine: null,
      reason: "Approve rollout gate",
      detail: null,
      chunks: [],
      pieces: [],
      waitsOn: [],
      unblocks: [],
      featureKey: "tile-decide",
      agentId: null,
      workId: "tile-decide",
      actionableItem: decideAction,
      actionableItems: [decideAction],
      rowKey: "work:tile-decide",
      canDecide: true,
      decideKind: "actionable",
    },
  };

  const split = buildFloorHistorySplit({
    model: emptyFloorModel({ isEmpty: false, isQuiet: true, nextUp, mapTiles, inspectors }),
    now: NOW,
    projectId: "vibesquad",
  });

  const decideCard = split.comingActive.find(it => it.id === "work:tile-decide");
  assert.ok(decideCard, "Next row backed by Decide-capable single-piece tile must stay pinned in comingActive past the 12-item cap");
  assert.equal(decideCard.canDecide, true, "canDecide must be preserved from consumed single-piece tile");
  assert.equal(decideCard.actionableItem?.id, "ask-tile-decide-1", "actionableItem must be preserved from consumed single-piece tile");
  assert.equal(decideCard.actionableItems?.length, 1, "actionableItems must be preserved from consumed single-piece tile");
  assert.equal(decideCard.inspectKey, "tile-decide", "inspectKey must point to the Decide-capable tile inspector");
  assert.equal(split.comingBacklog.some(it => it.id === "work:tile-decide"), false);
  assert.equal(split.comingBacklog.some(it => it.id === "work:ord-13"), true, "13th ordinary Coming row still folds into comingBacklog");
  assert.equal(split.counts.comingActive, 13, "1 pinned Decide card + 12 ordinary cards in comingActive");
  assert.equal(split.counts.comingBacklog, 1);
});

test("M1 r2 regression (end-to-end): history-only evening landing (15h ago) and morning landing (1h ago) across ET midnight both reach Recent while ET-today counts only morning", () => {
  const HOUR = 60 * MIN;
  // 2026-07-09 09:00 AM EDT (midnight ET was 9h earlier)
  const morningEt = Date.parse("2026-07-09T13:00:00Z");
  const eveningLandedAt = morningEt - 15 * HOUR; // 2026-07-08 06:00 PM EDT (previous ET day, within 24h)
  const morningLandedAt = morningEt - 1 * HOUR;  // 2026-07-09 08:00 AM EDT (today ET)
  const tooOldLandedAt = morningEt - 26 * HOUR;  // outside rolling 24h

  const views = [
    {
      team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "main", name: "Main" }] },
      lanes: [{ lane: { id: "main", name: "Main" }, members: [] }],
    },
  ];
  const history = {
    generatedAt: morningEt,
    units: [
      {
        unit: "u-eve",
        workId: null,
        feature: "Evening landing across midnight ET",
        writerStartAt: eveningLandedAt - HOUR,
        lastEventAt: eveningLandedAt,
        landedAt: eveningLandedAt,
        landedSha: "aaa1111",
      },
      {
        unit: "u-morn",
        workId: null,
        feature: "Morning landing today",
        writerStartAt: morningLandedAt - HOUR,
        lastEventAt: morningLandedAt,
        landedAt: morningLandedAt,
        landedSha: "bbb2222",
      },
      {
        unit: "u-old",
        workId: null,
        feature: "Old landing 26h ago",
        writerStartAt: tooOldLandedAt - HOUR,
        lastEventAt: tooOldLandedAt,
        landedAt: tooOldLandedAt,
        landedSha: "ccc3333",
      },
    ],
  };
  const status = { projects: {}, work: [], promises: [] };

  const timing = buildFeatureTimelineTiming({
    status,
    projectId: "vibesquad",
    pending: [],
    views,
    now: morningEt,
    history,
  });
  const floorModel = buildFloorModel({
    timing,
    groupsExtra: { status, projectId: "vibesquad", views, history },
    status,
    projectId: "vibesquad",
    views,
    promises: [],
    now: morningEt,
    disconnected: false,
    lastSyncedMs: morningEt,
    history,
  });
  const split = buildFloorHistorySplit({
    model: floorModel,
    now: morningEt,
    projectId: "vibesquad",
    views,
  });

  assert.equal(timing.finishedToday, 1, "timing.finishedToday counts only the morning ET landing");
  assert.equal(floorModel.finishedTodayCount, 1, "floorModel.finishedTodayCount counts only the morning ET landing");
  assert.equal(split.recent.some(it => it.title === "Evening landing across midnight ET"), true, "15h-old history-only evening landing reaches Recent end-to-end");
  assert.equal(split.recent.some(it => it.title === "Morning landing today"), true, "1h-old history-only morning landing reaches Recent end-to-end");
  assert.equal(split.recentFresh.some(it => it.title === "Evening landing across midnight ET"), true, "15h-old evening landing stays in recentFresh");
  assert.equal(split.recentFresh.some(it => it.title === "Morning landing today"), true, "1h-old morning landing stays in recentFresh");
  assert.equal(split.recent.some(it => it.title === "Old landing 26h ago"), false, "26h-old history-only landing stays out of Recent");
  assert.equal(split.counts.recentTodayConfirmed, 1, "ET-today counter counts only the morning landing, never yesterday's");
});

test("M2 r2 regression (end-to-end): explicitly blocked task with unresolved dependency folds into comingBacklog while prerequisite and unblocked waiting task stay in comingActive", () => {
  const views = [
    {
      team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "main", name: "Main" }] },
      lanes: [{ lane: { id: "main", name: "Main" }, members: [] }],
    },
  ];
  const status = {
    projects: {},
    work: [],
    promises: [],
    laneNext: {
      "vibesquad/main": [
        {
          id: "u-prereq",
          goal: "Build prerequisite API",
          status: "queued",
        },
        {
          id: "u-blocked-dep",
          goal: "Wire blocked downstream feature",
          status: "blocked",
          dependsOn: ["u-prereq"],
        },
        {
          id: "u-waiting-dep",
          goal: "Wire unblocked waiting downstream feature",
          status: "queued",
          dependsOn: ["u-prereq"],
        },
      ],
    },
  };

  const timing = buildFeatureTimelineTiming({
    status,
    projectId: "vibesquad",
    pending: [],
    views,
    now: NOW,
  });
  const floorModel = buildFloorModel({
    timing,
    groupsExtra: { status, projectId: "vibesquad", views },
    status,
    projectId: "vibesquad",
    views,
    promises: [],
    now: NOW,
    disconnected: false,
    lastSyncedMs: NOW,
  });
  const blockedNext = floorModel.nextUp.find(nx => nx.rowKey === "next:main:u-blocked-dep");
  assert.ok(blockedNext, "explicitly blocked task with unresolved dep flows through Next");
  assert.equal(blockedNext.isBlocked, true, "explicit blocked status is preserved on FloorNextItem");

  const split = buildFloorHistorySplit({
    model: floorModel,
    now: NOW,
    projectId: "vibesquad",
    views,
  });

  const activeIds = new Set(split.comingActive.map(it => it.id));
  const backlogIds = new Set(split.comingBacklog.map(it => it.id));

  assert.equal(activeIds.has("next:main:u-prereq"), true, "prerequisite stays in comingActive");
  assert.equal(activeIds.has("next:main:u-waiting-dep"), true, "genuinely unblocked waiting task stays in comingActive");
  assert.equal(activeIds.has("next:main:u-blocked-dep"), false, "explicitly blocked task must NOT occupy an active Coming slot");
  assert.equal(backlogIds.has("next:main:u-blocked-dep"), true, "explicitly blocked task folds into comingBacklog");
  const blockedCard = split.comingBacklog.find(it => it.id === "next:main:u-blocked-dep");
  assert.equal(blockedCard?.nowKind, "blocked");
  assert.equal(blockedCard?.badge, "BLOCKED");
});
