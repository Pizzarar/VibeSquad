import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { COMING_STATE_META, comingStateOf, groupCategory, groupFeatures } from "../src/featureGroups.ts";
import { buildFeatureDetailModel, featureStageFor } from "../src/featureDetailLogic.ts";
import { buildProjectFeatureRows } from "../src/homePortfolio.ts";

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

// --- Features recorded in the lane's plan (TASKS.json) ---
const plan = (id, status, over = {}) => ({ id, goal: `Goal ${id}`, status, feature: "New look", ...over });
const lane = (...units) => ({ [`${P}/core`]: units });
const only = (out) => { assert.equal(out.groups.length, 1, JSON.stringify(out.groups.map(brief))); return out.groups[0]; };
const stateOf = (g) => Object.fromEntries(g.pieces.map((p) => [p.title, p.state]));

test("plan units with one feature are one row: finished fills it, running with nobody on it is idle, todo is not started", () => {
  const { out } = build({
    laneNext: lane(plan("a", "running"), plan("b", "todo", { feature: " new  LOOK " }), plan("other", "todo", { feature: "New look 2" })),
    laneFeatureUnits: lane(plan("c", "done"), plan("d", "blocked")),
  });
  const g = out.groups.find((x) => x.key === "feature:new look");
  assert.equal(out.groups.length, 2, "a similar title stays its own feature");
  assert.deepEqual(stateOf(g), { "Goal a": "idle", "Goal b": "notStarted", "Goal c": "built", "Goal d": "frozen" });
  assert.equal(g.builtCount, 1);
  assert.equal(out.counts.moving, 0, "a running unit without a worker is not moving");
});

test("a finished unit is live only when history has its landing, by unit id or branch", () => {
  const { out } = build({
    laneNext: lane(plan("a", "todo")),
    laneFeatureUnits: lane(plan("c", "done", { branch: "br-c" }), plan("d", "done", { branch: "br-d" })),
    history: [unit("br-c", { landedAt: ago(30), landedSha: "a".repeat(40) }), unit("br-d", { landedAt: ago(30), builtAt: ago(3), landedSha: "b".repeat(40) })],
  });
  assert.deepEqual(stateOf(only(out)), { "Goal a": "notStarted", "Goal c": "live", "Goal d": "built" });
});

test("finished units alone never add a row, and units without a feature behave as before", () => {
  assert.equal(build({ laneFeatureUnits: lane(plan("c", "done")) }).out.pieceTotal, 0);
  const { out } = build({ laneNext: lane(plan("x", "running", { feature: undefined }), plan("y", "todo", { feature: undefined })) });
  assert.deepEqual(out.groups.map(brief), [{ by: "plan", title: "Goal y", states: ["notStarted"] }]);
});

test("a worker joins a unit by worktree, branch label or unit label, and the plan's feature beats its own label", () => {
  for (const [labels, over] of [[{}, { cwd: wt("br-a") }], [{ branch: "br-a" }, {}], [{ unit: "br-a" }, {}], [{ unit: "a" }, {}], [{ feature: "Wireframe page" }, { cwd: wt("br-a") }]]) {
    const { out } = build({ members: [worker("w", labels, over)], laneNext: lane(plan("a", "running", { branch: "br-a" }), plan("b", "running", { branch: "br-b" })) });
    const g = only(out);
    assert.deepEqual(stateOf(g), { "Goal a": "building", "Goal b": "idle" }, JSON.stringify(labels));
    assert.deepEqual(g.pieces.find((p) => p.title === "Goal a").agentIds, ["w"]);
  }
});

test("a similar branch, or a branch two units share, joins nothing", () => {
  const { out } = build({
    members: [worker("w", {}, { cwd: wt("br-a-2") }), worker("s", {}, { cwd: wt("shared") })],
    laneNext: lane(plan("a", "running", { branch: "br-a" }), plan("b", "running", { branch: "shared" }), plan("c", "running", { branch: "shared" })),
  });
  assert.deepEqual(stateOf(out.groups.find((g) => g.title === "New look")), { "Goal a": "idle", "Goal b": "idle", "Goal c": "idle" });
  assert.equal(out.groups.length, 3);
});

test("a check on a planned branch belongs to that unit; a parked worker does not undo a finished one", () => {
  const check = { ...worker("r", { feature: "Checks", profile: "Review" }, { cwd: wt("br-a") }), agentType: "review" };
  const parked = worker("p", { feature: "Old name" }, { cwd: wt("br-c"), status: "idle", updatedAt: iso(ago(1)) });
  const { out } = build({ members: [check, parked], laneNext: lane(plan("a", "running", { branch: "br-a" })),
    laneFeatureUnits: lane(plan("c", "done", { branch: "br-c" })), history: [unit("br-c", { landedAt: ago(20), landedSha: "c".repeat(40) })] });
  assert.deepEqual(stateOf(only(out)), { "Goal a": "checking", "Goal c": "live" });
});

test("a plan feature joins a matching worker label and a matching promise title", () => {
  const label = build({ members: [worker("w", { feature: "new look" }, { cwd: wt("extra") })], laneNext: lane(plan("a", "todo")) });
  assert.deepEqual(brief(only(label.out)).states, ["building", "notStarted"]);
  const promised = build({ promises: [promise("prop-1", "New Look")], laneNext: lane(plan("a", "todo"), plan("b", "running")), laneFeatureUnits: lane(plan("c", "done")) });
  assert.deepEqual(brief(only(promised.out)), { by: "promise", title: "New Look", states: ["built", "idle", "notStarted"] });
});

test("history that labels a planned unit's branch otherwise does not add a second row", () => {
  const { out } = build({ laneNext: lane(plan("a", "running", { branch: "br-a" })), history: [unit("br-a", { feature: "Gallery page", builtAt: ago(3) })] });
  assert.deepEqual(brief(only(out)), { by: "feature", title: "New look", states: ["idle"] });
});

test("one id in two lanes stays two units, and a hidden lane's units join a feature but never add one", () => {
  const lanes = [{ id: "core", name: "Core" }, { id: "ui", name: "UI" }, { id: "back", name: "Back", hidden: true }];
  const two = build({ lanes, laneNext: { [`${P}/core`]: [plan("same", "todo")], [`${P}/ui`]: [plan("same", "todo")], [`${P}/back`]: [plan("h", "todo")] } });
  assert.equal(only(two.out).pieces.length, 3);
  assert.equal(build({ lanes, laneNext: { [`${P}/back`]: [plan("h", "todo")] } }).out.groups.length, 0);
});

test("finished work is live only when its landing is recorded: finished only, live only, and both in one feature", () => {
  const done = (id, over = {}) => work(id, "done", { nextAction: `Work ${id}`, updatedAt: iso(ago(2)), ...over });
  const shipped = { publish: { state: "published", sha: "a".repeat(40), at: iso(ago(1)) } };
  const get = (...items) => build({ work: items }).out;

  const finished = get(done("w1"));
  assert.deepEqual(brief(only(finished)).states, ["built"]);
  assert.equal(finished.groups[0].statusLine, "All built, not live yet");
  assert.deepEqual([finished.live.length, finished.counts.builtNotLive], [0, 1]);

  const live = get(done("w2", shipped));
  assert.deepEqual([live.groups.length, live.live.map((g) => g.statusLine), live.counts.builtNotLive], [0, ["Live"], 0]);

  const both = build({ laneFeatureUnits: lane(plan("w1", "done"), plan("w2", "done")), work: [done("w1"), done("w2", shipped)] }).out;
  assert.deepEqual(stateOf(only(both)), { "Goal w1": "built", "Goal w2": "live" });
  assert.deepEqual([both.live.length, both.counts.builtNotLive], [0, 1]);
});

test("finished work whose landing history records only under its branch is live", () => {
  const { out } = build({ work: [work("w1", "done", { nextAction: "Work w1", updatedAt: iso(ago(2)) })],
    laneNext: lane(plan("w1", "running", { feature: undefined, branch: "br-1" })),
    history: [unit("br-1", { landedAt: ago(1), landedSha: "c".repeat(40) })] });
  assert.deepEqual([...out.groups, ...out.live].flatMap((g) => g.pieces.map((p) => p.state)), ["live"]);
});

test("each piece carries its own asks, and an ask no piece owns gets a piece of its own", () => {
  const asks = (id, unit, reason) => ({ ...worker(id, { feature: "Shop" }, { cwd: wt(unit), status: "idle" }), attention: { tone: "permission", reason } });
  const members = [asks("a", "s1", "Pick a colour"), asks("b", "s2", "Pick a size"), worker("c", { feature: "Shop" }, { cwd: wt("s3") })];
  const { timing, out } = build({ members });
  const idsOf = (g) => Object.fromEntries(g.pieces.map((p) => [p.key.split("#")[1] ?? "row", p.actionableItems.map((i) => i.id)]));
  assert.deepEqual(idsOf(only(out)), { s1: ["a"], s2: ["b"], s3: [] });

  const row = timing.timeline.shown[0];
  row.agentIds.push("lead");
  row.actionableItems.push({ kind: "ask-agent", id: "lead", text: "Which page first?" });
  const defs = [{ id: "core", name: "Core" }];
  const again = groupFeatures(timing, { projectId: P, views: [{ team: { id: P, lanes: defs }, lanes: [{ lane: defs[0], members }] }] });
  assert.deepEqual(idsOf(only(again)), { s1: ["a"], s2: ["b"], s3: [], row: ["lead"] });
  assert.equal(only(again).pieces.find((p) => p.agentIds.includes("lead")).state, "waiting");

  const single = build({ members: members.slice(0, 1) }).out;
  assert.deepEqual(only(single).pieces.map((p) => p.actionableItems.map((i) => i.id)), [["a"]]);
});

test("held work items of one promise each keep their own ask", () => {
  const held = (id, blockReason) => work(id, "held", { heldAt: iso(ago(1)), nextAction: `Work ${id}`, blockReason });
  const { out } = build({ promises: [promise("prop-1", "Pay by card", { workIds: ["w1", "w2"] })], work: [held("w1", "Ready for you to try"), held("w2", "Pick a colour")] });
  assert.deepEqual(only(out).pieces.map((p) => [p.state, p.actionableItems.map((i) => [i.id, i.text])]),
    [["waiting", [["w1", "Ready for you to try"]]], ["waiting", [["w2", "Pick a colour"]]]]);
});

test("a work item of a shared row with no agent reads as its record says: finished, live, not started or idle", () => {
  const items = [
    work("w-run", "running", { nextAction: "Run" }), work("w-done", "done", { nextAction: "Done" }), work("w-queued", "queued", { nextAction: "Queued" }),
    work("w-live", "done", { nextAction: "Shipped", publish: { state: "published", sha: "a".repeat(40) } }),
    work("w-landed", "done", { nextAction: "Landed" }), work("w-review", "evidence-ready", { nextAction: "Review" }),
  ];
  const history = [unit("w-landed", { landedAt: ago(1), landedSha: "d".repeat(40) })];
  const members = [worker("a", { unit: "w-run" })], defs = [{ id: "core", name: "Core" }];
  const { timing } = build({ members, work: items, history });
  const row = timing.timeline.shown.find((r) => r.agentIds.includes("a"));
  row.workIds = items.map((w) => w.workId);
  const out = groupFeatures(timing, { projectId: P, status: { projects: {}, work: items }, history: { generatedAt: now, units: history },
    views: [{ team: { id: P, lanes: defs }, lanes: [{ lane: defs[0], members }] }] });
  const states = Object.fromEntries([...out.groups, ...out.live].flatMap((g) => g.pieces).filter((p) => p.key.startsWith(`${row.key}#`)).map((p) => [p.key.split("#")[1], p.state]));
  assert.deepEqual(states, { "w-run": "building", "w-done": "built", "w-queued": "notStarted", "w-live": "live", "w-landed": "live", "w-review": "checking" });
});

test("one promise's finished work keeps each item's own state; the old rows keep their one row and its wording", () => {
  const done = (id, over = {}) => work(id, "done", { nextAction: `Work ${id}`, checkpoints: [{ ts: iso(ago(2)) }], ...over });
  const shipped = (id) => done(id, { publish: { state: "published", sha: "a".repeat(40), finishedAt: iso(ago(1)) } });
  const get = (items, over = {}) => {
    const { timing, out } = build({ promises: [promise("prop-1", "Pay by card", { workIds: items.map((w) => w.workId), ...over.promise })], work: items, history: over.history, members: over.members });
    const groups = [...out.groups, ...out.live];
    assert.equal(groups.length, 1, JSON.stringify(groups.map(brief)));
    return { states: stateOf(groups[0]), live: groups[0].live, line: groups[0].statusLine, count: out.pieceTotal,
      old: timing.finishedRows.map((r) => [r.key, r.name, r.liveWord, r.endedAt]), shown: timing.timeline.shown.length };
  };
  const L = "live", B = "built";

  // All shipped: live once the promise says it landed. Until then the open promise's own row holds the feature back.
  const landedPromise = { promise: { state: "landed", landedAt: iso(ago(1)) } };
  assert.equal(get([shipped("w1"), shipped("w2")]).live, false);
  assert.deepEqual(get([shipped("w1"), shipped("w2")], landedPromise), { states: { "Work w1": L, "Work w2": L }, live: true, line: "Live", count: 2,
    old: [["work:w1", "Work w1", "Live since", ago(1)]], shown: 0 });
  assert.deepEqual(get([done("w1"), done("w2")]), { states: { "Work w1": B, "Work w2": B }, live: false, line: "All built, not live yet", count: 2,
    old: [["work:w1", "Work w1", "Finished", ago(2)]], shown: 0 });
  // Either order: the first record names the old row, and must not name the other item's state.
  assert.deepEqual(get([shipped("w1"), done("w2")]), { states: { "Work w1": L, "Work w2": B }, live: false, line: "All built, not live yet", count: 2,
    old: [["work:w1", "Work w1", "Live since", ago(1)]], shown: 0 });
  assert.deepEqual(get([done("w1"), shipped("w2")]), { states: { "Work w1": B, "Work w2": L }, live: false, line: "All built, not live yet", count: 2,
    old: [["work:w1", "Work w1", "Live since", ago(2)]], shown: 0 });
  assert.deepEqual(get([shipped("w1"), done("w2"), work("w3", "running", { nextAction: "Work w3", dispatch: { attempts: [{ ts: iso(ago(1)), outcome: "written", agentId: "a" }] } })],
    { members: [worker("a", { unit: "w3", job: "Work w3" })] }), {
    states: { "Work w1": L, "Work w2": B, "Work w3": "building" }, live: false, line: "1 building, 1 built, 1 live", count: 3,
    old: [["work:w1", "Work w1", "Live since", ago(1)]], shown: 1 });

  // A landed promise ships all its items; a landing in history ships only the item it names, and not work built after it.
  assert.deepEqual(get([shipped("w1"), done("w2")], landedPromise).states, { "Work w1": L, "Work w2": L });
  const landing = (over = {}) => ({ history: [unit("w2", { workId: "w2", landedAt: ago(1), landedSha: "b".repeat(40), ...over })] });
  assert.deepEqual(get([done("w1"), done("w2")], landing()).states, { "Work w1": B, "Work w2": L });
  assert.deepEqual(get([done("w1"), done("w2")], landing({ builtAt: ago(0.5) })).states, { "Work w1": B, "Work w2": B });
});

test("an ask or a unit with no agent stays beside its sisters; only a bare placeholder row is replaced", () => {
  const defs = [{ id: "core", name: "Core" }];
  const regroup = (timing, members, status = {}) => groupFeatures(timing, { projectId: P, status: { projects: {}, work: [], ...status },
    views: [{ team: { id: P, lanes: defs }, lanes: [{ lane: defs[0], members }] }] });
  const shop = [worker("a", { feature: "Shop", unit: "u1" }), worker("b", { feature: "Shop", unit: "u2" })];
  const card = shop.map((m, i) => worker(m.agent.id, { unit: `u${i + 1}`, "vs.promise-ref": "proposal:prop-1" }));
  const promises = [promise("prop-1", "Pay by card")];

  for (const [key, members, status] of [["feat:shop", shop, {}], ["promise:prop-1", card, { promises }]]) {
    const row = () => {
      const { timing } = build({ members, ...status });
      assert.deepEqual(timing.timeline.shown.map((r) => r.key), [key]);
      return { timing, row: timing.timeline.shown[0] };
    };
    for (const kind of ["blocked-unit", "held-work"]) {
      const { timing, row: r } = row();
      r.actionableItems = [{ kind, id: "u-orphan", text: "Unclaimed ask" }];
      const g = only(regroup(timing, members, status));
      assert.deepEqual(g.pieces.map((p) => [p.state, p.actionableItems.map((i) => i.id)]).sort(), [["building", []], ["building", []], ["waiting", ["u-orphan"]]], `${key} ${kind}`);
      assert.equal(groupCategory(g), "waiting");
    }
    // A stop that no unit owns is kept too.
    const stopped = row();
    stopped.row.state = "errored";
    assert.deepEqual(brief(only(regroup(stopped.timing, members, status))).states, ["building", "building", "frozen"], key);
    // A split piece with no agent on it.
    const split = row();
    split.row.workIds = ["u3"];
    const withWork = { ...status, work: [work("u3", "held", { nextAction: "Pick a size" })] };
    assert.deepEqual(brief(only(regroup(split.timing, members, withWork))).states, ["building", "building", "frozen"], key);
    // A row with nothing of its own, the whole promise's card included, is replaced by its pieces.
    const bare = row();
    bare.timing.timeline.coming.push({ key, name: "Placeholder" });
    assert.deepEqual(brief(only(regroup(bare.timing, members, status))).states, ["building", "building"], key);
  }
  const { timing } = build({ members: card, promises });
  timing.timeline.quiet.push({ ...timing.timeline.shown[0], key: "work:promise:prop-1", state: "idle", agentIds: [], actionableItems: [], workIds: ["promise:prop-1"] });
  assert.deepEqual(brief(only(regroup(timing, card, { promises }))).states, ["building", "building"]);
});

test("Home, Feature page and Timeline agree for every coming state (including evidence-ready)", () => {
  const cases = [
    { label: "blocked", state: "blocked", awaitingOwnerOk: false, piece: "frozen", home: "blocked", stageId: "plan", stageTone: "bad", subtitle: "Stopped or stalled." },
    { label: "needsOwnerOk", state: "queued", awaitingOwnerOk: true, piece: "waiting", home: "needs your ok", stageId: "plan", stageTone: "warn", subtitle: "Planned. Needs your OK to start." },
    { label: "held", state: "held", awaitingOwnerOk: false, piece: "waiting", home: "needs you", stageId: "plan", stageTone: "warn", subtitle: "Waiting on your answer." },
    { label: "review", state: "review", awaitingOwnerOk: false, piece: "checking", home: "checking", stageId: "checking", stageTone: "ok", subtitle: "Being checked. Nothing needed from you." },
    { label: "in-review", state: "in-review", awaitingOwnerOk: false, piece: "checking", home: "checking", stageId: "checking", stageTone: "ok", subtitle: "Being checked. Nothing needed from you." },
    { label: "evidence-ready", state: "evidence-ready", awaitingOwnerOk: false, piece: "checking", home: "checking", stageId: "checking", stageTone: "ok", subtitle: "Being checked. Nothing needed from you." },
    { label: "in-progress", state: "in-progress", awaitingOwnerOk: false, piece: "building", home: "building", stageId: "building", stageTone: "ok", subtitle: "Being built. Nothing needed from you." },
    { label: "started", state: "started", awaitingOwnerOk: false, piece: "building", home: "building", stageId: "building", stageTone: "ok", subtitle: "Being built. Nothing needed from you." },
    { label: "queued", state: "queued", awaitingOwnerOk: false, piece: "notStarted", home: "ready to start", stageId: "plan", stageTone: "planned", subtitle: "Planned. Not started yet." },
    { label: "empty", state: "", awaitingOwnerOk: false, piece: "notStarted", home: "ready to start", stageId: "plan", stageTone: "planned", subtitle: "Planned. Not started yet." },
  ];
  for (const c of cases) {
    const coming = { key: `work:w-${c.label}`, name: `Feat ${c.label}`, source: "work", state: c.state, awaitingOwnerOk: c.awaitingOwnerOk, laneId: "core" };
    const meta = COMING_STATE_META[comingStateOf(coming)];
    assert.equal(meta.pieceState, c.piece, `${c.label} pieceState`);
    assert.equal(meta.homeState, c.home, `${c.label} homeState`);
    const stage = featureStageFor({ activeRow: null, comingRow: coming, finishedRow: null, timing: undefined, linkedWork: [], live: true });
    assert.equal(stage.stageId, c.stageId, `${c.label} stageId`);
    assert.equal(stage.stageTone, c.stageTone, `${c.label} stageTone`);
    assert.equal(stage.subtitle, c.subtitle, `${c.label} subtitle`);
  }

  // End-to-end check for evidence-ready work item with no active worker.
  const evWork = work("w-ev", "evidence-ready", { nextAction: "Verify drawer focus" });
  const view = { team: { id: P, name: "Site", lanes: [{ id: "core", name: "Core" }] }, lanes: [], members: [] };
  const status = { projects: { [P]: { project: P, held: false } }, work: [evWork] };
  const homeRows = buildProjectFeatureRows({ projectId: P, scheduler: status, view, now });
  assert.deepEqual(homeRows.map(r => [r.name, r.state]), [["Verify drawer focus", "checking"]]);
  const homeRow = homeRows[0];
  const detail = buildFeatureDetailModel({ featureKey: homeRow.featureKey, projectId: P, status, pending: [], view, now, live: true });
  assert.equal(detail.found, true);
  assert.equal(detail.stageId, "checking");
  assert.equal(detail.subtitle, "Being checked. Nothing needed from you.");
  const { out } = build({ work: [evWork] });
  const group = out.groups.find(g => g.title === "Verify drawer focus");
  assert.ok(group, "Timeline shows the evidence-ready feature");
  assert.equal(group.pieces[0].state, "checking");
  assert.equal(group.statusLine, "1 checking");
  assert.equal(groupCategory(group), "moving");
});

test("true states: live requires running version, pending restart and unknown fall back to built, done with no code is marked plainly", () => {
  const withHistory = (historyObj, extra = {}) => {
    const defs = [{ id: "core", name: "Core" }];
    const feed = {
      projectId: P, pending: [], now,
      status: { projects: {}, work: [], ...extra, history: historyObj },
      history: historyObj,
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((lane) => ({ lane, members: [] })) }],
    };
    const timing = buildFeatureTimelineTiming(feed);
    return { timing, out: groupFeatures(timing, feed) };
  };

  // Checked repo: live only when inRunningVersion === true; pending restart (false) and unknown stay built.
  const checked = withHistory({
    generatedAt: now,
    runningVersionState: "checked",
    workRunning: { "w-live": true, "w-pend": false, "w-unk": "unknown" },
    units: [
      unit("br-live", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true }),
      unit("br-pend", { landedAt: ago(2), landedSha: "b".repeat(40), inRunningVersion: false }),
      unit("br-unk", { landedAt: ago(2), landedSha: "c".repeat(40), inRunningVersion: "unknown" }),
    ],
  }, {
    laneNext: lane(plan("open", "todo")),
    laneFeatureUnits: lane(
      plan("u-live", "done", { branch: "br-live", codeState: "found" }),
      plan("u-pend", "done", { branch: "br-pend", codeState: "found" }),
      plan("u-unk", "done", { branch: "br-unk", codeState: "found" }),
      plan("u-nocode", "done", { codeState: "missing" }),
      plan("u-found", "done", { codeState: "found" }),
      plan("u-code-unk", "done", { codeState: "unknown" }),
    ),
    work: [
      work("w-live", "done", { nextAction: "Shipped live", publish: { state: "published", sha: "d".repeat(40) } }),
      work("w-pend", "done", { nextAction: "Pending restart", publish: { state: "published", sha: "e".repeat(40) } }),
      work("w-unk", "done", { nextAction: "Unknown running", publish: { state: "published", sha: "f".repeat(40) } }),
    ],
  }).out;

  const feat = checked.groups.find((g) => g.title === "New look");
  assert.deepEqual(stateOf(feat), {
    "Goal open": "notStarted",
    "Goal u-live": "live",
    "Goal u-pend": "built",
    "Goal u-unk": "built",
    "Goal u-nocode": "doneNoCode",
    "Goal u-found": "built",
    "Goal u-code-unk": "built",
  });
  // doneNoCode is NOT counted in builtCount or live.
  assert.equal(feat.builtCount, 5);
  assert.equal(feat.live, false);
  assert.match(feat.statusLine, /1 marked done, no code recorded/);

  // Published work items on checked repo follow workRunning.
  assert.equal(checked.live.some((g) => g.title === "Shipped live"), true);
  assert.equal(checked.groups.find((g) => g.title === "Pending restart")?.pieces[0].state, "built");
  assert.equal(checked.groups.find((g) => g.title === "Unknown running")?.pieces[0].state, "built");

  // Running version unknown: NOTHING is claimed live!
  const unkAll = withHistory({
    generatedAt: now,
    runningVersionState: "unknown",
    units: [unit("br-live", { feature: "Alpha", landedAt: ago(2), landedSha: "a".repeat(40), inRunningVersion: true })],
  }, {
    work: [work("w-live", "done", { nextAction: "Beta", publish: { state: "published", sha: "b".repeat(40) } })],
  }).out;
  assert.equal(unkAll.live.length, 0);
  assert.equal(unkAll.groups.find((g) => g.title === "Alpha")?.pieces[0].state, "built");
  assert.equal(unkAll.groups.find((g) => g.title === "Beta")?.pieces[0].state, "built");

  // Done unit with no code NEVER adds a feature row.
  const noRow = withHistory({ generatedAt: now, runningVersionState: "checked", units: [] }, {
    laneFeatureUnits: lane(plan("u-lonely", "done", { feature: "Ghost Feature", codeState: "missing" })),
  }).out;
  assert.equal(noRow.pieceTotal, 0);

  // Feature with only doneNoCode piece (joined via another open piece) is not builtNotLive and not live.
  const onlyNoCode = withHistory({ generatedAt: now, runningVersionState: "checked", units: [] }, {
    laneFeatureUnits: lane(plan("u-ghost", "done", { feature: "Ghost", codeState: "missing" })),
    members: undefined,
  }).out;
  assert.equal(onlyNoCode.groups.length, 0);

  // A doneNoCode unit with history code recorded stays built, not doneNoCode.
  const savedByHistory = withHistory({
    generatedAt: now,
    runningVersionState: "checked",
    units: [unit("u-hist", { builtAt: ago(2) })],
  }, {
    laneNext: lane(plan("open", "todo", { feature: "Saved" })),
    laneFeatureUnits: lane(plan("u-hist", "done", { feature: "Saved", codeState: "missing" })),
  }).out;
  assert.equal(stateOf(only(savedByHistory))["Goal u-hist"], "built");

  // Other Squad's repo (not-applicable): keeps legacy meaning (landedAt -> live).
  const otherSquad = withHistory({
    generatedAt: now,
    runningVersionState: "not-applicable",
    units: [unit("br-other", { feature: "Other Feat", landedAt: ago(2), landedSha: "9".repeat(40) })],
  }).out;
  assert.deepEqual(otherSquad.live.map((g) => g.title), ["Other Feat"]);
});

test("H1: a done unit's own inRunningVersion verdict beats branch-keyed history (false)", () => {
  const buildChecked = (historyUnits, laneUnits, extraWork = []) => {
    const defs = [{ id: "core", name: "Core" }];
    const historyObj = { generatedAt: now, runningVersionState: "checked", units: historyUnits };
    const feed = {
      projectId: P, pending: [], now,
      status: {
        projects: {}, work: extraWork,
        laneNext: lane(plan("open", "todo", { feature: "Verdict" })),
        laneFeatureUnits: lane(...laneUnits),
        history: historyObj,
      },
      history: historyObj,
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: [] })) }],
    };
    const timing = buildFeatureTimelineTiming(feed);
    return groupFeatures(timing, feed);
  };
  const stateOfVerdict = (out, goal) => {
    const feat = out.groups.find((g) => g.title === "Verdict");
    assert.ok(feat, "Verdict feature must be present");
    return feat.pieces.find((p) => p.title === goal)?.state;
  };

  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true })],
    [plan("u-new", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: false })],
  ), "Goal u-new"), "built");

  // Also blocks reconcile / liveAllowedForWork when a published work item shares the unit id.
  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true })],
    [plan("w-false", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: false })],
    [work("w-false", "done", { nextAction: "Goal w-false", publish: { state: "published", sha: "b".repeat(40) } })],
  ), "Goal w-false"), "built");
});

test("H1: a done unit's own inRunningVersion verdict beats branch-keyed history (unknown)", () => {
  const buildChecked = (historyUnits, laneUnits, extraWork = []) => {
    const defs = [{ id: "core", name: "Core" }];
    const historyObj = { generatedAt: now, runningVersionState: "checked", units: historyUnits };
    const feed = {
      projectId: P, pending: [], now,
      status: {
        projects: {}, work: extraWork,
        laneNext: lane(plan("open", "todo", { feature: "Verdict" })),
        laneFeatureUnits: lane(...laneUnits),
        history: historyObj,
      },
      history: historyObj,
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: [] })) }],
    };
    const timing = buildFeatureTimelineTiming(feed);
    return groupFeatures(timing, feed);
  };
  const stateOfVerdict = (out, goal) => {
    const feat = out.groups.find((g) => g.title === "Verdict");
    assert.ok(feat, "Verdict feature must be present");
    return feat.pieces.find((p) => p.title === goal)?.state;
  };

  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true })],
    [plan("u-unk", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: "unknown" })],
  ), "Goal u-unk"), "built");

  // Also blocks reconcile / liveAllowedForWork when a published work item shares the unit id.
  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true })],
    [plan("w-unk", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: "unknown" })],
    [work("w-unk", "done", { nextAction: "Goal w-unk", publish: { state: "published", sha: "c".repeat(40) } })],
  ), "Goal w-unk"), "built");
});

test("H1: a done unit's own inRunningVersion verdict of true still gives live", () => {
  const buildChecked = (historyUnits, laneUnits) => {
    const defs = [{ id: "core", name: "Core" }];
    const historyObj = { generatedAt: now, runningVersionState: "checked", units: historyUnits };
    const feed = {
      projectId: P, pending: [], now,
      status: {
        projects: {}, work: [],
        laneNext: lane(plan("open", "todo", { feature: "Verdict" })),
        laneFeatureUnits: lane(...laneUnits),
        history: historyObj,
      },
      history: historyObj,
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: [] })) }],
    };
    const timing = buildFeatureTimelineTiming(feed);
    return groupFeatures(timing, feed);
  };
  const stateOfVerdict = (out, goal) => {
    const feat = out.groups.find((g) => g.title === "Verdict");
    assert.ok(feat, "Verdict feature must be present");
    return feat.pieces.find((p) => p.title === goal)?.state;
  };

  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: true })],
    [plan("u-ok", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: true })],
  ), "Goal u-ok"), "live");

  assert.equal(stateOfVerdict(buildChecked(
    [unit("br", { landedAt: ago(30), landedSha: "a".repeat(40), inRunningVersion: false })],
    [plan("u-true-wins", "done", { feature: "Verdict", branch: "br", codeState: "found", inRunningVersion: true })],
  ), "Goal u-true-wins"), "live");
});

test("idea-3649: an open work item with no row keeps its feature from reading all built (and avoids H1/H2/L1)", () => {
  const promises = [promise("prop-1", "Pay by card", { workIds: ["w2"] })], ref = { promiseRef: "proposal:prop-1" };
  const done = work("w1", "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], ...ref });
  const open = (state, over = {}) => work("w2", state, { nextAction: "Work w2", ...ref, ...over });
  const get = (items, over = {}) => build({ promises: over.promises ?? promises, work: items, ...over }).out;

  // Core cases: open work item with no row joins its feature in its recorded state.
  for (const [state, want] of [["running", "idle"], ["active", "idle"], ["queued", "notStarted"], ["parked", "frozen"]]) {
    const g = only(get([done, open(state)]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": want }, state);
    assert.notEqual(g.statusLine, "All built, not live yet", state);
  }

  // Hidden lane work has no row; it still belongs to its feature in the state the scheduler records.
  const lanes = [{ id: "core", name: "Core" }, { id: "back", name: "Back", hidden: true }];
  for (const [state, want] of [["active", "idle"], ["evidence-ready", "checking"], ["queued", "notStarted"], ["held", "frozen"]]) {
    const g = only(get([done, open(state, { lane: "back" })], { lanes }));
    assert.equal(g.pieces.length, 2, state);
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": want }, state);
    assert.notEqual(g.statusLine, "All built, not live yet", state);
  }

  // Two finished and one open: one piece each, no doubles.
  const g3 = only(get([done, { ...done, workId: "w3", nextAction: "Work w3" }, open("running")]));
  assert.deepEqual([g3.pieces.length, g3.statusLine], [3, "1 idle, 2 built"]);

  // Never adds a feature, and an item with no recorded link joins none.
  const loose = get([done, work("w9", "running", { nextAction: "Work w9" })]);
  assert.deepEqual(loose.groups.find((x) => x.key === "promise:prop-1").pieces.map((p) => p.title), ["Work w1"]);

  // Landed promise's open work item is skipped.
  const landed = get([done, open("running")], {
    promises: [promise("prop-1", "Pay by card", { state: "landed", landedAt: iso(ago(1)) })],
  });
  assert.ok([...landed.groups, ...landed.live].every((x) => x.pieces.length === 1));

  // Landing recorded by workId under its own name or its branch's name: not open, no duplicate.
  for (const name of ["w2", "br-2"]) {
    const history = [unit(name, { workId: "w2", promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })];
    assert.deepEqual(only(get([done, open("running")], { history })).pieces.map((p) => p.state).sort(), ["built", "live"], name);
  }

  // H1 (off-page clashing promise): prop-2's parked hidden-lane work sharing unit id "u1" never attaches to or mutates prop-1.
  {
    const h1Off = build({
      lanes,
      promises: [promise("prop-1", "Pay by card", { workIds: ["w1"] }), promise("prop-2", "Other", { workIds: ["u1"] })],
      work: [
        work("w1", "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], promiseRef: "proposal:prop-1" }),
        work("u1", "parked", { lane: "back", nextAction: "Other u1", promiseRef: "proposal:prop-2" }),
      ],
      history: [unit("u1", { promiseId: "prop-1", builtAt: ago(2), lastEventAt: ago(2) })],
    }).out;
    const p1 = h1Off.groups.find((x) => x.key === "promise:prop-1");
    assert.deepEqual(p1.pieces.map((p) => [p.key, p.state]), [["unit:u1", "built"], ["work:w1", "built"]], "H1 off-page: prop-1 built unit stays built");
  }

  // H1 (on-page clashing promise): prop-2 IS on the page and shares unit id "u1" with prop-1's built or landed byUnit draft.
  {
    const h1On = build({
      lanes,
      promises: [promise("prop-1", "Pay by card", { workIds: ["w1"] }), promise("prop-2", "Other", { workIds: ["w2", "u1"] })],
      work: [
        work("w1", "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], promiseRef: "proposal:prop-1" }),
        work("w2", "done", { nextAction: "Work w2", checkpoints: [{ ts: iso(ago(2)) }], promiseRef: "proposal:prop-2" }),
        work("u1", "parked", { lane: "back", nextAction: "Other u1", promiseRef: "proposal:prop-2" }),
      ],
      history: [unit("u1", { promiseId: "prop-1", landedAt: ago(1), landedSha: "a".repeat(40) })],
    }).out;
    const p1 = h1On.groups.find((x) => x.key === "promise:prop-1");
    const p2 = h1On.groups.find((x) => x.key === "promise:prop-2");
    assert.deepEqual(p1.pieces.map((p) => [p.key, p.state]), [["unit:u1", "live"], ["work:w1#w1", "built"]], "H1 on-page: prop-1 stays live/built");
    assert.deepEqual(p2.pieces.map((p) => [p.key, p.state]), [["work:u1", "frozen"], ["work:w2", "built"]], "H1 on-page: prop-2 keeps its own frozen u1");
  }

  // H2(a): a known piece already in "live" state (e.g. from finishedRows.parts) is NEVER downgraded by stale open work.
  {
    const defs = [{ id: "core", name: "Core" }];
    const items = [
      work("w1", "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], ...ref }),
      work("w2", "running", { nextAction: "Work w2", ...ref }),
    ];
    const feed = {
      projectId: P, pending: [], now,
      status: { projects: {}, work: items, promises },
      history: { generatedAt: now, units: [] },
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: [] })) }],
    };
    const timing = buildFeatureTimelineTiming(feed);
    timing.finishedRows[0].parts = [{ workId: "w1", live: false }, { workId: "w2", live: true }];
    const out = groupFeatures(timing, feed);
    const p1 = only(out);
    assert.deepEqual(
      p1.pieces.map((p) => [p.key, p.state]).sort(),
      [["work:w1#w1", "built"], ["work:w1#w2", "live"]],
      "H2(a): live part must never be downgraded to idle",
    );
  }

  // H2(b): history landing matched by runId, attemptId, or landedSha (without workId) never spawns a duplicate open piece.
  {
    const h2Run = get([
      done,
      open("running", { dispatch: { attempts: [{ ts: iso(ago(2)), runId: "run-2" }] } }),
    ], {
      history: [unit("br-2", { runId: "run-2", promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })],
    });
    assert.deepEqual(only(h2Run).pieces.map((p) => [p.key, p.state]).sort(), [["unit:br-2", "live"], ["work:w1#w1", "built"]], "H2(b) runId");

    const h2Att = get([
      done,
      open("running", { dispatch: { attempts: [{ ts: iso(ago(2)), attemptId: "att-2" }] } }),
    ], {
      history: [unit("br-2", { attemptId: "att-2", promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })],
    });
    assert.deepEqual(only(h2Att).pieces.map((p) => [p.key, p.state]).sort(), [["unit:br-2", "live"], ["work:w1#w1", "built"]], "H2(b) attemptId");

    const h2Sha = get([
      done,
      open("running", { landedSha: "e".repeat(40) }),
    ], {
      history: [unit("br-2", { promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })],
    });
    assert.deepEqual(only(h2Sha).pieces.map((p) => [p.key, p.state]).sort(), [["unit:br-2", "live"], ["work:w1#w1", "built"]], "H2(b) landedSha");

    // Also when runningVersionState is unknown (landed -> built, still NOT open/idle duplicate!).
    const defs = [{ id: "core", name: "Core" }];
    const unkItems = [done, open("running", { dispatch: { attempts: [{ ts: iso(ago(2)), runId: "run-2" }] } })];
    const unkHist = { generatedAt: now, runningVersionState: "unknown", units: [unit("br-2", { runId: "run-2", promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })] };
    const unkFeed = {
      projectId: P, pending: [], now,
      status: { projects: {}, work: unkItems, promises, history: unkHist },
      history: unkHist,
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: [] })) }],
    };
    const unkOut = groupFeatures(buildFeatureTimelineTiming(unkFeed), unkFeed);
    assert.deepEqual(only(unkOut).pieces.map((p) => [p.key, p.state]).sort(), [["unit:br-2", "built"], ["work:w1#w1", "built"]], "H2(b) unknown runningVersion");
  }

  // L1: mixed-case promise id in quiet placeholder row is lowercased in draft() and replaced by its real pieces.
  {
    const defs = [{ id: "core", name: "Core" }];
    const mixedPromises = [promise("Prop-1", "Pay by card")];
    const card = [
      worker("a", { unit: "u1", "vs.promise-ref": "proposal:Prop-1" }),
      worker("b", { unit: "u2", "vs.promise-ref": "proposal:Prop-1" }),
    ];
    const { timing } = build({ members: card, promises: mixedPromises });
    timing.timeline.quiet.push({
      ...timing.timeline.shown[0],
      key: "work:promise:Prop-1",
      state: "idle",
      agentIds: [],
      actionableItems: [],
      workIds: ["promise:Prop-1"],
    });
    const out = groupFeatures(timing, {
      projectId: P,
      status: { projects: {}, work: [], promises: mixedPromises },
      views: [{ team: { id: P, lanes: defs }, lanes: defs.map((laneDef) => ({ lane: laneDef, members: card })) }],
    });
    assert.deepEqual(brief(only(out)).states, ["building", "building"], "L1: mixed-case bare placeholder replaced");
  }
});

test("hub488: open-work loop skips superseded/old-parked/ended items, keeps current parked, gates failed and unknown", () => {
  const lanes = [{ id: "core", name: "Core" }, { id: "back", name: "Back", hidden: true }];
  const promises = [promise("prop-1", "Pay by card", { workIds: ["w1", "w2"] })];
  const ref = { promiseRef: "proposal:prop-1" };
  const done = (id = "w1", over = {}) => work(id, "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], ...ref, ...over });
  const hidden = (id, state, over = {}) => work(id, state, { lane: "back", nextAction: `Work ${id}`, ...ref, ...over });
  const get = (items, over = {}) => build({ lanes, promises: over.promises ?? promises, work: items, ...over }).out;

  // H1a: superseded parked record (bumpUnitEpoch) beside a landed record must NOT hold the feature open.
  {
    const hist = [unit("w1", { workId: "w1", promiseId: "prop-1", landedAt: ago(1), landedSha: "a".repeat(40) })];
    const res = get([done("w1"), hidden("w2", "parked", { superseded: true, parkedAt: iso(ago(1)) })], { history: hist });
    assert.equal(res.groups.length, 0, "superseded parked leaves no open groups");
    assert.equal(res.live.length, 1, "feature moves to live");
    assert.deepEqual(res.live[0].pieces.map((p) => [p.key, p.state]), [["work:w1", "live"]], "superseded parked skipped beside landed item");
    assert.equal(res.live[0].live, true);
  }

  // H1b: parked record replaced by a newer record of the same unit (waveRef+bindEpoch, or unit+createdAt) is skipped.
  {
    const gWave = only(get([
      done("w2-new", { nextAction: "Work w2", waveRef: "wave:wv1:u2", bindEpoch: 1, createdAt: iso(ago(2)) }),
      hidden("w2-old", "parked", { waveRef: "wave:wv1:u2", bindEpoch: 0, createdAt: iso(ago(5)), parkedAt: iso(ago(1)) }),
    ]));
    assert.deepEqual(stateOf(gWave), { "Work w2": "built" }, "older waveRef/bindEpoch parked skipped");
    assert.equal(gWave.statusLine, "All built, not live yet");

    const gUnit = only(get([
      done("w2-new", { nextAction: "Work w2", unit: "u2", createdAt: iso(ago(2)) }),
      hidden("w2-old", "parked", { unit: "u2", createdAt: iso(ago(5)), parkedAt: iso(ago(1)) }),
    ]));
    assert.deepEqual(stateOf(gUnit), { "Work w2": "built" }, "older unit record replaced by newer done record");
    assert.equal(gUnit.statusLine, "All built, not live yet");

    // Reverse: a NEWER parked record for the same unit still shows as frozen.
    const gNewerParked = only(get([
      done("w2-old", { nextAction: "Work w2 old", unit: "u2", createdAt: iso(ago(5)) }),
      hidden("w2-new", "parked", { nextAction: "Work w2 new", unit: "u2", createdAt: iso(ago(1)), parkedAt: iso(ago(1)) }),
    ]));
    assert.deepEqual(stateOf(gNewerParked), { "Work w2 old": "built", "Work w2 new": "frozen" }, "newer parked record stays visible");
    assert.notEqual(gNewerParked.statusLine, "All built, not live yet");

    // Explicit supersedes link also skips the replaced item.
    const gExplicit = only(get([
      done("w2-new", { nextAction: "Work w2", supersedes: "w2-old" }),
      hidden("w2-old", "parked", { parkedAt: iso(ago(1)) }),
    ]));
    assert.deepEqual(stateOf(gExplicit), { "Work w2": "built" }, "explicitly superseded record skipped");
    assert.equal(gExplicit.statusLine, "All built, not live yet");
  }

  // H1c: genuinely parked, current item still shows as frozen.
  {
    const g = only(get([done(), hidden("w2", "parked", { parkedAt: iso(ago(2)) })]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": "frozen" });
    assert.notEqual(g.statusLine, "All built, not live yet");
  }

  // H1d: old parked record (> OPEN_ROW_MS) with no agent is skipped.
  {
    const g = only(get([done(), hidden("w2", "parked", { parkedAt: iso(ago(24 * 5)) })]));
    assert.deepEqual(stateOf(g), { "Work w1": "built" });
    assert.equal(g.statusLine, "All built, not live yet");

    // With a visible live agent on it, the no-agent age cutoff does not drop it.
    const gWithAgent = only(get(
      [done(), hidden("w2", "parked", { parkedAt: iso(ago(24 * 5)), dispatch: { attempts: [{ agentId: "live-a", ts: iso(ago(24 * 5)) }] } })],
      { members: [worker("live-a", { unit: "w2" }, { status: "idle", updatedAt: iso(ago(24 * 5)) })] },
    ));
    assert.equal(stateOf(gWithAgent)["Work w2"], "frozen");
    assert.notEqual(gWithAgent.statusLine, "All built, not live yet");
  }

  // M1a: ended states (cancelled, canceled, retired) must not hold a feature open.
  for (const st of ["cancelled", "canceled", "retired"]) {
    const g = only(get([done(), hidden("w2", st)]));
    assert.deepEqual(stateOf(g), { "Work w1": "built" }, `ended state ${st} skipped`);
    assert.equal(g.statusLine, "All built, not live yet", `ended state ${st} allows All built`);
  }

  // M1b: failed state shows as frozen (matching pieceStateOf for errored rows) and blocks "All built".
  {
    const g = only(get([done(), hidden("w2", "failed")]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": "frozen" });
    assert.equal(groupCategory(g), "frozen");
    assert.notEqual(g.statusLine, "All built, not live yet");
  }

  // M1c: unknown state shows as idle (matching pieceStateOf for unknown rows) and blocks "All built".
  {
    const g = only(get([done(), hidden("w2", "mystery-state")]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": "idle" });
    assert.notEqual(g.statusLine, "All built, not live yet");
  }

  // L1: history index resolves workId, unit, runId, attemptId and sha landings accurately.
  {
    const bySha = only(get([done(), hidden("w2", "running", { landedSha: "c".repeat(40) })], {
      history: [unit("br-c", { promiseId: "prop-1", landedAt: ago(1), landedSha: "c".repeat(40) })],
    }));
    assert.deepEqual(bySha.pieces.map((p) => p.state).sort(), ["built", "live"]);

    const byRun = only(get([done(), hidden("w2", "running", { dispatch: { attempts: [{ ts: iso(ago(2)), runId: "r-9" }] } })], {
      history: [unit("br-r", { runId: "r-9", promiseId: "prop-1", landedAt: ago(1), landedSha: "d".repeat(40) })],
    }));
    assert.deepEqual(byRun.pieces.map((p) => p.state).sort(), ["built", "live"]);

    const byAttempt = only(get([done(), hidden("w2", "running", { dispatch: { attempts: [{ ts: iso(ago(2)), attemptId: "a-9" }] } })], {
      history: [unit("br-a", { attemptId: "a-9", promiseId: "prop-1", landedAt: ago(1), landedSha: "e".repeat(40) })],
    }));
    assert.deepEqual(byAttempt.pieces.map((p) => p.state).sort(), ["built", "live"]);

    const byShortSha = only(get([done(), hidden("w2", "running", { landedSha: "abcdef1" })], {
      history: [unit("br-s", { promiseId: "prop-1", landedAt: ago(1), landedSha: "abcdef1234567890" })],
    }));
    assert.deepEqual(byShortSha.pieces.map((p) => p.state).sort(), ["built", "live"]);
  }
});

test("idea-3685: stale-parked never supersedes live work; blocked/queued age out without agent while held stays", () => {
  const lanes = [{ id: "core", name: "Core" }, { id: "back", name: "Back", hidden: true }];
  const promises = [promise("prop-1", "Pay by card", { workIds: ["w1", "w2", "w2-old", "w2-new"] })];
  const ref = { promiseRef: "proposal:prop-1" };
  const done = (id = "w1", over = {}) => work(id, "done", { nextAction: "Work w1", checkpoints: [{ ts: iso(ago(2)) }], ...ref, ...over });
  const hidden = (id, state, over = {}) => work(id, state, { lane: "back", nextAction: `Work ${id}`, ...ref, ...over });
  const get = (items, over = {}) => build({ lanes, promises: over.promises ?? promises, work: items, ...over }).out;

  // (a) An older active record must NOT be superseded by a newer stale-parked record of the same unit.
  {
    const gWave = only(get([
      done(),
      hidden("w2-old", "active", { nextAction: "Live w2", waveRef: "wave:wv1:u2", bindEpoch: 0, createdAt: iso(ago(5)), updatedAt: iso(ago(1)) }),
      hidden("w2-new", "parked", { nextAction: "Stale w2", waveRef: "wave:wv1:u2", bindEpoch: 1, createdAt: iso(ago(24 * 6)), parkedAt: iso(ago(24 * 5)) }),
    ]));
    assert.deepEqual(stateOf(gWave), { "Work w1": "built", "Live w2": "idle" }, "stale-parked waveRef/bindEpoch must not supersede live work");
    assert.notEqual(gWave.statusLine, "All built, not live yet");

    const gUnit = only(get([
      done(),
      hidden("w2-old", "active", { nextAction: "Live w2", unit: "u2", createdAt: iso(ago(24 * 10)), updatedAt: iso(ago(1)) }),
      hidden("w2-new", "parked", { nextAction: "Stale w2", unit: "u2", createdAt: iso(ago(24 * 6)), parkedAt: iso(ago(24 * 5)) }),
    ]));
    assert.deepEqual(stateOf(gUnit), { "Work w1": "built", "Live w2": "idle" }, "stale-parked unit record must not supersede live work");
    assert.notEqual(gUnit.statusLine, "All built, not live yet");

    const gSupersedes = only(get([
      done(),
      hidden("w2-old", "active", { nextAction: "Live w2", updatedAt: iso(ago(1)) }),
      hidden("w2-new", "parked", { nextAction: "Stale w2", supersedes: "w2-old", parkedAt: iso(ago(24 * 5)) }),
    ]));
    assert.deepEqual(stateOf(gSupersedes), { "Work w1": "built", "Live w2": "idle" }, "stale-parked supersedes link must not hide live work");
    assert.notEqual(gSupersedes.statusLine, "All built, not live yet");

    const gSupersededBy = only(get([
      done(),
      hidden("w2-old", "active", { nextAction: "Live w2", supersededBy: "w2-new", updatedAt: iso(ago(1)) }),
      hidden("w2-new", "parked", { nextAction: "Stale w2", parkedAt: iso(ago(24 * 5)) }),
    ]));
    assert.deepEqual(stateOf(gSupersededBy), { "Work w1": "built", "Live w2": "idle" }, "stale-parked supersededBy target must not hide live work");
    assert.notEqual(gSupersededBy.statusLine, "All built, not live yet");
  }

  // (a) A newer stale-blocked or stale-queued record also must not supersede a live record.
  for (const st of ["blocked", "queued"]) {
    const g = only(get([
      done(),
      hidden("w2-old", "active", { nextAction: "Live w2", unit: "u2", createdAt: iso(ago(24 * 10)), updatedAt: iso(ago(1)) }),
      hidden("w2-new", st, { nextAction: `Stale ${st}`, unit: "u2", createdAt: iso(ago(24 * 6)), updatedAt: iso(ago(24 * 5)) }),
    ]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Live w2": "idle" }, `stale-${st} must not supersede live work`);
    assert.notEqual(g.statusLine, "All built, not live yet");
  }

  // (b) Old blocked and queued records (> OPEN_ROW_MS) with no visible agent age out.
  for (const st of ["blocked", "queued"]) {
    const gOld = only(get([done(), hidden("w2", st, { updatedAt: iso(ago(24 * 5)) })]));
    assert.deepEqual(stateOf(gOld), { "Work w1": "built" }, `old ${st} without agent ages out`);
    assert.equal(gOld.statusLine, "All built, not live yet");

    // Recent records stay visible without an agent.
    const gRecent = only(get([done(), hidden("w2", st, { updatedAt: iso(ago(2)) })]));
    assert.equal(stateOf(gRecent)["Work w2"], st === "queued" ? "notStarted" : "frozen", `recent ${st} stays visible`);
    assert.notEqual(gRecent.statusLine, "All built, not live yet");

    // Old records with a visible agent stay visible.
    const gWithAgent = only(get(
      [done(), hidden("w2", st, { updatedAt: iso(ago(24 * 5)), dispatch: { attempts: [{ agentId: "live-a", ts: iso(ago(24 * 5)) }] } })],
      { members: [worker("live-a", { unit: "w2" }, { status: "idle", updatedAt: iso(ago(24 * 5)) })] },
    ));
    assert.equal(stateOf(gWithAgent)["Work w2"], st === "queued" ? "idle" : "frozen", `old ${st} with visible agent stays`);
    assert.notEqual(gWithAgent.statusLine, "All built, not live yet");
  }

  // (b) Old blocked record with retired.outcome="needs-owner" has no open ask (only held waits on owner per workWaitsOnOwner), so it ages out.
  {
    const g = only(get([done(), hidden("w2", "blocked", { retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: iso(ago(24 * 5)) } })]));
    assert.deepEqual(stateOf(g), { "Work w1": "built" });
    assert.equal(g.statusLine, "All built, not live yet");
  }

  // (b) Old held record with no agent stays visible because held waits on the owner to resume.
  {
    const g = only(get([done(), hidden("w2", "held", { heldAt: iso(ago(24 * 5)) })]));
    assert.deepEqual(stateOf(g), { "Work w1": "built", "Work w2": "frozen" });
    assert.notEqual(g.statusLine, "All built, not live yet");
  }
});

test("round 10 M2: idle worker matching multiple aliases attaches to the earliest draft", () => {
  const { out } = build({
    laneNext: {
      [`${P}/core`]: [
        { id: "a", status: "running", goal: "Piece A", feature: "Multi Alias" },
        { id: "b", status: "running", goal: "Piece B", feature: "Multi Alias" },
      ],
    },
    members: [
      worker("idle-multi", { unit: "b", branch: "a", feature: "Multi Alias" }, { status: "idle", updatedAt: iso(ago(1)) }),
    ],
  });
  const allPieces = [...out.groups, ...out.live].flatMap((g) => g.pieces);
  const pieceA = allPieces.find((p) => p.title === "Piece A");
  const pieceB = allPieces.find((p) => p.title === "Piece B");
  assert.ok(pieceA && pieceB);
  assert.equal(pieceA.agentIds.includes("idle-multi"), true, "worker labeled unit=b branch=a must attach to earlier draft a");
  assert.equal(pieceB.agentIds.includes("idle-multi"), false, "worker must not attach to later draft b when earlier draft a matches");
});
