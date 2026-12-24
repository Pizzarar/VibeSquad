import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimelineTiming, gapsToShow, etWallTimeToUtcMs } from "../src/featureTimelineTiming.ts";
import { finishedSubLabel } from "../src/featureTimelineLogic.ts";

const now = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
const end = etWallTimeToUtcMs(2026, 12, 22, 19, 20, 0);
const iso = ms => new Date(ms).toISOString();
const views = [{ team: { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "ui", name: "UI" }] }, lanes: [{ lane: { id: "ui", name: "UI" }, members: [] }] }];
const build = ({ work = [], promises = [], units = [] }) => buildFeatureTimelineTiming({
  status: { projects: {}, work, promises }, projectId: "vibesquad", pending: [], views, now,
  history: { generatedAt: now, units },
});
const work = { workId: "w-rail", project: "vibesquad", lane: "ui", state: "done", nextAction: "Project rail folder grouping", publish: { state: "published", finishedAt: iso(end) } };
const promise = { project: "vibesquad", lane: "ui", proposalId: "p-rail", revision: 1, title: "Project rail folder grouping", state: "landed", landedAt: iso(end), landedSha: "abc1234", workIds: [] };
const unit = { unit: "w-rail", workId: "w-rail", feature: "Project rail folder grouping", writerStartAt: end - 3_600_000, lastEventAt: end, landedAt: end, landedSha: "abc1234" };

test("a finished feature with no recorded time reads Live, never a bare Live since", () => {
  assert.equal(finishedSubLabel("Live since", null), "Live");
  assert.equal(finishedSubLabel("Finished", null), "Finished");
  assert.equal(finishedSubLabel("Live since", "7:20 PM"), "Live since 7:20 PM");
});

test("history that ties a work record to its landed promise leaves one finished row", () => {
  const t = build({ work: [work], promises: [promise], units: [unit] });
  assert.deepEqual(t.finishedRows.map(r => r.key), ["work:w-rail"]);
  assert.equal(t.finishedToday, 1);
});

test("same-named finished features without a recorded link, or with different landings, stay separate", () => {
  assert.equal(build({ work: [work], promises: [promise] }).finishedRows.length, 2);
  const other = { ...work, publish: { ...work.publish, sha: "fff9999" } };
  assert.equal(build({ work: [other], promises: [promise], units: [unit] }).finishedRows.length, 2);
});

test("features landed today that only history knows get one row each", () => {
  const land = (unit, feature, minsAgo, sha) => ({ unit, workId: null, feature, writerStartAt: end - 3_600_000, lastEventAt: end - minsAgo * 60_000, landedAt: end - minsAgo * 60_000, landedSha: sha });
  const t = build({ units: [
    land("search-a", "Search as the front page", 50, "aaa1111"),
    land("search-b", "Search as front page", 10, "bbb2222"), // same feature, reworded
    land("wire-r2", "Wireframe", 5, "ccc3333"),
    land("wire-r2", "Wireframe: mock and build", 40, "ddd4444"), // same unit landed twice
    land("hub-x", "VibeSquad", 3, "eee5555"), // the project is not a feature
    land("no-name", null, 2, "fff6666"),
    land("old-one", "Landed yesterday", 60 * 30, "abc7777"),
  ] });
  assert.deepEqual(t.landedTodayRows.map(r => r.name).sort(), ["Search as front page", "Wireframe"]);
  const row = t.landedTodayRows.find(r => r.name === "Wireframe");
  assert.equal(row.endedAt, end - 5 * 60_000);
  assert.equal(t.rows[row.key].startedAt, end - 3_600_000);
});

test("a feature that landed a part today and is still being built stays one moving row", () => {
  const worker = { agent: { id: "w1", status: "running", title: null, createdAt: iso(end), updatedAt: iso(now), labels: { feature: "Search page" }, cwd: "/x" }, kind: "worker", agentType: "implement", attention: null };
  const t = buildFeatureTimelineTiming({
    status: { projects: {}, work: [], promises: [] }, projectId: "vibesquad", pending: [], now,
    views: [{ team: views[0].team, lanes: [{ lane: views[0].team.lanes[0], members: [worker] }] }],
    history: { generatedAt: now, units: [{ unit: "search-a", feature: "Search page", writerStartAt: end - 1000, lastEventAt: end, landedAt: end, landedSha: "aaa1111" }] },
  });
  assert.deepEqual([t.timeline.shown.map(r => r.name), t.landedTodayRows.length], [["Search page"], 0]);
});

test("stopped features come before unlinked reports in What looks missing", () => {
  const stopped = { workId: "w-stop", project: "vibesquad", lane: "ui", state: "parked", parkedAt: iso(end), nextAction: "Broken importer" };
  const hits = [1, 2, 3, 4].map(n => ({ id: `idea-${n}`, title: `Report ${n}`, createdAt: iso(end), buildTag: "1.0" }));
  const t = buildFeatureTimelineTiming({ status: { projects: {}, work: [stopped], promises: [] }, projectId: "vibesquad", pending: [], views, now, hits });
  assert.equal(t.gaps.filter(g => g.kind === "unassigned-hit").length, 4);
  const top = gapsToShow(t.gaps);
  assert.deepEqual([top.length, top[0].kind, top[0].refId, top[1].kind], [3, "errored-no-retry", "work:w-stop", "unassigned-hit"]);
});
