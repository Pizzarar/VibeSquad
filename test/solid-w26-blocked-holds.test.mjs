// Regression tests for idea-3156 (laneBlocked holds across server + Board + Feature list + Gantt)
// and idea-3420 src half (CODE: free text parsing in timelineBoardLogic + SchedulerWork.retired.reasonCode).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { schedulerStatus, createWork, retireWork } from "../server/studio-scheduler.mjs";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { buildTimelineBoard, codeReason, NO_REASON_RECORDED } from "../src/timelineBoardLogic.ts";
import { countNotes, laneUrgency, layoutBoard, sortBlocked } from "../src/timelineBoardLayout.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupFeatures, groupCategory } from "../src/featureGroups.ts";
import { buildCalmTimeline } from "../src/featureTimelineCalm.ts";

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
  assert.equal(notes.holds, 14, "9 listed holds + 5 overflow holds");

  const retiredCard = solidLane.blocked.find((i) => i.workId === wRet.workId);
  assert.ok(retiredCard);
  assert.equal(retiredCard.reasonCode, "PROMISE_UNAUTHORIZED");
  assert.match(retiredCard.reason, /no owner authorization/i);
  assert.match(retiredCard.reason, /authorize Promise proposal:p1 on the Desk, then reset/);
  assert.equal(retiredCard.stopped, true);

  // Board ordering: active lane beats holds; inside solid, real failure beats holds
  const activeLane = board.lanes.find((l) => l.laneId === "active-lane");
  assert.ok(laneUrgency(activeLane) < laneUrgency(solidLane));
  const holdOnlyLane = { ...solidLane, blocked: holdItems, blockedMore: 0, holdsMore: 5 };
  assert.equal(laneUrgency(holdOnlyLane), 4, "holds-only lane has coming urgency, never blocks active or real errors");
  assert.equal(layoutBoard({ ...board, lanes: [holdOnlyLane] }, "blocked").lanes.length, 0, "holds-only lane is excluded by Blocked filter");
  const sorted = sortBlocked(solidLane.blocked);
  assert.ok(sorted.indexOf(realItem) < sorted.indexOf(holdItems[0]), "real failure sorts ahead of holds");

  // 3. Feature list view model
  const timeline = buildFeatureTimeline({ status, projectId: P, pending: [], views, now: NOW });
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
