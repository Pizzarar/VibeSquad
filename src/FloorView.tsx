// Floor: live per-project Timeline view.
// Pure rendering over buildFloorModel (src/floorLogic.ts).
// Zero Try buttons, zero jump-button rows, zero per-feature spend.
// One shared clock runs while mounted and visible; activity cues freeze when disconnected.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  FLOOR_NEXT_BUCKET_LABELS,
  buildFloorModel,
  diffStateSignatures,
  formatAccountFuelLine,
  formatLastActiveLabel,
  formatSyncAge,
  formatUnblockAgeLabel,
  mapColsCount,
  type FloorChunk,
  type FloorInspectorTarget,
  type FloorMapTile,
  type FloorNextBucket,
  type FloorNextCounts,
  type FloorStripChip,
  type FloorTileTone,
  type FloorUnblockItem,
} from "./floorLogic";
import {
  SESSION_ONLY_DISMISS_NOTICE,
  dismissManyLocal,
  isLocallyHidden,
  subscribeAttentionLocal,
  undismissLocal,
} from "./attentionLocal";
import type { ActionableItem } from "./featureTimelineLogic";
import type { TimelineDecideTarget } from "./FeatureGantt";
import type { FeatureGroupsExtra } from "./featureGroups";
import { formatDurationShort, type FeatureTimelineTiming } from "./featureTimelineTiming";
import { homeLimitsRows } from "./homePortfolio";
import type { SchedulerStatus } from "./shellV2Logic";
import type { TeamView } from "./teams";
import type { TimelinePromise } from "./timelinePromiseLogic";
import { captureFocusReturn, restoreFocusReturn } from "./ctxMenuLogic";
import { isTypingTarget } from "./squadFloorLogic";
import { providerBoxes, USAGE_LIMITS_URL, type UsageLimits } from "./usageHelpers";
import { SuiteProgressRow } from "./SuiteProgress.tsx";
import { matchSuiteProgressForSelection, projectTimingForSuiteMatch, useSuiteProgress, type MatchedSuiteProgress } from "./suiteProgressStore.ts";
import type { PaseoAgent } from "./agentTypes.ts";
import type { FeatureRow } from "./featureTimelineLogic.ts";
import { formatIncompleteProposalsNote, formatProposalsErrorNote, resolveSkippedLaneLabels } from "./proposalsWaiting";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import { FloorSupervisionView } from "./FloorSupervisionView";
import { buildFloorSupervision } from "./floorSupervision";
import { FloorHistorySplitView } from "./FloorHistorySplitView";
import {
  buildFloorHistorySplit,
  isConfirmedLiveTile,
  resolveSplitSuiteMatch,
  type FloorOutcomeItem,
  type FloorSplitTab,
} from "./floorHistorySplit";
import "./floor.css";

function hasOtherOpenOverlay(ownDrawer: HTMLElement | null): boolean {
  const candidates = document.querySelectorAll('dialog[open], [aria-modal="true"], .modal-back, [role="dialog"], [role="menu"]');
  for (const el of candidates) {
    if (el === ownDrawer || ownDrawer?.contains(el)) continue;
    const visible = typeof el.checkVisibility === "function" ? el.checkVisibility() : el.getClientRects().length > 0;
    if (visible) return true;
  }
  return false;
}

export type FloorViewProps = {
  timing: FeatureTimelineTiming;
  groupsExtra?: FeatureGroupsExtra;
  status: SchedulerStatus | null;
  projectId: string;
  projectName: string;
  views: readonly TeamView[];
  promises?: readonly TimelinePromise[];
  disconnected: boolean;
  lastSyncedMs: number | null;
  canEdit: boolean;
  promiseSwitch?: ReactNode;
  onRetry?: () => void;
  onOpenFeature?: (featureKey: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenDecide?: (target?: TimelineDecideTarget) => void;
  onAskOverlord?: (text?: string) => void;
  /** True when the viewer is the owner and may poll the owner-only suite-progress feed. */
  suiteEnabled?: boolean;
  /** Non-null when pending proposals are incomplete (skipped lane checkouts) or failed to refresh. */
  proposalsIncomplete?: {
    skippedLanes: readonly string[];
    lastCompleteAt: number | null;
    error?: boolean;
    knownCount?: number;
    hasStaleRows?: boolean;
  } | null;
};

type ListDrawerKind = "moving" | "next" | "done" | "checking" | "ready" | null;
type NextDrawerFilter = "all" | FloorNextBucket;

function formatNextSplitMeta(ns: FloorNextCounts): string {
  const parts = [`${FLOOR_NEXT_BUCKET_LABELS.ready} ${ns.ready}`];
  if (ns.held > 0) parts.push(`${FLOOR_NEXT_BUCKET_LABELS.held} ${ns.held}`);
  if (ns.waiting > 0) parts.push(`${FLOOR_NEXT_BUCKET_LABELS.waiting} ${ns.waiting}`);
  if (ns.owner > 0) parts.push(`${FLOOR_NEXT_BUCKET_LABELS.owner} ${ns.owner}`);
  if (ns.unknown > 0) parts.push(`${FLOOR_NEXT_BUCKET_LABELS.unknown} ${ns.unknown}`);
  return parts.join(" · ");
}

function useAccountFuel(minuteBucket: number) {
  const [limits, setLimits] = useState<UsageLimits | null>(null);
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const load = async () => {
      try {
        const res = await fetch(USAGE_LIMITS_URL, { cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const json = (await res.json()) as UsageLimits;
        if (alive && Array.isArray(json?.providers)) setLimits(json);
      } catch {
        // Silently leave fuel blank when unavailable; never invent numbers.
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 60_000);
    return () => {
      alive = false;
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  return useMemo(() => {
    if (!limits?.providers?.length) return null;
    const rows = homeLimitsRows(providerBoxes(limits.providers, minuteBucket * 60_000), 3);
    if (!rows.length) return null;
    return { rows, line: formatAccountFuelLine(rows) };
  }, [limits, minuteBucket]);
}

function useElementSize<T extends HTMLElement>() {
  const [el, setEl] = useState<T | null>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const ref = useCallback((node: T | null) => {
    setEl(node);
  }, []);
  useEffect(() => {
    if (!el) {
      setSize(prev => (prev.w === 0 && prev.h === 0 ? prev : { w: 0, h: 0 }));
      return;
    }
    const update = () => {
      const nextW = Math.round(el.clientWidth);
      const nextH = Math.round(el.clientHeight);
      setSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [ref, size] as const;
}

function decideTargetForItem(insp: FloorInspectorTarget, item: ActionableItem): TimelineDecideTarget {
  if (item.kind === "held-work") {
    return { kind: "held-work", workId: item.id, askId: `held:${item.id}`, key: insp.rowKey ?? item.id };
  }
  if (item.kind === "blocked-unit") {
    return { kind: "blocked-work", workId: item.id, askId: `blocked:${item.id}`, key: insp.rowKey ?? item.id };
  }
  return { askId: item.id, key: insp.rowKey ?? item.id };
}

function decideTargetFor(insp: FloorInspectorTarget): TimelineDecideTarget | undefined {
  if (insp.decideKind === "proposal" && insp.rowKey) {
    return { kind: "proposal", askId: insp.rowKey, key: insp.rowKey };
  }
  if (insp.actionableItem) return decideTargetForItem(insp, insp.actionableItem);
  if (insp.workId) return { workId: insp.workId, key: insp.rowKey ?? insp.workId };
  return undefined;
}

function shortChoiceLabel(item: ActionableItem): string {
  const raw = item.text.trim().replace(/\s+/g, " ");
  const label = raw || item.id;
  return label.length > 28 ? `${label.slice(0, 27).trimEnd()}…` : label;
}

function ChunkStrip({ chunks, title }: { chunks: readonly FloorChunk[]; title?: string | null }) {
  if (!chunks.length) return null;
  return (
    <div className="floor-chunks" title={title ?? undefined} aria-label={title ?? undefined} aria-hidden={!title}>
      {chunks.map(ch => (
        <span
          key={ch.key}
          className={`floor-chunk state-${ch.state}`}
          title={title ?? ch.label}
          style={ch.weight ? { flexGrow: ch.weight, flexBasis: 0 } : undefined}
        >
          {ch.state === "rework" && (
            <span className="floor-rework-badge">{`r${ch.reworkCount ?? 2}`}</span>
          )}
        </span>
      ))}
    </div>
  );
}

function formatLiveDuration(sinceAt: number | null, fallback: string | null, activityNow: number): string | null {
  if (sinceAt !== null && Number.isFinite(sinceAt)) {
    return formatDurationShort(Math.max(0, activityNow - sinceAt));
  }
  return fallback;
}

function densityClass(count: number, cols: number): string {
  const rows = Math.ceil(count / Math.max(1, cols));
  if (rows <= 1) return "is-spacious";
  if (rows === 2) return "is-roomy";
  if (rows >= 6) return "is-compact";
  return "";
}

function signatureKey(sigs: Readonly<Record<string, string>>): string {
  return Object.entries(sigs)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function computeChipFit(
  chipWidths: readonly number[],
  availableWidth: number,
  gap = 5,
  moreBtnReserve = 94,
): { visibleCount: number; hiddenCount: number; truncateFirst: boolean } {
  const total = chipWidths.length;
  if (total === 0) return { visibleCount: 0, hiddenCount: 0, truncateFirst: false };
  if (availableWidth <= 0) return { visibleCount: total, hiddenCount: 0, truncateFirst: false };

  let fullWidth = 0;
  for (let i = 0; i < total; i++) {
    fullWidth += chipWidths[i] + (i > 0 ? gap : 0);
  }
  if (fullWidth <= availableWidth) {
    return { visibleCount: total, hiddenCount: 0, truncateFirst: false };
  }

  const budget = Math.max(0, availableWidth - moreBtnReserve - gap);
  let used = 0;
  let count = 0;
  for (let i = 0; i < total; i++) {
    const needed = chipWidths[i] + (count > 0 ? gap : 0);
    if (used + needed <= budget) {
      used += needed;
      count++;
    } else {
      break;
    }
  }
  if (count === 0) {
    // Either truncate the first chip cleanly beside "+N more", or show only "+N more" if ultra-narrow.
    if (budget >= 96) {
      return { visibleCount: 1, hiddenCount: total - 1, truncateFirst: true };
    }
    return { visibleCount: 0, hiddenCount: total, truncateFirst: false };
  }
  return { visibleCount: count, hiddenCount: total - count, truncateFirst: false };
}

function FinishStrip({
  checking,
  ready,
  onOpenInspector,
  onOpenMore,
}: {
  checking: readonly FloorStripChip[];
  ready: readonly FloorStripChip[];
  onOpenInspector: (targetKey: string) => void;
  onOpenMore: (kind: "checking" | "ready") => void;
}) {
  const [stripRef, stripSize] = useElementSize<HTMLElement>();
  const chkMeasureRef = useRef<HTMLDivElement | null>(null);
  const rdyMeasureRef = useRef<HTMLDivElement | null>(null);
  const chkLabelRef = useRef<HTMLSpanElement | null>(null);
  const rdyLabelRef = useRef<HTMLSpanElement | null>(null);
  const [widths, setWidths] = useState<{
    chk: number[];
    rdy: number[];
    chkLbl: number;
    rdyLbl: number;
  }>({ chk: [], rdy: [], chkLbl: 74, rdyLbl: 54 });

  useLayoutEffect(() => {
    const measure = (el: HTMLElement | null) =>
      el ? Array.from(el.children).map(c => Math.ceil((c as HTMLElement).getBoundingClientRect().width)) : [];
    const next = {
      chk: measure(chkMeasureRef.current),
      rdy: measure(rdyMeasureRef.current),
      chkLbl: Math.ceil(chkLabelRef.current?.getBoundingClientRect().width ?? 74),
      rdyLbl: Math.ceil(rdyLabelRef.current?.getBoundingClientRect().width ?? 54),
    };
    setWidths(prev => {
      if (
        prev.chkLbl === next.chkLbl
        && prev.rdyLbl === next.rdyLbl
        && prev.chk.length === next.chk.length
        && prev.rdy.length === next.rdy.length
        && prev.chk.every((w, i) => w === next.chk[i])
        && prev.rdy.every((w, i) => w === next.rdy[i])
      ) {
        return prev;
      }
      return next;
    });
  }, [checking, ready, stripSize.w]);

  const w = stripSize.w;
  const stacked = w > 0 && w < 620;
  const showNote = w >= 1220;
  const padX = 24; // left+right padding + border
  const noteReserve = showNote ? 310 : 0;
  const arrowReserve = 34; // arrow + gaps
  const emptyChipW = 46;
  const stageGap = 7;

  let chkBudget = 0;
  let rdyBudget = 0;
  if (w > 0) {
    if (stacked) {
      chkBudget = Math.max(0, w - padX - widths.chkLbl - stageGap - 8);
      rdyBudget = Math.max(0, w - padX - widths.rdyLbl - stageGap - 8);
    } else {
      const totalChipsSpace = Math.max(
        0,
        w - padX - widths.chkLbl - widths.rdyLbl - stageGap * 2 - arrowReserve - noteReserve - 36,
      );
      if (checking.length === 0 && ready.length === 0) {
        chkBudget = emptyChipW;
        rdyBudget = emptyChipW;
      } else if (checking.length === 0) {
        chkBudget = emptyChipW;
        rdyBudget = Math.max(0, totalChipsSpace - emptyChipW);
      } else if (ready.length === 0) {
        rdyBudget = emptyChipW;
        chkBudget = Math.max(0, totalChipsSpace - emptyChipW);
      } else {
        // Split proportionally to demand while giving each side a fair floor.
        const chkNeed = widths.chk.reduce((s, x) => s + x + 5, 0);
        const rdyNeed = widths.rdy.reduce((s, x) => s + x + 5, 0);
        const half = totalChipsSpace / 2;
        if (chkNeed <= half) {
          chkBudget = chkNeed;
          rdyBudget = Math.max(0, totalChipsSpace - chkNeed);
        } else if (rdyNeed <= half) {
          rdyBudget = rdyNeed;
          chkBudget = Math.max(0, totalChipsSpace - rdyNeed);
        } else {
          chkBudget = half;
          rdyBudget = half;
        }
      }
    }
  }

  const chkFit = computeChipFit(widths.chk, chkBudget);
  const rdyFit = computeChipFit(widths.rdy, rdyBudget);
  const visibleChk = checking.slice(0, chkFit.visibleCount);
  const visibleRdy = ready.slice(0, rdyFit.visibleCount);

  return (
    <footer
      ref={stripRef}
      className={`floor-finish-strip${stacked ? " is-stacked" : ""}`}
      aria-label="Finish strip"
      data-testid="floor-finish-strip"
    >
      {/* Hidden measurement row (zero height, never affects layout) */}
      <div className="floor-fs-measure" aria-hidden="true">
        <div ref={chkMeasureRef} className="floor-fs-measure-row">
          {checking.map(chip => (
            <span key={chip.key} className="floor-fs-chip is-chk">{chip.title}</span>
          ))}
        </div>
        <div ref={rdyMeasureRef} className="floor-fs-measure-row">
          {ready.map(chip => (
            <span key={chip.key} className="floor-fs-chip is-rdy">{chip.title}</span>
          ))}
        </div>
      </div>

      <div className={`floor-fs-stage${checking.length === 0 ? " is-empty" : ""}`}>
        <span ref={chkLabelRef} className="floor-fs-label is-chk">Checking</span>
        <div className="floor-fs-chips">
          {checking.length > 0 ? (
            <>
              {visibleChk.map((chip, i) => (
                <button
                  type="button"
                  key={chip.key}
                  className={`floor-fs-chip is-chk${i === 0 && chkFit.truncateFirst ? " is-trunc" : ""}`}
                  title={chip.title}
                  onClick={() => onOpenInspector(chip.targetKey)}
                >
                  {chip.title}
                </button>
              ))}
              {chkFit.hiddenCount > 0 && (
                <button
                  type="button"
                  className="floor-fs-more is-chk"
                  data-testid="floor-fs-checking-more"
                  onClick={() => onOpenMore("checking")}
                >
                  {`+${chkFit.hiddenCount} more`}
                </button>
              )}
            </>
          ) : (
            <span className="floor-fs-empty">none</span>
          )}
        </div>
      </div>

      {!stacked && <span className="floor-fs-arrow" aria-hidden="true">→</span>}

      <div className={`floor-fs-stage${ready.length === 0 ? " is-empty" : ""}`}>
        <span ref={rdyLabelRef} className="floor-fs-label is-rdy">Built</span>
        <div className="floor-fs-chips">
          {ready.length > 0 ? (
            <>
              {visibleRdy.map((chip, i) => (
                <button
                  type="button"
                  key={chip.key}
                  className={`floor-fs-chip is-rdy${i === 0 && rdyFit.truncateFirst ? " is-trunc" : ""}`}
                  title={chip.title}
                  onClick={() => onOpenInspector(chip.targetKey)}
                >
                  {chip.title}
                </button>
              ))}
              {rdyFit.hiddenCount > 0 && (
                <button
                  type="button"
                  className="floor-fs-more is-rdy"
                  data-testid="floor-fs-ready-more"
                  onClick={() => onOpenMore("ready")}
                >
                  {`+${rdyFit.hiddenCount} more`}
                </button>
              )}
            </>
          ) : (
            <span className="floor-fs-empty">none</span>
          )}
        </div>
      </div>

      {showNote && <span className="floor-fs-note">Live work appears in What finished above</span>}
    </footer>
  );
}

export function FloorView({
  timing,
  groupsExtra,
  status,
  projectId,
  projectName,
  views,
  promises,
  disconnected,
  lastSyncedMs,
  canEdit,
  promiseSwitch,
  onRetry,
  onOpenFeature,
  onOpenAgent,
  onOpenDecide,
  onAskOverlord,
  suiteEnabled = false,
  proposalsIncomplete = null,
}: FloorViewProps) {
  // URL opt-in inside the existing Shell v2 preview. No persisted Floor preference.
  const [previewAvailable] = useState(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("floor-supervision"),
  );
  // Reversible Explore (idea-4760): Floor opens on Now + Coming + Recent outcomes ("split");
  // History, All, Classic, Map, and Supervision (when opted in) remain one click away.
  const [floorPage, setFloorPage] = useState<FloorSplitTab>(
    () => previewAvailable ? "supervision" : "split",
  );
  const showClassicFloor = floorPage === "classic";
  const showSplitFloor = floorPage === "split" || floorPage === "history" || floorPage === "all";
  const [splitSelectedId, setSplitSelectedId] = useState<string | null>(null);
  const [splitReturnTab, setSplitReturnTab] = useState<FloorSplitTab | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [restoredHistoryKeys, setRestoredHistoryKeys] = useState<ReadonlySet<string>>(() => new Set());
  const splitScrollByTabRef = useRef<Record<string, number>>({});

  // Single shared clock — runs while mounted and the tab is visible; activity elapsed/age labels freeze at lastSyncedMs when disconnected.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") setNow(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [feedOpen, setFeedOpen] = useState(false);
  const [listDrawer, setListDrawer] = useState<ListDrawerKind>(null);
  const [nextDrawerFilter, setNextDrawerFilter] = useState<NextDrawerFilter>("all");
  const [unblockExpanded, setUnblockExpanded] = useState(false);
  const [dismissTick, setDismissTick] = useState(0);
  const [sessionOnlyDismissNotice, setSessionOnlyDismissNotice] = useState(false);
  const [lastDismissed, setLastDismissed] = useState<{ dismissIds: string[]; ubKey: string; title: string; scrollTop: number } | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const pendingDismissFocusRef = useRef<{ rowIdx: number } | null>(null);

  useEffect(() => subscribeAttentionLocal(() => setDismissTick(t => t + 1)), []);
  useEffect(() => () => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);
  const [liveGroupExpanded, setLiveGroupExpanded] = useState(false);
  const liveGridRef = useRef<HTMLDivElement | null>(null);
  const mapScrollRef = useRef<HTMLDivElement | null>(null);
  const [mapHiddenCount, setMapHiddenCount] = useState(0);
  useEffect(() => {
    if (liveGroupExpanded) {
      liveGridRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [liveGroupExpanded]);

  const [rootRef, rootSize] = useElementSize<HTMLElement>();
  const sectionRef = useRef<HTMLElement | null>(null);
  const attachRootRef = useCallback((node: HTMLElement | null) => {
    sectionRef.current = node;
    rootRef(node);
  }, [rootRef]);
  const drawerRef = useRef<HTMLElement | null>(null);
  const drawerOpenerRef = useRef<unknown>(null);
  const prevDrawerKeyRef = useRef<string | null>(null);
  const [rightColRef, rightColSize] = useElementSize<HTMLDivElement>();
  const [unblockSecRef, unblockSecSize] = useElementSize<HTMLElement>();
  const movingScrollRef = useRef<HTMLDivElement | null>(null);
  const nextScrollRef = useRef<HTMLDivElement | null>(null);
  const doneScrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollHidden, setScrollHidden] = useState({ moving: 0, next: 0, done: 0 });
  const [rightSplit, setRightSplit] = useState<{ nextH: number | null; doneH: number | null }>({ nextH: null, doneH: null });
  const [workMinH, setWorkMinH] = useState<number | null>(null);
  const [movingMinH, setMovingMinH] = useState<number | null>(null);
  const workScrollRef = useRef<HTMLDivElement | null>(null);
  const belowNextRef = useRef<HTMLElement | null>(null);
  const belowDoneRef = useRef<HTMLElement | null>(null);
  const [showBelowCue, setShowBelowCue] = useState(false);
  const [phoneMovingExpanded, setPhoneMovingExpanded] = useState(false);
  const [phoneCapState, setPhoneCapState] = useState<{ key: string; cap: number } | null>(null);
  const isWide = rootSize.w >= 1750;
  const isStackedWork = rootSize.w > 0 && rootSize.w <= 760;
  const isPhone = rootSize.w > 0 && rootSize.w <= 480;
  const colGap = isWide ? 10 : 8;

  const suiteFeed = useSuiteProgress({ enabled: suiteEnabled && !!projectId, projectId });
  const suiteFreshnessBucket = Math.floor(now / 15_000);
  const suiteRoster = useMemo(() => {
    const byId = new Map<string, PaseoAgent>();
    for (const v of views) {
      for (const m of v.members ?? []) if (m?.agent?.id) byId.set(m.agent.id, m.agent);
      for (const l of v.lanes ?? []) for (const m of l.members ?? []) if (m?.agent?.id) byId.set(m.agent.id, m.agent);
    }
    return { byId, list: [...byId.values()] };
  }, [views]);
  const suiteProjection = useMemo(() => {
    const matchByRowKey = new Map<string, MatchedSuiteProgress>();
    const projectedRows: Record<string, FeatureTimelineTiming["rows"][string]> = {};
    const sigParts: string[] = [];
    if (projectId && suiteFeed.items.length > 0) {
      const work = status?.work ?? [];
      const evalNow = Date.now();
      const rows: readonly FeatureRow[] = [...timing.timeline.shown, ...timing.timeline.quiet];
      for (const row of rows) {
        const rowWorkIds = row.workIds ?? (row.key.startsWith("work:") ? [row.key.slice(5)] : []);
        const matched = matchSuiteProgressForSelection({
          items: suiteFeed.items,
          projectId,
          rowKey: row.key,
          rowWorkIds,
          rowAgentIds: row.agentIds,
          work,
          agents: suiteRoster.list,
        });
        if (!matched) continue;
        matchByRowKey.set(row.key, matched);
        if (disconnected || !suiteFeed.live) continue;
        const proj = projectTimingForSuiteMatch({
          timing: timing.rows[row.key],
          row,
          matched,
          agentsById: suiteRoster.byId,
          now: evalNow,
          feedLive: suiteFeed.live,
        });
        if (proj.timing && (proj.clearedQuietBadge || proj.clearedQuietFrozen)) {
          projectedRows[row.key] = proj.timing;
          sigParts.push(`${row.key}:${proj.clearedQuietBadge ? 1 : 0}:${proj.clearedQuietFrozen ? 1 : 0}`);
        }
      }
    }
    return { matchByRowKey, projectedRows, sig: sigParts.join("|") };
    // suiteFreshnessBucket keeps expiry checks moving without rebuilding buildFloorModel on every 1s tick.
  }, [projectId, suiteFeed.items, suiteFeed.live, disconnected, status?.work, timing, suiteRoster, suiteFreshnessBucket]);
  const projectedRowsRef = useRef(suiteProjection.projectedRows);
  projectedRowsRef.current = suiteProjection.projectedRows;
  const effectiveTiming = useMemo(() => {
    if (!suiteProjection.sig) return timing;
    return {
      ...timing,
      rows: {
        ...timing.rows,
        ...projectedRowsRef.current,
      },
    };
  }, [timing, suiteProjection.sig]);

  // Build model ONLY when data changes (NOT on every 1s clock tick).
  const model = useMemo(
    () =>
      buildFloorModel({
        timing: effectiveTiming,
        groupsExtra,
        status,
        projectId,
        views,
        promises,
        now: Date.now(),
        disconnected,
        lastSyncedMs,
        isHidden: isLocallyHidden,
      }),
    [effectiveTiming, groupsExtra, status, projectId, views, promises, disconnected, lastSyncedMs, dismissTick],
  );

  const supervisionMinute = floorPage === "supervision" ? Math.floor(now / 60_000) : null;
  const supervision = useMemo(() => {
    if (supervisionMinute === null) return null;
    return buildFloorSupervision(model, { now: Date.now(), projectId, status, views, promises });
  }, [supervisionMinute, model, projectId, status, views, promises]);

  // Brief highlight on real state change ONLY — never on first load or project switch.
  // Compare by content and keep timer in a ref so unrelated re-renders never cancel the clear-timer.
  const sigContentKey = useMemo(() => signatureKey(model.stateSignatures), [model.stateSignatures]);
  const prevSigsRef = useRef<Record<string, string> | null>(null);
  const prevSigContentRef = useRef<string | null>(null);
  const prevProjectRef = useRef<string>(projectId);
  const flashTimerRef = useRef<number | null>(null);
  const [changedKeys, setChangedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [flashSeq, setFlashSeq] = useState(0);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevProjectRef.current !== projectId) {
      prevProjectRef.current = projectId;
      prevSigsRef.current = model.stateSignatures;
      prevSigContentRef.current = sigContentKey;
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      setChangedKeys(new Set());
      return;
    }
    if (prevSigContentRef.current === sigContentKey) return;
    const prev = prevSigsRef.current;
    prevSigsRef.current = model.stateSignatures;
    prevSigContentRef.current = sigContentKey;
    if (!prev) return;
    const diff = diffStateSignatures(prev, model.stateSignatures);
    if (!diff.length) return;
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
    }
    setChangedKeys(new Set(diff));
    setFlashSeq(s => s + 1);
    flashTimerRef.current = window.setTimeout(() => {
      flashTimerRef.current = null;
      setChangedKeys(new Set());
    }, 900);
  }, [projectId, sigContentKey, model.stateSignatures]);

  // Clear selection/drawers when project changes.
  useEffect(() => {
    setSelectedKey(null);
    setSplitSelectedId(null);
    setSplitReturnTab(null);
    setHistoryQuery("");
    splitScrollByTabRef.current = {};
    setFeedOpen(false);
    setListDrawer(null);
    setUnblockExpanded(false);
    setLastDismissed(null);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, [projectId]);

  const minuteBucket = Math.floor(now / 60_000);
  const activityNow = disconnected && lastSyncedMs !== null && Number.isFinite(lastSyncedMs)
    ? lastSyncedMs
    : now;
  const proposalsUnavailable = Boolean(proposalsIncomplete?.error);
  const splitModel = useMemo(
    () =>
      buildFloorHistorySplit({
        model,
        promises,
        projectId,
        proposalsUnavailable,
        now: disconnected && lastSyncedMs !== null && Number.isFinite(lastSyncedMs) ? lastSyncedMs : Date.now(),
        restoredHistoryKeys,
        changedKeys,
        agentsById: suiteRoster.byId,
        workItems: status?.work,
        views,
      }),
    [model, promises, projectId, proposalsUnavailable, disconnected, lastSyncedMs, minuteBucket, restoredHistoryKeys, changedKeys, suiteRoster.byId, status?.work, views],
  );
  const splitHistoryUnknown = splitModel.disconnected && splitModel.counts.historyConfirmed === 0 && splitModel.recent.length === 0;
  const lastSyncedLabel = formatSyncAge(lastSyncedMs, now, disconnected);
  const fuel = useAccountFuel(minuteBucket);
  const inspector: FloorInspectorTarget | null = selectedKey ? model.inspectors[selectedKey] ?? null : null;
  const inspectorSuiteMatch = useMemo(() => {
    if (!inspector || !inspector.rowKey) return null;
    // Never show one piece's suite readout as if it describes a whole multi-piece tile.
    const isTile = !inspector.key.startsWith("mv:") && !inspector.key.startsWith("ub:");
    if (isTile && inspector.pieces.length > 1) return null;
    return suiteProjection.matchByRowKey.get(inspector.rowKey) ?? null;
  }, [inspector, suiteProjection.matchByRowKey]);
  const splitSelectedItem = splitSelectedId ? splitModel.byId[splitSelectedId] ?? null : null;
  const splitSuiteMatch = useMemo(
    () => resolveSplitSuiteMatch(splitSelectedItem, suiteProjection.matchByRowKey),
    [splitSelectedItem, suiteProjection.matchByRowKey],
  );
  const activeDrawerKey = splitSelectedId
    ? `split:${splitSelectedId}`
    : inspector
      ? `insp:${inspector.key}`
      : listDrawer
        ? `list:${listDrawer}`
        : feedOpen
          ? "feed"
          : null;
  const hasOpenDrawer = activeDrawerKey !== null;

  const captureOpenerIfOutside = () => {
    const active = typeof document === "undefined" ? null : document.activeElement;
    if (drawerRef.current && active && drawerRef.current.contains(active)) return;
    drawerOpenerRef.current = captureFocusReturn(active);
  };

  // Escape closes only the topmost Floor drawer, never over an open modal/menu or while typing.
  useEffect(() => {
    if (!hasOpenDrawer) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing) return;
      if (isTypingTarget(ev.target as HTMLElement | null) || isTypingTarget(document.activeElement as HTMLElement | null)) return;
      if (hasOtherOpenOverlay(drawerRef.current)) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (splitSelectedId) setSplitSelectedId(null);
      else if (feedOpen) setFeedOpen(false);
      else if (listDrawer) setListDrawer(null);
      else setSelectedKey(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasOpenDrawer, splitSelectedId, feedOpen, listDrawer]);

  // Move focus into the drawer on open/switch, restore on close (falling back safely if opener is gone).
  useEffect(() => {
    const prevKey = prevDrawerKeyRef.current;
    prevDrawerKeyRef.current = activeDrawerKey;
    if (activeDrawerKey === prevKey) return;

    if (activeDrawerKey) {
      const drawer = drawerRef.current;
      if (drawer && !drawer.contains(document.activeElement)) {
        drawer.focus();
      }
      return;
    }

    const opener = drawerOpenerRef.current;
    drawerOpenerRef.current = null;
    if (!sectionRef.current?.isConnected) return;
    const cur = document.activeElement;
    const stranded = !cur || cur === document.body || cur === document.documentElement;
    if (!stranded) return;
    if (!restoreFocusReturn(opener)) {
      sectionRef.current.focus();
    }
  }, [activeDrawerKey]);

  const openInspector = (key: string) => {
    if (selectedKey !== key) captureOpenerIfOutside();
    setFeedOpen(false);
    setListDrawer(null);
    setSelectedKey(curr => (curr === key ? null : key));
  };

  const openListDrawer = (kind: Exclude<ListDrawerKind, null>, nextFilter: NextDrawerFilter = "all") => {
    captureOpenerIfOutside();
    setSelectedKey(null);
    setFeedOpen(false);
    setNextDrawerFilter(kind === "next" ? nextFilter : "all");
    setListDrawer(kind);
  };

  const toggleFeed = () => {
    if (!feedOpen) captureOpenerIfOutside();
    setSelectedKey(null);
    setListDrawer(null);
    setFeedOpen(o => !o);
  };

  useLayoutEffect(() => {
    const pending = pendingDismissFocusRef.current;
    if (!pending) return;
    pendingDismissFocusRef.current = null;
    const root = sectionRef.current;
    if (!root?.isConnected) return;
    const rows = root.querySelectorAll<HTMLElement>('.floor-unblock-row[data-testid^="floor-ub-"]');
    if (rows.length > 0) {
      const nextRow = rows[Math.min(Math.max(0, pending.rowIdx), rows.length - 1)];
      const target = nextRow?.querySelector<HTMLElement>("button:not(:disabled)") ?? (nextRow?.getAttribute("tabindex") === "0" ? nextRow : null);
      target?.focus();
      return;
    }
    const restoreBtn = root.querySelector<HTMLElement>('[data-testid="floor-unblock-restore"]');
    if (restoreBtn) {
      restoreBtn.focus();
      return;
    }
    root.focus();
  }, [dismissTick]);

  const handleDismissUnblock = (
    dismissEntries: readonly { id: string; signature: string }[],
    ubKey: string,
    title: string,
    rowIdx: number,
    fromDrawer: boolean,
  ) => {
    if (dismissEntries.length === 0) return;
    const savedScrollTop = workScrollRef.current?.scrollTop ?? 0;
    const newlyDismissedIds = dismissEntries
      .filter(e => !isLocallyHidden(e.id, e.signature))
      .map(e => e.id);
    const persisted = dismissManyLocal(dismissEntries).persisted;
    if (!persisted) setSessionOnlyDismissNotice(true);
    setLastDismissed(newlyDismissedIds.length ? { dismissIds: newlyDismissedIds, ubKey, title, scrollTop: savedScrollTop } : null);
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = newlyDismissedIds.length ? window.setTimeout(() => {
      undoTimerRef.current = null;
      setLastDismissed(null);
    }, 12_000) : null;
    pendingDismissFocusRef.current = { rowIdx };
    setDismissTick(t => t + 1);
    if (fromDrawer) setSelectedKey(null);
  };

  const handleUndoDismiss = () => {
    if (!lastDismissed) return;
    const { dismissIds, ubKey, scrollTop } = lastDismissed;
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setLastDismissed(null);
    undismissLocal(dismissIds);
    setDismissTick(t => t + 1);
    const restoreAfterUndo = () => {
      if (workScrollRef.current) workScrollRef.current.scrollTop = scrollTop;
      const root = sectionRef.current;
      if (!root?.isConnected) return;
      const esc = (v: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(v) : v.replace(/["\\]/g, "\\$&");
      const dismissBtn = root.querySelector<HTMLElement>(`[data-testid="floor-dismiss-${esc(ubKey)}"]`);
      if (dismissBtn) {
        dismissBtn.focus();
        return;
      }
      const moreBtn = root.querySelector<HTMLElement>('[data-testid="floor-unblock-more"]');
      moreBtn?.focus();
    };
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => window.requestAnimationFrame(restoreAfterUndo));
    } else {
      restoreAfterUndo();
    }
  };

  const handleRestoreDismissed = () => {
    const ids = model.dismissedUnblock.flatMap(u =>
      u.dismissEntries?.length
        ? u.dismissEntries.map(e => e.id)
        : u.dismissId
          ? [u.dismissId]
          : [],
    );
    if (ids.length === 0) return;
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setLastDismissed(null);
    undismissLocal(ids);
    setDismissTick(t => t + 1);
  };

  const pageTitle = floorPage === "map" ? "Project Map" : "Floor";
  const titleText = projectName ? `${projectName} · ${pageTitle}` : pageTitle;
  const tilePriority = (tone: FloorTileTone): number => {
    switch (tone) {
      case "blocked": return 0;
      case "needs": return 1;
      case "rework":
      case "checking":
      case "building": return 2;
      case "built": return 3;
      case "approved": return 4;
      case "planned": return 5;
      case "live": return 6;
    }
  };
  const { activeMapTiles, liveMapTiles } = useMemo(() => {
    const active: FloorMapTile[] = [];
    const live: FloorMapTile[] = [];
    model.mapTiles.forEach((tile) => {
      // Split strictly by confirmed live evidence, never visual tone/color.
      if (isConfirmedLiveTile(tile)) live.push(tile);
      else active.push(tile);
    });
    active.sort((a, b) => {
      if (a.isUnmapped !== b.isUnmapped) return a.isUnmapped ? 1 : -1;
      const pa = tilePriority(a.tone);
      const pb = tilePriority(b.tone);
      if (pa !== pb) return pa - pb;
      return a.title.localeCompare(b.title);
    });
    live.sort((a, b) => a.title.localeCompare(b.title));
    return { activeMapTiles: active, liveMapTiles: live };
  }, [model.mapTiles]);
  const cols = mapColsCount(Math.max(1, activeMapTiles.length));
  const isDenseMap = activeMapTiles.length > 12;
  const isUltraDenseMap = activeMapTiles.length > 24;
  const liveCols = mapColsCount(Math.max(1, liveMapTiles.length));
  const isDenseLiveMap = liveMapTiles.length > 12;
  const isUltraDenseLiveMap = liveMapTiles.length > 24;
  const updateMapHidden = useCallback(() => {
    const el = mapScrollRef.current;
    if (!el) { setMapHiddenCount(0); return; }
    const activeGrid = el.querySelector<HTMLElement>("[data-testid='floor-active-map-grid']");
    if (!activeGrid) { setMapHiddenCount(0); return; }
    const bar = el.querySelector<HTMLElement>("[data-testid='floor-live-group']");
    const barH = bar ? bar.getBoundingClientRect().height : 0;
    const viewBottom = el.getBoundingClientRect().bottom - barH;
    let hidden = 0;
    for (const tile of activeGrid.children) {
      if (tile.getBoundingClientRect().bottom > viewBottom + 2) hidden += 1;
    }
    setMapHiddenCount(prev => (prev === hidden ? prev : hidden));
  }, []);
  useEffect(() => {
    updateMapHidden();
  }, [activeMapTiles.length, liveMapTiles.length, liveGroupExpanded, rootSize.w, rootSize.h, updateMapHidden, floorPage]);
  const showUnblock = model.unblock.length > 0;
  const showApprovedBand = model.approved.length > 0;
  const linkedTileCount = model.counts.total - (model.counts.unmapped > 0 ? 1 : 0);
  const mapHeaderLabel = model.counts.unmapped > 0
    ? `Project map · ${linkedTileCount} ${linkedTileCount === 1 ? "feature" : "features"} + Unmapped`
    : `Project map · ${model.counts.total} ${model.counts.total === 1 ? "feature" : "features"}`;

  // Unblock first: follow model.unblock order so failed/stalled rows stay visible ahead of the 6th question.
  // When no failed/stalled rows exist, never hide real owner questions behind "+N more".
  const isOwnerQuestion = (ub: FloorUnblockItem) => ub.kind === "needs-you" || ub.kind === "waiting";
  const hasUrgentUb = model.unblock.some(ub => ub.kind === "failed" || ub.kind === "stalled");
  const questionUnblock = model.unblock.filter(isOwnerQuestion);
  const otherUnblock = model.unblock.filter(ub => !isOwnerQuestion(ub));
  const visibleUnblock = unblockExpanded || model.unblock.length <= 5
    ? model.unblock
    : hasUrgentUb
      ? model.unblock.slice(0, 5)
      : [...questionUnblock, ...otherUnblock.slice(0, Math.max(0, 4 - questionUnblock.length))];
  const hiddenUnblockCount = Math.max(0, model.unblock.length - visibleUnblock.length);

  // Moving now renders every card in full on desktop; the box scrolls vertically when taller than its space.
  // Phone keeps its collapsed summary cap until expanded.
  const phoneCapKey = `${rootSize.w}x${rootSize.h}:${model.unblock.length}:${model.moving.length}:${dismissTick}:${Math.round(unblockSecSize.h)}`;
  const activePhoneCap = isPhone && !phoneMovingExpanded && phoneCapState?.key === phoneCapKey ? phoneCapState.cap : null;
  const visibleMoving = activePhoneCap !== null
    ? model.moving.slice(0, activePhoneCap)
    : model.moving;
  const hiddenMovingCount = Math.max(0, model.moving.length - visibleMoving.length);

  useEffect(() => {
    if (!isPhone || phoneMovingExpanded || model.moving.length === 0) return;
    const raf = window.requestAnimationFrame(() => {
      const scroller = workScrollRef.current;
      const movingBox = sectionRef.current?.querySelector<HTMLElement>(".floor-moving .floor-stations-box");
      if (!scroller || !movingBox) return;
      const wr = scroller.getBoundingClientRect();
      const cards = [...movingBox.querySelectorAll<HTMLElement>(".floor-station")];
      if (cards.length === 0) return;
      const reserve = 52;
      let cap = cards.length;
      for (let i = 0; i < cards.length; i++) {
        const cr = cards[i].getBoundingClientRect();
        if (cr.bottom > wr.bottom - 2) {
          cap = i;
          while (cap > 0 && cards[cap - 1].getBoundingClientRect().bottom + reserve > wr.bottom - 2) {
            cap -= 1;
          }
          break;
        }
      }
      if (cap < cards.length) {
        setPhoneCapState(prev => (prev?.key === phoneCapKey && prev.cap === cap ? prev : { key: phoneCapKey, cap }));
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isPhone, phoneMovingExpanded, phoneCapKey, model.moving.length, showClassicFloor]);
  const oneMovingFillLeft = model.moving.length === 1 && !showUnblock && model.nextUp.length > 0 && model.finished.length > 0;
  const soloHasDetails = model.moving.length === 1 && (model.moving[0].pieces.length >= 2 || model.moving[0].waitsOn.length > 0 || model.moving[0].unblocks.length > 0);
  const soloCompactBox = model.moving.length === 1 && !soloHasDetails;

  // Next up & What finished columns (avoid orphan lone items where possible).
  const nextCols = model.nextUp.length >= 2 && (model.isQuiet || oneMovingFillLeft || model.nextUp.length >= 5) ? 2 : 1;
  const doneCols =
    model.finished.length >= 12 && (isWide || model.finished.length >= 15)
      ? 3
      : model.finished.length >= 6 || (model.isQuiet && model.finished.length >= 4)
        ? 2
        : 1;
  const doneTimeOnSecondLine = doneCols >= 3;

  const nextDensity = densityClass(model.nextUp.length, nextCols);
  const doneDensity = densityClass(model.finished.length, doneCols);

  const visibleNext = isStackedWork
    ? model.nextUp.slice(0, Math.min(model.nextUp.length, 6))
    : model.nextUp;
  const hiddenNextCount = Math.max(0, model.nextUp.length - visibleNext.length);

  const visibleDone = isStackedWork
    ? model.finished.slice(0, Math.min(model.finished.length, 6))
    : model.finished;
  const hiddenDoneCount = Math.max(0, model.finished.length - visibleDone.length);

  const measureScrollHidden = useCallback((el: HTMLElement | null, itemSel: string): number => {
    if (!el) return 0;
    const cue = el.parentElement?.querySelector<HTMLElement>(".floor-scroll-more-cue");
    const cueExtra = cue
      ? Math.max(0, cue.getBoundingClientRect().height - (parseFloat(getComputedStyle(el).borderTopWidth) || 0))
      : 0;
    if (el.scrollHeight - (el.clientHeight + cueExtra) - el.scrollTop <= 2) return 0;
    const viewBottom = el.getBoundingClientRect().bottom;
    let hidden = 0;
    for (const child of el.querySelectorAll<HTMLElement>(itemSel)) {
      const r = child.getBoundingClientRect();
      if (r.height > 0 && r.bottom > viewBottom + 2) hidden += 1;
    }
    return hidden;
  }, []);

  const updateScrollCues = useCallback(() => {
    if (isStackedWork) {
      setScrollHidden(prev => (prev.moving === 0 && prev.next === 0 && prev.done === 0 ? prev : { moving: 0, next: 0, done: 0 }));
      return;
    }
    const nextState = {
      moving: measureScrollHidden(movingScrollRef.current, ".floor-station"),
      next: measureScrollHidden(nextScrollRef.current, ".floor-next-item"),
      done: measureScrollHidden(doneScrollRef.current, ".floor-fin-item"),
    };
    setScrollHidden(prev => (
      prev.moving === nextState.moving && prev.next === nextState.next && prev.done === nextState.done
        ? prev
        : nextState
    ));
  }, [isStackedWork, measureScrollHidden]);

  const scrollBoxDown = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    el.scrollBy({ top: Math.max(60, el.clientHeight - 40), behavior: "smooth" });
  }, []);

  const shareRightCol = !isStackedWork && !model.isQuiet && !oneMovingFillLeft && model.nextUp.length > 0 && model.finished.length > 0;

  const updateLayout = useCallback(() => {
    if (isStackedWork) {
      setRightSplit(prev => (prev.nextH === null && prev.doneH === null ? prev : { nextH: null, doneH: null }));
      setWorkMinH(prev => (prev === null ? prev : null));
      setMovingMinH(prev => (prev === null ? prev : null));
      updateScrollCues();
      return;
    }
    const naturalOf = (sec: HTMLElement, box: HTMLElement) => {
      const head = sec.querySelector<HTMLElement>(".floor-sec-head");
      const headH = head ? head.getBoundingClientRect().height : 0;
      const scs = getComputedStyle(sec);
      const secGap = parseFloat(scs.rowGap || scs.gap || "0") || 0;
      const bcs = getComputedStyle(box);
      const borderTop = parseFloat(bcs.borderTopWidth) || 0;
      const borderV = borderTop * 2;
      const cue = sec.querySelector<HTMLElement>(".floor-scroll-more-cue");
      const cueH = cue ? cue.getBoundingClientRect().height : 0;
      return {
        headH,
        secGap,
        borderV,
        cueH,
        nat: Math.ceil(headH + secGap + box.scrollHeight + borderV),
      };
    };
    const rowsOf = (
      box: HTMLElement,
      itemSel: string,
      info: { headH: number; secGap: number; borderV: number; cueH: number },
      maxRows: number,
    ) => {
      const bcs = getComputedStyle(box);
      const padTop = parseFloat(bcs.paddingTop) || 0;
      const padBot = parseFloat(bcs.paddingBottom) || 0;
      const items = [...box.querySelectorAll<HTMLElement>(itemSel)];
      if (items.length === 0) return 0;
      const rowTops: number[] = [];
      const firstTop = items[0].getBoundingClientRect().top;
      let lastBottom = firstTop;
      for (const el of items) {
        const r = el.getBoundingClientRect();
        if (r.height <= 0) continue;
        const t = Math.round(r.top);
        if (rowTops.length === 0 || Math.abs(t - rowTops[rowTops.length - 1]) > 4) {
          if (rowTops.length === maxRows) break;
          rowTops.push(t);
        }
        if (r.bottom > lastBottom) lastBottom = r.bottom;
      }
      const needsCue = items.length > maxRows;
      const cueReserve = needsCue ? (info.cueH > 0 ? info.cueH : 24) : 0;
      return Math.ceil(info.headH + info.secGap + info.borderV + padTop + (lastBottom - firstTop) + padBot + cueReserve);
    };

    const movingBox = movingScrollRef.current;
    const movingSec = movingBox?.closest<HTMLElement>(".floor-moving") ?? null;
    const nextSec = belowNextRef.current;
    const doneSec = belowDoneRef.current;
    const nextBox = nextScrollRef.current;
    const doneBox = doneScrollRef.current;

    const mInfo = movingSec && movingBox ? naturalOf(movingSec, movingBox) : null;
    const nInfo = nextSec && nextBox ? naturalOf(nextSec, nextBox) : null;
    const dInfo = doneSec && doneBox ? naturalOf(doneSec, doneBox) : null;

    const mOne = mInfo && movingBox ? Math.min(mInfo.nat, rowsOf(movingBox, ".floor-station", mInfo, 1)) : 0;
    const nOne = nInfo && nextBox ? Math.min(nInfo.nat, rowsOf(nextBox, ".floor-next-item", nInfo, 1)) : 0;
    const dOne = dInfo && doneBox ? Math.min(dInfo.nat, rowsOf(doneBox, ".floor-fin-item", dInfo, 1)) : 0;

    const unblockH = showUnblock && unblockSecSize.h > 0 ? Math.ceil(unblockSecSize.h) + colGap : 0;
    const leftMinH = unblockH + mOne + (oneMovingFillLeft && nOne > 0 ? colGap + nOne : 0);
    const rightMinH = shareRightCol
      ? (nOne + colGap + dOne)
      : (!oneMovingFillLeft && nOne > 0 ? Math.max(nOne, dOne) : dOne);
    const nextWorkMinH = Math.max(leftMinH, rightMinH);
    setWorkMinH(prev => {
      const v = nextWorkMinH > 0 ? nextWorkMinH : null;
      return prev === v ? prev : v;
    });
    setMovingMinH(prev => {
      const v = oneMovingFillLeft && mOne > 0 ? mOne : null;
      return prev === v ? prev : v;
    });

    if (!shareRightCol || rightColSize.h <= 0 || !nInfo || !dInfo || !nextBox || !doneBox) {
      setRightSplit(prev => (prev.nextH === null && prev.doneH === null ? prev : { nextH: null, doneH: null }));
      updateScrollCues();
      return;
    }

    const avail = Math.max(0, Math.floor(Math.max(rightColSize.h, rightMinH) - colGap));
    let nextH: number | null = null;
    let doneH: number | null = null;

    if (nInfo.nat + dInfo.nat > avail) {
      if (dInfo.nat <= avail / 2) {
        nextH = Math.max(nOne, avail - dInfo.nat);
      } else if (nInfo.nat <= avail / 2) {
        doneH = Math.max(dOne, avail - nInfo.nat);
      } else {
        nextH = Math.ceil(avail / 2);
        doneH = avail - nextH;
        const nTwo = rowsOf(nextBox, ".floor-next-item", nInfo, 2);
        const dTwo = rowsOf(doneBox, ".floor-fin-item", dInfo, 2);
        if (doneH < dTwo && avail - dTwo >= nTwo) {
          doneH = Math.min(dInfo.nat, dTwo);
          nextH = avail - doneH;
        } else if (nextH < nTwo && avail - nTwo >= dTwo) {
          nextH = Math.min(nInfo.nat, nTwo);
          doneH = avail - nextH;
        }
        nextH = Math.min(nInfo.nat, Math.max(nOne, nextH));
        doneH = Math.min(dInfo.nat, Math.max(dOne, doneH));
      }
    }

    setRightSplit(prev => (prev.nextH === nextH && prev.doneH === doneH ? prev : { nextH, doneH }));
    updateScrollCues();
  }, [isStackedWork, shareRightCol, oneMovingFillLeft, showUnblock, unblockSecSize.h, rightColSize.h, colGap, updateScrollCues]);

  useLayoutEffect(() => {
    updateLayout();
  }, [updateLayout, rootSize.w, rootSize.h, model.nextUp.length, model.finished.length, model.moving.length, nextCols, doneCols, showClassicFloor]);

  // Watch each list scroll container and its card elements so live content growth
  // (without count or window changes) refreshes both the split and "more below" cues.
  useEffect(() => {
    if (isStackedWork || typeof ResizeObserver === "undefined") return;
    const boxes = [movingScrollRef.current, nextScrollRef.current, doneScrollRef.current].filter((el): el is HTMLDivElement => Boolean(el));
    if (boxes.length === 0) return;
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        updateLayout();
      });
    };
    const ro = new ResizeObserver(schedule);
    for (const box of boxes) {
      ro.observe(box);
      for (const child of box.children) ro.observe(child);
    }
    const mo = typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver((records) => {
          for (const rec of records) {
            for (const node of rec.addedNodes) {
              if (node instanceof Element) ro.observe(node);
            }
            for (const node of rec.removedNodes) {
              if (node instanceof Element) ro.unobserve(node);
            }
          }
          schedule();
        });
    if (mo) {
      for (const box of boxes) mo.observe(box, { childList: true });
    }
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      mo?.disconnect();
      ro.disconnect();
    };
  }, [isStackedWork, oneMovingFillLeft, model.moving.length, model.nextUp.length, model.finished.length, updateLayout, showClassicFloor]);

  useEffect(() => {
    const id = window.requestAnimationFrame(updateScrollCues);
    return () => window.cancelAnimationFrame(id);
  }, [updateScrollCues, rightSplit.nextH, rightSplit.doneH, workMinH, movingMinH, model.moving.length, model.nextUp.length, model.finished.length, model.unblock.length, rootSize.w, rootSize.h]);

  const rightNextStyle = shareRightCol && rightSplit.nextH !== null ? { maxHeight: `${rightSplit.nextH}px`, flexShrink: 1 } : undefined;
  const rightDoneStyle = shareRightCol && rightSplit.doneH !== null ? { maxHeight: `${rightSplit.doneH}px`, flexShrink: 1 } : undefined;
  const workMinHeightStyle = !isStackedWork && workMinH !== null ? { minHeight: `${workMinH}px` } : undefined;
  const movingMinHeightStyle = !isStackedWork && oneMovingFillLeft && movingMinH !== null
    ? ({ "--fl-moving-min-h": `${movingMinH}px` } as CSSProperties)
    : undefined;
  const doneHeaderMeta = model.finished.length === 0
    ? "0 finished today"
    : model.finishedTodayCount === model.finished.length
      ? `${model.finishedTodayCount} finished today`
      : model.finishedTodayCount > 0
        ? `${model.finishedTodayCount} today · ${model.finished.length} total`
        : `${model.finished.length} finished earlier`;

  // Quiet-day band weighting: give Approved more height than Next up since Approved carries detail/chips.
  const approvedGrow = model.approved.length > 0 ? Math.min(1.25, 0.72 + model.approved.length * 0.14) : 0;

  const lampClass = disconnected
    ? "is-disconnected"
    : model.counts.blocked > 0 || model.counts.needs > 0
      ? "is-blocked"
      : model.counts.moving === 0
        ? "is-quiet"
        : "";

  const nextSplitMeta = formatNextSplitMeta(model.counts.nextSplit);
  const drawerNextItems = nextDrawerFilter === "all"
    ? model.nextSplit.all
    : model.nextSplit[nextDrawerFilter];
  const blockedTileTotal = model.counts.blocked + model.counts.needs;

  const hasBelowSections = model.nextUp.length > 0 || model.finished.length > 0;
  const belowCueLabel = model.nextUp.length > 0 && model.finished.length > 0
    ? "↓ Next up / What finished below"
    : model.nextUp.length > 0
      ? "↓ Next up below"
      : "↓ What finished below";

  const updateBelowCue = useCallback(() => {
    const scroller = workScrollRef.current;
    if (!isStackedWork || !scroller || !hasBelowSections) {
      setShowBelowCue(false);
      return;
    }
    const scrollerRect = scroller.getBoundingClientRect();
    const canScrollMore = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 16;
    const cueTarget = belowNextRef.current ?? belowDoneRef.current;
    const targetHidden = cueTarget ? cueTarget.getBoundingClientRect().top > scrollerRect.bottom - 72 : false;
    setShowBelowCue(canScrollMore && targetHidden);
  }, [isStackedWork, hasBelowSections]);

  useEffect(() => {
    const id = window.requestAnimationFrame(updateBelowCue);
    return () => window.cancelAnimationFrame(id);
  }, [updateBelowCue, rootSize.w, rootSize.h, model.nextUp.length, model.finished.length, model.unblock.length, model.moving.length, showClassicFloor]);

  const scrollToBelow = () => {
    const scroller = workScrollRef.current;
    const target = belowNextRef.current ?? belowDoneRef.current;
    if (!scroller || !target) return;
    const top = Math.max(0, target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
    scroller.scrollTo({ top, behavior: "smooth" });
  };

  const changeFloorPage = (page: FloorSplitTab, opts?: { rememberReturn?: boolean }) => {
    setSelectedKey(null);
    setSplitSelectedId(null);
    setFeedOpen(false);
    setListDrawer(null);
    if (opts?.rememberReturn && page !== floorPage) {
      setSplitReturnTab(floorPage);
    } else if (!opts?.rememberReturn) {
      setSplitReturnTab(null);
    }
    setFloorPage(page);
  };

  const handleRestoreFromHistory = (id: string) => {
    setRestoredHistoryKeys(prev => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  const handleReturnToHistory = (id: string) => {
    setRestoredHistoryKeys(prev => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const handleSplitOpenDecide = (item: FloorOutcomeItem) => {
    if (!onOpenDecide) return;
    const insp = item.inspectKey ? model.inspectors[item.inspectKey] : undefined;
    if (insp) {
      onOpenDecide(decideTargetFor(insp));
      return;
    }
    if (item.actionableItem) {
      onOpenDecide({ askId: item.actionableItem.id, key: item.rawIds.rowKey ?? item.id });
      return;
    }
    onOpenDecide(item.rawIds.rowKey ? { key: item.rawIds.rowKey } : undefined);
  };

  return (
    <section
      ref={attachRootRef}
      tabIndex={-1}
      className="floor-win"
      data-testid="floor-view"
      data-split-view={showSplitFloor ? floorPage : undefined}
      data-supervision-preview={previewAvailable ? floorPage : undefined}
      data-disconnected={disconnected ? "true" : undefined}
      data-quiet={model.isQuiet ? "true" : undefined}
      data-readonly={!canEdit ? "true" : undefined}
      data-flash-seq={flashSeq}
      aria-label={titleText}
    >
      {/* Slim header with Floor split tabs, distinct counts, chat access, and view switches */}
      <header className="floor-head">
        <div className="floor-head-left">
          <span className="floor-title" data-testid="floor-title" title={floorPage === "map" ? titleText : undefined}>
            {showSplitFloor ? (projectName || "Floor") : floorPage === "map" ? pageTitle : titleText}
          </span>
          <nav className="floor-split-tabs" aria-label="Floor views" data-testid="floor-split-tabs">
            <button
              type="button"
              className={`floor-split-tab${floorPage === "split" ? " is-active" : ""}`}
              data-testid="floor-page-split"
              aria-pressed={floorPage === "split"}
              title={splitModel.counts.currentTotal > splitModel.counts.activeOpenTotal
                ? `${splitModel.counts.activeOpenTotal} active · ${splitModel.counts.currentTotal - splitModel.counts.activeOpenTotal} folded`
                : undefined}
              onClick={() => changeFloorPage("split")}
            >
              <span>Floor</span>
              <span className="floor-split-tab-count">{splitModel.counts.activeOpenTotal}</span>
            </button>
            <button
              type="button"
              className={`floor-split-tab${floorPage === "history" ? " is-active" : ""}`}
              data-testid="floor-page-history"
              aria-pressed={floorPage === "history"}
              onClick={() => changeFloorPage("history", { rememberReturn: floorPage !== "history" })}
            >
              <span>History</span>
              <span
                className="floor-split-tab-count"
                data-testid="floor-page-history-count"
                title={splitHistoryUnknown ? "Unknown while feed is disconnected" : undefined}
                aria-label={splitHistoryUnknown ? "History count unknown while disconnected" : undefined}
              >
                {splitHistoryUnknown ? "?" : splitModel.counts.historyConfirmed}
              </span>
            </button>
            <button
              type="button"
              className={`floor-split-tab${floorPage === "all" ? " is-active" : ""}`}
              data-testid="floor-page-all"
              aria-pressed={floorPage === "all"}
              onClick={() => changeFloorPage("all", { rememberReturn: floorPage !== "all" })}
            >
              <span>All</span>
              <span className="floor-split-tab-count">{splitModel.counts.allTotal}</span>
            </button>
            <button
              type="button"
              className={`floor-split-tab${floorPage === "classic" ? " is-active" : ""}`}
              data-testid="floor-page-classic"
              aria-pressed={floorPage === "classic"}
              onClick={() => changeFloorPage("classic")}
            >
              <span>Classic</span>
            </button>
            <button
              type="button"
              className={`floor-split-tab${floorPage === "map" ? " is-active" : ""}`}
              data-testid="floor-page-map"
              aria-pressed={floorPage === "map"}
              onClick={() => changeFloorPage("map")}
            >
              <span>Map</span>
            </button>
          </nav>
        </div>
        <div className="floor-head-right">
          {showSplitFloor && (() => {
            const foldedTotal = Math.max(0, splitModel.counts.currentTotal - splitModel.counts.activeOpenTotal);
            return (
              <span className="floor-split-summary-pills" data-testid="floor-split-counts">
                <span><strong>{splitModel.counts.activeOpenTotal}</strong> open</span>
                <span>=</span>
                <span><strong>{splitModel.counts.nowActive}</strong> now</span>
                <span>·</span>
                <span><strong>{splitModel.counts.comingActive}</strong> coming</span>
                {splitModel.counts.recentFreshToVerify > 0 && (
                  <>
                    <span>·</span>
                    <span><strong>{splitModel.counts.recentFreshToVerify}</strong> to verify</span>
                  </>
                )}
                {splitModel.counts.recentRestored > 0 && (
                  <>
                    <span>·</span>
                    <span><strong>{splitModel.counts.recentRestored}</strong> restored</span>
                  </>
                )}
                {foldedTotal > 0 && (
                  <>
                    <span>·</span>
                    <span data-testid="floor-split-folded-pill"><strong>{foldedTotal}</strong> folded</span>
                  </>
                )}
                {splitModel.proposalsUnavailable && (
                  <>
                    <span>·</span>
                    <span data-testid="floor-split-proposals-pill">proposals <strong>—</strong></span>
                  </>
                )}
              </span>
            );
          })()}
          {showClassicFloor && fuel && (
            <div
              className="floor-fuel"
              data-testid="floor-account-fuel"
              title="Account-wide quota remaining across all projects (not per-feature spend)"
            >
              <span className="floor-fuel-scope">Account-wide fuel</span>
              {fuel.rows.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && <span className="floor-fuel-sep"> · </span>}
                  <span className={`floor-fuel-item tone-${r.tone}`}>{`${r.label} ${r.leftPct}%`}</span>
                </span>
              ))}
            </div>
          )}
          {showSplitFloor && onAskOverlord && (
            <button
              type="button"
              className="floor-split-chat-btn"
              data-testid="floor-split-chat"
              onClick={() => onAskOverlord()}
            >
              Chat
            </button>
          )}
          {previewAvailable && (
            <button type="button" className="floor-btn" data-testid="floor-supervision-toggle"
              onClick={() => changeFloorPage(floorPage === "supervision" ? "classic" : "supervision")}>
              {floorPage === "supervision" ? "Classic Floor" : "Supervision"}
            </button>
          )}
          {previewAvailable && (floorPage === "supervision" || floorPage === "map") && (
            <button type="button" className="floor-btn" data-testid="floor-supervision-map"
              onClick={() => changeFloorPage(floorPage === "map" ? "supervision" : "map")}>
              {floorPage === "map" ? <><span aria-hidden="true">←&nbsp;</span>Back to Floor</> : "Project Map"}
            </button>
          )}
          {promiseSwitch}
        </div>
      </header>

      {/* One-line ticker bar + on-demand Feed button + sync readout */}
      {showClassicFloor && <div className="floor-ticker-bar">
        <div className="floor-ticker-wrap" role="status" aria-live="polite" data-testid="floor-ticker">
          <span className={`floor-ticker-pip tone-${model.tickerTone}`} aria-hidden="true" />
          <span className="floor-ticker-text" title={model.tickerText}>
            {model.tickerTimeLabel && (
              <span className="floor-ticker-time">{model.tickerTimeLabel}</span>
            )}
            {model.tickerText}
          </span>
          <button
            type="button"
            className="floor-btn"
            data-testid="floor-feed-toggle"
            aria-expanded={feedOpen}
            onClick={toggleFeed}
          >
            Feed
          </button>
        </div>
        <span
          className={`floor-sync-pill${disconnected ? " is-disconnected" : ""}`}
          data-testid="floor-sync-pill"
        >
          <span className="floor-sync-dot" aria-hidden="true" />
          {lastSyncedLabel}
        </span>
      </div>}

      {/* Disconnected banner — distinct from stalled worker styling */}
      {disconnected && (
        <div className="floor-disconn-banner" role="alert" data-testid="floor-disconnected-banner">
          <span className="floor-disconn-text">
            Feed disconnected · Activity cues frozen (workers are not marked stalled)
          </span>
          {onRetry && (
            <button type="button" className="floor-btn" data-testid="floor-reconnect" onClick={onRetry}>
              Reconnect
            </button>
          )}
        </div>
      )}

      {/* Incomplete / failed pending-proposals banner */}
      {proposalsIncomplete && (
        <div
          className="floor-disconn-banner floor-proposals-incomplete"
          role="alert"
          data-testid="floor-proposals-incomplete"
          data-last-complete-at={proposalsIncomplete.lastCompleteAt === null ? undefined : String(proposalsIncomplete.lastCompleteAt)}
        >
          <span className="floor-disconn-text">
            {proposalsIncomplete.error
              ? formatProposalsErrorNote(proposalsIncomplete.lastCompleteAt, now, { knownCount: proposalsIncomplete.knownCount, hasStaleRows: proposalsIncomplete.hasStaleRows })
              : formatIncompleteProposalsNote(resolveSkippedLaneLabels(proposalsIncomplete.skippedLanes, views), proposalsIncomplete.lastCompleteAt, now, { knownCount: proposalsIncomplete.knownCount, hasStaleRows: proposalsIncomplete.hasStaleRows })}
          </span>
          {onRetry && (
            <button type="button" className="floor-btn" data-testid="floor-proposals-retry" onClick={onRetry}>
              Retry proposals
            </button>
          )}
        </div>
      )}

      {/* Main body */}
      <div key={floorPage} className={`floor-body${showClassicFloor && model.isEmpty ? " is-empty" : ""}`}>
        {showSplitFloor && (
          <FloorHistorySplitView
            key={projectId || "__all__"}
            tab={floorPage}
            data={splitModel}
            activityNow={activityNow}
            selectedId={splitSelectedId}
            returnTab={splitReturnTab}
            historyQuery={historyQuery}
            onHistoryQueryChange={setHistoryQuery}
            onSelect={setSplitSelectedId}
            onNavigateTab={changeFloorPage}
            onRestoreFromHistory={handleRestoreFromHistory}
            onReturnToHistory={handleReturnToHistory}
            scrollByTabRef={splitScrollByTabRef}
            onOpenDecide={onOpenDecide ? handleSplitOpenDecide : undefined}
            onOpenFeature={onOpenFeature}
            onOpenAgent={onOpenAgent}
            onAskOverlord={onAskOverlord ? (text) => onAskOverlord(text) : undefined}
            suiteMatch={splitSuiteMatch}
            suiteLastKnown={!suiteFeed.live || disconnected}
            squad={projectId || null}
          />
        )}
        {supervision && (
          <FloorSupervisionView
            key={projectId}
            data={supervision}
            promises={promises}
            onOpenInspector={openInspector}
          />
        )}
        {floorPage === "map" && model.mapTiles.length === 0 && (
          <p className="floor-supervision-empty">No tracked features on the map yet</p>
        )}
        {/* Zone A: Fixed-position Project Map */}
        {!showSplitFloor && floorPage !== "supervision" && model.mapTiles.length > 0 && (
          <section className="floor-map" aria-label="Project map" data-testid="floor-map">
            <div className="floor-map-head">
              <div className="floor-map-head-left">
                <span className={`floor-run-lamp ${lampClass}`} aria-hidden="true" />
                <span
                  className="floor-sec-label"
                  title="Counts reflect tiles on this map; Timeline counts individual work rows"
                >
                  {mapHeaderLabel}
                </span>
              </div>
              <div
                className="floor-map-counts"
                data-testid="floor-map-counts"
                title="Live/Blocked/Needs/Built reflect map tiles; Moving and Next split match their deduped work-item lists"
              >
                <span className="floor-cnt-live">{`${model.counts.live} Live`}</span>
                <button
                  type="button"
                  className="floor-cnt-btn floor-cnt-moving"
                  data-testid="floor-cnt-moving"
                  title="Work items moving (building or checking)"
                  aria-label={`${model.counts.moving} ${model.counts.moving === 1 ? "work item moving" : "work items moving"}`}
                  onClick={() => openListDrawer("moving")}
                >
                  {`${model.counts.moving} Moving`}
                </button>
                <span className="floor-cnt-blocked">{`${blockedTileTotal} Blocked`}</span>
                {model.counts.builtNotLive > 0 && (
                  <span className="floor-cnt-ready" title="Built, not live yet">{`${model.counts.builtNotLive} Built`}</span>
                )}
                <button
                  type="button"
                  className="floor-cnt-btn floor-cnt-next"
                  data-testid="floor-cnt-next-ready"
                  title="Confirmed ready independent work (no unresolved dependencies, no hold, not awaiting owner)"
                  onClick={() => openListDrawer("next", "ready")}
                >
                  {`Ready ${model.counts.nextSplit.ready}`}
                </button>
                {model.counts.nextSplit.held > 0 && (
                  <button
                    type="button"
                    className="floor-cnt-btn floor-cnt-held"
                    data-testid="floor-cnt-next-held"
                    title="Held or parked work (excluded from Ready)"
                    onClick={() => openListDrawer("next", "held")}
                  >
                    {`Held ${model.counts.nextSplit.held}`}
                  </button>
                )}
                {model.counts.nextSplit.waiting > 0 && (
                  <button
                    type="button"
                    className="floor-cnt-btn floor-cnt-waiting"
                    data-testid="floor-cnt-next-waiting"
                    title="Waiting on unresolved dependencies (excluded from Ready)"
                    onClick={() => openListDrawer("next", "waiting")}
                  >
                    {`Waiting ${model.counts.nextSplit.waiting}`}
                  </button>
                )}
                {model.counts.nextSplit.owner > 0 && (
                  <button
                    type="button"
                    className="floor-cnt-btn floor-cnt-owner"
                    data-testid="floor-cnt-next-owner"
                    title="Awaiting your OK or answer (excluded from Ready)"
                    onClick={() => openListDrawer("next", "owner")}
                  >
                    {`Yours ${model.counts.nextSplit.owner}`}
                  </button>
                )}
                {model.counts.nextSplit.unknown > 0 && (
                  <button
                    type="button"
                    className="floor-cnt-btn floor-cnt-unknown"
                    data-testid="floor-cnt-next-unknown"
                    title="State could not be determined (excluded from Ready)"
                    onClick={() => openListDrawer("next", "unknown")}
                  >
                    {`Unknown ${model.counts.nextSplit.unknown}`}
                  </button>
                )}
                {model.counts.unmapped > 0 && (
                  <span className="floor-cnt-unmapped">{`${model.counts.unmapped} Unmapped`}</span>
                )}
              </div>
            </div>

            <div
              ref={mapScrollRef}
              className="floor-map-scroll"
              onScroll={updateMapHidden}
            >
              {(() => {
                const renderMapTile = (tile: FloorMapTile, ultra: boolean) => {
                  const isSelected = selectedKey === tile.key;
                  const isChanged = changedKeys.has(`tile:${tile.key}`);
                  return (
                    <button
                      type="button"
                      key={tile.key}
                      data-testid={`floor-tile-${tile.key}`}
                      data-tile-tone={tile.tone}
                      data-changed={isChanged ? "true" : undefined}
                      className={`floor-tile tone-${tile.tone}${tile.isUnmapped ? " is-unmapped" : ""}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => openInspector(tile.key)}
                    >
                      <span className="floor-tile-top">
                        <span className="floor-tile-name" title={tile.title}>{tile.title}</span>
                        {tile.isLive && <span className="floor-tile-live-tag">LIVE</span>}
                      </span>
                      {!ultra && tile.stepText && (
                        <span className="floor-tile-step" title={tile.stepText}>{tile.stepText}</span>
                      )}
                      {ultra && tile.stepRatio && (
                        <span className="floor-tile-bot is-ultra-ratio">
                          <span className={`floor-tile-status tone-${tile.tone}`} title={tile.stepRatio}>
                            {tile.stepRatio}
                          </span>
                        </span>
                      )}
                      {!ultra && (
                        <span className="floor-tile-bot">
                          <span className={`floor-tile-status tone-${tile.tone}`} title={tile.statusText || undefined}>
                            {tile.statusText}
                          </span>
                          {tile.progress !== null && (
                            <span className="floor-mini-bar" aria-hidden="true">
                              <span
                                className={`floor-mini-fill tone-${tile.tone}`}
                                style={{ width: `${Math.round(tile.progress * 100)}%` }}
                              />
                            </span>
                          )}
                        </span>
                      )}
                    </button>
                  );
                };
                return (
                  <>
                    {activeMapTiles.length > 0 && (
                      <div
                        data-testid="floor-active-map-grid"
                        className={`floor-map-grid is-active-grid cols-${cols}${isDenseMap ? " is-dense" : ""}${isUltraDenseMap ? " is-ultra" : ""}`}
                      >
                        {activeMapTiles.map(tile => renderMapTile(tile, isUltraDenseMap))}
                      </div>
                    )}

                    {(liveMapTiles.length > 0 || mapHiddenCount > 0) && (
                      <div className={`floor-live-group${liveMapTiles.length === 0 ? " is-cue-only" : ""}`} data-testid="floor-live-group">
                        {liveMapTiles.length > 0 && (
                          <button
                            type="button"
                            className={`floor-live-group-toggle${liveGroupExpanded ? " is-open" : ""}`}
                            data-testid="floor-live-group-toggle"
                            aria-expanded={liveGroupExpanded}
                            aria-controls="floor-live-group-grid"
                            onClick={() => setLiveGroupExpanded(open => !open)}
                          >
                            <span className="floor-live-group-caret" aria-hidden="true">{liveGroupExpanded ? "▾" : "▸"}</span>
                            <span>{`${liveMapTiles.length} live`}</span>
                            <span className="floor-live-group-hint">{liveGroupExpanded ? "Hide" : "Show"}</span>
                          </button>
                        )}
                        {mapHiddenCount > 0 && (
                          <button
                            type="button"
                            className="floor-map-more-cue"
                            data-testid="floor-map-more-cue"
                            onClick={() => {
                              const el = mapScrollRef.current;
                              if (el) el.scrollBy({ top: Math.max(48, el.clientHeight - 36), behavior: "smooth" });
                            }}
                          >
                            {`+${mapHiddenCount} more`}
                          </button>
                        )}
                      </div>
                    )}

                    {liveMapTiles.length > 0 && liveGroupExpanded && (
                      <div
                        ref={liveGridRef}
                        id="floor-live-group-grid"
                        data-testid="floor-live-group-grid"
                        className={`floor-map-grid is-live-grid cols-${liveCols}${isDenseLiveMap ? " is-dense" : ""}${isUltraDenseLiveMap ? " is-ultra" : ""}`}
                      >
                        {liveMapTiles.map(tile => renderMapTile(tile, isUltraDenseLiveMap))}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </section>
        )}

        {showClassicFloor && <>
        {/* Empty state when project has zero tracked items */}
        {model.isEmpty && (
          <div className="floor-empty-box is-centered" data-testid="floor-empty">
            <span className="floor-empty-title">
              {model.disconnected ? "Waiting for the feed" : "Nothing on the floor yet"}
            </span>
            <span className="floor-empty-sub">
              {model.disconnected
                ? "Cached project state is empty. Features, active work items, and blockers will appear here once the feed reconnects."
                : "Features, active work items, blockers, and finished work will appear here once recorded."}
            </span>
          </div>
        )}

        {/* Quiet-day Approved band (only when 0 moving & 0 unblock & >=1 approved) */}
        {!model.isEmpty && showApprovedBand && (
          <section
            className={`floor-approved-band${model.approved.length <= 3 ? " is-roomy" : ""}`}
            style={{ flexGrow: approvedGrow }}
            aria-label="Approved awaiting lead"
            data-testid="floor-approved"
          >
            <div className="floor-sec-head">
              <span className="floor-sec-label">Approved · awaiting lead</span>
              <span className="floor-sec-meta">{`${model.approved.length} approved · 0 active`}</span>
            </div>
            <div
              className="floor-approved-grid"
              data-count={Math.min(model.approved.length, 4)}
            >
              {model.approved.map(card => (
                <button
                  type="button"
                  key={card.key}
                  className="floor-approved-card"
                  data-testid={`floor-approved-${card.rowKey}`}
                  onClick={() => openInspector(card.key)}
                >
                  <span className="floor-approved-top">
                    <span className="floor-approved-title" title={card.title}>{card.title}</span>
                    <span className="floor-approved-badge">APPROVED</span>
                  </span>
                  {card.detail && (
                    <span className="floor-approved-detail" title={card.detail}>{card.detail}</span>
                  )}
                  {card.scopeChips.length > 0 && (
                    <span className="floor-scope-row">
                      {card.scopeChips.map(chip => (
                        <span key={chip} className="floor-scope-chip" title={chip}>{chip}</span>
                      ))}
                    </span>
                  )}
                  <span className={`floor-approved-meta${card.unlocksText || card.waitsOnText ? "" : " is-bare"}`}>
                    {(card.unlocksText || card.waitsOnText) && (
                      <span className="floor-approved-foot-left" title={card.unlocksText ?? card.waitsOnText ?? undefined}>
                        {card.unlocksText ?? card.waitsOnText}
                      </span>
                    )}
                    <span className="floor-wait-tag kind-lead">{card.waitTag}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Zone B: Work area */}
        {(() => {
          const restoreDismissedBtn = model.dismissedUnblock.length > 0 ? (
            <button
              type="button"
              className="floor-ub-restore"
              data-testid="floor-unblock-restore"
              onClick={handleRestoreDismissed}
            >
              {`${model.dismissedUnblock.length} dismissed · Show`}
            </button>
          ) : null;
          const sessionDismissNoticeEl = sessionOnlyDismissNotice ? (
            <div className="floor-ub-dismiss-notice" role="status" data-testid="floor-dismiss-session-notice">
              {SESSION_ONLY_DISMISS_NOTICE}
            </div>
          ) : null;
          return (
            <>
              {(model.isEmpty || model.isQuiet) && (restoreDismissedBtn || sessionDismissNoticeEl) && (
                <div className="floor-quiet-dismissed" data-testid="floor-unblock-quiet-bar">
                  {restoreDismissedBtn}
                  {sessionDismissNoticeEl}
                </div>
              )}
              {!model.isEmpty && (
                <div
                  ref={workScrollRef}
                  onScroll={updateBelowCue}
                  style={workMinHeightStyle}
                  className={`floor-work${model.isQuiet ? " is-quiet" : ""}${model.moving.length === 1 && !showUnblock ? " is-solo-work" : ""}${isStackedWork && showBelowCue ? " has-below-cue" : ""}`}
                >
                  {!model.isQuiet ? (
                    <>
                      <div className="floor-work-col is-left">
                        {/* Unblock first — takes zero space when empty */}
                        {(showUnblock || restoreDismissedBtn || sessionDismissNoticeEl) && (
                          <section ref={unblockSecRef} className="floor-unblock" aria-label="Unblock first" data-testid="floor-unblock">
                            <div className="floor-sec-head">
                              <span className={`floor-sec-label${showUnblock ? " is-alert" : ""}`}>Unblock first</span>
                              <span className="floor-sec-meta">
                                {showUnblock && (() => {
                                  const unblockIncomplete = Boolean(proposalsIncomplete);
                                  const unblockCount = formatDecideCount(model.unblock.length, 0, unblockIncomplete);
                                  const unblockDash = isDecideCountDash(model.unblock.length, 0, unblockIncomplete);
                                  return (
                                    <span title={unblockIncomplete && !unblockDash ? `At least ${model.unblock.length}; some proposals couldn't be checked` : undefined}>
                                      {`${unblockCount} open`}
                                    </span>
                                  );
                                })()}
                                {showUnblock && restoreDismissedBtn && " · "}
                                {restoreDismissedBtn}
                              </span>
                            </div>
                            {sessionDismissNoticeEl}
                      {showUnblock && (
                      <div className="floor-unblock-box">
                        {visibleUnblock.map((ub, ubIdx) => {
                          const ageText = ub.kind === "stalled"
                            ? ub.ageText
                            : (formatUnblockAgeLabel(ub.kind, formatLiveDuration(ub.ageSinceAt, null, activityNow)) ?? ub.ageText);
                          const rowNeedsOwnTabStop = ub.actionKind === "decide";
                          return (
                            <div
                              key={ub.key}
                              role={rowNeedsOwnTabStop ? "button" : undefined}
                              tabIndex={rowNeedsOwnTabStop ? 0 : undefined}
                              className={`floor-unblock-row kind-${ub.kind}${model.unblock.length >= 4 ? " is-compact" : ""}`}
                              data-testid={`floor-ub-${ub.key}`}
                              onClick={() => openInspector(ub.key)}
                              onKeyDown={rowNeedsOwnTabStop ? (e => {
                                if (e.target !== e.currentTarget) return;
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openInspector(ub.key);
                                }
                              }) : undefined}
                            >
                              <div className="floor-unblock-left">
                                <span className="floor-unblock-title">
                                  <span className="floor-ub-tag">{ub.tag}</span>
                                  <span className="floor-ub-name" title={ub.title}>{ub.title}</span>
                                </span>
                                {ub.reason && <span className="floor-ub-reason" title={ub.reason}>{ub.reason}</span>}
                              </div>
                              <div className="floor-ub-right">
                                {ageText && <span className="floor-ub-age">{ageText}</span>}
                                {ub.actionKind === "decide" && onOpenDecide ? (
                                  <button
                                    type="button"
                                    className="floor-btn floor-btn-primary"
                                    onClick={e => {
                                      e.stopPropagation();
                                      if ((ub.actionableItems?.length ?? 0) > 1) {
                                        openInspector(ub.key);
                                        return;
                                      }
                                      const target = model.inspectors[ub.key];
                                      onOpenDecide(target ? decideTargetFor(target) : undefined);
                                    }}
                                  >
                                    {canEdit ? "Decide" : "View"}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="floor-btn"
                                    onClick={e => {
                                      e.stopPropagation();
                                      openInspector(ub.key);
                                    }}
                                  >
                                    Inspect
                                  </button>
                                )}
                                {(ub.dismissEntries?.length || (ub.dismissId && ub.dismissSignature)) && (
                                  <button
                                    type="button"
                                    className="floor-btn floor-btn-dismiss"
                                    data-testid={`floor-dismiss-${ub.key}`}
                                    aria-label={`Dismiss ${ub.title}`}
                                    onClick={e => {
                                      e.stopPropagation();
                                      const entries = ub.dismissEntries?.length
                                        ? ub.dismissEntries
                                        : [{ id: ub.dismissId!, signature: ub.dismissSignature! }];
                                      handleDismissUnblock(entries, ub.key, ub.title, ubIdx, false);
                                    }}
                                  >
                                    Dismiss
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        {(hiddenUnblockCount > 0 || (unblockExpanded && model.unblock.length > 5)) && (
                          <button
                            type="button"
                            className="floor-more-btn is-alert"
                            data-testid="floor-unblock-more"
                            aria-expanded={unblockExpanded}
                            onClick={() => setUnblockExpanded(x => !x)}
                          >
                            {unblockExpanded ? "Show fewer" : `+${hiddenUnblockCount} more`}
                          </button>
                        )}
                      </div>
                      )}
                    </section>
                  )}

                  {/* Moving now */}
                  <section
                    className={`floor-moving${soloCompactBox && oneMovingFillLeft ? " is-solo-tight" : ""}${oneMovingFillLeft ? " is-solo-left-share" : ""}`}
                    style={movingMinHeightStyle}
                    aria-label="Moving now"
                    data-testid="floor-moving"
                  >
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">Moving now</span>
                      <span className="floor-sec-meta">{`${model.moving.length} ${model.moving.length === 1 ? "work item moving" : "work items moving"}`}</span>
                    </div>
                    {model.moving.length > 0 ? (
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.moving > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={movingScrollRef}
                          onScroll={updateScrollCues}
                          className={`floor-stations-box${model.moving.length === 1 ? " is-solo" : model.moving.length === 2 ? " is-spacious" : ""}${soloCompactBox ? " is-solo-sparse" : ""}`}
                        >
                        {visibleMoving.map((card) => {
                          const isSelected = selectedKey === card.key;
                          const isChanged = changedKeys.has(card.key);
                          const isSolo = model.moving.length === 1;
                          const isSpacious = model.moving.length === 2;
                          const lastActiveText = formatLastActiveLabel(card.lastActiveAt ?? null, activityNow, card.stalled);
                          const turn = formatLiveDuration(card.turnStartedAt, card.turnElapsedText, activityNow);
                          const age = formatLiveDuration(card.startedAt, card.elapsedText, activityNow);
                          const title = card.title.trim().toLowerCase();
                          const feature = card.featureTitle?.trim().toLowerCase();
                          const featureContext = feature && title !== feature && !title.startsWith(`${feature} · `)
                            ? card.featureTitle
                            : null;
                          const stepDetail = [card.stepText, featureContext].filter(Boolean).join(" · ");
                          const showPieces = card.pieces.length >= 2;
                          const showDeps = (isSolo || isSpacious) && (card.waitsOn.length > 0 || card.unblocks.length > 0);
                          const hasSparseSoloContent = isSolo && !showPieces && !showDeps;

                          return (
                            <div
                              key={card.key}
                              role="button"
                              tabIndex={0}
                              data-testid={`floor-station-${card.rowKey}`}
                              data-changed={isChanged ? "true" : undefined}
                              className={`floor-station state-${card.state}${isSolo ? " is-solo" : isSpacious ? " is-spacious" : ""}${hasSparseSoloContent ? " is-sparse" : ""}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
                              aria-pressed={isSelected}
                              onClick={() => openInspector(card.key)}
                              onKeyDown={e => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openInspector(card.key);
                                }
                              }}
                            >
                              <div className="floor-st-top">
                                <span className="floor-st-title-wrap">
                                  <span className="floor-st-name" title={card.title}>{card.title}</span>
                                  <span className={`floor-st-pill state-${card.state}`}>{card.pillLabel}</span>
                                  {card.checkLoopLabel && (
                                    <span className="floor-st-checkloop" data-testid="floor-st-checkloop" title="Repeated review checks on this job">
                                      {card.checkLoopLabel}
                                    </span>
                                  )}
                                </span>
                                <span className="floor-st-right">
                                  {lastActiveText && (
                                    <span className={`floor-st-last-active state-${card.state}`}>
                                      {lastActiveText}
                                    </span>
                                  )}
                                  <span
                                    className={`floor-hb state-${card.state}${card.stalled ? " is-flat" : ""}`}
                                    aria-hidden="true"
                                  >
                                    <span />
                                    <span />
                                    <span />
                                    <span />
                                  </span>
                                </span>
                              </div>

                              {(card.workerLabel || stepDetail || turn || age) && (
                                <div className="floor-st-meta">
                                  <span className="floor-st-meta-left">
                                    {card.workerLabel && (
                                      <span className="floor-st-worker" title={card.workerLabel}>{card.workerLabel}</span>
                                    )}
                                    {(turn || age) && (
                                      <span className="floor-st-started" data-testid="floor-st-ages">
                                        {[turn && `Turn ${turn}`, age && `Feature age ${age}`].filter(Boolean).join(" · ")}
                                      </span>
                                    )}
                                  </span>
                                  {stepDetail && <span className="floor-st-step" title={stepDetail}>{stepDetail}</span>}
                                </div>
                              )}

                              {card.doing && (
                                <div className="floor-st-doing" data-testid="floor-st-doing" title={card.doing}>
                                  {card.doing}
                                </div>
                              )}

                              <ChunkStrip chunks={card.chunks} title={card.chunksTitle} />

                              {card.stalled && !showPieces && card.reason && (
                                <div className="floor-st-reason" data-testid="floor-st-reason" title={card.reason}>
                                  {card.reason}
                                </div>
                              )}

                              {showPieces && (
                                <div className={`floor-st-pieces-row${!isPhone && card.agentId && onOpenAgent ? " has-chat" : ""}`}>
                                  <div className="floor-st-pieces">
                                    {card.pieces.slice(0, isSolo ? 9 : 4).map((p, i) => (
                                      <span key={p.key} className={`floor-st-piece state-${p.state}`} title={p.title}>
                                        {card.pieces.length > 4 ? p.title : `${i + 1}. ${p.title}`}
                                      </span>
                                    ))}
                                  </div>
                                  {!isPhone && card.agentId && onOpenAgent && (
                                    <button
                                      type="button"
                                      className="floor-btn floor-st-chat-btn"
                                      onClick={e => {
                                        e.stopPropagation();
                                        onOpenAgent(card.agentId!);
                                      }}
                                    >
                                      Chat
                                    </button>
                                  )}
                                </div>
                              )}

                              {showDeps && (
                                <div className="floor-st-deps">
                                  {card.waitsOn.length > 0 && (
                                    <span className="floor-st-dep-box">
                                      <strong>Waits on: </strong>
                                      {card.waitsOn.join(", ")}
                                    </span>
                                  )}
                                  {card.unblocks.length > 0 && (
                                    <span className="floor-st-dep-box">
                                      <strong>Unblocks: </strong>
                                      {card.unblocks.join(", ")}
                                    </span>
                                  )}
                                </div>
                              )}

                              {card.agentId && onOpenAgent && (!showPieces || isPhone) && (
                                <div className="floor-st-foot">
                                  <button
                                    type="button"
                                    className="floor-btn"
                                    onClick={e => {
                                      e.stopPropagation();
                                      onOpenAgent(card.agentId!);
                                    }}
                                  >
                                    Chat
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {hiddenMovingCount > 0 && (() => {
                          const firstRatio = model.moving.find(c => c.stepRatio)?.stepRatio ?? null;
                          const phoneCollapsedLabel = firstRatio
                            ? `Show ${model.moving.length} active · ${firstRatio}`
                            : `Show ${model.moving.length} active`;
                          return (
                          <button
                            type="button"
                            className="floor-more-btn"
                            data-testid="floor-moving-more"
                            onClick={() => (isPhone ? setPhoneMovingExpanded(true) : openListDrawer("moving"))}
                          >
                            {isPhone
                              ? (visibleMoving.length === 0 ? phoneCollapsedLabel : `+${hiddenMovingCount} more active`)
                              : `+${hiddenMovingCount} more moving`}
                          </button>
                          );
                        })()}
                        {isPhone && phoneMovingExpanded && model.moving.length > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn"
                            data-testid="floor-moving-collapse"
                            onClick={() => setPhoneMovingExpanded(false)}
                          >
                            Collapse active list
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.moving > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-moving-more-below"
                            onClick={() => scrollBoxDown(movingScrollRef.current)}
                          >
                            {`${scrollHidden.moving} more below`}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="floor-empty-box is-grow">
                        <span>No work items moving right now.</span>
                      </div>
                    )}
                  </section>

                  {oneMovingFillLeft && (
                    <section
                      ref={belowNextRef}
                      className="floor-next"
                      aria-label="Next up"
                      data-testid="floor-next"
                    >
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{nextSplitMeta}</span>
                      </div>
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.next > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={nextScrollRef}
                          onScroll={updateScrollCues}
                          className={["floor-next-box", `cols-${nextCols}`, nextDensity].filter(Boolean).join(" ")}
                        >
                        {visibleNext.map(item => (
                          <button
                            type="button"
                            key={item.key}
                            className={`floor-next-item${item.isApproved ? " is-approved" : ""}`}
                            data-testid={`floor-next-${item.rowKey}`}
                            onClick={() => openInspector(item.key)}
                          >
                            <span className="floor-next-head">
                              <span className="floor-next-name" title={item.title}>{item.title}</span>
                              {item.waitLabel && item.waitKind && (
                                <span className={`floor-wait-tag kind-${item.waitKind}`}>{item.waitLabel}</span>
                              )}
                            </span>
                            {item.detail && <span className="floor-next-detail" title={item.detail}>{item.detail}</span>}
                            {(item.unlocksText || item.waitsOnText) && (
                              <span className="floor-next-foot">
                                {item.unlocksText ?? item.waitsOnText}
                              </span>
                            )}
                          </button>
                        ))}
                        {hiddenNextCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn is-span-all"
                            data-testid="floor-next-more"
                            onClick={() => openListDrawer("next")}
                          >
                            {`+${hiddenNextCount} more queued`}
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.next > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-next-more-below"
                            onClick={() => scrollBoxDown(nextScrollRef.current)}
                          >
                            {`${scrollHidden.next} more below`}
                          </button>
                        )}
                      </div>
                    </section>
                  )}
                </div>

                {/* Right column: Next up (unless stacked under solo moving card) + What finished */}
                <div ref={rightColRef} className="floor-work-col is-right">
                  {!oneMovingFillLeft && model.nextUp.length > 0 && (
                    <section
                      ref={belowNextRef}
                      className="floor-next"
                      style={rightNextStyle}
                      aria-label="Next up"
                      data-testid="floor-next"
                    >
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{nextSplitMeta}</span>
                      </div>
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.next > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={nextScrollRef}
                          onScroll={updateScrollCues}
                          className={["floor-next-box", `cols-${nextCols}`, nextDensity].filter(Boolean).join(" ")}
                        >
                        {visibleNext.map(item => (
                          <button
                            type="button"
                            key={item.key}
                            className={`floor-next-item${item.isApproved ? " is-approved" : ""}`}
                            data-testid={`floor-next-${item.rowKey}`}
                            onClick={() => openInspector(item.key)}
                          >
                            <span className="floor-next-head">
                              <span className="floor-next-name" title={item.title}>{item.title}</span>
                              {item.waitLabel && item.waitKind && (
                                <span className={`floor-wait-tag kind-${item.waitKind}`}>{item.waitLabel}</span>
                              )}
                            </span>
                            {item.detail && <span className="floor-next-detail" title={item.detail}>{item.detail}</span>}
                            {(item.unlocksText || item.waitsOnText) && (
                              <span className="floor-next-foot">
                                {item.unlocksText ?? item.waitsOnText}
                              </span>
                            )}
                          </button>
                        ))}
                        {hiddenNextCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn is-span-all"
                            data-testid="floor-next-more"
                            onClick={() => openListDrawer("next")}
                          >
                            {`+${hiddenNextCount} more queued`}
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.next > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-next-more-below"
                            onClick={() => scrollBoxDown(nextScrollRef.current)}
                          >
                            {`${scrollHidden.next} more below`}
                          </button>
                        )}
                      </div>
                    </section>
                  )}

                  <section
                    ref={belowDoneRef}
                    className="floor-done"
                    style={rightDoneStyle}
                    aria-label="What finished"
                    data-testid="floor-done"
                  >
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{doneHeaderMeta}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.done > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={doneScrollRef}
                          onScroll={updateScrollCues}
                          className={["floor-done-box", `cols-${doneCols}`, doneDensity].filter(Boolean).join(" ")}
                        >
                        {visibleDone.map(fn => (
                          <button
                            type="button"
                            key={fn.key}
                            className={`floor-fin-item${fn.isLive ? "" : " is-built-only"}`}
                            data-testid={`floor-fin-${fn.rowKey ?? fn.key}`}
                            onClick={() => openInspector(fn.key)}
                          >
                            <span className="floor-fin-top">
                              <span className="floor-fin-main">
                                <span className={`floor-fin-pip${fn.isLive ? "" : " is-built-only"}`} aria-hidden="true" />
                                <span className="floor-fin-name" title={fn.title}>{fn.title}</span>
                              </span>
                              {!doneTimeOnSecondLine && fn.timeLabel && (
                                <span className="floor-fin-time">{fn.timeLabel}</span>
                              )}
                            </span>
                            {doneTimeOnSecondLine ? (
                              <span className="floor-fin-sub-row">
                                <span className="floor-fin-sub" title={[fn.subLabel, fn.detailText].filter(Boolean).join(" · ")}>
                                  <strong>{fn.subLabel}</strong>
                                  {fn.detailText ? ` · ${fn.detailText}` : ""}
                                  {fn.partCount >= 2 ? ` · ${fn.partCount} parts` : ""}
                                </span>
                                {fn.timeLabel && <span className="floor-fin-time">{fn.timeLabel}</span>}
                              </span>
                            ) : (
                              <span className="floor-fin-sub" title={[fn.subLabel, fn.detailText].filter(Boolean).join(" · ")}>
                                <strong>{fn.subLabel}</strong>
                                {fn.detailText ? ` · ${fn.detailText}` : ""}
                                {fn.partCount >= 2 ? ` · ${fn.partCount} parts` : ""}
                              </span>
                            )}
                          </button>
                        ))}
                        {hiddenDoneCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn is-span-all"
                            data-testid="floor-done-more"
                            onClick={() => openListDrawer("done")}
                          >
                            {`+${hiddenDoneCount} more finished`}
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.done > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-done-more-below"
                            onClick={() => scrollBoxDown(doneScrollRef.current)}
                          >
                            {`${scrollHidden.done} more below`}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="floor-empty-box is-grow">
                        <span>Nothing finished today yet.</span>
                      </div>
                    )}
                  </section>
                </div>
              </>
            ) : (
              /* Quiet layout: balanced full-height Next up | What finished */
              <>
                <div className="floor-work-col">
                  {model.nextUp.length > 0 ? (
                    <section ref={belowNextRef} className="floor-next is-quiet-full" aria-label="Next up" data-testid="floor-next">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{nextSplitMeta}</span>
                      </div>
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.next > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={nextScrollRef}
                          onScroll={updateScrollCues}
                          className={["floor-next-box", `cols-${nextCols}`, nextDensity].filter(Boolean).join(" ")}
                        >
                        {visibleNext.map(item => (
                          <button
                            type="button"
                            key={item.key}
                            className={`floor-next-item${item.isApproved ? " is-approved" : ""}`}
                            data-testid={`floor-next-${item.rowKey}`}
                            onClick={() => openInspector(item.key)}
                          >
                            <span className="floor-next-head">
                              <span className="floor-next-name" title={item.title}>{item.title}</span>
                              {item.waitLabel && item.waitKind && (
                                <span className={`floor-wait-tag kind-${item.waitKind}`}>{item.waitLabel}</span>
                              )}
                            </span>
                            {item.detail && <span className="floor-next-detail" title={item.detail}>{item.detail}</span>}
                            {item.scopeChips.length > 0 && (
                              <span className="floor-scope-row">
                                {item.scopeChips.map(chip => (
                                  <span key={chip} className="floor-scope-chip" title={chip}>{chip}</span>
                                ))}
                              </span>
                            )}
                            {(item.unlocksText || item.waitsOnText) && (
                              <span className="floor-next-foot">
                                {item.unlocksText ?? item.waitsOnText}
                              </span>
                            )}
                          </button>
                        ))}
                        {hiddenNextCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn is-span-all"
                            data-testid="floor-next-more"
                            onClick={() => openListDrawer("next")}
                          >
                            {`+${hiddenNextCount} more queued`}
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.next > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-next-more-below"
                            onClick={() => scrollBoxDown(nextScrollRef.current)}
                          >
                            {`${scrollHidden.next} more below`}
                          </button>
                        )}
                      </div>
                    </section>
                  ) : (
                    <div className="floor-empty-box is-grow is-centered">
                      <span className="floor-empty-title">Quiet day</span>
                      <span className="floor-empty-sub">No active blockers or moving work items right now.</span>
                    </div>
                  )}
                </div>

                <div ref={rightColRef} className="floor-work-col">
                  <section ref={belowDoneRef} className="floor-done" aria-label="What finished" data-testid="floor-done">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{doneHeaderMeta}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div className={`floor-scroll-box-wrap${!isStackedWork && scrollHidden.done > 0 ? " has-more-cue" : ""}`}>
                        <div
                          ref={doneScrollRef}
                          onScroll={updateScrollCues}
                          className={["floor-done-box", `cols-${doneCols}`, doneDensity].filter(Boolean).join(" ")}
                        >
                        {visibleDone.map(fn => (
                          <button
                            type="button"
                            key={fn.key}
                            className={`floor-fin-item${fn.isLive ? "" : " is-built-only"}`}
                            data-testid={`floor-fin-${fn.rowKey ?? fn.key}`}
                            onClick={() => openInspector(fn.key)}
                          >
                            <span className="floor-fin-top">
                              <span className="floor-fin-main">
                                <span className={`floor-fin-pip${fn.isLive ? "" : " is-built-only"}`} aria-hidden="true" />
                                <span className="floor-fin-name" title={fn.title}>{fn.title}</span>
                              </span>
                              {!doneTimeOnSecondLine && fn.timeLabel && (
                                <span className="floor-fin-time">{fn.timeLabel}</span>
                              )}
                            </span>
                            {doneTimeOnSecondLine ? (
                              <span className="floor-fin-sub-row">
                                <span className="floor-fin-sub" title={[fn.subLabel, fn.detailText].filter(Boolean).join(" · ")}>
                                  <strong>{fn.subLabel}</strong>
                                  {fn.detailText ? ` · ${fn.detailText}` : ""}
                                  {fn.partCount >= 2 ? ` · ${fn.partCount} parts` : ""}
                                </span>
                                {fn.timeLabel && <span className="floor-fin-time">{fn.timeLabel}</span>}
                              </span>
                            ) : (
                              <span className="floor-fin-sub" title={[fn.subLabel, fn.detailText].filter(Boolean).join(" · ")}>
                                <strong>{fn.subLabel}</strong>
                                {fn.detailText ? ` · ${fn.detailText}` : ""}
                                {fn.partCount >= 2 ? ` · ${fn.partCount} parts` : ""}
                              </span>
                            )}
                          </button>
                        ))}
                        {hiddenDoneCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn is-span-all"
                            data-testid="floor-done-more"
                            onClick={() => openListDrawer("done")}
                          >
                            {`+${hiddenDoneCount} more finished`}
                          </button>
                        )}
                        </div>
                        {!isStackedWork && scrollHidden.done > 0 && (
                          <button
                            type="button"
                            className="floor-scroll-more-cue"
                            data-testid="floor-done-more-below"
                            onClick={() => scrollBoxDown(doneScrollRef.current)}
                          >
                            {`${scrollHidden.done} more below`}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="floor-empty-box is-grow is-centered">
                        <span>Nothing finished today yet.</span>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}
          </div>
              )}
            </>
          );
        })()}

        {!model.isEmpty && isStackedWork && showBelowCue && (
          <button
            type="button"
            className="floor-below-cue"
            data-testid="floor-below-cue"
            onClick={scrollToBelow}
          >
            {belowCueLabel}
          </button>
        )}

        {/* Transient Undo bar after Dismiss (within thumb reach on phone, visible at every size) */}
        {lastDismissed && (
          <div className="floor-undo-bar" role="status" aria-live="polite" data-testid="floor-undo-bar">
            <span className="floor-undo-text" title={`Dismissed ${lastDismissed.title}`}>
              {`Dismissed ${lastDismissed.title}`}
            </span>
            <button
              type="button"
              className="floor-btn floor-btn-primary floor-undo-btn"
              data-testid="floor-undo-btn"
              onClick={handleUndoDismiss}
            >
              Undo
            </button>
          </div>
        )}

        {/* Zone C: Slim Finish Strip (Checking -> Built) */}
        <FinishStrip
          checking={model.checkingStrip}
          ready={model.readyStrip}
          onOpenInspector={openInspector}
          onOpenMore={(kind) => openListDrawer(kind)}
        />
        </>}
      </div>

      {/* Overlay Inspector drawer — ~320px wide, never moves the Project Map */}
      {inspector && (
        <aside ref={drawerRef} tabIndex={-1} className="floor-drawer" role="dialog" aria-label={inspector.title} data-testid="floor-inspector">
          <div className="floor-drawer-head">
            <span className="floor-drawer-title" title={inspector.title}>{inspector.title}</span>
            <button type="button" className="floor-btn" data-testid="floor-inspector-close" onClick={() => setSelectedKey(null)}>
              Close
            </button>
          </div>
          <div className="floor-drawer-body">
            <div className="floor-insp-kv">
              <span className="floor-insp-lbl">Status</span>
              <span>{inspector.badge}</span>
              {inspector.workerLabel && <span>{inspector.workerLabel}</span>}
              {inspector.stepRatio && inspector.stepRatio !== inspector.badge && inspector.stepRatio !== inspector.stepText && (
                <span>{inspector.stepRatio}</span>
              )}
              {inspector.stepText && inspector.stepText !== inspector.reason && <span>{inspector.stepText}</span>}
              {inspector.checkLoopLabel && <span>{inspector.checkLoopLabel}</span>}
              {(() => {
                const lastActive = inspector.lastActiveAt !== undefined
                  ? formatLastActiveLabel(inspector.lastActiveAt ?? null, activityNow, inspector.tone === "blocked")
                  : null;
                const liveTurn = inspector.turnStartedAt !== undefined
                  ? formatLiveDuration(inspector.turnStartedAt ?? null, inspector.turnElapsedText ?? null, activityNow)
                  : null;
                const liveTotal = formatLiveDuration(inspector.startedAt, inspector.elapsedText, activityNow);
                return (
                  <>
                    {lastActive && <span>{`${inspectorSuiteMatch ? "Last agent activity" : "Last active"}: ${lastActive === "active now" ? "now" : lastActive.replace(/^last active\s+/i, "")}`}</span>}
                    {liveTurn && <span>{`Current turn age: ${liveTurn}`}</span>}
                    {liveTotal && (
                      <span>{`${inspector.startedLabel ? `${inspector.startedLabel} · ` : ""}Total age: ${liveTotal}`}</span>
                    )}
                  </>
                );
              })()}
            </div>

            {inspectorSuiteMatch && (
              <SuiteProgressRow
                item={inspectorSuiteMatch.item}
                lastKnown={!suiteFeed.live || disconnected}
                compact
              />
            )}

            {inspector.chunks.length > 0 && <ChunkStrip chunks={inspector.chunks} title={inspector.chunksTitle} />}

            {inspector.reason && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Reason</span>
                <span>{inspector.reason}</span>
              </div>
            )}

            {inspector.doing && (() => {
              const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
              const d = norm(inspector.doing);
              if (d === norm(inspector.title)) return null;
              if (inspector.reason && d === norm(inspector.reason)) return null;
              if (inspector.lastLine && d === norm(inspector.lastLine)) return null;
              return (
                <div className="floor-insp-kv" data-testid="floor-insp-doing">
                  <span className="floor-insp-lbl">Doing</span>
                  <span>{inspector.doing}</span>
                </div>
              );
            })()}

            {inspector.lastLine && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Last line</span>
                <span>{inspector.lastLine}</span>
              </div>
            )}

            {inspector.detail && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Detail</span>
                <span>{inspector.detail}</span>
              </div>
            )}

            {inspector.pieces.length > 0 && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">{`Pieces (${inspector.pieces.length})`}</span>
                <div className="floor-insp-pieces" data-testid="floor-insp-pieces">
                  {inspector.pieces.slice(0, 12).map(p => (
                    <div key={p.key} className="floor-insp-piece" data-piece-tone={p.displayTone}>
                      <span className="floor-insp-piece-title" title={p.title}>{p.displayTitle}</span>
                      {p.displayGoal && (
                        <span className="floor-insp-piece-goal" data-testid="floor-insp-piece-goal" title={p.title}>
                          {p.displayGoal}
                        </span>
                      )}
                      <span className={`floor-insp-piece-state tone-${p.displayTone}`}>{p.displayState}</span>
                    </div>
                  ))}
                  {inspector.pieces.length > 12 && (() => {
                    const rest = inspector.pieces.slice(12);
                    const byState = new Map<string, number>();
                    for (const p of rest) byState.set(p.displayState, (byState.get(p.displayState) ?? 0) + 1);
                    const summary = [...byState.entries()].map(([state, count]) => `${count} ${state.toLowerCase()}`).join(" · ");
                    return (
                      <div className="floor-insp-piece-more" data-testid="floor-insp-pieces-more">
                        {`+${rest.length} more: ${summary}`}
                      </div>
                    );
                  })()}
                </div>
              </div>
            )}

            {(inspector.waitsOn.length > 0 || inspector.unblocks.length > 0) && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Dependencies</span>
                {inspector.waitsOn.length > 0 && <span>{`Waits on: ${inspector.waitsOn.join(", ")}`}</span>}
                {inspector.unblocks.length > 0 && <span>{`Unblocks: ${inspector.unblocks.join(", ")}`}</span>}
              </div>
            )}
          </div>
          <div className="floor-insp-actions">
              {inspector.canDecide && onOpenDecide && (
                (inspector.actionableItems?.length ?? 0) > 1 ? (
                  inspector.actionableItems!.map(item => (
                    <button
                      key={`${item.kind}:${item.id}`}
                      type="button"
                      className="floor-btn floor-btn-primary"
                      data-actionable-kind={item.kind}
                      data-actionable-id={item.id}
                      title={item.text}
                      onClick={() => onOpenDecide(decideTargetForItem(inspector, item))}
                    >
                      {`Go to Decide: ${shortChoiceLabel(item)}`}
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    className="floor-btn floor-btn-primary"
                    data-testid="floor-insp-decide"
                    onClick={() => onOpenDecide(decideTargetFor(inspector))}
                  >
                    {canEdit ? "Decide" : "View decision"}
                  </button>
                )
              )}
              {(() => {
                // For row inspectors (moving / unblock), open the exact timeline row rather than a synthetic group key so FeatureDetailView matches the inspected work item.
                const openFeatureKey =
                  (inspector.key.startsWith("mv:") || inspector.key.startsWith("ub:")) && inspector.rowKey
                    ? inspector.rowKey
                    : inspector.featureKey;
                return openFeatureKey && onOpenFeature ? (
                  <button
                    type="button"
                    className="floor-btn floor-btn-cyan"
                    data-testid="floor-insp-feature"
                    onClick={() => onOpenFeature(openFeatureKey)}
                  >
                    Open feature
                  </button>
                ) : null;
              })()}
              {inspector.agentId && onOpenAgent && (
                <button
                  type="button"
                  className="floor-btn"
                  data-testid="floor-insp-agent"
                  onClick={() => onOpenAgent(inspector.agentId!)}
                >
                  Open worker chat
                </button>
              )}
              {(inspector.dismissEntries?.length || (inspector.dismissId && inspector.dismissSignature)) && (
                <button
                  type="button"
                  className="floor-btn floor-btn-dismiss"
                  data-testid="floor-insp-dismiss"
                  onClick={() => {
                    const idx = model.unblock.findIndex(u => u.key === inspector.key);
                    const entries = inspector.dismissEntries?.length
                      ? inspector.dismissEntries
                      : [{ id: inspector.dismissId!, signature: inspector.dismissSignature! }];
                    handleDismissUnblock(entries, inspector.key, inspector.title, idx >= 0 ? idx : 0, true);
                  }}
                >
                  Dismiss
                </button>
              )}
              {onAskOverlord && (
                <button
                  type="button"
                  className="floor-btn"
                  data-testid="floor-insp-ask"
                  onClick={() =>
                    onAskOverlord(
                      !inspector.canDecide && (inspector.tone === "blocked" || inspector.badge === "Failed" || inspector.badge === "Paused" || inspector.badge === "Stalled")
                        ? `What happened with "${inspector.title}"? ${inspector.reason ?? ""}`.trim()
                        : [
                            `Floor item: ${inspector.title} (${projectName || projectId})`,
                            `Status: ${inspector.badge}`,
                            inspector.reason ? `Reason: ${inspector.reason}` : "",
                            inspector.lastLine ? `Last: ${inspector.lastLine}` : "",
                          ]
                            .filter(Boolean)
                            .join("\n"),
                    )
                  }
                >
                  {!inspector.canDecide && (inspector.tone === "blocked" || inspector.badge === "Failed" || inspector.badge === "Paused" || inspector.badge === "Stalled")
                    ? "Ask what happened"
                    : "Ask Overlord"}
                </button>
              )}
          </div>
        </aside>
      )}

      {/* Overflow list drawer (+N more for Moving, Next up, What finished, Checking, or Built) */}
      {listDrawer && (
        <aside
          ref={drawerRef}
          tabIndex={-1}
          className="floor-drawer"
          role="dialog"
          aria-label={
            listDrawer === "moving"
              ? "All moving work"
              : listDrawer === "next"
                ? "All queued items"
                : listDrawer === "done"
                  ? "All finished items"
                  : listDrawer === "checking"
                    ? "All checking items"
                    : "All built items"
          }
          data-testid="floor-list-drawer"
        >
          <div className="floor-drawer-head">
            <span className="floor-drawer-title">
              {listDrawer === "moving"
                ? `Moving now (${model.moving.length} work ${model.moving.length === 1 ? "item" : "items"})`
                : listDrawer === "next"
                  ? nextDrawerFilter === "all"
                    ? `Next up (${model.nextSplit.counts.total})`
                    : `${FLOOR_NEXT_BUCKET_LABELS[nextDrawerFilter]} (${drawerNextItems.length})`
                  : listDrawer === "done"
                    ? `What finished (${model.finished.length})`
                    : listDrawer === "checking"
                      ? `Checking (${model.checkingStrip.length})`
                      : `Built (${model.readyStrip.length})`}
            </span>
            <button type="button" className="floor-btn" data-testid="floor-list-close" onClick={() => setListDrawer(null)}>
              Close
            </button>
          </div>
          {listDrawer === "next" && (
            <div className="floor-next-split-tabs" role="group" aria-label="Next up filter" data-testid="floor-next-split-tabs">
              {(
                [
                  ["all", `All (${model.nextSplit.counts.total})`],
                  ["ready", `Ready (${model.nextSplit.counts.ready})`],
                  ["held", `Held (${model.nextSplit.counts.held})`],
                  ["waiting", `Waiting (${model.nextSplit.counts.waiting})`],
                  ["owner", `Yours (${model.nextSplit.counts.owner})`],
                  ["unknown", `Unknown (${model.nextSplit.counts.unknown})`],
                ] as [NextDrawerFilter, string][]
              ).map(([filterKey, label]) => (
                <button
                  key={filterKey}
                  type="button"
                  aria-pressed={nextDrawerFilter === filterKey}
                  data-testid={`floor-next-filter-${filterKey}`}
                  className={`floor-next-split-tab${nextDrawerFilter === filterKey ? " is-active" : ""}`}
                  onClick={() => setNextDrawerFilter(filterKey)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <div className="floor-feed-list">
            {listDrawer === "moving" && model.moving.map(m => {
              const lastActive = formatLastActiveLabel(m.lastActiveAt ?? null, activityNow, m.stalled);
              return (
                <button
                  type="button"
                  key={m.key}
                  className="floor-feed-row"
                  onClick={() => openInspector(m.key)}
                >
                  <span className="floor-feed-top">
                    <span title={m.title}>{m.title}</span>
                    <span className="floor-feed-time">{lastActive ?? ""}</span>
                  </span>
                  <span className="floor-feed-detail">{[m.pillLabel, m.checkLoopLabel, m.stepText].filter(Boolean).join(" · ")}</span>
                </button>
              );
            })}
            {listDrawer === "next" && drawerNextItems.map(item => (
              <button
                type="button"
                key={item.key}
                className="floor-feed-row"
                data-testid={`floor-list-next-${item.dedupeKey}`}
                onClick={() => openInspector(item.key)}
              >
                <span className="floor-feed-top">
                  <span title={item.title}>{item.title}</span>
                  <span className="floor-feed-time">{item.waitLabel ?? FLOOR_NEXT_BUCKET_LABELS[item.nextBucket]}</span>
                </span>
                {(item.waitsOnText || item.detail) && (
                  <span className="floor-feed-detail">{[item.waitsOnText, item.detail].filter(Boolean).join(" · ")}</span>
                )}
              </button>
            ))}
            {listDrawer === "done" && model.finished.map(fn => (
              <button
                type="button"
                key={fn.key}
                className="floor-feed-row"
                onClick={() => openInspector(fn.key)}
              >
                <span className="floor-feed-top">
                  <span title={fn.title}>{fn.title}</span>
                  <span className="floor-feed-time">{fn.timeLabel ?? ""}</span>
                </span>
                <span className="floor-feed-detail">{[fn.subLabel, fn.detailText].filter(Boolean).join(" · ")}</span>
              </button>
            ))}
            {listDrawer === "checking" && model.checkingStrip.map(chip => (
              <button
                type="button"
                key={chip.key}
                className="floor-feed-row"
                onClick={() => openInspector(chip.targetKey)}
              >
                <span className="floor-feed-top">
                  <span title={chip.title}>{chip.title}</span>
                  <span className="floor-feed-time">Checking</span>
                </span>
              </button>
            ))}
            {listDrawer === "ready" && model.readyStrip.map(chip => (
              <button
                type="button"
                key={chip.key}
                className="floor-feed-row"
                onClick={() => openInspector(chip.targetKey)}
              >
                <span className="floor-feed-top">
                  <span title={chip.title}>{chip.title}</span>
                  <span className="floor-feed-time">Built</span>
                </span>
              </button>
            ))}
          </div>
        </aside>
      )}

      {/* On-demand Feed drawer */}
      {feedOpen && (
        <aside ref={drawerRef} tabIndex={-1} className="floor-drawer" role="dialog" aria-label="Activity feed" data-testid="floor-feed-drawer">
          <div className="floor-drawer-head">
            <span className="floor-drawer-title">Activity feed</span>
            <button type="button" className="floor-btn" data-testid="floor-feed-close" onClick={() => setFeedOpen(false)}>
              Close
            </button>
          </div>
          <div className="floor-feed-list">
            {model.feed.length > 0 ? (
              model.feed.map(entry => {
                const canOpen = Boolean(entry.targetKey && model.inspectors[entry.targetKey]);
                const inner = (
                  <>
                    <span className="floor-feed-top">
                      <span title={entry.title}>{entry.title}</span>
                      {entry.timeLabel && <span className="floor-feed-time">{entry.timeLabel}</span>}
                    </span>
                    {entry.detail && <span className="floor-feed-detail">{entry.detail}</span>}
                  </>
                );
                return canOpen ? (
                  <button
                    type="button"
                    key={entry.key}
                    className="floor-feed-row"
                    onClick={() => openInspector(entry.targetKey!)}
                  >
                    {inner}
                  </button>
                ) : (
                  <div key={entry.key} className="floor-feed-row">
                    {inner}
                  </div>
                );
              })
            ) : (
              <div className="floor-empty-box is-centered">
                <span>No activity recorded yet.</span>
              </div>
            )}
          </div>
        </aside>
      )}
    </section>
  );
}
