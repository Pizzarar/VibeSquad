import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureDetailModel, featureStageFor } from "../src/featureDetailLogic.ts";
import { buildFeatureTimeline, OPEN_ROW_MS } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming, HOUR_MS } from "../src/featureTimelineTiming.ts";
import { buildProjectFeatureRows } from "../src/homePortfolio.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

// Dec 23: "Onechat pilot dryrun" showed "Frozen 122h" though its branch had merged. One crashed reviewer (server status "error") was
// never archived, and the page ignored the recorded landing of any row that was not already done.
const P = "site";
const NOW = Date.parse("2026-12-24T02:13:00Z");
const LANDED = NOW - 122 * HOUR_MS;
const iso = ms => new Date(ms).toISOString();
const wt = unit => `/home/x/.vibesquad/worktrees/Site/${unit}`;
const crashed = (over = {}) => ({
  id: "rev", status: "error", title: "Stu9 · Review pilot dryrun", createdAt: iso(LANDED - HOUR_MS), updatedAt: iso(LANDED - 60_000),
  labels: { role: "worker", profile: "Review" }, cwd: wt("pilot-dryrun"), ...over,
});
const unit = (over = {}) => ({
  unit: "pilot-dryrun", feature: null, kind: null, writerStartAt: LANDED - 2 * HOUR_MS, lastEventAt: LANDED - 30_000,
  landedAt: LANDED, landedSha: "abc1234", ...over,
});
function build(agents, units, statusOver = {}) {
  const members = agents.map(agent => ({
    agent, kind: agent.labels.role === "lead" ? "lead" : "worker", agentType: agent.labels.profile === "Review" ? "review" : "implement",
    attention: agent.status === "error" ? { tone: "error", reason: "error" } : null,
  }));
  const lane = { id: "core", name: "core" };
  const views = [{ team: { id: P, lanes: [lane] }, lanes: [{ lane, members }], members }];
  const status = { projects: {}, work: [], history: { generatedAt: NOW, units }, ...statusOver };
  const input = { status, projectId: P, pending: [], views, now: NOW };
  return { base: buildFeatureTimeline(input), t: buildFeatureTimelineTiming({ ...input, history: status.history }) };
}
const KEY = "wt:site/pilot-dryrun";
const open = r => [...r.shown, ...r.quiet].find(x => x.key === KEY);

test("a crashed reviewer on work that has since merged is a finished row, not a frozen one", () => {
  const { base, t } = build([crashed()], [unit()]);
  assert.equal(open(base), undefined, "the pages that read the plain feed agree");
  assert.equal(open(t.timeline), undefined);
  const row = t.finishedRows.find(r => r.key === KEY);
  assert.equal(row?.endedAt, LANDED);
  assert.equal(row?.liveWord, "Live since");
  assert.equal(t.rows[KEY].frozenMs, null);
  assert.equal(t.rows[KEY].startedAt, LANDED - 2 * HOUR_MS);
  assert.deepEqual(t.gaps, [], "no '… stopped' note for shipped work");
});

const staysOpen = (name, agents, units, state = "errored", over) => test(name, () => {
  const { base, t } = build(agents, units, over);
  assert.equal(open(base)?.state, state);
  assert.equal(open(t.timeline)?.state, state);
  assert.equal(t.finishedRows.some(r => r.key === KEY), false);
  if (state === "errored") assert.ok(t.rows[KEY].frozenMs > 0, "a real freeze keeps showing");
});
// A crash with no landing keeps its row for OPEN_ROW_MS only, so these three crashed two days ago.
const RECENT = NOW - 48 * HOUR_MS;
const crashedAt = (at, over = {}) => crashed({ createdAt: iso(at - HOUR_MS), updatedAt: iso(at - 60_000), ...over });
const unitAt = (at, over = {}) => unit({ writerStartAt: at - 2 * HOUR_MS, lastEventAt: at - 30_000, landedAt: at, ...over });
const UNLANDED = { landedAt: null, landedSha: null };
staysOpen("no landing recorded: still frozen", [crashedAt(RECENT)], [unitAt(RECENT, UNLANDED)]);
staysOpen("no history at all: still frozen", [crashedAt(RECENT)], [], "errored", { history: null });
staysOpen("another unit's landing proves nothing", [crashedAt(RECENT)], [unitAt(RECENT, { unit: "pilot-dryrun-2" })]);
staysOpen("a landing at the same instant as the last activity is not later", [crashed({ updatedAt: iso(LANDED) })], [unit()]);
staysOpen("the crash came after the merge: still frozen", [crashed({ updatedAt: iso(LANDED + HOUR_MS) })], [unit()]);
staysOpen("work that resumed after the merge stays live", [crashed(), crashed({ id: "w2", status: "running", updatedAt: iso(NOW), labels: { role: "worker", profile: "Implement" } })], [unit()], "running");
staysOpen("an idle worker in the same worktree was active after the merge", [crashed(), crashed({ id: "w2", status: "idle", updatedAt: iso(LANDED + HOUR_MS), labels: { role: "worker", profile: "Implement" } })], [unit()]);
staysOpen("a later run of the same unit has not landed", [crashed()], [unit(), unit({ writerStartAt: LANDED + HOUR_MS, lastEventAt: LANDED + 2 * HOUR_MS, landedAt: null, landedSha: null })]);
test("an agent with no recorded activity cannot be judged, so its row stays", () => {
  assert.equal(open(build([crashed({ updatedAt: null })], [unit()]).base)?.state, "errored");
});

test("a feature row waits for every worktree of the feature to land", () => {
  const labels = { role: "worker", profile: "Implement", feature: "Pilot" };
  const agents = [crashed({ labels }), crashed({ id: "w2", status: "idle", labels, cwd: wt("pilot-b") })];
  const find = r => [...r.base.shown, ...r.base.quiet].find(x => x.key === "feat:pilot");
  assert.equal(find(build(agents, [unit()]))?.state, "errored");
  const both = build(agents, [unit(), unit({ unit: "pilot-b", landedAt: LANDED + 1000, landedSha: "def5678" })]);
  assert.equal(find(both), undefined);
  assert.equal(both.t.finishedRows.find(r => r.key === "feat:pilot")?.endedAt, LANDED + 1000);
});

test("a stopped work row finishes only on its own work id", () => {
  const work = [{ workId: "w-1", project: P, lane: "core", state: "parked", nextAction: "Ship the pilot", updatedAt: iso(LANDED - HOUR_MS), retired: { outcome: "failed", reason: "crashed", ts: iso(LANDED - HOUR_MS) } }];
  const has = r => [...r.base.shown, ...r.base.quiet].some(x => x.key === "work:w-1");
  assert.equal(has(build([], [unit()], { work })), true);
  const done = build([], [unit({ workId: "w-1" })], { work });
  assert.equal(has(done), false);
  assert.equal(done.t.finishedRows.filter(r => r.key === "work:w-1").length, 1);
});

test("a feature that landed today shows once", () => {
  const at = NOW - HOUR_MS;
  const { t } = build([crashed({ createdAt: iso(at - HOUR_MS), updatedAt: iso(at - 60_000) })], [unit({ feature: "Pilot, long name", landedAt: at, lastEventAt: at - 1 })]);
  assert.equal(t.finishedRows.length + t.landedTodayRows.length, 1);
  assert.equal(t.finishedToday, 1);
});

// Finished means everything known to belong to the row has landed, including units whose agents were archived (their only trace is history).
const FEAT = { role: "worker", profile: "Review", feature: "Pilot" };
const rowsOf = r => [...r.t.timeline.shown, ...r.t.timeline.quiet].map(x => `${x.key} ${x.state}`);
const doneOf = r => [...r.t.finishedRows, ...r.t.landedTodayRows].map(x => x.key);
test("a feature stays open while a unit with archived agents has not landed", () => {
  const agents = [crashed({ labels: FEAT })];
  const sib = over => unit({ unit: "pilot-b", feature: "pilot ", landedSha: "def5678", ...over });
  const mixed = build(agents, [unit({ feature: "Pilot" }), sib({ landedAt: null, landedSha: null })]);
  assert.deepEqual([rowsOf(mixed), doneOf(mixed)], [["feat:pilot errored"], []]);
  const later = build(agents, [unit({ feature: "Pilot" }), sib({ lastEventAt: LANDED + HOUR_MS })]);
  assert.deepEqual([rowsOf(later), doneOf(later)], [["feat:pilot errored"], []], "activity after the sibling landed");
  const both = build(agents, [unit({ feature: "Pilot" }), sib({ landedAt: LANDED + 5000 })]);
  assert.deepEqual([rowsOf(both), doneOf(both)], [[], ["feat:pilot"]]);
  assert.equal(both.t.finishedRows[0].endedAt, LANDED + 5000);
  const other = build(agents, [unit({ feature: "Pilot" }), sib({ feature: "Other", landedAt: null, landedSha: null })]);
  assert.deepEqual(doneOf(other), ["feat:pilot"], "another feature's unit does not hold it");
});

const parked = (over = {}) => ({ workId: "w-1", project: P, lane: "core", state: "parked", nextAction: "Ship the pilot", updatedAt: iso(LANDED - HOUR_MS), retired: { outcome: "failed", reason: "crashed", ts: iso(LANDED - HOUR_MS) }, ...over });
test("a work item stays open until every one of its units has landed", () => {
  const b = over => unit({ unit: "pilot-b", workId: "w-1", landedSha: "def5678", ...over });
  const run = (units, w = {}) => doneOf(build([], units, { work: [parked(w)] }));
  assert.deepEqual(run([unit({ workId: "w-1" }), b({ landedAt: null, landedSha: null, lastEventAt: LANDED - HOUR_MS })]), []);
  assert.deepEqual(run([unit({ workId: "w-1" }), b({ landedAt: LANDED + 5000 })]), ["work:w-1"]);
  assert.deepEqual(run([unit({ workId: "w-1" }), b({ landedAt: LANDED + 5000 })], { updatedAt: iso(LANDED + 1000) }), ["work:w-1"], "the record changed before the last landing");
  assert.deepEqual(run([unit({ workId: "w-1" })], { updatedAt: iso(LANDED + 1000) }), []);
  // A unit known only through the attempt that ran it.
  const viaAttempt = { dispatch: { attempts: [{ agentId: "rn-b", ts: iso(LANDED - HOUR_MS) }] } };
  assert.deepEqual(run([unit({ workId: "w-1" }), unit({ unit: "pilot-b", agentId: "rn-b", landedAt: null, landedSha: null })], viaAttempt), []);
  // The merge of a worktree reused by other work says nothing about this one.
  assert.deepEqual(run([unit({ workId: "w-1", landedAt: null, landedSha: null }), unit({ workId: "w-2" })]), []);
});

// Dec 24: "Final mock pages" read "Live since" with 20 of its 23 units not landed; no agent was left in the roster.
test("a feature that landed one unit today stays open while another has not, with no agents left", () => {
  const at = NOW - HOUR_MS;
  const u = (name, over = {}) => unit({ unit: name, feature: "Mock pages", landedAt: at, lastEventAt: at - 1000, writerStartAt: at - HOUR_MS, landedSha: `${name}1234567`, ...over });
  const none = { landedAt: null, landedSha: null };
  const idle = r => r.t.timeline.quiet.map(x => [x.key, x.name, x.state]);
  const mixed = build([], [u("aaa"), u("bbb", { feature: "mock  pages", ...none })]);
  assert.deepEqual([idle(mixed), doneOf(mixed)], [[["feat:mock pages", "Mock pages", "idle"]], []]);
  assert.deepEqual(mixed.base.quiet.map(x => x.key), ["feat:mock pages"], "the detail page reads the plain feed");
  assert.equal(mixed.t.rows["feat:mock pages"].frozenMs, null);
  const late = build([], [u("aaa"), u("bbb", { lastEventAt: at + 1000 })]);
  assert.deepEqual([idle(late).length, doneOf(late)], [1, []], "a unit was active after it landed");
  const all = build([], [u("aaa"), u("bbb", { landedAt: at - HOUR_MS, lastEventAt: at - 2 * HOUR_MS })]);
  assert.deepEqual([idle(all), doneOf(all)], [[], ["unit:aaa"]]);
  const unnamed = build([], [u("aaa"), u("bbb", { feature: null, ...none })]);
  assert.deepEqual([idle(unnamed), doneOf(unnamed)], [[], ["unit:aaa"]], "a unit with no feature name holds nothing");
  // The open unit already has its own row: no second row, and still not finished.
  const shown = build([crashed({ cwd: wt("bbb") })], [u("aaa"), u("bbb", none)]);
  assert.deepEqual([rowsOf(shown), doneOf(shown)], [["wt:site/bbb errored"], []]);
});

const laneUnit = (status = "todo") => ({ "site/core": [{ id: "pilot-dryrun", goal: "Pilot dry run", status }] });
const page = r => [...rowsOf(r), ...r.base.coming.map(x => x.key)];
test("a unit its lane still lists as open or blocked is not finished, and shows once", () => {
  for (const status of ["todo", "running"]) {
    const queued = build([crashed()], [unit()], { laneNext: laneUnit(status) });
    assert.deepEqual([page(queued), doneOf(queued)], [["unit:pilot-dryrun errored"], []], status);
  }
  const blocked = build([crashed()], [unit()], { laneBlocked: laneUnit("blocked") });
  assert.deepEqual([page(blocked), doneOf(blocked)], [["unit:pilot-dryrun errored"], []]);
});

const promise = (over = {}) => ({ project: P, lane: "core", proposalId: "p-1", revision: 1, title: "Pilot promise", state: "landed", landedSha: "abc1234", landedAt: iso(LANDED + 24 * HOUR_MS), workIds: [], ...over });
test("one landing gives one finished row", () => {
  const work = [{ workId: "w-1", project: P, lane: "core", state: "done", nextAction: "Ship the pilot", publish: { state: "published", sha: "abc1234", finishedAt: iso(LANDED) } }];
  assert.deepEqual(doneOf(build([crashed()], [unit()], { work })), ["work:w-1"]);
  assert.deepEqual(doneOf(build([crashed()], [unit()], { promises: [promise()] })), ["promise:p-1"]);
  const other = [{ ...work[0], publish: { ...work[0].publish, sha: "fff9999" } }];
  assert.equal(doneOf(build([crashed()], [unit()], { work: other })).length, 2, "different landings stay apart");
  // The feature covers more than the promise: the feature row stays and nothing is lost.
  const wide = build([crashed({ labels: FEAT })], [unit({ feature: "Pilot" }), unit({ unit: "pilot-b", feature: "Pilot", landedSha: "def5678" })], { promises: [promise()] });
  assert.deepEqual(doneOf(wide), ["feat:pilot"]);
});

test("a crashed reviewer of a landed promise does not keep it open", () => {
  const labels = { role: "worker", profile: "Review", "vs.promise-ref": "proposal:p-1" };
  const run = (units, p = {}, agent = {}) => { const r = build([crashed({ labels, ...agent })], units, { promises: [promise(p)] }); return [rowsOf(r), doneOf(r)]; };
  const open = [["promise:p-1 errored"], []];
  assert.deepEqual(run([unit()]), [[], ["promise:p-1"]]);
  assert.deepEqual(run([unit()], {}, { cwd: "/elsewhere" }), [[], ["promise:p-1"]]);
  assert.deepEqual(run([unit()], { state: "in-progress", landedSha: null }), open);
  assert.deepEqual(run([unit()], {}, { updatedAt: iso(LANDED + HOUR_MS) }), open, "it crashed after the merge, before the late stamp");
  assert.deepEqual(run([unit(), unit({ unit: "pilot-b", promiseId: "p-1", landedAt: null, landedSha: null })]), open, "another unit of the promise is open");
});

test("a crash with no landing leaves the page after three days, unless recorded work is still open", () => {
  const edge = NOW - OPEN_ROW_MS;
  const at = (ms, over) => crashed({ createdAt: iso(ms - HOUR_MS), updatedAt: iso(ms), ...over });
  const cases = (ms, over) => [
    build([at(ms, over)], [unitAt(ms, UNLANDED)]),
    build([at(ms, over)], [], { history: null }),
    build([at(ms, over)], [unitAt(ms, { unit: "pilot-dryrun-2" })]),
  ].map(r => [rowsOf(r), doneOf(r).filter(k => k === KEY || k === "feat:pilot"), r.t.gaps.length]);
  for (const [, done] of cases(edge)) assert.deepEqual(done, []);
  assert.deepEqual(cases(edge).map(c => c[0]), Array(3).fill([`${KEY} errored`]));
  assert.deepEqual(cases(edge - 1), Array(3).fill([[], [], 0]));
  assert.deepEqual(cases(edge - 1, { labels: FEAT }), Array(3).fill([[], [], 0]), "a feature name alone is not recorded work");
  const old = at(edge - 1), units = [unitAt(edge - 1, UNLANDED)];
  const lead = crashed({ id: "lead", status: "running", updatedAt: iso(NOW), labels: { role: "lead" }, cwd: "/x" });
  assert.deepEqual(rowsOf(build([old, lead], units)), [], "a working lead does not revive it");
  assert.deepEqual(rowsOf(build([at(edge - 1, { cwd: "/x" })], [])), [], "a crash outside any worktree");
  assert.deepEqual(rowsOf(build([old], units, { laneNext: laneUnit() })), ["unit:pilot-dryrun errored"], "a lane task keeps it");
  const labels = { role: "worker", profile: "Review", "vs.promise-ref": "proposal:p-1" };
  const open = promise({ state: "in-progress", landedSha: null, landedAt: null });
  assert.deepEqual(rowsOf(build([at(edge - 1, { labels })], units, { promises: [open] })), ["promise:p-1 errored"], "an open promise keeps it");
});

test("finished work keeps its finished row while its lead is working", () => {
  const lead = crashed({ id: "lead", status: "running", updatedAt: iso(NOW), labels: { role: "lead" }, cwd: "/x" });
  const r = build([crashed(), lead], [unit()]);
  assert.deepEqual([rowsOf(r), doneOf(r)], [[], [KEY]]);
});

// A unit that landed through a join branch has a landing time and no sha of its own.
test("a feature whose units landed through a join is finished once, and a narrower promise does not replace it", () => {
  const join = { landedAt: LANDED + 1000, landedSha: null };
  const agents = [crashed({ labels: FEAT })];
  const units = [unit({ feature: "Pilot" }), unit({ unit: "pilot-b", feature: "Pilot", ...join })];
  assert.deepEqual(doneOf(build(agents, units)), ["feat:pilot"]);
  assert.deepEqual(doneOf(build(agents, units, { promises: [promise()] })), ["feat:pilot"], "the promise covers one unit of two");
  assert.deepEqual(doneOf(build(agents, [units[0], unit({ unit: "pilot-b", feature: "Pilot", landedAt: null, landedSha: null })])), []);
});

// Dec 23, 10:23 PM ET: nine page workers had just finished and were archived, and their features vanished from the page.
const BUILT = NOW - 2 * HOUR_MS;
const waiting = (over = {}) => unit({ unit: "page-a", feature: "Page A", writerStartAt: BUILT - HOUR_MS, lastEventAt: BUILT + 60_000, landedAt: null, landedSha: null, builtAt: BUILT, ...over });
const quietOf = r => r.t.timeline.quiet.map(x => [x.key, x.state, x.reason]);
const BUILT_ROW = [["feat:page a", "idle", "Built, not live yet"]];
test("built work that is not live keeps its row after its agents are archived, with its real worked time", () => {
  const r = build([], [waiting()]);
  assert.deepEqual([quietOf(r), doneOf(r), r.t.timeline.shown], [BUILT_ROW, [], []]);
  const row = r.t.rows["feat:page a"];
  assert.deepEqual([row.startedAt, row.lastSignAt, row.endedAt, row.frozenMs], [BUILT - HOUR_MS, BUILT + 60_000, null, null]);
  assert.equal(r.t.finishedToday, 0);
  assert.deepEqual(r.t.gaps, []);
  assert.deepEqual(quietOf(build([], [waiting({ builtAt: null })])), [], "nothing committed: nothing to show");
  assert.deepEqual(quietOf(build([], [waiting({ feature: null })])), [], "no recorded feature name");
  const live = build([], [waiting({ builtAt: undefined, landedAt: NOW - HOUR_MS })]);
  assert.deepEqual([quietOf(live), doneOf(live)], [[], ["unit:page-a"]], "live: it moves to the finished rows");
});

test("Home and the Feature page say built, not live yet, not idle or being built", () => {
  const status = units => ({ projects: {}, work: [], history: { generatedAt: NOW, units } });
  const view = { team: { id: P, lanes: [] }, lanes: [], members: [] };
  const home = units => buildProjectFeatureRows({ projectId: P, scheduler: status(units), view, now: NOW }).map(r => [r.name, r.state, r.dotTone, r.rank]);
  assert.deepEqual(home([waiting()]), [["Page A", "built, not live yet", "hollow", 5.5]]);
  assert.deepEqual(home([waiting({ builtAt: null })]), [], "nothing committed: not called built");
  const page = live => buildFeatureDetailModel({ featureKey: "feat:page a", projectId: P, status: status([waiting()]), pending: [], view, now: NOW, live });
  const model = page(true);
  assert.deepEqual([model.found, model.stageId, model.stageTone, model.subtitle, model.holdUp],
    [true, "building", "done", "Built, not live yet. Nothing needed from you.", null]);
  assert.equal(page(false).subtitle, "Last known: Built, not live yet. Nothing needed from you.");

  const row = build([], [waiting()]).t.timeline.quiet[0];
  const stage = (over, timing) => featureStageFor({ activeRow: { ...row, ...over }, comingRow: null, finishedRow: null, timing, linkedWork: [], live: true }).subtitle;
  assert.match(stage({}, { isChecking: true }), /^Built, not live yet/, "built wins over a leftover check");
  assert.match(stage({ built: undefined }, { isChecking: true }), /^Being checked/);
  assert.doesNotMatch(stage({ state: "errored" }), /^Built, not live yet\. Nothing needed/, "a stopped row still reads as stopped");
});

test("built work stays past midnight and leaves three days after its last activity", () => {
  const old = ms => waiting({ writerStartAt: NOW - ms - HOUR_MS, lastEventAt: NOW - ms, builtAt: NOW - ms });
  assert.deepEqual(quietOf(build([], [old(OPEN_ROW_MS)])), BUILT_ROW);
  assert.deepEqual(quietOf(build([], [old(OPEN_ROW_MS + 1)])), []);
  const landedToo = build([], [unit({ unit: "page-b", feature: "Page A", landedAt: NOW - 30 * HOUR_MS, lastEventAt: NOW - 31 * HOUR_MS }), old(OPEN_ROW_MS + 1)]);
  assert.deepEqual([quietOf(landedToo), doneOf(landedToo)], [BUILT_ROW, []], "the feature's last activity counts, not only the open unit's");
});

test("work committed after a landing opens the feature again, with only the new work as its bar", () => {
  const before = unit({ unit: "page-a", feature: "Page A", writerStartAt: NOW - 20 * HOUR_MS, lastEventAt: NOW - 11 * HOUR_MS, landedAt: NOW - 10 * HOUR_MS });
  const r = build([], [before, waiting()]);
  assert.deepEqual([quietOf(r), doneOf(r), r.t.rows["feat:page a"].startedAt], [BUILT_ROW, [], BUILT - HOUR_MS]);
  const lead = build([], [{ ...before, builtAt: BUILT }]);
  assert.deepEqual([quietOf(lead), doneOf(lead)], [BUILT_ROW, []], "a commit no agent event covers");
});

test("built work that is still being worked on, or stopped, shows once as that", () => {
  const labels = { role: "worker", profile: "Implement", feature: "Page A" };
  const at = (status, updatedAt) => crashed({ status, labels, cwd: wt("page-a"), createdAt: iso(BUILT - HOUR_MS), updatedAt: iso(updatedAt) });
  assert.deepEqual(rowsOf(build([at("running", NOW)], [waiting()])), ["feat:page a running"]);
  assert.deepEqual(rowsOf(build([at("error", BUILT)], [waiting()])), ["feat:page a errored"]);
  assert.deepEqual(quietOf(build([at("idle", BUILT)], [waiting()])), BUILT_ROW);
});

test("a stopped review copy with nothing to land does not hold its feature open", () => {
  const landed = unit({ feature: "Pilot", landedAt: NOW - HOUR_MS, lastEventAt: NOW - 2 * HOUR_MS });
  const copy = over => unit({ unit: "copy", feature: "Pilot", writerStartAt: null, landedAt: null, landedSha: null, nothingToLand: true, ...over });
  const reviewer = status => crashed({ status, labels: FEAT, cwd: wt("copy") });
  assert.deepEqual(doneOf(build([], [landed, copy()])), ["unit:pilot-dryrun"]);
  assert.deepEqual(doneOf(build([reviewer("error")], [landed, copy()])), ["feat:pilot"]);
  assert.deepEqual(doneOf(build([reviewer("running")], [landed, copy()])), []);
  assert.deepEqual(doneOf(build([], [landed, copy({ nothingToLand: undefined })])), [], "a copy we know nothing about still holds it");
  assert.deepEqual(rowsOf(build([crashedAt(RECENT, { labels: FEAT, cwd: wt("copy") })], [copy()])), ["feat:pilot errored"], "nothing landed: nothing is finished");
});

test("the status reader passes on what is built and what has nothing to land", () => {
  const units = [waiting(), unit({ nothingToLand: true })];
  const parse = u => parseSchedulerStatus({ projects: {}, work: [], history: { generatedAt: NOW, units: u } }).history.units;
  assert.deepEqual(parse(units).map(u => [u.builtAt, u.nothingToLand]), [[BUILT, undefined], [undefined, true]]);
  assert.deepEqual(parse([{ ...units[0], builtAt: "soon", nothingToLand: "yes" }]).map(u => ["builtAt" in u, "nothingToLand" in u]), [[false, false]]);
});
