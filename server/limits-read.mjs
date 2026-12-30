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
  const n = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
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
// Use the decimal spelling that survives the provider Number -> JSONL round trip.
const decimal = (value) => {
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return [BigInt(whole + fraction), Number(exponent) - fraction.length];
};
const powerOfTen = (exponent) => 10n ** BigInt(exponent);
const decimalRatio = (coefficient, exponent, denominator = 1n) => exponent >= 0
  ? [coefficient * powerOfTen(exponent), denominator]
  : [coefficient, denominator * powerOfTen(-exponent)];

function decimalDifference(end, start) {
  const [last, lastExponent] = decimal(end);
  const [first, firstExponent] = decimal(start);
  const exponent = Math.min(lastExponent, firstExponent);
  return decimalRatio(
    last * powerOfTen(lastExponent - exponent) - first * powerOfTen(firstExponent - exponent),
    exponent,
  );
}

const HOUR_MS = 3_600_000n;
const ZERO_RATE = [0n, 1n];
const limitBurnRates = new WeakMap();

export function providerBurnRate(end, start, spanMs) {
  const [delta, scale] = decimalDifference(end, start);
  const [ms, msExponent] = decimal(spanMs);
  return decimalRatio(delta * HOUR_MS, -msExponent, scale * ms);
}

// Convert only at the Number boundary. Round the exact quotient to the nearest
// representable binary value, including subnormal rates, without overflowing either operand.
export function ratioToNumber([numerator, denominator]) {
  if (numerator === 0n) return 0;
  const magnitude = numerator < 0n ? -numerator : numerator;
  let exponent = magnitude.toString(2).length - denominator.toString(2).length;
  const belowPowerOfTwo = exponent >= 0
    ? magnitude < (denominator << BigInt(exponent))
    : (magnitude << BigInt(-exponent)) < denominator;
  if (belowPowerOfTwo) exponent--;
  const shift = Math.max(-1074, exponent - 52);
  const dividend = magnitude << BigInt(Math.max(0, -shift));
  const divisor = denominator << BigInt(Math.max(0, shift));
  const quotient = dividend / divisor;
  const twiceRemainder = 2n * (dividend % divisor);
  const roundUp = twiceRemainder > divisor || (twiceRemainder === divisor && quotient % 2n !== 0n);
  return (numerator < 0n ? -1 : 1) * Number(quotient + (roundUp ? 1n : 0n)) * 2 ** shift;
}

// Keep the exact ratios available to local alert checks while preserving the public row shape.
export const limitBurnRate = (row, kind) => limitBurnRates.get(row)?.[kind];
export function burnRateExceeds(rate, numericRate, threshold) {
  const bound = Number(threshold);
  if (!rate || !Number.isFinite(bound)) return numericRate > bound;
  const [limit, scale] = decimalRatio(...decimal(bound));
  return rate[0] * scale > limit * rate[1];
}

const burnForSpan = (end, start, spanMs) => {
  if (end <= start) return ZERO_RATE;
  return spanMs >= MIN_BURN_SPAN_MS ? providerBurnRate(end, start, spanMs) : null;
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
    const at = tsMs(r?.at);
    const used = r?.usedPct;
    if (!r?.provider || !r?.window || at === null || !Number.isFinite(used) || used < 0 || used > 100) continue;
    const resetMs = resetToMs(r.resetsAt);
    // A provider can report a new window before a reset timestamp is available.
    // A malformed reset is a bad sample and cannot supersede the previous window.
    if (resetMs === null && r.resetsAt != null && r.resetsAt !== "") continue;
    getOrSet(groups, `${r.provider}|${r.window}`, () => []).push({ ...r, atMs: at, used, resetMs });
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
    const overall = burnForSpan(last.used, cur[0].rateUsed, last.atMs - cur[0].atMs) ?? ZERO_RATE;
    const burn = ratioToNumber(overall);
    let etaToCap = null;
    if (overall[0] > 0n) {
      const [left, scale] = decimalDifference(100, last.used);
      const eta = last.used >= 100 ? last.atMs : last.atMs + ratioToNumber([
        left * HOUR_MS * overall[1], scale * overall[0],
      ]);
      if (tsMs(eta) !== null && (last.resetMs === null || eta < last.resetMs)) etaToCap = new Date(eta).toISOString();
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
    let recent = null;
    let recentBurnSpanMinutes = null;
    if (checkedMs >= cutoff && checkedMs <= now) {
      if (firstRecent && checkedMs > firstRecent.atMs) {
        const spanMs = checkedMs - firstRecent.atMs;
        recent = burnForSpan(last.used, firstRecent.rateUsed, spanMs);
        if (recent !== null) recentBurnSpanMinutes = Math.round(spanMs / 60_000);
      } else if (!firstRecent && checkedMs > last.atMs) {
        recent = ZERO_RATE;
      }
    }
    const row = {
      provider: last.provider, window: last.window, usedPct: last.used,
      resetsAt: last.resetMs === null ? null : new Date(last.resetMs).toISOString(),
      source: last.source ?? "provider", agentId: last.agentId ?? null, at: new Date(last.atMs).toISOString(),
      checkedAt: new Date(checkedMs).toISOString(),
      burnPctPerHour: Math.round(burn * 100) / 100,
      recentBurnPctPerHour: recent === null ? null : ratioToNumber(recent), recentBurnSpanMinutes, etaToCap,
    };
    limitBurnRates.set(row, { overall, recent });
    out.push(row);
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
