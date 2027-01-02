import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  buildFloorUsageStripModel,
  formatNarrowSummary,
  parseFloorUsageMode,
  parseFloorUsageOpen,
  serializeFloorUsageOpen,
} from "../src/floorUsageStripLogic.ts";
import {
  readScopedUsage,
  usageStateOnError,
  usageStateOnReview,
  usageStateOnSuccess,
} from "../src/usageHelpers.ts";

const NOW = Date.parse("2026-12-24T02:50:00Z"); // 9:50 PM ET
const FRESH_AT = "2026-12-24T02:44:00Z";
const STALE_AT = "2026-12-23T18:50:00Z"; // 8h ago

const lim = (provider, window, usedPct, resetsAt, extra = {}) => ({
  provider,
  window,
  usedPct,
  resetsAt,
  checkedAt: FRESH_AT,
  ...extra,
});

const prov = (id, label, limits, extra = {}) => ({
  id,
  label,
  status: "ok",
  statusDetail: "",
  limits,
  credits: [],
  subCaps: [],
  agents: { live: 0, byRole: {} },
  spendTodayUsd: 0,
  spend7dUsd: 0,
  spendUsd: 0,
  costPerUnit: null,
  firstTryPassRate: null,
  ...extra,
});

test("maps fresh multi-window provider boxes into sorted compact bars and ET table rows", () => {
  const claude = prov(
    "claude",
    "Claude",
    [
      lim("claude", "5h", 31, "2026-12-24T07:00:00Z"), // 2:00 AM ET (69% left, ok)
      lim("claude", "weekly", 62, "2026-12-26T21:56:00Z"), // Sat 4:56 PM ET (38% left, warn)
    ],
    { spendTodayUsd: 1.25, spend7dUsd: 9.5, tokensToday: 420_000, tokens7d: 3_100_000 },
  );
  const codex = prov(
    "codex",
    "Codex",
    [lim("codex", "5h", 92, "2026-12-24T05:30:00Z")], // 12:30 AM ET (8% left, low)
    { spendTodayUsd: 0.75, spend7dUsd: 4.5, tokensToday: 80_000, tokens7d: 900_000 },
  );
  const disabled = prov("offprov", "OffProv", [lim("offprov", "5h", 99, "2026-12-24T04:00:00Z")], {
    status: "off",
    spendTodayUsd: 50,
    spend7dUsd: 100,
  });

  const model = buildFloorUsageStripModel({ providers: [claude, codex, disabled] }, NOW);

  assert.equal(model.state, "ready");
  assert.equal(model.freshCount, 3);
  assert.equal(model.staleCount, 0);
  assert.equal(model.cappedCount, 0);
  assert.equal(model.asOfText, "As of 9:50 PM ET");

  // Tightest / highest-usage window leads.
  assert.deepEqual(
    model.rows.map((r) => [r.fullLabel, r.usedPct, r.tone, r.statusLabel]),
    [
      ["Codex · 5-hour", 92, "low", "tight"],
      ["Claude · weekly", 62, "warn", "tight"],
      ["Claude · 5-hour", 31, "ok", "ok"],
    ],
  );

  assert.equal(model.rows[0].compactLabel, "Codex · 5h");
  assert.equal(model.rows[0].compactPctLabel, "92% used");
  assert.equal(model.rows[0].detailPctLabel, "92% used · 8% left");
  assert.equal(model.rows[0].shortResetEt, "12:30 AM ET");
  assert.equal(model.rows[0].resetText, "Resets in 2h 40m (12:30 AM ET)");

  assert.equal(model.rows[1].compactLabel, "Claude · wk");
  assert.equal(model.rows[1].shortResetEt, "Sat 4:56 PM ET");
  assert.equal(model.rows[2].compactLabel, "Claude · 5h");
  assert.equal(model.rows[2].shortResetEt, "2:00 AM ET");

  assert.deepEqual(model.summaryPill, { text: "Codex 92% used", tone: "low" });
  // Disabled provider spend is excluded from active spend totals.
  assert.equal(model.spendSummary.todayUsd, 2);
  assert.equal(model.spendSummary.weekUsd, 14);
  assert.equal(model.spendSummary.todayText, "$2.00 · 500.0k tok");
  assert.equal(model.spendSummary.weekText, "$14.00 · 4.0M tok");
});

test("capped multi-window plan collapses to one row with blocked sibling note and leads summary", () => {
  const goLimits = [
    lim("opencode-go", "5h", 0, "2026-12-24T07:31:00Z", { pool: "opencode-go" }),
    lim("opencode-go", "weekly", 100, "2026-12-28T00:00:00Z", { pool: "opencode-go" }),
  ];
  const credit = { provider: "deepseek", balance: -0.06, currency: "USD", checkedAt: FRESH_AT, status: "ok", capped: true };
  const opencode = prov("opencode", "OpenCode", goLimits, {
    status: "capped",
    statusDetail: "cli cap",
    credits: [credit],
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "capped", limits: [], credits: [credit], spendTodayUsd: 0, spend7dUsd: 0 },
      { id: "opencode-go", prefix: "opencode-go/", label: "OpenCode Go", billing: "plan", status: "capped", limits: goLimits, credits: [], spendTodayUsd: 0, spend7dUsd: 0 },
    ],
  });
  const ok = prov("claude", "Claude", [lim("claude", "5h", 20, "2026-12-24T07:00:00Z")]);

  const model = buildFloorUsageStripModel({ providers: [ok, opencode] }, NOW);
  assert.equal(model.cappedCount, 2); // OpenCode Go + DeepSeek API credit
  assert.equal(model.rows[0].providerLabel, "OpenCode Go");
  assert.equal(model.rows[0].capped, true);
  assert.equal(model.rows[0].fillPct, 100);
  assert.equal(model.rows[0].compactPctLabel, "capped");
  assert.equal(model.rows[0].detailPctLabel, "capped · 0% left");
  assert.equal(model.rows[0].statusLabel, "capped");
  assert.match(model.rows[0].note, /5-hour 100% left/);

  const bal = model.rows.find((r) => r.credit);
  assert.equal(bal.providerLabel, "DeepSeek API");
  assert.equal(bal.compactPctLabel, "used up");
  assert.equal(bal.shortResetEt, "Top-up");
  assert.equal(bal.fillPct, 100);

  assert.deepEqual(model.summaryPill, { text: "2 capped", tone: "low" });
});

test("handles stale readings, no-data providers, and passed resets gracefully", () => {
  const stale = prov("gemini", "Gemini", [
    lim("gemini", "5h", 48, "2026-12-24T01:00:00Z", { checkedAt: STALE_AT }),
  ]);
  const nodata = prov("mystery", "Mystery", []);

  const model = buildFloorUsageStripModel({ providers: [nodata, stale] }, NOW);
  assert.equal(model.state, "ready");
  assert.equal(model.freshCount, 0);
  assert.equal(model.staleCount, 1);

  assert.equal(model.rows[0].providerLabel, "Gemini");
  assert.equal(model.rows[0].staleReading, true);
  assert.equal(model.rows[0].tone, "warn");
  assert.equal(model.rows[0].shortResetEt, "stale");
  assert.equal(model.rows[0].statusLabel, "stale · 8h ago");
  assert.match(model.rows[0].resetText, /^Has reset/);

  assert.equal(model.rows[1].providerLabel, "Mystery");
  assert.equal(model.rows[1].hasFreshData, false);
  assert.equal(model.rows[1].usedPct, null);
  assert.equal(model.rows[1].fillPct, 0);
  assert.equal(model.rows[1].compactPctLabel, "—");
  assert.equal(model.rows[1].statusLabel, "no data");
  assert.equal(model.rows[1].shortResetEt, "—");

  assert.deepEqual(model.summaryPill, { text: "1 stale", tone: "warn" });
  assert.equal(model.spendSummary, null);
});

test("handles loading, error, empty, and refreshError with cached data", () => {
  const loading = buildFloorUsageStripModel(null, NOW);
  assert.equal(loading.state, "loading");
  assert.equal(loading.rows.length, 0);
  assert.equal(loading.narrowSummary, "Loading usage…");

  const errored = buildFloorUsageStripModel(null, NOW, { error: "network down" });
  assert.equal(errored.state, "error");
  assert.equal(errored.refreshError, "network down");
  assert.equal(errored.narrowSummary, "Usage unavailable");

  const empty = buildFloorUsageStripModel({ providers: [] }, NOW);
  assert.equal(empty.state, "empty");
  assert.equal(empty.summaryPill, null);
  assert.equal(empty.spendSummary, null);

  const cached = buildFloorUsageStripModel(
    { providers: [prov("claude", "Claude", [lim("claude", "5h", 40, "2026-12-24T07:00:00Z")])] },
    NOW,
    { error: "timeout" },
  );
  assert.equal(cached.state, "ready");
  assert.equal(cached.refreshError, "timeout");
  assert.equal(cached.rows.length, 1);
  assert.equal(cached.summaryPill.text, "Claude 40% used");
});

test("caps compactRows and formats narrowSummary and persistence helpers", () => {
  const rows = Array.from({ length: 6 }, (_, i) =>
    prov(`p${i}`, `P${i}`, [lim(`p${i}`, "5h", 80 - i * 10, "2026-12-24T07:00:00Z")]),
  );
  const model = buildFloorUsageStripModel({ providers: rows }, NOW, { maxCompactMeters: 4 });
  assert.equal(model.compactRows.length, 4);
  assert.equal(model.hiddenCompactCount, 2);
  assert.equal(model.narrowSummary, "P0 80% used · P1 70% used +4");
  assert.equal(formatNarrowSummary([]), "No usage data");

  assert.equal(parseFloorUsageMode(null), "compact");
  assert.equal(parseFloorUsageMode("weird"), "compact");
  assert.equal(parseFloorUsageMode("table"), "table");

  assert.equal(parseFloorUsageOpen(null), true);
  assert.equal(parseFloorUsageOpen("1"), true);
  assert.equal(parseFloorUsageOpen("0"), false);
  assert.equal(parseFloorUsageOpen("false"), false);
  assert.equal(serializeFloorUsageOpen(true), "1");
  assert.equal(serializeFloorUsageOpen(false), "0");
});

test("H1: failed DeepSeek balance check never reports capped, used up, or a full bar", () => {
  const failedCredit = { provider: "deepseek", balance: null, currency: null, checkedAt: FRESH_AT, status: "error" };
  const opencode = prov("opencode", "OpenCode", [], {
    credits: [failedCredit],
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", limits: [], credits: [failedCredit], spendTodayUsd: 0, spend7dUsd: 0 },
    ],
  });
  const model = buildFloorUsageStripModel({ providers: [opencode], creditThresholdUsd: 10 }, NOW);
  assert.equal(model.cappedCount, 0);
  assert.equal(model.rows.length, 1);
  const row = model.rows[0];
  assert.equal(row.credit, true);
  assert.equal(row.capped, false);
  assert.equal(row.hasFreshData, false);
  assert.equal(row.fillPct, 0);
  assert.equal(row.compactPctLabel, "—");
  assert.equal(row.detailPctLabel, "balance check failed");
  assert.equal(row.shortResetEt, "—");
  assert.equal(row.statusLabel, "no data");
  assert.equal(row.tone, "none");
  assert.notEqual(model.summaryPill?.text, "DeepSeek API capped");
});

test("H1: confirmed positive balance with $0 threshold displays available credit instead of capped/used up", () => {
  const credit = { provider: "deepseek", balance: 25, currency: "USD", checkedAt: FRESH_AT, status: "ok", capped: false };
  const opencode = prov("opencode", "OpenCode", [], {
    credits: [credit],
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", status: "ok", limits: [], credits: [credit], spendTodayUsd: 0, spend7dUsd: 0 },
    ],
  });
  const model = buildFloorUsageStripModel({ providers: [opencode], creditThresholdUsd: 0 }, NOW);
  assert.equal(model.cappedCount, 0);
  assert.equal(model.rows.length, 1);
  const row = model.rows[0];
  assert.equal(row.credit, true);
  assert.equal(row.capped, false);
  assert.equal(row.hasFreshData, true);
  assert.equal(row.fillPct, 0);
  assert.equal(row.compactPctLabel, "$25.00 left");
  assert.equal(row.detailPctLabel, "$25.00 left");
  assert.equal(row.shortResetEt, "No reset");
  assert.equal(row.statusLabel, "ok");
  assert.equal(row.tone, "ok");
  assert.deepEqual(model.summaryPill, { text: "DeepSeek API $25.00 left", tone: "ok" });
});

test("M1: cached Claude 5-hour 100% reading with passed reset does not cap or collapse fresh weekly reading", () => {
  const claude = prov("claude", "Claude", [
    lim("claude", "5h", 100, "2026-12-24T02:40:00Z", { checkedAt: "2026-12-24T01:50:00Z" }), // reset 10m ago, read 1h ago
    lim("claude", "weekly", 24, "2026-12-28T02:50:00Z", { checkedAt: "2026-12-24T01:50:00Z" }), // 76% left, fresh
  ]);
  const model = buildFloorUsageStripModel({ providers: [claude] }, NOW);
  assert.equal(model.cappedCount, 0);
  assert.equal(model.freshCount, 1);
  assert.equal(model.staleCount, 1);
  assert.deepEqual(model.summaryPill, { text: "Claude 24% used", tone: "ok" });

  const weekly = model.rows.find((r) => r.windowLabel === "weekly");
  const fiveHour = model.rows.find((r) => r.windowLabel === "5-hour");
  assert.ok(weekly);
  assert.ok(fiveHour);
  assert.equal(weekly.hasFreshData, true);
  assert.equal(weekly.capped, false);
  assert.equal(weekly.usedPct, 24);
  assert.equal(weekly.leftPct, 76);
  assert.equal(weekly.detailPctLabel, "24% used · 76% left");
  assert.equal(weekly.note, "");

  assert.equal(fiveHour.hasFreshData, false);
  assert.equal(fiveHour.staleReading, true);
  assert.equal(fiveHour.capped, false);
  assert.equal(fiveHour.shortResetEt, "stale");
  assert.equal(fiveHour.statusLabel, "stale · 1h ago");
  assert.match(fiveHour.resetText, /^Has reset/);
});

test("M2: squad-scoped usage state clears previous squad data and errors on switch and failed fetch", () => {
  const alphaData = { providers: [prov("claude", "Claude", [], { spendTodayUsd: 42 })] };
  const sAlpha = usageStateOnSuccess("alpha", alphaData);
  assert.deepEqual(readScopedUsage(sAlpha, "alpha"), { data: alphaData, error: null });

  // Switching to beta immediately hides alpha's cached data and errors before beta resolves.
  assert.deepEqual(readScopedUsage(sAlpha, "beta"), { data: null, error: null });

  // If beta fails after switching, alpha's spend must not leak into beta.
  const sBetaErr = usageStateOnError(sAlpha, "beta", "502 bad gateway");
  assert.deepEqual(readScopedUsage(sBetaErr, "beta"), { data: null, error: "502 bad gateway" });

  // Same-squad refresh error retains that squad's cached data.
  const sAlphaRefreshErr = usageStateOnError(sAlpha, "alpha", "timeout");
  assert.deepEqual(readScopedUsage(sAlphaRefreshErr, "alpha"), { data: alphaData, error: "timeout" });

  // Review updates are ignored when the active squad doesn't match the cached squad.
  assert.equal(usageStateOnReview(sAlpha, "beta", { inFlight: true }), sAlpha);
});

test("M4: spendSummary counts flat-plan subaccount tokens once and excludes API-equivalent spend", () => {
  const opencodePlanOnly = prov("opencode", "OpenCode", [], {
    spendTodayUsd: 0,
    spend7dUsd: 0,
    tokensToday: 0,
    tokens7d: 0,
    subAccounts: [
      {
        id: "opencode-go",
        prefix: "opencode-go/",
        label: "OpenCode Go",
        billing: "plan",
        status: "ok",
        limits: [],
        spendTodayUsd: 18.5,
        spend7dUsd: 92.0,
        tokensToday: 123_000,
        tokens7d: 456_000,
      },
    ],
  });
  const planOnly = buildFloorUsageStripModel({ providers: [opencodePlanOnly] }, NOW);
  assert.ok(planOnly.spendSummary);
  assert.equal(planOnly.spendSummary.todayUsd, 0);
  assert.equal(planOnly.spendSummary.weekUsd, 0);
  assert.equal(planOnly.spendSummary.todayTokens, 123_000);
  assert.equal(planOnly.spendSummary.weekTokens, 456_000);
  assert.equal(planOnly.spendSummary.todayText, "$0 · 123.0k tok");
  assert.equal(planOnly.spendSummary.weekText, "$0 · 456.0k tok");

  // Mixed API + plan: API spend/tokens are on the parent row (never double-counted), plan tokens added once.
  const opencodeMixed = prov("opencode", "OpenCode", [], {
    spendTodayUsd: 2.5,
    spend7dUsd: 10.0,
    tokensToday: 27_000,
    tokens7d: 144_000,
    subAccounts: [
      {
        id: "deepseek",
        prefix: "deepseek/",
        label: "DeepSeek API",
        billing: "api",
        status: "ok",
        limits: [],
        spendTodayUsd: 2.5,
        spend7dUsd: 10.0,
        tokensToday: 27_000,
        tokens7d: 144_000,
      },
      {
        id: "opencode-go",
        prefix: "opencode-go/",
        label: "OpenCode Go",
        billing: "plan",
        status: "ok",
        limits: [],
        spendTodayUsd: 18.5,
        spend7dUsd: 92.0,
        tokensToday: 123_000,
        tokens7d: 456_000,
      },
    ],
  });
  const mixed = buildFloorUsageStripModel({ providers: [opencodeMixed] }, NOW);
  assert.ok(mixed.spendSummary);
  assert.equal(mixed.spendSummary.todayUsd, 2.5);
  assert.equal(mixed.spendSummary.weekUsd, 10);
  assert.equal(mixed.spendSummary.todayTokens, 150_000);
  assert.equal(mixed.spendSummary.weekTokens, 600_000);
  assert.equal(mixed.spendSummary.todayText, "$2.50 · 150.0k tok");
  assert.equal(mixed.spendSummary.weekText, "$10.00 · 600.0k tok");
});

test("L1: 12.5% usage rounds once and derives complement so used + left equals 100%", () => {
  const model = buildFloorUsageStripModel(
    { providers: [prov("claude", "Claude", [lim("claude", "5h", 12.5, "2026-12-24T07:00:00Z")])] },
    NOW,
  );
  const row = model.rows[0];
  assert.equal(row.usedPct, 13);
  assert.equal(row.compactPctLabel, "13% used");
  assert.equal(row.detailPctLabel, "13% used · 87% left");
});

test("L2 & L3: FloorUsageStrip keeps toggle updaters pure and exposes Retry on empty refresh failure", () => {
  const src = readFileSync(new URL("../src/FloorUsageStrip.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /setOpen\(\([^)]*\)\s*=>\s*\{[\s\S]*writeStored/);
  assert.doesNotMatch(src, /setMode\(\([^)]*\)\s*=>\s*\{[\s\S]*writeStored/);
  assert.match(src, /model\.refreshError && \(model\.state === "ready" \|\| model\.state === "empty"\)/);
  assert.match(src, /No provider limits reported yet · refresh failed/);
});

function cssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `expected CSS rule for ${selector}`);
  return match[1];
}

test("M1 (r2): short split panes keep Usage strip non-shrinking and expanded table readable", () => {
  const stripCss = readFileSync(new URL("../src/floorUsageStrip.css", import.meta.url), "utf8");
  const splitCss = readFileSync(new URL("../src/floorHistorySplit.css", import.meta.url), "utf8");

  const splitScroll = cssRuleBody(splitCss, ".floor-split-scroll.is-split");
  assert.match(splitScroll, /overflow-y:\s*auto\s*;/);

  const splitColumns = cssRuleBody(splitCss, ".floor-split-scroll.is-split .floor-split-columns");
  assert.match(splitColumns, /min-height:\s*200px\s*;/);

  const splitRecent = cssRuleBody(splitCss, ".floor-split-scroll.is-split .floor-split-recent");
  assert.match(splitRecent, /min-height:\s*72px\s*;/);

  const strip = cssRuleBody(stripCss, ".floor-usage-strip");
  assert.match(strip, /flex:\s*0\s+0\s+auto\s*;/);
  assert.doesNotMatch(strip, /flex-shrink:\s*1\b/);
  assert.doesNotMatch(strip, /min-height:\s*0\b/);

  const stripTable = cssRuleBody(stripCss, ".floor-usage-strip.is-table");
  assert.match(stripTable, /max-height:\s*none\s*;/);

  const tableWrap = cssRuleBody(stripCss, ".floor-usage-table-wrap");
  assert.match(tableWrap, /flex:\s*0\s+0\s+auto\s*;/);
  assert.match(tableWrap, /overflow:\s*auto\s*;/);
  const clampMatch = tableWrap.match(/max-height:\s*clamp\(\s*(\d+)px\s*,\s*28vh\s*,\s*(\d+)px\s*\)\s*;/);
  assert.ok(clampMatch, "expected clamp(<min>px, 28vh, <max>px) max-height on .floor-usage-table-wrap");
  assert.ok(Number(clampMatch[1]) >= 120, `expected lower bound >= 120px, got ${clampMatch[1]}px`);
  assert.ok(Number(clampMatch[2]) <= 220, `expected upper bound <= 220px, got ${clampMatch[2]}px`);

  const narrowMatches = [...stripCss.matchAll(/\.floor-usage-table-wrap\s*\{([^}]*)\}/g)];
  assert.equal(narrowMatches.length, 2, "expected base and narrow-container .floor-usage-table-wrap rules");
  const narrowClamp = narrowMatches[1][1].match(/max-height:\s*clamp\(\s*(\d+)px\s*,\s*28vh\s*,\s*(\d+)px\s*\)\s*;/);
  assert.ok(narrowClamp, "expected clamp() max-height in narrow-container .floor-usage-table-wrap");
  assert.ok(Number(narrowClamp[1]) >= 120, `expected narrow lower bound >= 120px, got ${narrowClamp[1]}px`);
});
