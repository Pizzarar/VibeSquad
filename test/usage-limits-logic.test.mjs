import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { buildLimitEntries, finishedFeatureCosts, limitsToolbarNote, mergedFeatureName, resetText, shiftWorkDraft, summarizeLimits } from "../src/usageLimitsLogic.ts";
import { isBuilderName } from "../src/builderNames.ts";
import { providerBoxes } from "../src/usageHelpers.ts";

const NOW = Date.parse("2026-12-24T02:50:00Z"); // 9:50 PM ET
const at = "2026-12-24T02:44:00Z";
const lim = (provider, window, usedPct, resetsAt, extra = {}) => ({ provider, window, usedPct, resetsAt, checkedAt: at, ...extra });
const row = (id, label, limits, extra = {}) => ({
  id, label, status: "ok", statusDetail: "", limits, credits: [], subCaps: [], agents: { live: 0, byRole: {} },
  spendTodayUsd: 0, spend7dUsd: 0, spendUsd: 0, costPerUnit: null, firstTryPassRate: null, ...extra,
});
const claude = row("claude", "Claude", [lim("claude", "weekly", 31, "2026-12-24T07:00:00Z")]);
const codex = row("codex", "Codex", [lim("codex", "weekly", 97, "2026-12-26T21:56:00Z")]);
const goLimits = [
  lim("opencode-go", "5h", 0, "2026-12-24T07:31:00Z", { pool: "opencode-go" }),
  lim("opencode-go", "monthly", 97, "2027-01-15T02:37:00Z", { pool: "opencode-go" }),
  lim("opencode-go", "weekly", 100, "2026-12-28T00:00:00Z", { pool: "opencode-go" }),
];
const credit = { provider: "deepseek", balance: -0.06, currency: "USD", checkedAt: at, status: "ok", capped: true };
const opencode = row("opencode", "OpenCode", goLimits, {
  status: "capped", statusDetail: "cli cap", credits: [credit],
  subAccounts: [
    { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "capped", limits: [], credits: [credit], spendTodayUsd: 0, spend7dUsd: 0 },
    { id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "capped", limits: goLimits, credits: [], spendTodayUsd: 0, spend7dUsd: 0 },
  ],
});
const entriesFor = (...rows) => buildLimitEntries(providerBoxes(rows, NOW), NOW);

test("a used-up plan is one row: its other windows never read as room", () => {
  const entries = entriesFor(claude, codex, opencode);
  const go = entries.filter((e) => e.providerLabel === "OpenCode Go");
  assert.equal(go.length, 1);
  assert.equal(go[0].windowLabel, "weekly");
  assert.equal(go[0].capped, true);
  assert.match(go[0].blockedNote, /monthly 3% left, 5-hour 100% left/);
  const balance = entries.find((e) => e.credit);
  assert.equal(balance.providerLabel, "DeepSeek API");
  assert.equal(balance.leftText, "used up");
  assert.match(balance.resetText, /top-up/);
});

test("when two windows are used up, the one that resets last is what holds the plan", () => {
  const both = row("p", "Plan", [lim("p", "5h", 100, "2026-12-24T04:00:00Z"), lim("p", "weekly", 100, "2026-12-27T04:00:00Z")]);
  assert.deepEqual(entriesFor(both).map((e) => e.windowLabel), ["weekly"]);
});

test("the headline names what runs out first, what is used up, and what to use before it resets", () => {
  const entries = entriesFor(claude, codex, opencode);
  const s = summarizeLimits(entries, NOW);
  assert.equal(s.headline, "Codex runs out first");
  assert.match(s.detail, /The weekly limit has 3% left\. Resets Sat 4:56 PM ET\. Used up: OpenCode Go \(back Sun 7:00 PM ET\)\./);
  assert.equal(s.tip, "Use Claude now: 69% left, and it resets in 4h 10m (2:00 AM ET).");
  assert.match(shiftWorkDraft(s, entries), /Codex weekly: 3% left.*Used up: OpenCode Go, DeepSeek API\. Use Claude now/);
});

test("pace beats percent: a plan projected to run out before its reset leads", () => {
  const fast = row("fast", "Fast", [lim("fast", "weekly", 50, "2026-12-28T00:00:00Z", { burnPctPerHour: 5, etaToCap: "2026-12-24T12:50:00Z" })]);
  const s = summarizeLimits(entriesFor(claude, codex, fast), NOW);
  assert.equal(s.headline, "Fast runs out first");
  assert.match(s.detail, /At this pace the weekly limit is gone Thu 7:50 AM ET\./);
});

test("nothing tight, everything used up, and no reading each say so", () => {
  const ok = summarizeLimits(entriesFor(claude), NOW);
  assert.deepEqual([ok.headline, ok.tone], ["Plenty left", "ok"]);
  const out = summarizeLimits(entriesFor(row("p", "Plan", [lim("p", "weekly", 100, "2026-12-27T04:00:00Z")])), NOW);
  assert.equal(out.headline, "Plan is used up");
  const none = summarizeLimits(entriesFor(row("p", "Plan", [])), NOW);
  assert.deepEqual([none.headline, none.about, none.tip], ["No fresh limit data yet", null, ""]);
  assert.match(shiftWorkDraft(none, []), /no fresh reading/);
});

test("reset text: Eastern time, a passed reset is not shown as upcoming", () => {
  assert.equal(resetText(Date.parse("2026-12-24T07:00:00Z"), NOW), "Resets in 4h 10m (2:00 AM ET)");
  assert.equal(resetText(Date.parse("2027-01-15T02:37:00Z"), NOW), "Resets Jan 14, 9:37 PM ET");
  assert.match(resetText(NOW - 1000, NOW), /^Has reset/);
  assert.equal(resetText(null, NOW), "Reset time not reported");
});

test("finished feature costs: one project, dated, bad rows skipped, null when nothing was recorded", () => {
  const day = 86400_000;
  const units = [
    { squad: "vibesquad", unit: "a-1", subject: "Merge a-1: align dated savings (@usa idea-1, Tier A PASS)", costUsd: 1.5, mergedAtMs: NOW - day },
    { squad: "VibeSquad", unit: "a-2", subject: "Merge a-2: align dated savings (@usa idea-1)", costUsd: 0.5, mergedAtMs: NOW - 2 * day },
    { squad: "vibesquad", unit: "a-2", subject: "", costUsd: 0.5, mergedAtMs: NOW - 2 * day },
    { squad: "vibesquad", unit: "home-page-tabs", subject: "", costUsd: 3, mergedAtMs: NOW - 20 * day },
    { squad: "vibesquad", unit: "b", costUsd: null, mergedAtMs: NOW }, { squad: "other", unit: "c", costUsd: 9, mergedAtMs: NOW }, null,
  ];
  const all = finishedFeatureCosts(units, "vibesquad");
  assert.deepEqual(all.rows.map((r) => [r.label, r.usd]), [["Home page tabs", 3], ["Align dated savings", 2]]);
  assert.equal(finishedFeatureCosts(units, "vibesquad", NOW - 7 * day).totalUsd, 2);
  assert.equal(finishedFeatureCosts(units, "nobody"), null);
  assert.equal(finishedFeatureCosts(undefined, "vibesquad"), null);
  assert.equal(mergedFeatureName("Merge branch 'unit-x': wire the relay (@and)", "unit-x"), "Wire the relay");
  assert.equal(mergedFeatureName("", "unit-click-audit"), "Click audit");
  assert.equal(mergedFeatureName("odd subject", "rn-123"), "Unnamed work");
});

test("finished costs: unnamed merges count once per commit, a named unit's repeated cost still counts once", () => {
  const u = (sha, unit, subject, mergedAtMs = 5) => ({ squad: "p", sha, unit, subject, costUsd: 4, mergedAtMs });
  const total = (...units) => finishedFeatureCosts(units, "p").totalUsd;
  assert.equal(total(u("aa", null, "Tray icon"), u("bb", null, "Home page")), 8, "two commits without a unit name");
  assert.equal(total(u("aa", null, "Tray icon"), u("aa", null, "Tray icon")), 4, "the same commit listed twice");
  assert.equal(total(u("aa", "tabs", "", 5), u("bb", "tabs", "", 6)), 4, "one unit merged in two steps, each with the whole cost");
  assert.equal(total(u("aa", "tabs", ""), u("aa", null, "Tabs")), 4, "one commit, named in one listing only");
  assert.equal(total(u(undefined, null, "Tray icon"), u(undefined, "", "Home page", 6)), 8, "no commit and no name: told apart by subject and time");
  assert.equal(total(u(undefined, null, "Tray icon"), u(undefined, null, "Tray icon")), 4, "no commit, same record twice");
});

test("names only the builders know are counted in the total, not listed", () => {
  for (const n of ["X1b CLI + MCP resolve the caller", "Mod p2 router", "W2-3 revert-all drill", "Tier A writer guard", "Unnamed work", "Storybook V3 B4+B5", "CommandPalette asks"]) assert.equal(isBuilderName(n), true, n);
  for (const n of ["One-tap answers with Undo", "Story in order, edit text on the map", "Start VibeSquad from the tray", "Finished feature number 12", "Home agrees with the Timeline and everything opens"]) assert.equal(isBuilderName(n), false, n);
  const unit = (n, text, costUsd) => ({ squad: "p", unit: `u-${n}`, subject: `Merge u-${n}: ${text} (@x)`, costUsd, mergedAtMs: 1000 + n });
  const c = finishedFeatureCosts([unit(1, "one-tap answers with Undo", 2), unit(2, "verdict gate fix", 5)], "p");
  assert.deepEqual(c.rows.map((r) => r.label), ["One-tap answers with Undo"]);
  assert.equal(c.totalUsd, 7);
  assert.equal(c.behindUsd, 5);
  assert.equal(c.behindCount, 1);
  const only = finishedFeatureCosts([unit(2, "verdict gate fix", 5)], "p");
  assert.deepEqual([only.rows.length, only.totalUsd], [0, 5]);
});

test("old weekly reading is shown in amber below when the same provider has a fresh 5-hour reading", () => {
  const old = new Date(NOW - 7 * 3600_000).toISOString();
  const pastReset = new Date(NOW - 3600_000).toISOString();
  const mixed = row("claude", "Claude", [
    lim("claude", "5h", 40, "2026-12-24T05:50:00Z"),
    lim("claude", "weekly", 82, pastReset, { checkedAt: old }),
  ]);
  const codexFresh = row("codex", "Codex", [
    lim("codex", "5h", 25, "2026-12-24T06:50:00Z"),
  ]);
  const entries = entriesFor(mixed, codexFresh);
  assert.equal(entries.length, 3);
  assert.deepEqual(
    entries.map((e) => ({ p: e.providerId, w: e.windowLabel, fresh: e.hasFreshData, stale: !!e.staleReading, tone: e.tone })),
    [
      { p: "claude", w: "5-hour", fresh: true, stale: false, tone: "ok" },
      { p: "codex", w: "5-hour", fresh: true, stale: false, tone: "ok" },
      { p: "claude", w: "weekly", fresh: false, stale: true, tone: "warn" },
    ],
  );
  assert.equal(entries[2].leftPct, 18);
  assert.equal(entries[2].leftText, "18% left");
  assert.equal(entries[2].note, "Last known · read 7h ago");
  // Stale reading never drives the headline or tip.
  const s = summarizeLimits(entries, NOW);
  assert.equal(s.headline, "Plenty left");
  assert.equal(s.tone, "ok");
});

test("old weekly reading stays visible in amber when the same provider has a capped fresh 5-hour reading", () => {
  const mixed = row("claude", "Claude", [
    lim("claude", "5h", 100, "2026-12-24T05:50:00Z"),
    lim("claude", "weekly", 60, "2026-12-27T00:00:00Z", { checkedAt: null }),
  ]);
  const entries = entriesFor(mixed);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].windowLabel, "5-hour");
  assert.equal(entries[0].capped, true);
  assert.equal(entries[0].hasFreshData, true);
  assert.equal(entries[1].windowLabel, "weekly");
  assert.equal(entries[1].staleReading, true);
  assert.equal(entries[1].tone, "warn");
  assert.equal(entries[1].note, "Last known · age unknown");
  assert.equal(summarizeLimits(entries, NOW).headline, "Claude is used up");
});

test("old limit stays visible below a fresh prepaid credit bar", () => {
  const creditOnly = { provider: "deepseek", balance: 12.5, currency: "USD", checkedAt: at, status: "ok", capped: false };
  const p = row("opencode", "OpenCode", [lim("opencode", "weekly", 70, "2026-12-20T00:00:00Z", { checkedAt: null })], {
    credits: [creditOnly],
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", limits: [], credits: [creditOnly], spendTodayUsd: 0, spend7dUsd: 0 },
    ],
  });
  const entries = entriesFor(p);
  assert.deepEqual(
    entries.map((e) => ({ credit: e.credit, stale: !!e.staleReading, tone: e.tone })),
    [
      { credit: true, stale: false, tone: "ok" },
      { credit: false, stale: true, tone: "warn" },
    ],
  );
});

test("limitsToolbarNote names old row(s) when fresh rows are also present", () => {
  const old = new Date(NOW - 7 * 3600_000).toISOString();
  const c5 = row("claude", "Claude", [
    lim("claude", "5h", 40, "2026-12-24T05:50:00Z"),
    lim("claude", "weekly", 82, "2026-12-20T00:00:00Z", { checkedAt: null }),
  ]);
  const x5 = row("codex", "Codex", [lim("codex", "5h", 25, "2026-12-24T06:50:00Z")]);
  assert.equal(limitsToolbarNote(entriesFor(c5, x5), NOW), "Old: Claude weekly (age unknown)");

  const c5Aged = row("claude", "Claude", [
    lim("claude", "5h", 40, "2026-12-24T05:50:00Z"),
    lim("claude", "weekly", 82, "2026-12-20T00:00:00Z", { checkedAt: old }),
  ]);
  assert.equal(limitsToolbarNote(entriesFor(c5Aged, x5), NOW), "Old: Claude weekly (7h ago)");

  // Two old rows + one fresh row
  const twoUnknown = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 40, "2026-12-24T05:50:00Z"), lim("claude", "weekly", 82, null, { checkedAt: null })]),
    row("codex", "Codex", [lim("codex", "5h", 25, null, { checkedAt: null })]),
  );
  assert.equal(limitsToolbarNote(twoUnknown, NOW), "Old: Claude weekly, Codex 5-hour (age unknown)");

  const twoMixedAge = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 40, "2026-12-24T05:50:00Z"), lim("claude", "weekly", 82, null, { checkedAt: null })]),
    row("codex", "Codex", [lim("codex", "5h", 25, null, { checkedAt: old })]),
  );
  assert.equal(limitsToolbarNote(twoMixedAge, NOW), "Old: Claude weekly, Codex 5-hour (1 age unknown)");

  const twoKnownAge = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 40, "2026-12-24T05:50:00Z"), lim("claude", "weekly", 82, null, { checkedAt: old })]),
    row("codex", "Codex", [lim("codex", "5h", 25, null, { checkedAt: old })]),
  );
  assert.equal(limitsToolbarNote(twoKnownAge, NOW), "Old: Claude weekly, Codex 5-hour");

  // Four old rows + one fresh row -> compact "+2 more"
  const fourOld = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 40, "2026-12-24T05:50:00Z"), lim("claude", "weekly", 82, null, { checkedAt: old })]),
    row("codex", "Codex", [lim("codex", "5h", 25, null, { checkedAt: old })]),
    row("gemini", "Gemini", [lim("gemini", "5h", 20, null, { checkedAt: old })]),
    row("grok", "Grok", [lim("grok", "5h", 15, null, { checkedAt: old })]),
  );
  assert.equal(limitsToolbarNote(fourOld, NOW), "Old: Claude weekly, Codex 5-hour +2 more");

  // All stale with unknown age keeps "Last known, age unknown"
  const allUnknown = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 50, null, { checkedAt: null }), lim("claude", "weekly", 82, null, { checkedAt: null })]),
  );
  assert.equal(limitsToolbarNote(allUnknown, NOW), "Last known, age unknown");

  // Single stale row with known age names the row
  const oneAged = entriesFor(row("claude", "Claude", [lim("claude", "weekly", 82, null, { checkedAt: old })]));
  assert.equal(limitsToolbarNote(oneAged, NOW), "Old: Claude weekly (7h ago)");

  // All stale with mix of known and unknown ages
  const allStaleMixed = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 50, null, { checkedAt: old }), lim("claude", "weekly", 82, null, { checkedAt: null })]),
  );
  assert.equal(limitsToolbarNote(allStaleMixed, NOW), "Last known readings (2 old, 1 age unknown)");

  // All stale with known ages
  const allStaleKnown = entriesFor(
    row("claude", "Claude", [lim("claude", "5h", 50, null, { checkedAt: old }), lim("claude", "weekly", 82, null, { checkedAt: old })]),
  );
  assert.equal(limitsToolbarNote(allStaleKnown, NOW), "Last known readings (2 old)");

  // Refresh error, noData, and all-fresh precedence
  assert.equal(limitsToolbarNote(entriesFor(c5, x5), NOW, "network down"), "Could not refresh, showing the last reading");
  assert.equal(limitsToolbarNote(entriesFor(row("p", "Plan", [])), NOW), "1 lacks limit data");
  assert.equal(limitsToolbarNote(entriesFor(claude, codex), NOW), "As of 9:50 PM ET");
});
