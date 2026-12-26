// Regression tests for w26-holds-lows (M3 of w23-studio-lows, Solid301, Solid302, Solid370 L1).
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

import * as scheduler from "../server/studio-scheduler.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { cockpitTrack, isClosedWork, isLandedWork, parseSchedulerStatus, LANE_BLOCKED_CAP } from "../src/shellV2Logic.ts";
import { buildTimelineBoard } from "../src/timelineBoardLogic.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupFeatures } from "../src/featureGroups.ts";
import { buildCalmTimeline } from "../src/featureTimelineCalm.ts";
import * as timelineBoardLayout from "../src/timelineBoardLayout.ts";
import * as timelineBoardLogic from "../src/timelineBoardLogic.ts";

const root = path.resolve(import.meta.dirname, "..");
function loadTsx(relPath, dir) {
  const src = fs.readFileSync(path.join(root, relPath), "utf8");
  const base = path.basename(relPath, ".tsx");
  const code = transformSync(path.basename(relPath), src, { lang: "tsx", jsx: { runtime: "classic" } }).code
    .replace(/^import \{([^}]*)\} from "react";$/m, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = React;`)
    .replace(/^import "\.\/[^"]+\.css";$/gm, "")
    .replace(/^import \{([^}]*)\} from "\.\/timelineBoardLayout";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = __boardLayout;`)
    .replace(/^import \{([^}]*)\} from "\.\/timelineBoardLogic";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = __boardLogic;`)
    .replace(/^import \{([^}]*)\} from "\.\/[^"]+";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = new Proxy({}, { get: (_, k) => k === "useInboxCards" ? () => [] : k === "liveness" ? () => ({ known: true }) : k === "liveClaim" ? (_r, n) => ({ n, note: "" }) : k === "UnknownNote" ? (p) => React.createElement("span", null, p.text) : () => null });`)
    .replace(/^import type .*$/gm, "");
  const out = path.join(dir, `${base}.mjs`);
  fs.writeFileSync(
    out,
    `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` +
    `import * as __boardLayout from ${JSON.stringify(pathToFileURL(path.join(root, "src/timelineBoardLayout.ts")).href)};\n` +
    `import * as __boardLogic from ${JSON.stringify(pathToFileURL(path.join(root, "src/timelineBoardLogic.ts")).href)};\n` +
    code,
  );
  return import(pathToFileURL(out).href);
}

const NOW = Date.parse("2026-12-26T15:00:00.000Z");
const P = "vibesquad";

function mkTempDir(prefix) {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || path.join(os.tmpdir(), "vs-test-tmp");
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

const textOf = html => html.replace(/<[^>]+>/g, " ").replace(/&middot;/g, "·").replace(/&mdash;/g, "—").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();

test("M3 w23-studio-lows: closed/retired/superseded/cancelled/abandoned rows are never counted as landed", async (t) => {
  const home = mkTempDir("vs-holds-m3-home-");
  const repo = mkTempDir("vs-holds-m3-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  initGitRepo(repo);
  const opts = {
    homeDir: home,
    rootDir: repo,
    teamsConfig: { teams: [{ id: P, name: "VibeSquad", paths: [repo], lanes: [{ id: "solid", name: "Solid" }] }] },
    project: P,
    appendLog() {},
  };

  const wClosed = await scheduler.createWork({
    project: P, lane: "solid", kind: "deliver", nextAction: "Closed superseded work",
  }, opts);
  await scheduler.closeWork(wClosed.workId, { reason: "superseded" }, opts);

  const wMerged = await scheduler.createWork({
    project: P, lane: "solid", kind: "deliver", nextAction: "Real merged work",
  }, opts);
  await scheduler.retireWork(wMerged.workId, { outcome: "merged", verificationSha: "abc1234567" }, opts);

  assert.equal(isClosedWork(scheduler.getWork(wClosed.workId, opts)), true);
  assert.equal(isLandedWork(scheduler.getWork(wClosed.workId, opts)), false);
  assert.equal(isClosedWork(scheduler.getWork(wMerged.workId, opts)), false);
  assert.equal(isLandedWork(scheduler.getWork(wMerged.workId, opts)), true);

  for (const outcome of ["retired", "superseded", "cancelled", "abandoned"]) {
    assert.equal(isClosedWork({ retired: { outcome } }), true);
    assert.equal(isLandedWork({ state: "done", retired: { outcome } }), false);
  }
  assert.equal(isLandedWork({ state: "done" }), true, "plain legacy done row without non-landed retired outcome still counts");
  assert.equal(isLandedWork({ state: "active", publish: { state: "published" } }), true);

  const rawStatus = scheduler.schedulerStatus(opts);
  const status = parseSchedulerStatus(rawStatus);
  const views = [{ team: { id: P, name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }] }, lanes: [{ lane: { id: "solid", name: "Solid" }, members: [] }], members: [] }];

  // cockpitTrack: only the merged row counts in done; closed row has slot.state === "closed"
  const track = cockpitTrack(status, P, []);
  assert.equal(track.done, 1);
  assert.equal(track.slots.find(s => s.state !== "proposed" && s.work.workId === wClosed.workId)?.state, "closed");
  assert.equal(track.slots.find(s => s.state !== "proposed" && s.work.workId === wMerged.workId)?.state, "landed");

  // Board: closed row is neither in recentlyFinished nor in coming
  const board = buildTimelineBoard({ status, projectId: P, pending: [], views });
  const solid = board.lanes.find(l => l.laneId === "solid");
  assert.equal(solid.recentlyFinished.some(f => f.workId === wClosed.workId), false);
  assert.equal(solid.recentlyFinished.some(f => f.workId === wMerged.workId), true);
  assert.equal(solid.coming.some(c => c.workId === wClosed.workId), false);

  // Feature timeline: counts.done is 1 (not 2)
  const tl = buildFeatureTimeline({ status, projectId: P, pending: [], views, now: NOW });
  assert.equal(tl.counts.done, 1);

  // Timing / Groups / Calm: only the merged row is in finishedRows
  const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW });
  assert.equal(timing.finishedRows.some(r => r.key === `work:${wClosed.workId}`), false);
  assert.equal(timing.finishedRows.some(r => r.key === `work:${wMerged.workId}`), true);
  const groups = groupFeatures(timing, { status, projectId: P, views });
  const calm = buildCalmTimeline(groups, k => timing.rows[k]);
  assert.equal(calm.live.some(g => g.pieces.some(p => p.key.includes(wClosed.workId))), false);

  // Only-closed project reports counts.done === null ("not tracked"), never 1
  const onlyClosedStatus = { ...status, work: status.work.filter(w => w.workId === wClosed.workId) };
  assert.equal(cockpitTrack(onlyClosedStatus, P, []).done, 0);
  assert.equal(buildFeatureTimeline({ status: onlyClosedStatus, projectId: P, pending: [], views, now: NOW }).counts.done, null);
  const onlyClosedBoard = buildTimelineBoard({ status: onlyClosedStatus, projectId: P, pending: [], views });
  assert.equal(onlyClosedBoard.lanes.flatMap(l => l.recentlyFinished).length, 0);
  assert.equal(onlyClosedBoard.lanes.flatMap(l => l.coming).length, 0);
});

test("Solid370 L1: waitingOverflow non-empty sets timeline.laneBlockedCap === LANE_BLOCKED_CAP", () => {
  const holds = Array.from({ length: LANE_BLOCKED_CAP + 3 }, (_, i) => ({
    id: `h-${i + 1}`, goal: `Hold goal ${i + 1}`, reason: "",
  }));
  const status = parseSchedulerStatus({
    projects: { [P]: { project: P } },
    work: [],
    laneBlocked: { [`${P}/solid`]: holds },
    laneBlockedTotal: { [`${P}/solid`]: holds.length },
  });
  const views = [{ team: { id: P, name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }] }, lanes: [{ lane: { id: "solid", name: "Solid" }, members: [] }], members: [] }];
  const timeline = buildFeatureTimeline({ status, projectId: P, pending: [], views, now: NOW });
  assert.deepEqual(timeline.waitingOverflow, [{ laneId: "solid", name: "Solid", count: 3 }]);
  assert.equal(timeline.laneBlockedCap, LANE_BLOCKED_CAP);
});

test("listLaneBlocked and GET /__vibesquad/scheduler/lane-blocked return full deduplicated list (real before holds)", async (t) => {
  const home = mkTempDir("vs-lane-blocked-home-");
  const repo = mkTempDir("vs-lane-blocked-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  initGitRepo(repo);
  const solidDir = path.join(repo, "docs", "lanes", "solid");
  fs.mkdirSync(solidDir, { recursive: true });
  const units = [
    ...Array.from({ length: 14 }, (_, i) => ({ id: `hold-${i + 1}`, goal: `Hold ${i + 1}`, status: "blocked", feature: "Saved ideas" })),
    { id: "real-1", goal: "Broken build", status: "blocked", reason: "BUILD_FAILED: exit 1" },
    { id: "hold-1", goal: "Duplicate hold 1", status: "blocked" },
    { id: "done-1", goal: "Already done", status: "done" },
  ];
  fs.writeFileSync(path.join(solidDir, "TASKS.json"), JSON.stringify({ laneId: "solid", units }));
  fs.writeFileSync(path.join(home, "teams.json"), JSON.stringify({
    teams: [
      { id: P, name: "VibeSquad", paths: [repo], lanes: [{ id: "solid", name: "Solid" }] },
      { id: "other", name: "Other", paths: [repo], lanes: [{ id: "l1", name: "L1" }] },
    ],
  }));
  fs.writeFileSync(path.join(home, "local-token"), getLocalToken() + "\n", { mode: 0o600 });

  const full = scheduler.listLaneBlocked({ homeDir: home, rootDir: repo, project: P, lane: "solid" });
  assert.equal(full.total, 15);
  assert.equal(full.units.length, 15, "returns all 15 blocked units, not capped at 10");
  assert.equal(full.units[0].id, "real-1", "real blocked sorted ahead of holds");

  const api = createVibesquadMiddleware(repo, {
    homeDir: home,
    backend: { listAgents: async () => [], hookHost: async () => true },
    verifyAgent: async ({ id }) => ({ id, team: "other", lane: "l1", role: "lead" }),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;

  const okRes = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/lane-blocked?project=${P}&lane=solid`, {
    headers: { "x-vibesquad-token": getLocalToken() },
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.total, 15);
  assert.equal(okBody.units.length, 15);
  assert.equal(okBody.units[0].id, "real-1");

  const badRes = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/lane-blocked?project=${P}`, {
    headers: { "x-vibesquad-token": getLocalToken() },
  });
  assert.equal(badRes.status, 400);
});

test("UI copy & controls: no 'Ask the Lead' dead end, full list button renders, idle lanes hidden stays intact, pane-only short rule, capped idle list CSS", async (t) => {
  const ssrDir = mkTempDir("vs-holds-ssr-");
  t.after(() => fs.rmSync(ssrDir, { recursive: true, force: true }));
  const { FeatureTimelineView } = await loadTsx("src/FeatureTimelineView.tsx", ssrDir);
  const { TimelineBoardView } = await loadTsx("src/TimelineBoardView.tsx", ssrDir);

  // FeatureTimelineView: hold overflow shows expandable button, never 'Ask the Lead'
  const fxHtml = renderToStaticMarkup(createElement(FeatureTimelineView, {
    timeline: {
      known: true,
      shown: [],
      quiet: [
        {
          key: "unit:h1", name: "Solid on hold", nameSource: "unit", state: "idle",
          next: null, reason: "Waiting on 0.5", reasonCode: null, ask: null, tool: null,
          agentIds: [], laneIds: ["solid"], dismissAgent: null, errors: [], onlyErrors: false, stopped: false, hold: true,
        },
        {
          key: "err:1", name: "Flaky step", nameSource: "work", state: "errored",
          next: null, reason: "BUILD_FAILED", reasonCode: "BUILD_FAILED", ask: null, tool: null,
          agentIds: [], laneIds: ["solid"], dismissAgent: null, errors: [], onlyErrors: false, stopped: false,
        },
      ],
      coming: [],
      approved: [],
      counts: { now: 0, needsYou: 0, coming: 0, done: null },
      doneWindow: "test",
      waitingTotal: 14,
      waitingOverflow: [{ laneId: "solid", name: "Solid", count: 4 }],
      laneBlockedCap: LANE_BLOCKED_CAP,
    },
    projectId: P,
    live: true,
    gateNote: "",
    selectedKey: "unit:h1",
    onSelect: () => {},
    onAsk: () => {},
    laneName: id => id,
  }));
  const fxText = textOf(fxHtml);
  assert.doesNotMatch(fxText, /Ask the Lead/i);
  assert.doesNotMatch(fxText, /no action needed from you yet/i);
  assert.match(fxText, /1 failed · handled by the Lead/);
  assert.match(fxHtml, /data-testid="fx-hold-show-all"/);
  assert.match(fxText, /Show full list \(5\)/);

  // TimelineBoardView: idle lanes hidden text intact and overflow offers Show all button, never 'Ask the Lead'
  const holds = Array.from({ length: 10 }, (_, i) => ({
    key: `blocked:solid:h${i}`, bucket: "blocked", source: "laneBlocked", lane: "solid",
    title: "Solid on hold", fullGoal: `Goal ${i}`, state: "waiting", hold: true,
    reason: "Solid on hold", reasonRecorded: true, waitsOn: "other",
  }));
  const boardHtml = renderToStaticMarkup(createElement(TimelineBoardView, {
    board: {
      lanes: [
        { laneId: "active", name: "Active", inRoster: true, hidden: false, active: [{ key: "agent:a1", bucket: "active", source: "agent", lane: "active", title: "Run", role: "building", agentId: "a1" }], blocked: [], coming: [], recentlyFinished: [], blockedMore: 0, waitingCount: 0, quiet: false },
        { laneId: "solid", name: "Solid", inRoster: true, hidden: false, active: [], blocked: holds, coming: [], recentlyFinished: [], blockedMore: 0, holdsMore: 4, waitingCount: 14, quiet: true },
      ],
      totals: { active: 1, blocked: 0, coming: 0 },
      agents: { total: 1, building: 1, review: 0, working: 0, visibleLanes: 1, hiddenLanes: 0 },
      agentRoles: { a1: "building" },
    },
    projectName: "VibeSquad",
    projectId: P,
    now: NOW,
    filter: null,
    onFilter: () => {},
    selectedKey: null,
    onSelect: () => {},
    quietOpen: true,
    onQuietToggle: () => {},
    feed: {
      scheduler: { loadedAt: NOW, failed: false, loading: false },
      proposals: { loadedAt: NOW, failed: false },
    },
    onRetry: () => {},
    onAsk: () => {},
    onClose: () => {},
  }));
  const boardText = textOf(boardHtml);
  assert.match(boardText, /1 idle lane hidden/);
  assert.doesNotMatch(boardText, /Ask the Lead/i);

  // Verify Board CSS caps & scrolls .tb-quiet-list always (not only [data-narrow]) so 700 px height keeps active lanes legible.
  const boardCss = fs.readFileSync(path.join(root, "src/timelineBoardView.css"), "utf8");
  const quietRule = boardCss.match(/\.tb-quiet-list\s*\{([^}]+)\}/);
  assert.ok(quietRule, ".tb-quiet-list rule exists");
  assert.match(quietRule[1], /max-height:/);
  assert.match(quietRule[1], /overflow-y:\s*auto/);
  assert.doesNotMatch(boardCss, /\.tb-quiet-list\[data-narrow\]/);

  // Verify shortPane checks pane height only (never window.innerHeight).
  const fxSrc = fs.readFileSync(path.join(root, "src/FeatureTimelineView.tsx"), "utf8");
  assert.doesNotMatch(fxSrc, /innerHeight\s*<=\s*820/);
  assert.match(fxSrc, /setShortPane\(h > 0 && h < 560\)/);
  assert.doesNotMatch(fxSrc, /row\.state === "needs-owner" \|\| !!row\.ask/);

  // Verify unused imports from helper check stay referenced cleanly.
  assert.equal(typeof timelineBoardLayout.waitingGroups, "function");
  assert.equal(typeof timelineBoardLogic.isBlockedUnitHold, "function");
});
