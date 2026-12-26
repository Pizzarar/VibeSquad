// usa-119 (idea-2621): Tier A append-only ledger day-row repair, coverage gap markers, and comparison guards.
// All fixtures are synthetic (no live runner data) and temp dirs live under ~/.cache/vs-test-tmp/usa-119.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assessLedgerCoverage,
  buildLedgerSnapshot,
  clearUsageCache,
  getUsage,
  getUsageExport,
  readUsageLedger,
  syncUsageLedger,
  usageToMarkdown,
} from "../server/providers-catalog.mjs";
import { buildWeeklyDigest } from "../server/usage-weekly.mjs";

const TMP_ROOT = path.join(os.homedir(), ".cache", "vs-test-tmp", "usa-119");
function tmp(name) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${name}-`));
}

const ledgerFile = (home) => path.join(home, "runner", "usage-ledger.jsonl");
function writeLedger(home, rows) {
  fs.mkdirSync(path.join(home, "runner"), { recursive: true });
  fs.writeFileSync(ledgerFile(home), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function mkUnit(day, idx, { locAdded = 100, locDeleted = 20, locIncomplete = false, excluded = undefined, sha = null, costUsd = 1.5, reviewRounds = 1 } = {}) {
  const hex = sha ?? `${day.replace(/-/g, "")}${String(idx).padStart(32, "0")}`.slice(0, 40);
  return {
    kind: "unit",
    unit: `unit-${day}-${idx}`,
    sha: hex,
    ts: `${day}T${String(idx % 24).padStart(2, "0")}:15:00.000Z`,
    lane: "usage",
    workflowMode: "sonnet+gemini-review",
    reviewRounds,
    firstTryPass: reviewRounds <= 1,
    costUsd,
    totalTokens: 1000,
    inputTokens: 800,
    outputTokens: 200,
    turns: 4,
    locAdded,
    locDeleted,
    ...(locIncomplete ? { locIncomplete: true } : {}),
    filesChanged: 2,
    fixedAfterMerge: false,
    ...(excluded ? { excluded } : {}),
  };
}

function mkDay(day, { unitsMerged = 0, locChanged = 0, costUsd = 42.125, totalTokens = 500000, turns = 88, extra = {} } = {}) {
  return {
    kind: "day",
    day,
    costUsd,
    totalTokens,
    inputTokens: Math.floor(totalTokens * 0.8),
    outputTokens: Math.ceil(totalTokens * 0.2),
    freshInputTokens: Math.floor(totalTokens * 0.2),
    cacheReadTokens: Math.floor(totalTokens * 0.5),
    cacheWriteTokens: Math.floor(totalTokens * 0.1),
    turns,
    unitsMerged,
    locChanged,
    byProvider: { claude: { turns, costUsd, totalTokens } },
    byPool: { claude: { turns, costUsd, totalTokens, runs: 5, inputTokens: Math.floor(totalTokens * 0.8), outputTokens: Math.ceil(totalTokens * 0.2), freshInputTokens: Math.floor(totalTokens * 0.2), cacheReadTokens: Math.floor(totalTokens * 0.5), cacheWriteTokens: Math.floor(totalTokens * 0.1) } },
    costByFamily: { "claude/opus": costUsd * 0.25, claude: costUsd * 0.75 },
    ...extra,
  };
}

/** Build N synthetic units on `day` whose total LOC equals `targetLoc`, with `incompleteCount` marked locIncomplete. */
function mkDayUnits(day, count, targetLoc, incompleteCount = 0) {
  const units = [];
  const baseLoc = Math.floor(targetLoc / count);
  let rem = targetLoc - baseLoc * count;
  for (let i = 0; i < count; i++) {
    const loc = baseLoc + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    const added = Math.ceil(loc * 0.7);
    const deleted = loc - added;
    units.push(mkUnit(day, i, { locAdded: added, locDeleted: deleted, locIncomplete: i < incompleteCount }));
  }
  return units;
}

test("usa-119: synthetic Dec 13/14/15 F5 replay repairs completed days once, preserves byte prefix & immutable fields, leaves Dec 12 and open Dec 16 untouched", () => {
  const home = tmp("f5-replay");
  const dec12Units = mkDayUnits("2026-12-12", 52, 12000, 0);
  const dec13Units = mkDayUnits("2026-12-13", 79, 36509, 4);
  const dec14Units = mkDayUnits("2026-12-14", 4, 2320, 0);
  const dec15Units = mkDayUnits("2026-12-15", 42, 16903, 11);
  const dec16Units = mkDayUnits("2026-12-16", 41, 26200, 0);
  const excludedUnit = mkUnit("2026-12-14", 99, { locAdded: 500, locDeleted: 100, excluded: "back-merge" });

  const origDec12 = mkDay("2026-12-12", { unitsMerged: 52, locChanged: 12000, costUsd: 111.11, totalTokens: 1_000_000, turns: 120 });
  const origDec13 = mkDay("2026-12-13", { unitsMerged: 24, locChanged: 9000, costUsd: 222.22, totalTokens: 2_000_000, turns: 240 });
  const origDec14 = mkDay("2026-12-14", { unitsMerged: 0, locChanged: 0, costUsd: 33.33, totalTokens: 300_000, turns: 40 });
  const origDec15 = mkDay("2026-12-15", { unitsMerged: 0, locChanged: 0, costUsd: 155.55, totalTokens: 1_500_000, turns: 180 });

  writeLedger(home, [
    ...dec12Units,
    ...dec13Units,
    ...dec14Units,
    ...dec15Units,
    ...dec16Units,
    excludedUnit,
    origDec12,
    origDec13,
    origDec14,
    origDec15,
  ]);
  const prefixBytes = fs.readFileSync(ledgerFile(home));

  // Pin clock to Dec 16 UTC (Dec 16 is in progress, Dec 12-15 are completed).
  const nowF5 = () => Date.parse("2026-12-16T23:07:30Z");
  const appended = syncUsageLedger(home, [mkDay("2026-12-16", { unitsMerged: 41, locChanged: 26200 })], nowF5);
  assert.equal(appended, 3, "only Dec 13, 14, 15 qualify for day repair (Dec 12 unchanged, Dec 16 open)");

  // Original byte prefix is preserved byte-identical (append-only).
  const afterBytes = fs.readFileSync(ledgerFile(home));
  assert.ok(afterBytes.subarray(0, prefixBytes.length).equals(prefixBytes), "original ledger byte prefix unchanged");

  // Re-read effective ledger rows.
  const eff = readUsageLedger(home);
  const byDay = new Map(eff.filter((r) => r.kind === "day").map((r) => [r.day, r]));
  assert.equal(byDay.size, 4, "Dec 16 stays absent while open");
  assert.equal(byDay.has("2026-12-16"), false);

  // Dec 12 untouched.
  assert.deepEqual(byDay.get("2026-12-12"), origDec12);

  // Dec 13 repaired to 79 units, 36,509 LOC, locIncomplete flagged, spend/tokens/attribution byte-identical.
  const d13 = byDay.get("2026-12-13");
  assert.equal(d13.unitsMerged, 79);
  assert.equal(d13.locChanged, 36509);
  assert.equal(d13.locIncomplete, true);
  assert.equal(d13.locIncompleteUnits, 4);
  for (const k of ["costUsd", "totalTokens", "inputTokens", "outputTokens", "freshInputTokens", "cacheReadTokens", "cacheWriteTokens", "turns", "byProvider", "byPool", "costByFamily"]) {
    assert.deepEqual(d13[k], origDec13[k], `Dec 13 ${k} preserved`);
  }

  // Dec 14 repaired to 4 units (excluded back-merge ignored), 2,320 LOC, LOC complete.
  const d14 = byDay.get("2026-12-14");
  assert.equal(d14.unitsMerged, 4);
  assert.equal(d14.locChanged, 2320);
  assert.equal(d14.locIncomplete, undefined);
  assert.equal(d14.locIncompleteUnits, undefined);
  assert.deepEqual(d14.byPool, origDec14.byPool);
  assert.equal(d14.costUsd, origDec14.costUsd);

  // Dec 15 repaired to 42 units, 16,903 LOC, 11 incomplete LOC units flagged.
  const d15 = byDay.get("2026-12-15");
  assert.equal(d15.unitsMerged, 42);
  assert.equal(d15.locChanged, 16903);
  assert.equal(d15.locIncomplete, true);
  assert.equal(d15.locIncompleteUnits, 11);
  assert.equal(d15.costUsd, origDec15.costUsd);

  // Second run is a strict no-op.
  assert.equal(syncUsageLedger(home, [], nowF5), 0, "second run appends zero rows");
  assert.ok(fs.readFileSync(ledgerFile(home)).equals(afterBytes), "file byte-identical after repeat");

  // Stale / subset / empty snapshots cannot regress or duplicate repaired totals.
  const staleSnap = [
    ...dec13Units.slice(0, 10),
    mkDay("2026-12-13", { unitsMerged: 10, locChanged: 1000, costUsd: 1 }),
    mkDay("2026-12-14", { unitsMerged: 0, locChanged: 0, costUsd: 1 }),
    mkDay("2026-12-15", { unitsMerged: 5, locChanged: 500, costUsd: 1 }),
  ];
  assert.equal(syncUsageLedger(home, staleSnap, nowF5), 0, "stale/subset snapshot appends zero rows");
  assert.equal(readUsageLedger(home).find((r) => r.kind === "day" && r.day === "2026-12-13").unitsMerged, 79);
});

test("usa-119: Dec 16 rollover UI4 repair works both pre-alignment and post-alignment, never touches Dec 17", () => {
  const ui4Sha = "c0fab2ee00000000000000000000000000000000";
  const ui4Unit = mkUnit("2026-12-16", 41, { sha: ui4Sha, locAdded: 200, locDeleted: 70 });
  const dec16Base = mkDayUnits("2026-12-16", 41, 26200, 0);
  const origDec16 = mkDay("2026-12-16", { unitsMerged: 41, locChanged: 26200, costUsd: 305.09869555, totalTokens: 1_265_505_891, turns: 1145 });
  const nowDec17 = () => Date.parse("2026-12-17T00:10:00Z");

  // Variant A: pre-alignment (UI4 not in ledger yet, Dec 16 archived at 41/26200).
  const homeA = tmp("dec16-pre");
  writeLedger(homeA, [...dec16Base, origDec16]);
  const prefixA = fs.readFileSync(ledgerFile(homeA));
  // Stale source without UI4 cannot invent UI4 or alter Dec 16.
  assert.equal(syncUsageLedger(homeA, [mkDay("2026-12-17", { unitsMerged: 1, locChanged: 50 })], nowDec17), 0);
  // Verified UI4 arrives: appends 1 unit + 1 Dec 16 day correction.
  assert.equal(syncUsageLedger(homeA, [ui4Unit], nowDec17), 2);
  assert.ok(fs.readFileSync(ledgerFile(homeA)).subarray(0, prefixA.length).equals(prefixA));
  const effA = readUsageLedger(homeA);
  const d16A = effA.find((r) => r.kind === "day" && r.day === "2026-12-16");
  assert.equal(d16A.unitsMerged, 42);
  assert.equal(d16A.locChanged, 26470);
  assert.equal(d16A.costUsd, 305.09869555);
  assert.equal(d16A.totalTokens, 1_265_505_891);
  assert.equal(d16A.turns, 1145);
  assert.equal(effA.some((r) => r.kind === "day" && r.day === "2026-12-17"), false);
  assert.equal(syncUsageLedger(homeA, [ui4Unit], nowDec17), 0, "repeat is no-op");

  // Variant B: post-alignment (UI4 already in ledger, Dec 16 day still stale at 41/26200).
  const homeB = tmp("dec16-post");
  writeLedger(homeB, [...dec16Base, origDec16, ui4Unit]);
  const prefixB = fs.readFileSync(ledgerFile(homeB));
  assert.equal(syncUsageLedger(homeB, [], nowDec17), 1, "only Dec 16 day correction appended, no duplicate unit");
  assert.ok(fs.readFileSync(ledgerFile(homeB)).subarray(0, prefixB.length).equals(prefixB));
  const d16B = readUsageLedger(homeB).find((r) => r.kind === "day" && r.day === "2026-12-16");
  assert.equal(d16B.unitsMerged, 42);
  assert.equal(d16B.locChanged, 26470);
  assert.equal(d16B.costUsd, 305.09869555);
  assert.equal(syncUsageLedger(homeB, [], nowDec17), 0, "repeat is no-op");
});

test("usa-119: assessLedgerCoverage distinguishes confirmed zero, complete, LOC-incomplete, stale-day-count, and explicit unrepairable gap", () => {
  const confirmedZero = assessLedgerCoverage([mkDay("2026-12-10", { unitsMerged: 0, locChanged: 0 })]);
  assert.equal(confirmedZero.status, "complete");
  assert.equal(confirmedZero.hasGap, false);
  assert.deepEqual(confirmedZero.gapDays, []);

  const complete = assessLedgerCoverage([
    ...mkDayUnits("2026-12-14", 4, 2320, 0),
    mkDay("2026-12-14", { unitsMerged: 4, locChanged: 2320 }),
  ]);
  assert.equal(complete.status, "complete");
  assert.equal(complete.hasGap, false);

  const locGap = assessLedgerCoverage([
    ...mkDayUnits("2026-12-13", 79, 36509, 4),
    mkDay("2026-12-13", { unitsMerged: 79, locChanged: 36509, extra: { locIncomplete: true, locIncompleteUnits: 4 } }),
  ]);
  assert.equal(locGap.status, "incomplete");
  assert.equal(locGap.hasGap, true);
  assert.equal(locGap.hasUnitGap, false);
  assert.equal(locGap.hasLocGap, true);
  assert.deepEqual(locGap.gapDays[0].reasons, ["loc-incomplete"]);
  assert.equal(locGap.gapDays[0].locIncompleteUnits, 4);

  const staleCount = assessLedgerCoverage([
    ...mkDayUnits("2026-12-15", 42, 16903, 0),
    mkDay("2026-12-15", { unitsMerged: 0, locChanged: 0 }),
  ]);
  assert.equal(staleCount.hasUnitGap, true);
  assert.deepEqual(staleCount.gapDays[0].reasons, ["stale-day-count"]);

  const ignoredDeadFlags = assessLedgerCoverage([
    mkDay("2026-12-11", { unitsMerged: 0, locChanged: 0, extra: { unitsIncomplete: true, coverageGap: true } }),
  ]);
  assert.equal(ignoredDeadFlags.status, "complete");
  assert.equal(ignoredDeadFlags.hasUnitGap, false);
  assert.deepEqual(ignoredDeadFlags.gapDays, []);
});

test("usa-119: export JSON & markdown carry gap markers and guard savings + cohort comparisons on unit coverage gaps", async () => {
  const home = tmp("export-gap");
  clearUsageCache();
  // 20 units across Dec 13-15, with Dec 15 having a stale archived day count (0 vs 10 units) and Dec 13 locIncomplete.
  const units = [
    ...mkDayUnits("2026-12-13", 10, 2000, 2),
    ...mkDayUnits("2026-12-15", 10, 2000, 0),
  ];
  writeLedger(home, [
    ...units,
    mkDay("2026-12-13", { unitsMerged: 10, locChanged: 2000, costUsd: 50, extra: { locIncomplete: true, locIncompleteUnits: 2 } }),
    mkDay("2026-12-15", { unitsMerged: 0, locChanged: 0, costUsd: 50 }),
  ]);

  const noGit = () => "";
  const now = () => Date.parse("2026-12-16T12:00:00Z");
  const report = await getUsageExport({ home, since: "2026-12-13", until: "2026-12-15", now, git: noGit });

  assert.equal(report.ledgerCoverage.status, "incomplete");
  assert.equal(report.ledgerCoverage.hasGap, true);
  assert.equal(report.ledgerCoverage.hasUnitGap, true);
  assert.equal(report.ledgerCoverage.hasLocGap, true);
  assert.deepEqual(report.ledgerCoverage.gapDays.map((g) => g.day), ["2026-12-13", "2026-12-15"]);

  // Savings ratios suppressed on unit coverage gap.
  assert.equal(report.savings.coverageGap, true);
  assert.equal(report.savings.costPerMergedUnit, null);
  assert.equal(report.savings.costPer100Loc, null);
  assert.match(report.savings.ratioNote, /ledger unit coverage is incomplete on 2026-12-15/);

  // byDay carries coverageGap marker.
  const d15 = report.byDay.find((d) => d.day === "2026-12-15");
  assert.equal(d15.coverageGap, true);

  // Markdown export surfaces the Coverage gaps section.
  const md = usageToMarkdown(report);
  assert.match(md, /## Coverage gaps/);
  assert.match(md, /2026-12-13: loc-incomplete/);
  assert.match(md, /2026-12-15: stale-day-count/);

  // Cohort comparison is held when a unit gap overlaps the cohort date span.
  // Use a git stub that returns 1 merge commit so foldedUnits folds all 20 ledger units into merged.
  const sha = "a".repeat(40);
  const p1 = "b".repeat(40);
  const p2 = "c".repeat(40);
  const ct = Math.floor(Date.parse("2026-12-15T23:00:00Z") / 1000);
  const oneGit = (args) => {
    if (args[0] === "rev-parse") return sha;
    if (args.includes("--numstat")) return `${sha}\n50\t10\ta.mjs\n`;
    return `${sha}\u001f${p1} ${p2}\u001f${ct}\u001fMerge branch 'unit-extra' (@usage)\n`;
  };
  clearUsageCache();
  const u = getUsage({ home, now, git: oneGit, forExport: true });
  assert.equal(u.cohorts.recent.units, 10);
  assert.equal(u.cohorts.prior.units, 10);
  assert.equal(u.cohorts.comparisonHeld, true);
  assert.deepEqual(u.cohorts.gapDays, ["2026-12-15"]);
  for (const v of Object.values(u.cohorts.delta)) assert.equal(v, null, "held cohort deltas must be null");
  assert.match(usageToMarkdown(u), /comparison held: incomplete unit coverage on 2026-12-15/);
});

test("usa-119: weekly digest flags incomplete weeks and holds week-over-week deltas on unit coverage gaps", () => {
  const now = Date.parse("2026-12-21T13:00:00Z"); // W52; complete weeks: W48, W49, W50 (Dec 7-13), W51 (Dec 14-20)
  const makeWeekRows = ({ w50Stale = false, w51LocIncomplete = false } = {}) => [
    ...mkDayUnits("2026-11-25", 4, 800, 0),
    mkDay("2026-11-25", { unitsMerged: 4, locChanged: 800, costUsd: 8, totalTokens: 4000 }),
    ...mkDayUnits("2026-12-02", 4, 800, 0),
    mkDay("2026-12-02", { unitsMerged: 4, locChanged: 800, costUsd: 8, totalTokens: 4000 }),
    ...mkDayUnits("2026-12-13", 10, 2000, 0),
    mkDay("2026-12-13", { unitsMerged: w50Stale ? 4 : 10, locChanged: w50Stale ? 800 : 2000, costUsd: 20, totalTokens: 10000 }),
    ...mkDayUnits("2026-12-15", 10, 2000, w51LocIncomplete ? 3 : 0),
    mkDay("2026-12-15", { unitsMerged: 10, locChanged: 2000, costUsd: 20, totalTokens: 10000, extra: w51LocIncomplete ? { locIncomplete: true, locIncompleteUnits: 3 } : {} }),
  ];

  // Unrepaired W50 stale day count -> comparison held, deltas nulled, week marked (incomplete).
  const held = buildWeeklyDigest({ home: tmp("wk-held"), now, readLedger: () => makeWeekRows({ w50Stale: true }), readLimits: () => [], cards: [], researchDir: tmp("r1") });
  assert.equal(held.comparisonHeld, true);
  assert.equal(held.deltas.tokensPerUnit, null);
  assert.equal(held.deltas.costPerUnit, null);
  assert.equal(held.deltas.runsPerUnit, null);
  assert.equal(held.weeks[2].coverage.hasUnitGap, true);
  assert.match(held.md, /2026-W50 \(incomplete\)/);
  assert.match(held.md, /Last week vs prior: held \(incomplete unit coverage in 2026-W50\)/);

  // Repaired W50 + LOC-incomplete W51 -> unit counts are complete so WoW deltas compute, while W51 is marked (LOC incomplete).
  const locOnly = buildWeeklyDigest({ home: tmp("wk-loc"), now, readLedger: () => makeWeekRows({ w50Stale: false, w51LocIncomplete: true }), readLimits: () => [], cards: [], researchDir: tmp("r2") });
  assert.equal(locOnly.comparisonHeld, undefined);
  assert.equal(locOnly.deltas.costPerUnit, 0);
  assert.equal(locOnly.weeks[3].coverage.hasLocGap, true);
  assert.match(locOnly.md, /2026-W51 \(LOC incomplete\)/);
  assert.match(locOnly.md, /Coverage gaps: 2026-12-15 \(loc-incomplete\)/);
});

test("usa-119: buildLedgerSnapshot records locIncomplete and locIncompleteUnits on day rows only when incomplete", () => {
  const rows = [{ day: "2026-12-13", lane: "usage", provider: "claude", model: "claude-sonnet-5-5", turns: 2, costUsd: 1, inputTokens: 100, outputTokens: 20, agents: 1 }];
  const completeDay = buildLedgerSnapshot([{ sha: "1".repeat(40), mergedAt: "2026-12-13T10:00:00Z", locAdded: 10, locDeleted: 5 }], rows).find((r) => r.kind === "day");
  assert.equal(completeDay.locIncomplete, undefined);
  assert.equal(completeDay.locIncompleteUnits, undefined);

  const incompleteDay = buildLedgerSnapshot([{ sha: "2".repeat(40), mergedAt: "2026-12-13T10:00:00Z", locAdded: 0, locDeleted: 0, locIncomplete: true }], rows).find((r) => r.kind === "day");
  assert.equal(incompleteDay.locIncomplete, true);
  assert.equal(incompleteDay.locIncompleteUnits, 1);
});

test("idea-2645: syncUsageLedger recovers incomplete unit LOC on later complete numstat without double counting or clobbering cost", () => {
  const home = tmp("loc-recovery");
  const shaCosted = "1".repeat(40);
  const shaZero = "2".repeat(40);
  const shaExcluded = "3".repeat(40);
  const oldCosted = mkUnit("2026-12-13", 1, { sha: shaCosted, locAdded: 0, locDeleted: 0, locIncomplete: true, costUsd: 4.25 });
  const oldZero = mkUnit("2026-12-13", 2, { sha: shaZero, locAdded: 0, locDeleted: 0, locIncomplete: true, costUsd: 1.75 });
  const oldExcluded = mkUnit("2026-12-13", 3, { sha: shaExcluded, locAdded: 0, locDeleted: 0, locIncomplete: true, excluded: "back-merge", costUsd: 0.5 });
  const oldComplete = mkUnit("2026-12-13", 4, { locAdded: 80, locDeleted: 20, costUsd: 2.0 });
  const oldDay = mkDay("2026-12-13", {
    unitsMerged: 3,
    locChanged: 100,
    costUsd: 8.0,
    totalTokens: 3000,
    turns: 12,
    extra: { locIncomplete: true, locIncompleteUnits: 2 },
  });
  writeLedger(home, [oldCosted, oldZero, oldExcluded, oldComplete, oldDay]);
  const prefixBytes = fs.readFileSync(ledgerFile(home));
  const now = () => Date.parse("2026-12-14T12:00:00Z");

  // Later numstat succeeds: costed unit gets 40+10 LOC (different cost/tokens must NOT overwrite),
  // zero-line merge gets 0+0 complete LOC, excluded row must stay untouched.
  const snap = [
    mkUnit("2026-12-13", 1, { sha: shaCosted, locAdded: 40, locDeleted: 10, costUsd: 99.99 }),
    mkUnit("2026-12-13", 2, { sha: shaZero, locAdded: 0, locDeleted: 0, costUsd: 88.88 }),
    mkUnit("2026-12-13", 3, { sha: shaExcluded, locAdded: 500, locDeleted: 500, costUsd: 77.77 }),
  ];
  const appended = syncUsageLedger(home, snap, now);
  assert.equal(appended, 3, "appends repaired costed unit, repaired zero-line unit, and updated day row");

  const afterBytes = fs.readFileSync(ledgerFile(home));
  assert.ok(afterBytes.subarray(0, prefixBytes.length).equals(prefixBytes), "append-only prefix preserved");

  const eff = readUsageLedger(home);
  const units = eff.filter((r) => r.kind === "unit");
  assert.equal(units.length, 4, "no duplicate unit rows");

  const uCosted = units.find((u) => u.sha === shaCosted);
  assert.equal(uCosted.locAdded, 40);
  assert.equal(uCosted.locDeleted, 10);
  assert.equal(uCosted.locIncomplete, undefined);
  assert.equal(uCosted.costUsd, 4.25, "existing cost preserved on costed row");

  const uZero = units.find((u) => u.sha === shaZero);
  assert.equal(uZero.locAdded, 0);
  assert.equal(uZero.locDeleted, 0);
  assert.equal(uZero.locIncomplete, undefined);
  assert.equal(uZero.costUsd, 1.75, "existing cost preserved on zero-line row");

  const uExcl = units.find((u) => u.sha === shaExcluded);
  assert.equal(uExcl.excluded, "back-merge");
  assert.equal(uExcl.locIncomplete, true, "excluded row not rewritten");

  const d13 = eff.find((r) => r.kind === "day" && r.day === "2026-12-13");
  assert.equal(d13.unitsMerged, 3, "no double-counted units");
  assert.equal(d13.locChanged, 150, "100 existing + 50 recovered = 150");
  assert.equal(d13.locIncomplete, undefined, "day locIncomplete cleared once all units complete");
  assert.equal(d13.locIncompleteUnits, undefined);
  assert.equal(d13.costUsd, 8.0, "day cost preserved");

  // Repeat sync is a strict no-op.
  assert.equal(syncUsageLedger(home, snap, now), 0);

  // Pure zero-line recovery (eff.units === oldUnits && eff.loc === oldLoc) still clears day locIncomplete.
  const homeZero = tmp("loc-recovery-zero");
  const zSha = "4".repeat(40);
  writeLedger(homeZero, [
    mkUnit("2026-12-13", 1, { sha: zSha, locAdded: 0, locDeleted: 0, locIncomplete: true, costUsd: 2.5 }),
    mkDay("2026-12-13", { unitsMerged: 1, locChanged: 0, costUsd: 2.5, extra: { locIncomplete: true, locIncompleteUnits: 1 } }),
  ]);
  const zSnap = [mkUnit("2026-12-13", 1, { sha: zSha, locAdded: 0, locDeleted: 0, costUsd: 9.9 })];
  assert.equal(syncUsageLedger(homeZero, zSnap, now), 2);
  const zEff = readUsageLedger(homeZero);
  assert.equal(zEff.find((r) => r.kind === "unit").locIncomplete, undefined);
  assert.equal(zEff.find((r) => r.kind === "unit").costUsd, 2.5);
  assert.equal(zEff.find((r) => r.kind === "day").locIncomplete, undefined);
  assert.equal(zEff.find((r) => r.kind === "day").locIncompleteUnits, undefined);
  assert.equal(syncUsageLedger(homeZero, zSnap, now), 0);
});

test("L1: syncUsageLedger keeps complete LOC counts when a costed or named snapshot row has incomplete LOC", () => {
  const home = tmp("loc-keep-complete");
  const shaCost = "a".repeat(40);
  const shaNamed = "b".repeat(40);
  writeLedger(home, [
    mkUnit("2026-12-13", 1, { sha: shaCost, locAdded: 40, locDeleted: 10, costUsd: 0 }),
    { ...mkUnit("2026-12-13", 2, { sha: shaNamed, locAdded: 12, locDeleted: 8, costUsd: 0 }), unit: null },
  ]);
  const now = () => Date.parse("2026-12-14T12:00:00Z");
  const snap = [
    mkUnit("2026-12-13", 1, { sha: shaCost, locAdded: 0, locDeleted: 0, locIncomplete: true, costUsd: 3.5 }),
    mkUnit("2026-12-13", 2, { sha: shaNamed, locAdded: 0, locDeleted: 0, locIncomplete: true, costUsd: 0 }),
  ];
  assert.equal(syncUsageLedger(home, snap, now), 2);
  const eff = readUsageLedger(home).filter((r) => r.kind === "unit");
  const uCost = eff.find((u) => u.sha === shaCost);
  assert.equal(uCost.costUsd, 3.5, "takes new cost");
  assert.equal(uCost.locAdded, 40, "keeps old complete locAdded");
  assert.equal(uCost.locDeleted, 10, "keeps old complete locDeleted");
  assert.equal(uCost.filesChanged, 2, "keeps old filesChanged");
  assert.equal(uCost.locIncomplete, undefined, "does not become locIncomplete");
  const uNamed = eff.find((u) => u.sha === shaNamed);
  assert.equal(uNamed.unit, "unit-2026-12-13-2", "takes new unit name");
  assert.equal(uNamed.locAdded, 12, "keeps old complete locAdded on unit backfill");
  assert.equal(uNamed.locDeleted, 8, "keeps old complete locDeleted on unit backfill");
  assert.equal(uNamed.locIncomplete, undefined);
});

test("idea-3531 L4: buildCohorts holds comparison when a gap overlaps the cohort span outside [since, until]", () => {
  const home = tmp("cohort-out-of-window");
  const units = [
    ...mkDayUnits("2026-12-13", 10, 2000, 0),
    ...mkDayUnits("2026-12-16", 10, 2000, 0),
  ];
  // Window covers only Dec 16 (clean), but cohorts span all history (including Dec 13's stale-day-count gap).
  writeLedger(home, [
    ...units,
    mkDay("2026-12-13", { unitsMerged: 0, locChanged: 0, costUsd: 50 }),
    mkDay("2026-12-16", { unitsMerged: 11, locChanged: 2060, costUsd: 50 }),
  ]);
  const sha = "a".repeat(40);
  const p1 = "b".repeat(40);
  const p2 = "c".repeat(40);
  const ct = Math.floor(Date.parse("2026-12-16T23:00:00Z") / 1000);
  const oneGit = (args) => {
    if (args[0] === "rev-parse") return sha;
    if (args.includes("--numstat")) return `${sha}\n50\t10\ta.mjs\n`;
    return `${sha}\u001f${p1} ${p2}\u001f${ct}\u001fMerge branch 'unit-extra' (@usage)\n`;
  };
  clearUsageCache();
  // Window covers only Dec 16 (clean), but cohorts span all history (including Dec 13's stale-day-count gap).
  const u = getUsage({ home, since: "2026-12-16", until: "2026-12-16", now: () => Date.parse("2026-12-17T12:00:00Z"), git: oneGit, forExport: true });
  assert.equal(u.ledgerCoverage.hasUnitGap, false, "scoped ledgerCoverage stays clean for Dec 16");
  assert.equal(u.cohorts.comparisonHeld, true, "cohort comparison must hold on out-of-window Dec 13 gap");
  assert.deepEqual(u.cohorts.gapDays, ["2026-12-13"]);
  for (const v of Object.values(u.cohorts.delta)) assert.equal(v, null);
});
