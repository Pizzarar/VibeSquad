import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupCategory, groupFeatures } from "../src/featureGroups.ts";

const P = "site";
const now = Date.parse("2026-12-24T20:00:00Z");
const ago = (h) => now - h * 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const wt = (unit) => `/home/x/.vibesquad/worktrees/${P}/${unit}`;
const worker = (id, labels = {}, over = {}) => ({
  agent: { id, status: "running", title: null, createdAt: iso(ago(5)), updatedAt: iso(now), labels: { profile: "Implement", ...labels }, cwd: "/x", ...over },
  kind: "worker", agentType: "implement", attention: null,
});
const work = (workId, state, over = {}) => ({ workId, project: P, lane: "core", state, ...over });
const promise = (id, title, over = {}) => ({ project: P, lane: "core", proposalId: id, title, revision: 1, state: "in-progress", workIds: [], ...over });
const unit = (name, over = {}) => ({ unit: name, feature: null, kind: null, writerStartAt: ago(9), lastEventAt: ago(3), landedAt: null, landedSha: null, ...over });

function build({ members = [], lanes, history = [], ...status } = {}) {
  const defs = lanes ?? [{ id: "core", name: "Core" }];
  const feed = {
    projectId: P, pending: [], now,
    status: { projects: {}, work: [], ...status, history: { generatedAt: now, units: history } },
    history: { generatedAt: now, units: history },
    views: [{ team: { id: P, lanes: defs }, lanes: defs.map((lane, i) => ({ lane, members: i === 0 ? members : [] })) }],
  };
  const timing = buildFeatureTimelineTiming(feed);
  return { timing, out: groupFeatures(timing, feed) };
}
const brief = (g) => ({ by: g.groupedBy, title: g.title, states: g.pieces.map((p) => p.state).sort() });

test("empty feed gives no features and zero counts", () => {
  const timing = buildFeatureTimelineTiming({ status: null, projectId: P, pending: [], views: [], now });
  for (const extra of [undefined, {}, { status: null, views: [], projectId: P, history: null }]) {
    assert.deepEqual(groupFeatures(timing, extra), { groups: [], live: [], counts: { moving: 0, frozen: 0, waiting: 0, builtNotLive: 0, planned: 0 }, pieceTotal: 0 });
  }
});

test("one feature label on three worktrees is one feature of three pieces", () => {
  const { timing, out } = build({ members: [
    worker("a", { feature: "New Timeline" }, { cwd: wt("tl-page") }),
    worker("b", { feature: " new  timeline " }, { cwd: wt("tl-group") }),
    worker("c", { feature: "New Timeline" }, { cwd: wt("tl-try"), status: "idle" }),
  ] });
  assert.equal(timing.timeline.shown.length, 1);
  assert.equal(out.groups.length, 1);
  assert.deepEqual(brief(out.groups[0]), { by: "feature", title: "New Timeline", states: ["building", "building", "idle"] });
  assert.equal(out.groups[0].statusLine, "2 building, 1 idle");
  assert.equal(out.pieceTotal, 3);
  assert.deepEqual(out.counts, { moving: 1, frozen: 0, waiting: 0, builtNotLive: 0, planned: 0 });
});

test("writer, reviewer and replacement on one unit are one piece", () => {
  const { out } = build({ members: [
    worker("w", { feature: "Login" }, { cwd: wt("login") }),
    worker("w2", { feature: "Login" }, { cwd: wt("login") }),
    { ...worker("r", { feature: "Login", profile: "Review" }, { cwd: wt("login") }), agentType: "review" },
  ] });
  assert.equal(out.pieceTotal, 1);
  assert.deepEqual([...out.groups[0].pieces[0].agentIds].sort(), ["r", "w", "w2"]);
});

test("a worker and its work item are one piece; a promise's work items are its pieces", () => {
  const { out } = build({
    promises: [promise("prop-1", "Pay by card", { workIds: ["card-form", "card-api"] })],
    work: [
      work("card-form", "running", { nextAction: "Build the form", dispatch: { attempts: [{ ts: iso(ago(1)), outcome: "written", agentId: "a" }] } }),
      work("card-api", "running", { nextAction: "Build the API", dispatch: { attempts: [{ ts: iso(ago(1)), outcome: "written", agentId: "b" }] } }),
    ],
    members: [worker("a", { unit: "card-form" }), worker("b", { unit: "card-api" })],
  });
  assert.equal(out.groups.length, 1);
  assert.deepEqual(brief(out.groups[0]), { by: "promise", title: "Pay by card", states: ["building", "building"] });
  assert.deepEqual(out.groups[0].pieces.map((p) => p.agentIds), [["b"], ["a"]]);
});

test("promise beats a feature label that disagrees, and the bare promise is not an extra piece", () => {
  const { out } = build({
    promises: [promise("prop-1", "Pay by card")],
    members: [worker("a", { "vs.promise-ref": "proposal:prop-1", feature: "Something else" }, { cwd: wt("card") })],
  });
  assert.equal(out.groups.length, 1);
  assert.deepEqual(brief(out.groups[0]), { by: "promise", title: "Pay by card", states: ["building"] });
});

test("similar wording never groups, and lane-mates are separate features", () => {
  const { out } = build({
    members: [worker("a", { feature: "Timeline" }, { cwd: wt("t1") }), worker("b", { feature: "Timeline page" }, { cwd: wt("t2") })],
    laneNext: { [`${P}/core`]: [{ id: "revamp-home", goal: "Revamp home", status: "todo" }, { id: "revamp-try", goal: "Revamp try", status: "todo" }] },
  });
  assert.equal(out.groups.length, 4);
  assert.deepEqual(out.groups.map((g) => g.groupedBy), ["feature", "feature", "plan", "plan"]);
  assert.deepEqual(out.counts, { moving: 2, frozen: 0, waiting: 0, builtNotLive: 0, planned: 2 });
});

test("history adds the built and live units of a feature on the page; a landed feature goes to live", () => {
  const { out } = build({
    members: [worker("a", { feature: "Gallery" }, { cwd: wt("g-now") })],
    history: [
      unit("g-now", { feature: "Gallery" }),
      unit("g-built", { feature: "Gallery", builtAt: ago(3) }),
      unit("g-live", { feature: "gallery", landedAt: ago(30), landedSha: "a".repeat(40), lastEventAt: ago(31), writerStartAt: ago(40) }),
      unit("g-check", { feature: "Gallery", nothingToLand: true }),
      unit("done", { feature: "Dark mode", landedAt: ago(2), landedSha: "b".repeat(40) }),
    ],
  });
  assert.deepEqual(brief(out.groups[0]), { by: "feature", title: "Gallery", states: ["building", "built", "live"] });
  assert.equal(out.groups[0].builtCount, 2);
  assert.equal(out.groups.length, 1);
  assert.deepEqual(out.live.map((g) => [g.title, g.statusLine, g.live]), [["Dark mode", "Live", true]]);
});

test("a feature with only built units reads as built, not live, one piece per unit", () => {
  const { out } = build({ history: [unit("a1", { feature: "Usage", builtAt: ago(3) }), unit("a2", { feature: "Usage", builtAt: ago(4) })] });
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].statusLine, "All built, not live yet");
  assert.deepEqual(out.groups[0].pieces.map((p) => p.rowKey), ["feat:usage", "feat:usage"]);
  assert.equal(out.counts.builtNotLive, 1);
});

test("idle workers show only with a recorded label, a visible lane and recent activity", () => {
  const idle = (id, labels, over = {}) => worker(id, labels, { status: "idle", updatedAt: iso(ago(4)), ...over });
  const { out } = build({ members: [
    idle("plain", {}), idle("treeonly", {}, { cwd: wt("tree") }), idle("labelled", { feature: "Search" }, { cwd: wt("search") }),
    idle("ancient", { feature: "Old thing" }, { updatedAt: iso(ago(24 * 10)) }),
  ] });
  assert.deepEqual(out.groups.map(brief), [{ by: "feature", title: "Search", states: ["idle"] }]);
  const hidden = build({ lanes: [{ id: "core", name: "Core", hidden: true }], members: [idle("labelled", { feature: "Search" })] });
  assert.equal(hidden.out.groups.length, 0);
});

test("an idle worker on a planned unit joins it rather than doubling it", () => {
  const { out } = build({
    laneNext: { [`${P}/core`]: [{ id: "search-box", goal: "Search box", status: "todo" }] },
    members: [worker("a", { unit: "search-box" }, { status: "idle", updatedAt: iso(ago(1)) })],
  });
  assert.equal(out.pieceTotal, 1);
  assert.deepEqual(brief(out.groups[0]), { by: "plan", title: "Search box", states: ["idle"] });
});

test("an owner ask on one of several units keeps the feature waiting and is counted once", () => {
  const asking = worker("b", { feature: "Shop" }, { cwd: wt("s2"), status: "idle" });
  asking.attention = { tone: "permission", reason: "Pick a colour" };
  const { timing, out } = build({ members: [worker("a", { feature: "Shop" }, { cwd: wt("s1") }), asking] });
  assert.equal(timing.timeline.shown[0].state, "needs-owner");
  assert.deepEqual(brief(out.groups[0]).states, ["building", "waiting"]);
  assert.equal(groupCategory(out.groups[0]), "waiting");
  assert.deepEqual(out.counts, { moving: 0, frozen: 0, waiting: 1, builtNotLive: 0, planned: 0 });
});

test("without the feed the rows still show, one piece each", () => {
  const { timing } = build({ members: [worker("a", { feature: "Shop" }, { cwd: wt("s1") }), worker("b", { feature: "Shop" }, { cwd: wt("s2") })] });
  const out = groupFeatures(timing);
  assert.equal(out.pieceTotal, 1);
  assert.equal(out.groups[0].groupedBy, "feature");
});

test("order: moving, frozen or waiting, begun, built, not started; the same whatever order the workers arrive in", () => {
  const members = [worker("m2", { feature: "Zebra" }, { cwd: wt("z") }), worker("m1", { feature: "Apple" }, { cwd: wt("a") }),
    worker("i", { feature: "Idle one" }, { cwd: wt("i"), status: "idle" })];
  const rest = {
    history: [unit("b", { feature: "Built one", builtAt: ago(3) })],
    work: [work("held-1", "held", { heldAt: iso(ago(1)), nextAction: "Held one" })],
    laneNext: { [`${P}/core`]: [{ id: "later", goal: "Later", status: "todo" }, { id: "after", goal: "After", status: "todo" }] },
  };
  const titles = (ms) => build({ members: ms, ...rest }).out.groups.map((g) => g.title);
  assert.deepEqual(titles(members), ["Apple", "Zebra", "Held one", "Idle one", "Built one", "Later", "After"]);
  assert.deepEqual(titles([...members].reverse()), titles(members));
});

test("counts add up to the features and use groupCategory", () => {
  const { out } = build({ members: [worker("a", { feature: "A" }), worker("b", { feature: "B" })], history: [unit("c", { feature: "C", builtAt: ago(2) })] });
  assert.equal(Object.values(out.counts).reduce((a, b) => a + b, 0), out.groups.length);
  for (const [k, v] of Object.entries(out.counts)) assert.equal(out.groups.filter((g) => groupCategory(g) === k).length, v);
});
