import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as scheduler from "../server/studio-scheduler.mjs";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { buildFloorHistorySplit } from "../src/floorHistorySplit.ts";
import { buildFloorModel, classifyFloorNextItem } from "../src/floorLogic.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

const P = "harborworks";
const NOW = Date.parse("2027-01-01T15:00:00Z");

const makeView = (lanes) => ({
  team: {
    id: P,
    name: "HarborWorks",
    color: "#4fd6cf",
    lanes: lanes.map((l) => ({ id: l.id, name: l.name ?? l.id })),
  },
  lanes: lanes.map((l) => ({
    lane: { id: l.id, name: l.name ?? l.id },
    members: l.members ?? [],
  })),
});

const makeMember = (agent, extra = {}) => ({
  agent,
  kind: extra.kind ?? "worker",
  agentType: extra.agentType ?? "builder",
  attention: extra.attention ?? null,
});

const makeAgent = (id, overrides = {}) => ({
  id,
  provider: "gemini",
  title: id,
  status: "idle",
  cwd: `/workspace/${P}`,
  updatedAt: new Date(NOW - 30_000).toISOString(),
  lastActivityAt: new Date(NOW - 30_000).toISOString(),
  labels: { role: "worker", lane: "dock", team: P },
  ...overrides,
});

const makeStatus = (overrides = {}) => ({
  ok: true,
  projects: {},
  work: [],
  promises: [],
  laneNext: {},
  laneBlocked: {},
  laneFeatureUnits: {},
  history: { generatedAt: NOW, runningVersionState: "checked", units: [] },
  ...overrides,
});

const build = ({ status, views, promises = [], pending = [] }) => {
  const timing = buildFeatureTimelineTiming({
    status,
    projectId: P,
    pending,
    views,
    now: NOW,
    history: status?.history ?? null,
  });
  return buildFloorModel({
    timing,
    groupsExtra: { status, projectId: P, views, history: status?.history ?? null },
    status,
    projectId: P,
    views,
    promises,
    now: NOW,
    disconnected: false,
    lastSyncedMs: NOW - 2_000,
  });
};

test("classifyFloorNextItem precedence: owner > held > waiting > unknown > ready", () => {
  assert.equal(classifyFloorNextItem({ rawState: "todo" }), "ready");
  assert.equal(classifyFloorNextItem({ rawState: "queued" }), "ready");
  assert.equal(classifyFloorNextItem({ rawState: "planned" }), "ready");
  assert.equal(classifyFloorNextItem({ rawState: "", isApproved: true }), "ready");
  assert.equal(classifyFloorNextItem({ rawState: "todo", unresolvedDeps: [] }), "ready");

  assert.equal(classifyFloorNextItem({ rawState: "" }), "unknown");
  assert.equal(classifyFloorNextItem({ rawState: "unknown" }), "unknown");
  assert.equal(classifyFloorNextItem({ rawState: "mystery-state" }), "unknown");
  assert.equal(classifyFloorNextItem({ rawState: "todo", stateUnknown: true }), "unknown");

  assert.equal(classifyFloorNextItem({ rawState: "todo", unresolvedDeps: ["u-dep"] }), "waiting");
  assert.equal(classifyFloorNextItem({ rawState: "unknown", unresolvedDeps: ["u-dep"] }), "waiting");

  assert.equal(classifyFloorNextItem({ rawState: "held" }), "held");
  assert.equal(classifyFloorNextItem({ rawState: "parked" }), "held");
  assert.equal(classifyFloorNextItem({ rawState: "todo", hold: true, unresolvedDeps: ["u-dep"] }), "held");

  assert.equal(classifyFloorNextItem({ rawState: "todo", awaitingOwnerOk: true, hold: true, unresolvedDeps: ["u-dep"] }), "owner");
  assert.equal(classifyFloorNextItem({ rawState: "needs-owner" }), "owner");
  assert.equal(classifyFloorNextItem({ rawState: "held", hasOwnerAsk: true }), "owner");
});

test("mixed fixture: header counts equal drilldown lists and ids, duplicates count once, Moving counts work items only", () => {
  // 1 moving work item (with 2 active workers attached: writer + reviewer -> STILL 1 moving work item, never 2 worker slots!)
  const writer = makeAgent("hw-writer-1", {
    status: "running",
    activeTurn: { turnId: "t1", startedAt: new Date(NOW - 5 * 60_000).toISOString() },
    labels: { role: "worker", lane: "dock", team: P, unit: "u-moving-1", feature: "Pier Crane" },
  });
  const reviewer = makeAgent("hw-rev-1", {
    status: "running",
    activeTurn: { turnId: "t2", startedAt: new Date(NOW - 2 * 60_000).toISOString() },
    labels: { role: "worker", profile: "Review", lane: "dock", team: P, unit: "u-moving-1", feature: "Pier Crane" },
  });

  const status = makeStatus({
    work: [
      {
        workId: "u-moving-1",
        project: P,
        lane: "dock",
        state: "active",
        nextAction: "Pier Crane boom swing",
        dispatch: {
          attempts: [
            { agentId: "hw-writer-1", ts: new Date(NOW - 5 * 60_000).toISOString() },
            { agentId: "hw-rev-1", ts: new Date(NOW - 2 * 60_000).toISOString() },
          ],
        },
      },
      // Duplicate row for the SAME feature/unit as laneNext u-ready-1!
      {
        workId: "u-ready-1",
        project: P,
        lane: "dock",
        state: "queued",
        nextAction: "Fog Horn",
      },
      // Landed item — must NOT appear in Next or Moving!
      {
        workId: "u-landed-1",
        project: P,
        lane: "dock",
        state: "done",
        nextAction: "Dock Lanterns",
        publish: { state: "published", finishedAt: new Date(NOW - 30 * 60_000).toISOString() },
      },
    ],
    promises: [],
    laneNext: {
      [`${P}/dock`]: [
        // 2 confirmed ready items (plus duplicate of u-ready-1 in both work & laneNext)
        { id: "u-ready-1", status: "todo", goal: "Fog Horn", feature: "Fog Horn" },
        { id: "u-ready-1", status: "todo", goal: "Fog Horn duplicate", feature: "Fog Horn" },
        { id: "u-ready-2", status: "todo", goal: "Anchor Winch", feature: "Anchor Winch", dependsOn: ["u-landed-1"] },
        // 1 dependsOn-blocked item (waiting on unfinished u-ready-1)
        { id: "u-wait-1", status: "todo", goal: "Storm Bell", feature: "Storm Bell", dependsOn: ["u-ready-1"] },
        // 1 unknown item (state cannot be determined)
        { id: "u-unknown-1", status: "unknown", goal: "Tide Sensor", feature: "Tide Sensor" },
      ],
    },
    laneBlocked: {
      [`${P}/dock`]: [
        // 1 held item (no error reason, not needsOwner)
        { id: "u-held-1", goal: "Drydock Pump", reason: "", feature: "Drydock Pump" },
      ],
    },
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        {
          unit: "u-landed-1",
          feature: "Dock Lanterns",
          kind: "feature",
          writerStartAt: NOW - 90 * 60_000,
          lastEventAt: NOW - 30 * 60_000,
          landedAt: NOW - 30 * 60_000,
          landedSha: "abc1234",
          inRunningVersion: true,
        },
      ],
    },
  });

  const pending = [
    {
      teamId: P,
      laneId: "dock",
      authorizationState: "pending",
      proposal: {
        id: "prop-owner-1",
        status: "open",
        title: "Breakwater Gate",
        promise: {
          title: "Breakwater Gate",
          summary: "Approve breakwater gate scope before starting.",
        },
      },
    },
  ];

  const m = build({
    status,
    pending,
    views: [makeView([{ id: "dock", name: "Dock", members: [makeMember(writer), makeMember(reviewer, { agentType: "review" })] }])],
  });

  // 1) Moving counts work items ONLY (2 running workers on 1 unit = 1 moving work item)
  assert.equal(m.counts.moving, m.moving.length);
  assert.equal(m.counts.moving, 1, "two workers on the same unit must count as 1 moving work item, not 2 worker slots");
  assert.deepEqual(m.moving.map((x) => x.title), ["Pier Crane boom swing"]);

  // 2) Exact Next split counts match every drilldown list length by construction
  assert.equal(m.counts.next, m.counts.nextSplit.ready);
  assert.equal(m.counts.nextSplit.ready, m.nextSplit.ready.length);
  assert.equal(m.counts.nextSplit.held, m.nextSplit.held.length);
  assert.equal(m.counts.nextSplit.waiting, m.nextSplit.waiting.length);
  assert.equal(m.counts.nextSplit.owner, m.nextSplit.owner.length);
  assert.equal(m.counts.nextSplit.unknown, m.nextSplit.unknown.length);
  assert.equal(m.counts.nextSplit.total, m.nextUp.length);
  assert.equal(
    m.counts.nextSplit.total,
    m.counts.nextSplit.ready
      + m.counts.nextSplit.held
      + m.counts.nextSplit.waiting
      + m.counts.nextSplit.owner
      + m.counts.nextSplit.unknown,
  );

  // 3) Exact bucket membership & dedupe IDs
  const readyIds = m.nextSplit.ready.map((x) => x.dedupeKey);
  const heldIds = m.nextSplit.held.map((x) => x.dedupeKey);
  const waitingIds = m.nextSplit.waiting.map((x) => x.dedupeKey);
  const ownerIds = m.nextSplit.owner.map((x) => x.dedupeKey);
  const unknownIds = m.nextSplit.unknown.map((x) => x.dedupeKey);

  // u-ready-1 appears in work AND twice in laneNext -> counted ONCE!
  // u-ready-2 depends on u-landed-1 which IS landed -> resolved, so it IS confirmed ready!
  assert.deepEqual(readyIds.sort(), ["unit:u-ready-1", "unit:u-ready-2"]);
  assert.deepEqual(heldIds, ["unit:u-held-1"]);
  assert.deepEqual(waitingIds, ["unit:u-wait-1"]);
  assert.deepEqual(ownerIds, ["promise:prop-owner-1"]);
  assert.deepEqual(unknownIds, ["unit:u-unknown-1"]);

  // 4) Zero duplicates across the entire Next split, and landed + moving never leak into Next
  const allIds = m.nextUp.map((x) => x.dedupeKey);
  assert.equal(new Set(allIds).size, allIds.length, "dedupeKeys must be unique across all Next buckets");
  assert.equal(allIds.includes("unit:u-landed-1"), false, "landed item must never appear in Next");
  assert.equal(allIds.includes("unit:u-moving-1"), false, "moving item must never appear in Next");

  // 5) nextUp order matches the exact bucket split concatenation
  assert.deepEqual(
    m.nextUp.map((x) => x.dedupeKey),
    [
      ...m.nextSplit.ready,
      ...m.nextSplit.held,
      ...m.nextSplit.waiting,
      ...m.nextSplit.owner,
      ...m.nextSplit.unknown,
    ].map((x) => x.dedupeKey),
  );
  assert.equal(m.nextSplit.waiting[0].unresolvedDeps?.length, 1);
  assert.equal(m.nextSplit.waiting[0].waitLabel, "after Fog Horn");
});

test("distinct moving work items each count once; duplicate proposal/promise rows dedupe", () => {
  const w1 = makeAgent("hw-w1", {
    status: "running",
    labels: { role: "worker", lane: "dock", team: P, unit: "u-a", feature: "Alpha Crane" },
  });
  const w2 = makeAgent("hw-w2", {
    status: "running",
    labels: { role: "worker", lane: "dock", team: P, unit: "u-b", feature: "Beta Crane" },
  });
  const status = makeStatus({
    work: [
      { workId: "u-a", project: P, lane: "dock", state: "active", nextAction: "Alpha step", dispatch: { attempts: [{ agentId: "hw-w1", ts: new Date(NOW - 60_000).toISOString() }] } },
      { workId: "u-b", project: P, lane: "dock", state: "active", nextAction: "Beta step", dispatch: { attempts: [{ agentId: "hw-w2", ts: new Date(NOW - 60_000).toISOString() }] } },
      { workId: "u-hold-dup", project: P, lane: "dock", state: "queued", nextAction: "Held dup" },
    ],
    laneNext: {
      [`${P}/dock`]: [
        { id: "u-hold-dup", status: "held", goal: "Held dup", feature: "Held Dup" },
        { id: "u-empty-state", status: "", goal: "Missing state", feature: "Missing State" },
      ],
    },
  });
  const m = build({
    status,
    views: [makeView([{ id: "dock", name: "Dock", members: [makeMember(w1), makeMember(w2)] }])],
  });
  assert.equal(m.counts.moving, 2);
  assert.equal(m.moving.length, 2);
  assert.equal(m.counts.nextSplit.held, 1);
  assert.deepEqual(m.nextSplit.held.map((x) => x.dedupeKey), ["unit:u-hold-dup"]);
  assert.equal(m.counts.nextSplit.unknown, 1);
  assert.deepEqual(m.nextSplit.unknown.map((x) => x.dedupeKey), ["unit:u-empty-state"]);
  assert.equal(m.counts.next, 0);
});

test("count/list parity for every bucket from the same deduped rows", () => {
  const buckets = ["ready", "held", "waiting", "owner", "unknown"];
  const fixtures = [
    {
      name: "empty",
      status: makeStatus({}),
      pending: [],
      views: [makeView([{ id: "dock", name: "Dock", members: [] }])],
    },
    {
      name: "duplicates across buckets",
      status: makeStatus({
        work: [
          { workId: "p-r1", project: P, lane: "dock", state: "queued", nextAction: "Ready One" },
          { workId: "p-h1", project: P, lane: "dock", state: "held", nextAction: "Held One" },
          { workId: "p-u1", project: P, lane: "dock", state: "queued", nextAction: "Unknown Dup" },
        ],
        laneNext: {
          [`${P}/dock`]: [
            { id: "p-r1", status: "todo", goal: "Ready One dup", feature: "Ready One" },
            { id: "p-r2", status: "planned", goal: "Ready Two", feature: "Ready Two" },
            { id: "p-h1", status: "held", goal: "Held One dup", feature: "Held One" },
            { id: "p-w1", status: "todo", goal: "Waiting One", feature: "Waiting One", dependsOn: ["p-r1"] },
            { id: "p-u1", status: "mystery", goal: "Unknown Dup", feature: "Unknown Dup" },
            { id: "p-u2", status: "unknown", goal: "Unknown Two", feature: "Unknown Two" },
          ],
        },
        laneBlocked: {
          [`${P}/dock`]: [
            { id: "p-h2", goal: "Held Two", reason: "", feature: "Held Two" },
          ],
        },
      }),
      pending: [
        {
          teamId: P,
          laneId: "dock",
          authorizationState: "pending",
          proposal: { id: "prop-p1", status: "open", title: "Owner Pick", promise: { title: "Owner Pick", summary: "OK?" } },
        },
      ],
      views: [makeView([{ id: "dock", name: "Dock", members: [] }])],
    },
  ];

  for (const fx of fixtures) {
    const m = build({ status: fx.status, pending: fx.pending, views: fx.views });
    const seen = new Set();
    let sum = 0;
    for (const bucket of buckets) {
      const list = m.nextSplit[bucket];
      assert.equal(m.counts.nextSplit[bucket], list.length, `${fx.name}: ${bucket} header count == drilldown list length`);
      assert.equal(m.nextSplit.counts[bucket], list.length, `${fx.name}: ${bucket} nextSplit.counts == drilldown list length`);
      sum += list.length;
      for (const item of list) {
        assert.equal(item.nextBucket, bucket, `${fx.name}: item ${item.dedupeKey} nextBucket matches ${bucket}`);
        assert.equal(seen.has(item.dedupeKey), false, `${fx.name}: duplicate dedupeKey ${item.dedupeKey}`);
        seen.add(item.dedupeKey);
      }
    }
    assert.equal(m.counts.next, m.nextSplit.ready.length, `${fx.name}: counts.next == ready list length`);
    assert.equal(m.counts.nextSplit.total, sum, `${fx.name}: total == sum of buckets`);
    assert.equal(m.nextUp.length, sum, `${fx.name}: nextUp == union of buckets`);
    assert.deepEqual(
      new Set(m.nextUp.map((x) => x.dedupeKey)),
      seen,
      `${fx.name}: nextUp backs exact same deduped rows as bucket drilldowns`,
    );
  }
});

test("mixed regression: ready + held + waiting + owner + unknown + built-not-live + duplicates", () => {
  const tipBuilt = "1111aaaa2222bbbb3333cccc4444dddd55551111";
  const writer = makeAgent("hw-w-mix", {
    status: "running",
    activeTurn: { turnId: "tm1", startedAt: new Date(NOW - 4 * 60_000).toISOString() },
    labels: { role: "worker", lane: "dock", team: P, unit: "u-moving-1", feature: "Pier Crane" },
  });
  const reviewer = makeAgent("hw-rv-built", {
    provider: "codex",
    model: "gpt-6.2-sol",
    status: "idle",
    lastMessage: `PASS 0/0/0 ${tipBuilt}`,
    labels: {
      team: P,
      lane: "dock",
      role: "worker",
      profile: "Review",
      unit: "u-built-1",
      "vs.review-branch": "feat/u-built-1",
      "vs.review-tip": tipBuilt,
      feature: "Mooring Cleat",
    },
  });

  const status = makeStatus({
    work: [
      {
        workId: "u-moving-1",
        project: P,
        lane: "dock",
        state: "active",
        nextAction: "Pier Crane boom swing",
        dispatch: { attempts: [{ agentId: "hw-w-mix", ts: new Date(NOW - 4 * 60_000).toISOString() }] },
      },
      // Duplicate of u-ready-1 in laneNext
      { workId: "u-ready-1", project: P, lane: "dock", state: "queued", nextAction: "Fog Horn" },
      // Built-not-live (done + matching PASS verdict + inRunningVersion: false)
      {
        workId: "u-built-1",
        project: P,
        lane: "dock",
        state: "done",
        nextAction: "Mooring Cleat",
        writerProvenance: [{ sha: tipBuilt, family: "gemini" }],
        dispatch: { branch: "feat/u-built-1", attempts: [{ profile: "Implement", agentId: "bw-1", outcome: "written", ts: new Date(NOW - 20 * 60_000).toISOString() }] },
      },
      // Live item
      {
        workId: "u-landed-1",
        project: P,
        lane: "dock",
        state: "done",
        nextAction: "Dock Lanterns",
        publish: { state: "published", finishedAt: new Date(NOW - 30 * 60_000).toISOString() },
      },
    ],
    laneNext: {
      [`${P}/dock`]: [
        { id: "u-ready-1", status: "todo", goal: "Fog Horn", feature: "Fog Horn" },
        { id: "u-ready-1", status: "todo", goal: "Fog Horn duplicate", feature: "Fog Horn" },
        { id: "u-ready-2", status: "todo", goal: "Anchor Winch", feature: "Anchor Winch", dependsOn: ["u-landed-1"] },
        { id: "u-wait-1", status: "todo", goal: "Storm Bell", feature: "Storm Bell", dependsOn: ["u-ready-1"] },
        { id: "u-unknown-1", status: "unknown", goal: "Tide Sensor", feature: "Tide Sensor" },
        { id: "u-built-1", status: "done", goal: "Mooring Cleat", feature: "Mooring Cleat", branch: "feat/u-built-1", inRunningVersion: false },
      ],
    },
    laneBlocked: {
      [`${P}/dock`]: [
        { id: "u-held-1", goal: "Drydock Pump", reason: "", feature: "Drydock Pump" },
      ],
    },
    reviewVerdicts: {
      "hw-rv-built": { line: `PASS 0/0/0 ${tipBuilt}`, at: NOW - 5 * 60_000, branch: "feat/u-built-1", unit: "u-built-1", profile: "Review" },
    },
    reviewVerdictsRev: "rev-mix-1",
    history: {
      generatedAt: NOW,
      runningVersionState: "checked",
      units: [
        {
          unit: "u-landed-1",
          feature: "Dock Lanterns",
          kind: "feature",
          writerStartAt: NOW - 90 * 60_000,
          lastEventAt: NOW - 30 * 60_000,
          landedAt: NOW - 30 * 60_000,
          landedSha: "abc1234",
          inRunningVersion: true,
        },
        {
          unit: "u-built-1",
          feature: "Mooring Cleat",
          kind: "feature",
          writerStartAt: NOW - 60 * 60_000,
          lastEventAt: NOW - 10 * 60_000,
          builtAt: NOW - 10 * 60_000,
          landedAt: null,
          inRunningVersion: false,
        },
      ],
    },
  });

  const pending = [
    {
      teamId: P,
      laneId: "dock",
      authorizationState: "pending",
      proposal: {
        id: "prop-owner-1",
        status: "open",
        title: "Breakwater Gate",
        promise: { title: "Breakwater Gate", summary: "Approve breakwater gate scope before starting." },
      },
    },
  ];

  const m = build({
    status,
    pending,
    views: [makeView([{ id: "dock", name: "Dock", members: [makeMember(writer), makeMember(reviewer, { agentType: "review" })] }])],
  });

  // Exact top-level & Next-split counts
  assert.equal(m.counts.live, 1);
  assert.equal(m.counts.moving, 1);
  assert.equal(m.counts.builtNotLive, 1);
  assert.deepEqual(m.counts.nextSplit, { ready: 2, held: 1, waiting: 1, owner: 1, unknown: 1, total: 6 });
  assert.equal(m.counts.next, 2);

  // Ready excludes everything except can-start-now items (and dedupes duplicates)
  assert.deepEqual(m.nextSplit.ready.map((x) => x.dedupeKey).sort(), ["unit:u-ready-1", "unit:u-ready-2"]);
  const excluded = ["unit:u-held-1", "unit:u-wait-1", "promise:prop-owner-1", "unit:u-unknown-1", "unit:u-built-1", "unit:u-landed-1", "unit:u-moving-1"];
  for (const id of excluded) {
    assert.equal(m.nextSplit.ready.some((x) => x.dedupeKey === id), false, `Ready must exclude ${id}`);
  }

  // Built stays separate from Ready and Live; inspector piece says "Built", never "Ready"
  assert.equal(m.readyStrip.length, 1);
  assert.equal(m.readyStrip[0].title, "Mooring cleat");
  assert.equal(m.nextUp.some((x) => x.dedupeKey === "unit:u-built-1"), false, "Built item must not appear in Next");
  const builtTile = m.mapTiles.find((t) => t.tileState === "ready");
  assert.ok(builtTile, "built-not-live tile must exist");
  assert.equal(builtTile.isLive, false, "built-not-live tile must not be Live");
  assert.equal(m.inspectors[builtTile.key]?.pieces[0]?.displayState, "Built", "built-not-live inspector piece must say Built, not Ready");

  // Unknown stays visible with its count, never hidden or folded into Ready
  assert.equal(m.counts.nextSplit.unknown, 1);
  assert.deepEqual(m.nextSplit.unknown.map((x) => x.dedupeKey), ["unit:u-unknown-1"]);
});

test("parseSchedulerStatus -> buildFloorModel: laneNext hold:true lands in nextSplit.held, not ready, and counts.next excludes it", () => {
  const status = parseSchedulerStatus(makeStatus({
    laneNext: {
      [`${P}/dock`]: [
        { id: "u-held-flag", status: "todo", goal: "Held by flag", feature: "Held Flag", hold: true },
        { id: "u-ready-flag", status: "todo", goal: "Ready item", feature: "Ready Item" },
        { id: "u-false-hold", status: "todo", goal: "Not held", feature: "Not Held", hold: false },
      ],
    },
  }));
  assert.ok(status, "parseSchedulerStatus must return parsed status");
  assert.equal(status.laneNext[`${P}/dock`][0].hold, true);

  const m = build({
    status,
    views: [makeView([{ id: "dock", name: "Dock", members: [] }])],
  });

  assert.deepEqual(m.nextSplit.held.map((x) => x.dedupeKey), ["unit:u-held-flag"]);
  assert.deepEqual(m.nextSplit.ready.map((x) => x.dedupeKey).sort(), ["unit:u-false-hold", "unit:u-ready-flag"]);
  assert.equal(m.nextSplit.ready.some((x) => x.dedupeKey === "unit:u-held-flag"), false);
  assert.equal(m.counts.next, 2);
  assert.deepEqual(m.counts.nextSplit, { ready: 2, held: 1, waiting: 0, owner: 0, unknown: 0, total: 3 });
});

test("scheduler wire -> parseSchedulerStatus -> buildFloorModel -> buildFloorHistorySplit: held laneNext unit and count==list parity", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-hold-wire-"));
  const root = join(dir, P);
  mkdirSync(join(root, "docs", "lanes", "dock"), { recursive: true });
  writeFileSync(join(root, "docs", "lanes", "dock", "TASKS.json"), JSON.stringify({
    units: [
      { id: "u-wire-held", status: "todo", goal: "Wire held unit", feature: "Wire Held" },
      { id: "u-wire-ready", status: "todo", goal: "Wire ready unit", feature: "Wire Ready" },
      { id: "u-wire-wait", status: "todo", goal: "Wire waiting unit", feature: "Wire Waiting", dependsOn: ["u-wire-ready"] },
    ],
  }));
  const rawWire = scheduler.schedulerStatus({
    homeDir: dir,
    rootDir: dir,
    project: P,
    teamsConfig: { teams: [{ id: P, paths: [root], lanes: [{ id: "dock" }] }] },
    readProposalsFn: () => ({ proposals: [] }),
  });
  const heldEntry = (rawWire.laneNext[`${P}/dock`] ?? []).find((u) => u.id === "u-wire-held");
  assert.ok(heldEntry, "expected u-wire-held in schedulerStatus wire laneNext");
  heldEntry.hold = true;

  const status = parseSchedulerStatus(JSON.parse(JSON.stringify(rawWire)));
  assert.ok(status);
  assert.equal(status.laneNext[`${P}/dock`].find((u) => u.id === "u-wire-held")?.hold, true);

  const m = build({
    status,
    views: [makeView([{ id: "dock", name: "Dock", members: [] }])],
  });
  const split = buildFloorHistorySplit({ model: m, now: NOW, projectId: P });

  // Count == list parity across all Next split buckets and unique dedupeKeys.
  const buckets = ["ready", "held", "waiting", "owner", "unknown"];
  const seen = new Set();
  let total = 0;
  for (const b of buckets) {
    assert.equal(m.counts.nextSplit[b], m.nextSplit[b].length, `count==list for ${b}`);
    assert.equal(m.nextSplit.counts[b], m.nextSplit[b].length, `nextSplit.counts==list for ${b}`);
    total += m.nextSplit[b].length;
    for (const item of m.nextSplit[b]) {
      assert.equal(item.nextBucket, b, `${item.dedupeKey} bucket`);
      assert.equal(seen.has(item.dedupeKey), false, `duplicate ${item.dedupeKey}`);
      seen.add(item.dedupeKey);
    }
  }
  assert.equal(m.counts.nextSplit.total, total);
  assert.equal(m.counts.next, m.nextSplit.ready.length);
  assert.equal(m.nextUp.length, total);

  // Exact bucket placement.
  assert.deepEqual(m.nextSplit.held.map((x) => x.dedupeKey), ["unit:u-wire-held"]);
  assert.deepEqual(m.nextSplit.ready.map((x) => x.dedupeKey), ["unit:u-wire-ready"]);
  assert.deepEqual(m.nextSplit.waiting.map((x) => x.dedupeKey), ["unit:u-wire-wait"]);
  assert.deepEqual(m.counts.nextSplit, { ready: 1, held: 1, waiting: 1, owner: 0, unknown: 0, total: 3 });
  assert.equal(m.counts.next, 1);

  // History Coming row agrees with counts.nextSplit and Next drawer bucket.
  const histHeld = split.byId["next:dock:u-wire-held"];
  assert.ok(histHeld, "expected History Coming row for held laneNext unit");
  assert.equal(histHeld.badge, "HELD");
  assert.equal(histHeld.step, "On hold");
  assert.equal(histHeld.nextStep, "on hold");
  assert.equal(/ready/i.test(histHeld.nextStep ?? ""), false);

  const histReady = split.byId["next:dock:u-wire-ready"];
  assert.ok(histReady, "expected History Coming row for ready laneNext unit");
  assert.equal(histReady.badge, "NEXT");
  assert.notEqual(histReady.badge, "HELD");
});

test("verified promise->unit link (idea-4829): promise linked via real wave.units + workIds inherits held unit and History Coming agrees", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-hold-linked-"));
  const root = join(dir, P);
  mkdirSync(join(root, "docs", "lanes", "dock"), { recursive: true });
  mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
  writeFileSync(join(root, "docs", "lanes", "dock", "TASKS.json"), JSON.stringify({
    units: [
      { id: "u-prom-held", status: "todo", goal: "Promise linked held unit", feature: "Prom Held" },
    ],
  }));
  const prop = {
    id: "p-held",
    title: "Promise Held",
    revision: 1,
    promise: { kind: "deliver" },
    buildAuthorization: { authorizedAt: "2026-12-20T00:00:00Z" },
  };
  writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({
    projects: {},
    work: {
      "wrk-bg": {
        workId: "wrk-bg",
        project: P,
        lane: "dock",
        state: "active",
        nextAction: "Active crane run",
        dispatch: { attempts: [{ agentId: "hw-active-1", ts: new Date(NOW - 60_000).toISOString() }] },
      },
      "wrk-prom-held": {
        workId: "wrk-prom-held",
        project: P,
        lane: "dock",
        promiseRef: "proposal:p-held",
        authRevision: 1,
        state: "queued",
      },
    },
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {
      [P]: {
        wave: "w1",
        project: P,
        lane: "dock",
        units: [{ id: "u-prom-held", workId: "wrk-prom-held" }],
      },
    },
  }));
  const rawWire = scheduler.schedulerStatus({
    homeDir: dir,
    rootDir: dir,
    project: P,
    teamsConfig: { teams: [{ id: P, paths: [root], lanes: [{ id: "dock" }] }] },
    readProposalsFn: (t, l) => ({ proposals: t === P && l === "dock" ? [prop] : [] }),
    authorizePromiseFn: (t, l, id) => (t === P && l === "dock" && id === "p-held"
      ? { authorized: true, revision: 1, kind: "deliver", proposal: prop }
      : { authorized: false }),
  });
  const heldEntry = (rawWire.laneNext[`${P}/dock`] ?? []).find((u) => u.id === "u-prom-held");
  assert.ok(heldEntry);
  heldEntry.hold = true;
  assert.deepEqual(rawWire.promises.find((p) => p.proposalId === "p-held")?.unitIds, ["u-prom-held"]);

  const status = parseSchedulerStatus(JSON.parse(JSON.stringify(rawWire)));
  assert.ok(status);
  assert.equal(status.laneNext[`${P}/dock`].find((u) => u.id === "u-prom-held")?.hold, true);
  assert.deepEqual(status.promises.find((p) => p.proposalId === "p-held")?.unitIds, ["u-prom-held"]);

  const active = makeAgent("hw-active-1", {
    status: "running",
    activeTurn: { turnId: "ta1", startedAt: new Date(NOW - 60_000).toISOString() },
    labels: { role: "worker", lane: "dock", team: P, unit: "wrk-bg", feature: "Active Crane" },
  });
  const m = build({
    status,
    views: [makeView([{ id: "dock", name: "Dock", members: [makeMember(active)] }])],
  });
  const split = buildFloorHistorySplit({ model: m, now: NOW, projectId: P });

  assert.deepEqual(m.nextSplit.held.map((x) => x.dedupeKey), ["unit:u-prom-held"]);
  assert.deepEqual(m.nextSplit.ready, []);
  assert.equal(m.counts.next, 0);
  assert.deepEqual(m.counts.nextSplit, { ready: 0, held: 1, waiting: 0, owner: 0, unknown: 0, total: 1 });
  const histHeld = split.byId["work:wrk-prom-held"] ?? split.byId["work:promise:p-held"];
  assert.ok(histHeld, "expected History Coming row for linked held promise");
  assert.equal(histHeld.badge, "HELD");
  assert.equal(histHeld.step, "On hold");
  assert.equal(histHeld.nextStep, "on hold");
  assert.equal(/ready/i.test(histHeld.nextStep ?? ""), false);
});

test("real schedulerStatus -> parseSchedulerStatus -> buildFloorModel -> buildFloorHistorySplit: full promise link matrix & count==list parity", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-promise-matrix-"));
  const root = join(dir, P);
  mkdirSync(join(root, "docs", "lanes", "dock"), { recursive: true });
  mkdirSync(join(root, "docs", "lanes", "yard"), { recursive: true });
  mkdirSync(join(dir, "studio-scheduler"), { recursive: true });

  // dock has 6 open units so u-trunc is pushed beyond laneNext cap (5) with no feature -> not in payload!
  writeFileSync(join(root, "docs", "lanes", "dock", "TASKS.json"), JSON.stringify({
    units: [
      { id: "u-held", status: "todo", goal: "Dock held unit" },
      { id: "u-ready", status: "todo", goal: "Dock ready unit" },
      { id: "u-shared", status: "todo", goal: "Shared unit" },
      { id: "u-collide", status: "todo", goal: "Dock colliding unit" },
      { id: "u-filler", status: "todo", goal: "Dock filler unit" },
      { id: "u-trunc", status: "todo", goal: "Truncated past cap 5" },
      { id: "u-multi-a", status: "todo", goal: "Multi unit A", feature: "Multi" },
      { id: "u-multi-b", status: "todo", goal: "Multi unit B", feature: "Multi" },
      { id: "u-done", status: "done", goal: "Already done unit" },
    ],
  }));
  writeFileSync(join(root, "docs", "lanes", "yard", "TASKS.json"), JSON.stringify({
    units: [
      { id: "u-collide", status: "todo", goal: "Yard colliding unit" },
      { id: "u-yard-only", status: "todo", goal: "Only in yard" },
    ],
  }));

  const mkProp = (id, title) => ({
    id,
    title,
    revision: 1,
    promise: { kind: "deliver" },
    buildAuthorization: { authorizedAt: "2026-12-20T00:00:00Z" },
  });
  const dockProps = [
    mkProp("p-held", "Verified Held"),
    mkProp("p-ready", "Verified Ready"),
    mkProp("p-share-a", "Shared A"),
    mkProp("p-share-b", "Shared B"),
    mkProp("p-missing", "Missing Unit"),
    mkProp("p-trunc", "Truncated Unit"),
    mkProp("p-empty", "Empty UnitIds"),
    mkProp("p-multi", "Multi UnitIds"),
    mkProp("p-old", "Older Payload No UnitIds"),
    mkProp("p-wrong-lane", "Wrong Lane Unit"),
    mkProp("p-collide-dock", "Dock Collide"),
    mkProp("p-title-guess", "Dock held unit"), // title matches u-held, NO wave link -> MUST be unknown!
  ];
  const yardProps = [
    mkProp("p-collide-yard", "Yard Collide"),
  ];

  const mkWork = (workId, lane, proposalId) => [workId, {
    workId,
    project: P,
    lane,
    promiseRef: `proposal:${proposalId}`,
    authRevision: 1,
    state: "queued",
  }];
  const work = Object.fromEntries([
    ["wrk-active", {
      workId: "wrk-active",
      project: P,
      lane: "dock",
      state: "active",
      nextAction: "Active background work",
      dispatch: { attempts: [{ agentId: "hw-bg", ts: new Date(NOW - 60_000).toISOString() }] },
    }],
    mkWork("wrk-held", "dock", "p-held"),
    mkWork("wrk-ready", "dock", "p-ready"),
    mkWork("wrk-share-a", "dock", "p-share-a"),
    mkWork("wrk-share-b", "dock", "p-share-b"),
    mkWork("wrk-missing", "dock", "p-missing"),
    mkWork("wrk-trunc", "dock", "p-trunc"),
    mkWork("wrk-multi-1", "dock", "p-multi"),
    mkWork("wrk-multi-2", "dock", "p-multi"),
    mkWork("wrk-wrong-lane", "dock", "p-wrong-lane"),
    mkWork("wrk-collide-dock", "dock", "p-collide-dock"),
    mkWork("wrk-collide-yard", "yard", "p-collide-yard"),
    // WorkId intentionally equals a unit id in TASKS.json, but NO wave entry links it -> MUST be unknown!
    mkWork("u-held", "dock", "p-title-guess"),
  ]);

  writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({
    projects: {},
    work,
    events: [],
    opLog: {},
    opOrder: [],
    pending: {},
    waves: {
      [P]: {
        wave: "w-matrix",
        project: P,
        lane: "dock",
        units: [
          { id: "u-held", workId: "wrk-held" },
          { id: "u-ready", workId: "wrk-ready" },
          { id: "u-shared", workId: "wrk-share-a" },
          { id: "u-shared", workId: "wrk-share-b" },
          { id: "u-nonexistent", workId: "wrk-missing" },
          { id: "u-trunc", workId: "wrk-trunc" },
          { id: "u-multi-a", workId: "wrk-multi-1" },
          { id: "u-multi-b", workId: "wrk-multi-2" },
          { id: "u-collide", workId: "wrk-collide-dock", lane: "dock" },
          { id: "u-collide", workId: "wrk-collide-yard", lane: "yard" },
          // Wrong lane on wave unit: dock promise's workId mapped to a yard unit -> server MUST exclude!
          { id: "u-yard-only", workId: "wrk-wrong-lane", lane: "yard" },
        ],
      },
      otherproj: {
        wave: "w-other",
        project: "otherproj",
        lane: "dock",
        units: [{ id: "u-ready", workId: "wrk-empty" }],
      },
    },
  }));

  const allPropsByLane = { dock: dockProps, yard: yardProps };
  const rawWire = scheduler.schedulerStatus({
    homeDir: dir,
    rootDir: dir,
    project: P,
    teamsConfig: { teams: [{ id: P, paths: [root], lanes: [{ id: "dock" }, { id: "yard" }] }] },
    readProposalsFn: (t, l) => ({ proposals: t === P ? (allPropsByLane[l] ?? []) : [] }),
    authorizePromiseFn: (t, l, id) => {
      const found = t === P ? (allPropsByLane[l] ?? []).find((p) => p.id === id) : undefined;
      return found ? { authorized: true, revision: 1, kind: "deliver", proposal: found } : { authorized: false };
    },
  });

  // Confirm server emitted exact verified unitIds (including [] when none matched).
  const rawById = Object.fromEntries(rawWire.promises.map((p) => [p.proposalId, p]));
  assert.deepEqual(rawById["p-held"].unitIds, ["u-held"]);
  assert.deepEqual(rawById["p-ready"].unitIds, ["u-ready"]);
  assert.deepEqual(rawById["p-share-a"].unitIds, ["u-shared"]);
  assert.deepEqual(rawById["p-share-b"].unitIds, ["u-shared"]);
  assert.deepEqual(rawById["p-missing"].unitIds, ["u-nonexistent"]);
  assert.deepEqual(rawById["p-trunc"].unitIds, ["u-trunc"]);
  assert.deepEqual(rawById["p-empty"].unitIds, []);
  assert.deepEqual(rawById["p-multi"].unitIds, ["u-multi-a", "u-multi-b"]);
  assert.deepEqual(rawById["p-wrong-lane"].unitIds, []);
  assert.deepEqual(rawById["p-collide-dock"].unitIds, ["u-collide"]);
  assert.deepEqual(rawById["p-collide-yard"].unitIds, ["u-collide"]);
  assert.deepEqual(rawById["p-title-guess"].unitIds, []);

  // Simulate older server payload omitting unitIds on p-old (distinct from []).
  delete rawById["p-old"].unitIds;
  // Set hold: true on dock's u-held and dock's u-collide (yard's u-collide stays ready!).
  rawWire.laneNext[`${P}/dock`].find((u) => u.id === "u-held").hold = true;
  rawWire.laneNext[`${P}/dock`].find((u) => u.id === "u-collide").hold = true;

  const status = parseSchedulerStatus(JSON.parse(JSON.stringify(rawWire)));
  assert.ok(status);
  const parsedById = Object.fromEntries(status.promises.map((p) => [p.proposalId, p]));
  assert.equal("unitIds" in parsedById["p-old"], false, "older payload omits unitIds -> undefined");
  assert.equal(parsedById["p-old"].unitIds, undefined);
  assert.deepEqual(parsedById["p-empty"].unitIds, [], "empty unitIds stays distinct from undefined");

  const active = makeAgent("hw-bg", {
    status: "running",
    activeTurn: { turnId: "tbg", startedAt: new Date(NOW - 60_000).toISOString() },
    labels: { role: "worker", lane: "dock", team: P, unit: "wrk-active", feature: "Active Bg" },
  });
  const m = build({
    status,
    views: [makeView([
      { id: "dock", name: "Dock", members: [makeMember(active)] },
      { id: "yard", name: "Yard", members: [] },
    ])],
  });
  const split = buildFloorHistorySplit({ model: m, now: NOW, projectId: P });

  // Count == list parity across all Next split buckets and unique dedupeKeys.
  const buckets = ["ready", "held", "waiting", "owner", "unknown"];
  const seen = new Set();
  let total = 0;
  for (const b of buckets) {
    assert.equal(m.counts.nextSplit[b], m.nextSplit[b].length, `count==list for ${b}`);
    assert.equal(m.nextSplit.counts[b], m.nextSplit[b].length, `nextSplit.counts==list for ${b}`);
    total += m.nextSplit[b].length;
    for (const item of m.nextSplit[b]) {
      assert.equal(item.nextBucket, b);
      assert.equal(seen.has(item.dedupeKey), false, `duplicate dedupeKey ${item.dedupeKey}`);
      seen.add(item.dedupeKey);
    }
  }
  assert.equal(m.counts.nextSplit.total, total);
  assert.equal(m.counts.next, m.nextSplit.ready.length);
  assert.equal(m.nextUp.length, total);

  // Check exact bucket placement for every promise & colliding laneNext unit!
  const rowKeyOf = {
    "p-held": "work:wrk-held",
    "p-ready": "work:wrk-ready",
    "p-collide-dock": "work:wrk-collide-dock",
    "p-collide-yard": "work:wrk-collide-yard",
    "p-share-a": "work:wrk-share-a",
    "p-share-b": "work:wrk-share-b",
    "p-missing": "work:wrk-missing",
    "p-trunc": "work:wrk-trunc",
    "p-empty": "work:promise:p-empty",
    "p-multi": "work:wrk-multi-1",
    "p-old": "work:promise:p-old",
    "p-wrong-lane": "work:wrk-wrong-lane",
    "p-title-guess": "work:u-held",
  };
  const bucketOf = (pid) => m.nextUp.find((x) => x.rowKey === rowKeyOf[pid])?.nextBucket;
  assert.equal(bucketOf("p-held"), "held", "verified held link -> held");
  assert.equal(bucketOf("p-ready"), "ready", "verified ready link -> ready");
  assert.equal(bucketOf("p-collide-dock"), "held", "dock u-collide (hold:true) -> held");
  assert.equal(bucketOf("p-collide-yard"), "ready", "yard u-collide (unheld) -> ready");
  assert.equal(bucketOf("p-share-a"), "unknown", "shared unit A -> unknown");
  assert.equal(bucketOf("p-share-b"), "unknown", "shared unit B -> unknown");
  assert.equal(bucketOf("p-missing"), "unknown", "missing unit -> unknown");
  assert.equal(bucketOf("p-trunc"), "unknown", "truncated past cap 5 -> unknown");
  assert.equal(bucketOf("p-empty"), "unknown", "empty unitIds -> unknown");
  assert.equal(bucketOf("p-multi"), "unknown", ">1 unitIds -> unknown");
  assert.equal(bucketOf("p-old"), "unknown", "older payload no unitIds -> unknown");
  assert.equal(bucketOf("p-wrong-lane"), "unknown", "wrong lane -> unknown");
  assert.equal(bucketOf("p-title-guess"), "unknown", "title/workId match without wave link -> unknown");

  // Unknown rows stay visible and counted (wrk-multi-1 and wrk-multi-2 collapse onto the single p-multi promise row).
  assert.equal(m.counts.nextSplit.unknown, 9);
  // Check History Coming rows agree with Next split buckets!
  assert.equal(split.byId[rowKeyOf["p-held"]]?.badge, "HELD");
  assert.equal(split.byId[rowKeyOf["p-held"]]?.step, "On hold");
  assert.equal(split.byId[rowKeyOf["p-ready"]]?.badge, "NEXT");
  assert.equal(split.byId[rowKeyOf["p-collide-dock"]]?.badge, "HELD");
  assert.equal(split.byId[rowKeyOf["p-collide-yard"]]?.badge, "NEXT");
  for (const pid of ["p-share-a", "p-share-b", "p-missing", "p-trunc", "p-empty", "p-multi", "p-old", "p-wrong-lane", "p-title-guess"]) {
    const hist = split.byId[rowKeyOf[pid]];
    assert.ok(hist, `expected History Coming row for ${pid} (${rowKeyOf[pid]})`);
    assert.equal(hist.badge, "UNKNOWN", `${pid} History badge must be UNKNOWN`);
    assert.equal(/ready/i.test(hist.nextStep ?? ""), false, `${pid} History nextStep must never say Ready`);
  }
});

test("parseSchedulerStatus keeps unitIds distinct: absent->undefined, []->[], malformed->undefined", () => {
  const base = { project: P, lane: "dock", proposalId: "p1", workIds: ["w1"] };
  const parsed = parseSchedulerStatus({
    work: [],
    promises: [
      { ...base, proposalId: "absent" },
      { ...base, proposalId: "empty", unitIds: [] },
      { ...base, proposalId: "valid", unitIds: ["u-1"] },
      { ...base, proposalId: "multi", unitIds: ["u-1", "u-2"] },
      { ...base, proposalId: "bad-type", unitIds: ["u-1", 42] },
      { ...base, proposalId: "bad-blank", unitIds: ["  "] },
    ],
  });
  const byId = Object.fromEntries(parsed.promises.map((p) => [p.proposalId, p]));
  assert.equal("unitIds" in byId.absent, false);
  assert.equal(byId.absent.unitIds, undefined);
  assert.deepEqual(byId.empty.unitIds, []);
  assert.deepEqual(byId.valid.unitIds, ["u-1"]);
  assert.deepEqual(byId.multi.unitIds, ["u-1", "u-2"]);
  assert.equal(byId["bad-type"].unitIds, undefined);
  assert.equal(byId["bad-blank"].unitIds, undefined);
});

test("old scheduler payload (no unitIds) alongside new payload: fail-closed Unknown, fresh-data recovery without stale Unknown, and unrelated rows preserved", () => {
  const dir = mkdtempSync(join(tmpdir(), "floor-compat-recovery-"));
  try {
    const root = join(dir, P);
    mkdirSync(join(root, "docs", "lanes", "dock"), { recursive: true });
    mkdirSync(join(root, "docs", "lanes", "yard"), { recursive: true });
    mkdirSync(join(dir, "studio-scheduler"), { recursive: true });

    // dock has 6 open units so u-capped is pushed past LANE_NEXT_CAP (5) without a feature.
    writeFileSync(join(root, "docs", "lanes", "dock", "TASKS.json"), JSON.stringify({
      units: [
        { id: "u-held", status: "todo", goal: "Dock held unit" },
        { id: "u-ready", status: "todo", goal: "Dock ready unit" },
        { id: "u-shared", status: "todo", goal: "Shared unit" },
        { id: "u-collide", status: "todo", goal: "Dock colliding unit" },
        { id: "u-filler", status: "todo", goal: "Dock filler unit" },
        { id: "u-capped", status: "todo", goal: "Capped past laneNext limit" },
        { id: "u-multi-a", status: "todo", goal: "Multi unit A", feature: "Multi" },
        { id: "u-multi-b", status: "todo", goal: "Multi unit B", feature: "Multi" },
      ],
    }));
    // yard has colliding u-collide plus unrelated ready, held, and dependency-waiting rows.
    writeFileSync(join(root, "docs", "lanes", "yard", "TASKS.json"), JSON.stringify({
      units: [
        { id: "u-collide", status: "todo", goal: "Yard colliding unit" },
        { id: "u-unrel-ready", status: "todo", goal: "Unrelated ready unit" },
        { id: "u-unrel-held", status: "todo", goal: "Unrelated held unit" },
        { id: "u-unrel-wait", status: "todo", goal: "Unrelated waiting unit", dependsOn: ["u-unrel-ready"] },
      ],
    }));

    const mkProp = (id, title) => ({
      id, title, revision: 1, promise: { kind: "deliver" },
      buildAuthorization: { authorizedAt: "2026-12-20T00:00:00Z" },
    });
    const dockProps = [
      mkProp("p-held", "Scoped Held Promise"),
      mkProp("p-ready", "Scoped Ready Promise"),
      mkProp("p-collide-dock", "Dock Collide Promise"),
      mkProp("p-empty", "Empty Link Promise"),
      mkProp("p-capped", "Capped Link Promise"),
      mkProp("p-share-a", "Shared Link A"),
      mkProp("p-share-b", "Shared Link B"),
      mkProp("p-multi", "Ambiguous Multi Promise"),
      mkProp("p-wrong-lane", "Wrong Lane Promise"),
    ];
    const yardProps = [
      mkProp("p-collide-yard", "Yard Collide Promise"),
    ];

    const mkWork = (workId, lane, proposalId) => [workId, {
      workId, project: P, lane, promiseRef: `proposal:${proposalId}`, authRevision: 1, state: "queued",
    }];
    const work = Object.fromEntries([
      ["wrk-active", {
        workId: "wrk-active", project: P, lane: "dock", state: "active", nextAction: "Active crane",
        dispatch: { attempts: [{ agentId: "hw-bg", ts: new Date(NOW - 60_000).toISOString() }] },
      }],
      mkWork("wrk-held", "dock", "p-held"),
      mkWork("wrk-ready", "dock", "p-ready"),
      mkWork("wrk-collide-dock", "dock", "p-collide-dock"),
      mkWork("wrk-collide-yard", "yard", "p-collide-yard"),
      mkWork("wrk-capped", "dock", "p-capped"),
      mkWork("wrk-share-a", "dock", "p-share-a"),
      mkWork("wrk-share-b", "dock", "p-share-b"),
      mkWork("wrk-multi-1", "dock", "p-multi"),
      mkWork("wrk-multi-2", "dock", "p-multi"),
      mkWork("wrk-wrong-lane", "dock", "p-wrong-lane"),
    ]);

    writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({
      projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {},
      waves: {
        [P]: {
          wave: "w-compat", project: P, lane: "dock",
          units: [
            { id: "u-held", workId: "wrk-held" },
            { id: "u-ready", workId: "wrk-ready" },
            { id: "u-collide", workId: "wrk-collide-dock", lane: "dock" },
            { id: "u-collide", workId: "wrk-collide-yard", lane: "yard" },
            { id: "u-capped", workId: "wrk-capped" },
            { id: "u-shared", workId: "wrk-share-a" },
            { id: "u-shared", workId: "wrk-share-b" },
            { id: "u-multi-a", workId: "wrk-multi-1" },
            { id: "u-multi-b", workId: "wrk-multi-2" },
            { id: "u-unrel-ready", workId: "wrk-wrong-lane", lane: "yard" },
          ],
        },
      },
    }));

    const allPropsByLane = { dock: dockProps, yard: yardProps };
    const newWire = scheduler.schedulerStatus({
      homeDir: dir, rootDir: dir, project: P,
      teamsConfig: { teams: [{ id: P, paths: [root], lanes: [{ id: "dock" }, { id: "yard" }] }] },
      readProposalsFn: (t, l) => ({ proposals: t === P ? (allPropsByLane[l] ?? []) : [] }),
      authorizePromiseFn: (t, l, id) => {
        const found = t === P ? (allPropsByLane[l] ?? []).find((p) => p.id === id) : undefined;
        return found ? { authorized: true, revision: 1, kind: "deliver", proposal: found } : { authorized: false };
      },
    });
    // Mark explicit holds in dock and yard.
    newWire.laneNext[`${P}/dock`].find((u) => u.id === "u-held").hold = true;
    newWire.laneNext[`${P}/dock`].find((u) => u.id === "u-collide").hold = true;
    newWire.laneNext[`${P}/yard`].find((u) => u.id === "u-unrel-held").hold = true;

    // Build full old-server wire payload: strip unitIds from EVERY promise.
    const oldWire = JSON.parse(JSON.stringify(newWire));
    for (const p of oldWire.promises) delete p.unitIds;

    const active = makeAgent("hw-bg", {
      status: "running",
      activeTurn: { turnId: "tbg", startedAt: new Date(NOW - 60_000).toISOString() },
      labels: { role: "worker", lane: "dock", team: P, unit: "wrk-active", feature: "Active Crane" },
    });
    const views = [makeView([
      { id: "dock", name: "Dock", members: [makeMember(active)] },
      { id: "yard", name: "Yard", members: [] },
    ])];

    const rowKeyOf = {
      "p-held": "work:wrk-held",
      "p-ready": "work:wrk-ready",
      "p-collide-dock": "work:wrk-collide-dock",
      "p-collide-yard": "work:wrk-collide-yard",
      "p-empty": "work:promise:p-empty",
      "p-capped": "work:wrk-capped",
      "p-share-a": "work:wrk-share-a",
      "p-share-b": "work:wrk-share-b",
      "p-multi": "work:wrk-multi-1",
      "p-wrong-lane": "work:wrk-wrong-lane",
    };

    // --- Phase A: Old scheduler payload (lacking unitIds) ---
    const oldStatus = parseSchedulerStatus(oldWire);
    assert.ok(oldStatus);
    for (const p of oldStatus.promises) {
      assert.equal("unitIds" in p, false, `old payload must omit unitIds for ${p.proposalId}`);
    }
    const oldModel = build({ status: oldStatus, views });
    const oldSplit = buildFloorHistorySplit({ model: oldModel, now: NOW, projectId: P });

    // Every promise row stays Unknown (never Ready) on old payload.
    for (const [pid, rk] of Object.entries(rowKeyOf)) {
      const item = oldModel.nextUp.find((x) => x.rowKey === rk);
      assert.ok(item, `old payload missing nextUp row for ${pid} (${rk})`);
      assert.equal(item.nextBucket, "unknown", `old payload: ${pid} must be unknown, never ready`);
      assert.equal(oldSplit.byId[rk]?.badge, "UNKNOWN", `old payload History badge for ${pid}`);
      assert.equal(/ready/i.test(oldSplit.byId[rk]?.nextStep ?? ""), false, `old payload History nextStep for ${pid} must never say Ready`);
    }
    assert.equal(oldModel.counts.nextSplit.unknown, 10);
    // Unrelated rows remain correct on old payload.
    assert.equal(oldModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-ready")?.nextBucket, "ready");
    assert.equal(oldModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-held")?.nextBucket, "held");
    assert.equal(oldModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-wait")?.nextBucket, "waiting");
    assert.equal(oldModel.moving.length, 1);

    // --- Phase B: Fresh new scheduler payload (with unitIds) ---
    const newStatus = parseSchedulerStatus(JSON.parse(JSON.stringify(newWire)));
    assert.ok(newStatus);
    const newModel = build({ status: newStatus, views });
    const newSplit = buildFloorHistorySplit({ model: newModel, now: NOW, projectId: P });

    // Known scoped promise rows recover cleanly without stale Unknown!
    assert.equal(newModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-held"])?.nextBucket, "held");
    assert.equal(newModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-ready"])?.nextBucket, "ready");
    assert.equal(newModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-collide-dock"])?.nextBucket, "held");
    assert.equal(newModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-collide-yard"])?.nextBucket, "ready");
    assert.equal(newSplit.byId[rowKeyOf["p-held"]]?.badge, "HELD");
    assert.equal(newSplit.byId[rowKeyOf["p-ready"]]?.badge, "NEXT");
    assert.equal(newSplit.byId[rowKeyOf["p-collide-dock"]]?.badge, "HELD");
    assert.equal(newSplit.byId[rowKeyOf["p-collide-yard"]]?.badge, "NEXT");
    for (const pid of ["p-held", "p-ready", "p-collide-dock", "p-collide-yard"]) {
      assert.equal(newModel.nextSplit.unknown.some((x) => x.rowKey === rowKeyOf[pid]), false, `${pid} must not remain in stale unknown`);
    }

    // Empty, capped, shared, ambiguous (>1 unitIds), and wrong-lane links STAY Unknown (never Ready).
    for (const pid of ["p-empty", "p-capped", "p-share-a", "p-share-b", "p-multi", "p-wrong-lane"]) {
      const rk = rowKeyOf[pid];
      assert.equal(newModel.nextUp.find((x) => x.rowKey === rk)?.nextBucket, "unknown", `new payload: ${pid} must stay unknown`);
      assert.equal(newSplit.byId[rk]?.badge, "UNKNOWN", `new payload History badge for ${pid}`);
      assert.equal(/ready/i.test(newSplit.byId[rk]?.nextStep ?? ""), false, `new payload History nextStep for ${pid} must never say Ready`);
    }
    assert.equal(newModel.counts.nextSplit.unknown, 6, "unknown count drops from 10 to 6 after 4 scoped rows recover");
    assert.equal(newModel.counts.next, newModel.nextSplit.ready.length);

    // Unrelated rows remain exact and unchanged on fresh payload.
    assert.equal(newModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-ready")?.nextBucket, "ready");
    assert.equal(newModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-held")?.nextBucket, "held");
    assert.equal(newModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-wait")?.nextBucket, "waiting");
    assert.equal(newModel.moving.length, 1);

    // --- Phase C: Mixed/rolling payload (one old/absent + one malformed alongside valid new promises) ---
    const mixedWire = JSON.parse(JSON.stringify(newWire));
    delete mixedWire.promises.find((p) => p.proposalId === "p-ready").unitIds;
    mixedWire.promises.find((p) => p.proposalId === "p-collide-yard").unitIds = ["u-collide", 123];
    const mixedStatus = parseSchedulerStatus(mixedWire);
    const mixedModel = build({ status: mixedStatus, views });
    assert.equal(mixedModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-ready"])?.nextBucket, "unknown", "mixed: omitted unitIds -> unknown");
    assert.equal(mixedModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-collide-yard"])?.nextBucket, "unknown", "mixed: malformed unitIds -> unknown");
    assert.equal(mixedModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-held"])?.nextBucket, "held", "mixed: valid held stays held");
    assert.equal(mixedModel.nextUp.find((x) => x.rowKey === rowKeyOf["p-collide-dock"])?.nextBucket, "held", "mixed: valid dock collide stays held");
    assert.equal(mixedModel.nextUp.find((x) => x.rowKey === "next:yard:u-unrel-ready")?.nextBucket, "ready", "mixed: unrelated ready preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
