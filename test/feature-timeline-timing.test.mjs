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
  HOUR_MS,
  median,
  MIN_ESTIMATE_SAMPLES,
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

test("lastSignAt and frozenMs reflect errored and stalled rows only", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 16, 0, 0);
  const freshTs = now - 30_000;
  const stalledTs = now - (STALL_THRESHOLD_MS + 10_000);
  const erroredTs = now - 12 * MIN;

  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-fresh", "core", "active", {
          nextAction: "Fresh worker",
          dispatch: { attempts: [{ ts: iso(now - 20 * MIN), agentId: "a-fresh" }] },
          updatedAt: iso(freshTs),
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
          member(agent("a-stalled", { updatedAt: iso(stalledTs) })),
        ],
      }]),
    ],
    now,
  });

  assert.equal(res.rows["work:w-fresh"].frozenMs, null);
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
  assert.equal(res5.rows["work:w-under"].estimate.projectedEndMs, now + 30 * MIN);
  assert.equal(res5.rows["work:w-long"].estimate.bucket, "longer than usual");
  assert.equal(res5.rows["work:w-long"].estimate.projectedEndMs, null);
  assert.equal(res5.rows["work:w-other-kind"].estimate.bucket, null);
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
  assert.equal(res.rows["work:a"].estimate.bucket, "under an hour");
  assert.equal(res.rows["work:b"].estimate.bucket, "under an hour");
});

test("gaps emit row-12 real signals only (unassigned hits, errored without retry, empty coming with ideas)", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 15, 0, 0);
  const res = buildFeatureTimelineTiming({
    status: status({
      work: [
        work("w-ok", "core", "active", { nextAction: "Drawer layout fix" }),
        work("w-err-no-retry", "core", "blocked", { nextAction: "Broken task", blockReason: "failed" }),
        work("w-err-retrying", "core", "blocked", {
          nextAction: "Retrying task",
          blockReason: "retrying",
          dispatch: { attempts: [{ ts: iso(now - MIN), outcome: "" }] },
        }),
      ],
    }),
    projectId: P,
    pending: [],
    views: [view([{ lane: laneDef("core"), members: [] }])],
    now,
    hits: [
      { id: "hit-linked", title: "Issue with Drawer layout fix" },
      { id: "hit-free", title: "Unrelated button crash" },
    ],
    unplacedIdeas: 3,
  });
  assert.deepEqual(
    res.gaps.map(g => ({ kind: g.kind, actionLabel: g.actionLabel, refId: g.refId })),
    [
      { kind: "unassigned-hit", actionLabel: "Plan it", refId: "hit-free" },
      { kind: "errored-no-retry", actionLabel: "Ask what happened", refId: "work:w-err-no-retry" },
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
