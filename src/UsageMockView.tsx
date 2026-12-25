import { OWNER_ONLY_READ, readFailure, refusalText } from "./ownerOnly.ts";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { buildFeatureTimeline, featureName } from "./featureTimelineLogic";
import { prefillOverlordChat } from "./prefillOverlordChat";
import {
  parseSchedulerStatus,
  SCHEDULER_CHANGED_EVENT,
  SCHEDULER_STATUS_PATH,
  spendSummary,
  type SchedulerStatus,
  type SchedulerWork,
} from "./shellV2Logic";
import { skyZonesFor } from "./skyZonesLogic";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import { useStationProjects } from "./stations/project";
import { UNASSIGNED } from "./teams";
import {
  squadLabel,
  usdText,
  type ProviderBox,
  type UsageData,
  type UsageTab,
} from "./usageHelpers";
import {
  buildLimitEntries, clockEt, finishedFeatureCosts, monthDayEt, RESET_SINCE_TEXT, shiftWorkDraft, summarizeLimits, whenEt, type CostItem, type LimitEntry,
} from "./usageLimitsLogic";
import "./usageMock.css";

const BAR_SEGMENTS = 25;
const SCHEDULER_CAPS_PATH = "/__vibesquad/scheduler/caps";
/** Rows shown before "Show N more"; one extra row is shown rather than hidden behind a button. */
const COST_ROWS = 7;
const SCHEDULER_POLL_MS = 60_000;


type CostBarItem = CostItem;

function workUsd(w: SchedulerWork): number {
  const n = w.spend?.usd;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

function buildFeatureCostRows(
  status: SchedulerStatus | null,
  projectId: string | null,
  views: ReturnType<typeof useStationProjects>,
  now: number,
): { rows: CostBarItem[]; totalUsd: number | null } {
  if (!status || !projectId) return { rows: [], totalUsd: null };
  const target = projectId.toLowerCase();
  const projectWork = status.work.filter((w) => w.project.toLowerCase() === target);
  if (projectWork.length === 0) return { rows: [], totalUsd: null };

  const anyRecorded = projectWork.some((w) => typeof w.spend?.usd === "number" && Number.isFinite(w.spend.usd) && w.spend.usd >= 0);
  if (!anyRecorded) return { rows: [], totalUsd: null };

  const workById = new Map<string, SchedulerWork>();
  for (const w of projectWork) workById.set(w.workId.toLowerCase(), w);

  const timeline = buildFeatureTimeline({
    status,
    projectId,
    pending: [],
    views,
    now,
  });

  const claimed = new Set<string>();
  const rawRows: CostBarItem[] = [];
  for (const row of [...timeline.shown, ...timeline.quiet]) {
    let sum = 0;
    for (const wid of row.workIds ?? []) {
      const k = wid.toLowerCase();
      if (claimed.has(k)) continue;
      const w = workById.get(k);
      if (!w) continue;
      claimed.add(k);
      sum += workUsd(w);
    }
    if (sum > 0) rawRows.push({ key: row.key, label: row.name, usd: sum });
  }

  const promiseTitles = new Map<string, string>();
  for (const p of status.promises ?? []) {
    if (p.proposalId && p.title) promiseTitles.set(p.proposalId.toLowerCase(), featureName(p.title));
  }

  const unclaimedByFeature = new Map<string, CostBarItem>();
  for (const w of projectWork) {
    if (claimed.has(w.workId.toLowerCase())) continue;
    const usd = workUsd(w);
    if (usd <= 0) continue;
    const pRef = w.promiseRef?.trim();
    const pKey = pRef ? pRef.toLowerCase() : "";
    const label = (pKey && promiseTitles.get(pKey)) || (w.nextAction ? featureName(w.nextAction) : "") || "Other work";
    const groupKey = pKey ? `promise:${pKey}` : `work:${label.toLowerCase()}`;
    const prev = unclaimedByFeature.get(groupKey);
    if (prev) prev.usd += usd;
    else unclaimedByFeature.set(groupKey, { key: groupKey, label, usd });
  }
  for (const item of unclaimedByFeature.values()) rawRows.push(item);

  rawRows.sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  const totalUsd = rawRows.reduce((s, r) => s + r.usd, 0);

  return { rows: rawRows, totalUsd };
}

function buildProjectCostRows(
  status: SchedulerStatus | null,
  views: ReturnType<typeof useStationProjects>,
): { rows: CostBarItem[]; totalUsd: number | null } {
  if (!status) return { rows: [], totalUsd: null };
  const ids = new Map<string, string>();
  for (const id of Object.keys(status.projects)) ids.set(id.toLowerCase(), id);
  for (const w of status.work) if (w.project) ids.set(w.project.toLowerCase(), ids.get(w.project.toLowerCase()) ?? w.project);

  const viewName = new Map<string, string>();
  for (const v of views) viewName.set(v.team.id.toLowerCase(), v.team.name);

  let anyRecorded = false;
  const rows: CostBarItem[] = [];
  for (const [lower, id] of ids) {
    const hasSpend = status.work.some(
      (w) => w.project.toLowerCase() === lower && typeof w.spend?.usd === "number" && Number.isFinite(w.spend.usd) && w.spend.usd >= 0,
    );
    if (!hasSpend) continue;
    anyRecorded = true;
    const summary = spendSummary(status, id);
    if (summary && summary.usd > 0) {
      rows.push({
        key: lower,
        label: viewName.get(lower) ?? squadLabel(id),
        usd: summary.usd,
      });
    }
  }
  if (!anyRecorded) return { rows: [], totalUsd: null };
  rows.sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  return { rows, totalUsd: rows.reduce((s, r) => s + r.usd, 0) };
}

type SchedulerFeed = { status: SchedulerStatus | null; error: string | null; retry: () => void };

function useSchedulerStatusForUsage(): SchedulerFeed {
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef<() => void>(() => {});
  useEffect(() => {
    let alive = true;
    const load = () => {
      void (async () => {
        const res = await fetch(SCHEDULER_STATUS_PATH, { cache: "no-store" });
        if (!res.ok) throw new Error(await errorText(res));
        const next = parseSchedulerStatus(await res.json());
        if (!next) throw new Error("the server sent no spending records");
        return next;
      })()
        .then((next) => { if (alive) { setStatus(next); setError(null); } })
        .catch((e) => { if (alive) setError(messageOf(e)); }); // earlier figures stay on screen
    };
    loadRef.current = load;
    load();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") load(); }, SCHEDULER_POLL_MS);
    window.addEventListener(SCHEDULER_CHANGED_EVENT, load);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, load);
    };
  }, []);
  return { status, error, retry: () => loadRef.current() };
}

/** Fills by what is used, as in the mock; the big number beside it says what is left. */
function SegmentedBar({ usedPct, tone, label, valueText }: { usedPct: number; tone: "low" | "warn" | "ok"; label: string; valueText: string }) {
  const clamped = Math.max(0, Math.min(100, usedPct));
  const rounded = Math.round((clamped / 100) * BAR_SEGMENTS);
  // Any use shows at least one block, and only a fully used limit fills them all.
  const filled = clamped <= 0 ? 0 : clamped >= 100 ? BAR_SEGMENTS : Math.max(1, Math.min(BAR_SEGMENTS - 1, rounded));
  return (
    <div
      className={`usage-mock-segbar is-${tone}`}
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={valueText}
    >
      {Array.from({ length: BAR_SEGMENTS }, (_, i) => (
        <span key={i} className={`usage-mock-seg${i < filled ? " is-filled" : ""}`} aria-hidden="true" />
      ))}
    </div>
  );
}

const usedText = (leftPct: number) => `${Math.round(100 - leftPct)}% used`;

type CapLimit = Record<string, unknown>;
type CapReading = { limit: CapLimit; capUsd: number | null; spentUsd: number | null };

/** Exact amount for a cap: usdText rounds to whole dollars from $100 up, which would misstate what gets saved. */
function exactUsd(n: number): string {
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 6 })}`;
}

/** "600", "$1,200.50" -> a positive number; anything else is null. */
function parseCapUsd(text: string): number | null {
  const t = text.trim();
  if (!/^\$?(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t.replace(/[$,]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The limits in a project's spendingLimit other than dollars, in words. */
function otherLimitsText(limit: CapLimit): string {
  const units: Record<string, string> = { maxTokens: "tokens", maxUnits: "units of work", maxMinutes: "minutes" };
  return Object.entries(limit)
    .filter(([k, v]) => k !== "maxUsd" && v !== null && v !== undefined)
    .map(([k, v]) => {
      if (typeof v === "number" && units[k]) return `${v.toLocaleString("en-US")} ${units[k]}`;
      return k === "maxTier" ? `${v} model tier at most` : `${k} ${v}`;
    })
    .join(", ");
}

const limitKey = (limit: CapLimit) => JSON.stringify(Object.entries(limit).sort(([a], [b]) => a.localeCompare(b)));
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\.+$/, "");

const errorText = async (res: Response, write = false): Promise<string> => refusalText(res.status, await res.json().catch(() => null), write);

/** The project's whole limit as saved right now. Throws rather than guess: a wrong read would drop the other limits on save. */
async function readProjectCap(projectId: string): Promise<CapReading> {
  const res = await fetch(`${SCHEDULER_STATUS_PATH}?${new URLSearchParams({ project: projectId })}`, { cache: "no-store" });
  if (!res.ok) throw new Error(await errorText(res));
  const entry = parseSchedulerStatus(await res.json())?.projects[projectId.toLowerCase()];
  if (!entry) throw new Error("the server sent no limits for this project");
  const raw: unknown = entry.spendingLimit ?? {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("the saved limit could not be read");
  const limit = raw as CapLimit;
  const spent = (entry as { spend?: { usd?: unknown } }).spend?.usd;
  return {
    limit,
    capUsd: typeof limit.maxUsd === "number" ? limit.maxUsd : null,
    spentUsd: typeof spent === "number" && Number.isFinite(spent) ? spent : null,
  };
}

const capText = (capUsd: number | null) => (capUsd === null ? "no dollar cap" : exactUsd(capUsd));

/** A dollar amount to save, or null to remove the dollar cap. */
type CapReview = { target: number | null; key: string };

/**
 * Set, change or remove one project's dollar cap. Nothing is sent until the second, explicit button. The caps route
 * replaces the whole limit, so the save re-reads it first, carries every other field over, and stops if it changed.
 */
function CapPanel({ projectId, projectName, onClose }: { projectId: string; projectName: string; onClose: () => void }) {
  const titleId = useId();
  const inputId = useId();
  const [reading, setReading] = useState<CapReading | null>(null);
  const [draft, setDraft] = useState("");
  const [review, setReview] = useState<CapReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const pending = useRef(false);
  const alive = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  const load = async () => {
    setError(null);
    try {
      const next = await readProjectCap(projectId);
      if (alive.current) setReading(next);
    } catch (e) {
      if (alive.current) setError(readFailure("Could not read the current cap", messageOf(e)));
    }
  };
  useEffect(() => {
    alive.current = true;
    closeRef.current?.focus();
    void load();
    return () => { alive.current = false; };
    // The panel is keyed by project, so one load per mount is enough.
  }, []);
  // Saving disables the pressed button, which would drop focus to the page and send Escape past this panel.
  useEffect(() => { if (busy) panelRef.current?.focus({ preventScroll: true }); }, [busy]);
  const ready = reading !== null;
  useEffect(() => { if (review) backRef.current?.focus(); else if (ready) inputRef.current?.focus(); }, [review, ready]);

  const startReview = (target: number | null) => {
    setError(null);
    setSaved(null);
    setReview({ target, key: globalThis.crypto?.randomUUID?.() ?? `cap-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const target = parseCapUsd(draft);
    if (target === null) { setSaved(null); setError("Enter a dollar amount above zero, such as 250."); return; }
    if (target === reading?.capUsd) { setSaved(null); setError(`The cap is already ${exactUsd(target)}.`); return; }
    startReview(target);
  };

  const confirm = async () => {
    if (pending.current || !review || !reading) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const { target, key } = review;
    let sent = false;
    try {
      let fresh: CapReading;
      try {
        fresh = await readProjectCap(projectId);
      } catch (e) {
        if (alive.current) setError(`Nothing was changed. Could not re-check the current cap: ${messageOf(e)}.`);
        return;
      }
      if (!alive.current) return; // closed before anything was sent
      if (limitKey(fresh.limit) !== limitKey(reading.limit)) {
        setReading(fresh);
        setReview(null);
        setError(`Nothing was changed. The limits were edited somewhere else and the cap is now ${capText(fresh.capUsd)}. Check it and try again.`);
        return;
      }
      const { maxUsd: _old, ...rest } = fresh.limit;
      const next: CapLimit = target === null ? rest : { ...rest, maxUsd: target };
      let failure: string | null = null;
      sent = true;
      try {
        const res = await fetch(SCHEDULER_CAPS_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: projectId, spendingLimit: Object.keys(next).length ? next : null, idempotencyKey: key }),
        });
        if (!res.ok) failure = await errorText(res, true);
      } catch (e) {
        failure = messageOf(e);
      }
      // Either way, say what is saved now rather than what was asked for.
      const after = await readProjectCap(projectId).catch(() => null);
      if (!alive.current) return;
      if (after) setReading(after);
      const landed = after !== null && limitKey(after.limit) === limitKey(next);
      if (landed || (!failure && !after)) {
        setDraft("");
        setReview(null);
        setSaved(target === null ? `The dollar cap on ${projectName} is removed.` : `${projectName} is now capped at ${exactUsd(target)}.`);
        if (failure) setError(`It was saved, but the server also reported a problem: ${failure}.`);
      } else if (!after) {
        setError(`Could not confirm whether the cap was saved: ${failure}. Close this and open it again to check.`);
      } else {
        setError(`The cap was not saved: ${failure ?? "the server did not keep the change"}. It is still ${capText(after.capUsd)}.`);
        if (limitKey(after.limit) !== limitKey(reading.limit)) setReview(null);
      }
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
      if (sent) window.dispatchEvent(new Event(SCHEDULER_CHANGED_EVENT));
    }
  };

  const others = reading ? otherLimitsText(reading.limit) : "";
  const stopsNow = review?.target != null && reading?.spentUsd != null && review.target <= reading.spentUsd;

  return (
    <section
      className="usage-mock-cap"
      aria-labelledby={titleId}
      aria-busy={busy || (!reading && !error)}
      data-testid="usage-mock-cap"
      data-owns-escape=""
      ref={panelRef}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onClose();
      }}
    >
      <div className="usage-mock-cap-head">
        <h2 id={titleId} className="mock-px usage-mock-sec-title">Spending cap for {projectName}</h2>
        <button ref={closeRef} type="button" className="mock-t" data-testid="usage-mock-cap-close" disabled={busy} onClick={onClose}>Close</button>
      </div>
      {reading ? (
        <p className="usage-mock-cap-line" data-testid="usage-mock-cap-current">
          <strong>{reading.capUsd === null ? "No dollar cap is set on this project." : `Current cap: ${exactUsd(reading.capUsd)}.`}</strong>
          {reading.spentUsd !== null ? ` Spent so far: ${exactUsd(Math.round(reading.spentUsd * 100) / 100)}.` : ""}
          {" The cap counts all spending ever recorded for the project, not one week."}
          {others ? ` Other limits: ${others}.` : ""}
        </p>
      ) : error ? null : <p className="usage-mock-cap-line">Reading the current cap…</p>}

      {!reading ? (
        error ? <button type="button" className="mock-b2" data-testid="usage-mock-cap-retry" onClick={() => void load()}>Try again</button> : null
      ) : review ? (
        <div className="usage-mock-cap-review" data-testid="usage-mock-cap-review">
          <p className="usage-mock-cap-line">
            {review.target === null
              ? `Remove the ${capText(reading.capUsd)} cap from ${projectName}?`
              : `Change ${projectName} from ${capText(reading.capUsd)} to ${exactUsd(review.target)}?`}
            {" "}
            {review.target === null ? null : stopsNow
              ? <strong className="usage-mock-cap-warn">It has already spent that much, so its running work will stop now.</strong>
              : "Its work stops when spending reaches the cap."}
            {others ? " Its other limits stay as they are." : ""}
          </p>
          <div className="usage-mock-cap-actions">
            <button type="button" className="mock-b1" data-testid="usage-mock-cap-confirm" disabled={busy} onClick={() => void confirm()}>
              {busy ? "Saving…" : review.target === null ? "Yes, remove the cap" : `Yes, set ${exactUsd(review.target)}`}
            </button>
            <button ref={backRef} type="button" className="mock-b2" data-testid="usage-mock-cap-back" disabled={busy} onClick={() => { setReview(null); setError(null); }}>Go back</button>
          </div>
        </div>
      ) : (
        <form className="usage-mock-cap-actions" onSubmit={onSubmit}>
          <label htmlFor={inputId}>New cap in dollars</label>
          <input
            ref={inputRef}
            id={inputId}
            className="usage-mock-cap-input"
            data-testid="usage-mock-cap-input"
            inputMode="decimal"
            autoComplete="off"
            value={draft}
            onChange={(e) => { setDraft(e.target.value); setError(null); }}
          />
          <button type="submit" className="mock-b1" data-testid="usage-mock-cap-review-btn">Review cap</button>
          {reading.capUsd !== null && (
            <button type="button" className="mock-b2" data-testid="usage-mock-cap-remove" onClick={() => startReview(null)}>Remove cap</button>
          )}
        </form>
      )}
      <p className="usage-mock-cap-line" role="status" data-testid="usage-mock-cap-saved">{saved}</p>
      {error && <p className="usage-mock-cap-line usage-mock-cap-warn" role="alert" data-testid="usage-mock-cap-error">{error}</p>}
    </section>
  );
}

type UsagePeriod = "all" | "week";

/** Last 7 days of spend per provider, from the usage feed already loaded. Null when the feed has no weekly figure. */
function buildWeekCostRows(data: UsageData): { rows: CostBarItem[]; totalUsd: number } | null {
  const known = (data.providers ?? []).filter((p) => typeof p.spend7dUsd === "number" && Number.isFinite(p.spend7dUsd));
  if (known.length === 0) return null;
  const rows = known
    .filter((p) => p.spend7dUsd > 0)
    .map((p) => ({ key: p.id, label: p.label, usd: p.spend7dUsd }))
    .sort((a, b) => b.usd - a.usd || a.label.localeCompare(b.label));
  return { rows, totalUsd: rows.reduce((s, r) => s + r.usd, 0) };
}

function CostBarsSection({ title, note, footnote, totalUsd, rows, emptyText, testId, onRetry }: {
  title: string;
  /** The period the figures cover. Always on screen, so a weekly view never passes off an all-time total. */
  note: string;
  footnote?: string;
  totalUsd: number | null;
  rows: CostBarItem[];
  emptyText: string;
  testId: string;
  /** Set when the figures could not be read; the empty text then says why. */
  onRetry?: () => void;
}) {
  const [all, setAll] = useState(false);
  const extra = rows.length > COST_ROWS + 1 ? rows.slice(COST_ROWS) : [];
  const shown = all || !extra.length ? rows : rows.slice(0, COST_ROWS);
  const maxUsd = rows.reduce((m, r) => Math.max(m, r.usd), 0);
  return (
    <section data-testid={testId}>
      <div className="usage-mock-sec-head">
        <h2 className="mock-px usage-mock-sec-title">{title}</h2>
        <span className="usage-mock-sec-note" data-testid={`${testId}-period`}>{note}</span>
        <span className="mock-rule" aria-hidden="true" />
        <span className="mock-px usage-mock-sec-total" data-testid={`${testId}-total`}>
          {totalUsd === null ? "—" : usdText(totalUsd)}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="usage-mock-empty" data-testid={`${testId}-empty`}>
          {emptyText}
          {onRetry ? <button type="button" className="mock-t usage-mock-tb-btn" onClick={onRetry}>Try again</button> : null}
        </div>
      ) : (
        <ul className="usage-mock-cost-list">
          {shown.map((row) => {
            const pct = maxUsd > 0 ? Math.max(3, (row.usd / maxUsd) * 100) : 0;
            return (
              <li key={row.key} className="usage-mock-cost-row" data-testid={`${testId}-row`}>
                <span className="usage-mock-cost-label" title={row.label}>{row.label}</span>
                <span className="usage-mock-cost-track" aria-hidden="true">
                  <span className="usage-mock-cost-fill" style={{ width: `${pct}%` }} />
                </span>
                <span className="usage-mock-cost-value">{usdText(row.usd)}</span>
              </li>
            );
          })}
        </ul>
      )}
      {extra.length > 0 ? (
        <button type="button" className="mock-t usage-mock-tb-btn usage-mock-more-rows" data-testid={`${testId}-toggle`} aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show ${extra.length} more (${usdText(extra.reduce((n, r) => n + r.usd, 0))})`}
        </button>
      ) : null}
      {footnote ? <p className="usage-mock-footnote">{footnote}</p> : null}
    </section>
  );
}

function closeAndRefocus(setOpen: (open: boolean) => void, button: RefObject<HTMLButtonElement | null>) {
  setOpen(false);
  button.current?.focus();
}

function LimitsSection({ limits, now }: { limits: LimitEntry[]; now: number }) {
  const staleRows = limits.filter((e) => e.staleReading);
  const resetStaleCount = staleRows.filter((e) => e.resetText === RESET_SINCE_TEXT).length;
  const dedupeReset = resetStaleCount > 1;
  const allStaleReset = dedupeReset && resetStaleCount === staleRows.length;
  return (
    <section data-testid="usage-mock-limits">
      <div className="usage-mock-sec-head">
        <h2 className="mock-px usage-mock-sec-title">Limits</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      {dedupeReset ? (
        <p className="usage-mock-limit-sub usage-mock-reset-note" data-testid="usage-mock-reset-note">
          {allStaleReset
            ? "Old readings have reset since they were taken, waiting for new ones."
            : "Readings marked “reset since” have passed their reset time, waiting for new ones."}
        </p>
      ) : null}

      {limits.length === 0 ? (
        <div className="usage-mock-empty" data-testid="usage-mock-limits-empty">No limit data</div>
      ) : (
        <ul className="usage-mock-limit-list">
          {limits.map((entry) => {
            const rowReset = dedupeReset && entry.resetText === RESET_SINCE_TEXT
              ? (allStaleReset ? "" : "reset since")
              : entry.resetText;
            return (
              <li
                key={entry.key}
                className={`usage-mock-limit-row is-${entry.tone}${entry.staleReading ? " is-stale" : ""}`}
                data-testid="usage-mock-limit-row"
                data-provider={entry.providerId}
                data-has-data={entry.hasFreshData ? "true" : "false"}
                data-stale={entry.staleReading ? "true" : undefined}
              >
                <div className="usage-mock-limit-head">
                  <div className="usage-mock-limit-name">
                    <strong>{entry.providerLabel}</strong>
                    {entry.windowLabel && <span className="usage-mock-limit-win">{entry.windowLabel}</span>}
                  </div>
                  {entry.hasFreshData || entry.staleReading ? (
                    <span className={`mock-px usage-mock-limit-pct is-${entry.tone}`}>{entry.leftText}</span>
                  ) : (
                    <span className="usage-mock-limit-nodata" data-testid="usage-mock-nodata">No limit data</span>
                  )}
                </div>
                {entry.credit ? (
                  <div className="usage-mock-limit-sub">{entry.resetText}</div>
                ) : entry.hasFreshData || entry.staleReading ? (
                  <>
                    <SegmentedBar
                      usedPct={100 - entry.leftPct}
                      tone={entry.tone === "none" ? "ok" : entry.tone}
                      label={`${entry.providerLabel} ${entry.windowLabel}`}
                      valueText={`${usedText(entry.leftPct)}, ${entry.leftText}${entry.staleReading && entry.ageText ? ` (${entry.ageText})` : ""}`}
                    />
                    <div className="usage-mock-limit-sub">
                      {entry.staleReading
                        ? `${usedText(entry.leftPct)} · ${entry.note}${rowReset ? ` · ${rowReset}` : ""}`
                        : <>{usedText(entry.leftPct)} · {entry.resetText}{entry.runsOutAtMs !== null ? <strong> · Runs out {whenEt(entry.runsOutAtMs, now)} at this pace</strong> : null}</>}
                    </div>
                    {entry.blockedNote ? <div className="usage-mock-limit-sub">{entry.blockedNote}</div> : null}
                  </>
                ) : (
                  <div className="usage-mock-limit-sub">{entry.note}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Before the first full reading arrives, or when it never did. The limits come from a quick answer of their own, so they show
 * while the costs are still being added up. */
export function UsageMockEmpty({ error, boxes, now, onRetry }: { error: string | null; boxes: ProviderBox[] | null; now: number; onRetry: () => void }) {
  useStationFrameTitle(useStationMockFrame() ? "Usage: what's left" : null);
  const limits = useMemo(() => (boxes ? buildLimitEntries(boxes, now) : []), [boxes, now]);
  // Giving up waiting is not a failed reading: the server is still adding up, and the next try joins the same count.
  const slow = error !== null && /^timed out/.test(error);
  const why = error?.replace(/\.+$/, "");
  const banner = (title: string, detail: string, failed: boolean) => (
    <div className="usage-mock-banner is-none">
      <div className="usage-mock-banner-copy" role={failed ? "alert" : "status"} data-testid="usage-mock-costs-status">
        <span className="mock-px usage-mock-banner-title">{title}</span>
        <span className="usage-mock-banner-detail">{detail}</span>
      </div>
      {error ? <button type="button" className="mock-b1" data-testid="usage-mock-retry" onClick={onRetry}>Try again</button> : null}
    </div>
  );
  if (!limits.length) {
    return (
      <div className="usage-mock" data-testid="squads-dashboard" data-view="usage-mock-empty" aria-busy={!error}>
        {error ? banner("Usage could not be read", `${why}.`, true) : banner("Reading usage…", "Adding up every run. This can take a minute after a restart.", false)}
      </div>
    );
  }
  const failed = error !== null && !slow;
  return (
    <div className="usage-mock" data-testid="squads-dashboard" data-view="usage-mock-limits-only" aria-busy={!failed}>
      {failed
        ? banner("Costs could not be read", `${why}. Your limits are below.`, true)
        : banner("Still adding up the costs…", slow
          ? "This is taking longer than usual. Your limits are below."
          : "Your limits are below. Costs can take a minute after a restart.", false)}
      <div className="usage-mock-grid">
        <LimitsSection limits={limits} now={now} />
      </div>
    </div>
  );
}

export function UsageMockView({
  data,
  boxes,
  now,
  activeSquad,
  headerProject,
  stale,
  refreshError,
  onRefresh,
  onPickSquad,
  detailsOpen,
  onOpenTab,
  onBackToSummary,
  detailsContent,
}: {
  data: UsageData;
  boxes: ProviderBox[];
  now: number;
  activeSquad: string | null;
  /** The project the shell header names, "" for none, undefined when the host has no such header. */
  headerProject?: string;
  stale: boolean;
  /** Why the last refresh failed; the figures on screen are then the last good ones. */
  refreshError?: string | null;
  onRefresh?: () => void;
  onPickSquad: (next: string | null) => void;
  detailsOpen: boolean;
  onOpenTab: (tab: UsageTab) => void;
  onBackToSummary: () => void;
  detailsContent: ReactNode;
}) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? "Usage: what's left" : null);
  const views = useStationProjects();
  const { status, error: statusError, retry: retryStatus } = useSchedulerStatusForUsage();

  // The header's project. Decide and Home drop ?team=, so the URL only speaks for hosts that pass no project (the phone);
  // it is read on every render because a switch rewrites it without remounting this page.
  const shownProject = headerProject
    ?? (typeof location === "undefined" ? null : new URLSearchParams(location.search).get("team"));
  const pickedProject = shownProject && shownProject !== UNASSIGNED.id ? shownProject : null;
  // A cap goes to the header's project, else to the page's own filter (which is remembered, so it may be an old choice).
  // Never to the first-in-list fallback below.
  const capProjectId = pickedProject || activeSquad || null;

  const currentProjectId = useMemo(() => {
    if (activeSquad) return activeSquad;
    if (pickedProject) return pickedProject;
    if (views[0]?.team.id) return views[0].team.id;
    const firstKey = status ? Object.keys(status.projects)[0] : null;
    return firstKey ?? null;
  }, [activeSquad, pickedProject, views, status]);

  const currentView = useMemo(
    () => (currentProjectId ? views.find((v) => v.team.id.toLowerCase() === currentProjectId.toLowerCase()) : views[0]),
    [views, currentProjectId],
  );

  const overlordId = useMemo(() => {
    const fromView = currentView ? skyZonesFor(currentView).overlord.member?.agent.id : undefined;
    if (fromView) return fromView;
    if (typeof document !== "undefined") {
      return document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId ?? null;
    }
    return null;
  }, [currentView]);

  const limits = useMemo(() => buildLimitEntries(boxes, now), [boxes, now]);
  const summary = useMemo(() => summarizeLimits(limits, now), [limits, now]);
  const noDataCount = limits.filter((l) => !l.hasFreshData && !l.staleReading).length;
  const staleCount = limits.filter((l) => l.staleReading).length;
  const unknownAgeCount = limits.filter((l) => l.staleReading && l.checkedAtMs == null).length;

  const featureCosts = useMemo(
    () => buildFeatureCostRows(status, currentProjectId, views, now),
    [status, currentProjectId, views, now],
  );
  const projectCosts = useMemo(() => buildProjectCostRows(status, views), [status, views]);

  const weekCosts = useMemo(() => buildWeekCostRows(data), [data]);
  const [periodChoice, setPeriodChoice] = useState<UsagePeriod>("all");
  const period: UsagePeriod = weekCosts ? periodChoice : "all";
  // Finished work has a dated cost in the merge records. It answers "this week", and "all time" where the project's own work
  // records carry no spending. The two are never added together.
  const finished = useMemo(
    () => finishedFeatureCosts(data.merged?.units, currentProjectId, period === "week" ? now - 7 * 24 * 3600_000 : 0),
    [data, currentProjectId, period, now],
  );
  const [capOpen, setCapOpen] = useState(false);
  const capButtonRef = useRef<HTMLButtonElement>(null);
  const capHintId = useId();
  // Losing the project closes the panel, so picking another one later does not pop it open again.
  useEffect(() => { if (!capProjectId) setCapOpen(false); }, [capProjectId]);

  const capProjectName = views.find((v) => v.team.id.toLowerCase() === capProjectId?.toLowerCase())?.team.name
    ?? (capProjectId ? squadLabel(capProjectId) : "");
  const projectDisplayName = currentView?.team.name ?? (currentProjectId ? squadLabel(currentProjectId) : "Current project");

  const handleShiftWork = () => {
    if (!overlordId) return;
    prefillOverlordChat(overlordId, shiftWorkDraft(summary, limits));
  };

  const toolbarNote = refreshError
    ? "Could not refresh, showing the last reading"
    : noDataCount > 0
      ? `${noDataCount} ${noDataCount === 1 ? "lacks" : "lack"} limit data`
      : staleCount > 0
        ? unknownAgeCount === staleCount
          ? "Last known, age unknown"
          : unknownAgeCount > 0
            ? `Last known readings (${staleCount} old, ${unknownAgeCount} age unknown)`
            : `Last known readings (${staleCount} old)`
        : `As of ${clockEt(now)}`;

  const useFinished = finished !== null && (period === "week" || featureCosts.rows.length === 0);
  const known = (data.squads ?? []).map((id) => ({ id, view: views.find((v) => v.team.id.toLowerCase() === id.toLowerCase()) }));
  const projectOptions = known.filter((o) => o.view);
  const otherOptions = known.filter((o) => !o.view);

  const moreRef = useRef<HTMLButtonElement>(null);
  const backToSummary = () => { onBackToSummary(); moreRef.current?.focus(); };
  const onDetailsKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    backToSummary();
  };

  const toolbar = (
    <div className="usage-mock-toolbar" role="toolbar" aria-label="Usage controls" data-owns-escape={detailsOpen ? "" : undefined} onKeyDown={detailsOpen ? onDetailsKey : undefined}>
      <div className="usage-mock-toolbar-left">
        {detailsOpen ? (
          <button
            type="button"
            className="mock-t usage-mock-tb-btn"
            data-testid="usage-mock-back"
            onClick={backToSummary}
          >
            ← Summary
          </button>
        ) : null}
        {!detailsOpen && weekCosts ? (
          <label className="usage-mock-squad-label">
            <span className="usage-sr">Spending period</span>
            <select
              className="usage-mock-select"
              data-testid="usage-mock-period"
              aria-label="Spending period"
              value={period}
              onChange={(e) => setPeriodChoice(e.target.value === "week" ? "week" : "all")}
            >
              <option value="all">All time</option>
              <option value="week">This week</option>
            </select>
          </label>
        ) : null}
        {!detailsOpen ? (
          <button
            ref={capButtonRef}
            type="button"
            className="mock-t usage-mock-tb-btn"
            data-testid="usage-mock-set-cap"
            aria-expanded={capOpen && !!capProjectId}
            aria-describedby={capProjectId ? undefined : capHintId}
            disabled={!capProjectId}
            onClick={() => setCapOpen((open) => !open)}
          >
            Set a cap
          </button>
        ) : null}
        {!detailsOpen && !capProjectId ? (
          <span id={capHintId} className="usage-mock-toolbar-note" data-testid="usage-mock-cap-hint">Pick a project first</span>
        ) : null}
        <button
          type="button"
          className={`mock-t usage-mock-tb-btn${detailsOpen ? " is-active" : ""}`}
          data-testid="usage-mock-routing"
          onClick={() => onOpenTab("routing")}
        >
          Model routing
        </button>
        {data.squads && data.squads.length > 0 && (
          <label className="usage-mock-squad-label">
            <span className="usage-sr">Project filter</span>
            <select
              className="usage-mock-select"
              data-testid="usage-mock-squad-select"
              aria-label="Project filter"
              value={activeSquad ?? ""}
              onChange={(e) => onPickSquad(e.target.value || null)}
            >
              <option value="">All projects</option>
              {projectOptions.map(({ id, view }) => <option key={id} value={id}>{view!.team.name}</option>)}
              {otherOptions.length > 0 && (
                <optgroup label="Other names in the usage logs">
                  {otherOptions.map(({ id }) => <option key={id} value={id}>{squadLabel(id)}</option>)}
                </optgroup>
              )}
            </select>
          </label>
        )}
        <button
          ref={moreRef}
          type="button"
          className="mock-t usage-mock-tb-btn"
          data-testid="usage-mock-more"
          onClick={() => onOpenTab(detailsOpen ? "overview" : "providers")}
        >
          {detailsOpen ? "Overview details" : "All details"}
        </button>
      </div>
      <span className="usage-mock-toolbar-note is-status" title={refreshError ? `${toolbarNote}: ${refreshError}` : toolbarNote} data-testid="usage-mock-toolbar-note">{toolbarNote}</span>
      {refreshError && onRefresh ? <button type="button" className="mock-t usage-mock-tb-btn" data-testid="usage-mock-refresh" onClick={onRefresh}>Try again</button> : null}
    </div>
  );

  return (
    <div
      className={`usage-mock${stale ? " is-stale" : ""}`}
      data-testid="squads-dashboard"
      data-view="usage-mock"
      aria-busy={stale}
    >
      {inMockFrame ? <StationSubbar>{toolbar}</StationSubbar> : toolbar}

      {detailsOpen ? (
        <div className="usage-mock-details" data-testid="usage-mock-details" data-owns-escape="" onKeyDown={onDetailsKey}>
          {detailsContent}
        </div>
      ) : (
        <>
          {capOpen && capProjectId ? (
            <CapPanel
              key={capProjectId.toLowerCase()}
              projectId={capProjectId}
              projectName={capProjectName}
              onClose={() => closeAndRefocus(setCapOpen, capButtonRef)}
            />
          ) : null}
          <div
            className={`usage-mock-banner is-${summary.tone}`}
            data-testid="usage-mock-banner"
          >
            <div className="usage-mock-banner-copy">
              <span className="mock-px usage-mock-banner-title" data-testid="usage-mock-banner-title">{summary.headline}</span>
              <span className="usage-mock-banner-detail">{summary.detail}</span>
              {summary.tip ? <strong className="usage-mock-banner-tip" data-testid="usage-mock-banner-tip">{summary.tip}</strong> : null}
            </div>
            <button
              type="button"
              className="mock-b1 usage-mock-shift-btn"
              data-testid="usage-mock-shift-btn"
              disabled={!overlordId}
              title={overlordId ? "Prefill Overlord chat without sending" : "Overlord chat is not available"}
              onClick={handleShiftWork}
            >
              Ask Overlord to shift work
            </button>
          </div>

          <div className="usage-mock-grid">
            <LimitsSection limits={limits} now={now} />

            <div className="usage-mock-right">
              <CostBarsSection
                key={`features-${currentProjectId ?? ""}-${period}`}
                title="Cost per feature"
                footnote={useFinished ? `Work finished ${monthDayEt(finished.fromMs)} to ${monthDayEt(finished.toMs)}. ${finished.behindCount ? `The total includes ${usdText(finished.behindUsd)} of behind-the-scenes work (${finished.behindCount.toLocaleString("en-US")} ${finished.behindCount === 1 ? "piece" : "pieces"}), not listed. ` : ""}Features still being built are not counted.` : undefined}
                note={useFinished && period === "week" ? "Last 7 days" : useFinished ? "Finished work" : "All time"}
                totalUsd={useFinished ? finished.totalUsd : featureCosts.totalUsd}
                rows={useFinished ? finished.rows : featureCosts.rows}
                emptyText={useFinished ? "Only behind-the-scenes work was finished in this time."
                    : statusError && !status ? readFailure("Could not read feature costs", statusError)
                    : !status ? "Reading feature costs…" : `No feature spend recorded yet for ${projectDisplayName}.`}
                onRetry={!useFinished && statusError && statusError !== OWNER_ONLY_READ && !status ? retryStatus : undefined}
                testId="usage-mock-feature-costs"
              />
              {period === "week" && weekCosts ? (
                <CostBarsSection
                  title="By provider"
                  note={`Last 7 days, ${data.squad ? squadLabel(data.squad) : "all projects"}`}
                  footnote={useFinished
                    ? "From the provider usage logs. This also counts work that is not finished yet."
                    : "From the provider usage logs. No finished feature has a dated cost this week, so cost per feature stays an all-time total."}
                  totalUsd={weekCosts.totalUsd}
                  rows={weekCosts.rows}
                  emptyText="No spend in the last 7 days."
                  testId="usage-mock-week-costs"
                />
              ) : (
                <CostBarsSection
                  title="All projects"
                  note="All time"
                  totalUsd={projectCosts.totalUsd}
                  rows={projectCosts.rows}
                  emptyText={status ? "No project spend recorded yet." : statusError ? readFailure("Could not read project costs", statusError) : "Reading project costs…"}
                  testId="usage-mock-project-costs"
                />
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
