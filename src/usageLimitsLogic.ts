// Usage page (new look): what is left per plan, what runs out first, what is worth using before it resets, and what each
// finished feature cost. Pure display logic over the usage feed; nothing here writes, routes or caps anything.
import { isBuilderName } from "./builderNames.ts";
import { featureName } from "./featureTimelineLogic.ts";
import { boxLimitStale, capEtaBeforeReset, type BoxBar, type ProviderBox, type ProviderLimit } from "./usageHelpers.ts";

const HOUR = 3600_000;
const WINDOW_DISPLAY: Record<string, string> = { "5h": "5-hour" };
const windowName = (w: string) => WINDOW_DISPLAY[w] ?? w;

const et = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", ...opts });
const etDayTime = et({ weekday: "short", hour: "numeric", minute: "2-digit" });
const etClock = et({ hour: "numeric", minute: "2-digit" });
const etMonthDay = et({ month: "short", day: "numeric" });

export const clockEt = (ms: number) => `${etClock.format(ms)} ET`;
export const monthDayEt = (ms: number) => etMonthDay.format(ms);

function spanText(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** "Sun 7:00 PM ET", with the date instead of the weekday once it is over a week away. */
export function whenEt(ms: number, now: number): string {
  return ms - now > 7 * 24 * HOUR ? `${etMonthDay.format(ms)}, ${clockEt(ms)}` : `${etDayTime.format(ms)} ET`;
}

export const RESET_SINCE_TEXT = "Has reset since this reading, waiting for a new one";

export function resetText(resetsAtMs: number | null, now: number): string {
  if (resetsAtMs === null) return "Reset time not reported";
  const diff = resetsAtMs - now;
  if (diff <= 0) return RESET_SINCE_TEXT;
  return diff < 12 * HOUR ? `Resets in ${spanText(diff)} (${clockEt(resetsAtMs)})` : `Resets ${whenEt(resetsAtMs, now)}`;
}

function ageText(checkedAtMs: number | null, now: number): string {
  if (checkedAtMs === null) return "age unknown";
  const diff = Math.max(0, now - checkedAtMs);
  if (diff < 60_000) return "just now";
  if (diff < 48 * HOUR) return `${spanText(diff)} ago`;
  return `${Math.round(diff / (24 * HOUR))}d ago`;
}

export type LimitTone = "low" | "warn" | "ok" | "none";
export type LimitEntry = {
  key: string;
  providerId: string;
  providerLabel: string;
  windowLabel: string;
  hasFreshData: boolean;
  /** True when showing the last known reading from stale data rather than a fresh reading. */
  staleReading?: boolean;
  /** When the reading was last checked (ms since epoch), when reported. */
  checkedAtMs?: number | null;
  /** Human-readable age of the last reading (e.g. "7h ago"), set for stale readings. */
  ageText?: string;
  /** A prepaid balance: it has no window, so no bar and no reset. */
  credit: boolean;
  leftPct: number;
  leftText: string;
  capped: boolean;
  resetsAtMs: number | null;
  resetText: string;
  /** When it runs out at the current pace, only when that is before the reset. */
  runsOutAtMs: number | null;
  /** Other windows of the same plan that cannot be used while this one is used up. */
  blockedNote: string;
  note: string;
  tone: LimitTone;
};

function tone(leftPct: number, capped: boolean): LimitTone {
  if (capped || leftPct <= 20) return "low";
  return leftPct <= 45 ? "warn" : "ok";
}

type Source = { label: string; bars: BoxBar[]; capReason: string };

function isLimitResetPassed(limit: ProviderLimit | undefined, now: number): boolean {
  const reset = limit?.resetsAt ? Date.parse(limit.resetsAt) : NaN;
  return Number.isFinite(reset) && reset <= now;
}

function planEntries(box: ProviderBox, src: Source, limits: readonly ProviderLimit[], now: number): LimitEntry[] {
  const fresh = src.bars.filter((b) => {
    if (b.kind !== "limit" || b.stale) return false;
    const limit = limits.find((l) => `${l.provider}|${l.window}` === b.key);
    return !isLimitResetPassed(limit, now);
  }).map((bar): LimitEntry => {
    const limit = limits.find((l) => `${l.provider}|${l.window}` === bar.key);
    const reset = limit?.resetsAt ? Date.parse(limit.resetsAt) : NaN;
    const resetsAtMs = Number.isFinite(reset) ? reset : null;
    const leftPct = Math.max(0, Math.min(100, bar.leftPct));
    const eta = limit && !bar.capped ? capEtaBeforeReset(limit) : null;
    return {
      key: `${box.id}|${src.label}|${bar.key}`, providerId: box.id, providerLabel: src.label, windowLabel: windowName(bar.window),
      hasFreshData: true, credit: false, leftPct, leftText: bar.leftText, capped: bar.capped, resetsAtMs, resetText: resetText(resetsAtMs, now),
      runsOutAtMs: eta !== null && eta > now ? eta : null, blockedNote: "", note: "", tone: tone(leftPct, bar.capped),
    };
  }).sort((a, b) => a.leftPct - b.leftPct);
  // A used-up window stops the whole plan, so "100% left" on its other windows would mislead: they become one line. The one that
  // resets last is what holds the plan back.
  const used = fresh.filter((e) => e.capped).sort((a, b) => (b.resetsAtMs ?? Infinity) - (a.resetsAtMs ?? Infinity));
  if (used.length === 0) return fresh;
  const others = fresh.filter((e) => e !== used[0]);
  return [{ ...used[0], blockedNote: others.length ? `Also waiting on this: ${others.map((e) => `${e.windowLabel} ${e.leftText}`).join(", ")}` : "" }];
}

/** One row per usable window, one per used-up plan, one per prepaid balance; plans kept together, tightest plan first, unknown last. */
export function buildLimitEntries(boxes: readonly ProviderBox[], now: number): LimitEntry[] {
  const groups: LimitEntry[][] = [];
  for (const box of boxes) {
    if (box.status === "off" || box.status === "not installed") continue;
    const limits = [...box.row.limits, ...(box.row.subAccounts ?? []).flatMap((a) => a.limits ?? [])];
    const sources: Source[] = [
      { label: box.label, bars: box.bars, capReason: "" },
      ...box.subs.map((s) => ({ label: s.label.replace(/^3rd-party pool \((.+)\)$/, `$1 in ${box.label.replace(/ \(.*\)$/, "")}`), bars: s.bars, capReason: s.capReason ?? "" })),
    ];
    const seen = new Set<string>();
    const freshKeys = new Set<string>();
    let shown = 0;
    for (const src of sources) {
      const bars = src.bars.filter((b) => !seen.has(b.key));
      for (const b of bars) {
        seen.add(b.key);
        const limit = limits.find((l) => `${l.provider}|${l.window}` === b.key);
        if (b.kind === "limit" && !b.stale && !isLimitResetPassed(limit, now)) freshKeys.add(b.key);
      }
      const rows = planEntries(box, { ...src, bars }, limits, now);
      if (rows.length) groups.push(rows);
      for (const b of bars) {
        if (b.kind !== "credit" || b.stale) continue;
        const label = src.label.replace(/ credit$/i, "");
        const failed = Boolean(b.creditFailed) && !b.capped;
        const depleted = Boolean(b.capped || b.creditDepleted || (!b.creditFailed && b.leftText === "exhausted"));
        const noMeter = !failed && !depleted && !b.creditReference;
        const entryTone: LimitTone = failed ? "none" : noMeter ? "ok" : tone(b.leftPct, depleted);
        groups.push([{
          key: `${box.id}|${src.label}|${b.key}`, providerId: box.id, providerLabel: label, windowLabel: "prepaid balance",
          hasFreshData: !failed, credit: true, leftPct: b.leftPct,
          leftText: depleted ? "used up" : b.leftText,
          capped: depleted,
          resetsAtMs: null,
          resetText: depleted ? "Does not reset. Needs a top-up." : failed ? "Balance check failed" : "Does not reset",
          runsOutAtMs: null,
          blockedNote: "", note: failed ? "Balance check failed" : "", tone: entryTone,
        }]);
        shown++;
      }
      shown += rows.length;
    }
    const staleRows: LimitEntry[] = [];
    const seenStale = new Set<string>();
    for (const src of sources) {
      const bars = src.bars.filter((b) => {
        if (b.kind !== "limit" || seenStale.has(b.key) || freshKeys.has(b.key)) return false;
        const limit = limits.find((l) => `${l.provider}|${l.window}` === b.key);
        return b.stale || isLimitResetPassed(limit, now);
      });
      for (const bar of bars) {
        seenStale.add(bar.key);
        const limit = limits.find((l) => `${l.provider}|${l.window}` === bar.key);
        const resetPassed = isLimitResetPassed(limit, now);
        const reset = limit?.resetsAt ? Date.parse(limit.resetsAt) : NaN;
        const resetsAtMs = Number.isFinite(reset) ? reset : null;
        const checked = limit?.checkedAt ? Date.parse(limit.checkedAt) : NaN;
        const checkedAtMs = Number.isFinite(checked) ? checked : null;
        const age = ageText(checkedAtMs, now);
        const leftPct = Math.max(0, Math.min(100, bar.leftPct));
        staleRows.push({
          key: `${box.id}|${src.label}|stale|${bar.key}`,
          providerId: box.id,
          providerLabel: src.label,
          windowLabel: windowName(bar.window),
          hasFreshData: false,
          staleReading: true,
          checkedAtMs,
          ageText: age,
          credit: false,
          leftPct,
          leftText: bar.leftText,
          capped: resetPassed ? false : bar.capped,
          resetsAtMs,
          resetText: resetText(resetsAtMs, now),
          runsOutAtMs: null,
          blockedNote: "",
          note: checkedAtMs === null ? "Last known · age unknown" : `Last known · read ${age}`,
          tone: "warn",
        });
      }
    }
    if (staleRows.length > 0) {
      staleRows.sort((a, b) => a.leftPct - b.leftPct);
      groups.push(staleRows);
    } else if (shown === 0) {
      const hadReading = box.bars.length > 0 || box.row.limits.some((l) => boxLimitStale(l, now));
      groups.push([{
        key: `${box.id}|nodata`, providerId: box.id, providerLabel: box.label, windowLabel: "", hasFreshData: false, credit: false,
        leftPct: 0, leftText: "No limit data", capped: false, resetsAtMs: null, resetText: "", runsOutAtMs: null, blockedNote: "",
        note: box.why || (hadReading ? "Last reading is stale" : "Waiting for a fresh reading"), tone: "none",
      }]);
    }
  }
  const rank = (g: LimitEntry[]) => (g[0].staleReading ? 1.5 : !g[0].hasFreshData ? 2 : g[0].credit ? 1 : 0);
  return groups
    .sort((a, b) => rank(a) - rank(b) || a[0].leftPct - b[0].leftPct || a[0].providerLabel.localeCompare(b[0].providerLabel))
    .flat();
}

export type LimitSummary = {
  tone: LimitTone;
  headline: string;
  detail: string;
  /** Room worth using now, or where to move work. "" when nothing qualifies. */
  tip: string;
  /** The plan the headline is about, null when there is no reading. */
  about: LimitEntry | null;
};

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export function limitRowLabel(entry: Pick<LimitEntry, "providerLabel" | "windowLabel">): string {
  return entry.windowLabel ? `${entry.providerLabel} ${entry.windowLabel}` : entry.providerLabel;
}

/** Status line in the Limits toolbar: names which row(s) are old when fresh rows are also present. */
export function limitsToolbarNote(limits: readonly LimitEntry[], now: number, refreshError?: string | null): string {
  if (refreshError) return "Could not refresh, showing the last reading";
  const noDataCount = limits.filter((l) => !l.hasFreshData && !l.staleReading).length;
  if (noDataCount > 0) return `${noDataCount} ${noDataCount === 1 ? "lacks" : "lack"} limit data`;
  const staleRows = limits.filter((l) => l.staleReading);
  if (staleRows.length === 0) return `As of ${clockEt(now)}`;
  const freshCount = limits.filter((l) => l.hasFreshData).length;
  const unknownAgeCount = staleRows.filter((l) => l.checkedAtMs == null).length;
  if (freshCount > 0 || staleRows.length === 1 && unknownAgeCount === 0) {
    const names = staleRows.map(limitRowLabel);
    const listed = names.length <= 3 ? names.join(", ") : `${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
    if (staleRows.length === 1) {
      return `Old: ${listed} (${staleRows[0].ageText ?? "age unknown"})`;
    }
    if (unknownAgeCount === staleRows.length) return `Old: ${listed} (age unknown)`;
    if (unknownAgeCount > 0) return `Old: ${listed} (${unknownAgeCount} age unknown)`;
    return `Old: ${listed}`;
  }
  if (unknownAgeCount === staleRows.length) return "Last known, age unknown";
  return unknownAgeCount > 0
    ? `Last known readings (${staleRows.length} old, ${unknownAgeCount} age unknown)`
    : `Last known readings (${staleRows.length} old)`;
}

/** The one thing to know: which usable plan runs out first, what is already used up, and where there is room. */
export function summarizeLimits(entries: readonly LimitEntry[], now: number): LimitSummary {
  const live = entries.filter((e) => e.hasFreshData && !e.credit);
  const used = live.filter((e) => e.capped);
  const usable = live.filter((e) => !e.capped);
  const usedNames = used.map((e) => `${e.providerLabel}${e.resetsAtMs && e.resetsAtMs > now ? ` (back ${whenEt(e.resetsAtMs, now)})` : ""}`);
  const usedText = used.length ? `Used up: ${usedNames.join(", ")}.` : "";

  // Its tightest window is all a plan can really give.
  const plans = new Map<string, LimitEntry>();
  for (const e of usable) {
    const id = `${e.providerId}|${e.providerLabel}`;
    const prev = plans.get(id);
    if (!prev || e.leftPct < prev.leftPct) plans.set(id, e);
  }
  const roomy = [...plans.values()].filter((e) => e.leftPct > 45 && e.runsOutAtMs === null);
  const expiring = roomy.filter((e) => e.windowLabel !== "5-hour" && e.resetsAtMs !== null && e.resetsAtMs > now && e.resetsAtMs - now <= 24 * HOUR)
    .sort((a, b) => a.resetsAtMs! - b.resetsAtMs!)[0];
  const roomiest = [...roomy].sort((a, b) => b.leftPct - a.leftPct)[0];
  const tip = expiring
    ? `Use ${expiring.providerLabel} now: ${expiring.leftText}, and it resets in ${spanText(expiring.resetsAtMs! - now)} (${clockEt(expiring.resetsAtMs!)}).`
    : roomiest ? `Most room: ${roomiest.providerLabel}, ${roomiest.leftText}.` : "";

  const first = [...usable].sort((a, b) => (a.runsOutAtMs ?? Infinity) - (b.runsOutAtMs ?? Infinity) || a.leftPct - b.leftPct)[0];
  if (!first) {
    if (!used.length) {
      const staleRows = entries.filter((e) => e.staleReading);
      if (staleRows.length > 0) {
        const worst = [...staleRows].sort((a, b) => a.leftPct - b.leftPct)[0];
        const allUnknown = staleRows.every((r) => r.checkedAtMs == null);
        const age = worst.ageText ? ` (${worst.ageText})` : "";
        return {
          tone: "warn",
          headline: allUnknown ? "Last known, age unknown" : "Limit readings are old",
          detail: `Showing last known numbers. ${worst.providerLabel} ${worst.windowLabel} was ${worst.leftText}${age}.`,
          tip: "",
          about: null,
        };
      }
      return { tone: "none", headline: "No fresh limit data yet", detail: "No provider has reported a fresh limit reading yet.", tip: "", about: null };
    }
    const next = [...used].sort((a, b) => (a.resetsAtMs ?? Infinity) - (b.resetsAtMs ?? Infinity))[0];
    return { tone: "low", headline: used.length === 1 ? `${next.providerLabel} is used up` : "Every plan is used up", detail: `${next.providerLabel}: ${sentence(next.resetText)}`, tip: "", about: next };
  }
  if (first.runsOutAtMs === null && first.leftPct > 45) {
    return { tone: used.length ? "warn" : "ok", headline: used.length ? `${used[0].providerLabel} is used up` : "Plenty left", detail: used.length ? usedText : "No limit is close to running out.", tip, about: used[0] ?? first };
  }
  const pace = first.runsOutAtMs !== null ? `At this pace the ${first.windowLabel} limit is gone ${whenEt(first.runsOutAtMs, now)}` : `The ${first.windowLabel} limit has ${first.leftText}`;
  return {
    tone: first.tone === "ok" ? "warn" : first.tone, headline: `${first.providerLabel} runs out first`,
    detail: [`${pace}.`, sentence(first.resetText), usedText].filter(Boolean).join(" "), tip, about: first,
  };
}

/** What the "shift work" button drafts for the Overlord. */
export function shiftWorkDraft(summary: LimitSummary, entries: readonly LimitEntry[]): string {
  const a = summary.about;
  if (!a) return "Check usage and shift upcoming work away from the tightest limit. Provider limits currently have no fresh reading.";
  const used = entries.filter((e) => e.capped).map((e) => e.providerLabel);
  return [
    "Check usage and shift upcoming work away from the tightest limit.",
    `${a.providerLabel} ${a.windowLabel}: ${a.leftText}. ${sentence(a.resetText)}`,
    used.length ? `Used up: ${[...new Set(used)].join(", ")}.` : "",
    summary.tip,
  ].filter(Boolean).join(" ");
}

export type CostItem = { key: string; label: string; usd: number };
export type FinishedCosts = {
  rows: CostItem[];
  /** Everything finished, the behind-the-scenes work included. */
  totalUsd: number;
  /** Finished work whose recorded name only means something to the builders. Counted, never listed by that name. */
  behindUsd: number;
  behindCount: number;
  fromMs: number;
  toMs: number;
};

/** "Merge usa-1: align the dates (@usa idea-9)" -> "Align the dates". The unit's own name when the subject says nothing. */
export function mergedFeatureName(subject: unknown, unit: unknown): string {
  const text = typeof subject === "string" ? subject : "";
  const said = text.match(/^Merge (?:branch ')?[^\s:']+'?:\s*(.+)$/)?.[1]?.replace(/\s*\((?:@|idea-|Tier |Code |code |Review |UX )[^)]*\)?.*$/, "").trim() ?? "";
  const slug = typeof unit === "string" ? unit.replace(/^unit[-_]/i, "") : "";
  return featureName(said) || featureName(slug) || "Unnamed work";
}

/** Recorded cost of each finished feature of one project, from the merge records in the usage feed. Null when none has a cost. */
export function finishedFeatureCosts(units: readonly unknown[] | undefined, projectId: string | null, sinceMs = 0): FinishedCosts | null {
  if (!projectId || !Array.isArray(units)) return null;
  const by = new Map<string, CostItem>();
  let behindUsd = 0;
  let behindCount = 0;
  const counted = new Set<string>();
  let fromMs = Infinity;
  let toMs = 0;
  for (const raw of units) {
    const u = raw as { squad?: unknown; costUsd?: unknown; mergedAtMs?: unknown; subject?: unknown; unit?: unknown; sha?: unknown } | null;
    if (!u || typeof u.squad !== "string" || u.squad.toLowerCase() !== projectId.toLowerCase()) continue;
    if (typeof u.costUsd !== "number" || !Number.isFinite(u.costUsd) || u.costUsd <= 0) continue;
    if (typeof u.mergedAtMs !== "number" || u.mergedAtMs < sinceMs) continue;
    // One unit merged in several steps is listed once per merge, each time with the unit's whole cost.
    // Merges without a unit name are only the same when the commit is (or, with no commit either, the whole record).
    const sha = typeof u.sha === "string" && u.sha ? `sha|${u.sha.toLowerCase()}` : null;
    const named = typeof u.unit === "string" && u.unit ? `unit|${u.unit}|${u.costUsd}` : null;
    const ids = [sha, named].filter((id): id is string => id !== null);
    if (!ids.length) ids.push(`record|${String(u.subject)}|${u.mergedAtMs}|${u.costUsd}`);
    const seen = ids.some((id) => counted.has(id));
    for (const id of ids) counted.add(id);
    if (seen) continue;
    const label = mergedFeatureName(u.subject, u.unit);
    const key = label.toLowerCase();
    const prev = by.get(key);
    if (isBuilderName(label)) { behindUsd += u.costUsd; behindCount++; }
    else if (prev) prev.usd += u.costUsd; else by.set(key, { key, label, usd: u.costUsd });
    fromMs = Math.min(fromMs, u.mergedAtMs);
    toMs = Math.max(toMs, u.mergedAtMs);
  }
  if (by.size === 0 && behindCount === 0) return null;
  const rows = [...by.values()].sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  return { rows, totalUsd: rows.reduce((s, r) => s + r.usd, behindUsd), behindUsd, behindCount, fromMs, toMs };
}
