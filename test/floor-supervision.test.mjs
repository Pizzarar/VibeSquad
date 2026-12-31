import assert from "node:assert/strict";
import test from "node:test";
import { buildFloorModel } from "../src/floorLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { buildFloorSupervision, floorSupervisionState } from "../src/floorSupervision.ts";

const now = Date.parse("2026-12-31T16:00:00Z");
const item = (band, rowKey, fields = {}) => ({
  key: `${band}:${rowKey}`, rowKey, title: "Same title", ...fields,
});
const model = (fields = {}) => ({
  unblock: [], moving: [], approved: [], nextUp: [], finished: [],
  mapTiles: [], inspectors: {}, cuesFrozen: false, ...fields,
});

test("state uses concrete prerequisites, short reasons and evidence of a rework loop", () => {
  const state = (source, item) => floorSupervisionState({ source, item });
  assert.deepEqual(state("moving", { state: "checking" }), { state: "moving", reason: "Being checked" });
  assert.equal(state("moving", { state: "rework", failedChecks: 1 }).state, "moving");
  assert.deepEqual(state("moving", { state: "rework", failedChecks: 2 }), {
    state: "frozen", reason: "Rework after 2 failed checks",
  });
  assert.deepEqual(state("next", { awaitingOwnerOk: true }), { state: "frozen", reason: "Needs your OK to start" });
  assert.equal(state("next", { waitKind: "you" }).reason, "Waiting for you to resume work");
  assert.deepEqual(state("next", { isApproved: true, waitsOnText: "Starts after Search indexing" }), {
    state: "coming", reason: "Starts after Search indexing",
  });
  assert.deepEqual(state("next", {}), { state: "coming", reason: "Waiting to be scheduled" });
  assert.deepEqual(state("approved", {}), { state: "coming", reason: "Waiting for a lead to pick up" });
  const reason = state("unblock", { kind: "failed", reason: `Needs  ${"🛠".repeat(80)}` }).reason;
  assert.ok(reason.length <= 60);
  assert.match(reason, /^Needs [🛠]+…$/u);
  assert.equal(state("unblock", { kind: "paused", reason: "  " }).reason, "Waiting for work to resume");
});

test("one stable row identity across bands, with Inspect opening the representative source", () => {
  const id = "work:sync";
  const blocked = item("ub", id, { kind: "needs-you", reason: "Choose the import source" });
  const checked = item("mv", id, { state: "checking" });
  const next = item("nx", id, { waitKind: "slot" });
  const failed = item("ub", id, { key: blocked.key + ":fail", kind: "failed" });
  const stall = item("ub", "work:quiet", { kind: "stalled" });
  const second = item("mv", "work:other", { state: "building" });
  const preview = buildFloorSupervision(model({
    unblock: [stall, blocked, failed],
    moving: [checked, second], nextUp: [next],
    inspectors: { [blocked.key]: { rowKey: id }, [checked.key]: { rowKey: id } },
    cuesFrozen: true,
  }), { now });
  assert.deepEqual(preview.frozen.map(card => card.key), [id, stall.rowKey]);
  assert.equal(preview.frozen[0].inspectKey, blocked.key);
  assert.equal(preview.frozen[0].reason, blocked.reason);
  assert.deepEqual(preview.moving.map(card => card.key), [second.rowKey]);
  assert.equal(preview.moving[0].inspectKey, null);
  assert.deepEqual(preview.coming, []);
  assert.equal(preview.cuesFrozen, true);
  assert.equal(buildFloorSupervision(model({ moving: [checked] }), { now }).moving[0].key, id);
  assert.equal(buildFloorSupervision(model({ nextUp: [next] }), { now }).coming[0].key, id);
});

test("landed data folds once, counts ET today, and keeps restart waits Frozen", () => {
  const endedAt = Date.parse("2026-12-31T05:00:00Z");
  const landed = item("fn", "work:landed", { subLabel: "Landed", endedAt });
  const old = item("fn", "work:old", { isLive: true, endedAt: endedAt - 1 });
  const unstamped = item("fn", "work:undated", { subLabel: "Landed", endedAt: null });
  const restart = item("fn", "work:restart", { subLabel: "Waiting for restart", endedAt });
  const mapOnly = item("feature", null, {
    key: "feature:search", tileState: "waiting-restart", pieces: [],
  });
  const preview = buildFloorSupervision(model({
    finished: [landed, landed, old, unstamped, restart],
    mapTiles: [mapOnly],
    nextUp: [item("nx", landed.rowKey, { waitKind: "slot" })],
  }), { now });
  assert.deepEqual(preview.landed.items.map(card => card.key), [landed.rowKey, old.rowKey, unstamped.rowKey]);
  assert.equal(preview.landed.todayCount, 1);
  assert.equal(preview.landed.items[0].outcome, "Added to the project");
  // Floor also marks shipped work Live when runtime verification is inapplicable.
  assert.equal(preview.landed.items[1].outcome, "Added to the project");
  assert.deepEqual(preview.frozen.map(card => [card.key, card.reason]), [
    [restart.rowKey, "Waiting for restart"], [mapOnly.key, "Waiting for restart"],
  ]);
  assert.deepEqual(preview.coming, []);
});

test("missing completion metadata stays empty and a mapped part needs exact evidence", () => {
  const a = item("fn", "work:shell-milestone", { subLabel: "Landed", partCount: 5, title: "Shell milestone" });
  const b = item("fn", "work:handoff", { subLabel: "Landed" });
  const c = item("fn", "work:tests", { subLabel: "Landed" });
  const d = item("fn", "feat:search", { subLabel: "Landed" });
  const e = item("fn", "work:mixed", { subLabel: "Landed" });
  const inspectors = {
    [b.key]: { featureKey: "feature:search" },
    [c.key]: { featureKey: "feature:search engine" },
    [e.key]: { featureKey: "feature:ambiguous" },
  };
  const part = (id, title, features) => ({ id, title, features, working: [] });
  const options = {
    now,
    projectId: "sample",
    promises: [{ id: "p", parts: [
      part("fast", "Fast search", ["Search engine", "Ambiguous"]),
      part("safe", "Safe search", ["Ambiguous"]),
    ] }],
    evidenceByRowKey: new Map([[b.rowKey, { scope: "Milestone", outcome: "Import retries retain progress" }]]),
  };
  const { landed: { items } } = buildFloorSupervision(model({ finished: [a, b, c, d, e], inspectors }), options);
  assert.deepEqual(items.map(card => [card.scope, card.outcome, card.part?.title ?? null]), [
    [null, "Added to the project", null],
    ["Milestone", "Import retries retain progress", null],
    [null, "Added to the project", "Fast search"],
    ["Feature", "Added to the project", null],
    [null, "Added to the project", null],
  ]);
});

test("an aggregate Map tile cannot replace individually tracked sibling rows", () => {
  const a = item("nx", "work:one", { waitKind: "slot" });
  const b = item("mv", "work:two", { state: "building" });
  const tile = item("feature", a.rowKey, {
    tileState: "blocked", statusText: "Review failed", pieces: [{ rowKey: a.rowKey }, { rowKey: b.rowKey }],
  });
  const preview = buildFloorSupervision(model({ mapTiles: [tile], nextUp: [a], moving: [b] }), { now });
  assert.deepEqual(preview.frozen, []);
  assert.deepEqual(preview.moving.map(card => card.key), [b.rowKey]);
  assert.deepEqual(preview.coming.map(card => card.key), [a.rowKey]);
});

test("works with the existing Floor model on a mixed scheduler snapshot", () => {
  const projectId = "sample";
  const common = { project: projectId, lane: "desk" };
  const at = new Date(now - 30_000).toISOString();
  const lane = { id: "desk", name: "Desk" };
  const views = [{
    team: { id: projectId, name: "Sample", lanes: [lane] },
    lanes: [{ lane, members: [{
      kind: "worker", agentType: "implement", attention: null,
      agent: {
        id: "import-agent", status: "running", title: "Build import",
        provider: "claude", createdAt: at, updatedAt: at, lastActivityAt: at,
        labels: { team: projectId, lane: lane.id, role: "worker", unit: "import" },
      },
    }] }],
  }];
  const status = {
    projects: {}, laneBlocked: {}, laneNext: {}, promises: [],
    work: [
      { ...common, workId: "import", nextAction: "Build import", state: "running",
        dispatch: { attempts: [{ agentId: "import-agent", ts: at }] } },
      { ...common, workId: "restore", nextAction: "Restore reply", state: "blocked", blockReason: "The staging branch was removed" },
      { ...common, workId: "search", nextAction: "Index search", state: "queued", dependencies: ["import"] },
    ],
  };
  const timing = buildFeatureTimelineTiming({ status, projectId, pending: [], views, now });
  const base = buildFloorModel({ timing, status, projectId, views, now, disconnected: false, lastSyncedMs: now });
  const preview = buildFloorSupervision(base, { now });
  assert.deepEqual(preview.moving.map(card => card.inspectKey), [base.moving[0].key]);
  assert.match(preview.frozen[0].reason, /staging branch/i);
  assert.equal(preview.coming[0].reason, "Waiting for a run slot");
  for (const card of [...preview.moving, ...preview.frozen, ...preview.coming]) {
    assert.ok(base.inspectors[card.inspectKey]);
  }
});
