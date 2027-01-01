import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as scheduler from "../server/studio-scheduler.mjs";
import { buildFloorModel } from "../src/floorLogic.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { buildFloorSupervision, floorSupervisionState, fitMeasuredSupervisionRows, fitSupervisionRows, groupSupervisionRows } from "../src/floorSupervision.ts";
import { DEMO_FLOOR_SUPERVISION_PROJECT, demoFloorSupervisionData } from "../src/floorSupervisionDemo.ts";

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
  assert.deepEqual(preview.landed.todayItems.map(card => card.key), [landed.rowKey]);
  assert.equal(preview.landed.items[0].outcome, "Added to the project");
  // Floor also marks shipped work Live when runtime verification is inapplicable.
  assert.equal(preview.landed.items[1].outcome, "Added to the project");
  assert.deepEqual(preview.frozen.map(card => [card.key, card.reason]), [
    [restart.rowKey, "Waiting for restart"], [mapOnly.key, "Waiting for restart"],
  ]);
  // A restart wait can roll up a group with unfinished siblings.
  assert.deepEqual(preview.frozen.map(card => card.outcome), [null, null]);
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
  // `search` explicitly declares dependencies: ["import"] and `import` is still running,
  // so under the 4809 classifier it waits on Import rather than falling back to "Waiting for a run slot".
  assert.equal(preview.coming[0].reason, "Starts after Import");
  for (const card of [...preview.moving, ...preview.frozen, ...preview.coming]) {
    assert.ok(base.inspectors[card.inspectKey]);
  }
});

test("real studio-scheduler producer: queued item with running dependency waits on it, queued item with no dependency waits for a run slot", () => {
  const projectId = "sample";
  const lane = { id: "desk", name: "Desk" };
  const at = new Date(now - 30_000).toISOString();
  const dir = mkdtempSync(join(tmpdir(), "floor-sup-producer-"));
  try {
    const root = join(dir, projectId);
    mkdirSync(join(root, "docs", "lanes", "desk"), { recursive: true });
    mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
    writeFileSync(join(root, "docs", "lanes", "desk", "TASKS.json"), JSON.stringify({ units: [] }));
    writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({
      projects: {},
      work: {
        import: {
          workId: "import", project: projectId, lane: "desk", nextAction: "Build import", state: "running",
          dispatch: { attempts: [{ agentId: "import-agent", ts: at }] },
        },
        search: {
          workId: "search", project: projectId, lane: "desk", nextAction: "Index search", state: "queued",
          dependencies: ["import"],
        },
        plain: {
          workId: "plain", project: projectId, lane: "desk", nextAction: "Plain queued task", state: "queued",
          dependencies: [],
        },
      },
      events: [], opLog: {}, opOrder: [], pending: {}, waves: {},
    }));
    const raw = scheduler.schedulerStatus({
      homeDir: dir, rootDir: dir, project: projectId,
      teamsConfig: { teams: [{ id: projectId, paths: [root], lanes: [lane] }] },
      readProposalsFn: () => ({ proposals: [] }),
      authorizePromiseFn: () => ({ authorized: false }),
    });
    assert.deepEqual(raw.work.find(w => w.workId === "search")?.dependencies, ["import"]);
    assert.deepEqual(raw.work.find(w => w.workId === "plain")?.dependencies, []);

    const status = parseSchedulerStatus(JSON.parse(JSON.stringify(raw)));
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
    const timing = buildFeatureTimelineTiming({ status, projectId, pending: [], views, now });
    const base = buildFloorModel({ timing, status, projectId, views, now, disconnected: false, lastSyncedMs: now });
    const preview = buildFloorSupervision(base, { now });
    const byKey = Object.fromEntries(preview.coming.map(card => [card.key, card]));
    assert.equal(byKey["work:search"]?.reason, "Starts after Import");
    assert.equal(byKey["work:plain"]?.reason, "Waiting for a run slot");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finished cards reuse exact completion context and promise assignments", () => {
  const projectId = "sample";
  const lane = { id: "desk", name: "Desk" };
  const sha = "abcdef1234567890";
  const finishedAt = new Date(now - 60_000).toISOString();
  const completion = (scope, detail) => ({ scope, outcomes: [{ title: "Result", detail }] });
  const work = (id, fields = {}) => ({
    workId: id, project: projectId, lane: lane.id, state: "done", nextAction: `Finished ${id}`,
    publish: { state: "published", sha, finishedAt }, ...fields,
  });
  const task = (id, scope, detail, commit = sha.slice(0, 8)) => ({
    id, goal: "Intended acceptance", status: "done", feature: "Import", commit, completion: completion(scope, detail),
  });
  const views = [{
    team: { id: projectId, name: "Sample", lanes: [lane] },
    lanes: [{ lane, members: [{ agent: { id: "worker", labels: { part: "p/retry" } } }] }],
  }];
  const promises = [{ id: "p", parts: [{ id: "retry", title: "Retry", working: [] }] }];
  const status = parseSchedulerStatus({
    work: [work("exact", { dispatch: { attempts: [{ agentId: "worker", profile: "Implement" }] } })],
    laneFeatureUnits: {
      "sample/desk": [task("EXACT", "milestone", "Retry resumes from the saved cursor")],
      "sample/other": [task("exact", "project", "Wrong lane")],
      "other/desk": [task("exact", "project", "Wrong project")],
    },
  });
  const timing = buildFeatureTimelineTiming({ status, projectId, pending: [], views: [], now });
  assert.equal(Object.hasOwn(timing.finishedRows[0], "completionWorkId"), false);
  const base = buildFloorModel({ timing, status, projectId, views: [], now, disconnected: false, lastSyncedMs: now });
  const options = { now, projectId, status, promises, views };
  const { items } = buildFloorSupervision(base, options).landed;
  assert.equal(items.length, 1);
  assert.equal(items[0].scope, "Milestone");
  assert.equal(items[0].outcome, "Retry resumes from the saved cursor");
  assert.deepEqual(items[0].part, { promiseId: "p", partId: "retry", title: "Retry" });

  const rawStatus = { ...status, laneFeatureUnits: { "sample/desk": [{
    ...status.laneFeatureUnits["sample/desk"][0], status: " DONE ",
  }] } };
  assert.equal(buildFloorSupervision(base, { ...options, status: rawStatus }).landed.items[0].scope, "Milestone");

  const stale = task("exact", "milestone", "Outcome for an earlier landing", "1234567");
  const duplicate = [...status.laneFeatureUnits["sample/desk"], ...status.laneFeatureUnits["sample/desk"]];
  for (const units of [[stale], duplicate, []]) {
    const changed = { ...status, laneFeatureUnits: { ...status.laneFeatureUnits, "sample/desk": units } };
    const [card] = buildFloorSupervision(base, { ...options, status: changed }).landed.items;
    assert.equal(card.scope, null);
    assert.equal(card.outcome, "Added to the project");
  }

  const second = task("second", "feature", "Another completed unit");
  const aggregateStatus = {
    ...status, work: [...status.work, work("second")],
    laneFeatureUnits: { "sample/desk": [...status.laneFeatureUnits["sample/desk"], second] },
  };
  const aggregateTiming = buildFeatureTimelineTiming({ status: aggregateStatus, projectId, pending: [], views: [], now });
  const aggregate = buildFloorModel({
    timing: aggregateTiming, status: aggregateStatus, projectId, views: [], now, disconnected: false, lastSyncedMs: now,
  });
  const combined = buildFloorSupervision(aggregate, { ...options, status: aggregateStatus }).landed.items;
  assert.equal(combined.length, 1);
  assert.equal(combined[0].outcome, "Added to the project");
  assert.equal(combined[0].part, null);

  const sharedHistoryStatus = {
    ...status,
    history: {
      generatedAt: now,
      runningVersionState: "checked",
      workRunning: { exact: true },
      units: [{ unit: "other", workId: "other", feature: null, kind: null, writerStartAt: null, lastEventAt: now, landedAt: now - 60_000, landedSha: sha }],
    },
  };
  const sharedHistoryModel = buildFloorModel({
    timing, status: sharedHistoryStatus, projectId, views: [], now, disconnected: false, lastSyncedMs: now,
  });
  assert.equal(sharedHistoryModel.finished[0].completionWorkId, undefined);

  const bundledPromiseStatus = {
    ...status,
    promises: [{ project: projectId, lane: lane.id, proposalId: "bundle", title: "Bundle", state: "landed", workIds: ["exact", "other"] }],
  };
  const bundledPromiseModel = buildFloorModel({
    timing, status: bundledPromiseStatus, projectId, views: [], now, disconnected: false, lastSyncedMs: now,
  });
  assert.equal(bundledPromiseModel.finished[0].completionWorkId, undefined);
});

test("desktop cap fits complete rows and reserves the more control only when needed", () => {
  assert.equal(fitSupervisionRows(8, 300, 60, 6, 32), 4);
  assert.equal(fitSupervisionRows(5, 324, 60, 6, 32), 5);
  assert.equal(fitSupervisionRows(5, 323, 60, 6, 32), 4);
  assert.equal(fitSupervisionRows(5, 10, 60, 6, 32), 0);
  // Variable-height dense cards shrink cleanly so Show more stays inside the band.
  assert.equal(fitMeasuredSupervisionRows([82, 82, 82, 82, 82, 82, 82], 26, 670, 6, 32), 7);
  assert.equal(fitMeasuredSupervisionRows([115, 115, 115, 115, 115, 115, 115], 8, 670, 6, 32), 5);
  assert.equal(fitMeasuredSupervisionRows([115, 115, 115, 115, 115], 5, 670, 6, 32), 5);
  assert.equal(fitMeasuredSupervisionRows([700], 3, 670, 6, 32), 0);
});

test("groups canonical promise parts within a state and preserves their reasons and inspection", () => {
  const parts = Array.from({ length: 5 }, (_, i) => ({
    id: `part-${i + 1}`, title: `Section ${i + 1}`, features: [`Section ${i + 1}`], working: [],
  }));
  const promise = { id: "promise", title: "Release readiness", parts };
  const rows = ["a", "b", "c", "d", "e", "f"].map(id => item("nx", `work:${id}`, { waitsOnText: `Waiting for ${id}` }));
  const [a, b, c, d, e, f] = rows;
  const preview = buildFloorSupervision(model({
    nextUp: [a, b, c, d, f], unblock: [{ ...e, kind: "paused" }],
    inspectors: Object.fromEntries(rows.map(row => [row.key, { featureKey: "feature:section 2" }])),
  }), {
    now, promises: [promise],
    evidenceByRowKey: new Map([[a.rowKey, 3], [b.rowKey, 4], [c.rowKey, 5], [d.rowKey, 5], [e.rowKey, 4]]
      .map(([key, n]) => [key, { partRef: `promise/part-${n}` }])),
  });
  const [group, standalone] = groupSupervisionRows(preview.coming, [promise]);
  assert.equal(group.title, "Release readiness");
  assert.equal(group.summary, "Parts 3–5 waiting · 4 items");
  assert.deepEqual(group.cards.map(card => [card.reason, card.inspectKey]), [a, b, c, d].map(row => [row.waitsOnText, row.key]));
  assert.equal(standalone.card.key, f.rowKey);
  assert.equal(groupSupervisionRows(preview.frozen, [promise])[0].card.key, e.rowKey);
});

test("uses exact work scope, leaving title-only and mixed work unclassified", () => {
  const ids = ["milestone", "feature", "project"];
  const rows = ids.map(id => item("mv", `work:${id}`, { state: "building", workIds: [id] }));
  const mixed = item("mv", "work:mixed", { state: "building", workIds: ids, title: "Project milestone" });
  const long = "Wait for the deployment window and confirmation from the staging operator before starting";
  const blocked = item("ub", "work:blocked", { kind: "waiting", reason: long });
  const preview = buildFloorSupervision(model({ moving: [...rows, mixed], unblock: [blocked] }), {
    now, projectId: "sample", status: { work: ids.map(kind => ({ workId: kind, project: "sample", lane: "desk", kind })) },
  });
  assert.deepEqual(preview.moving.map(card => card.scope), ["Milestone", "Feature", "Project", null]);
  assert.equal(preview.frozen[0].fullReason, long);
  assert.ok(long.startsWith(preview.frozen[0].reason.replace(/…$/, "") + " "));
});

test("does not merge gaps in ranges, distinct states, unknown part ids, or cross-lane next rows", () => {
  const parts = Array.from({ length: 5 }, (_, i) => ({
    id: `p${i + 1}`, title: `Idea ${i + 1}`, working: [],
  }));
  const promise = { id: "saved", title: "Work through the saved ideas", parts };
  const makeCard = (key, partId, state = "coming", canonicalPart = true) => ({
    key, title: `Part ${partId} of Work through the saved ideas`, inspectKey: `nx:${key}`,
    scope: null, outcome: null,
    part: { promiseId: promise.id, partId, title: `Idea ${partId}` },
    canonicalPart, state, reason: "Waiting to be scheduled",
  });

  // Gap at p3 splits [p1, p2] and [p4, p5] into separate groups; out-of-order cards sort canonically.
  const gapped = groupSupervisionRows([
    makeCard("a", "p2"), makeCard("b", "p4"), makeCard("c", "p1"), makeCard("d", "p5"),
    makeCard("u", "missing"), makeCard("t", "p3", "coming", false),
  ], [promise]);
  assert.deepEqual(gapped.map(row => "card" in row ? row.card.key : [row.summary, row.cards.map(c => c.key)]), [
    ["Parts 1–2 waiting", ["c", "a"]],
    ["Parts 4–5 waiting", ["b", "d"]],
    "u",
    "t",
  ]);

  // Isolated non-contiguous parts [p1, p3] stay standalone; distinct states never merge.
  const isolated = groupSupervisionRows([
    makeCard("p1-c", "p1", "coming"),
    makeCard("p3-c", "p3", "coming"),
    makeCard("p2-m", "p2", "moving"),
    makeCard("p3-m", "p3", "moving"),
  ], [promise]);
  assert.deepEqual(isolated.map(row => "card" in row ? row.card.key : [row.summary, row.cards.map(c => c.key)]), [
    "p1-c", "p3-c", ["Parts 2–3 moving", ["p2-m", "p3-m"]],
  ]);

  // next:<lane>:<unitId> joins only the matching project+lane work entry (never another lane or ambiguous duplicates).
  const nextRows = [
    item("nx", "next:dock:saved-p3", { title: "Part 3 of Work through the saved ideas" }),
    item("nx", "next:dock:other-lane", { title: "Other lane unit" }),
    item("nx", "next:dock:dup", { title: "Duplicate work id" }),
    item("nx", "next:dock:unlinked", { title: "Part 4 of Work through the saved ideas" }),
  ];
  const views = [{
    team: { id: "harborworks", name: "HarborWorks", lanes: [{ id: "dock", name: "Dock" }] },
    lanes: [{ lane: { id: "dock", name: "Dock" }, members: [
      { agent: { id: "a-p3", labels: { part: "saved/p3" } } },
      { agent: { id: "a-other", labels: { part: "saved/p4" } } },
      { agent: { id: "a-dup", labels: { part: "saved/p5" } } },
    ] }],
  }];
  const status = {
    work: [
      { workId: "saved-p3", project: "harborworks", lane: "dock", kind: "feature", dispatch: { attempts: [{ agentId: "a-p3" }] } },
      { workId: "other-lane", project: "harborworks", lane: "yard", kind: "milestone", dispatch: { attempts: [{ agentId: "a-other" }] } },
      { workId: "dup", project: "harborworks", lane: "dock", kind: "feature", dispatch: { attempts: [{ agentId: "a-dup" }] } },
      { workId: "dup", project: "harborworks", lane: "dock", kind: "feature", dispatch: { attempts: [{ agentId: "a-dup" }] } },
    ],
  };
  const preview = buildFloorSupervision(model({ nextUp: nextRows }), {
    now, projectId: "harborworks", status, views, promises: [promise],
  });
  assert.deepEqual(preview.coming.map(card => [card.key, card.scope, card.part?.partId ?? null, card.canonicalPart]), [
    ["next:dock:saved-p3", "Feature", "p3", true],
    ["next:dock:other-lane", null, null, false],
    ["next:dock:dup", null, null, false],
    ["next:dock:unlinked", null, null, false],
  ]);
});

test("isolated Floor supervision demo fixture feeds dense bands, verified groups, map tiles, inspectors, and landed items", () => {
  const fx = demoFloorSupervisionData(DEMO_FLOOR_SUPERVISION_PROJECT, now);
  const status = parseSchedulerStatus(fx.status);
  assert.ok(status, "demo scheduler status parses cleanly");
  assert.deepEqual(demoFloorSupervisionData("efi", now).promises, []);
  const views = [{
    team: { id: DEMO_FLOOR_SUPERVISION_PROJECT, name: "VibeSquad", lanes: [{ id: "ui-bois", name: "UI Bois" }] },
    lanes: [{ lane: { id: "ui-bois", name: "UI Bois" }, members: fx.agents.map(agent => ({ kind: "worker", agent })) }],
  }];
  const timing = buildFeatureTimelineTiming({
    status, projectId: DEMO_FLOOR_SUPERVISION_PROJECT, pending: [], views, now, history: status.history ?? null,
  });
  const floor = buildFloorModel({
    timing, status, projectId: DEMO_FLOOR_SUPERVISION_PROJECT, views, now, disconnected: false, lastSyncedMs: now,
  });
  const supervision = buildFloorSupervision(floor, {
    now, projectId: DEMO_FLOOR_SUPERVISION_PROJECT, status, views, promises: fx.promises,
  });
  assert.ok(supervision.moving.length >= 7, `expected dense moving band, got ${supervision.moving.length}`);
  assert.ok(supervision.frozen.length >= 8, `expected dense frozen band, got ${supervision.frozen.length}`);
  assert.ok(supervision.coming.length >= 12, `expected dense coming band, got ${supervision.coming.length}`);
  assert.ok(supervision.landed.todayCount >= 3, `expected landed-today items, got ${supervision.landed.todayCount}`);
  assert.ok(floor.mapTiles.length >= 3, `expected Project Map tiles, got ${floor.mapTiles.length}`);
  assert.ok(supervision.frozen.some(card => card.fullReason), "frozen band includes a truncated expandable reason");
  assert.ok(supervision.frozen.some(card => card.scope === "Milestone"), "frozen band retains Milestone scope");
  const movingRows = groupSupervisionRows(supervision.moving, fx.promises);
  const movingGroup = movingRows.find(row => "cards" in row && row.title === "Floor Supervision Pack");
  assert.ok(movingGroup && "cards" in movingGroup);
  assert.equal(movingGroup.summary, "Parts 1–2 moving");
  assert.equal(movingGroup.cards.length, 2);
  const comingRows = groupSupervisionRows(supervision.coming, fx.promises);
  const comingGroup = comingRows.find(row => "cards" in row && row.title === "Work through the saved ideas");
  assert.ok(comingGroup && "cards" in comingGroup);
  assert.equal(comingGroup.summary, "Parts 3–9 waiting");
  assert.equal(comingGroup.cards.length, 7);
  assert.ok(comingRows.some(row => "card" in row && row.card.title.includes("Saved Ideas Archive")),
    "unlinked title-similar card stays standalone");
  for (const card of [...supervision.moving, ...supervision.frozen, ...supervision.coming, ...supervision.landed.todayItems]) {
    if (card.inspectKey) assert.ok(Object.hasOwn(floor.inspectors, card.inspectKey), `missing inspector for ${card.key}`);
  }
  assert.ok(supervision.moving.every(c => c.inspectKey), "every moving card is inspectable");
  assert.ok(comingGroup.cards.every(c => c.inspectKey), "every grouped coming part is individually inspectable");
});
