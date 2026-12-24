import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupFeatures } from "../src/featureGroups.ts";
import {
  buildCalmMissing,
  buildCalmTimeline,
  CALM_MAX_ROWS,
  calmBottomPanels,
  calmCategory,
  calmOpenFeatureLabel,
  calmSingleStateWord,
  calmStatusLine,
  frozenPieceCount,
  isJobSlug,
  selectCalmRows,
} from "../src/featureTimelineCalm.ts";
import { plural } from "../src/featureGanttOrder.ts";
import {
  CALM_TIMELINE_KEY,
  CALM_TIMELINE_OFF,
  CALM_TIMELINE_ON,
  readCalmTimeline,
  writeCalmTimeline,
} from "../src/timelineCalmSwitch.ts";

const P = "vibesquad";
const now = Date.parse("2026-12-24T18:30:00Z");
const ago = (h) => now - h * 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const wt = (unit) => `/home/x/.vibesquad/worktrees/${P}/${unit}`;

const worker = (id, labels = {}, over = {}) => ({
  agent: {
    id,
    status: "running",
    title: null,
    createdAt: iso(ago(5)),
    updatedAt: iso(now),
    labels: { profile: "Implement", ...labels },
    cwd: "/x",
    ...over,
  },
  kind: "worker",
  agentType: "implement",
  attention: null,
});

const errorWorker = (id, labels = {}, over = {}, reason = "crashed") => ({
  ...worker(id, labels, { status: "error", lastError: reason, ...over }),
  attention: { tone: "error", reason },
});

const work = (workId, state, over = {}) => ({ workId, project: P, lane: "core", state, ...over });
const plan = (id, status, over = {}) => ({ id, goal: `Goal ${id}`, status, ...over });

function build({ members = [], lanes, history = [], ...status } = {}) {
  const defs = lanes ?? [{ id: "core", name: "Core" }];
  const feed = {
    projectId: P,
    pending: [],
    now,
    status: { projects: {}, work: [], ...status, history: { generatedAt: now, units: history } },
    history: { generatedAt: now, units: history },
    views: [{ team: { id: P, lanes: defs }, lanes: defs.map((lane, i) => ({ lane, members: i === 0 ? members : [] })) }],
  };
  const timing = buildFeatureTimelineTiming(feed);
  const grouped = groupFeatures(timing, feed);
  const calm = buildCalmTimeline(grouped, (key) => {
    const row = [...timing.timeline.shown, ...timing.timeline.quiet].find((r) => r.key === key);
    return row ? { askText: row.ask?.text, reason: row.reason } : undefined;
  });
  return { timing, grouped, calm };
}

test("rule 1: New look counts all 10 finished task-list pieces plus the running worker as 10 of 11 built", () => {
  const doneUnits = Array.from({ length: 10 }, (_, i) =>
    plan(`revamp-${i}`, "done", { feature: "New look", goal: `Revamp part ${i}`, branch: `hub-revamp-${i}` }),
  );
  const runningUnit = plan("revamp-final-walk", "running", {
    feature: "New look",
    goal: "Walk all 15 pages and fix dead ends",
    branch: "hub-walk-fixes-2",
  });
  const { calm } = build({
    members: [worker("w-walk", { feature: "New look" }, { cwd: wt("hub-walk-fixes-2") })],
    laneNext: { [`${P}/core`]: [runningUnit] },
    laneFeatureUnits: { [`${P}/core`]: doneUnits },
  });
  const newLook = calm.features.find((g) => g.displayTitle === "New look");
  assert.ok(newLook, "New look feature must be present");
  assert.equal(newLook.builtCount, 10);
  assert.equal(newLook.pieces.length, 11);
  assert.equal(newLook.calmCategory, "moving");
  assert.equal(newLook.singlePiece, false);
  assert.equal(newLook.pieces.filter((p) => p.state === "building").length, 1);
  assert.equal(newLook.pieces.filter((p) => p.state === "built").length, 10);
});

test("rule 2: work matching no named feature gets no default row and sits behind the unmatched count", () => {
  const { calm } = build({
    members: [
      worker("w-named", { feature: "Phone screen in a pane" }, { cwd: wt("phone-1") }),
      worker("w-unnamed-a", { job: "Clean chat column" }, { cwd: wt("chat-col") }),
      worker("w-unnamed-b", { job: "Misc cleanup" }, { cwd: wt("misc-clean") }),
    ],
    laneNext: { [`${P}/core`]: [plan("unlabeled-todo", "todo", { goal: "Some unlabeled job" })] },
  });
  assert.deepEqual(calm.features.map((g) => g.displayTitle), ["Phone screen in a pane"]);
  assert.equal(calm.unmatched.length, 3);
  assert.deepEqual(selectCalmRows(calm, null, 5).map((g) => g.displayTitle), ["Phone screen in a pane"]);
  assert.equal(selectCalmRows(calm, "unmatched", 5).length, 3);
});

test("rule 3: at most 5 features on the first screen (fewer if short), waiting first then moving, no job id or slug", () => {
  assert.equal(CALM_MAX_ROWS, 5);
  for (const slug of [
    "3109 lead guard",
    "56 default",
    "Quiet q1",
    "rn-12345",
    "hub-walk-fixes-2",
    "wave-bind-epoch: redesign wave promise binding",
    "Desk160",
    "clean_chat_column",
    "Unnamed work",
  ]) {
    assert.equal(isJobSlug(slug), true, `expected slug: ${slug}`);
  }
  for (const name of [
    "New look",
    "Phone screen in a pane",
    "Wave promise binding",
    "One Chat",
    "Timeline Redux",
    "Reviews that don't hold things up",
    "Storage cleanup",
    "Try and ship",
    "Safer model picks",
  ]) {
    assert.equal(isJobSlug(name), false, `expected real feature name: ${name}`);
  }

  const moving = Array.from({ length: 6 }, (_, i) =>
    worker(`m-${i}`, { feature: `Feature ${String.fromCharCode(65 + i)}` }, { cwd: wt(`f-${i}`) }),
  );
  const waiting = { ...worker("w-ask", { feature: "Zeta Approval" }, { cwd: wt("zeta"), status: "idle" }), attention: { tone: "permission", reason: "Approve Zeta?" } };
  const slugJob = worker("s-1", { feature: "3109 lead guard" }, { cwd: wt("lead-guard") });
  const { calm } = build({ members: [...moving, waiting, slugJob] });

  assert.ok(calm.unmatched.some((g) => g.title === "3109 lead guard"));
  const firstScreen = selectCalmRows(calm, null, 10);
  assert.equal(firstScreen.length, 5);
  assert.equal(firstScreen[0].displayTitle, "Zeta Approval", "waiting comes first");
  assert.deepEqual(firstScreen.slice(1).map((g) => g.displayTitle), ["Feature A", "Feature B", "Feature C", "Feature D"]);

  const shortWindow = selectCalmRows(calm, null, 3);
  assert.equal(shortWindow.length, 3);
  assert.equal(shortWindow[0].displayTitle, "Zeta Approval");
});

test("rule 4: an unnamed decision waiting on the owner always shows, titled with the decision itself", () => {
  const { calm } = build({
    members: [
      worker("w-moving", { feature: "One Chat" }, { cwd: wt("one-chat") }),
      worker("w-unnamed", { job: "phone-layout-job" }, { cwd: wt("phone-job"), status: "idle" }),
    ],
    work: [
      work("held-decision", "held", {
        heldAt: iso(ago(1)),
        nextAction: "3109 phone layout",
        blockReason: "Approve the new phone layout before shipping",
      }),
    ],
  });
  const firstScreen = selectCalmRows(calm, null, 5);
  assert.equal(firstScreen.length, 2);
  assert.equal(firstScreen[0].isDecision, true);
  assert.equal(firstScreen[0].named, false);
  assert.equal(firstScreen[0].displayTitle, "Approve the new phone layout before shipping");
  assert.equal(firstScreen[1].displayTitle, "One Chat");
  assert.equal(calm.counts.waiting, 1);
  assert.equal(calm.counts.moving, 1);
});

test("rule 5: top counts select each category group and Live stays reachable without fold lines", () => {
  const { calm } = build({
    members: [
      worker("m", { feature: "Moving Feat" }, { cwd: wt("mv") }),
      errorWorker("f", { feature: "Frozen Feat" }, { cwd: wt("fz") }),
    ],
    laneNext: { [`${P}/core`]: [plan("pl", "todo", { feature: "Planned Feat", goal: "Plan it" })] },
    history: [
      { unit: "bnl", feature: "Built Feat", builtAt: ago(2), lastEventAt: ago(2), writerStartAt: ago(4), landedAt: null, landedSha: null },
      { unit: "lv", feature: "Live Feat", builtAt: ago(10), lastEventAt: ago(10), writerStartAt: ago(12), landedAt: ago(5), landedSha: "a".repeat(40) },
    ],
  });
  assert.deepEqual(calm.counts, { moving: 1, frozen: 1, waiting: 0, builtNotLive: 1, planned: 1 });
  assert.deepEqual(selectCalmRows(calm, "moving", 5).map((g) => g.displayTitle), ["Moving Feat"]);
  assert.deepEqual(selectCalmRows(calm, "frozen", 5).map((g) => g.displayTitle), ["Frozen Feat"]);
  assert.deepEqual(selectCalmRows(calm, "builtNotLive", 5).map((g) => g.displayTitle), ["Built feat"]);
  assert.deepEqual(selectCalmRows(calm, "planned", 5).map((g) => g.displayTitle), ["Planned Feat"]);
  assert.deepEqual(selectCalmRows(calm, "live", 5).map((g) => g.displayTitle), ["Live Feat"]);
});

test("rule 6: a feature with moving and frozen pieces stays in moving and reports its frozen count", () => {
  const { calm } = build({
    members: [
      worker("ok", { feature: "Checkout" }, { cwd: wt("co-ok") }),
      errorWorker("bad", { feature: "Checkout" }, { cwd: wt("co-bad") }, "timeout"),
    ],
  });
  const checkout = calm.features.find((g) => g.displayTitle === "Checkout");
  assert.ok(checkout);
  assert.equal(calmCategory(checkout), "moving");
  assert.equal(frozenPieceCount(checkout), 1);
  assert.equal(checkout.frozenCount, 1);
  assert.equal(calm.counts.moving, 1);
  assert.equal(calm.counts.frozen, 0);
  assert.deepEqual(selectCalmRows(calm, "moving", 5).map((g) => g.displayTitle), ["Checkout"]);
  assert.equal(selectCalmRows(calm, "frozen", 5).length, 0);
});

test("rule 7: a one-piece feature is flagged singlePiece and gets a plain state word", () => {
  const { calm } = build({
    members: [worker("solo", { feature: "Storage cleanup" }, { cwd: wt("storage") })],
  });
  const solo = calm.features[0];
  assert.equal(solo.singlePiece, true);
  assert.equal(calmSingleStateWord(solo.pieces[0].state), "Building");
  assert.equal(calmSingleStateWord("frozen"), "Frozen");
  assert.equal(calmSingleStateWord("waiting"), "Waiting on you");
  assert.equal(calmSingleStateWord("built"), "Built, not live");
  assert.equal(calmSingleStateWord("notStarted"), "Not started");
  assert.equal(calmSingleStateWord("live"), "Live");
});

test("rule 8: empty bottom panels are not drawn; idea count stays when loaded with ideas", () => {
  assert.deepEqual(
    calmBottomPanels({ hasSelected: false, missingCount: 0, inboxLoaded: true, ideasFailed: false, openIdeasCount: 0 }),
    { showSelected: false, showMissing: false, showIdeas: false, showFooter: false },
  );
  assert.deepEqual(
    calmBottomPanels({ hasSelected: false, missingCount: 0, inboxLoaded: true, ideasFailed: false, openIdeasCount: 764 }),
    { showSelected: false, showMissing: false, showIdeas: true, showFooter: true },
  );
  assert.deepEqual(
    calmBottomPanels({ hasSelected: true, missingCount: 2, inboxLoaded: true, ideasFailed: false, openIdeasCount: 10 }),
    { showSelected: true, showMissing: true, showIdeas: true, showFooter: true },
  );
  assert.deepEqual(
    calmBottomPanels({ hasSelected: false, missingCount: 0, inboxLoaded: false, ideasFailed: true, openIdeasCount: 0 }),
    { showSelected: false, showMissing: false, showIdeas: true, showFooter: true },
  );
});

test("messy fixture: 20 features, 10 frozen, unnamed jobs, 1 unnamed decision", () => {
  const members = [];
  const laneNext = [];
  const laneFeatureUnits = [];

  // 4 moving named features (1 of them has a frozen piece too).
  for (let i = 0; i < 4; i++) {
    const name = ["New look", "One Chat", "Try and ship", "Safer model picks"][i];
    members.push(worker(`mv-${i}`, { feature: name }, { cwd: wt(`mv-${i}`) }));
    laneFeatureUnits.push(plan(`mv-done-${i}`, "done", { feature: name, goal: `Finished piece for ${name}` }));
  }
  members.push(errorWorker("mv-0-fz", { feature: "New look" }, { cwd: wt("mv-0-fz") }, "stuck"));

  // 10 frozen named features.
  for (let i = 0; i < 10; i++) {
    members.push(errorWorker(`fz-${i}`, { feature: `Frozen feature ${i + 1}` }, { cwd: wt(`fz-${i}`) }));
  }

  // 6 planned named features (total = 4 moving + 10 frozen + 6 planned = 20 named features).
  for (let i = 0; i < 6; i++) {
    laneNext.push(plan(`pl-${i}`, "todo", { feature: `Planned feature ${i + 1}`, goal: `Build planned ${i + 1}` }));
  }

  // Unnamed jobs / slugs (must not appear on the first screen).
  members.push(
    errorWorker("slug-1", { job: "3109 lead guard" }, { cwd: wt("3109-lead-guard") }, "err"),
    errorWorker("slug-2", { job: "56 default" }, { cwd: wt("56-default") }, "err"),
    worker("slug-3", { feature: "Quiet q1" }, { cwd: wt("quiet-q1") }),
    worker("slug-4", { job: "Onechat model swap" }, { cwd: wt("onechat-swap") }),
  );

  // 1 unnamed decision waiting on the owner (must ALWAYS show first, titled with the decision).
  const heldWork = work("held-unnamed", "held", {
    heldAt: iso(ago(2)),
    nextAction: "4210 phone pane",
    blockReason: "Approve the new phone layout before launch",
  });

  const { calm } = build({
    members,
    work: [heldWork],
    laneNext: { [`${P}/core`]: laneNext },
    laneFeatureUnits: { [`${P}/core`]: laneFeatureUnits },
  });

  assert.equal(calm.counts.waiting, 1);
  assert.equal(calm.counts.moving, 4);
  assert.equal(calm.counts.frozen, 10);
  assert.equal(calm.counts.planned, 6);
  assert.equal(calm.unmatched.length, 4);

  const first = selectCalmRows(calm, null, 5);
  assert.equal(first.length, 5);
  assert.equal(first[0].displayTitle, "Approve the new phone layout before launch");
  assert.equal(first[0].calmCategory, "waiting");
  assert.deepEqual(first.slice(1).map((g) => g.displayTitle), ["New look", "One Chat", "Safer model picks", "Try and ship"]);
  assert.equal(first.find((g) => g.displayTitle === "New look").frozenCount, 1);
  for (const row of first) {
    assert.equal(isJobSlug(row.displayTitle), false, `slug leaked onto first screen: ${row.displayTitle}`);
  }
});

test("display switch defaults ON in the new look and toggles cleanly", () => {
  const store = new Map();
  const prev = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: (k) => { store.delete(k); },
  };
  try {
    assert.equal(readCalmTimeline(), true);
    writeCalmTimeline(false);
    assert.equal(store.get(CALM_TIMELINE_KEY), CALM_TIMELINE_OFF);
    assert.equal(readCalmTimeline(), false);
    writeCalmTimeline(true);
    assert.equal(store.get(CALM_TIMELINE_KEY), CALM_TIMELINE_ON);
    assert.equal(readCalmTimeline(), true);
  } finally {
    if (prev === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prev;
  }
});

test("follow-up 1: calm What looks missing folds stopped unnamed jobs (no job codes) and multiple stopped named features, max 3, asking about every item", () => {
  const members = [];
  for (let i = 1; i <= 9; i++) {
    members.push(errorWorker(`old-${i}`, { job: `${3100 + i} lead guard` }, { cwd: wt(`old-${i}`) }, i % 2 ? "crashed" : "stopped"));
  }
  const { timing, calm } = build({ members });
  const missing = buildCalmMissing({
    gaps: timing.gaps,
    model: calm,
    known: true,
    builtPieces: [{ title: "Piece A" }, { title: "Piece B" }],
  });
  assert.equal(missing.length, 2);
  assert.equal(missing[0].title, "9 old jobs stopped");
  assert.equal(missing[0].description, "Nobody has picked them up again.");
  assert.equal(missing[0].actionLabel, "Ask what happened");
  assert.doesNotMatch(missing[0].title, /310\d|lead guard/i);
  assert.doesNotMatch(missing[0].description, /310\d|lead guard/i);
  for (let i = 1; i <= 9; i++) {
    assert.match(missing[0].ask, new RegExp(`${3100 + i} lead guard`), `ask must include job ${i}`);
  }
  assert.equal(missing[1].title, "2 built pieces aren't live");

  // Single stopped unnamed job still avoids showing its job code name.
  const oneUnnamed = build({
    members: [errorWorker("q1", { job: "Quiet q1" }, { cwd: wt("quiet-q1") }, "stopped")],
  });
  const oneMissing = buildCalmMissing({ gaps: oneUnnamed.timing.gaps, model: oneUnnamed.calm, known: true, builtPieces: [] });
  assert.equal(oneMissing.length, 1);
  assert.equal(oneMissing[0].title, "1 old job stopped");
  assert.doesNotMatch(oneMissing[0].title, /Quiet q1/i);
  assert.match(oneMissing[0].ask, /Quiet q1/);

  // Multiple stopped named features fold into 1 finding; 1 stopped named feature keeps its name.
  const multiNamed = build({
    members: [
      ...Array.from({ length: 4 }, (_, i) => errorWorker(`fn-${i}`, { feature: `Named feature ${i + 1}` }, { cwd: wt(`fn-${i}`) }, "Worker stopped")),
      errorWorker("ug-1", { job: "3109 lead guard" }, { cwd: wt("ug-1") }, "stopped"),
      errorWorker("ug-2", { job: "56 default" }, { cwd: wt("ug-2") }, "stopped"),
    ],
  });
  const multiMissing = buildCalmMissing({
    gaps: [...multiNamed.timing.gaps, { key: "gap:hit:1", kind: "unassigned-hit", title: "Loose bug", description: "Unlinked", actionLabel: "Plan it" }],
    model: multiNamed.calm,
    known: true,
    builtPieces: [{ title: "Built X" }],
  });
  assert.equal(multiMissing.length, 3, "at most 3 findings");
  assert.equal(multiMissing[0].title, "4 features stopped");
  assert.equal(multiMissing[0].actionLabel, "Ask what happened");
  for (let i = 1; i <= 4; i++) {
    assert.match(multiMissing[0].ask, new RegExp(`Named feature ${i}`), `ask must include feature ${i}`);
  }
  assert.equal(multiMissing[1].title, "2 old jobs stopped");
  assert.match(multiMissing[1].ask, /3109 lead guard/);
  assert.match(multiMissing[1].ask, /56 default/);
  assert.equal(multiMissing[2].title, "1 built piece isn't live");

  const oneNamed = build({
    members: [errorWorker("solo-fn", { feature: "Checkout" }, { cwd: wt("checkout") }, "Timed out")],
  });
  const oneNamedMissing = buildCalmMissing({ gaps: oneNamed.timing.gaps, model: oneNamed.calm, known: true, builtPieces: [] });
  assert.equal(oneNamedMissing.length, 1);
  assert.equal(oneNamedMissing[0].title, "Checkout stopped");
  assert.equal(oneNamedMissing[0].description, oneNamed.timing.gaps[0].description);
  assert.match(oneNamedMissing[0].ask, /Checkout/);

  // Single stopped named feature with a custom plain description preserves it.
  const customNamedMissing = buildCalmMissing({
    gaps: [{ key: "gap:errored:feat:checkout", kind: "errored-no-retry", title: "Checkout stopped", description: "Timed out", actionLabel: "Ask what happened", refId: oneNamed.timing.gaps[0].refId }],
    model: oneNamed.calm,
    known: true,
    builtPieces: [],
  });
  assert.equal(customNamedMissing[0].description, "Timed out");
});

test("follow-up 2: calm open-feature link falls back to 'Open feature' when piece name does not fit", () => {
  assert.equal(
    calmOpenFeatureLabel({ hasOnOpen: true, hasFeatureKey: true, opensWhole: false, opensName: "Calmer Timeline: five features at most", nameFits: false }),
    "Open feature",
  );
  assert.equal(
    calmOpenFeatureLabel({ hasOnOpen: true, hasFeatureKey: true, opensWhole: false, opensName: "Card form", nameFits: true }),
    "Open “Card form”",
  );
  assert.equal(
    calmOpenFeatureLabel({ hasOnOpen: true, hasFeatureKey: true, opensWhole: true, opensName: "Card form", nameFits: true }),
    "Open feature",
  );
  assert.equal(
    calmOpenFeatureLabel({ hasOnOpen: true, hasFeatureKey: false, opensWhole: false, opensName: "", nameFits: false }),
    "Nothing to open yet",
  );
  assert.equal(
    calmOpenFeatureLabel({ hasOnOpen: false, hasFeatureKey: true, opensWhole: false, opensName: "", nameFits: false }),
    "Open feature (Coming soon)",
  );
});

test("follow-up 3: other jobs label singular and plural", () => {
  assert.equal(plural(1, "other job"), "1 other job");
  assert.equal(plural(9, "other job"), "9 other jobs");
});

test("follow-up 4: calm status line does not repeat frozen count when frozen badge is shown", () => {
  const { calm } = build({
    members: [
      worker("ok", { feature: "Checkout" }, { cwd: wt("co-ok") }),
      errorWorker("bad", { feature: "Checkout" }, { cwd: wt("co-bad") }, "timeout"),
    ],
    laneFeatureUnits: {
      [`${P}/core`]: [plan("co-done", "done", { feature: "Checkout", goal: "Done step" })],
    },
  });
  const checkout = calm.features.find((g) => g.displayTitle === "Checkout");
  assert.ok(checkout);
  assert.equal(checkout.frozenCount, 1);
  assert.equal(checkout.statusLine, "1 frozen, 1 building, 1 built");
  assert.equal(calmStatusLine(checkout, true), "1 building, 1 built");
  assert.equal(calmStatusLine(checkout, false), "1 frozen, 1 building, 1 built");

  const mixed = {
    statusLine: "1 frozen, 1 building, 1 never started",
    pieces: [
      { key: "a", title: "A", state: "frozen", rowKey: null, agentIds: [], actionableItems: [] },
      { key: "b", title: "B", state: "neverStarted", rowKey: null, agentIds: [], actionableItems: [] },
      { key: "c", title: "C", state: "building", rowKey: null, agentIds: [], actionableItems: [] },
    ],
  };
  assert.equal(calmStatusLine(mixed, true), "1 building");
});
