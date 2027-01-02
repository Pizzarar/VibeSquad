// Pure view-model helper for the Floor quick-view usage strip.
// Reuses providerBoxes / usdText / tokText (usageHelpers.ts) and buildLimitEntries / ET clock helpers (usageLimitsLogic.ts).
// Zero DOM, zero React, zero duplicate endpoints or limit math.

import { providerBoxes, tokText, usdText, type UsageData } from "./usageHelpers.ts";
import { buildLimitEntries, clockEt, whenEt, type LimitEntry, type LimitTone } from "./usageLimitsLogic.ts";

export const FLOOR_USAGE_OPEN_KEY = "vs.floor.usage.open";
export const FLOOR_USAGE_MODE_KEY = "vs.floor.usage.mode";

const HOUR = 3600_000;
const DEFAULT_MAX_COMPACT_METERS = 5;

export type FloorUsageMode = "compact" | "table";
export type FloorUsageState = "ready" | "loading" | "empty" | "error";

export function parseFloorUsageMode(raw: string | null | undefined): FloorUsageMode {
  return raw === "table" ? "table" : "compact";
}

export function parseFloorUsageOpen(raw: string | null | undefined): boolean {
  return raw === "0" || raw === "false" ? false : true;
}

export function serializeFloorUsageOpen(open: boolean): string {
  return open ? "1" : "0";
}

const COMPACT_WINDOW_LABELS: Record<string, string> = {
  "5-hour": "5h",
  "5h": "5h",
  weekly: "wk",
  monthly: "mo",
  daily: "day",
  "prepaid balance": "bal",
};

function compactWindowLabel(windowLabel: string): string {
  return COMPACT_WINDOW_LABELS[windowLabel.toLowerCase()] ?? windowLabel;
}

function shortResetEt(entry: LimitEntry, now: number): string {
  if (entry.credit) return entry.capped ? "Top-up" : entry.hasFreshData ? "No reset" : "—";
  if (!entry.hasFreshData && !entry.staleReading) return "—";
  if (entry.staleReading) return "stale";
  if (entry.resetsAtMs === null) return "—";
  const diff = entry.resetsAtMs - now;
  if (diff <= 0) return "reset";
  return diff < 12 * HOUR ? clockEt(entry.resetsAtMs) : whenEt(entry.resetsAtMs, now);
}

function statusLabelFor(entry: LimitEntry): string {
  if (entry.staleReading) return `stale · ${entry.ageText || "age unknown"}`;
  if (!entry.hasFreshData) return "no data";
  if (entry.capped) return "capped";
  if (entry.tone === "low" || entry.tone === "warn") return "tight";
  return "ok";
}

function rowRank(entry: LimitEntry): number {
  if (entry.hasFreshData && !entry.credit) return 0;
  if (entry.hasFreshData && entry.credit) return 1;
  if (entry.staleReading) return 2;
  return 3;
}

export type FloorUsageRow = {
  key: string;
  providerId: string;
  providerLabel: string;
  windowLabel: string;
  compactLabel: string;
  fullLabel: string;
  credit: boolean;
  hasFreshData: boolean;
  staleReading: boolean;
  capped: boolean;
  tone: LimitTone;
  leftPct: number;
  usedPct: number | null;
  /** Bar fill width 0..100 representing usage consumed (100 when capped/used up). */
  fillPct: number;
  /** Short percentage text for compact meters (e.g. "62% used", "used up", "—"). */
  compactPctLabel: string;
  /** Expanded table percentage text (e.g. "62% used · 38% left"). */
  detailPctLabel: string;
  /** Compact reset clock in ET, or "stale" / "Top-up" / "—". */
  shortResetEt: string;
  /** Full ET reset text from usageLimitsLogic.ts. */
  resetText: string;
  /** Status / freshness label: ok, tight, capped, stale · X ago, no data. */
  statusLabel: string;
  /** Optional explanation (blocked sibling windows or stale/no-data note). */
  note: string;
};

export type FloorUsageSpendSummary = {
  todayUsd: number;
  weekUsd: number;
  todayTokens: number;
  weekTokens: number;
  hasTokensToday: boolean;
  hasTokensWeek: boolean;
  todayText: string;
  weekText: string;
  hasAny: boolean;
};

export type FloorUsageSummaryPill = {
  text: string;
  tone: LimitTone;
};

export type FloorUsageStripModel = {
  state: FloorUsageState;
  rows: FloorUsageRow[];
  compactRows: FloorUsageRow[];
  hiddenCompactCount: number;
  summaryPill: FloorUsageSummaryPill | null;
  narrowSummary: string;
  spendSummary: FloorUsageSpendSummary | null;
  asOfText: string;
  refreshError: string | null;
  freshCount: number;
  staleCount: number;
  cappedCount: number;
};

function toRow(entry: LimitEntry, now: number): FloorUsageRow {
  const shortWin = entry.windowLabel ? compactWindowLabel(entry.windowLabel) : "";
  const compactLabel = shortWin ? `${entry.providerLabel} · ${shortWin}` : entry.providerLabel;
  const fullLabel = entry.windowLabel ? `${entry.providerLabel} · ${entry.windowLabel}` : entry.providerLabel;
  const hasReading = entry.hasFreshData || Boolean(entry.staleReading);
  const clampedLeft = Math.max(0, Math.min(100, entry.leftPct));

  let usedPct: number | null = null;
  let fillPct = 0;
  let compactPctLabel = "—";
  let detailPctLabel = entry.leftText || "No limit data";

  if (hasReading) {
    if (entry.credit) {
      const exhausted = entry.capped;
      usedPct = exhausted ? 100 : Math.round(100 - clampedLeft);
      fillPct = exhausted ? 100 : usedPct;
      compactPctLabel = exhausted ? "used up" : entry.leftText;
      detailPctLabel = exhausted ? "used up" : entry.leftText;
    } else {
      const roundedUsed = entry.capped ? 100 : Math.round(100 - clampedLeft);
      const roundedLeft = 100 - roundedUsed;
      usedPct = roundedUsed;
      fillPct = roundedUsed;
      compactPctLabel = entry.capped ? "capped" : `${roundedUsed}% used`;
      detailPctLabel = entry.capped
        ? "capped · 0% left"
        : `${roundedUsed}% used · ${roundedLeft}% left`;
    }
  }

  return {
    key: entry.key,
    providerId: entry.providerId,
    providerLabel: entry.providerLabel,
    windowLabel: entry.windowLabel,
    compactLabel,
    fullLabel,
    credit: entry.credit,
    hasFreshData: entry.hasFreshData,
    staleReading: Boolean(entry.staleReading),
    capped: entry.capped,
    tone: entry.tone,
    leftPct: clampedLeft,
    usedPct,
    fillPct,
    compactPctLabel,
    detailPctLabel,
    shortResetEt: shortResetEt(entry, now),
    resetText: entry.resetText,
    statusLabel: statusLabelFor(entry),
    note: entry.blockedNote || entry.note || "",
  };
}

function buildSpendSummary(data: UsageData | null | undefined, activeIds: ReadonlySet<string>): FloorUsageSpendSummary | null {
  const providers = data?.providers;
  if (!Array.isArray(providers) || providers.length === 0) return null;
  let todayUsd = 0;
  let weekUsd = 0;
  let todayTokens = 0;
  let weekTokens = 0;
  let hasTokensToday = false;
  let hasTokensWeek = false;
  let seenAny = false;

  for (const p of providers) {
    if (!activeIds.has(p.id)) continue;
    seenAny = true;
    if (typeof p.spendTodayUsd === "number" && Number.isFinite(p.spendTodayUsd)) todayUsd += p.spendTodayUsd;
    if (typeof p.spend7dUsd === "number" && Number.isFinite(p.spend7dUsd)) weekUsd += p.spend7dUsd;
    if (typeof p.tokensToday === "number" && Number.isFinite(p.tokensToday)) {
      todayTokens += p.tokensToday;
      hasTokensToday = true;
    }
    if (typeof p.tokens7d === "number" && Number.isFinite(p.tokens7d)) {
      weekTokens += p.tokens7d;
      hasTokensWeek = true;
    }
    // Flat-plan sub-accounts (e.g. OpenCode Go) are excluded from the parent row by the server:
    // count their tokens once while keeping their API-equivalent charges out of USD spend.
    for (const sa of p.subAccounts ?? []) {
      if (sa.billing !== "plan") continue;
      if (typeof sa.tokensToday === "number" && Number.isFinite(sa.tokensToday)) {
        todayTokens += sa.tokensToday;
        hasTokensToday = true;
      }
      if (typeof sa.tokens7d === "number" && Number.isFinite(sa.tokens7d)) {
        weekTokens += sa.tokens7d;
        hasTokensWeek = true;
      }
    }
  }

  if (!seenAny) return null;
  const hasAny = todayUsd > 0 || weekUsd > 0 || todayTokens > 0 || weekTokens > 0;
  if (!hasAny) return null;

  const fmt = (usd: number, tokens: number, hasTok: boolean) => {
    const money = usd > 0 ? usdText(usd) : "$0";
    return hasTok && tokens > 0 ? `${money} · ${tokText(tokens)} tok` : money;
  };

  return {
    todayUsd,
    weekUsd,
    todayTokens,
    weekTokens,
    hasTokensToday,
    hasTokensWeek,
    todayText: fmt(todayUsd, todayTokens, hasTokensToday),
    weekText: fmt(weekUsd, weekTokens, hasTokensWeek),
    hasAny,
  };
}

function buildSummaryPill(rows: readonly FloorUsageRow[]): FloorUsageSummaryPill | null {
  if (rows.length === 0) return null;
  const freshLimits = rows.filter((r) => r.hasFreshData && !r.credit);
  const capped = rows.filter((r) => r.hasFreshData && r.capped);
  if (capped.length === 1) {
    return { text: `${capped[0].providerLabel} capped`, tone: "low" };
  }
  if (capped.length > 1) {
    return { text: `${capped.length} capped`, tone: "low" };
  }
  if (freshLimits.length > 0) {
    const tightest = freshLimits[0];
    return { text: `${tightest.providerLabel} ${tightest.usedPct ?? 0}% used`, tone: tightest.tone };
  }
  const freshCredits = rows.filter((r) => r.hasFreshData && r.credit);
  if (freshCredits.length > 0) {
    const first = freshCredits[0];
    return { text: `${first.providerLabel} ${first.compactPctLabel}`, tone: first.tone };
  }
  const staleCount = rows.filter((r) => r.staleReading).length;
  if (staleCount > 0) {
    return { text: `${staleCount} stale`, tone: "warn" };
  }
  return { text: "No readings", tone: "none" };
}

export function formatNarrowSummary(rows: readonly FloorUsageRow[]): string {
  if (rows.length === 0) return "No usage data";
  const top = rows.filter((r) => r.hasFreshData || r.staleReading).slice(0, 2);
  if (top.length === 0) return `${rows.length} provider${rows.length === 1 ? "" : "s"} · no data`;
  const parts = top.map((r) => `${r.providerLabel} ${r.compactPctLabel}`);
  const rest = rows.length - top.length;
  return rest > 0 ? `${parts.join(" · ")} +${rest}` : parts.join(" · ");
}

export function buildFloorUsageStripModel(
  data: UsageData | null | undefined,
  now: number,
  opts?: { error?: string | null; maxCompactMeters?: number },
): FloorUsageStripModel {
  const error = opts?.error ?? null;
  const maxCompact = Math.max(1, opts?.maxCompactMeters ?? DEFAULT_MAX_COMPACT_METERS);
  const asOfText = `As of ${clockEt(now)}`;

  if (!data) {
    return {
      state: error ? "error" : "loading",
      rows: [],
      compactRows: [],
      hiddenCompactCount: 0,
      summaryPill: null,
      narrowSummary: error ? "Usage unavailable" : "Loading usage…",
      spendSummary: null,
      asOfText,
      refreshError: error,
      freshCount: 0,
      staleCount: 0,
      cappedCount: 0,
    };
  }

  const creditThreshold = typeof data.creditThresholdUsd === "number" ? data.creditThresholdUsd : 10;
  const boxes = providerBoxes(data.providers, now, creditThreshold);
  const entries = buildLimitEntries(boxes, now);
  const activeIds = new Set(
    boxes.filter((b) => b.status !== "off" && b.status !== "not installed").map((b) => b.id),
  );

  // Surface fresh limits first (capped, then highest usage%), then credits, stale, and no-data.
  const sortedEntries = [...entries].sort((a, b) => (
    rowRank(a) - rowRank(b)
    || Number(b.capped) - Number(a.capped)
    || a.leftPct - b.leftPct
    || a.providerLabel.localeCompare(b.providerLabel)
    || a.windowLabel.localeCompare(b.windowLabel)
  ));

  const rows = sortedEntries.map((e) => toRow(e, now));
  const compactRows = rows.slice(0, maxCompact);
  const hiddenCompactCount = Math.max(0, rows.length - compactRows.length);
  const freshCount = rows.filter((r) => r.hasFreshData).length;
  const staleCount = rows.filter((r) => r.staleReading).length;
  const cappedCount = rows.filter((r) => r.hasFreshData && r.capped).length;

  return {
    state: rows.length === 0 ? "empty" : "ready",
    rows,
    compactRows,
    hiddenCompactCount,
    summaryPill: buildSummaryPill(rows),
    narrowSummary: formatNarrowSummary(rows),
    spendSummary: buildSpendSummary(data, activeIds),
    asOfText,
    refreshError: error,
    freshCount,
    staleCount,
    cappedCount,
  };
}
