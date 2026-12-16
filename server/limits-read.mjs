// Provider limit windows: <runner home>/runner/limits.jsonl, one JSON line per sample (written by runner/limits.mjs):
// {at, provider, window:"5h"|"weekly", usedPct, resetsAt, source:"provider"|"estimate", agentId}
// readLimits is what the usage panel / `vs usage` show (providers-catalog.mjs re-exports it). A leaf module (node + two
// tiny helpers only) so the spawn hook (server/hooks/agent-duties.ts) can read live quota without the whole catalog.
// G2 idea-1012 (PLAN_PER_ROLES_LADDER_1125): liveQuotaUsage turns those rows into the usageProviders list spawn failover
// (provider-failover.mjs isProviderOverQuota, QUOTA_FAILOVER_THRESHOLD) judges, dropping stale and rolled-over readings.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CODEX_USAGE_STATE_FILE, GO_USAGE_STATE_FILE, GROK_USAGE_STATE_FILE, GROK_USAGE_MAX_AGE_MS, grokUsageState } from "../runner/usage-state-files.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { vibesquadHome } from "./user-settings.mjs";
import { GROK_SUB_POOL, poolOfKey } from "./provider-registry.mjs";

const BURN_LOOKBACK_MS = 2 * 3600_000;
export const RECENT_BURN_MINUTES = 90;
// A few seconds of provider jitter must not become a %/hr projection. Flat/read-down samples
// still confirm cooling immediately; only positive extrapolation needs a measured 10-minute span.
export const MIN_BURN_SPAN_MS = 10 * 60_000;

const toMs = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(n) ? n : null;
};
/** Event ts -> ms, rejecting values that are not a valid date (e.g. 1e20). */
const tsMs = (v) => {
  const n = toMs(v);
  return n !== null && !Number.isNaN(new Date(n).getTime()) ? n : null;
};
/** Reset ts -> ms, rejecting non-finite, invalid date, or <= 0 (epoch 0 / negative). */
const resetToMs = (v) => {
  const n = tsMs(v);
  return n !== null && n > 0 ? n : null;
};
const getOrSet = (m, k, mk) => m.get(k) ?? m.set(k, mk()).get(k);
// Providers report usage to 0.1%. Quantize only the subtraction error at that precision, then
// divide the scaled numerator by milliseconds so exact rate thresholds stay exact without rounding the rate itself.
export const providerBurnRate = (usedDelta, spanMs) => Math.round(usedDelta * 10) * 360_000 / spanMs;
const burnForSpan = (usedDelta, spanMs) => {
  if (usedDelta <= 0) return 0;
  return spanMs >= MIN_BURN_SPAN_MS ? providerBurnRate(usedDelta, spanMs) : null;
};

/** Latest sample per provider/window + burn rate (%/h over the last 2h of the current window) + ETA-to-cap. Missing file -> []. */
export function readLimits(home, { now = Date.now(), includeExpired = false } = {}) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  let text = "";
  try { text = readFileSync(join(dir, "runner", "limits.jsonl"), "utf8"); } catch { return []; }
  // Sidecar: last *check* time per provider/window (updated on every poll, even when the sample didn't change).
  let checked = {};
  try { checked = JSON.parse(readFileSync(join(dir, "runner", "limits-checked.json"), "utf8")); } catch { checked = {}; }
  if (typeof checked !== "object" || checked === null || Array.isArray(checked)) checked = {};
  const groups = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const at = toMs(r?.at);
    const used = Number(r?.usedPct);
    if (!r?.provider || !r?.window || at === null || r.usedPct == null || !Number.isFinite(used)) continue;
    getOrSet(groups, `${r.provider}|${r.window}`, () => []).push({ ...r, atMs: at, used, resetMs: resetToMs(r.resetsAt) });
  }
  const out = [];
  for (const pts of groups.values()) {
    pts.sort((x, y) => x.atMs - y.atMs);
    const last = pts[pts.length - 1];
    if (!includeExpired && last.resetMs !== null && last.resetMs <= now) continue;
    // Current window starts after the last usedPct drop or the last change of a known resetsAt.
    // A one-point dip with the same known reset is sampling jitter, not a rollover.
    let start = 0;
    for (let i = 1; i < pts.length; i++) {
      const sameKnownReset = pts[i].resetMs !== null && pts[i].resetMs === pts[i - 1].resetMs;
      const resetChanged = pts[i].resetMs !== null && pts[i - 1].resetMs !== null && pts[i].resetMs !== pts[i - 1].resetMs;
      const usedDrop = pts[i - 1].used - pts[i].used;
      const onePointJitter = sameKnownReset && Math.abs(usedDrop - 1) < 1e-9;
      const rolled = resetChanged || (usedDrop > 0 && !onePointJitter);
      if (rolled) start = i;
    }
    // Normalize a confirmed one-point dip run (x -> x-1... -> x) inside one known reset for rate
    // baselines. Keep raw samples/times and reported usage untouched; a recovery above x is a real rise.
    const ratePts = pts.map((p) => ({ ...p, rateUsed: p.used }));
    for (let i = 1; i < pts.length - 1;) {
      const prev = pts[i - 1], first = pts[i];
      let end = i + 1;
      while (end < pts.length - 1 && pts[end].resetMs === first.resetMs && Math.abs(pts[end].used - first.used) < 1e-9) end++;
      const next = pts[end];
      const sameKnownReset = first.resetMs !== null && first.resetMs === prev.resetMs && first.resetMs === next.resetMs;
      const confirmedDip = sameKnownReset && Math.abs(prev.used - first.used - 1) < 1e-9 && Math.abs(next.used - prev.used) < 1e-9;
      if (confirmedDip) for (let j = i; j < end; j++) ratePts[j].rateUsed = prev.used;
      i = end;
    }
    const cur = ratePts.slice(start).filter((p) => p.atMs >= last.atMs - BURN_LOOKBACK_MS);
    const burn = burnForSpan(last.used - cur[0].rateUsed, last.atMs - cur[0].atMs) ?? 0;
    let etaToCap = null;
    if (burn > 0) {
      const eta = last.used >= 100 ? last.atMs : last.atMs + ((100 - last.used) / burn) * 3600_000;
      if (last.resetMs === null || eta < last.resetMs) etaToCap = new Date(eta).toISOString();
    }
    const sidecarMs = tsMs(checked[`${last.provider}|${last.window}`]);
    const checkedMs = sidecarMs === null ? last.atMs : Math.max(sidecarMs, last.atMs);
    // The poll outcome invalidates a prior success immediately, even when a failed
    // check produced no new numeric sample. Match the dedupe sidecar on success.
    if (last.provider === GROK_SUB_POOL) {
      const state = readGrokUsageState(dir, { now, includeExpired });
      if (state.status !== "ok" || state.window !== last.window || state.usedPct !== last.used ||
          tsMs(state.checkedAt) !== checkedMs || resetToMs(state.resetsAt) !== last.resetMs) continue;
    }
    const cutoff = now - RECENT_BURN_MINUTES * 60_000;
    const firstRecent = ratePts.find((p, i) => i >= start && p.atMs >= cutoff);
    // The sidecar confirms unchanged usage on polls deduped out of limits.jsonl.
    let recentBurnPctPerHour = null;
    let recentBurnSpanMinutes = null;
    if (checkedMs >= cutoff && checkedMs <= now) {
      if (firstRecent && checkedMs > firstRecent.atMs) {
        const spanMs = checkedMs - firstRecent.atMs;
        recentBurnPctPerHour = burnForSpan(last.used - firstRecent.rateUsed, spanMs);
        if (recentBurnPctPerHour !== null) recentBurnSpanMinutes = Math.round(spanMs / 60_000);
      } else if (!firstRecent && checkedMs > last.atMs) {
        recentBurnPctPerHour = 0;
      }
    }
    out.push({
      provider: last.provider, window: last.window, usedPct: last.used,
      resetsAt: last.resetMs === null ? null : new Date(last.resetMs).toISOString(),
      source: last.source ?? "provider", agentId: last.agentId ?? null, at: new Date(last.atMs).toISOString(),
      checkedAt: new Date(checkedMs).toISOString(),
      burnPctPerHour: Math.round(burn * 100) / 100, recentBurnPctPerHour, recentBurnSpanMinutes, etaToCap,
    });
  }
  return out.sort((x, y) => x.provider.localeCompare(y.provider) || x.window.localeCompare(y.window));
}


/**
 * Freshness bound for a quota reading (G2): a row whose last check (limits-checked.json sidecar, else its `at`) is older
 * than this never triggers a switch. 5h = the shortest quota window. Why not the sampler cadence (agy polls at most every
 * 30 min, Claude reports per turn): samples only arrive while that provider's turns run, so a provider AT its cap stops
 * reporting (its agents die). 11-25: Claude hit 100% at 13:42Z, resetsAt 17:20Z, no newer 5h sample for hours; a 60 min
 * bound would have released the failover at 14:42Z and successors would have died until 17:20Z. Within a window usage
 * only rises until resetsAt, so resetsAt is the precise guard; this bound catches rows with no/garbled resetsAt or a
 * stuck file.
 */
export const QUOTA_READING_MAX_AGE_MS = 5 * 3600_000;

/**
 * Length of each quota window (G2 r1). A long window's row (weekly) with a valid resetsAt still ahead is kept up to its
 * window length, not the 5h bound: once a provider sits at its weekly cap its turns stop, so no new sample arrives, and
 * dropping the row after 5h flipped spawns back onto it mid-limit every 5h. A resetsAt further out than one window is
 * garbled and gets only the 5h bound. 5h rows and rows with no resetsAt keep the 5h bound. usa-93: `monthly` (OpenCode Go)
 * is 31 days, the longest calendar month, so a reset up to 31 days out is still trusted.
 */
export const QUOTA_WINDOW_MS = Object.freeze({ "5h": 5 * 3600_000, weekly: 7 * 24 * 3600_000, monthly: 31 * 24 * 3600_000 });

/**
 * readLimits rows -> usageProviders entries ({ id, source, windows: [{ window, usedPct, resetsAt }] }, one per provider
 * family) for provider-failover.isProviderOverQuota. A row is dropped when its reading is older than maxAgeMs (a weekly
 * row with resetsAt ahead: older than its window, QUOTA_WINDOW_MS), when its
 * resetsAt has passed (the window rolled over: the old % no longer applies), or when usedPct is not a number. The agy
 * Claude/GPT pool rows (`antigravity-cli/claude-gpt`) feed the agy-claude family only (R10: id `agy-claude`, same age and
 * resetsAt guards), never antigravity-cli: Gemini spawns don't draw on that pool. Unregistered `/` pool rows are dropped.
 * Missing data -> [] (no switch).
 */
export function usageFromLimits(rows, { now = Date.now(), maxAgeMs = QUOTA_READING_MAX_AGE_MS } = {}) {
  const byProvider = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const raw = String(r?.provider ?? "").trim();
    const provider = poolOfKey(raw.toLowerCase()) || raw;
    if (!provider || provider.includes("/")) continue;
    const used = Number(r?.usedPct);
    if (r?.usedPct === null || r?.usedPct === undefined || !Number.isFinite(used)) continue;
    const seenMs = Math.max(tsMs(r.checkedAt) ?? -Infinity, tsMs(r.at) ?? -Infinity);
    const resetMs = resetToMs(r.resetsAt);
    if (resetMs !== null && resetMs <= now) continue;
    if (provider === GROK_SUB_POOL && (seenMs > now || now - seenMs > GROK_USAGE_MAX_AGE_MS)) continue;
    const windowMs = QUOTA_WINDOW_MS[String(r.window ?? "")] ?? 0;
    const heldToReset = resetMs !== null && windowMs > QUOTA_READING_MAX_AGE_MS && resetMs - now <= windowMs;
    if (!Number.isFinite(seenMs) || now - seenMs > (heldToReset ? Math.max(maxAgeMs, windowMs) : maxAgeMs)) continue;
    getOrSet(byProvider, provider, () => []).push({
      window: String(r.window ?? ""), usedPct: used, resetsAt: resetMs === null ? null : new Date(resetMs).toISOString(),
      ...(provider === GROK_SUB_POOL && { checkedAt: new Date(seenMs).toISOString() }),
    });
  }
  return [...byProvider].map(([id, windows]) => ({ id, source: "limits.jsonl", windows }));
}

// readLimits re-parses the whole append-only file: cache its rows on the data and sidecar files' mtime+size (spawns call this a few times each).
let rowsCache = null; // { key, rows }
const fileSig = (f) => {
  try {
    const st = statSync(f);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
};

/**
 * The live usageProviders list for spawn failover: readLimits(home) filtered by usageFromLimits. Never throws (a read
 * error = [] = no switch, the same as no data). `read` is injectable for tests.
 * @param {{ home?: string, now?: number, maxAgeMs?: number, read?: (home?: string) => any[] }} [opts]
 * @returns {{ id: string, source: string, windows: { window: string, usedPct: number, resetsAt: string | null }[] }[]}
 */
export function liveQuotaUsage({ home, now = Date.now(), maxAgeMs = QUOTA_READING_MAX_AGE_MS, read } = {}) {
  try {
    let rows;
    if (read) rows = read(home);
    else {
      const dir = home || vibesquadHome();
      const files = ["limits.jsonl", "limits-checked.json", GROK_USAGE_STATE_FILE];
      const key = [dir, ...files.map(file => fileSig(join(dir, "runner", file)))].join("|");
      if (rowsCache?.key !== key) rowsCache = { key, rows: readLimits(dir, { includeExpired: true }) };
      rows = rowsCache.rows;
    }
    return usageFromLimits(rows, { now, maxAgeMs });
  } catch {
    return [];
  }
}

/**
 * Latest prepaid credit readings per provider from <runner home>/credits.json (written by runner/limits.mjs CreditStore).
 * Missing/corrupt file -> []. Strict field allowlist so secrets can never surface.
 */
export function readCredits(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(dir, "runner", "credits.json"), "utf8"));
  } catch {
    return [];
  }
  const map = parsed && typeof parsed.credits === "object" && parsed.credits && !Array.isArray(parsed.credits) ? parsed.credits : {};
  const out = [];
  for (const r of Object.values(map)) {
    if (!r || typeof r !== "object" || typeof r.provider !== "string" || !r.provider) continue;
    out.push({
      provider: r.provider,
      balance: typeof r.balance === "number" && Number.isFinite(r.balance) ? r.balance : null,
      currency: typeof r.currency === "string" && r.currency ? r.currency : null,
      checkedAt: typeof r.checkedAt === "string" && r.checkedAt ? r.checkedAt : null,
      status: typeof r.status === "string" && r.status ? r.status : "error",
    });
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

/** A failed check supersedes any previous Grok percentage. Cached rows are aged again by usageFromLimits. */
export function readGrokUsageState(home, { now = Date.now(), includeExpired = false } = {}) {
  const dir = home || vibesquadHome();
  const unknown = { status: "unknown", checkedAt: null };
  if (isForbiddenRealHome(dir)) return unknown;
  try {
    const doc = JSON.parse(readFileSync(join(dir, "runner", GROK_USAGE_STATE_FILE), "utf8"));
    if (doc.provider !== GROK_SUB_POOL) return unknown;
    const state = grokUsageState(doc);
    const age = now - Date.parse(state.checkedAt);
    if (!includeExpired && (age < 0 || age > GROK_USAGE_MAX_AGE_MS || (state.resetsAt && Date.parse(state.resetsAt) <= now))) {
      return { status: "unknown", reason: "stale", checkedAt: state.checkedAt };
    }
    return state;
  } catch { return unknown; }
}

/**
 * usa-93: the last OpenCode Go usage poll (<runner home>/runner/opencode-go-usage.json, written by runner/limits.mjs
 * GoUsageStateStore): { status, httpStatus, checkedAt, rateLimited: [{ window, resetsAt }] }, or null when never polled.
 */
export function readGoUsageState(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return null;
  let doc;
  try { doc = JSON.parse(readFileSync(join(dir, "runner", GO_USAGE_STATE_FILE), "utf8")); } catch { return null; }
  if (!doc || typeof doc !== "object" || typeof doc.status !== "string") return null;
  return {
    status: doc.status,
    httpStatus: Number.isInteger(doc.httpStatus) ? doc.httpStatus : null,
    checkedAt: typeof doc.checkedAt === "string" ? doc.checkedAt : null,
    rateLimited: (Array.isArray(doc.rateLimited) ? doc.rateLimited : []).filter((w) => w && typeof w.window === "string").map((w) => ({ window: w.window, resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null })),
  };
}

/** Codex plan from the runner sidecar. Quota readings and their freshness still come from readLimits. */
export function readCodexPlanType(home) {
  const dir = home || vibesquadHome();
  if (isForbiddenRealHome(dir)) return null;
  let planType;
  try { planType = JSON.parse(readFileSync(join(dir, "runner", CODEX_USAGE_STATE_FILE), "utf8"))?.plan_type; } catch { return null; }
  return typeof planType === "string" && /^[a-z0-9_-]{1,32}$/.test(planType) ? planType : null;
}
