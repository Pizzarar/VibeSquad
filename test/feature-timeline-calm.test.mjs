import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { groupFeatures } from "../src/featureGroups.ts";
import {
  buildCalmMissing,
  buildCalmTimeline,
  CALM_MAX_ROWS,
  calmBottomPanels,
  calmCategory,
  calmHiddenWaitingCount,
  calmOpenFeatureLabel,
  calmRowsThatFit,
  calmSingleStateWord,
  calmSplitPieces,
  calmStatusLine,
  confirmedBuiltNotLivePieces,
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
  assert.equal(calm.counts.frozen, 12, "10 named frozen features + 2 stopped unnamed jobs");
  assert.equal(calm.counts.planned, 6);
  assert.equal(calm.frozenUnmatched.length, 2);
  assert.equal(calm.unmatched.length, 2, "only non-frozen unmatched jobs stay in other jobs");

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
  assert.equal(multiMissing.length, 3, "combined stopped finding + Loose bug + built-not-live (never two stopped lines)");
  assert.equal(multiMissing[0].title, "4 features and 2 old jobs stopped");
  assert.equal(multiMissing[0].actionLabel, "Ask what happened");
  for (let i = 1; i <= 4; i++) {
    assert.match(multiMissing[0].ask, new RegExp(`Named feature ${i}`), `ask must include feature ${i}`);
  }
  assert.match(multiMissing[0].ask, /3109 lead guard/);
  assert.match(multiMissing[0].ask, /56 default/);
  assert.equal(multiMissing[1].title, "Loose bug");
  assert.equal(multiMissing[2].title, "1 built piece isn't live");

  // Without Loose bug, only 2 findings exist (combined stopped + built-not-live).
  const twoMissing = buildCalmMissing({
    gaps: multiNamed.timing.gaps,
    model: multiNamed.calm,
    known: true,
    builtPieces: [{ title: "Built X" }],
  });
  assert.equal(twoMissing.length, 2);
  assert.equal(twoMissing[0].title, "4 features and 2 old jobs stopped");
  assert.equal(twoMissing[1].title, "1 built piece isn't live");

  // With another gap too, max 3 findings still holds and never creates a second stopped line.
  const withHit = buildCalmMissing({
    gaps: [
      ...multiNamed.timing.gaps,
      { key: "gap:hit:1", kind: "unassigned-hit", title: "Loose bug", description: "Unlinked", actionLabel: "Plan it" },
      { key: "gap:empty", kind: "empty-planned-with-ideas", title: "Nothing is planned next", description: "2 ideas", actionLabel: "Suggest one" },
    ],
    model: multiNamed.calm,
    known: true,
    builtPieces: [{ title: "Built X" }],
  });
  assert.equal(withHit.length, 3, "at most 3 findings");
  assert.equal(withHit[0].title, "4 features and 2 old jobs stopped");
  assert.equal(withHit[1].title, "Loose bug");
  assert.equal(withHit[2].title, "1 built piece isn't live");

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

test("follow-up 5: calm open feature hides finished pieces behind a toggle", () => {
  const pieces = [
    { key: "d1", title: "Done 1", state: "built" },
    { key: "d2", title: "Done 2", state: "live" },
    { key: "b1", title: "Active 1", state: "building" },
    { key: "f1", title: "Stuck 1", state: "frozen" },
  ];
  const closed = calmSplitPieces(pieces, false);
  assert.equal(closed.openCount, 2);
  assert.equal(closed.finishedCount, 2);
  assert.deepEqual(closed.shown.map((p) => p.key), ["b1", "f1"]);

  const opened = calmSplitPieces(pieces, true);
  assert.deepEqual(opened.shown.map((p) => p.key), ["b1", "f1", "d2", "d1"]);

  const allDone = calmSplitPieces(pieces.slice(0, 2), false);
  assert.equal(allDone.openCount, 0);
  assert.equal(allDone.finishedCount, 2);
  assert.deepEqual(allDone.shown, []);
});

test("follow-up 7: combined stopped finding uses singular/plural and never emits two stopped lines", () => {
  const oneEach = build({
    members: [
      errorWorker("fn-1", { feature: "Checkout" }, { cwd: wt("checkout") }, "stopped"),
      errorWorker("ug-1", { job: "3109 lead guard" }, { cwd: wt("ug-1") }, "stopped"),
    ],
  });
  const missing = buildCalmMissing({ gaps: oneEach.timing.gaps, model: oneEach.calm, known: true, builtPieces: [] });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].title, "1 feature and 1 old job stopped");
  assert.doesNotMatch(missing[0].title, /3109|lead guard/i);
  assert.match(missing[0].ask, /Checkout/);
  assert.match(missing[0].ask, /3109 lead guard/);
});

test("follow-up 8: confirmedBuiltNotLivePieces omits TASKS.json done units when live state is unknown", () => {
  // No history at all: TASKS.json done units have unknown live state -> omitted.
  const noHistory = build({
    members: [worker("w-1", { feature: "New look" }, { cwd: wt("nl-run") })],
    laneFeatureUnits: {
      [`${P}/core`]: Array.from({ length: 11 }, (_, i) => plan(`nl-${i}`, "done", { feature: "New look", goal: `Step ${i}` })),
    },
  });
  assert.equal(
    confirmedBuiltNotLivePieces(noHistory.calm.features, noHistory.timing, { status: { laneFeatureUnits: { [`${P}/core`]: Array.from({ length: 11 }, (_, i) => plan(`nl-${i}`, "done", { feature: "New look", goal: `Step ${i}` })) }, work: [] }, history: null }).length,
    0,
  );

  // History explicitly reports builtAt > landedAt for 1 unit, and landedAt >= builtAt for another.
  const histUnits = [
    { unit: "u-unlanded", feature: "New look", builtAt: ago(1), lastEventAt: ago(1), writerStartAt: ago(3), landedAt: null, landedSha: null },
    { unit: "u-live", feature: "New look", builtAt: ago(5), lastEventAt: ago(4), writerStartAt: ago(6), landedAt: ago(4), landedSha: "b".repeat(40) },
  ];
  const withHist = build({
    members: [worker("w-1", { feature: "New look" }, { cwd: wt("nl-run") })],
    history: histUnits,
    laneFeatureUnits: {
      [`${P}/core`]: [
        plan("u-unlanded", "done", { feature: "New look", goal: "Unlanded step" }),
        plan("u-live", "done", { feature: "New look", goal: "Live step" }),
        plan("u-unknown", "done", { feature: "New look", goal: "Unknown live step" }),
      ],
    },
  });
  const confirmed = confirmedBuiltNotLivePieces(withHist.calm.features, withHist.timing, {
    status: {
      laneFeatureUnits: {
        [`${P}/core`]: [
          plan("u-unlanded", "done", { feature: "New look", goal: "Unlanded step" }),
          plan("u-live", "done", { feature: "New look", goal: "Live step" }),
          plan("u-unknown", "done", { feature: "New look", goal: "Unknown live step" }),
        ],
      },
      work: [],
    },
    history: { generatedAt: now, units: histUnits },
  });
  assert.deepEqual(confirmed.map((p) => p.title), ["Unlanded step"]);

  // Explicit done work item without publish/retired merge counts as confirmed built-not-live.
  const workDone = build({
    work: [work("w-done-only", "done", { nextAction: "Built piece", updatedAt: iso(ago(1)) })],
  });
  assert.equal(
    confirmedBuiltNotLivePieces([...workDone.calm.features, ...workDone.calm.unmatched], workDone.timing, {
      status: { work: [work("w-done-only", "done", { nextAction: "Built piece", updatedAt: iso(ago(1)) })] },
      history: null,
    }).length,
    1,
  );

  // Project-scoped check: another project's unlanded history/work does not leak.
  const otherProj = build({
    work: [work("w-other", "done", { project: "other-proj", nextAction: "Other built", updatedAt: iso(ago(1)) })],
  });
  assert.equal(
    confirmedBuiltNotLivePieces([...otherProj.calm.features, ...workDone.calm.unmatched], otherProj.timing, {
      projectId: P,
      status: { work: [work("w-done-only", "done", { project: "other-proj", nextAction: "Built piece", updatedAt: iso(ago(1)) })] },
      history: null,
    }).length,
    0,
  );
});

test("true states: calmSplitPieces keeps doneNoCode visible and calmSingleStateWord reads plainly", () => {
  const pieces = [
    { key: "a", state: "built" },
    { key: "b", state: "live" },
    { key: "c", state: "doneNoCode" },
    { key: "d", state: "notStarted" },
  ];
  const hidden = calmSplitPieces(pieces, false);
  assert.deepEqual(hidden.shown.map((p) => p.key), ["d", "c"]);
  assert.equal(hidden.finishedCount, 2);
  assert.equal(calmSingleStateWord("doneNoCode"), "Marked done, no code recorded");
});

test("true states: confirmedBuiltNotLivePieces includes pending restart and excludes unknown or doneNoCode", () => {
  const history = {
    generatedAt: now,
    runningVersionState: "checked",
    workRunning: { "w-pend": false, "w-unk": "unknown", "w-live": true },
    units: [
      { unit: "u-pend", feature: "Ship", kind: null, writerStartAt: ago(10), lastEventAt: ago(2), landedAt: ago(1), landedSha: "a".repeat(40), inRunningVersion: false },
      { unit: "u-unk", feature: "Ship", kind: null, writerStartAt: ago(10), lastEventAt: ago(2), landedAt: ago(1), landedSha: "b".repeat(40), inRunningVersion: "unknown" },
    ],
  };
  const feed = {
    projectId: P,
    pending: [],
    now,
    status: {
      projects: {},
      work: [
        work("w-pend", "done", { nextAction: "Pending", publish: { state: "published", sha: "c".repeat(40) } }),
        work("w-unk", "done", { nextAction: "Unknown", publish: { state: "published", sha: "d".repeat(40) } }),
      ],
      laneNext: { [`${P}/core`]: [plan("open", "todo", { feature: "Ship" })] },
      laneFeatureUnits: { [`${P}/core`]: [
        plan("u-pend", "done", { feature: "Ship", codeState: "found" }),
        plan("u-unk", "done", { feature: "Ship", codeState: "found" }),
        plan("u-nocode", "done", { feature: "Ship", codeState: "missing" }),
      ] },
      history,
    },
    history,
    views: [{ team: { id: P, lanes: [{ id: "core", name: "Core" }] }, lanes: [{ lane: { id: "core", name: "Core" }, members: [] }] }],
  };
  const timing = buildFeatureTimelineTiming(feed);
  const grouped = groupFeatures(timing, feed);
  const confirmed = confirmedBuiltNotLivePieces(grouped.groups, timing, feed);
  const keys = confirmed.map((p) => p.key).sort();
  assert.ok(keys.some((k) => k.includes("u-pend")), `expected u-pend in ${JSON.stringify(keys)}`);
  assert.ok(keys.some((k) => k.includes("w-pend")), `expected w-pend in ${JSON.stringify(keys)}`);
  assert.ok(!keys.some((k) => k.includes("u-unk")), `did not expect u-unk in ${JSON.stringify(keys)}`);
  assert.ok(!keys.some((k) => k.includes("w-unk")), `did not expect w-unk in ${JSON.stringify(keys)}`);
  assert.ok(!keys.some((k) => k.includes("u-nocode")), `did not expect u-nocode in ${JSON.stringify(keys)}`);

  // L1: unknown live-state built pieces carry a plain-words hint instead of reading plain "Built" or "Built, not live".
  assert.equal(calmSingleStateWord("built", true), "Built, live unknown");
  assert.equal(calmSingleStateWord("built", false), "Built, not live");
  const confirmedKeys = new Set(confirmed.map((p) => p.key));
  const ship = grouped.groups.find((g) => g.title === "Ship");
  const liveUnknownKeys = new Set(ship.pieces.filter((p) => p.state === "built" && !confirmedKeys.has(p.key)).map((p) => p.key));
  assert.match(calmStatusLine(ship, false, liveUnknownKeys), /1 built, 1 built \(live unknown\)/);
  assert.equal(
    calmStatusLine({ pieces: [{ key: "u-unk", title: "U", state: "built", rowKey: null, agentIds: [], actionableItems: [] }], statusLine: "All built, not live yet" }, false, new Set(["u-unk"])),
    "Built, live unknown",
  );
  assert.equal(
    calmStatusLine({ pieces: [
      { key: "u-1", title: "U1", state: "built", rowKey: null, agentIds: [], actionableItems: [] },
      { key: "u-2", title: "U2", state: "built", rowKey: null, agentIds: [], actionableItems: [] },
    ], statusLine: "All built, not live yet" }, false, new Set(["u-1", "u-2"])),
    "All built, live unknown",
  );
});

test("follow-up 5: calmSplitPieces keeps every non-finished state visible", () => {
  const pieces = [
    { key: "b", title: "Building", state: "building" },
    { key: "c", title: "Checking", state: "checking" },
    { key: "f", title: "Frozen", state: "frozen" },
    { key: "n", title: "Never started", state: "neverStarted" },
    { key: "i", title: "Idle", state: "idle" },
    { key: "t", title: "Not started", state: "notStarted" },
    { key: "w", title: "Waiting", state: "waiting" },
    { key: "d", title: "Built", state: "built" },
    { key: "l", title: "Live", state: "live" },
  ];
  const hidden = calmSplitPieces(pieces, false);
  assert.equal(hidden.openCount, 7);
  assert.equal(hidden.finishedCount, 2);
  assert.deepEqual(
    hidden.shown.map((p) => p.state).sort(),
    ["building", "checking", "frozen", "idle", "neverStarted", "notStarted", "waiting"],
  );
});

test("followup 1: stopped and stalled jobs with no feature count in frozen, open with frozen features, match finding, and leave other jobs consistent", () => {
  const { timing, calm } = build({
    members: [
      errorWorker("fz-named", { feature: "Checkout" }, { cwd: wt("checkout") }, "stopped"),
      errorWorker("slug-err-1", { job: "3109 lead guard" }, { cwd: wt("3109-lead-guard") }, "stopped"),
      errorWorker("slug-err-2", { job: "56 default" }, { cwd: wt("56-default") }, "stopped"),
      worker("slug-stalled", { job: "Quiet q1" }, { cwd: wt("quiet-q1"), updatedAt: iso(ago(0.4)) }),
      worker("slug-moving", { job: "Active helper" }, { cwd: wt("active-helper"), updatedAt: iso(now) }),
      worker("slug-idle", { job: "Onechat model swap", unit: "slug-idle" }, { cwd: wt("onechat-swap"), status: "idle", updatedAt: iso(now) }),
    ],
  });
  assert.equal(calm.counts.frozen, 4, "1 named + 2 errored unnamed + 1 stalled unnamed");
  assert.equal(calm.frozenUnmatched.length, 3);
  assert.deepEqual(
    selectCalmRows(calm, "frozen", 10).map((g) => g.displayTitle),
    ["Checkout", "3109 lead guard", "56 default", "Quiet q1"],
  );
  assert.deepEqual(
    selectCalmRows(calm, "unmatched", 10).map((g) => g.displayTitle),
    ["Active helper", "Onechat model swap"],
  );
  const missing = buildCalmMissing({ gaps: timing.gaps, model: calm, known: true, builtPieces: [] });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].title, "1 feature and 3 old jobs stopped or stalled");
  assert.match(missing[0].ask, /Checkout/);
  assert.match(missing[0].ask, /3109 lead guard/);
  assert.match(missing[0].ask, /56 default/);
  assert.match(missing[0].ask, /Quiet q1/);

  // Only unnamed stopped jobs (real-day shape: 0 named frozen, 4 stopped old jobs).
  const realLike = build({
    members: [
      errorWorker("r-1", { job: "3109 lead guard" }, { cwd: wt("r-1") }, "stopped"),
      errorWorker("r-2", { job: "56 default" }, { cwd: wt("r-2") }, "stopped"),
      errorWorker("r-3", { job: "Quiet q1" }, { cwd: wt("r-3") }, "stopped"),
      errorWorker("r-4", { job: "99 cleanup" }, { cwd: wt("r-4") }, "stopped"),
      worker("r-live", { job: "Live job" }, { cwd: wt("r-live"), updatedAt: iso(now) }),
    ],
  });
  assert.equal(realLike.calm.counts.frozen, 4);
  assert.equal(selectCalmRows(realLike.calm, "frozen", 10).length, 4);
  assert.equal(realLike.calm.unmatched.length, 1);
  const realMissing = buildCalmMissing({ gaps: realLike.timing.gaps, model: realLike.calm, known: true, builtPieces: [] });
  assert.equal(realMissing[0].title, "4 old jobs stopped");
});

test("followup 3: hidden waiting count and short window fit reserve one line for waiting only", () => {
  const waiting = Array.from({ length: 7 }, (_, i) => ({
    ...worker(`w-${i}`, { feature: `Wait ${i + 1}` }, { cwd: wt(`w-${i}`), status: "idle" }),
    attention: { tone: "permission", reason: `Approve ${i + 1}?` },
  }));
  const { calm } = build({ members: waiting });
  assert.equal(calm.counts.waiting, 7);

  // Normal window caps at 5, leaving 2 hidden waiting.
  const normalFit = calmRowsThatFit({ measured: true, room: 300, rowHeight: 42, lineHeight: 28, waitingCount: 7 });
  assert.equal(normalFit, 5);
  const normalRows = selectCalmRows(calm, null, normalFit);
  assert.equal(normalRows.length, 5);
  assert.equal(calmHiddenWaitingCount(calm, normalRows), 2);

  // Short window leaving room for 1 row shows 1 waiting row and 6 hidden.
  const shortFit = calmRowsThatFit({ measured: true, room: 50, rowHeight: 42, lineHeight: 28, waitingCount: 7 });
  assert.equal(shortFit, 1);
  const shortRows = selectCalmRows(calm, null, shortFit);
  assert.equal(shortRows.length, 1);
  assert.equal(calmHiddenWaitingCount(calm, shortRows), 6);

  // Tiny window with room=0 still returns 1, never jumping back to 5.
  assert.equal(calmRowsThatFit({ measured: true, room: 0, rowHeight: 42, lineHeight: 28, waitingCount: 2 }), 1);

  // Moving overflow does NOT produce a hidden waiting count.
  const movingOnly = build({
    members: Array.from({ length: 7 }, (_, i) => worker(`m-${i}`, { feature: `Move ${i + 1}` }, { cwd: wt(`m-${i}`) })),
  });
  const mvRows = selectCalmRows(movingOnly.calm, null, 5);
  assert.equal(calmHiddenWaitingCount(movingOnly.calm, mvRows), 0);
});

test("followup 5: waiting items sort oldest first, keeping current order when waiting time is unknown", () => {
  const members = [
    { ...worker("w-new", { feature: "Alpha newest" }, { cwd: wt("w-new"), status: "idle" }), attention: { tone: "permission", reason: "Newest?" } },
    { ...worker("w-old", { feature: "Zeta oldest" }, { cwd: wt("w-old"), status: "idle" }), attention: { tone: "permission", reason: "Oldest?" } },
    { ...worker("w-mid", { feature: "Middle wait" }, { cwd: wt("w-mid"), status: "idle" }), attention: { tone: "permission", reason: "Middle?" } },
    { ...worker("w-unk-b", { feature: "Bravo unknown" }, { cwd: wt("w-unk-b"), status: "idle" }), attention: { tone: "permission", reason: "Unknown B?" } },
    { ...worker("w-unk-a", { feature: "Able unknown" }, { cwd: wt("w-unk-a"), status: "idle" }), attention: { tone: "permission", reason: "Unknown A?" } },
  ];
  const { grouped } = build({ members });
  const times = new Map([
    ["feat:zeta oldest", ago(5)],
    ["feat:middle wait", ago(2)],
    ["feat:alpha newest", ago(0.5)],
  ]);
  const sorted = buildCalmTimeline(grouped, (key) => ({ waitingSince: key ? (times.get(key) ?? null) : null }));
  assert.deepEqual(
    sorted.features.filter((g) => g.calmCategory === "waiting").map((g) => g.displayTitle),
    ["Zeta oldest", "Middle wait", "Alpha newest", "Able unknown", "Bravo unknown"],
  );

  // All unknown -> alphabetical order preserved.
  const unknownAll = buildCalmTimeline(grouped, () => ({ waitingSince: null }));
  assert.deepEqual(
    unknownAll.features.filter((g) => g.calmCategory === "waiting").map((g) => g.displayTitle),
    ["Able unknown", "Alpha newest", "Bravo unknown", "Middle wait", "Zeta oldest"],
  );
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const browserSkip = browserSkipReason({ pw, exe });

test("browser: calm view opens a feature, toggles finished pieces, filters counts and other jobs, has no filled buttons, combines stopped findings, and persists view toggle", { skip: browserSkip, timeout: 90_000 }, async (t) => {
  const teams = [{
    id: P,
    name: "VibeSquad",
    color: "#b07cf5",
    lanes: [{ id: "core", name: "Core", hub: true, paths: ["VibeSquad"] }],
    paths: ["VibeSquad"],
  }];
  const tNow = Date.now();
  const tAgo = (h) => tNow - h * 3_600_000;
  const tIso = (ms) => new Date(ms).toISOString();
  const agents = [
    { id: "overlord-b", status: "running", title: "Overlord", createdAt: tIso(tAgo(6)), updatedAt: tIso(tNow), labels: { team: P, lane: "core", role: "lead", profile: "Lead" }, cwd: "/x" },
    { id: "nl-run", status: "running", title: "New look worker", createdAt: tIso(tAgo(2)), updatedAt: tIso(tNow), labels: { team: P, lane: "core", role: "worker", profile: "Implement", feature: "New look", unit: "nl-run" }, cwd: wt("nl-run") },
    { id: "nl-fz", status: "error", title: "New look stuck", lastError: "Timed out", createdAt: tIso(tAgo(2)), updatedAt: tIso(tAgo(0.3)), labels: { team: P, lane: "core", role: "worker", profile: "Implement", feature: "New look", unit: "nl-fz" }, cwd: wt("nl-fz") },
    { id: "fz-1", status: "error", title: "Frozen one", lastError: "Worker stopped", createdAt: tIso(tAgo(3)), updatedAt: tIso(tAgo(1)), labels: { team: P, lane: "core", role: "worker", profile: "Implement", feature: "Frozen feature 1", unit: "fz-1" }, cwd: wt("fz-1") },
    { id: "fz-2", status: "error", title: "Frozen two", lastError: "Worker stopped", createdAt: tIso(tAgo(3)), updatedAt: tIso(tAgo(1)), labels: { team: P, lane: "core", role: "worker", profile: "Implement", feature: "Frozen feature 2", unit: "fz-2" }, cwd: wt("fz-2") },
    { id: "slug-1", status: "error", title: "3109 lead guard", lastError: "Stopped", createdAt: tIso(tAgo(3)), updatedAt: tIso(tAgo(0.5)), labels: { team: P, lane: "core", role: "worker", profile: "Implement", job: "3109 lead guard", unit: "slug-1" }, cwd: wt("slug-1") },
    { id: "slug-2", status: "error", title: "56 default", lastError: "Stopped", createdAt: tIso(tAgo(3)), updatedAt: tIso(tAgo(0.5)), labels: { team: P, lane: "core", role: "worker", profile: "Implement", job: "56 default", unit: "slug-2" }, cwd: wt("slug-2") },
    { id: "slug-3", status: "running", title: "Quiet q1", createdAt: tIso(tAgo(1)), updatedAt: tIso(tNow), labels: { team: P, lane: "core", role: "worker", profile: "Implement", job: "Quiet q1", unit: "slug-3" }, cwd: wt("slug-3") },
    { id: "slug-4", status: "idle", title: "Onechat model swap", createdAt: tIso(tAgo(1)), updatedAt: tIso(tNow), labels: { team: P, lane: "core", role: "worker", profile: "Implement", job: "Onechat model swap", unit: "slug-4" }, cwd: wt("slug-4") },
  ];
  const laneFeatureUnits = {
    [`${P}/core`]: [
      ...Array.from({ length: 11 }, (_, i) => plan(`nl-d-${i}`, "done", { feature: "New look", goal: `New look step ${i + 1}` })),
      ...Array.from({ length: 2 }, (_, i) => plan(`all-done-${i}`, "done", { feature: "All done feature", goal: `Finished step ${i + 1}` })),
    ],
  };
  const status = {
    ok: true,
    projects: { [P]: { waveNumber: 1 } },
    work: [{
      workId: "held-unnamed",
      project: P,
      lane: "core",
      state: "held",
      heldAt: tIso(tAgo(1)),
      nextAction: "4210 phone pane",
      blockReason: "Approve the new phone layout",
    }],
    laneNext: {
      [`${P}/core`]: [
        plan("all-done-0", "done", { feature: "All done feature", goal: "Finished step 1" }),
      ],
    },
    laneFeatureUnits,
    promises: [],
    history: {
      generatedAt: tNow,
      units: [
        { unit: "all-done-0", feature: "All done feature", builtAt: tAgo(1), lastEventAt: tAgo(1), writerStartAt: tAgo(2), landedAt: null, landedSha: null },
        { unit: "all-done-1", feature: "All done feature", builtAt: tAgo(1), lastEventAt: tAgo(1), writerStartAt: tAgo(2), landedAt: null, landedSha: null },
      ],
    },
  };

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 780 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.skin", "final-mock");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: [P] } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, ...status } })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: P, keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [{ id: "idea-1", title: "Idea 1", text: "Idea 1", status: "parked", project: P }] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: `${baseUrl}/?team=${P}&agent=station%3Atimeline`,
    });

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(600);

    // Calm view is on by default.
    assert.equal(await gantt.getAttribute("data-calm"), "true");
    assert.equal((await gantt.getByTestId("fg-calm-toggle").innerText()).trim(), "Previous view");

    // No filled (.mock-b1) buttons inside calm Timeline.
    assert.equal(await gantt.locator(".mock-b1").count(), 0, "calm Timeline must not render filled mock-b1 buttons");

    // What looks missing has only one stopped line combining features and old jobs, and only the 2 confirmed built-not-live pieces.
    const missingText = await gantt.getByTestId("fg-missing").innerText();
    assert.equal((missingText.match(/stopped/gi) ?? []).length, 1, `expected exactly 1 stopped line, got:\n${missingText}`);
    assert.match(missingText, /2 features and 2 old jobs stopped/);
    assert.match(missingText, /2 built pieces aren't live/, "only the 2 history-confirmed unlanded pieces, not New look's 11 unknown done units");

    // Calm view opens a feature and hides finished pieces behind "Show 11 finished".
    const newLookRow = gantt.locator(".fg-row", { hasText: "New look" });
    if (await newLookRow.getAttribute("aria-expanded") !== "true") await newLookRow.click();
    assert.equal(await newLookRow.getAttribute("aria-expanded"), "true");
    assert.equal(await gantt.getByTestId("fg-piece").count(), 2, "only building + frozen shown by default");
    const askBtn = gantt.getByTestId("fg-selected").getByRole("button", { name: "Ask what happened" });
    assert.ok(await askBtn.isVisible(), "Ask what happened is shown for frozen piece");
    assert.equal(await askBtn.evaluate((el) => el.classList.contains("mock-b1")), false, "Ask what happened must be plain text");
    assert.equal(await askBtn.evaluate((el) => el.classList.contains("mock-t")), true);

    const toggleFinished = gantt.getByTestId("fg-toggle-finished-pieces");
    assert.equal((await toggleFinished.innerText()).trim(), "Show 11 finished");
    await toggleFinished.click();
    assert.equal(await gantt.getByTestId("fg-piece").count(), 13, "all 13 pieces visible after expanding finished");
    assert.equal((await toggleFinished.innerText()).trim(), "Hide 11 finished");
    await toggleFinished.click();
    assert.equal(await gantt.getByTestId("fg-piece").count(), 2, "back to 2 open pieces after hiding finished");

    // Top count filter switches the list (2 named frozen + 2 stopped old jobs = 4 frozen) and comes back.
    await gantt.getByTestId("fg-kpi-frozen").click();
    assert.equal(await gantt.getByTestId("fg-kpi-frozen").getAttribute("aria-pressed"), "true");
    assert.equal(await gantt.getByTestId("fg-row").count(), 4);
    assert.match(await gantt.getByTestId("fg-kpi-frozen").innerText(), /4\s*frozen/);
    await gantt.getByTestId("fg-filter-clear").click();
    assert.equal(await gantt.getByTestId("fg-kpi-frozen").getAttribute("aria-pressed"), "false");

    // All-finished feature shows just the toggle with 0 visible pieces until clicked.
    await gantt.getByTestId("fg-kpi-builtNotLive").click();
    const allDoneRow = gantt.locator(".fg-row", { hasText: "All done feature" });
    await allDoneRow.click();
    assert.equal(await gantt.getByTestId("fg-piece").count(), 0, "all-finished feature hides all pieces initially");
    const allDoneToggle = gantt.getByTestId("fg-toggle-finished-pieces");
    assert.equal((await allDoneToggle.innerText()).trim(), "Show 2 finished");
    await allDoneToggle.click();
    assert.equal(await gantt.getByTestId("fg-piece").count(), 2);
    await gantt.getByTestId("fg-filter-clear").click();

    // "N other jobs" switches the list to unmatched jobs and comes back.
    const unmatchedBtn = gantt.getByTestId("fg-kpi-unmatched");
    assert.match(await unmatchedBtn.innerText(), /2 other jobs/);
    await unmatchedBtn.click();
    assert.equal(await unmatchedBtn.getAttribute("aria-pressed"), "true");
    assert.equal(await gantt.getByTestId("fg-row").count(), 2);
    assert.match(await gantt.getByTestId("fg-filter-clear").innerText(), /Showing 2 other jobs · Back to main view/);
    await gantt.getByTestId("fg-filter-clear").click();
    assert.equal(await unmatchedBtn.getAttribute("aria-pressed"), "false");

    // Previous view / Calm view toggles and survives reload.
    await gantt.getByTestId("fg-calm-toggle").click();
    assert.equal(await gantt.getAttribute("data-calm"), null);
    assert.equal((await gantt.getByTestId("fg-calm-toggle").innerText()).trim(), "Calm view");
    await page.reload();
    await gantt.waitFor({ timeout: 15_000 });
    assert.equal(await gantt.getAttribute("data-calm"), null, "Previous view must survive reload");
    assert.equal((await gantt.getByTestId("fg-calm-toggle").innerText()).trim(), "Calm view");

    await gantt.getByTestId("fg-calm-toggle").click();
    assert.equal(await gantt.getAttribute("data-calm"), "true");
    await page.reload();
    await gantt.waitFor({ timeout: 15_000 });
    assert.equal(await gantt.getAttribute("data-calm"), "true", "Calm view must survive reload");

    // 1024x768 with finished pieces open: zero horizontal overflow and finished piece titles may wrap.
    await page.setViewportSize({ width: 1024, height: 768 });
    const nlRow = gantt.locator(".fg-row", { hasText: "New look" });
    if (await nlRow.getAttribute("aria-expanded") !== "true") await nlRow.click();
    const tf = gantt.getByTestId("fg-toggle-finished-pieces");
    if (/^Show /.test((await tf.innerText()).trim())) await tf.click();
    await page.waitForTimeout(200);
    const over1024 = await page.evaluate(() => {
      const g = document.querySelector('[data-testid="feature-gantt"]');
      const s = document.querySelector(".fg-scroll");
      return {
        body: document.body.scrollWidth - document.body.clientWidth,
        gantt: g ? g.scrollWidth - g.clientWidth : 0,
        scroll: s ? s.scrollWidth - s.clientWidth : 0,
        clamp: getComputedStyle(document.querySelector('.fg-piece[data-state="built"] .fg-piece-title')).webkitLineClamp,
      };
    });
    assert.ok(over1024.body <= 0, `body overflow at 1024: ${over1024.body}`);
    assert.ok(over1024.gantt <= 0, `gantt overflow at 1024: ${over1024.gantt}`);
    assert.ok(over1024.scroll <= 0, `scroll overflow at 1024: ${over1024.scroll}`);
    assert.equal(over1024.clamp, "2", "finished piece titles wrap up to 2 lines");

    await page.close();
  });
});

test("browser: 7 waiting items order oldest first, show '2 more waiting on you', and '6 more waiting on you' in a short window", { skip: browserSkip, timeout: 90_000 }, async (t) => {
  const teams = [{
    id: P,
    name: "VibeSquad",
    color: "#b07cf5",
    lanes: [{ id: "core", name: "Core", hub: true, paths: ["VibeSquad"] }],
    paths: ["VibeSquad"],
  }];
  const tNow = Date.now();
  const tAgo = (h) => tNow - h * 3_600_000;
  const tIso = (ms) => new Date(ms).toISOString();
  const agents = [
    { id: "overlord-w", status: "running", title: "Overlord", createdAt: tIso(tAgo(6)), updatedAt: tIso(tNow), labels: { team: P, lane: "core", role: "lead", profile: "Lead" }, cwd: "/x" },
  ];
  // 7 held decisions with distinct heldAt timestamps (oldest = #1 at 7h ago, newest = #7 at 1h ago).
  const heldWork = [7, 2, 5, 1, 6, 3, 4].map((hrs) => ({
    workId: `held-${hrs}`,
    project: P,
    lane: "core",
    state: "held",
    heldAt: tIso(tAgo(hrs)),
    nextAction: `Decision ${hrs}`,
    blockReason: `Approve change from ${hrs}h ago`,
  }));
  const status = {
    ok: true,
    projects: { [P]: { waveNumber: 1 } },
    work: heldWork,
    laneNext: {},
    laneFeatureUnits: {},
    promises: [],
    history: { generatedAt: tNow, units: [] },
  };

  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1440, height: 780 }, colorScheme: "dark", reducedMotion: "reduce" },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.timeline.promiseView.v2", "timeline");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.theme", "dark");
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.timeline.calm", "on");
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen && this.onopen();
              this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
              this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
            }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", (r) => r.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (r) => r.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: [P] } })],
        ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
        [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, ...status } })],
        [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
        [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { projects: [{ id: P, keepBuilding: false }] } })],
        [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
        ["**/__vibesquad/decisions", (r) => r.fulfill({ json: { items: [] } })],
        [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (r) => r.fulfill({ json: { entries: [], hasOlder: false } })],
      ],
      url: `${baseUrl}/?team=${P}&agent=station%3Atimeline`,
    });

    const gantt = page.getByTestId("feature-gantt");
    await gantt.waitFor({ timeout: 15_000 });
    await page.waitForTimeout(500);

    // 5 oldest rows shown (7h, 6h, 5h, 4h, 3h), plus "2 more waiting on you".
    const titles = await gantt.getByTestId("fg-row").locator(".fg-row-name").allInnerTexts();
    assert.deepEqual(titles, [
      "Approve change from 7h ago",
      "Approve change from 6h ago",
      "Approve change from 5h ago",
      "Approve change from 4h ago",
      "Approve change from 3h ago",
    ]);
    const moreWait = gantt.getByTestId("fg-more-waiting");
    assert.equal((await moreWait.innerText()).trim(), "2 more waiting on you");

    // Light and dark contrast check (>= 4.5:1) for the calm view's "Waiting on you" label.
    const measureWaitingContrast = () => page.evaluate(() => {
      const parse = (s) => {
        const m = String(s || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        if (!m) return null;
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
      };
      const lum = ({ r, g, b }) => {
        const c = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
      };
      const bgOf = (el) => {
        for (let cur = el; cur; cur = cur.parentElement) {
          const p = parse(getComputedStyle(cur).backgroundColor);
          if (p && p.a > 0) return { str: getComputedStyle(cur).backgroundColor, rgb: p };
        }
        return null;
      };
      const el = document.querySelector('.fg-row-state[data-state="waiting"]');
      if (!el) return null;
      const fgStr = getComputedStyle(el).color;
      const fg = parse(fgStr);
      const bg = bgOf(el);
      if (!fg || !bg) return null;
      const l1 = lum(fg), l2 = lum(bg.rgb);
      return { text: el.textContent?.trim(), fg: fgStr, bg: bg.str, ratio: (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) };
    });

    const darkWait = await measureWaitingContrast();
    assert.ok(darkWait && darkWait.text === "Waiting on you", "dark waiting label must render");
    assert.ok(darkWait.ratio >= 4.5, `dark "Waiting on you" contrast ${darkWait.ratio.toFixed(2)} < 4.5 (${darkWait.fg} on ${darkWait.bg})`);

    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(100);
    const lightWait = await measureWaitingContrast();
    assert.ok(lightWait && lightWait.text === "Waiting on you", "light waiting label must render");
    assert.ok(lightWait.ratio >= 4.5, `light "Waiting on you" contrast ${lightWait.ratio.toFixed(2)} < 4.5 (${lightWait.fg} on ${lightWait.bg})`);

    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await moreWait.click();
    assert.equal(await gantt.getByTestId("fg-row").count(), 7, "clicking opens all 7 waiting items");
    await gantt.getByTestId("fg-filter-clear").click();

    // Select the first waiting item so the bottom card renders; add a realistic short window check.
    // Force .fg-scroll to a short height that leaves room for only 1 waiting row (+ the "more waiting" line).
    await page.evaluate(() => {
      const s = document.querySelector(".fg-scroll");
      if (s) {
        s.style.flex = "none";
        s.style.height = "80px";
      }
    });
    await page.waitForTimeout(300);
    assert.equal(await gantt.getByTestId("fg-row").count(), 1);
    assert.equal((await gantt.getByTestId("fg-more-waiting").innerText()).trim(), "6 more waiting on you");
    await gantt.getByTestId("fg-more-waiting").click();
    assert.equal(await gantt.getByTestId("fg-row").count(), 7);

    await page.close();
  });
});

test("idea-3659: Timeline redo keeps unknown dependency targets and unknown status gated (no guess, no built-not-live claim)", () => {
  const samples = [60, 60, 60, 60, 60].map((m, i) =>
    work(`s-${i}`, "done", {
      kind: "deliver",
      nextAction: `Sample ${i}`,
      createdAt: iso(ago((m + 10) / 60)),
      updatedAt: iso(ago(10 / 60)),
      publish: { state: "published", finishedAt: iso(ago(10 / 60)) },
    }),
  );
  const feed = {
    projectId: P,
    pending: [],
    now,
    status: {
      projects: {},
      work: [
        ...samples,
        work("w-unk-dep", "active", { kind: "explore", nextAction: "Unknown blocker" }),
        work("w-waiter", "queued", { kind: "deliver", nextAction: "Gated waiter", dependencies: ["w-unk-dep"] }),
        work("w-built", "done", { nextAction: "Built piece", publish: { state: "published", sha: "a".repeat(40) } }),
      ],
      history: { generatedAt: now, runningVersionState: "unknown", units: [] },
    },
    history: { generatedAt: now, runningVersionState: "unknown", units: [] },
    views: [{ team: { id: P, lanes: [{ id: "core", name: "Core" }] }, lanes: [{ lane: { id: "core", name: "Core" }, members: [] }] }],
  };
  const timing = buildFeatureTimelineTiming(feed);
  assert.deepEqual(timing.rows["work:w-waiter"].dependsOn, ["work:w-unk-dep"]);
  assert.equal(timing.rows["work:w-waiter"].estimate.projectedEndMs, null);
  assert.equal(timing.rows["work:w-waiter"].estimate.label, "no guess yet");

  const grouped = groupFeatures(timing, feed);
  const model = buildCalmTimeline(grouped);
  assert.equal(confirmedBuiltNotLivePieces(grouped.groups, timing, feed).length, 0);
  const missingUnknown = buildCalmMissing({ gaps: timing.gaps, model, known: false, builtPieces: [{ title: "Built piece" }] });
  assert.equal(missingUnknown.some(m => m.key === "built-not-live"), false, "unknown status must never emit built-not-live finding");
});
