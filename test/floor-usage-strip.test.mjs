import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFloorUsageStripModel,
  formatNarrowSummary,
  parseFloorUsageMode,
  parseFloorUsageOpen,
  serializeFloorUsageOpen,
} from "../src/floorUsageStripLogic.ts";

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
