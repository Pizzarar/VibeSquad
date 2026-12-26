import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import {
  buildFloorModel,
  diffStateSignatures,
  formatAccountFuelLine,
  formatSyncAge,
  mapColsCount,
} from "../src/floorLogic.ts";
import { readPromiseViewMode, writePromiseViewMode, PROMISE_VIEW_KEY } from "../src/timelinePromiseLogic.ts";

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

function build({ status = makeStatus(), views = [], pending = [], promises = [], disconnected = false, lastSyncedMs = NOW - 2_000, now = NOW }) {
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
  });
}

test("promise view mode persists floor and keeps map default", () => {
  const raw = new Map();
  const store = { getItem: (k) => raw.get(k) ?? null, setItem: (k, v) => raw.set(k, v) };
  assert.equal(readPromiseViewMode(store), "map");
  writePromiseViewMode(store, "floor");
  assert.equal(readPromiseViewMode(store), "floor");
  assert.equal(raw.get(PROMISE_VIEW_KEY), "floor");
  store.setItem(PROMISE_VIEW_KEY, "invalid");
  assert.equal(readPromiseViewMode(store), "map");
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
