// Regression tests for idea-3156 (laneBlocked holds across server + Board + Feature list + Gantt)
// and idea-3420 src half (CODE: free text parsing in timelineBoardLogic + SchedulerWork.retired.reasonCode).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { schedulerStatus, createWork, retireWork, LANE_BLOCKED_CAP as SERVER_LANE_BLOCKED_CAP } from "../server/studio-scheduler.mjs";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { buildTimelineBoard, codeReason, LANE_BLOCKED_CAP as CLIENT_LANE_BLOCKED_CAP, NO_REASON_RECORDED, waitingLabel } from "../src/timelineBoardLogic.ts";
import { countNotes, itemContext, laneUrgency, layoutBoard, sortBlocked, waitingGroups } from "../src/timelineBoardLayout.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupFeatures, groupCategory, groupStatusLine } from "../src/featureGroups.ts";
import { buildCalmTimeline } from "../src/featureTimelineCalm.ts";
import { buildFeatureDetailModel } from "../src/featureDetailLogic.ts";

const NOW = Date.parse("2026-12-26T10:00:00.000Z");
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

function makeSolidFixture() {
  const holds = Array.from({ length: 14 }, (_, i) => ({
    id: `hold-${String(i + 1).padStart(2, "0")}`,
    goal: i === 0
      ? "HELD until 0.5 publishes. Approved by Hub74; scope and conditions in briefs/U3741.md (follow all of them and keep it clean)"
      : `After batch-${i + 1} lands: follow-up item ${i + 1}`,
    status: "blocked",
    feature: "Work through the saved ideas",
  }));
  const realFail = {
    id: "real-fail-01",
    goal: "Check merge gate on batch 10",
    status: "blocked",
    reason: "OPEN_FINDINGS: review left 2 majors to fix",
    feature: "Work through the saved ideas",
  };
  const noise = [
    { id: "parked-1", goal: "Parked item", status: "parked" },
    { id: "sup-1", goal: "Superseded item", status: "superseded" },
    { id: "drop-1", goal: "Dropped item", status: "dropped" },
    { id: "cancel-1", goal: "Cancelled item", status: "cancelled" },
    { id: "todo-1", goal: "Next todo item", status: "todo", feature: "Active work" },
  ];
  return [...holds, realFail, ...noise];
}

function makeView() {
  return {
    team: { id: P, name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }, { id: "active-lane", name: "Active lane" }] },
    lanes: [
      { lane: { id: "solid", name: "Solid" }, members: [] },
      {
        lane: { id: "active-lane", name: "Active lane" },
        members: [{
          kind: "worker",
          agentType: "implement",
          agent: {
            id: "ag-run-1",
            title: "Build live feature",
            status: "running",
            createdAt: "2026-12-26T09:30:00.000Z",
            updatedAt: "2026-12-26T09:59:00.000Z",
            activeTurn: { startedAt: "2026-12-26T09:55:00.000Z" },
            labels: { role: "worker", profile: "Implement", feature: "Live feature", lane: "active-lane" },
          },
        }],
      },
    ],
    members: [],
  };
}

test("idea-3420: codeReason parses 'CODE: free text', bare CODE, explicit reasonCode, and plain text", () => {
  const withText = codeReason("PROMISE_UNAUTHORIZED: authorize Promise proposal:p1 on the Desk, then reset");
  assert.equal(withText.reasonCode, "PROMISE_UNAUTHORIZED");
  assert.match(withText.reason, /^PROMISE_UNAUTHORIZED · /);
  assert.match(withText.reason, /no owner authorization/i);
  assert.match(withText.reason, /authorize Promise proposal:p1 on the Desk, then reset/);

  const bare = codeReason("STALE_BRANCH");
  assert.equal(bare.reasonCode, "STALE_BRANCH");
  assert.match(bare.reason, /^STALE_BRANCH · /);

  const explicit = codeReason("custom note after retire", "OPEN_FINDINGS");
  assert.equal(explicit.reasonCode, "OPEN_FINDINGS");
  assert.match(explicit.reason, /review left open findings/i);
  assert.match(explicit.reason, /custom note after retire/);

  const plain = codeReason("disk full");
  assert.equal(plain.reasonCode, undefined);
  assert.equal(plain.reason, "disk full");
});

test("idea-3156 + idea-3420 end-to-end: server emits laneBlocked (real-first, cap 10) and all 3 views treat holds as waiting", async (t) => {
  const home = mkTempDir("vs-w26-holds-home-");
  const repo = mkTempDir("vs-w26-holds-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  initGitRepo(repo);

  const solidDir = path.join(repo, "docs", "lanes", "solid");
  fs.mkdirSync(solidDir, { recursive: true });
  fs.writeFileSync(path.join(solidDir, "TASKS.json"), JSON.stringify({
    laneId: "solid",
    updatedAt: "2026-12-26T09:50:00.000Z",
    units: makeSolidFixture(),
  }));

  const teamsConfig = {
    teams: [{
      id: P,
      name: "VibeSquad",
      paths: [repo],
      lanes: [{ id: "solid", name: "Solid" }, { id: "active-lane", name: "Active lane" }],
    }],
  };
  const opts = { homeDir: home, rootDir: repo, teamsConfig, project: P };

  const wRun = await createWork({ project: P, lane: "active-lane", kind: "deliver", nextAction: "Live feature" }, opts);
  const wRet = await createWork({ project: P, lane: "solid", kind: "deliver", nextAction: "Retired wave unit" }, opts);
  await retireWork(wRet.workId, {
    outcome: "needs-owner",
    reason: "PROMISE_UNAUTHORIZED: authorize Promise proposal:p1 on the Desk, then reset",
  }, opts);

  const rawStatus = schedulerStatus(opts);
  // 1. Server emit assertions
  assert.ok(rawStatus.laneBlocked, "server emits laneBlocked");
  assert.equal(rawStatus.laneBlockedTotal?.[`${P}/solid`], 15, "14 holds + 1 real failure = 15 (excludes parked/superseded/dropped/cancelled/todo)");
  const emitted = rawStatus.laneBlocked[`${P}/solid`];
  assert.equal(emitted.length, 10, "capped at 10 per lane");
  assert.equal(emitted[0].id, "real-fail-01", "real blocked unit is sorted before holds");
  assert.equal(emitted[0].reason, "OPEN_FINDINGS: review left 2 majors to fix");
  assert.equal(emitted[1].reason, null, "hold emits null reason");
  assert.equal("needsOwner" in emitted[1], false, "needsOwner omitted unless true");

  const status = parseSchedulerStatus(rawStatus);
  assert.ok(status);
  const views = [makeView()];

  // 2. Board view model
  const board = buildTimelineBoard({ status, projectId: P, pending: [], views });
  const solidLane = board.lanes.find((l) => l.laneId === "solid");
  assert.ok(solidLane);
  const realItem = solidLane.blocked.find((i) => i.key.endsWith(":real-fail-01"));
  assert.ok(realItem && !realItem.hold, "real failure stays a normal blocked item");
  assert.equal(realItem.reasonCode, "OPEN_FINDINGS");
  assert.match(realItem.reason, /review left 2 majors to fix/);

  const holdItems = solidLane.blocked.filter((i) => i.source === "laneBlocked" && i.hold);
  assert.equal(holdItems.length, 9, "9 listed holds");
  for (const h of holdItems) {
    assert.equal(h.state, "waiting");
    assert.equal(h.waitsOn, "other");
    assert.equal(h.reasonRecorded, true);
    assert.notEqual(h.reason, NO_REASON_RECORDED);
    assert.ok(h.reason.length > 0 && h.reason.length <= 110);
  }
  assert.equal(solidLane.blockedMore, 0, "overflow past 10 with holds present goes to holdsMore, not blockedMore");
  assert.equal(solidLane.holdsMore, 5, "15 total - 10 listed = 5 more on hold");
  // Only real-fail-01 + retired wave unit count as blocked (2 total, never 15 or 16)
  assert.equal(board.totals.blocked, 2);
  const notes = countNotes(board);
  assert.equal(notes.needYou, 0, "holds and retired needs-owner work do not raise needYou");
  assert.equal(notes.waiting, 14, "9 listed holds + 5 overflow holds");

  const retiredCard = solidLane.blocked.find((i) => i.workId === wRet.workId);
  assert.ok(retiredCard);
  assert.equal(retiredCard.reasonCode, "PROMISE_UNAUTHORIZED");
  assert.match(retiredCard.reason, /no owner authorization/i);
  assert.match(retiredCard.reason, /authorize Promise proposal:p1 on the Desk, then reset/);
  assert.equal(retiredCard.stopped, true);

  // Board ordering: active lane beats holds; inside solid, real failure beats holds
  const activeLane = board.lanes.find((l) => l.laneId === "active-lane");
  assert.ok(laneUrgency(activeLane) < laneUrgency(solidLane));
  const holdOnlyLane = { ...solidLane, active: [], coming: [], blocked: holdItems, blockedMore: 0, holdsMore: 5, waitingCount: 14, quiet: true };
  assert.equal(laneUrgency(holdOnlyLane), 5, "holds-only lane stays quiet in the idle fold, never blocks active or real errors");
  assert.equal(layoutBoard({ ...board, lanes: [holdOnlyLane] }, "blocked").lanes.length, 0, "holds-only lane is excluded by Blocked filter");
  const sorted = sortBlocked(solidLane.blocked);
  assert.ok(sorted.indexOf(realItem) < sorted.indexOf(holdItems[0]), "real failure sorts ahead of holds");

  // 3. Feature list view model
  const timeline = buildFeatureTimeline({ status, projectId: P, pending: [], views, now: NOW });
  assert.ok(Array.isArray(timeline.waitingOverflow) && timeline.waitingOverflow.length > 0, "waitingOverflow is populated when holds exceed cap");
  assert.equal(timeline.laneBlockedCap, CLIENT_LANE_BLOCKED_CAP, "Solid370 L1: laneBlockedCap matches LANE_BLOCKED_CAP when waitingOverflow is non-empty");
  assert.equal(timeline.counts.needsYou, 0, "holds never raise needsYou count");
  assert.equal(timeline.shown.some((r) => r.key.includes("hold-")), false, "holds never appear in shown");
  assert.equal(timeline.shown[0].state, "running", "running work stays first in shown");
  assert.equal(timeline.shown.some((r) => r.state === "running" && r.key === `work:${wRun.workId}` || r.name === "Live feature"), true);
  const quietHolds = timeline.quiet.filter((r) => r.key.startsWith("unit:hold-"));
  assert.equal(quietHolds.length, 9);
  for (const h of quietHolds) {
    assert.equal(h.state, "idle");
    assert.equal(h.hold, true);
    assert.equal(h.stopped, false);
    assert.equal(h.ask, null);
    assert.notEqual(h.reason, NO_REASON_RECORDED);
    assert.ok(h.reason.length > 0);
  }
  const failRow = timeline.quiet.find((r) => r.key === "unit:real-fail-01");
  assert.ok(failRow && failRow.state === "errored" && failRow.reasonCode === "OPEN_FINDINGS");

  // 4. Gantt + Calm view model
  const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW });
  for (const h of quietHolds) {
    assert.equal(timing.rows[h.key].frozenMs, null, "holds are never frozen");
  }
  assert.equal(timing.gaps.some((g) => g.refId?.startsWith("unit:hold-")), false, "holds never generate errored gaps");
  const groups = groupFeatures(timing, { status, projectId: P, views });
  const savedIdeas = groups.groups.find((g) => g.title.toLowerCase().includes("saved ideas"));
  assert.ok(savedIdeas);
  const frozenPieces = savedIdeas.pieces.filter((p) => p.state === "frozen");
  assert.equal(frozenPieces.length, 1, "only real-fail-01 is frozen; all 14 holds (including overflow 11-14) stay idle");
  assert.equal(frozenPieces[0].key.includes("real-fail-01"), true);
  assert.equal(savedIdeas.pieces.filter((p) => p.state === "idle").length, 14);
  assert.equal(groups.counts.waiting, 0, "holds do not raise waiting-on-you count");
  assert.equal(groupCategory(groups.groups[0]), "moving", "running feature stays above frozen/holds");

  const calm = buildCalmTimeline(groups, (key) => timing.rows[key]);
  assert.equal(calm.counts.waiting, 0);
  assert.equal(calm.counts.frozen, 2, "only real-fail-01 + retired wave unit count as frozen (never 14 holds)");
});

test("holds fix pass: feature titles emitted, duplicate ids deduped, no raw goal titles, hold-only lanes stay quiet, counts match laneBlockedTotal", async (t) => {
  const home = mkTempDir("vs-w26-holds-fix-home-");
  const repo = mkTempDir("vs-w26-holds-fix-repo-");
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  initGitRepo(repo);

  const mkUnits = (dirName, units) => {
    const dir = path.join(repo, "docs", "lanes", dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "TASKS.json"), JSON.stringify({ laneId: dirName, updatedAt: "2026-12-26T09:50:00.000Z", units }));
  };
  mkUnits("art-direction", [
    { id: "dup-1", goal: "Duplicate hold entry one", status: "blocked" },
    { id: "dup-1", goal: "Duplicate hold entry one", status: "blocked" },
    { id: "idea-no-feat", goal: "idea-2704: raw dev note landed 8f73f095 (do not show as title)", status: "blocked" },
  ]);
  const longGoal = "HELD until 0.5 publishes. Approved by Hub74; scope and conditions in scratch solid-briefs/U3741.md (follow all of them carefully before starting any edits on the branch).";
  const hugeGoal = Array.from({ length: 160 }, (_, i) => `word${i}`).join(" ");
  mkUnits("solid", [
    { id: "s-feat-1", goal: longGoal, status: "blocked", feature: "Work through the saved ideas" },
    { id: "s-feat-2", goal: hugeGoal, status: "blocked", feature: "Work through the saved ideas" },
  ]);

  const teamsConfig = {
    teams: [{
      id: P,
      name: "VibeSquad",
      paths: [repo],
      lanes: [
        { id: "art-direction", name: "Art direction" },
        { id: "solid", name: "Solid" },
      ],
    }],
  };
  const opts = { homeDir: home, rootDir: repo, teamsConfig, project: P };
  const rawStatus = schedulerStatus(opts);

  // Server emits feature and deduplicates duplicate blocked unit ids.
  assert.equal(rawStatus.laneBlockedTotal?.[`${P}/art-direction`], 2, "duplicate dup-1 counted once");
  assert.equal(rawStatus.laneBlocked?.[`${P}/art-direction`]?.length, 2);
  assert.equal(rawStatus.laneBlocked?.[`${P}/solid`]?.[0]?.feature, "Work through the saved ideas");
  assert.equal(rawStatus.laneBlocked?.[`${P}/solid`]?.[0]?.goal, longGoal, "goals >100 chars are not truncated mid-word at GOAL_MAX");
  const clippedGoal = rawStatus.laneBlocked?.[`${P}/solid`]?.[1]?.goal ?? "";
  assert.ok(clippedGoal.length <= 1000 && clippedGoal.endsWith("…"), "huge goal clipped within BLOCKED_GOAL_MAX with ellipsis");
  assert.match(clippedGoal, /\bword\d+…$/, "huge goal clips on a word boundary, never mid-word");

  const status = parseSchedulerStatus(rawStatus);
  assert.equal(status.laneBlocked?.[`${P}/solid`]?.[0]?.feature, "Work through the saved ideas");

  const views = [{
    team: { id: P, name: "VibeSquad", lanes: [{ id: "art-direction", name: "Art direction" }, { id: "solid", name: "Solid" }] },
    lanes: [
      { lane: { id: "art-direction", name: "Art direction" }, members: [] },
      {
        lane: { id: "solid", name: "Solid" },
        members: [{
          kind: "worker", agentType: "implement",
          agent: { id: "ag-s1", title: "Live work", status: "running", createdAt: "2026-12-26T09:30:00.000Z", activeTurn: { startedAt: "2026-12-26T09:55:00.000Z" }, labels: { role: "worker", profile: "Implement", lane: "solid" } },
        }],
      },
    ],
    members: [],
  }];

  const board = buildTimelineBoard({ status, projectId: P, pending: [], views });
  const artLane = board.lanes.find(l => l.laneId === "art-direction");
  const solidLane = board.lanes.find(l => l.laneId === "solid");
  assert.equal(artLane.quiet, true, "hold-only lane stays in idle/quiet fold, not full board row");
  assert.equal(artLane.waitingCount, 2);
  assert.equal(solidLane.quiet, false);
  assert.equal(solidLane.waitingCount, 2);

  // No raw goal text in board item title; full goal preserved in fullGoal for details only.
  for (const h of solidLane.blocked.filter(i => i.hold)) {
    assert.equal(h.title, "Work through the saved ideas");
    assert.ok(!/Hub74|briefs\/U3741/.test(h.title));
    assert.ok(h.fullGoal && h.fullGoal.length > 0);
  }
  for (const h of artLane.blocked.filter(i => i.hold)) {
    assert.equal(h.title, "Art direction on hold");
    assert.ok(!/idea-2704|8f73f095|Duplicate hold/.test(h.title));
  }

  // waitingGroups adds up to lane.waitingCount and groups same feature title into one row with count.
  const solidGroups = waitingGroups(solidLane);
  assert.equal(solidGroups.groups.length, 1);
  assert.equal(solidGroups.groups[0].label, "Work through the saved ideas");
  assert.equal(solidGroups.groups[0].count, 2);
  assert.equal(solidGroups.groups.reduce((s, g) => s + g.count, 0) + solidGroups.more, solidLane.waitingCount);

  const notes = countNotes(board);
  assert.equal(notes.waiting, 4, "header waiting count = sum of lane.waitingCount across visible + quiet lanes");

  // Layout keeps hold-only lane in quiet fold.
  const lay = layoutBoard(board, null);
  assert.deepEqual(lay.lanes.map(l => l.laneId), ["solid"]);
  assert.deepEqual(lay.quiet.map(l => l.laneId), ["art-direction"]);

  // Feature list quiet rows: no raw goal text, no "Unnamed work".
  const tl = buildFeatureTimeline({ status, projectId: P, pending: [], views, now: NOW });
  for (const r of tl.quiet.filter(x => x.hold)) {
    assert.notEqual(r.name, "Unnamed work");
    assert.ok(!/idea-2704|8f73f095|Hub74|briefs\/U3741|raw dev note/.test(r.name), `raw goal leaked into name: ${r.name}`);
  }

  // Calm "other jobs": no raw goal text, no "Unnamed work", grouped by lane for unfeatured holds.
  const timing = buildFeatureTimelineTiming({ status, projectId: P, pending: [], views, now: NOW });
  const groups = groupFeatures(timing, { status, projectId: P, views });
  const calm = buildCalmTimeline(groups, k => timing.rows[k]);
  for (const g of calm.unmatched) {
    assert.notEqual(g.displayTitle, "Unnamed work");
    assert.ok(!/idea-2704|8f73f095|Duplicate hold/.test(g.displayTitle), `raw goal leaked into calm unmatched: ${g.displayTitle}`);
  }
});

test("featureDetailLogic: retired.reason with 'CODE: text' decodes the code like the board", () => {
  const mkDetail = (reason) => {
    const work = {
      workId: "w-ret-code-text",
      project: P,
      lane: "solid",
      state: "parked",
      parkedAt: "2026-12-26T09:50:00.000Z",
      retired: {
        outcome: "needs-owner",
        reason,
        ts: "2026-12-26T09:50:00.000Z",
      },
    };
    return buildFeatureDetailModel({
      featureKey: `work:${work.workId}`,
      status: { projects: {}, work: [work] },
      projectId: P,
      pending: [],
      view: { team: { id: P, name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }] }, lanes: [{ lane: { id: "solid", name: "Solid" }, members: [] }], members: [] },
      now: NOW,
      live: true,
    });
  };
  const known = mkDetail("PROMISE_UNAUTHORIZED: authorize Promise proposal:p1 on the Desk, then reset");
  assert.ok(known.found, "detail found");
  const knownText = known.events.map(e => e.text).join(" | ");
  assert.match(knownText, /Stopped: Its plan was not approved yet/);

  const custom = mkDetail("CUSTOM_GATE: waiting for linux runner");
  assert.ok(custom.found);
  const customText = custom.events.map(e => e.text).join(" | ");
  assert.match(customText, /Stopped: Waiting for linux runner/);
});

test("recheck fixes: shared LANE_BLOCKED_CAP, 'on hold' wording everywhere, hidden-lane real blockers counted", () => {
  assert.equal(SERVER_LANE_BLOCKED_CAP, CLIENT_LANE_BLOCKED_CAP, "server and client share the same laneBlocked cap");
  assert.equal(waitingLabel("Art direction"), "Art direction on hold");

  // parseSchedulerStatus respects the shared cap
  const many = Array.from({ length: SERVER_LANE_BLOCKED_CAP + 4 }, (_, i) => ({
    id: `h-${i}`, goal: `Hold ${i}`, reason: null,
  }));
  const parsed = parseSchedulerStatus({
    projects: { [P]: { project: P } },
    work: [],
    laneBlocked: { [`${P}/solid`]: many },
    laneBlockedTotal: { [`${P}/solid`]: many.length },
  });
  assert.equal(parsed.laneBlocked[`${P}/solid`].length, SERVER_LANE_BLOCKED_CAP);

  // itemContext uses "On hold" rather than "Waiting"
  const holdItem = { key: "blocked:solid:h1", bucket: "blocked", source: "laneBlocked", lane: "solid", title: "Solid on hold", hold: true, fullGoal: "Wait for 0.5", waitsOn: "other" };
  assert.match(itemContext(holdItem, "Solid", P, NOW, true), /On hold/);
  assert.doesNotMatch(itemContext(holdItem, "Solid", P, NOW, true), /\bWaiting\b/);

  // Hidden-lane real blockers are counted in hiddenBlocked (holds are excluded)
  const board = buildTimelineBoard({
    status: {
      projects: { [P]: { project: P } },
      work: [],
      laneBlocked: {
        [`${P}/secret-lane`]: [
          { id: "hb-1", goal: "Hidden real failure", reason: "BUILD_FAILED: exit 1" },
          { id: "hh-1", goal: "Hidden planned hold", reason: null },
        ],
      },
      laneBlockedTotal: { [`${P}/secret-lane`]: 2 },
    },
    projectId: P,
    pending: [],
    views: [{
      team: { id: P, name: "VibeSquad", lanes: [{ id: "solid", name: "Solid" }, { id: "secret-lane", name: "Secret", hidden: true }] },
      lanes: [{ lane: { id: "solid", name: "Solid" }, members: [] }],
      members: [],
    }],
  });
  assert.equal(board.hiddenBlocked, 1, "counts the real blocker in the hidden lane, not the hold");
  assert.equal(countNotes(board).hiddenBlocked, 1);

  // New-look groupStatusLine labels hold pieces as 'on hold', not 'idle'
  assert.equal(groupStatusLine([
    { key: "p1", title: "A", state: "idle", hold: true, rowKey: null, agentIds: [], actionableItems: [] },
    { key: "p2", title: "B", state: "idle", hold: true, rowKey: null, agentIds: [], actionableItems: [] },
    { key: "p3", title: "C", state: "idle", rowKey: null, agentIds: [], actionableItems: [] },
  ]), "1 idle, 2 on hold");
});
