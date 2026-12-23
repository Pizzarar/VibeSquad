import { useEffect, useMemo, useState, type ReactNode } from "react";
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
import {
  boxLimitStale,
  squadLabel,
  usdText,
  type BoxBar,
  type ProviderBox,
  type ProviderLimit,
  type UsageData,
  type UsageTab,
} from "./usageHelpers";
import "./usageMock.css";

const BAR_SEGMENTS = 28;
const MAX_FEATURE_ROWS = 8;

const WINDOW_DISPLAY: Record<string, string> = {
  "5h": "5-hour",
  weekly: "weekly",
  daily: "daily",
  monthly: "monthly",
  session: "session",
};

const etResetFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});

const etClockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "numeric",
  minute: "2-digit",
});

const etMonthDayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
});

function formatEtReset(resetsAt: string | null | undefined, now: number, fallback: string): string {
  const ms = resetsAt ? Date.parse(resetsAt) : NaN;
  if (!Number.isFinite(ms)) return fallback ? fallback.replace(/^resets /, "Resets ") : "Reset unknown";
  const diff = ms - now;
  if (diff > 0 && diff < 6 * 3600_000) {
    const mins = Math.max(1, Math.round(diff / 60_000));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    const span = h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
    return `Resets in ${span} (${etClockFmt.format(ms)} ET)`;
  }
  if (diff > 0 && diff > 7 * 24 * 3600_000) {
    return `Resets ${etMonthDayFmt.format(ms)}, ${etClockFmt.format(ms)} ET`;
  }
  return `Resets ${etResetFmt.format(ms)} ET`;
}

function formatEtAsOf(now: number): string {
  return `As of ${etClockFmt.format(now)} ET`;
}

function limitTone(leftPct: number, capped: boolean): "low" | "warn" | "ok" {
  if (capped || leftPct <= 20) return "low";
  if (leftPct <= 45) return "warn";
  return "ok";
}

function matchLimit(box: ProviderBox, bar: BoxBar): ProviderLimit | undefined {
  return box.row.limits.find((l) => `${l.provider}|${l.window}` === bar.key);
}

type MockLimitEntry = {
  key: string;
  providerId: string;
  providerLabel: string;
  windowLabel: string;
  hasFreshData: boolean;
  leftPct: number;
  leftText: string;
  capped: boolean;
  resetText: string;
  etaText: string;
  staleNote: string;
  tone: "low" | "warn" | "ok" | "none";
};

function buildMockLimits(boxes: readonly ProviderBox[], now: number): MockLimitEntry[] {
  const entries: MockLimitEntry[] = [];
  for (const box of boxes) {
    if (box.status === "off" || box.status === "not installed") continue;
    const ownLimits = box.bars.filter((b) => b.kind === "limit");
    const freshBars = ownLimits.filter((b) => !b.stale);
    const hasStaleOnly = ownLimits.length > 0 && freshBars.length === 0;

    if (freshBars.length === 0) {
      // Check billing sub-accounts for fresh limit windows before reporting "No limit data".
      const subFresh: { subLabel: string; bar: BoxBar; limit?: ProviderLimit }[] = [];
      for (const sub of box.subs) {
        for (const bar of sub.bars) {
          if (bar.kind === "limit" && !bar.stale) {
            const limit = box.row.subAccounts
              ?.flatMap((a) => a.limits ?? [])
              .find((l) => `${l.provider}|${l.window}` === bar.key);
            subFresh.push({ subLabel: sub.label, bar, limit });
          }
        }
      }
      if (subFresh.length > 0) {
        for (const sf of subFresh) {
          const leftPct = Math.max(0, Math.min(100, sf.bar.leftPct));
          entries.push({
            key: `${box.id}|${sf.subLabel}|${sf.bar.key}`,
            providerId: box.id,
            providerLabel: sf.subLabel,
            windowLabel: WINDOW_DISPLAY[sf.bar.window] ?? sf.bar.window,
            hasFreshData: true,
            leftPct,
            leftText: sf.bar.leftText,
            capped: sf.bar.capped,
            resetText: formatEtReset(sf.limit?.resetsAt, now, sf.bar.resetText),
            etaText: sf.bar.etaText,
            staleNote: "",
            tone: limitTone(leftPct, sf.bar.capped),
          });
        }
        continue;
      }

      const staleCheck = box.row.limits.some((l) => boxLimitStale(l, now));
      entries.push({
        key: `${box.id}|nodata`,
        providerId: box.id,
        providerLabel: box.label,
        windowLabel: "",
        hasFreshData: false,
        leftPct: 0,
        leftText: "No limit data",
        capped: false,
        resetText: "",
        etaText: "",
        staleNote: hasStaleOnly || staleCheck ? "Last reading is stale" : (box.why || "Waiting for a fresh reading"),
        tone: "none",
      });
      continue;
    }

    for (const bar of freshBars) {
      const limit = matchLimit(box, bar);
      const leftPct = Math.max(0, Math.min(100, bar.leftPct));
      entries.push({
        key: `${box.id}|${bar.key}`,
        providerId: box.id,
        providerLabel: box.label,
        windowLabel: WINDOW_DISPLAY[bar.window] ?? bar.window,
        hasFreshData: true,
        leftPct,
        leftText: bar.leftText,
        capped: bar.capped,
        resetText: formatEtReset(limit?.resetsAt, now, bar.resetText),
        etaText: bar.etaText,
        staleNote: "",
        tone: limitTone(leftPct, bar.capped),
      });
    }
  }
  // Fresh limits first sorted tightest-first (lowest % left); "No limit data" rows follow at bottom.
  entries.sort((a, b) => {
    if (a.hasFreshData !== b.hasFreshData) return a.hasFreshData ? -1 : 1;
    if (a.hasFreshData) return a.leftPct - b.leftPct || a.providerLabel.localeCompare(b.providerLabel);
    return a.providerLabel.localeCompare(b.providerLabel);
  });
  return entries;
}

type CostBarItem = {
  key: string;
  label: string;
  usd: number;
};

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

  if (rawRows.length <= MAX_FEATURE_ROWS) {
    return { rows: rawRows, totalUsd };
  }
  const head = rawRows.slice(0, MAX_FEATURE_ROWS - 1);
  const rest = rawRows.slice(MAX_FEATURE_ROWS - 1);
  const restSum = rest.reduce((s, r) => s + r.usd, 0);
  return {
    rows: [...head, { key: "__more__", label: `${rest.length} more features`, usd: restSum }],
    totalUsd,
  };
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

function useSchedulerStatusForUsage(): SchedulerStatus | null {
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      void fetch(SCHEDULER_STATUS_PATH, { cache: "no-store" })
        .then(async (res) => (res.ok ? parseSchedulerStatus(await res.json()) : null))
        .then((next) => { if (alive && next) setStatus(next); })
        .catch(() => { /* leave previous status */ });
    };
    load();
    const onChanged = () => load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      alive = false;
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, []);
  return status;
}

function SegmentedBar({ leftPct, tone, label, valueText }: { leftPct: number; tone: "low" | "warn" | "ok"; label: string; valueText: string }) {
  const clamped = Math.max(0, Math.min(100, leftPct));
  const rawFilled = Math.round((clamped / 100) * BAR_SEGMENTS);
  const filled = clamped > 0 ? Math.max(1, rawFilled) : 0;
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

function CostBarsSection({ title, totalUsd, rows, emptyText, testId }: {
  title: string;
  totalUsd: number | null;
  rows: CostBarItem[];
  emptyText: string;
  testId: string;
}) {
  const maxUsd = rows.reduce((m, r) => Math.max(m, r.usd), 0);
  return (
    <section className="usage-mock-cost-section" data-testid={testId}>
      <div className="usage-mock-sec-head">
        <h2 className="mock-px usage-mock-sec-title">{title}</h2>
        <span className="mock-rule" aria-hidden="true" />
        <span className="mock-px usage-mock-sec-total" data-testid={`${testId}-total`}>
          {totalUsd === null ? "—" : usdText(totalUsd)}
        </span>
      </div>
      {rows.length === 0 ? (
        <div className="usage-mock-empty" data-testid={`${testId}-empty`}>{emptyText}</div>
      ) : (
        <ul className="usage-mock-cost-list">
          {rows.map((row) => {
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
    </section>
  );
}

export function UsageMockView({
  data,
  boxes,
  now,
  activeSquad,
  stale,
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
  stale: boolean;
  onPickSquad: (next: string | null) => void;
  detailsOpen: boolean;
  onOpenTab: (tab: UsageTab) => void;
  onBackToSummary: () => void;
  detailsContent: ReactNode;
}) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? "Usage: what's left" : null);
  const views = useStationProjects();
  const status = useSchedulerStatusForUsage();

  const urlTeam = useMemo(() => {
    try { return new URLSearchParams(location.search).get("team"); } catch { return null; }
  }, []);

  const currentProjectId = useMemo(() => {
    if (activeSquad) return activeSquad;
    if (urlTeam) return urlTeam;
    if (views[0]?.team.id) return views[0].team.id;
    const firstKey = status ? Object.keys(status.projects)[0] : null;
    return firstKey ?? null;
  }, [activeSquad, urlTeam, views, status]);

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

  const limits = useMemo(() => buildMockLimits(boxes, now), [boxes, now]);
  const freshLimits = useMemo(() => limits.filter((l) => l.hasFreshData), [limits]);
  const noDataCount = limits.length - freshLimits.length;

  const urgentLimit = useMemo(() => {
    if (freshLimits.length === 0) return null;
    return [...freshLimits].sort((a, b) => a.leftPct - b.leftPct)[0];
  }, [freshLimits]);

  const featureCosts = useMemo(
    () => buildFeatureCostRows(status, currentProjectId, views, now),
    [status, currentProjectId, views, now],
  );
  const projectCosts = useMemo(() => buildProjectCostRows(status, views), [status, views]);

  const projectDisplayName = currentView?.team.name ?? (currentProjectId ? squadLabel(currentProjectId) : "Current project");

  const handleShiftWork = () => {
    if (!overlordId) return;
    const detail = urgentLimit
      ? `${urgentLimit.providerLabel} ${urgentLimit.windowLabel} is at ${urgentLimit.leftText}${urgentLimit.resetText ? ` (${urgentLimit.resetText})` : ""}.`
      : "Provider limits currently have no fresh reading.";
    const prompt = `Check usage and shift upcoming work away from the tightest limit. ${detail}`;
    prefillOverlordChat(overlordId, prompt);
  };

  const bannerHeadline = urgentLimit
    ? (urgentLimit.capped ? `${urgentLimit.providerLabel} is capped` : `${urgentLimit.providerLabel} runs out first`)
    : "No fresh limit data yet";

  const bannerDetail = urgentLimit
    ? (urgentLimit.capped
      ? `${urgentLimit.windowLabel} limit reached. ${urgentLimit.resetText}.`
      : urgentLimit.etaText
        ? `${urgentLimit.windowLabel} window at ${urgentLimit.leftText} · ${urgentLimit.etaText}. ${urgentLimit.resetText}.`
        : `${urgentLimit.windowLabel} window has ${urgentLimit.leftText}. ${urgentLimit.resetText}.`)
    : "No provider has reported a fresh limit reading yet.";

  const toolbarNote = noDataCount > 0
    ? `${noDataCount} ${noDataCount === 1 ? "provider has" : "providers have"} no limit data`
    : formatEtAsOf(now);

  const toolbar = (
    <div className="usage-mock-toolbar" role="toolbar" aria-label="Usage controls">
      <div className="usage-mock-toolbar-left">
        {detailsOpen ? (
          <button
            type="button"
            className="mock-t usage-mock-tb-btn"
            data-testid="usage-mock-back"
            onClick={onBackToSummary}
          >
            ← Summary
          </button>
        ) : null}
        {data.squads && data.squads.length > 0 && (
          <label className="usage-mock-squad-label">
            <span className="usage-sr">Squad filter</span>
            <select
              className="usage-mock-select"
              data-testid="usage-mock-squad-select"
              aria-label="Squad filter"
              value={activeSquad ?? ""}
              onChange={(e) => onPickSquad(e.target.value || null)}
            >
              <option value="">All squads</option>
              {data.squads.map((id) => (
                <option key={id} value={id}>{squadLabel(id)}</option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className={`mock-t usage-mock-tb-btn${detailsOpen ? " is-active" : ""}`}
          data-testid="usage-mock-routing"
          onClick={() => onOpenTab("routing")}
        >
          Model routing
        </button>
        <button
          type="button"
          className="mock-t usage-mock-tb-btn"
          data-testid="usage-mock-more"
          onClick={() => onOpenTab(detailsOpen ? "overview" : "providers")}
        >
          {detailsOpen ? "Overview details" : "More"}
        </button>
      </div>
      <span className="usage-mock-toolbar-note" data-testid="usage-mock-toolbar-note">{toolbarNote}</span>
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
        <div className="usage-mock-details" data-testid="usage-mock-details">
          {detailsContent}
        </div>
      ) : (
        <>
          <div
            className={`usage-mock-banner${urgentLimit ? ` is-${urgentLimit.tone}` : " is-none"}`}
            data-testid="usage-mock-banner"
          >
            <div className="usage-mock-banner-copy">
              <span className="mock-px usage-mock-banner-title" data-testid="usage-mock-banner-title">{bannerHeadline}</span>
              <span className="usage-mock-banner-detail">{bannerDetail}</span>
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
            <section className="usage-mock-limits" data-testid="usage-mock-limits">
              <div className="usage-mock-sec-head">
                <h2 className="mock-px usage-mock-sec-title">Limits</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>

              {limits.length === 0 ? (
                <div className="usage-mock-empty" data-testid="usage-mock-limits-empty">No limit data</div>
              ) : (
                <ul className="usage-mock-limit-list">
                  {limits.map((entry) => (
                    <li
                      key={entry.key}
                      className={`usage-mock-limit-row is-${entry.tone}`}
                      data-testid="usage-mock-limit-row"
                      data-provider={entry.providerId}
                      data-has-data={entry.hasFreshData ? "true" : "false"}
                    >
                      <div className="usage-mock-limit-head">
                        <div className="usage-mock-limit-name">
                          <strong>{entry.providerLabel}</strong>
                          {entry.windowLabel && <span className="usage-mock-limit-win">{entry.windowLabel}</span>}
                        </div>
                        {entry.hasFreshData ? (
                          <span className={`mock-px usage-mock-limit-pct is-${entry.tone}`}>{entry.leftText}</span>
                        ) : (
                          <span className="usage-mock-limit-nodata" data-testid="usage-mock-nodata">No limit data</span>
                        )}
                      </div>
                      {entry.hasFreshData ? (
                        <>
                          <SegmentedBar
                            leftPct={entry.leftPct}
                            tone={entry.tone === "none" ? "ok" : entry.tone}
                            label={`${entry.providerLabel} ${entry.windowLabel}`}
                            valueText={entry.leftText}
                          />
                          <div className="usage-mock-limit-sub">
                            {entry.resetText}
                            {entry.etaText ? ` · ${entry.etaText}` : ""}
                          </div>
                        </>
                      ) : (
                        <div className="usage-mock-limit-sub">{entry.staleNote}</div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="usage-mock-right">
              <CostBarsSection
                title="Cost per feature"
                totalUsd={featureCosts.totalUsd}
                rows={featureCosts.rows}
                emptyText={`No feature spend recorded yet for ${projectDisplayName}.`}
                testId="usage-mock-feature-costs"
              />
              <CostBarsSection
                title="All projects"
                totalUsd={projectCosts.totalUsd}
                rows={projectCosts.rows}
                emptyText="No project spend recorded yet."
                testId="usage-mock-project-costs"
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
