import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  UNKNOWN_PROPOSALS_LANE,
  formatCompleteAge,
  formatIncompleteProposalsNote,
  formatProposalsErrorNote,
  isProposalLaneSkipped,
  parsePendingProposalsReply,
  resolveSkippedLaneLabels,
} from "../src/proposalsWaiting.ts";
import {
  buildIncompleteProjectSet,
  getProposalIncompleteForTeams,
  getProposalLastCompleteAt,
  getProposalStatusForTeams,
  getUnreadyTeamIds,
  hasProposalFetcher,
  isProposalLoadingActive,
  mergeProposalIncompleteForTeams,
  pruneProposalReadiness,
  recordProposalComplete,
  registerProposalFetcher,
  resetProposalStoreForTest,
  resolveProposalStatus,
} from "../src/proposalCounts.ts";
import { formatDecideCount, isAnyProjectDecideIncomplete, isDecideCountDash, isProjectDecideIncomplete } from "../src/decideCounts.ts";
import { browserSkipReason, ensureDist, findBrowser, resolvePlaywright, withBrowserSession, withStepTimeout } from "../scripts/ui-overlap/env.mjs";

const PREVIEW_DIR = join(homedir(), ".cache", "vs-test-tmp", "bug-4783", "preview-r9");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const NOW = Date.parse("2027-01-01T12:00:00.000Z");

const PROMISE_VIEW_KEY = "vs.timeline.promiseView.v1";
const TEAM_ID = "alpha";
const TEAMS_FIXTURE = {
  teams: [
    {
      id: TEAM_ID,
      name: "Alpha Studio",
      color: "#5b8af5",
      lanes: [
        { id: "ui-core", name: "UI Core" },
        { id: "missing-lane", name: "Missing Lane" },
      ],
    },
  ],
};
const AGENTS_FIXTURE = [
  {
    id: "ag-lead",
    name: "Lead",
    provider: "claude",
    status: "idle",
    cwd: "/work/alpha",
    labels: { team: TEAM_ID, lane: "ui-core", role: "lead", vibe: "boring" },
    createdAt: new Date(NOW - 3_600_000).toISOString(),
  },
  {
    id: "ag-blocked",
    name: "Blocked worker",
    provider: "claude",
    status: "blocked",
    cwd: "/work/alpha",
    labels: { team: TEAM_ID, lane: "ui-core", role: "worker", vibe: "boring" },
    createdAt: new Date(NOW - 3_600_000).toISOString(),
  },
];
const SCHEDULER_FIXTURE = {
  generatedAt: NOW,
  wave: { number: 1 },
  projects: {
    [TEAM_ID]: {
      waveNumber: 1,
      work: [
        {
          workId: "w-ui-1",
          project: TEAM_ID,
          lane: "ui-core",
          title: "Improve floor banner",
          state: "building",
          agentId: "ag-lead",
          updatedAt: NOW - 60_000,
        },
        {
          workId: "w-ui-blk",
          project: TEAM_ID,
          lane: "ui-core",
          title: "Fix blocked lane sync",
          state: "blocked",
          reason: "Waiting on owner OK",
          agentId: "ag-blocked",
          updatedAt: NOW - 120_000,
        },
      ],
    },
  },
  work: [
    {
      workId: "w-ui-1",
      project: TEAM_ID,
      lane: "ui-core",
      title: "Improve floor banner",
      state: "building",
      agentId: "ag-lead",
      updatedAt: NOW - 60_000,
    },
    {
      workId: "w-ui-blk",
      project: TEAM_ID,
      lane: "ui-core",
      title: "Fix blocked lane sync",
      state: "blocked",
      reason: "Waiting on owner OK",
      agentId: "ag-blocked",
      updatedAt: NOW - 120_000,
    },
  ],
  promises: [],
};
const PENDING_ITEM = {
  laneId: "ui-core",
  authorizationState: "none",
  proposal: {
    id: "prop-alpha-1",
    title: "Add partial status pill",
    summary: "Show missing lanes when a checkout is offline",
    status: "open",
    revision: 1,
    promise: { kind: "deliver", direction: "Partial proposals banner", spendingLimit: { maxUnits: 1 } },
  },
};

function baseRoutes(findHandler) {
  return [
    ["**/api/teams", (r) => r.fulfill({ json: TEAMS_FIXTURE })],
    ["**/api/agents*", (r) => r.fulfill({ json: { agents: AGENTS_FIXTURE } })],
    ["**/__vibesquad/decisions*", (r) => r.fulfill({ json: { items: [] } })],
    ["**/__vibesquad/health*", (r) => r.fulfill({ json: { ok: true, role: "owner", runner: { connected: true } } })],
    ["**/__vibesquad/settings*", (r) => r.fulfill({ json: { ownerName: "you", prefs: {} } })],
    ["**/__vibesquad/scheduler/status*", (r) => r.fulfill({ json: SCHEDULER_FIXTURE })],
    ["**/__vibesquad/timeline-promises*", (r) => r.fulfill({ json: { ok: true, promises: [], workingUnavailable: false, gitStatus: null, lastUpdatedAt: NOW } })],
    ["**/__vibesquad/timeline/hits*", (r) => r.fulfill({ json: { ok: true, hits: [] } })],
    ["**/__vibesquad/suite-progress*", (r) => r.fulfill({ json: { ok: true, items: [], live: true } })],
    ["**/__vibesquad/usage/limits*", (r) => r.fulfill({ json: { providers: [] } })],
    ["**/__vibesquad/return*", (r) => r.fulfill({ json: { projects: [] } })],
    ["**/__vibesquad/proposals/find?*", findHandler],
    ["**/__vibesquad/proposals?*", (r) => r.fulfill({ json: { ok: true, lane: "ui-core", proposal: PENDING_ITEM.proposal, authorizationState: "none" } })],
  ];
}

function initScript(extra = "") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.lastTeam", ${JSON.stringify(TEAM_ID)});
    ${extra}
  `;
}

async function addFixtureBadge(page, label, { top = false } = {}) {
  await page.evaluate(({ text, placeTop }) => {
    const id = "vs-preview-fixture-badge";
    document.getElementById(id)?.remove();
    const el = document.createElement("div");
    el.id = id;
    el.textContent = text;
    Object.assign(el.style, {
      position: "fixed",
      right: placeTop ? "8px" : "12px",
      ...(placeTop ? { top: "56px" } : { bottom: "12px" }),
      zIndex: "2147483647",
      padding: "4px 10px",
      background: "#1a1a1a",
      color: "#ffd166",
      border: "1px solid #ffd166",
      fontFamily: "monospace",
      fontSize: "12px",
      fontWeight: "700",
      letterSpacing: "0.08em",
      textTransform: "uppercase",
      pointerEvents: "none",
    });
    document.body.appendChild(el);
  }, { text: label, placeTop: top });
}

test("pure helpers: plain copy, lane titles, skipped lookup, lower bounds, shared refresh store", () => {
  const full = parsePendingProposalsReply({ ok: true, items: [PENDING_ITEM], complete: true });
  assert.equal(full.complete, true);
  assert.deepEqual(full.skippedLanes, []);
  assert.equal(full.items.length, 1);

  const partial = parsePendingProposalsReply({
    ok: true,
    items: [PENDING_ITEM],
    complete: false,
    skippedLanes: ["missing-lane", "missing-lane", "../bad-path", "/home/nope"],
  });
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.skippedLanes, ["missing-lane"]);

  assert.throws(() => parsePendingProposalsReply({ ok: false, error: "boom" }), /boom/);
  assert.throws(() => parsePendingProposalsReply({ ok: true }), /no proposal list/);
  // L3: require ok === true, reject malformed completeness metadata, keep legacy replies working
  assert.throws(() => parsePendingProposalsReply({ ok: "true", items: [] }), /refused/);
  assert.throws(() => parsePendingProposalsReply({ ok: 1, items: [] }), /refused/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: "yes" }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: null }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], skippedLanes: "bad" }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: true, skippedLanes: ["missing-lane"] }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], skippedLanes: ["../bad", "/home/nope"] }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: false, skippedLanes: ["../bad"] }), /completeness metadata/);
  // L2: complete:false without valid skippedLanes fails closed instead of leaving the Squad ready in the store
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: false }), /completeness metadata/);
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], complete: false, skippedLanes: [] }), /completeness metadata/);
  const legacy = parsePendingProposalsReply({ ok: true, items: [PENDING_ITEM] });
  assert.equal(legacy.complete, true);
  assert.deepEqual(legacy.skippedLanes, []);
  assert.equal(legacy.items.length, 1);

  // idea-4924 L3: healthy empty, all-valid, mixed, and all-invalid item lists
  const emptyHealthy = parsePendingProposalsReply({ ok: true, items: [], complete: true });
  assert.equal(emptyHealthy.complete, true);
  assert.deepEqual(emptyHealthy.skippedLanes, []);
  assert.deepEqual(emptyHealthy.items, []);

  const secondValid = {
    ...PENDING_ITEM,
    proposal: { ...PENDING_ITEM.proposal, id: "prop-alpha-2" },
  };
  const allValid = parsePendingProposalsReply({ ok: true, items: [PENDING_ITEM, secondValid], complete: true });
  assert.equal(allValid.complete, true);
  assert.deepEqual(allValid.skippedLanes, []);
  assert.equal(allValid.items.length, 2);

  // Stray non-waiting but structurally valid ApplyItem stays valid (filtered later by isWaiting)
  const strayClosed = { laneId: "ui-core", authorizationState: "authorized", proposal: { id: "prop-done", status: "accepted" } };
  const validWithStray = parsePendingProposalsReply({ ok: true, items: [PENDING_ITEM, strayClosed], complete: true });
  assert.equal(validWithStray.complete, true);
  assert.deepEqual(validWithStray.skippedLanes, []);
  assert.equal(validWithStray.items.length, 2);

  // Mixed: usable items kept, malformed entries mark reply incomplete (never exact counts)
  const mixedWithLane = parsePendingProposalsReply({
    ok: true,
    items: [
      PENDING_ITEM,
      { laneId: "missing-lane", proposal: null, authorizationState: "none" },
      { laneId: "missing-lane", proposal: { id: "no-status" }, authorizationState: "none" },
      { laneId: "missing-lane", proposal: { id: "bad-auth", status: "open" }, authorizationState: "bogus" },
    ],
    complete: true,
  });
  assert.equal(mixedWithLane.complete, false);
  assert.deepEqual(mixedWithLane.items, [PENDING_ITEM]);
  assert.deepEqual(mixedWithLane.skippedLanes, ["missing-lane"]);
  assert.equal(formatDecideCount(mixedWithLane.items.length, 0, !mixedWithLane.complete), "1+");

  const mixedUnknownLane = parsePendingProposalsReply({
    ok: true,
    items: [
      PENDING_ITEM,
      null,
      {},
      { laneId: "../bad", proposal: { id: "x", status: "open" }, authorizationState: "none" },
      { laneId: "   ", proposal: { id: "y", status: "open" }, authorizationState: "none" },
    ],
    complete: true,
  });
  assert.equal(mixedUnknownLane.complete, false);
  assert.deepEqual(mixedUnknownLane.items, [PENDING_ITEM]);
  assert.deepEqual(mixedUnknownLane.skippedLanes, [UNKNOWN_PROPOSALS_LANE]);
  assert.equal(formatDecideCount(mixedUnknownLane.items.length, 0, !mixedUnknownLane.complete), "1+");

  const mixedPartialWithUnknown = parsePendingProposalsReply({
    ok: true,
    items: [PENDING_ITEM, null],
    complete: false,
    skippedLanes: ["missing-lane"],
  });
  assert.equal(mixedPartialWithUnknown.complete, false);
  assert.deepEqual(mixedPartialWithUnknown.items, [PENDING_ITEM]);
  assert.deepEqual(mixedPartialWithUnknown.skippedLanes, ["missing-lane", UNKNOWN_PROPOSALS_LANE]);

  // All-invalid: no usable items, marked incomplete with non-empty skippedLanes (never false ready 0)
  const allInvalid = parsePendingProposalsReply({
    ok: true,
    items: [
      null,
      "bad",
      [],
      { laneId: "ui-core", proposal: [] },
      { laneId: "ui-core", proposal: { id: "   ", status: "open" }, authorizationState: "none" },
      { laneId: "ui-core", proposal: { id: "p-no-auth", status: "open" } },
    ],
    complete: true,
  });
  assert.equal(allInvalid.complete, false);
  assert.deepEqual(allInvalid.items, []);
  assert.deepEqual(allInvalid.skippedLanes, ["ui-core", UNKNOWN_PROPOSALS_LANE]);
  assert.equal(formatDecideCount(allInvalid.items.length, 0, !allInvalid.complete), "—");
  assert.equal(isDecideCountDash(allInvalid.items.length, 0, !allInvalid.complete), true);

  // Server-supplied skippedLanes sentinel string is still rejected as invalid completeness metadata
  assert.throws(() => parsePendingProposalsReply({ ok: true, items: [], skippedLanes: [UNKNOWN_PROPOSALS_LANE] }), /completeness metadata/);

  // Consumer helpers handle UNKNOWN_PROPOSALS_LANE without leaking raw ids or dropping deep-link guards
  const noteUnknown = formatIncompleteProposalsNote(
    resolveSkippedLaneLabels([UNKNOWN_PROPOSALS_LANE], [{ team: TEAMS_FIXTURE.teams[0] }]),
    null,
    NOW,
    { knownCount: 1 },
  );
  assert.equal(noteUnknown, "Couldn't check proposals in some lanes. At least 1 proposal is waiting. No complete refresh yet.");
  assert.deepEqual(
    resolveSkippedLaneLabels([`alpha/${UNKNOWN_PROPOSALS_LANE}`], [{ team: TEAMS_FIXTURE.teams[0] }, { team: { id: "beta", name: "Beta Lab", lanes: [] } }]),
    ["Alpha Studio (some lanes)"],
  );
  assert.equal(
    isProposalLaneSkipped("proposal:alpha:ui-core:prop-alpha-1", { skippedLanes: [UNKNOWN_PROPOSALS_LANE], skippedByTeam: { alpha: [UNKNOWN_PROPOSALS_LANE] } }),
    true,
  );
  assert.equal(
    isProposalLaneSkipped("proposal:beta:core:prop-beta-1", { skippedLanes: [UNKNOWN_PROPOSALS_LANE], skippedByTeam: { alpha: [UNKNOWN_PROPOSALS_LANE] } }),
    false,
  );
  assert.equal(
    isProposalLaneSkipped("proposal:alpha:ui-core:prop-alpha-1", { skippedLanes: [`alpha/${UNKNOWN_PROPOSALS_LANE}`] }),
    true,
  );
  assert.equal(
    isProposalLaneSkipped("proposal:beta:core:prop-beta-1", { skippedLanes: [`alpha/${UNKNOWN_PROPOSALS_LANE}`] }),
    false,
  );

  assert.equal(formatCompleteAge(null, NOW), "no complete refresh yet");
  assert.equal(formatCompleteAge(NOW - 2_000, NOW), "just now");
  assert.equal(formatCompleteAge(NOW - 45_000, NOW), "45s ago");
  assert.equal(formatCompleteAge(NOW - 125_000, NOW), "2m ago");

  // Lane titles, never raw ids
  const views = [{ team: TEAMS_FIXTURE.teams[0] }];
  assert.deepEqual(resolveSkippedLaneLabels(["missing-lane"], views), ["Missing Lane"]);
  assert.deepEqual(resolveSkippedLaneLabels(["alpha/missing-lane"], views), ["Missing Lane"]);
  const multiViews = [...views, { team: { id: "beta", name: "Beta Lab", lanes: [] } }];
  assert.deepEqual(resolveSkippedLaneLabels(["alpha/missing-lane"], multiViews), ["Alpha Studio/Missing Lane"]);

  // Plain copy with knownCount
  const noteOne = formatIncompleteProposalsNote(["Missing Lane"], NOW - 60_000, NOW, { knownCount: 1 });
  assert.equal(noteOne, "Couldn't check proposals in Missing Lane. At least 1 proposal is waiting. Last complete refresh 1m ago.");
  const noteTwo = formatIncompleteProposalsNote(["Missing Lane"], null, NOW, { knownCount: 2 });
  assert.equal(noteTwo, "Couldn't check proposals in Missing Lane. At least 2 proposals are waiting. No complete refresh yet.");
  const noteZero = formatIncompleteProposalsNote(["Missing Lane"], null, NOW, { knownCount: 0 });
  assert.equal(noteZero, "Couldn't check proposals in Missing Lane. No complete refresh yet.");

  const errNote = formatProposalsErrorNote(NOW - 30_000, NOW, { knownCount: 1 });
  assert.match(errNote, /Couldn't check proposals/);
  assert.match(errNote, /At least 1 proposal is waiting/);
  assert.match(errNote, /Last complete refresh 30s ago/);

  // M3: cached rows after error carry stale label without counting toward "At least N"
  const staleOnlyErr = formatProposalsErrorNote(NOW - 30_000, NOW, { knownCount: 0, hasStaleRows: true });
  assert.doesNotMatch(staleOnlyErr, /At least \d+/);
  assert.match(staleOnlyErr, /Showing cached proposals \(may be out of date\)/);
  assert.match(staleOnlyErr, /Last complete refresh 30s ago/);

  const mixedErr = formatProposalsErrorNote(NOW - 30_000, NOW, { knownCount: 2, hasStaleRows: true });
  assert.match(mixedErr, /At least 2 proposals are waiting/);
  assert.match(mixedErr, /Showing cached proposals \(may be out of date\)/);

  // Skipped lane check for deep links
  assert.equal(
    isProposalLaneSkipped("proposal:alpha:missing-lane:prop-miss-1", { skippedLanes: ["missing-lane"], lastCompleteAt: null }),
    true,
  );
  assert.equal(
    isProposalLaneSkipped("proposal:alpha:ui-core:prop-alpha-1", { skippedLanes: ["missing-lane"], lastCompleteAt: null }),
    false,
  );

  // Lower-bound decide count formatting
  assert.equal(isDecideCountDash(0, 0, true), true);
  assert.equal(isDecideCountDash(1, 0, true), false);
  assert.equal(formatDecideCount(0, 0, true), "—");
  assert.equal(formatDecideCount(1, 0, true), "1+");
  assert.equal(formatDecideCount(3, 0, false), "3");
  assert.equal(formatDecideCount(null, 0, false), "—");

  // Shared last-complete store per project
  resetProposalStoreForTest();
  assert.equal(getProposalLastCompleteAt(["alpha"]), null);
  recordProposalComplete("alpha", NOW - 10_000);
  assert.equal(getProposalLastCompleteAt(["alpha"]), NOW - 10_000);
  // Multi-project returns the oldest known complete time when all have one, or null if one never completed
  assert.equal(getProposalLastCompleteAt(["alpha", "beta"]), null);
  recordProposalComplete("beta", NOW - 30_000);
  assert.equal(getProposalLastCompleteAt(["alpha", "beta"]), NOW - 30_000);
  // Later timestamp moves forward; older timestamp does not rewind
  recordProposalComplete("alpha", NOW - 60_000);
  assert.equal(getProposalLastCompleteAt(["alpha"]), NOW - 10_000);

  // M1: per-Squad readiness prevents cross-Squad overwrite and ignores empty scope
  resetProposalStoreForTest();
  mergeProposalIncompleteForTeams(["beta"], {}, true, ["beta"]);
  assert.equal(getProposalStatusForTeams(["beta"]), "error");
  assert.equal(getProposalStatusForTeams(["alpha"]), "loading");
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "error");
  assert.equal(getProposalStatusForTeams(), "error");

  // Refreshing Alpha as ready must NOT overwrite Beta's error
  mergeProposalIncompleteForTeams(["alpha"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["alpha"]), "ready");
  assert.equal(getProposalStatusForTeams(["beta"]), "error");
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "error");
  assert.equal(getProposalStatusForTeams(), "error");

  // Empty scope must NEVER publish or overwrite existing readiness
  mergeProposalIncompleteForTeams([], {}, false, []);
  assert.equal(getProposalStatusForTeams(["beta"]), "error");
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "error");
  assert.equal(getProposalStatusForTeams(), "error");

  // Incomplete info is scoped strictly to requested teams
  mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
  assert.equal(getProposalStatusForTeams(["alpha"]), "incomplete");
  assert.deepEqual(getProposalIncompleteForTeams(["alpha"])?.skippedLanes, ["missing-lane"]);
  assert.equal(getProposalIncompleteForTeams(["beta"]), null);
  assert.deepEqual(getProposalIncompleteForTeams(["alpha", "beta"])?.skippedLanes, ["missing-lane"]);
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "error");

  // Beta recovering leaves Alpha's incomplete intact
  mergeProposalIncompleteForTeams(["beta"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["beta"]), "ready");
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "incomplete");
  assert.deepEqual(getProposalIncompleteForTeams(["alpha", "beta"])?.skippedLanes, ["missing-lane"]);

  // Alpha recovering clears everything to ready
  mergeProposalIncompleteForTeams(["alpha"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "ready");
  assert.equal(getProposalIncompleteForTeams(["alpha", "beta"]), null);

  // L4: portfolio deriveStatus keeps incomplete ahead of loading while the unanswered Squad stays loading for deep links
  resetProposalStoreForTest();
  mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "incomplete");
  assert.equal(getProposalStatusForTeams(["beta"]), "loading");

  // L3 (Bug1677): pruning Squads leaving the view list clears readinessByTeam so A -> B -> A starts A as loading, never stale ready 0
  resetProposalStoreForTest();
  mergeProposalIncompleteForTeams(["alpha"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["alpha"]), "ready");
  // Move from [A] -> [B]: A is pruned and returns to loading
  pruneProposalReadiness(["beta"]);
  assert.equal(getProposalStatusForTeams(["alpha"]), "loading");
  assert.equal(getProposalStatusForTeams(["beta"]), "loading");
  assert.equal(getProposalStatusForTeams(), "loading");
  // B finishes ready; return from [B] -> [A]: B is pruned and A is still loading until next fetch
  mergeProposalIncompleteForTeams(["beta"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["beta"]), "ready");
  pruneProposalReadiness(["alpha"]);
  assert.equal(getProposalStatusForTeams(["alpha"]), "loading");
  assert.equal(getProposalStatusForTeams(["beta"]), "loading");
  assert.equal(getProposalStatusForTeams(), "loading");
  // Retaining a subset keeps the retained Squad's readiness intact
  mergeProposalIncompleteForTeams(["alpha", "beta"], { alpha: ["missing-lane"] }, false, []);
  pruneProposalReadiness(["beta"]);
  assert.equal(getProposalStatusForTeams(["beta"]), "ready");
  assert.equal(getProposalStatusForTeams(["alpha"]), "loading");
  assert.equal(getProposalIncompleteForTeams(["alpha"]), null);
  assert.equal(getProposalStatusForTeams(), "ready");
  resetProposalStoreForTest();
});

test("bug-4783 M1: no-fetcher loading settles to unknown without false zero, active fetcher keeps loading, settled snapshot persists on unmount", () => {
  resetProposalStoreForTest();

  // No fetcher mounted: store readiness is unset ("loading"), resolved UI status settles to "unknown"
  assert.equal(hasProposalFetcher(["alpha", "beta"]), false);
  assert.equal(isProposalLoadingActive(["alpha", "beta"]), false);
  assert.equal(getProposalStatusForTeams(["alpha", "beta"]), "loading");
  assert.equal(resolveProposalStatus(["alpha", "beta"]), "unknown");
  assert.equal(resolveProposalStatus(), "unknown");
  assert.deepEqual(getUnreadyTeamIds(["alpha", "beta"]), ["alpha", "beta"]);
  assert.equal(isDecideCountDash(0, 0, true), true);
  assert.equal(formatDecideCount(0, 0, true), "—");
  assert.equal(formatDecideCount(3, 0, true), "3+");

  // Register a live fetcher for alpha only: alpha is actively loading; beta stays unknown
  const unregisterAlpha = registerProposalFetcher(["alpha"]);
  assert.equal(hasProposalFetcher(["alpha"]), true);
  assert.equal(hasProposalFetcher(["beta"]), false);
  assert.equal(isProposalLoadingActive(["alpha"]), true);
  assert.equal(isProposalLoadingActive(["beta"]), false);
  assert.equal(resolveProposalStatus(["alpha"]), "loading");
  assert.equal(resolveProposalStatus(["beta"]), "unknown");
  assert.equal(resolveProposalStatus(["alpha", "beta"]), "loading");
  assert.equal(resolveProposalStatus(), "loading");

  // Unmount before any answer: settles back to "unknown" (never stuck "loading", never false "ready")
  unregisterAlpha();
  assert.equal(isProposalLoadingActive(["alpha"]), false);
  assert.equal(resolveProposalStatus(["alpha"]), "unknown");

  // Fetch completes for alpha, then fetcher unmounts: keeps last confirmed "ready" snapshot for alpha while beta stays unknown
  const unregisterBoth = registerProposalFetcher(["alpha", "beta"]);
  mergeProposalIncompleteForTeams(["alpha"], {}, false, []);
  assert.equal(resolveProposalStatus(["alpha"]), "ready");
  assert.deepEqual(getUnreadyTeamIds(["alpha", "beta"]), ["beta"]);
  unregisterBoth();
  assert.equal(resolveProposalStatus(["alpha"]), "ready");
  assert.equal(resolveProposalStatus(["beta"]), "unknown");
  assert.equal(resolveProposalStatus(["alpha", "beta"]), "unknown");

  // Pruning alpha after unmount returns it to settled unknown (never stale ready 0)
  pruneProposalReadiness(["beta"]);
  assert.equal(resolveProposalStatus(["alpha"]), "unknown");
  assert.equal(resolveProposalStatus(["beta"]), "unknown");

  // Confirmed incomplete or error takes precedence over loading/unknown
  const unregisterA = registerProposalFetcher(["alpha"]);
  mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
  assert.equal(resolveProposalStatus(["alpha", "beta"]), "incomplete");
  unregisterA();
  assert.equal(resolveProposalStatus(["alpha", "beta"]), "incomplete");

  resetProposalStoreForTest();
});

test("bug-4783 M1/L2: alpha incomplete while beta still in flight/pruned never shows exact 0 (rail, desktop row, folder, phone tile)", async () => {
  // Pure helper assertions: alpha incomplete, beta in-flight (no entry), gamma confirmed ready
  resetProposalStoreForTest();
  mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
  mergeProposalIncompleteForTeams(["gamma"], {}, false, []);
  assert.equal(getProposalStatusForTeams(["alpha", "beta", "gamma"]), "incomplete");
  assert.deepEqual(getUnreadyTeamIds(["alpha", "beta", "gamma"]), ["alpha", "beta"]);

  const setFromUnready = buildIncompleteProjectSet(
    getProposalStatusForTeams(["alpha", "beta", "gamma"]),
    ["alpha", "beta", "gamma"],
    getUnreadyTeamIds(["alpha", "beta", "gamma"]).join("|"),
  );
  assert.deepEqual([...setFromUnready].sort(), ["alpha", "beta"]);
  assert.equal(isProjectDecideIncomplete(true, setFromUnready, "alpha"), true);
  assert.equal(isProjectDecideIncomplete(true, setFromUnready, "beta"), true);
  assert.equal(isProjectDecideIncomplete(true, setFromUnready, "gamma"), false);
  assert.equal(isProjectDecideIncomplete(true, new Set(), "beta"), true, "empty set fails closed");
  assert.equal(isProjectDecideIncomplete(true, undefined, "beta"), true, "omitted set fails closed");
  assert.equal(isProjectDecideIncomplete(false, setFromUnready, "beta"), false);

  // Group predicate (L2) used by Home folders
  assert.equal(isAnyProjectDecideIncomplete(true, setFromUnready, ["gamma"]), false);
  assert.equal(isAnyProjectDecideIncomplete(true, setFromUnready, ["gamma", "beta"]), true);
  assert.equal(isAnyProjectDecideIncomplete(true, new Set(), ["gamma"]), true, "empty set fails closed for groups");
  assert.equal(isAnyProjectDecideIncomplete(false, setFromUnready, ["alpha"]), false);

  // Pruned beta: beta was ready, then pruned away while alpha is incomplete -> beta is unready again and never exact 0
  mergeProposalIncompleteForTeams(["beta"], {}, false, []);
  assert.deepEqual(getUnreadyTeamIds(["alpha", "beta", "gamma"]), ["alpha"]);
  pruneProposalReadiness(["alpha", "gamma"]);
  assert.equal(getProposalStatusForTeams(["alpha", "beta", "gamma"]), "incomplete");
  assert.deepEqual(getUnreadyTeamIds(["alpha", "beta", "gamma"]), ["alpha", "beta"]);
  const setAfterPrune = buildIncompleteProjectSet(
    getProposalStatusForTeams(["alpha", "beta", "gamma"]),
    ["alpha", "beta", "gamma"],
    getUnreadyTeamIds(["alpha", "beta", "gamma"]).join("|"),
  );
  assert.equal(isProjectDecideIncomplete(true, setAfterPrune, "beta"), true);
  assert.equal(isProjectDecideIncomplete(true, setAfterPrune, "gamma"), false);
  resetProposalStoreForTest();

  // Real SSR render checks for rail logic, desktop row + folder (BoringHome), and phone tile (ShellV2PhoneHome)
  const hadDoc = "document" in globalThis;
  const prevDoc = globalThis.document;
  const hadLs = "localStorage" in globalThis;
  const prevLs = globalThis.localStorage;
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    documentElement: { dataset: {}, getAttribute: () => null, style: { setProperty() {} } },
  };
  globalThis.localStorage = { getItem: () => null };
  const vite = await createServer({
    configFile: false,
    cacheDir: process.env.TMPDIR,
    plugins: [react(), {
      name: "stub-browser-terminal",
      transform(_source, id) {
        if (id.endsWith("/src/TerminalPanel.tsx")) return "export const TerminalPanel = () => null;";
      },
    }],
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const ssrProposalCounts = await vite.ssrLoadModule("/src/proposalCounts.ts");
    const { projectRailItems } = await vite.ssrLoadModule("/src/shellV2ProjectRailLogic.ts");
    const { ShellV2PhoneHome } = await vite.ssrLoadModule("/src/ShellV2PhoneTabs.tsx");
    const { BoringHome } = await vite.ssrLoadModule("/src/BoringHome.tsx");

    ssrProposalCounts.resetProposalStoreForTest();
    ssrProposalCounts.mergeProposalIncompleteForTeams(["alpha"], { alpha: ["missing-lane"] }, false, []);
    ssrProposalCounts.mergeProposalIncompleteForTeams(["gamma"], {}, false, []);

    const teamIds = ["alpha", "beta", "gamma"];
    const status = ssrProposalCounts.getProposalStatusForTeams(teamIds);
    const unreadyKey = ssrProposalCounts.getUnreadyTeamIds(teamIds).join("|");
    assert.equal(status, "incomplete");
    assert.equal(unreadyKey, "alpha|beta");
    const incompleteSet = ssrProposalCounts.buildIncompleteProjectSet(status, teamIds, unreadyKey);
    assert.deepEqual([...incompleteSet].sort(), ["alpha", "beta"]);

    const threeViews = [
      { team: { id: "alpha", name: "Alpha", color: "#5b8af5", lanes: [] }, lanes: [], members: [], running: 0, needsYou: 0 },
      { team: { id: "beta", name: "Beta", color: "#4ac29a", lanes: [], folder: "Lab" }, lanes: [], members: [], running: 0, needsYou: 0 },
      { team: { id: "gamma", name: "Gamma", color: "#f59e0b", lanes: [], folder: "Done" }, lanes: [], members: [], running: 0, needsYou: 0 },
    ];
    const folders = [{ name: "Lab", asleep: false }, { name: "Done", asleep: false }];
    const counts = new Map([["alpha", 0], ["beta", 0], ["gamma", 0]]);

    // 1. Project rail: alpha & beta incomplete (never exact 0), gamma complete
    const rail = projectRailItems(threeViews, folders, counts, null, 0, true, incompleteSet);
    assert.equal(rail.find((p) => p.id === "alpha")?.needsIncomplete, true);
    assert.equal(rail.find((p) => p.id === "beta")?.needsIncomplete, true, "rail: in-flight beta must be incomplete");
    assert.equal(rail.find((p) => p.id === "gamma")?.needsIncomplete, false, "rail: confirmed gamma stays complete");

    // 2. Phone Home tiles: alpha & beta show "Count unavailable", gamma shows "0 need you"
    const phoneHtml = renderToStaticMarkup(createElement(ShellV2PhoneHome, {
      views: threeViews,
      current: "alpha",
      counts,
      needsTotal: 0,
      needsUnreadable: 0,
      needsIncomplete: true,
      incompleteProjects: incompleteSet,
      needsLoading: false,
      decisions: [],
      schedulerFresh: true,
      onOpenNeeds() {},
      onOpenTryTab() {},
      onOpenTryItem() {},
      onOpenProject() {},
    }));
    const phoneBadges = [...phoneHtml.matchAll(/data-testid="phone-home-project-needs"[^>]*>([^<]+)</g)].map((m) => m[1]);
    assert.deepEqual(phoneBadges, ["Count unavailable", "Count unavailable", "0 need you"], `phone tiles: ${phoneHtml}`);

    // 3. Desktop Home (BoringHome): with hydrated incompleteSet, alpha & beta show Count unavailable, gamma has no unknown badge
    //    (L2: Lab folder summary shows — for in-flight beta; Done folder summary has no unknown dash for confirmed gamma)
    const desktopHtml = renderToStaticMarkup(createElement(BoringHome, {
      owner: "you",
      schedulerFeed: null,
      inWorkspace: false,
      decisions: [],
      decideCount: 0,
      decideUnreadable: 0,
      decideIncomplete: true,
      incompleteProjects: incompleteSet,
      decideCountsByProject: counts,
      attention: [],
      views: threeViews,
      folders,
      projectModel: () => ({ conversations: [], projectErr: false, core: { bugs: { pin: null, label: "Bugs", err: false, needsYou: false }, overlord: { status: "idle" }, riffbot: { status: "idle" }, deskWorkers: [] }, hubNeedsYou: false, deskErr: false }),
      renderDirection: () => null,
      now: NOW,
      onNewProject() {},
      onOpenDecide() {},
      onOpenProject() {},
      onOpenLane() {},
      onOpenAttention() {},
      onOpenMain() {},
    }));
    assert.match(desktopHtml, /data-testid="home-needs-count-alpha"[^>]*data-status="unknown"[^>]*>Count unavailable</, "desktop alpha row is unknown");
    assert.match(desktopHtml, /data-testid="home-needs-count-beta"[^>]*data-status="unknown"[^>]*>Count unavailable</, "desktop in-flight beta row must never be exact 0");
    assert.doesNotMatch(desktopHtml, /data-testid="home-needs-count-gamma"/, "desktop confirmed gamma row has no unknown badge");
    // Folder summary pills (L2): Lab contains beta (incomplete -> "—"), Done contains gamma (complete -> no unknown dash)
    assert.match(desktopHtml, /<summary>Lab[\s\S]*?data-status="unknown">—</, "Lab folder summary shows — for in-flight beta");
    const doneSection = desktopHtml.match(/<summary>Done[\s\S]*?<\/summary>/)?.[0] ?? "";
    assert.doesNotMatch(doneSection, /data-status="unknown"/, "Done folder summary has no unknown dash for confirmed gamma");

    // 4. Desktop Home SSR fail-closed fallback (no props -> useSyncExternalStore getServerSnapshot returns loading/all unready)
    const desktopSsrFallback = renderToStaticMarkup(createElement(BoringHome, {
      owner: "you",
      schedulerFeed: null,
      inWorkspace: false,
      decisions: [],
      decideCount: 0,
      decideUnreadable: 0,
      decideCountsByProject: counts,
      attention: [],
      views: threeViews,
      folders,
      projectModel: () => ({ conversations: [], projectErr: false, core: { bugs: { pin: null, label: "Bugs", err: false, needsYou: false }, overlord: { status: "idle" }, riffbot: { status: "idle" }, deskWorkers: [] }, hubNeedsYou: false, deskErr: false }),
      renderDirection: () => null,
      now: NOW,
      onNewProject() {},
      onOpenDecide() {},
      onOpenProject() {},
      onOpenLane() {},
      onOpenAttention() {},
      onOpenMain() {},
    }));
    assert.match(desktopSsrFallback, /data-testid="home-needs-count-alpha"[^>]*data-status="unknown"[^>]*>Count unavailable</);
    assert.match(desktopSsrFallback, /data-testid="home-needs-count-beta"[^>]*data-status="unknown"[^>]*>Count unavailable</);
    assert.match(desktopSsrFallback, /data-testid="home-needs-count-gamma"[^>]*data-status="unknown"[^>]*>Count unavailable</);

    ssrProposalCounts.resetProposalStoreForTest();
  } finally {
    await vite.close();
    if (hadDoc) globalThis.document = prevDoc;
    else delete globalThis.document;
    if (hadLs) globalThis.localStorage = prevLs;
    else delete globalThis.localStorage;
  }
});

test("Floor, shared refresh time, Decide, deep link, FeatureDetail, Timeline Board/Map/Donut, Home, and Phone", { skip, timeout: 240_000 }, async (t) => {
  await withStepTimeout("ensureDist", () => ensureDist(), 330_000);
  mkdirSync(PREVIEW_DIR, { recursive: true });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    // 1. Floor classic: complete -> incomplete (lane title, N+ open, Retry proposals, keeps lastCompleteAt) -> SPA navigate to Decide shares lastCompleteAt -> recover -> error
    {
      let mode = "complete";
      const findHandler = (r) => {
        if (mode === "error") return r.fulfill({ status: 409, json: { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" } });
        if (mode === "incomplete") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
        return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: true } });
      };
      const { page, context } = await openPage({
        url: `${baseUrl}/?team=${TEAM_ID}&station=timeline`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(`localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: baseRoutes(findHandler),
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("floor-proposals-incomplete").count(), 0);

      // Switch to incomplete (partial, error=false) on default Split Floor and trigger refresh
      mode = "incomplete";
      await page.waitForTimeout(1200);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      const banner = page.getByTestId("floor-proposals-incomplete");
      await banner.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal(await page.getByTestId("floor-split-proposals-status").count(), 0, "partial proposals should not claim not-loaded");
      const bannerText = await banner.textContent();
      assert.match(bannerText ?? "", /Couldn't check proposals in Missing Lane/);
      assert.doesNotMatch(bannerText ?? "", /missing-lane/);
      assert.match(bannerText ?? "", /Last complete refresh/);
      assert.equal((await page.getByTestId("floor-proposals-retry").textContent())?.trim(), "Retry proposals");
      const firstLastComplete = Number(await banner.getAttribute("data-last-complete-at"));
      assert.ok(Number.isFinite(firstLastComplete) && firstLastComplete > 0, "keeps last complete refresh timestamp");

      // Switch to Classic Floor: sync pill visible, Unblock first shows lower bound "N+ open" while incomplete, topbar/rail match "1+"
      await page.getByTestId("floor-page-classic").click();
      await page.getByTestId("floor-sync-pill").waitFor({ state: "visible", timeout: 5_000 });
      const unblockSec = page.getByTestId("floor-unblock");
      if (await unblockSec.count() > 0) {
        const unblockMeta = await unblockSec.locator(".floor-sec-meta").first().textContent();
        assert.match(unblockMeta ?? "", /\d+\+ open/);
        assert.match((await unblockSec.locator(".floor-sec-meta span[title]").first().getAttribute("title")) ?? "", /^At least \d+; some proposals couldn't be checked$/);
      }
      assert.match((await page.getByTestId("shell-v2-decide-open").textContent()) ?? "", /1\+/);
      assert.match((await page.locator(".shell-v2-rail-badge").first().textContent()) ?? "", /1\+/);

      await addFixtureBadge(page, "fixture · floor incomplete");
      await page.screenshot({ path: join(PREVIEW_DIR, "floor-incomplete-fixture.png"), fullPage: false });

      // Recover on Floor
      mode = "complete";
      await page.waitForTimeout(50);
      await page.getByTestId("floor-proposals-retry").click();
      await banner.waitFor({ state: "hidden", timeout: 10_000 });

      // Switch back to Split Floor: HTTP 409 error keeps last complete time AND surfaces unavailable/409 semantics
      await page.getByTestId("floor-page-split").click();
      await page.getByTestId("floor-split-now").waitFor({ state: "visible", timeout: 5_000 });
      mode = "error";
      await page.waitForTimeout(1200);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await banner.waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("floor-split-proposals-status").waitFor({ state: "visible", timeout: 5_000 });
      assert.match((await page.getByTestId("floor-split-proposals-status").textContent()) ?? "", /—.*not loaded/i);
      assert.match((await page.getByTestId("floor-split-proposals-pill").textContent()) ?? "", /proposals\s+—/i);
      const errText = await banner.textContent();
      assert.match(errText ?? "", /Couldn't check proposals/);
      assert.doesNotMatch(errText ?? "", /At least 1 proposal is waiting/);
      assert.match(errText ?? "", /Showing cached proposals \(may be out of date\)/);
      assert.match(errText ?? "", /Last complete refresh/);
      const afterRecoveryLastComplete = Number(await banner.getAttribute("data-last-complete-at"));
      assert.ok(afterRecoveryLastComplete > firstLastComplete, "recovery updated lastCompleteAt");

      // Shared refresh time across views: SPA navigate to Decide while incomplete -> keeps Floor's timestamp
      mode = "incomplete";
      await page.getByTestId("shell-v2-decide-open").click();
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 15_000 });
      const decideInc = page.getByTestId("boring-proposals-waiting-incomplete");
      await decideInc.waitFor({ state: "visible", timeout: 10_000 });
      const decideLastComplete = Number(await decideInc.getAttribute("data-last-complete-at"));
      assert.equal(decideLastComplete, afterRecoveryLastComplete, "shared refresh time carries from Floor to Decide");
      await context.close();
    }

    // 2. Decide: incomplete empty ("—"), incomplete one ("1+"), lower bounds on topbar + rail, single notice, recover
    {
      let mode = "incomplete-empty";
      const findHandler = (r) => {
        if (mode === "error") return r.fulfill({ status: 409, json: { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" } });
        if (mode === "incomplete-empty") return r.fulfill({ json: { ok: true, items: [], complete: false, skippedLanes: ["missing-lane"] } });
        if (mode === "incomplete-one") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
        return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: true } });
      };
      const { page, context } = await openPage({
        url: `${baseUrl}/?view=decisions`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(`localStorage.setItem("vs.decideMock", "1");`),
        routeHandlers: baseRoutes(findHandler),
      });
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 20_000 });
      const inc = page.getByTestId("boring-proposals-waiting-incomplete");
      await inc.waitFor({ state: "visible", timeout: 10_000 });
      const incText = (await inc.textContent()) ?? "";
      assert.match(incText, /Couldn't check proposals in Missing Lane/);
      assert.doesNotMatch(incText, /missing-lane/);
      assert.match(incText, /No complete refresh yet/);
      assert.equal((await page.getByTestId("boring-proposals-waiting-count").textContent())?.trim(), "—");
      // m3: normal font (not monospace) on incomplete line
      const incClasses = (await inc.getAttribute("class")) ?? "";
      assert.doesNotMatch(incClasses, /boring-decision-section-meta/);
      // m2: when the red per-lane line is visible, drop the summary sentence's repeated tail
      const emptyInc = page.getByTestId("boring-decision-empty-incomplete");
      if (await emptyInc.count() > 0) {
        assert.equal((await emptyInc.textContent())?.trim(), "No open decisions.");
        assert.doesNotMatch((await emptyInc.textContent()) ?? "", /some proposals couldn't be checked/i);
      }
      // Topbar Decide button & rail badge never show false zero (check whichever is rendered in this layout)
      const topbarEmpty = page.getByTestId("shell-v2-decide-open");
      if (await topbarEmpty.count() > 0) {
        assert.match((await topbarEmpty.textContent()) ?? "", /—/);
      }
      const railEmpty = page.locator(".shell-v2-rail-badge");
      if (await railEmpty.count() > 0) {
        assert.match((await railEmpty.first().textContent()) ?? "", /—/);
      }

      // Switch to 1 readable item + skipped lane
      mode = "incomplete-one";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-proposals-waiting-count"]')?.textContent?.trim() === "1+",
        { timeout: 10_000 },
      );
      const groupHeading = (await page.getByTestId("boring-proposals-waiting-group-alpha").textContent()) ?? "";
      assert.match(groupHeading, /1\+ proposals/);
      assert.doesNotMatch(groupHeading, /\b1 proposal\b/);
      // m6: N+ count spans carry explanatory title
      assert.equal(
        await page.getByTestId("boring-proposals-waiting-count").getAttribute("title"),
        "At least 1; some proposals couldn't be checked",
      );
      assert.equal(
        await page.getByTestId("boring-proposals-waiting-group-count-alpha").getAttribute("title"),
        "At least 1; some proposals couldn't be checked",
      );
      // Single notice and single visible Retry proposals button
      assert.equal(await page.getByTestId("boring-decision-incomplete").count(), 0);
      assert.equal(await page.getByRole("button", { name: "Retry proposals" }).count(), 1);
      // Topbar Decide button & rail badge show lower bound "1+"
      if (await topbarEmpty.count() > 0) {
        assert.match((await topbarEmpty.textContent()) ?? "", /1\+/);
      }
      if (await railEmpty.count() > 0) {
        assert.match((await railEmpty.first().textContent()) ?? "", /1\+/);
      }

      await addFixtureBadge(page, "fixture · decide incomplete");
      await page.screenshot({ path: join(PREVIEW_DIR, "decide-incomplete-fixture.png"), fullPage: false });

      mode = "error";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      const decideErr = page.getByTestId("boring-proposals-waiting-error");
      await decideErr.waitFor({ state: "visible", timeout: 10_000 });
      const decideErrText = (await decideErr.first().textContent()) ?? "";
      assert.match(decideErrText, /Couldn't read proposals in Alpha Studio\./);
      assert.doesNotMatch(decideErrText, /Cannot resolve proposal lane/, "m3: raw server error must not appear in visible text");
      assert.doesNotMatch(decideErrText, /At least 1 proposal is waiting/);
      assert.match(decideErrText, /Showing cached proposals \(may be out of date\)/);
      assert.equal(await decideErr.first().getAttribute("title"), null, "m3: raw error must not be put in title");
      assert.equal((await page.getByTestId("boring-proposals-waiting-count").textContent())?.trim(), "—", "L1: header count excludes stale cached rows");
      assert.equal((await page.getByTestId("boring-proposals-waiting-group-count-alpha").textContent())?.trim(), "—", "L1: group count excludes stale cached rows");
      if (await topbarEmpty.count() > 0) {
        assert.match((await topbarEmpty.textContent()) ?? "", /—/, "L1: Decide topbar badge excludes stale cached rows");
      }
      if (await railEmpty.count() > 0) {
        assert.match((await railEmpty.first().textContent()) ?? "", /—/, "L1: Decide rail badge excludes stale cached rows");
      }

      mode = "complete";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await inc.waitFor({ state: "hidden", timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-proposals-waiting-count"]')?.textContent?.trim() === "1",
        { timeout: 10_000 },
      );
      await context.close();
    }

    // 3. Decide deep link into skipped lane via real Floor -> Decide jump: keeps target unknown, does NOT say "already answered or closed", single Retry
    {
      const MISSING_LANE_ITEM = {
        laneId: "missing-lane",
        authorizationState: "none",
        proposal: {
          id: "prop-miss-1",
          title: "Missing lane proposal",
          summary: "Proposal whose lane later goes offline",
          status: "open",
          revision: 1,
          promise: { kind: "deliver", direction: "Offline lane check", spendingLimit: { maxUnits: 1 } },
        },
      };
      let phase = "floor-complete";
      const findHandler = (r) => {
        if (phase === "floor-complete") {
          return r.fulfill({ json: { ok: true, items: [PENDING_ITEM, MISSING_LANE_ITEM], complete: true } });
        }
        if (phase === "decide-incomplete") {
          return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
        }
        return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: true } });
      };
      const { page, context } = await openPage({
        url: `${baseUrl}/?team=${TEAM_ID}&station=timeline`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(`localStorage.setItem("vs.decideMock", "1"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "floor");`),
        routeHandlers: baseRoutes(findHandler),
      });
      await page.getByTestId("floor-view").waitFor({ state: "visible", timeout: 20_000 });
      // Wait for Missing lane proposal card to appear in Floor, then jump to Decide while proposals/find returns incomplete with missing-lane skipped
      const missRow = page.getByTestId("floor-view").getByText("Missing lane proposal").first();
      await missRow.waitFor({ state: "visible", timeout: 10_000 });
      phase = "decide-incomplete";
      await missRow.click();
      const decideBtn = page.getByRole("button", { name: /^Decide/i }).filter({ hasNotText: /1|2|3|4|5|6|7|8|9|—/ }).first();
      const inspectorDecide = page.locator('[data-testid="floor-split-drawer"] button, [data-testid="floor-inspector"] button, .floor-inspector button').filter({ hasText: /Decide/i }).first();
      if (await inspectorDecide.count() > 0) {
        await inspectorDecide.click();
      } else {
        await decideBtn.click();
      }
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 15_000 });
      const unknown = page.getByTestId("decide-ask-unknown-notice");
      await unknown.waitFor({ state: "visible", timeout: 10_000 });
      const unknownText = (await unknown.textContent()) ?? "";
      assert.match(unknownText, /Missing Lane/);
      assert.doesNotMatch(unknownText, /already answered or closed/i);
      assert.equal(await page.getByTestId("decide-ask-gone-notice").count(), 0);
      // Duplicate notice inside BoringProposalsWaiting is suppressed
      assert.equal(await page.getByTestId("boring-proposals-waiting-incomplete").count(), 0);
      assert.equal(await page.getByRole("button", { name: "Retry proposals" }).count(), 1);

      // Clicking Retry proposals reloads and clears the unknown notice
      phase = "decide-complete";
      await page.getByTestId("decide-ask-unknown-retry").click();
      await unknown.waitFor({ state: "hidden", timeout: 10_000 });
      await context.close();
    }

    // 4. FeatureDetailView: incomplete state and Retry BEFORE "no longer in the timeline"
    {
      const findHandler = (r) => r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
      const { page, context } = await openPage({
        url: `${baseUrl}/?team=${TEAM_ID}&agent=feature:missing-feat`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(),
        routeHandlers: baseRoutes(findHandler),
      });
      const fdInc = page.getByTestId("fd-proposals-incomplete");
      await fdInc.waitFor({ state: "visible", timeout: 20_000 });
      assert.match((await fdInc.textContent()) ?? "", /Missing Lane/);
      assert.equal(await page.getByTestId("fd-not-found").count(), 0);
      assert.equal((await page.getByTestId("fd-proposals-retry").textContent())?.trim(), "Retry proposals");
      await context.close();
    }

    // 5. Timeline Board (single notice), Map, and Donut (both carry proposal notice + Retry proposals)
    const PROMISE_FIXTURE = {
      id: "ui-complete",
      title: "UI is complete",
      detail: "Every screen is ready.",
      order: 1,
      updatedAt: "2026-12-25T13:00:00Z",
      groups: [{ id: "g1", title: "Core" }],
      parts: [
        {
          id: "home",
          title: "Home",
          groupId: "g1",
          image: null,
          pieces: [{ id: "h1", text: "Overview", done: true }],
          ready: true,
          working: [],
        },
      ],
    };
    for (const viewMode of ["board", "map", "donut"]) {
      const findHandler = (r) => r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
      const routes = baseRoutes(findHandler).map(([pat, fn]) =>
        pat === "**/__vibesquad/timeline-promises*"
          ? [pat, (r) => r.fulfill({ json: { ok: true, promises: [PROMISE_FIXTURE], workingUnavailable: false, gitStatus: null, lastUpdatedAt: NOW } })]
          : [pat, fn],
      );
      const storageInit = viewMode === "board"
        ? `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, "timeline"); localStorage.setItem("vs.timeline.promiseView.v2", "board"); localStorage.setItem("vs.timeline.view.v1", "board"); localStorage.setItem("vs.timeline.view.v2", "board");`
        : `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, ${JSON.stringify(viewMode)}); localStorage.setItem("vs.timeline.promiseView.v2", ${JSON.stringify(viewMode)});`;
      const { page, context } = await openPage({
        url: `${baseUrl}/?team=${TEAM_ID}&station=timeline`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(storageInit),
        routeHandlers: routes,
      });
      if (viewMode === "board") {
        const notices = page.getByTestId("timeline-board-notice");
        await notices.first().waitFor({ state: "visible", timeout: 20_000 });
        assert.equal(await notices.count(), 1, "Board renders exactly one proposal notice");
        assert.equal(await page.locator(".tb-notice").count(), 1, "Board renders exactly one .tb-notice");
        assert.match((await notices.textContent()) ?? "", /Missing Lane/);
        assert.match((await notices.textContent()) ?? "", /Retry proposals/);
      } else {
        const pvNotice = page.getByTestId("pv-proposals-incomplete");
        await pvNotice.waitFor({ state: "visible", timeout: 20_000 });
        assert.match((await pvNotice.textContent()) ?? "", /Missing Lane/);
        assert.equal((await page.getByTestId("pv-proposals-retry").textContent())?.trim(), "Retry proposals");
      }
      await context.close();
    }

    // 6. Home: plain copy with lane title, lower bounds on KPI & project pill, fixture PNG
    {
      const findHandler = (r) => r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
      const { page, context } = await openPage({
        url: `${baseUrl}/?view=home`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: initScript(),
        routeHandlers: baseRoutes(findHandler),
      });
      const homeNote = page.getByTestId("home-ok-feed-incomplete");
      await homeNote.waitFor({ state: "visible", timeout: 20_000 });
      const text = await homeNote.textContent();
      assert.match(text ?? "", /Couldn't check proposals in Missing Lane/);
      assert.doesNotMatch(text ?? "", /missing-lane/);
      assert.match((await page.getByTestId("home-kpi-decide").textContent()) ?? "", /1\+/);
      const pill = page.getByTestId(`home-needs-count-${TEAM_ID}`);
      if (await pill.count() > 0) {
        assert.match((await pill.textContent()) ?? "", /1\+/);
      }

      await addFixtureBadge(page, "fixture · home incomplete");
      await page.screenshot({ path: join(PREVIEW_DIR, "home-incomplete-fixture.png"), fullPage: false });
      await context.close();
    }

    // 7. Classic PhoneCockpit (390px): Decide badge "—" when 0+incomplete, "1+" when 1+incomplete, tab reachable
    {
      let mode = "incomplete-empty";
      const findHandler = (r) => {
        if (mode === "incomplete-empty") return r.fulfill({ json: { ok: true, items: [], complete: false, skippedLanes: ["missing-lane"] } });
        return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
      };
      const { page, context } = await openPage({
        url: `${baseUrl}/?team=${TEAM_ID}`,
        contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
        initScript: initScript(`localStorage.setItem("vs.shell", "classic");`),
        routeHandlers: baseRoutes(findHandler),
      });
      const decideTab = page.getByTestId("phone-tab-decide");
      await decideTab.waitFor({ state: "visible", timeout: 20_000 });
      const badge = decideTab.getByTestId("phone-needs-you");
      await badge.waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await badge.textContent())?.trim(), "—");
      assert.equal(await badge.getAttribute("data-unknown"), "true");

      // Reload with 1 readable item + skipped lane -> "1+"
      mode = "incomplete-one";
      await page.reload({ waitUntil: "domcontentloaded" });
      const decideTabOne = page.getByTestId("phone-tab-decide");
      await decideTabOne.waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="phone-tab-decide"] [data-testid="phone-needs-you"]')?.textContent?.trim() === "1+",
        { timeout: 10_000 },
      );

      await addFixtureBadge(page, "fixture · phone 390px incomplete", { top: true });
      await page.screenshot({ path: join(PREVIEW_DIR, "phone-incomplete-fixture.png"), fullPage: false });
      await context.close();
    }

    // 8. M2: Phone Timeline (shell v2, 390px) keeps selected project subscribed on Map & Donut (direct open and Floor switch)
    {
      const PROMISE_FIXTURE = {
        id: "ui-complete",
        title: "UI is complete",
        detail: "Every screen is ready.",
        order: 1,
        updatedAt: "2026-12-25T13:00:00Z",
        groups: [{ id: "g1", title: "Core" }],
        parts: [{ id: "home", title: "Home", groupId: "g1", image: null, pieces: [{ id: "h1", text: "Overview", done: true }], ready: true, working: [] }],
      };
      const findHandler = (r) => r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
      const routes = baseRoutes(findHandler).map(([pat, fn]) =>
        pat === "**/__vibesquad/timeline-promises*"
          ? [pat, (r) => r.fulfill({ json: { ok: true, promises: [PROMISE_FIXTURE], workingUnavailable: false, gitStatus: null, lastUpdatedAt: NOW } })]
          : [pat, fn],
      );
      for (const phoneMode of ["map", "donut"]) {
        const { page, context } = await openPage({
          url: `${baseUrl}/?team=${TEAM_ID}`,
          contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
          initScript: initScript(`sessionStorage.setItem("vs.phone.shellTab", "Timeline"); localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY)}, ${JSON.stringify(phoneMode)}); localStorage.setItem("vs.timeline.promiseView.v2", ${JSON.stringify(phoneMode)});`),
          routeHandlers: routes,
        });
        await page.getByTestId("phone-timeline-panel").waitFor({ state: "visible", timeout: 20_000 });
        const pvNotice = page.getByTestId("pv-proposals-incomplete");
        await pvNotice.waitFor({ state: "visible", timeout: 20_000 });
        assert.match((await pvNotice.textContent()) ?? "", /Missing Lane/, `phone ${phoneMode} shows incomplete notice on direct open`);
        assert.equal((await page.getByTestId("pv-proposals-retry").textContent())?.trim(), "Retry proposals");
        await context.close();
      }
    }

    // 9. M (idea-4792): classic shell with no published AttentionSnapshot derives decideIncomplete and incompleteProjects from real proposal status
    {
      const TWO_TEAMS = {
        teams: [
          TEAMS_FIXTURE.teams[0],
          { id: "beta", name: "Beta Lab", color: "#4ac29a", lanes: [{ id: "core", name: "Core" }] },
        ],
      };
      let alphaMode = "incomplete-empty";
      let betaMode = "complete-empty";
      const findTwo = (r) => {
        const url = new URL(r.request().url());
        const tid = url.searchParams.get("teamId");
        if (tid === "alpha") {
          if (alphaMode === "error") return r.fulfill({ status: 409, json: { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" } });
          if (alphaMode === "incomplete-empty") return r.fulfill({ json: { ok: true, items: [], complete: false, skippedLanes: ["missing-lane"] } });
          if (alphaMode === "incomplete-one") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
          if (alphaMode === "complete-one") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: true } });
          return r.fulfill({ json: { ok: true, items: [], complete: true } });
        }
        if (betaMode === "error") return r.fulfill({ status: 409, json: { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" } });
        return r.fulfill({ json: { ok: true, items: [], complete: true } });
      };
      const classicRoutes = baseRoutes(findTwo).map(([pat, fn]) => {
        if (pat === "**/api/teams") return [pat, (r) => r.fulfill({ json: TWO_TEAMS })];
        if (pat === "**/__vibesquad/decisions*") return [pat, (r) => r.fulfill({ json: { ok: true, items: [], agentsOk: true, chatAsks: [], chatAsksOk: true, chatAsksUnreadable: 0 } })];
        return [pat, fn];
      });
      const { page, context } = await openPage({
        url: `${baseUrl}/?view=decisions`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.lastTeam", "alpha");`,
        routeHandlers: classicRoutes,
      });
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("boring-proposals-waiting-incomplete").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —", "classic Decide nav never shows 0 when incomplete");
      assert.equal((await page.getByTestId("boring-proposals-waiting-count").textContent())?.trim(), "—");
      const classicInc = page.getByTestId("boring-proposals-waiting-incomplete");
      assert.doesNotMatch((await classicInc.getAttribute("class")) ?? "", /boring-decision-section-meta/);
      const classicEmptyInc = page.getByTestId("boring-decision-empty-incomplete");
      assert.equal(await classicEmptyInc.count(), 1, "classic Decide renders empty-incomplete state");
      assert.equal((await classicEmptyInc.textContent())?.trim(), "No open decisions.");
      assert.doesNotMatch((await classicEmptyInc.textContent()) ?? "", /some proposals couldn't be checked/i);

      // Home in classic shell shows — on Decide card & header, Count unavailable on Alpha, NOT on Beta
      await page.getByRole("button", { name: /^Home$/i }).first().click();
      await page.waitForSelector("#home-decide", { timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —", "classic Home nav never shows 0 when incomplete");
      const homeDecideBadge = page.locator("#home-decide").locator("..").locator(".home-badge");
      assert.equal((await homeDecideBadge.textContent())?.trim(), "Count unavailable", "classic Home Decide chip says Count unavailable when incomplete");
      assert.equal((await homeDecideBadge.getAttribute("title"))?.trim(), "Count unavailable", "classic Home Decide chip title says Count unavailable when incomplete");
      assert.match(await page.locator("#home-decide").locator("../..").innerText(), /Count unavailable — some proposals couldn't be checked\./, "classic Home Decide body never says Nothing needs you when incomplete");
      assert.doesNotMatch(await page.locator("#home-decide").locator("../..").innerText(), /Nothing needs you/, "classic Home Decide body suppresses false reassurance when incomplete");
      const alphaHomeText = await page.locator(".home-project, .home-card, article, section").filter({ hasText: "Alpha Studio" }).last().innerText();
      assert.match(alphaHomeText, /Count unavailable/, "incomplete Squad card shows Count unavailable on classic Home");
      const betaHomeText = await page.locator(".home-project, .home-card, article, section").filter({ hasText: "Beta Lab" }).last().innerText();
      assert.doesNotMatch(betaHomeText, /Count unavailable/, "complete Squad card does NOT show Count unavailable on classic Home");

      // Switch project A (incomplete) -> B (complete) -> A (incomplete)
      await page.getByRole("button", { name: "Alpha Studio" }).first().click();
      await page.waitForTimeout(300);
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —");
      await page.getByRole("button", { name: /^Home$/i }).first().click();
      await page.waitForSelector("#home-decide", { timeout: 10_000 });
      await page.getByRole("button", { name: "Beta Lab" }).first().click();
      await page.waitForTimeout(300);
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —", "portfolio nav remains incomplete while Alpha is incomplete");
      await page.getByRole("button", { name: /^Home$/i }).first().click();
      await page.waitForSelector("#home-decide", { timeout: 10_000 });
      await page.getByRole("button", { name: "Alpha Studio" }).first().click();
      await page.waitForTimeout(300);
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —");

      // Error (stale/cached after error) never shows exact 0
      await page.getByRole("button", { name: /^Decide/i }).first().click();
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 10_000 });
      alphaMode = "error";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.getByTestId("boring-proposals-waiting-error").first().waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —", "error never shows exact 0 on Decide");

      // Recovery: incomplete/error -> complete (0 items) clears notice and shows confirmed 0
      alphaMode = "complete-empty";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.getByTestId("boring-proposals-waiting-error").first().waitFor({ state: "hidden", timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 0",
        { timeout: 10_000 },
      );
      await page.getByRole("button", { name: /^Home$/i }).first().click();
      await page.waitForSelector("#home-decide", { timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· 0", "confirmed complete zero shows 0");
      const zeroBadge = page.locator("#home-decide").locator("..").locator(".home-badge");
      assert.equal((await zeroBadge.textContent())?.trim(), "0", "confirmed complete zero shows 0 on Home");
      assert.equal((await zeroBadge.getAttribute("title"))?.trim(), "Open items", "confirmed complete zero keeps Open items title");
      assert.match(await page.locator("#home-decide").locator("../..").innerText(), /Nothing needs you/, "confirmed complete zero shows Nothing needs you on Home");

      // Partial with 1 fresh item shows 1+, recovery to complete-one clears notice and shows exact 1
      alphaMode = "incomplete-one";
      await page.getByRole("button", { name: /^Decide/i }).first().click();
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 10_000 });
      await page.getByTestId("boring-proposals-waiting-incomplete").waitFor({ state: "visible", timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 1+",
        { timeout: 10_000 },
      );
      alphaMode = "complete-one";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.getByTestId("boring-proposals-waiting-incomplete").waitFor({ state: "hidden", timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 1",
        { timeout: 10_000 },
      );

      // L1: stale cached row after error on classic shell excludes cached row from header, group, and Decide nav badge
      alphaMode = "error";
      await page.getByTestId("boring-proposals-waiting-refresh").click();
      await page.getByTestId("boring-proposals-waiting-error").first().waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-proposals-waiting-count").textContent())?.trim(), "—");
      assert.doesNotMatch((await page.getByTestId("boring-proposals-waiting-error").first().textContent()) ?? "", /Cannot resolve proposal lane/);
      assert.equal((await page.getByTestId("boring-proposals-waiting-group-count-alpha").textContent())?.trim(), "—");
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —");
      await context.close();
    }

    // 10. L4 (idea-4792): alpha incomplete while beta is still loading never shows exact 0, and transitions to 1+ when beta resolves
    {
      const TWO_TEAMS = {
        teams: [
          TEAMS_FIXTURE.teams[0],
          { id: "beta", name: "Beta Lab", color: "#4ac29a", lanes: [{ id: "core", name: "Core" }] },
        ],
      };
      const BETA_ITEM = {
        laneId: "core",
        authorizationState: "none",
        proposal: {
          id: "prop-beta-1",
          title: "Beta pending proposal",
          summary: "Still loading on Decide",
          status: "open",
          revision: 1,
          promise: { kind: "deliver", direction: "Beta check", spendingLimit: { maxUnits: 1 } },
        },
      };
      let releaseBeta;
      const betaGate = new Promise((resolve) => { releaseBeta = resolve; });
      const twoRoutes = baseRoutes(async (r) => {
        const url = new URL(r.request().url());
        const tid = url.searchParams.get("teamId");
        if (tid === "alpha") {
          return r.fulfill({ json: { ok: true, items: [], complete: false, skippedLanes: ["missing-lane"] } });
        }
        await betaGate;
        return r.fulfill({ json: { ok: true, items: [BETA_ITEM], complete: true } });
      }).map(([pat, fn]) => {
        if (pat === "**/api/teams") return [pat, (r) => r.fulfill({ json: TWO_TEAMS })];
        if (pat === "**/__vibesquad/proposals?*") return [pat, (r) => r.fulfill({ json: { ok: true, lane: "core", proposal: BETA_ITEM.proposal, authorizationState: "none" } })];
        if (pat === "**/__vibesquad/decisions*") return [pat, (r) => r.fulfill({ json: { ok: true, items: [], agentsOk: true, chatAsks: [], chatAsksOk: true, chatAsksUnreadable: 0 } })];
        return [pat, fn];
      });
      const { page, context } = await openPage({
        url: `${baseUrl}/?view=decisions`,
        contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
        initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "classic"); localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.lastTeam", "alpha");`,
        routeHandlers: twoRoutes,
      });
      await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 20_000 });
      // Wait briefly while alpha is incomplete and beta is still pending; Decide must never show exact 0.
      await page.waitForTimeout(300);
      assert.equal((await page.getByTestId("boring-decisions-nav-count").textContent())?.trim(), "· —");
      assert.equal(await page.getByTestId("decide-ask-gone-notice").count(), 0);
      releaseBeta();
      await page.waitForFunction(
        () => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 1+",
        { timeout: 10_000 },
      );
      await page.getByTestId("boring-proposals-waiting-incomplete").waitFor({ state: "visible", timeout: 10_000 });
      assert.equal((await page.getByTestId("boring-proposals-waiting-count").textContent())?.trim(), "1+");
      await context.close();
    }

    // 11. Addendum (Bug70/Hub91): Home chip AND message checked together across missing, stale, partial, and confirmed zero on desktop 1280px and phone 390px v2
    {
      const TWO_TEAMS = {
        teams: [
          TEAMS_FIXTURE.teams[0],
          { id: "beta", name: "Beta Lab", color: "#4ac29a", lanes: [{ id: "core", name: "Core" }] },
        ],
      };
      const makeModeHandler = (getAlpha, getBeta = () => "confirmed-zero") => (r) => {
        const url = new URL(r.request().url());
        const tid = url.searchParams.get("teamId");
        const m = tid === "alpha" ? getAlpha() : getBeta();
        if (m === "hang") return;
        if (m === "stale-error") return r.fulfill({ status: 409, json: { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" } });
        if (m === "partial") return r.fulfill({ json: { ok: true, items: [], complete: false, skippedLanes: ["missing-lane"] } });
        if (m === "partial-one") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: false, skippedLanes: ["missing-lane"] } });
        if (m === "complete-one") return r.fulfill({ json: { ok: true, items: [PENDING_ITEM], complete: true } });
        return r.fulfill({ json: { ok: true, items: [], complete: true } });
      };
      const withTwo = (findFn) => baseRoutes(findFn).map(([pat, fn]) => {
        if (pat === "**/api/teams") return [pat, (r) => r.fulfill({ json: TWO_TEAMS })];
        if (pat === "**/__vibesquad/decisions*") return [pat, (r) => r.fulfill({ json: { ok: true, items: [], agentsOk: true, chatAsks: [], chatAsksOk: true, chatAsksUnreadable: 0 } })];
        return [pat, fn];
      });
      const readDesktop = (page) => page.evaluate(() => {
        const badge = document.querySelector("#home-decide + .home-badge");
        return {
          chip: badge?.textContent?.replace(/\s+/g, " ").trim() ?? null,
          title: badge?.getAttribute("title") ?? null,
          msg: document.querySelector('section[aria-labelledby="home-decide"] .home-message')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        };
      });
      const readPhone = (page) => page.evaluate(() => ({
        num: document.querySelector('[data-testid="phone-home-kpi-decide"] .phone-home-kpi-num')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        label: document.querySelector('[data-testid="phone-home-kpi-decide"] .phone-home-kpi-label')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        chip: document.querySelector('[data-testid="phone-home-needs"] .mock-chip')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        msg: document.querySelector('[data-testid="phone-home-needs"] .phone-home-muted')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        cardTitle: document.querySelector('[data-testid="phone-home-needs"] .phone-home-card-title')?.textContent?.replace(/\s+/g, " ").trim() ?? null,
        projects: [...document.querySelectorAll('[data-testid="phone-home-project-needs"]')].map((el) => ({
          state: el.getAttribute("data-state"),
          text: el.textContent?.replace(/\s+/g, " ").trim() ?? null,
        })),
      }));
      const desktopInit = `localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.shell","classic"); localStorage.setItem("vs.skin","off"); localStorage.setItem("vs.lastTeam","alpha");`;
      const phoneInit = `localStorage.setItem("vs.vibePicked","1"); localStorage.setItem("vs.shell","v2"); localStorage.setItem("vs.skin","final-mock"); localStorage.setItem("vs.lastTeam","alpha"); sessionStorage.setItem("vs.phone.shellTab","Home");`;

      for (const state of ["unknown", "stale", "partial", "partial-one", "confirmed-zero", "no-fetcher", "loading-other-squad"]) {
        const isMissingLike = state === "unknown";
        const isClassicDirectZero = state === "no-fetcher";
        const isLoadingOther = state === "loading-other-squad";
        // Desktop 1280px
        {
          let alphaMode = isMissingLike ? "hang" : state === "stale" ? "complete-one" : (state === "partial" || isLoadingOther) ? "partial" : state === "partial-one" ? "partial-one" : "confirmed-zero";
          let proposalFindCalls = 0;
          const startUrl = isMissingLike || isClassicDirectZero ? `${baseUrl}/?view=home` : `${baseUrl}/?view=decisions`;
          const baseFind = makeModeHandler(() => alphaMode, () => (isMissingLike || isLoadingOther) ? "hang" : "confirmed-zero");
          const { page, context } = await openPage({
            url: startUrl,
            contextOptions: { viewport: { width: 1280, height: 720 }, colorScheme: "dark" },
            initScript: desktopInit,
            routeHandlers: withTwo((r) => {
              proposalFindCalls++;
              if (isClassicDirectZero) return r.fulfill({ json: { ok: true, items: [], complete: true } });
              return baseFind(r);
            }),
          });
          if (isMissingLike) {
            await page.waitForSelector("#home-decide", { timeout: 20_000 });
            await page.waitForTimeout(200);
          } else if (isClassicDirectZero) {
            await page.waitForSelector("#home-decide", { timeout: 20_000 });
            await page.waitForFunction(() => document.querySelector("#home-decide + .home-badge")?.textContent?.trim() === "0", { timeout: 10_000 });
            assert.ok(proposalFindCalls > 0, "classic Home now mounts the shared proposal fetcher");
          } else {
            await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 20_000 });
            if (state === "stale") {
              await page.waitForFunction(() => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 1", { timeout: 10_000 });
              alphaMode = "stale-error";
              await page.getByTestId("boring-proposals-waiting-refresh").click();
              await page.getByTestId("boring-proposals-waiting-error").first().waitFor({ state: "visible", timeout: 10_000 });
            } else if (state === "partial" || state === "partial-one") {
              await page.getByTestId("boring-proposals-waiting-incomplete").waitFor({ state: "visible", timeout: 10_000 });
            } else if (isLoadingOther) {
              // alpha answered complete:false while beta stays in flight; Promise.all hasn't settled yet
              await page.waitForTimeout(300);
            } else {
              await page.waitForFunction(() => document.querySelector('[data-testid="boring-decisions-nav-count"]')?.textContent?.trim() === "· 0", { timeout: 10_000 });
            }
            await page.getByRole("button", { name: /^Home$/i }).first().click();
            await page.waitForSelector("#home-decide", { timeout: 10_000 });
            await page.waitForTimeout(150);
          }
          const d = await readDesktop(page);
          if (state === "confirmed-zero" || isClassicDirectZero) {
            assert.equal(d.chip, "0", `desktop ${state} chip`);
            assert.equal(d.title, "Open items", `desktop ${state} title`);
            assert.equal(d.msg, "Nothing needs you", `desktop ${state} message`);
          } else if (state === "partial-one") {
            assert.equal(d.chip, "1+", `desktop ${state} chip`);
            assert.equal(d.title, "Open items", `desktop ${state} title`);
            assert.equal(d.msg, "1+ open — some proposals couldn't be checked.", `desktop ${state} message`);
            assert.doesNotMatch(d.msg ?? "", /Nothing needs you/, `desktop ${state} never says Nothing needs you`);
          } else {
            assert.equal(d.chip, "Count unavailable", `desktop ${state} chip`);
            assert.equal(d.title, "Count unavailable", `desktop ${state} title`);
            assert.equal(d.msg, "Count unavailable — some proposals couldn't be checked.", `desktop ${state} message`);
            assert.doesNotMatch(d.msg ?? "", /Nothing needs you/, `desktop ${state} never says Nothing needs you`);
            if (isLoadingOther) {
              assert.equal((await page.getByTestId("home-needs-count-alpha").textContent())?.trim(), "Count unavailable", "desktop loading-other-squad alpha card");
              assert.equal((await page.getByTestId("home-needs-count-beta").textContent())?.trim(), "Count unavailable", "desktop loading-other-squad beta card (never exact 0)");
            }
          }
          if (["unknown", "partial", "confirmed-zero", "no-fetcher", "loading-other-squad"].includes(state)) {
            await page.screenshot({ path: join(PREVIEW_DIR, `desktop-1280-${state}.png`), fullPage: false });
          }
          await context.close();
        }

        // Phone 390px (v2 shell, Home tab opened explicitly)
        {
          let alphaMode = (isMissingLike || isClassicDirectZero) ? "hang" : state === "stale" ? "complete-one" : (state === "partial" || isLoadingOther) ? "partial" : state === "partial-one" ? "partial-one" : "confirmed-zero";
          const baseFind = makeModeHandler(() => alphaMode, () => (isMissingLike || isLoadingOther) ? "hang" : "confirmed-zero");
          const { page, context } = await openPage({
            url: `${baseUrl}/?team=alpha`,
            contextOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: "dark" },
            initScript: phoneInit,
            routeHandlers: withTwo((r) => {
              if (state === "no-fetcher") return r.abort("failed");
              return baseFind(r);
            }),
          });
          if (state === "stale") {
            await page.locator("#shell-v2-phone-tab-needs").waitFor({ state: "visible", timeout: 20_000 });
            await page.locator("#shell-v2-phone-tab-needs").click();
            await page.getByTestId("boring-decision-desk").waitFor({ state: "visible", timeout: 15_000 });
            await page.waitForFunction(() => document.querySelector('[data-testid="boring-proposals-waiting-count"]')?.textContent?.trim() === "1", { timeout: 10_000 });
            alphaMode = "stale-error";
            await page.getByTestId("boring-proposals-waiting-refresh").click();
            await page.getByTestId("boring-proposals-waiting-error").first().waitFor({ state: "visible", timeout: 10_000 });
            await page.locator("#shell-v2-phone-tab-home").click();
          } else {
            await page.locator("#shell-v2-phone-tab-home").waitFor({ state: "visible", timeout: 20_000 });
            await page.locator("#shell-v2-phone-tab-home").click();
          }
          await page.getByTestId("phone-home").waitFor({ state: "visible", timeout: 10_000 });
          if (state === "confirmed-zero") {
            await page.waitForFunction(() => document.querySelector('[data-testid="phone-home-kpi-decide"] .phone-home-kpi-num')?.textContent?.trim() === "0", { timeout: 10_000 });
          } else if (state === "partial") {
            await page.waitForFunction(() => document.querySelector('[data-testid="phone-home-kpi-decide"] .phone-home-kpi-label')?.textContent?.trim() === "Count unavailable", { timeout: 10_000 });
          } else if (state === "partial-one") {
            await page.waitForFunction(() => document.querySelector('[data-testid="phone-home-kpi-decide"] .phone-home-kpi-num')?.textContent?.trim() === "1+", { timeout: 10_000 });
          } else {
            await page.waitForTimeout(250);
          }
          const p = await readPhone(page);
          if (state === "confirmed-zero") {
            assert.equal(p.num, "0", `phone ${state} KPI num`);
            assert.equal(p.label, "to decide", `phone ${state} KPI label`);
            assert.equal(p.chip, null, `phone ${state} head chip hidden`);
            assert.equal(p.msg, "Nothing needs you right now.", `phone ${state} message`);
            assert.ok(p.projects.length === 2 && p.projects.every((pr) => pr.text === "0 need you" && pr.state === "idle"), `phone ${state} projects: ${JSON.stringify(p.projects)}`);
          } else if (state === "partial-one") {
            assert.equal(p.num, "1+", `phone ${state} KPI num`);
            assert.equal(p.label, "to decide", `phone ${state} KPI label`);
            assert.equal(p.chip, "1+", `phone ${state} head chip`);
            assert.equal(p.cardTitle, "1+ items wait for your answer", `phone ${state} summary card`);
            assert.equal(p.projects.length, 2, `phone ${state} project count`);
            assert.equal(p.projects[0].text, "1+ need you", `phone ${state} alpha row`);
            assert.equal(p.projects[1].text, "0 need you", `phone ${state} beta row (confirmed complete)`);
          } else if (state === "partial") {
            assert.equal(p.num, "—", `phone ${state} KPI num`);
            assert.equal(p.label, "Count unavailable", `phone ${state} KPI label`);
            assert.equal(p.chip, "—", `phone ${state} head chip`);
            assert.equal(p.msg, "Count unavailable — some proposals couldn't be checked.", `phone ${state} message`);
            assert.doesNotMatch(p.msg ?? "", /Nothing needs you/, `phone ${state} never says Nothing needs you`);
            assert.equal(p.projects[0].text, "Count unavailable", `phone ${state} alpha row`);
            assert.equal(p.projects[0].state, "unknown", `phone ${state} alpha state`);
            assert.equal(p.projects[1].text, "0 need you", `phone ${state} beta row (confirmed complete)`);
          } else {
            assert.equal(p.num, "—", `phone ${state} KPI num`);
            assert.equal(p.label, "Count unavailable", `phone ${state} KPI label`);
            assert.equal(p.chip, "—", `phone ${state} head chip`);
            assert.equal(p.msg, "Count unavailable — some proposals couldn't be checked.", `phone ${state} message`);
            assert.doesNotMatch(p.msg ?? "", /Nothing needs you/, `phone ${state} never says Nothing needs you`);
            assert.ok(p.projects.length === 2 && p.projects.every((pr) => pr.text === "Count unavailable" && pr.state === "unknown"), `phone ${state} projects: ${JSON.stringify(p.projects)}`);
          }
          if (["unknown", "partial", "confirmed-zero", "no-fetcher", "loading-other-squad"].includes(state)) {
            await page.screenshot({ path: join(PREVIEW_DIR, `phone-390-${state}.png`), fullPage: false });
          }
          await context.close();
        }
      }
    }
  });
});
