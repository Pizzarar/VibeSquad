import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFeatureTimelineTiming,
  classifyEstimateBucket,
  endOfThisWeekEtMs,
  endOfTonightEtMs,
  etWallTimeToUtcMs,
  HISTORY_SAMPLE_WINDOW_MS,
  HOUR_MS,
  median,
  MIN_ESTIMATE_SAMPLES,
  NO_GUESS_LABEL,
  STALL_THRESHOLD_MS,
  startOfTodayEtMs,
} from "../src/featureTimelineTiming.ts";
import { schedulerStatus } from "../server/studio-scheduler.mjs";

const P = "site";
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const agent = (id, over = {}) => ({
  id,
  status: "running",
  title: null,
  createdAt: "2026-12-22T10:00:00Z",
  updatedAt: "2026-12-22T20:00:00Z",
  labels: {},
  cwd: "/x",
  ...over,
});
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const laneDef = (id, over = {}) => ({ id, name: id, ...over });
const view = (lanes, teamLanes) => ({
  team: { id: P, lanes: teamLanes ?? lanes.map(l => l.lane) },
  lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })),
});
const status = (over = {}) => ({ projects: {}, work: [], ...over });
const work = (workId, lane, state, over = {}) => ({ workId, project: P, lane, state, ...over });

function doneSample(id, kind, startMs, endMs, lane = "core") {
  return work(id, lane, "done", {
    kind,
    nextAction: `Ship ${id}`,
    dispatch: { attempts: [{ ts: iso(startMs), outcome: "written", agentId: `a-${id}` }] },
    publish: { state: "published", finishedAt: iso(endMs) },
  });
}

test("empty feed returns null counts, zero finishedToday, empty rows and gaps", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({ status: null, projectId: P, pending: [], views: [], now });
  assert.equal(res.timeline.known, false);
  assert.deepEqual(res.rows, {});
  assert.equal(res.finishedToday, 0);
  assert.deepEqual(res.finishedTodayKeys, []);
  assert.deepEqual(res.gaps, []);
  assert.deepEqual(res.samplesByKind, {});
});

test("partial feed never invents startedAt, endedAt, or frozenMs", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-no-times", "core", "active", {
          nextAction: "Build partial row",
          createdAt: iso(now - 2 * HOUR_MS),
          updatedAt: iso(now - 10 * MIN),
        }),
        work("w-done-no-end", "core", "done", { nextAction: "Old finished row" }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  const active = res.rows["work:w-no-times"];
  assert.ok(active);
  assert.equal(active.startedAt, null, "createdAt/updatedAt must never be invented as startedAt");
  assert.equal(active.endedAt, null, "active rows never have endedAt");
  assert.equal(active.lastSignAt, now - 10 * MIN, "updatedAt is a valid lastSignAt");
  assert.equal(active.frozenMs, null, "non-stalled running row is not frozen");

  const done = res.rows["work:w-done-no-end"];
  assert.ok(done);
  assert.equal(done.endedAt, null);
  assert.equal(res.finishedToday, 0, "done row without recorded endedAt does not count as finishedToday");
});

test("startedAt uses earliest of dispatch, checkpoint, publish.startedAt; endedAt prefers publish.finishedAt", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 18, 0, 0);
  const tDispatch = now - 90 * MIN;
  const tCheckpoint = now - 100 * MIN;
  const tPubStart = now - 20 * MIN;
  const tPubEnd = now - 5 * MIN;
  const tRetired = now - 1 * MIN;

  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w1", "core", "done", {
          kind: "deliver",
          nextAction: "Published feature",
          dispatch: { attempts: [{ ts: iso(tDispatch), outcome: "written" }] },
          checkpoints: [{ ts: iso(tCheckpoint), summary: "started" }],
          publish: { state: "published", startedAt: iso(tPubStart), finishedAt: iso(tPubEnd) },
          retired: { outcome: "merged", ts: iso(tRetired) },
        }),
        work("w2", "core", "done", {
          kind: "deliver",
          nextAction: "Merged feature",
          dispatch: { attempts: [{ ts: iso(tDispatch), outcome: "written" }] },
          retired: { outcome: "merged", ts: iso(tRetired) },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });

  assert.equal(res.rows["work:w1"].startedAt, tCheckpoint);
  assert.equal(res.rows["work:w1"].endedAt, tPubEnd);
  assert.equal(res.rows["work:w2"].startedAt, tDispatch);
  assert.equal(res.rows["work:w2"].endedAt, tRetired);
  assert.equal(res.finishedToday, 2);
});

test("lastSignAt and frozenMs follow stalledReason rule (open tool not frozen, quiet >= 10m frozen)", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 16, 0, 0);
  const freshTs = now - 30_000;
  const shortQuietTs = now - 100_000;
  const stalledTs = now - (STALL_THRESHOLD_MS + 2 * MIN);
  const longToolTs = now - 20 * MIN;
  const hungToolTs = now - 65 * MIN;
  const erroredTs = now - 12 * MIN;

  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-fresh", "core", "active", {
          nextAction: "Fresh worker",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN), agentId: "a-fresh" }] },
          updatedAt: iso(freshTs),
        }),
        work("w-short-quiet", "core", "active", {
          nextAction: "Short quiet worker",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN), agentId: "a-short" }] },
          updatedAt: iso(shortQuietTs),
        }),
        work("w-long-tool", "core", "active", {
          nextAction: "Long test run",
          dispatch: { attempts: [{ ts: iso(now - 25 * MIN), agentId: "a-tool" }] },
          updatedAt: iso(longToolTs),
        }),
        work("w-hung-tool", "core", "active", {
          nextAction: "Hung tool run",
          dispatch: { attempts: [{ ts: iso(now - 70 * MIN), agentId: "a-hung" }] },
          updatedAt: iso(hungToolTs),
        }),
        work("w-stalled", "core", "active", {
          nextAction: "Stalled worker",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN), agentId: "a-stalled" }] },
          updatedAt: iso(stalledTs),
        }),
        work("w-err", "core", "blocked", {
          nextAction: "Broken worker",
          blockReason: "boom",
          updatedAt: iso(erroredTs),
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [
      view([{
        lane: laneDef("core"),
        members: [
          member(agent("a-fresh", { updatedAt: iso(freshTs) })),
          member(agent("a-short", { updatedAt: iso(shortQuietTs) })),
          member(agent("a-tool", { updatedAt: iso(longToolTs), openToolSince: longToolTs, openToolName: "Bash" })),
          member(agent("a-hung", { updatedAt: iso(hungToolTs), openToolSince: hungToolTs, openToolName: "Bash" })),
          member(agent("a-stalled", { updatedAt: iso(stalledTs) })),
        ],
      }]),
    ],
    now,
  });

  assert.equal(res.rows["work:w-fresh"].frozenMs, null);
  assert.equal(res.rows["work:w-short-quiet"].frozenMs, null, "100s quiet is below stalledReason 10m threshold");
  assert.equal(res.rows["work:w-long-tool"].frozenMs, null, "open tool running 20m test is not frozen");
  assert.equal(res.rows["work:w-hung-tool"].frozenMs, now - hungToolTs, "open tool past 60m ceiling is frozen");
  assert.equal(res.rows["work:w-stalled"].lastSignAt, stalledTs);
  assert.equal(res.rows["work:w-stalled"].frozenMs, now - stalledTs);
  assert.equal(res.rows["work:w-err"].lastSignAt, erroredTs);
  assert.equal(res.rows["work:w-err"].frozenMs, now - erroredTs);
});

test("median and estimate require >= 5 samples of the same kind", () => {
  assert.equal(median([]), null);
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([10, 40, 20, 30]), 25);

  const now = etWallTimeToUtcMs(2026, 12, 22, 14, 0, 0);
  const fourSamples = [1, 2, 3, 4].map(i => doneSample(`d${i}`, "deliver", now - 2 * HOUR_MS, now - HOUR_MS));
  const res4 = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...fourSamples,
        work("w-live", "core", "active", {
          kind: "deliver",
          nextAction: "Live deliver",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN) }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  assert.equal(res4.samplesByKind.deliver.count, 4);
  assert.equal(res4.samplesByKind.deliver.medianMs, null);
  assert.deepEqual(res4.rows["work:w-live"].estimate, {
    bucket: null,
    samples: 4,
    medianMs: null,
    projectedEndMs: null,
    placedAfterMs: null,
    label: NO_GUESS_LABEL,
  });

  // 5 samples of "deliver" with durations 20m, 40m, 60m, 80m, 100m -> median 60m.
  const fiveSamples = [20, 40, 60, 80, 100].map((dur, i) =>
    doneSample(`d${i}`, "deliver", now - (dur + 10) * MIN, now - 10 * MIN));
  const res5 = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...fiveSamples,
        work("w-under", "core", "active", {
          kind: "deliver",
          nextAction: "Almost done",
          dispatch: { attempts: [{ ts: iso(now - 30 * MIN) }] },
        }),
        work("w-long", "core", "active", {
          kind: "deliver",
          nextAction: "Over median",
          dispatch: { attempts: [{ ts: iso(now - 75 * MIN) }] },
        }),
        work("w-other-kind", "core", "active", {
          kind: "explore",
          nextAction: "Different kind",
          dispatch: { attempts: [{ ts: iso(now - 10 * MIN) }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  assert.equal(res5.samplesByKind.deliver.count, MIN_ESTIMATE_SAMPLES);
  assert.equal(res5.samplesByKind.deliver.medianMs, 60 * MIN);
  assert.equal(res5.rows["work:w-under"].estimate.bucket, "under an hour");
  assert.equal(res5.rows["work:w-under"].estimate.label, "under an hour");
  assert.equal(res5.rows["work:w-under"].estimate.projectedEndMs, now + 30 * MIN);
  assert.equal(res5.rows["work:w-long"].estimate.bucket, "longer than usual");
  assert.equal(res5.rows["work:w-long"].estimate.label, "longer than usual");
  assert.equal(res5.rows["work:w-long"].estimate.projectedEndMs, null);
  assert.equal(res5.rows["work:w-other-kind"].estimate.bucket, null);
  assert.equal(res5.rows["work:w-other-kind"].estimate.label, NO_GUESS_LABEL);
  assert.equal(res5.rows["work:w-other-kind"].estimate.samples, 0);
});

test("ET buckets and planned dependency placement handle tonight, this week, and late-night edges", () => {
  // Tuesday 2026-12-22 23:30 ET
  const lateTue = etWallTimeToUtcMs(2026, 12, 22, 23, 30, 0);
  assert.equal(classifyEstimateBucket({ now: lateTue, remainingMs: 45 * MIN, samples: 5 }).bucket, "under an hour");
  assert.equal(classifyEstimateBucket({ now: lateTue, remainingMs: 90 * MIN, samples: 5 }).bucket, "this week");

  // Tuesday 2026-12-22 14:00 ET
  const tueAfternoon = etWallTimeToUtcMs(2026, 12, 22, 14, 0, 0);
  assert.equal(classifyEstimateBucket({ now: tueAfternoon, remainingMs: 3 * HOUR_MS, samples: 5 }).bucket, "tonight");
  assert.equal(classifyEstimateBucket({ now: tueAfternoon, remainingMs: 12 * HOUR_MS, samples: 5 }).bucket, "this week");
  assert.equal(classifyEstimateBucket({ now: tueAfternoon, remainingMs: 10 * 24 * HOUR_MS, samples: 5 }).bucket, null);

  // Sunday 2026-12-27 22:00 ET: +3h crosses midnight into Monday -> null
  const sunNight = etWallTimeToUtcMs(2026, 12, 27, 22, 0, 0);
  assert.equal(classifyEstimateBucket({ now: sunNight, remainingMs: 3 * HOUR_MS, samples: 5 }).bucket, null);

  // Planned feature with no start placed after running dependency (median = 3h).
  const samples = [180, 180, 180, 180, 180].map((m, i) =>
    doneSample(`s${i}`, "deliver", tueAfternoon - (m + 30) * MIN, tueAfternoon - 30 * MIN));
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...samples,
        work("w-parent", "core", "active", {
          kind: "deliver",
          nextAction: "Parent feature",
          dispatch: { attempts: [{ ts: iso(tueAfternoon - 30 * MIN) }] },
        }),
        work("w-child", "core", "queued", {
          kind: "deliver",
          nextAction: "Child feature",
          dependencies: ["w-parent"],
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now: tueAfternoon,
  });
  const parentEnd = tueAfternoon + 150 * MIN;
  assert.equal(res.rows["work:w-parent"].estimate.projectedEndMs, parentEnd);
  assert.equal(res.rows["work:w-child"].startedAt, null);
  assert.equal(res.rows["work:w-child"].estimate.placedAfterMs, parentEnd);
  assert.equal(res.rows["work:w-child"].estimate.projectedEndMs, parentEnd + 180 * MIN);
  assert.equal(res.rows["work:w-child"].estimate.bucket, "tonight");
});

test("DST transitions: spring-forward (23h day) and fall-back (25h day) in America/New_York", () => {
  // Spring forward: Sunday 2026-03-08 (EST -05:00 -> EDT -04:00 at 2:00 AM)
  const springNoon = etWallTimeToUtcMs(2026, 3, 8, 12, 0, 0);
  const springStart = startOfTodayEtMs(springNoon);
  const springEnd = endOfTonightEtMs(springNoon);
  assert.equal(springEnd - springStart, 23 * HOUR_MS, "spring-forward day is 23 hours in ET");
  assert.equal(endOfThisWeekEtMs(springNoon), springEnd, "Sunday's week ends at Monday 00:00 EDT");

  // finishedToday on spring-forward day: 11:59 PM EST (2026-03-07) excluded, 12:01 AM EST (2026-03-08) included.
  const beforeMidnight = etWallTimeToUtcMs(2026, 3, 7, 23, 59, 0);
  const afterMidnight = etWallTimeToUtcMs(2026, 3, 8, 0, 1, 0);
  const resSpring = buildFeatureTimelineTiming({
    status: status({
      work: [
        doneSample("before", "deliver", beforeMidnight - HOUR_MS, beforeMidnight),
        doneSample("after", "deliver", afterMidnight - HOUR_MS, afterMidnight),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now: springNoon,
  });
  assert.deepEqual(resSpring.finishedTodayKeys, ["work:after"]);
  assert.equal(resSpring.finishedToday, 1);

  // Fall back: Sunday 2026-11-01 (EDT -04:00 -> EST -05:00 at 2:00 AM)
  const fallNoon = etWallTimeToUtcMs(2026, 11, 1, 12, 0, 0);
  const fallStart = startOfTodayEtMs(fallNoon);
  const fallEnd = endOfTonightEtMs(fallNoon);
  assert.equal(fallEnd - fallStart, 25 * HOUR_MS, "fall-back day is 25 hours in ET");
});

test("dependsOn and holdsUp survive cycles, missing targets, self-links, and duplicates", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const samples = [60, 60, 60, 60, 60].map((m, i) =>
    doneSample(`s${i}`, "deliver", now - (m + 10) * MIN, now - 10 * MIN));
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...samples,
        work("a", "core", "queued", {
          kind: "deliver",
          nextAction: "Feature A",
          dependencies: ["b", "a", "missing-id", "b"],
        }),
        work("b", "core", "queued", {
          kind: "deliver",
          nextAction: "Feature B",
          dependencies: ["a", "ghost"],
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  assert.deepEqual(res.rows["work:a"].dependsOn, ["work:b"]);
  assert.deepEqual(res.rows["work:a"].holdsUp, ["work:b"]);
  assert.deepEqual(res.rows["work:b"].dependsOn, ["work:a"]);
  assert.deepEqual(res.rows["work:b"].holdsUp, ["work:a"]);
  assert.equal(res.rows["work:a"].estimate.bucket, null);
  assert.equal(res.rows["work:a"].estimate.projectedEndMs, null);
  assert.equal(res.rows["work:a"].estimate.label, NO_GUESS_LABEL);
  assert.equal(res.rows["work:b"].estimate.bucket, null);
  assert.equal(res.rows["work:b"].estimate.projectedEndMs, null);
  assert.equal(res.rows["work:b"].estimate.label, NO_GUESS_LABEL);
});

test("row waiting on unestimated dependency or cycle gets no guess (not now + median)", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 14, 0, 0);
  const samples = [120, 120, 120, 120, 120].map((m, i) =>
    doneSample(`s${i}`, "deliver", now - (m + 10) * MIN, now - 10 * MIN));
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...samples,
        work("blocker-no-eta", "core", "active", {
          kind: "explore",
          nextAction: "Blocker without estimate",
          dispatch: { attempts: [{ ts: iso(now - 10 * MIN) }] },
        }),
        work("waiter", "core", "queued", {
          kind: "deliver",
          nextAction: "Waiting on unknown blocker",
          dependencies: ["blocker-no-eta"],
        }),
        work("done-no-end", "core", "done", {
          kind: "deliver",
          nextAction: "Done without end time",
        }),
        work("waiter-done-no-end", "core", "queued", {
          kind: "deliver",
          nextAction: "Waiting on done without end",
          dependencies: ["done-no-end"],
        }),
        work("cyc1", "core", "queued", { kind: "deliver", nextAction: "Cyc 1", dependencies: ["cyc2"] }),
        work("cyc2", "core", "queued", { kind: "deliver", nextAction: "Cyc 2", dependencies: ["cyc3"] }),
        work("cyc3", "core", "queued", { kind: "deliver", nextAction: "Cyc 3", dependencies: ["cyc1"] }),
        work("after-cyc", "core", "queued", { kind: "deliver", nextAction: "After cycle", dependencies: ["cyc1"] }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });

  for (const key of ["work:waiter", "work:waiter-done-no-end", "work:cyc1", "work:cyc2", "work:cyc3", "work:after-cyc"]) {
    assert.equal(res.rows[key].estimate.bucket, null, `${key} must have null bucket`);
    assert.equal(res.rows[key].estimate.projectedEndMs, null, `${key} must have null projectedEndMs`);
    assert.equal(res.rows[key].estimate.label, NO_GUESS_LABEL, `${key} must say "no guess yet"`);
  }
  assert.deepEqual(res.rows["work:cyc1"].dependsOn, ["work:cyc2"]);
  assert.deepEqual(res.rows["work:cyc1"].holdsUp, ["work:cyc3", "work:after-cyc"]);
});

test("gaps link hits by id only, verify active retries against scheduler shape, and stay empty when status unknown", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-timeline", "core", "active", { nextAction: "Timeline" }),
        work("w-err-no-retry", "core", "blocked", { nextAction: "Broken task", blockReason: "failed" }),
        work("w-err-empty-outcome-only", "core", "blocked", {
          nextAction: "Empty outcome only",
          blockReason: "stale",
          dispatch: { attempts: [{ ts: iso(now - MIN), outcome: "" }] },
        }),
        work("w-err-needs-owner", "core", "blocked", {
          nextAction: "Needs owner despite initializing agent",
          blockReason: "STALE_VERDICT",
          dispatch: { status: "needs-owner", attempts: [{ ts: iso(now - MIN), agentId: "a-retry-stale" }] },
        }),
        work("w-err-idle-agent", "core", "blocked", {
          nextAction: "Idle agent attempt",
          blockReason: "idle",
          dispatch: { attempts: [{ ts: iso(now - MIN), agentId: "a-idle" }] },
        }),
        work("w-err-live-retry", "core", "blocked", {
          nextAction: "Live retry task",
          blockReason: "retrying",
          dispatch: { attempts: [{ ts: iso(now - 5 * MIN), outcome: "failed" }, { ts: iso(now - MIN), agentId: "a-init" }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{
      lane: laneDef("core"),
      members: [
        member(agent("a-retry-stale", { status: "initializing" })),
        member(agent("a-idle", { status: "idle" })),
        member(agent("a-init", { status: "initializing" })),
      ],
    }])],
    now,
    hits: [
      { id: "hit-by-key", title: "Linked by key", featureKey: "work:w-timeline" },
      { id: "hit-by-work", title: "Linked by workId", workId: "w-timeline" },
      { id: "hit-title-match", title: "Timeline scrollbar broken" },
      { id: "hit-free", title: "Unrelated button crash" },
    ],
    unplacedIdeas: 3,
  });
  assert.deepEqual(
    res.gaps.map(g => ({ kind: g.kind, actionLabel: g.actionLabel, refId: g.refId })),
    [
      { kind: "unassigned-hit", actionLabel: "Plan it", refId: "hit-title-match" },
      { kind: "unassigned-hit", actionLabel: "Plan it", refId: "hit-free" },
      { kind: "errored-no-retry", actionLabel: "Ask what happened", refId: "work:w-err-no-retry" },
      { kind: "errored-no-retry", actionLabel: "Ask what happened", refId: "work:w-err-empty-outcome-only" },
      { kind: "errored-no-retry", actionLabel: "Ask what happened", refId: "work:w-err-needs-owner" },
      { kind: "errored-no-retry", actionLabel: "Ask what happened", refId: "work:w-err-idle-agent" },
      { kind: "empty-planned-with-ideas", actionLabel: "Suggest one", refId: undefined },
    ],
  );

  // When a coming item exists, empty-planned-with-ideas does not fire.
  const resWithComing = buildFeatureTimelineTiming({
    status: status({ work: [work("w-next", "core", "queued", { nextAction: "Next item" })] }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    unplacedIdeas: 3,
  });
  assert.deepEqual(resWithComing.gaps, []);

  // When timeline.known is false, no gaps are reported even with hits and ideas.
  const resUnknown = buildFeatureTimelineTiming({
    status: null,
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    hits: [{ id: "hit-1", title: "Some hit" }],
    unplacedIdeas: 5,
  });
  assert.equal(resUnknown.timeline.known, false);
  assert.deepEqual(resUnknown.gaps, []);
});

test("finishedToday ignores end times after now", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        doneSample("w-now", "deliver", now - HOUR_MS, now),
        doneSample("w-past", "deliver", now - 2 * HOUR_MS, now - HOUR_MS),
        doneSample("w-future", "deliver", now - HOUR_MS, now + 5 * MIN),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  assert.deepEqual(res.finishedTodayKeys, ["work:w-now", "work:w-past"]);
  assert.equal(res.finishedToday, 2);
});

test("every row has a label including no guess yet beyond this week, and done rows have empty label", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const samples = [10 * 24 * 60, 10 * 24 * 60, 10 * 24 * 60, 10 * 24 * 60, 10 * 24 * 60].map((m, i) =>
    doneSample(`s${i}`, "epic", now - (m + 10) * MIN, now - 10 * MIN));
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        ...samples,
        work("w-far", "core", "queued", { kind: "epic", nextAction: "Far out feature" }),
        work("w-nokind", "core", "active", { nextAction: "No kind row" }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  });
  assert.equal(res.rows["work:s0"].estimate.label, "");
  assert.equal(res.rows["work:w-far"].estimate.bucket, null);
  assert.equal(res.rows["work:w-far"].estimate.label, NO_GUESS_LABEL);
  assert.equal(res.rows["work:w-nokind"].estimate.label, NO_GUESS_LABEL);
  for (const row of Object.values(res.rows)) {
    assert.equal(typeof row.estimate.label, "string");
  }
});

test("history: exact matching, startedAt/endedAt rules, distinct ET finishedToday, 14d window, 4 vs 5 samples, empty fallback", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const baseInput = {
    status: status({
      work: [
        work("w-all", "core", "active", { kind: "deliver", nextAction: "Auth" }),
        work("w-partial", "core", "active", { kind: "deliver", nextAction: "Search" }),
        work("w-by-id", "core", "active", { kind: "deliver", nextAction: "Custom label" }),
        work("w-no-fuzzy", "core", "active", { kind: "deliver", nextAction: "Timeline" }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
  };

  // Empty history behaves identically to omitted history.
  const withoutHist = buildFeatureTimelineTiming(baseInput);
  const withEmptyHist = buildFeatureTimelineTiming({ ...baseInput, history: { generatedAt: now, units: [] } });
  assert.deepEqual(withEmptyHist, withoutHist);

  // 4 valid samples -> no guess yet.
  const fourUnits = [1, 2, 3, 4].map(i => ({
    unit: `hist-${i}`,
    feature: "Past feature A",
    kind: "deliver",
    writerStartAt: now - (i * 2) * HOUR_MS,
    lastEventAt: now - (i * 2 - 1) * HOUR_MS,
    landedAt: now - (i * 2 - 1) * HOUR_MS,
    landedSha: `sha${i}`,
  }));
  const res4 = buildFeatureTimelineTiming({
    ...baseInput,
    history: {
      generatedAt: now,
      units: [
        ...fourUnits,
        // Excluded samples: equal start/end, reversed, older than 14d, landed after now.
        { unit: "bad-eq", feature: null, kind: "deliver", writerStartAt: now - HOUR_MS, lastEventAt: now - HOUR_MS, landedAt: now - HOUR_MS, landedSha: "eq" },
        { unit: "bad-rev", feature: null, kind: "deliver", writerStartAt: now - HOUR_MS, lastEventAt: now - HOUR_MS, landedAt: now - 2 * HOUR_MS, landedSha: "rev" },
        { unit: "bad-old", feature: null, kind: "deliver", writerStartAt: now - HISTORY_SAMPLE_WINDOW_MS - 2 * HOUR_MS, lastEventAt: null, landedAt: now - HISTORY_SAMPLE_WINDOW_MS - 1, landedSha: "old" },
        { unit: "bad-future", feature: null, kind: "deliver", writerStartAt: now - HOUR_MS, lastEventAt: now, landedAt: now + 60_000, landedSha: "fut" },
      ],
    },
  });
  assert.equal(res4.samplesByKind.deliver.count, 4);
  assert.equal(res4.samplesByKind.deliver.medianMs, null);
  assert.equal(res4.rows["work:w-no-fuzzy"].estimate.bucket, null);
  assert.equal(res4.rows["work:w-no-fuzzy"].estimate.label, NO_GUESS_LABEL);
  // finishedToday: 4 units share feature "Past feature A" (1) + "bad-eq" (1) + "bad-rev" (1) = 3; bad-old & bad-future excluded.
  assert.equal(res4.finishedToday, 3);

  // 5 valid samples + exact matches (all-landed, partial-landed, unit-id, non-fuzzy).
  const res5 = buildFeatureTimelineTiming({
    ...baseInput,
    history: {
      generatedAt: now,
      units: [
        // Auth: 2 units, both landed (2h and 4h ago -> earliest start, latest end)
        { unit: "auth-1", feature: "Auth", kind: "deliver", writerStartAt: now - 5 * HOUR_MS, lastEventAt: now - 4 * HOUR_MS, landedAt: now - 4 * HOUR_MS, landedSha: "a1" },
        { unit: "auth-2", feature: "Auth", kind: "deliver", writerStartAt: now - 4 * HOUR_MS, lastEventAt: now - 2 * HOUR_MS, landedAt: now - 2 * HOUR_MS, landedSha: "a2" },
        // Search: 2 units, only 1 landed -> startedAt set, endedAt MUST stay null
        { unit: "search-1", feature: "Search", kind: "deliver", writerStartAt: now - 3 * HOUR_MS, lastEventAt: now - 2 * HOUR_MS, landedAt: now - 2 * HOUR_MS, landedSha: "s1" },
        { unit: "search-2", feature: "Search", kind: "deliver", writerStartAt: now - 2 * HOUR_MS, lastEventAt: now - 30 * MIN, landedAt: null, landedSha: null },
        // Exact unit id match for w-by-id (feature is null)
        { unit: "w-by-id", feature: null, kind: "deliver", writerStartAt: now - 90 * MIN, lastEventAt: now - 30 * MIN, landedAt: now - 30 * MIN, landedSha: "id1" },
        // Fuzzy title must NOT match row named "Timeline"
        { unit: "tl-fuzzy", feature: "Timeline view", kind: "deliver", writerStartAt: now - 2 * HOUR_MS, lastEventAt: now - HOUR_MS, landedAt: now - HOUR_MS, landedSha: "tl1" },
      ],
    },
  });

  // 5 landed valid samples: auth-1 (1h), auth-2 (2h), search-1 (1h), w-by-id (1h), tl-fuzzy (1h) -> median 1h.
  assert.equal(res5.samplesByKind.deliver.count, 5);
  assert.equal(res5.samplesByKind.deliver.medianMs, HOUR_MS);

  // Auth/Search: running rows must NOT match older history units by title.
  assert.equal(res5.rows["work:w-all"].startedAt, null);
  assert.equal(res5.rows["work:w-all"].endedAt, null);
  assert.equal(res5.rows["work:w-all"].estimate.bucket, "under an hour");

  assert.equal(res5.rows["work:w-partial"].startedAt, null);
  assert.equal(res5.rows["work:w-partial"].endedAt, null);

  // Exact unit id match fills missing startedAt, never sets endedAt on an active row.
  assert.equal(res5.rows["work:w-by-id"].startedAt, now - 90 * MIN);
  assert.equal(res5.rows["work:w-by-id"].endedAt, null);

  // Fuzzy feature title must not match "Timeline".
  assert.equal(res5.rows["work:w-no-fuzzy"].startedAt, null);
  assert.equal(res5.rows["work:w-no-fuzzy"].endedAt, null);
  // With 5 samples, unstarted "Timeline" gets a real estimate ("under an hour" for 1h median).
  assert.equal(res5.rows["work:w-no-fuzzy"].estimate.bucket, "under an hour");
  assert.equal(res5.rows["work:w-no-fuzzy"].estimate.label, "under an hour");

  // finishedToday: distinct features landed today in ET: Auth, Search, w-by-id (no feature -> itself), Timeline view = 4.
  assert.equal(res5.finishedToday, 4);
});

test("H3: older landing with same title never ends a running row or completes an active dependency", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const fiveDeliverSamples = [1, 2, 3, 4, 5].map(i => ({
    unit: `sample-${i}`,
    feature: "Past Sample",
    kind: "deliver",
    writerStartAt: now - (i + 3) * HOUR_MS,
    lastEventAt: now - (i + 2) * HOUR_MS,
    landedAt: now - (i + 2) * HOUR_MS,
    landedSha: `s${i}`,
  }));

  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-auth-live", "core", "active", {
          kind: "deliver",
          nextAction: "Auth",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN) }] },
        }),
        work("w-after-auth", "core", "queued", {
          kind: "deliver",
          nextAction: "Profile",
          dependencies: ["w-auth-live"],
        }),
        work("w-done-missing-end", "core", "done", {
          kind: "deliver",
          nextAction: "Done Missing End",
        }),
        work("w-active-same-id", "core", "active", {
          kind: "deliver",
          nextAction: "Active Same Id",
          dispatch: { attempts: [{ ts: iso(now - 10 * MIN) }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    history: {
      generatedAt: now,
      units: [
        ...fiveDeliverSamples,
        // Older landing sharing title "Auth".
        {
          unit: "auth-old-run",
          feature: "Auth",
          kind: "deliver",
          writerStartAt: now - 6 * HOUR_MS,
          lastEventAt: now - 5 * HOUR_MS,
          landedAt: now - 5 * HOUR_MS,
          landedSha: "old-auth-sha",
        },
        // Matching unit id for done row missing endedAt -> fills missing timestamps.
        {
          unit: "w-done-missing-end",
          feature: "Done Missing End",
          kind: "deliver",
          writerStartAt: now - 2 * HOUR_MS,
          lastEventAt: now - HOUR_MS,
          landedAt: now - HOUR_MS,
          landedSha: "done-sha",
        },
        // Older landing matching active row's id -> must NOT overwrite startedAt or set endedAt.
        {
          unit: "w-active-same-id",
          feature: "Active Same Id",
          kind: "deliver",
          writerStartAt: now - 4 * HOUR_MS,
          lastEventAt: now - 3 * HOUR_MS,
          landedAt: now - 3 * HOUR_MS,
          landedSha: "old-active-sha",
        },
      ],
    },
  });

  // Active row "Auth" keeps its own start time, stays unfinished, and holds up dependent "Profile".
  const auth = res.rows["work:w-auth-live"];
  assert.equal(auth.startedAt, now - 20 * MIN);
  assert.equal(auth.endedAt, null);
  assert.equal(auth.estimate.projectedEndMs, now + 40 * MIN);

  const profile = res.rows["work:w-after-auth"];
  assert.equal(profile.estimate.placedAfterMs, now + 40 * MIN);
  assert.equal(profile.estimate.projectedEndMs, now + 100 * MIN);

  // Done row with missing timestamps IS filled from matching history unit.
  assert.equal(res.rows["work:w-done-missing-end"].startedAt, now - 2 * HOUR_MS);
  assert.equal(res.rows["work:w-done-missing-end"].endedAt, now - HOUR_MS);

  // Active row with recorded startedAt is NOT overwritten by older landing with same unit id.
  assert.equal(res.rows["work:w-active-same-id"].startedAt, now - 10 * MIN);
  assert.equal(res.rows["work:w-active-same-id"].endedAt, null);
});

test("H4: finishedToday and samples combine scheduler and history, deduplicated by recorded identity", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const pubSha = "abc123def456";
  const baseWork = [
    work("w-shipped", "core", "done", {
      kind: "deliver",
      nextAction: "Timeline",
      dispatch: { attempts: [{ ts: iso(now - 90 * MIN) }] },
      publish: { state: "published", sha: pubSha, finishedAt: iso(now - 30 * MIN) },
    }),
  ];

  // Unrelated, unlanded history unit must NOT wipe finishedToday from 1 to 0.
  const withUnlanded = buildFeatureTimelineTiming({
    status: status({ work: baseWork }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    history: {
      generatedAt: now,
      units: [
        { unit: "other-open", feature: null, kind: null, writerStartAt: now - HOUR_MS, lastEventAt: now - MIN, landedAt: null, landedSha: null },
      ],
    },
  });
  assert.equal(withUnlanded.finishedToday, 1);
  assert.deepEqual(withUnlanded.finishedTodayKeys, ["work:w-shipped"]);
  assert.equal(withUnlanded.samplesByKind.deliver.count, 1);

  // Deduplicate by recorded SHA and unit id, NOT by title across sources.
  const combined = buildFeatureTimelineTiming({
    status: status({ work: baseWork }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    history: {
      generatedAt: now,
      units: [
        // Same merge SHA as w-shipped -> deduplicated.
        { unit: "hist-dup-sha", feature: "Timeline", kind: "deliver", writerStartAt: now - 2 * HOUR_MS, lastEventAt: now - 30 * MIN, landedAt: now - 30 * MIN, landedSha: pubSha },
        // Same unit id as w-shipped -> deduplicated.
        { unit: "w-shipped", feature: "Timeline", kind: "deliver", writerStartAt: now - 2 * HOUR_MS, lastEventAt: now - 25 * MIN, landedAt: now - 25 * MIN, landedSha: "different-sha" },
        // Different unit id & SHA, same title "Timeline" -> distinct recorded completion, counted.
        { unit: "hist-distinct", feature: "Timeline", kind: "deliver", writerStartAt: now - 3 * HOUR_MS, lastEventAt: now - HOUR_MS, landedAt: now - HOUR_MS, landedSha: "unique-sha-99" },
      ],
    },
  });
  assert.equal(combined.finishedToday, 2);
  assert.equal(combined.samplesByKind.deliver.count, 2);
});

test("H5: one stalled worker marks its badge frozen without freezing the feature when another worker is active", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 16, 0, 0);
  const stalledTs = now - (STALL_THRESHOLD_MS + 2 * MIN);
  const freshTs = now - 1_000;

  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-mixed", "core", "active", {
          nextAction: "Mixed workers",
          dispatch: {
            attempts: [
              { ts: iso(now - 30 * MIN), agentId: "a-stalled" },
              { ts: iso(now - 20 * MIN), agentId: "a-fresh" },
            ],
          },
        }),
        work("w-all-stalled", "core", "active", {
          nextAction: "All stalled",
          dispatch: {
            attempts: [
              { ts: iso(now - 30 * MIN), agentId: "a-s1" },
              { ts: iso(now - 30 * MIN), agentId: "a-s2" },
            ],
          },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{
      lane: laneDef("core"),
      members: [
        member(agent("a-stalled", { updatedAt: iso(stalledTs) })),
        member(agent("a-fresh", { updatedAt: iso(freshTs) })),
        member(agent("a-s1", { updatedAt: iso(stalledTs) })),
        member(agent("a-s2", { updatedAt: iso(stalledTs - 3 * MIN) })),
      ],
    }])],
    now,
  });

  const mixed = res.rows["work:w-mixed"];
  assert.equal(mixed.frozenMs, null, "active worker keeps feature unfrozen");
  assert.equal(mixed.agentBadges.find(b => b.id === "a-stalled")?.frozen, true);
  assert.equal(mixed.agentBadges.find(b => b.id === "a-fresh")?.frozen, false);

  const allStalled = res.rows["work:w-all-stalled"];
  assert.equal(allStalled.frozenMs, now - stalledTs, "all current workers stalled freezes the feature");
  assert.equal(allStalled.agentBadges.every(b => b.frozen), true);
});

test("M1: routing stakes in old history samples count as unknown and never feed work-kind estimates", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-deliver", "core", "active", {
          kind: "deliver",
          nextAction: "Deliver item",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN) }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    history: {
      generatedAt: now,
      units: [
        // 5 old samples carrying routing stakes instead of work kind.
        ...["normal", "mechanical", "tierA-invariant", "tierA-security", "normal"].map((stakes, i) => ({
          unit: `old-${i}`,
          feature: `Old ${i}`,
          kind: stakes,
          writerStartAt: now - (i + 3) * HOUR_MS,
          lastEventAt: now - (i + 2) * HOUR_MS,
          landedAt: now - (i + 2) * HOUR_MS,
          landedSha: `old-${i}`,
        })),
      ],
    },
  });

  assert.equal(res.samplesByKind.normal, undefined);
  assert.equal(res.samplesByKind.mechanical, undefined);
  assert.equal(res.samplesByKind["tiera-invariant"], undefined);
  assert.equal(res.samplesByKind["tiera-security"], undefined);
  assert.equal(res.samplesByKind.deliver, undefined);
  assert.equal(res.rows["work:w-deliver"].estimate.bucket, null);
  assert.equal(res.rows["work:w-deliver"].estimate.label, NO_GUESS_LABEL);
});

test("schedulerStatus passes through recorded promise dependencies and laneNext dependsOn read-only", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-b2d-sched-"));
  mkdirSync(join(dir, "docs", "lanes", "art"), { recursive: true });
  writeFileSync(
    join(dir, "docs", "lanes", "art", "TASKS.json"),
    JSON.stringify({
      units: [
        { id: "u1", goal: "First unit", status: "todo", dependsOn: ["u0"] },
        { id: "u2", goal: "Second unit", status: "todo" },
      ],
    }),
  );
  mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
  writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({ projects: {}, work: {}, events: [], opLog: {}, opOrder: [], pending: {} }));
  const teamsConfig = { teams: [{ id: "site", name: "Site", paths: [dir], lanes: [{ id: "art", name: "Art" }] }] };

  const st = schedulerStatus({
    homeDir: dir,
    rootDir: dir,
    teamsConfig,
    readProposalsFn: () => ({
      proposals: [
        { id: "p1", title: "Dep promise", promise: { kind: "deliver", dependencies: ["p0"] } },
      ],
    }),
    authorizePromiseFn: (_t, _l, id) => id === "p1"
      ? { authorized: true, revision: 1, kind: "deliver", proposal: { id: "p1", title: "Dep promise", revision: 1, promise: { kind: "deliver", dependencies: ["p0"] } } }
      : { authorized: false },
  });

  assert.deepEqual(st.promises[0].dependencies, ["p0"]);
  assert.deepEqual(st.laneNext["site/art"].find(u => u.id === "u1")?.dependsOn, ["u0"]);
  assert.equal("dependsOn" in st.laneNext["site/art"].find(u => u.id === "u2"), false);
});
