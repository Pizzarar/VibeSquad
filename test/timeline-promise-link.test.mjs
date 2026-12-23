import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";

const P = "vibesquad";
const NOW = Date.parse("2026-12-23T03:20:00Z");
const WT = (unit, proj = P) => `/home/u/.vibesquad/worktrees/${proj}/${unit}`;
const agent = (id, over = {}) => ({
  id,
  status: "running",
  title: null,
  createdAt: "2026-12-23T03:00:00Z",
  updatedAt: "2026-12-23T03:15:00Z",
  labels: {},
  cwd: "/x",
  ...over,
});
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const L = (id, over = {}) => ({ id, name: id, ...over });
const view = (lanes, teamLanes) => ({
  team: { id: P, lanes: teamLanes ?? lanes.map(l => l.lane) },
  lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })),
});
const status = (over = {}) => ({ projects: {}, work: [], ...over });
const promise = (proposalId, title, over = {}) => ({
  project: P,
  lane: "vibesquad",
  proposalId,
  title,
  revision: 2,
  kind: "deliver",
  state: "awaiting-start",
  workIds: [],
  ...over,
});
const run = (s, views, pending = []) => buildFeatureTimeline({ status: s, projectId: P, pending, views, now: NOW });

test("hand-started workers on an awaiting-start promise give one running row and no approved row", () => {
  const s = status({
    promises: [
      promise("prop-d56fb784", "Timeline like the picture, features instead of lanes"),
      promise("prop-other", "Unstarted promise"),
    ],
  });
  const v = view([
    {
      lane: L("vibesquad", { name: "VibeSquad" }),
      members: [
        member(agent("w1", {
          cwd: WT("timeline-ui"),
          labels: { profile: "Implement", feature: "Timeline like the picture", "vs.promise-ref": "proposal:prop-d56fb784" },
        })),
        member(agent("w2", {
          cwd: WT("timeline-promise-link"),
          labels: { profile: "Implement", feature: "Timeline like the picture", "vs.promise-ref": "PROPOSAL:PROP-D56FB784" },
        })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 1);
  assert.deepEqual(tl.shown[0].key, "promise:prop-d56fb784");
  assert.deepEqual(tl.shown[0].name, "Timeline like the picture, features instead of lanes");
  assert.deepEqual(tl.shown[0].nameSource, "promise");
  assert.deepEqual(tl.shown[0].state, "running");
  assert.deepEqual(tl.shown[0].agentIds.sort(), ["w1", "w2"]);
  assert.deepEqual(tl.approved.map(r => r.key), ["work:promise:prop-other"]);
  assert.equal(tl.coming.length, 0);
  assert.equal(tl.counts.now, 1);
  assert.equal(tl.counts.coming, 0);
});

test("two different explicit labels.feature with one shared promise keep their own rows and cover the promise", () => {
  const s = status({
    promises: [promise("prop-d56fb784", "Timeline like the picture, features instead of lanes")],
  });
  const v = view([
    {
      lane: L("vibesquad"),
      members: [
        member(agent("w1", { cwd: WT("a"), labels: { profile: "Implement", feature: "Feature Alpha", "vs.promise-ref": "proposal:prop-d56fb784" } })),
        member(agent("w2", { cwd: WT("b"), labels: { profile: "Implement", feature: "Feature Beta", "vs.promise-ref": "prop-d56fb784" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 2);
  assert.deepEqual(tl.shown.map(r => r.key).sort(), ["feat:feature alpha", "feat:feature beta"]);
  assert.equal(tl.approved.length, 0);
});

test("reviewer plus writer join one promise row without reviewer renaming it", () => {
  const s = status({
    promises: [promise("prop-d56fb784", "")],
  });
  const v = view([
    {
      lane: L("desk-redesign", { name: "Desk" }),
      members: [
        member(agent("rv1", { cwd: WT("shared"), labels: { profile: "Review", feature: "Review notes", job: "review-timeline", "vs.promise-ref": "proposal:prop-d56fb784" } }), { agentType: "review" }),
        member(agent("wr1", { cwd: WT("shared"), labels: { profile: "Implement", feature: "Timeline like the picture", job: "build-timeline", "vs.promise-ref": "proposal:prop-d56fb784" } })),
        // Reviewer without vs.promise-ref in the same worktree also joins the writer's promise row.
        member(agent("rv2", { cwd: WT("shared"), labels: { profile: "Pre-check" } }), { agentType: "review" }),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 1);
  assert.equal(tl.shown[0].key, "promise:prop-d56fb784");
  assert.deepEqual(tl.shown[0].agentIds.sort(), ["rv1", "rv2", "wr1"]);
  assert.equal(tl.shown[0].name, "Timeline like the picture");
  assert.equal(tl.shown[0].nameSource, "job");
  assert.equal(tl.approved.length, 0);
});

test("unknown promise ref behaves exactly as now", () => {
  const s = status({
    promises: [promise("prop-real", "Real promise")],
  });
  const v = view([
    {
      lane: L("a"),
      members: [
        member(agent("w1", { cwd: WT("wt-one"), labels: { profile: "Implement", feature: "My feature", "vs.promise-ref": "proposal:prop-unknown" } })),
        member(agent("w2", { cwd: WT("wt-two"), labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-unknown" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.deepEqual(tl.shown.map(r => [r.key, r.name, r.nameSource]).sort(), [
    ["feat:my feature", "My feature", "job"],
    ["wt:vibesquad/wt-two", "Wt two", "job"],
  ]);
  assert.deepEqual(tl.approved.map(r => r.key), ["work:promise:prop-real"]);
});

test("other project's promise does not match", () => {
  const s = status({
    promises: [
      promise("prop-other-proj", "Other project promise", { project: "other-project" }),
      promise("prop-mine", "My project promise"),
    ],
  });
  const v = view([
    {
      lane: L("a"),
      members: [
        member(agent("w1", { labels: { profile: "Implement", feature: "Local work", "vs.promise-ref": "proposal:prop-other-proj" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 1);
  assert.equal(tl.shown[0].key, "feat:local work");
  assert.equal(tl.shown[0].name, "Local work");
  assert.equal(tl.shown[0].nameSource, "job");
  assert.deepEqual(tl.approved.map(r => r.key), ["work:promise:prop-mine"]);
});

test("no vs.promise-ref label gives unchanged output", () => {
  const s = status({
    promises: [promise("prop-d56fb784", "Timeline like the picture, features instead of lanes")],
  });
  const v = view([
    {
      lane: L("a"),
      members: [
        member(agent("w1", { cwd: WT("x"), labels: { profile: "Implement", feature: "Timeline like the picture" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 1);
  assert.equal(tl.shown[0].key, "feat:timeline like the picture");
  assert.equal(tl.shown[0].nameSource, "job");
  assert.deepEqual(tl.approved.map(r => r.key), ["work:promise:prop-d56fb784"]);
});

test("agent named by a scheduler work item keeps that stronger match", () => {
  const s = status({
    promises: [promise("prop-p1", "Linked promise")],
    work: [{
      workId: "wrk-1",
      project: P,
      lane: "a",
      state: "active",
      nextAction: "Work item title",
      dispatch: { attempts: [{ agentId: "w1" }] },
    }],
  });
  const v = view([
    {
      lane: L("a"),
      members: [
        member(agent("w1", { labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-p1" } })),
        member(agent("w2", { labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-p1" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  const workRow = tl.shown.find(r => r.key === "work:wrk-1");
  const promRow = tl.shown.find(r => r.key === "promise:prop-p1");
  assert.ok(workRow, "scheduler work row stays");
  assert.deepEqual(workRow.agentIds, ["w1"]);
  assert.equal(workRow.name, "Work item title");
  assert.ok(promRow, "hand-started worker without work item joins promise row");
  assert.deepEqual(promRow.agentIds, ["w2"]);
  assert.equal(tl.approved.length, 0);
});

test("promise row on the page is dropped from coming/approved whatever its recorded state", () => {
  for (const state of ["awaiting-start", "in-progress", "part-landed", undefined]) {
    const s = status({
      promises: [promise("prop-s", "State test", { state })],
    });
    const v = view([
      {
        lane: L("desk-redesign"),
        members: [member(agent("w1", { labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-s" } }))],
      },
    ]);
    const tl = run(s, [v]);
    assert.equal(tl.shown.length, 1, `state=${String(state)}`);
    assert.equal(tl.approved.length, 0, `approved empty for state=${String(state)}`);
    assert.equal(tl.coming.length, 0, `coming empty for state=${String(state)}`);
  }
});

test("all idle or finished workers on a non-landed promise stay idle/quiet, not done, not running, not approved", () => {
  const s = status({
    promises: [promise("prop-d56fb784", "Timeline like the picture, features instead of lanes", { state: "awaiting-start" })],
  });

  // Case 1: all idle workers (plus an unrelated running lead in the same lane must not turn the promise running).
  const vIdle = view([
    {
      lane: L("vibesquad", { name: "VibeSquad" }),
      members: [
        member(agent("w1", { status: "idle", labels: { profile: "Implement", feature: "Timeline", "vs.promise-ref": "proposal:prop-d56fb784" } })),
        member(agent("w2", { status: "idle", labels: { profile: "Review", "vs.promise-ref": "proposal:prop-d56fb784" } }), { agentType: "review" }),
        member(agent("l1", { status: "running" }), { kind: "lead", agentType: "lead" }),
      ],
    },
  ]);
  const tlIdle = run(s, [vIdle]);
  assert.equal(tlIdle.shown.some(r => r.key === "promise:prop-d56fb784"), false, "not shown/running");
  const qIdle = tlIdle.quiet.find(r => r.key === "promise:prop-d56fb784");
  assert.ok(qIdle, "appears in quiet");
  assert.equal(qIdle.state, "idle");
  assert.equal(qIdle.name, "Timeline like the picture, features instead of lanes");
  assert.equal(qIdle.nameSource, "promise");
  assert.deepEqual(qIdle.agentIds.sort(), ["w1", "w2"]);
  assert.equal(tlIdle.approved.length, 0, "must not fall back to approved/not started");
  assert.equal(tlIdle.coming.length, 0);
  assert.equal(tlIdle.counts.done, null, "must not claim done");
  assert.equal("percent" in qIdle, false, "must not invent percentage");

  // Case 2: all closed/archived workers (finished, nothing recorded as landed).
  const vClosed = view([
    {
      lane: L("vibesquad", { name: "VibeSquad" }),
      members: [
        member(agent("c1", { status: "closed", labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-d56fb784" } })),
        member(agent("c2", { status: "idle", archived: true, labels: { profile: "Review", "vs.promise-ref": "proposal:prop-d56fb784" } }), { agentType: "review" }),
      ],
    },
  ]);
  const tlClosed = run(s, [vClosed]);
  assert.equal(tlClosed.shown.length, 0);
  assert.equal(tlClosed.quiet.length, 1);
  assert.equal(tlClosed.quiet[0].key, "promise:prop-d56fb784");
  assert.equal(tlClosed.quiet[0].state, "idle");
  assert.deepEqual(tlClosed.quiet[0].agentIds.sort(), ["c1", "c2"]);
  assert.equal(tlClosed.approved.length, 0);
  assert.equal(tlClosed.coming.length, 0);
  assert.equal(tlClosed.counts.now, 0);
  assert.equal(tlClosed.counts.done, null);

  // Case 3: landed promise with only closed/idle workers stays done and does not get a quiet row.
  const sLanded = status({
    promises: [promise("prop-landed", "Already shipped", { state: "landed" })],
  });
  const vLanded = view([
    {
      lane: L("vibesquad"),
      members: [member(agent("c1", { status: "closed", labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-landed" } }))],
    },
  ]);
  const tlLanded = run(sLanded, [vLanded]);
  assert.equal(tlLanded.shown.length, 0);
  assert.equal(tlLanded.quiet.length, 0);
  assert.equal(tlLanded.approved.length, 0);
  assert.equal(tlLanded.counts.done, 1);
});

test("featureTimelineTiming resolves promise id and proposal:id aliases to promise row", () => {
  const s = status({
    promises: [
      promise("prop-base", "Base timeline feature", { dependencies: [] }),
      promise("prop-dep", "Dependent feature", { dependencies: ["prop-base"] }),
      promise("prop-dep2", "Second dependent", { dependencies: ["proposal:prop-base"] }),
    ],
  });
  const v = view([
    {
      lane: L("vibesquad"),
      members: [
        member(agent("w1", { labels: { profile: "Implement", "vs.promise-ref": "proposal:prop-base" } })),
      ],
    },
  ]);
  const timing = buildFeatureTimelineTiming({ status: s, projectId: P, pending: [], views: [v], now: NOW });
  assert.ok(timing.rows["promise:prop-base"]);
  assert.equal(timing.rows["promise:prop-base"].kind, "deliver");
  assert.deepEqual(timing.rows["promise:prop-base"].holdsUp.sort(), [
    "work:promise:prop-dep",
    "work:promise:prop-dep2",
  ]);
  assert.deepEqual(timing.rows["work:promise:prop-dep"].dependsOn, ["promise:prop-base"]);
  assert.deepEqual(timing.rows["work:promise:prop-dep2"].dependsOn, ["promise:prop-base"]);
});

test("H1: scheduler worker and hand-started worker on the same promise share one moving row", () => {
  const s = status({
    promises: [promise("p", "Shared promise feature", { state: "in-progress", workIds: ["wrk_a"] })],
    work: [{
      workId: "wrk_a",
      project: P,
      lane: "ui",
      state: "active",
      promiseRef: "proposal:p",
      authRevision: 2,
      nextAction: "Shared promise feature",
      dispatch: { attempts: [{ agentId: "w-sched" }] },
    }],
  });
  const v = view([
    {
      lane: L("ui"),
      members: [
        member(agent("w-sched", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p" } })),
        member(agent("w-hand", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p" } })),
      ],
    },
  ]);

  const tl = run(s, [v]);
  assert.equal(tl.shown.length, 1, `expected one moving row, got ${tl.shown.map(r => r.key).join(", ")}`);
  assert.equal(tl.shown[0].key, "work:wrk_a");
  assert.deepEqual([...tl.shown[0].agentIds].sort(), ["w-hand", "w-sched"]);
  assert.equal(tl.approved.length, 0);
  assert.equal(tl.counts.now, 1);

  // Also works when promise.workIds is empty but active work row carries revision-matching promiseRef.
  const sRefOnly = status({
    promises: [promise("p", "Shared promise feature", { state: "awaiting-start", workIds: [] })],
    work: [{
      workId: "wrk_a",
      project: P,
      lane: "ui",
      state: "active",
      promiseRef: "proposal:p",
      authRevision: 2,
      nextAction: "Shared promise feature",
      dispatch: { attempts: [{ agentId: "w-sched" }] },
    }],
  });
  const tlRefOnly = run(sRefOnly, [v]);
  assert.equal(tlRefOnly.shown.length, 1);
  assert.equal(tlRefOnly.shown[0].key, "work:wrk_a");
  assert.deepEqual([...tlRefOnly.shown[0].agentIds].sort(), ["w-hand", "w-sched"]);
  assert.equal(tlRefOnly.approved.length, 0);
});

test("H1: reviewer with explicit vs.promise-ref stays on its own promise despite matching title on another promise", () => {
  // Case A: p-own and p-other share the exact same title; reviewer explicitly names p-own.
  const sSameTitle = status({
    promises: [
      promise("p-own", "Same title", { state: "in-progress" }),
      promise("p-other", "Same title", { state: "in-progress" }),
    ],
  });
  const vSameTitle = view([
    {
      lane: L("ui"),
      members: [
        member(agent("w-other", { labels: { profile: "Implement", feature: "Same title", "vs.promise-ref": "proposal:p-other" } })),
        member(agent("r-own", { labels: { profile: "Review", feature: "Same title", "vs.promise-ref": "proposal:p-own" } }), { agentType: "review" }),
      ],
    },
  ]);
  const tlA = run(sSameTitle, [vSameTitle]);
  assert.equal(tlA.shown.length, 2, `expected 2 separate promise rows, got ${tlA.shown.map(r => r.key).join(", ")}`);
  const rowOwnA = tlA.shown.find(r => r.key === "promise:p-own");
  const rowOtherA = tlA.shown.find(r => r.key === "promise:p-other");
  assert.ok(rowOwnA && rowOtherA);
  assert.deepEqual(rowOwnA.agentIds, ["r-own"]);
  assert.deepEqual(rowOtherA.agentIds, ["w-other"]);

  // Case B: p-own has a different title than the reviewer's labels.feature, which matches w-other on p-other.
  const sDiffTitle = status({
    promises: [
      promise("p-own", "Own promise", { state: "in-progress" }),
      promise("p-other", "Other promise", { state: "in-progress" }),
    ],
  });
  const vDiffTitle = view([
    {
      lane: L("ui"),
      members: [
        member(agent("w-other", { labels: { profile: "Implement", feature: "Shared feature", "vs.promise-ref": "proposal:p-other" } })),
        member(agent("r-own", { labels: { profile: "Review", feature: "Shared feature", "vs.promise-ref": "proposal:p-own" } }), { agentType: "review" }),
      ],
    },
  ]);
  const tlB = run(sDiffTitle, [vDiffTitle]);
  assert.equal(tlB.shown.length, 2, `expected 2 separate rows, got ${tlB.shown.map(r => r.key).join(", ")}`);
  const rowOwnB = tlB.shown.find(r => r.key === "promise:p-own");
  assert.ok(rowOwnB, "reviewer stays on promise:p-own");
  assert.deepEqual(rowOwnB.agentIds, ["r-own"]);
});
