// Floor: live per-project Timeline view.
// Pure rendering over buildFloorModel (src/floorLogic.ts).
// Zero Try buttons, zero jump-button rows, zero per-feature spend.
// One shared clock runs while mounted and visible; activity cues freeze when disconnected.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildFloorModel,
  diffStateSignatures,
  formatAccountFuelLine,
  formatSyncAge,
  mapColsCount,
  type FloorChunk,
  type FloorInspectorTarget,
} from "./floorLogic";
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
};

type ListDrawerKind = "moving" | "next" | "done" | null;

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

function decideTargetFor(insp: FloorInspectorTarget): TimelineDecideTarget | undefined {
  if (insp.decideKind === "proposal" && insp.rowKey) {
    return { kind: "proposal", askId: insp.rowKey, key: insp.rowKey };
  }
  const item = insp.actionableItem;
  if (item?.kind === "held-work") {
    return { kind: "held-work", workId: item.id, askId: `held:${item.id}`, key: insp.rowKey ?? item.id };
  }
  if (item?.kind === "blocked-unit") {
    return { kind: "blocked-work", workId: item.id, askId: `blocked:${item.id}`, key: insp.rowKey ?? item.id };
  }
  if (item?.kind === "ask-agent") {
    return { askId: item.id, key: insp.rowKey ?? item.id };
  }
  if (insp.workId) return { workId: insp.workId, key: insp.rowKey ?? insp.workId };
  return undefined;
}

function ChunkStrip({ chunks }: { chunks: readonly FloorChunk[] }) {
  if (!chunks.length) return null;
  return (
    <div className="floor-chunks" aria-hidden="true">
      {chunks.map(ch => (
        <span key={ch.key} className={`floor-chunk state-${ch.state}`} title={ch.label}>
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

/** Compute how many moving cards fit as full cards vs compact 1-row cards (never half-cut). */
function computeMovingFit(
  total: number,
  containerH: number,
  isWide: boolean,
): { fullCount: number; visibleCount: number; allFull: boolean } {
  if (total === 0) return { fullCount: 0, visibleCount: 0, allFull: true };
  if (containerH <= 0) return { fullCount: total, visibleCount: total, allFull: true };

  const pad = isWide ? 18 : 14;
  const gap = isWide ? 10 : 6;
  const fullMin = total === 1 ? 180 : isWide ? 168 : 124;
  const compactRow = isWide ? 44 : 36;
  const moreBtnReserve = isWide ? 36 : 30;
  const usable = Math.max(0, containerH - pad);

  const neededAllFull = total * fullMin + Math.max(0, total - 1) * gap;
  if (neededAllFull <= usable) {
    return { fullCount: total, visibleCount: total, allFull: true };
  }

  for (let k = total - 1; k >= 0; k--) {
    const comp = total - k;
    const needed = k * fullMin + comp * compactRow + Math.max(0, total - 1) * gap;
    if (needed <= usable) {
      return { fullCount: k, visibleCount: total, allFull: false };
    }
  }

  // Even all compact rows exceed height: show whole rows + "+N more" button.
  const fit = Math.max(1, Math.floor((usable - moreBtnReserve + gap) / (compactRow + gap)));
  return { fullCount: 0, visibleCount: Math.min(total, fit), allFull: false };
}

/** Compute how many whole grid rows fit in a container (never half-cut). */
function computeGridFit(
  total: number,
  cols: number,
  containerH: number,
  rowMinH: number,
  gap: number,
  pad: number,
  moreBtnReserve: number,
): number {
  if (total === 0 || containerH <= 0) return total;
  const safeCols = Math.max(1, cols);
  const totalRows = Math.ceil(total / safeCols);
  const usable = Math.max(0, containerH - pad);
  const fullNeeded = totalRows * rowMinH + Math.max(0, totalRows - 1) * gap;
  if (fullNeeded <= usable) return total;
  const fitRows = Math.max(1, Math.floor((usable - moreBtnReserve + gap) / (rowMinH + gap)));
  return Math.min(total, fitRows * safeCols);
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
}: FloorViewProps) {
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
  const [unblockExpanded, setUnblockExpanded] = useState(false);

  const [rootRef, rootSize] = useElementSize<HTMLElement>();
  const sectionRef = useRef<HTMLElement | null>(null);
  const attachRootRef = useCallback((node: HTMLElement | null) => {
    sectionRef.current = node;
    rootRef(node);
  }, [rootRef]);
  const drawerRef = useRef<HTMLElement | null>(null);
  const drawerOpenerRef = useRef<unknown>(null);
  const prevDrawerKeyRef = useRef<string | null>(null);
  const [movingBoxRef, movingSize] = useElementSize<HTMLDivElement>();
  const [nextBoxRef, nextSize] = useElementSize<HTMLDivElement>();
  const [doneBoxRef, doneSize] = useElementSize<HTMLDivElement>();
  const isWide = rootSize.w >= 1750;

  // Build model ONLY when data changes (NOT on every 1s clock tick).
  const model = useMemo(
    () =>
      buildFloorModel({
        timing,
        groupsExtra,
        status,
        projectId,
        views,
        promises,
        now: Date.now(),
        disconnected,
        lastSyncedMs,
      }),
    [timing, groupsExtra, status, projectId, views, promises, disconnected, lastSyncedMs],
  );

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
    setFeedOpen(false);
    setListDrawer(null);
    setUnblockExpanded(false);
  }, [projectId]);

  const minuteBucket = Math.floor(now / 60_000);
  const activityNow = disconnected && lastSyncedMs !== null && Number.isFinite(lastSyncedMs)
    ? lastSyncedMs
    : now;
  const lastSyncedLabel = formatSyncAge(lastSyncedMs, now, disconnected);
  const fuel = useAccountFuel(minuteBucket);
  const inspector: FloorInspectorTarget | null = selectedKey ? model.inspectors[selectedKey] ?? null : null;
  const activeDrawerKey = inspector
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
      if (feedOpen) setFeedOpen(false);
      else if (listDrawer) setListDrawer(null);
      else setSelectedKey(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasOpenDrawer, feedOpen, listDrawer]);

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

  const openListDrawer = (kind: Exclude<ListDrawerKind, null>) => {
    captureOpenerIfOutside();
    setSelectedKey(null);
    setFeedOpen(false);
    setListDrawer(kind);
  };

  const toggleFeed = () => {
    if (!feedOpen) captureOpenerIfOutside();
    setSelectedKey(null);
    setListDrawer(null);
    setFeedOpen(o => !o);
  };

  const titleText = projectName ? `${projectName} · Floor` : "Floor";
  const cols = mapColsCount(model.mapTiles.length);
  const isDenseMap = model.mapTiles.length > 12;
  const isUltraDenseMap = model.mapTiles.length > 24;
  const showUnblock = model.unblock.length > 0;
  const showApprovedBand = model.approved.length > 0;
  const linkedTileCount = model.counts.total - (model.counts.unmapped > 0 ? 1 : 0);
  const mapHeaderLabel = model.counts.unmapped > 0
    ? `Project map · ${linkedTileCount} ${linkedTileCount === 1 ? "feature" : "features"} + Unmapped`
    : `Project map · ${model.counts.total} ${model.counts.total === 1 ? "feature" : "features"}`;

  // Unblock first: show all items when <= 5 or expanded; otherwise show 4 + "+N more".
  const unblockCap = unblockExpanded || model.unblock.length <= 5 ? model.unblock.length : 4;
  const visibleUnblock = model.unblock.slice(0, unblockCap);
  const hiddenUnblockCount = Math.max(0, model.unblock.length - visibleUnblock.length);

  // Moving now fit calculation (never half-cut; overflowing cards collapse to 1 row).
  const movingFit = computeMovingFit(model.moving.length, movingSize.h, isWide);
  const visibleMoving = model.moving.slice(0, movingFit.visibleCount);
  const hiddenMovingCount = Math.max(0, model.moving.length - visibleMoving.length);

  // Next up & What finished columns (avoid orphan lone items where possible).
  const nextCols = model.nextUp.length >= 2 && (model.isQuiet || model.nextUp.length >= 5) ? 2 : 1;
  const doneCols =
    model.finished.length >= 12 && (isWide || model.finished.length >= 15)
      ? 3
      : model.finished.length >= 6 || (model.isQuiet && model.finished.length >= 4)
        ? 2
        : 1;
  const doneTimeOnSecondLine = doneCols >= 3;

  const nextDensity = densityClass(model.nextUp.length, nextCols);
  const doneDensity = densityClass(model.finished.length, doneCols);

  const nextGap = isWide ? 8 : 6;
  const nextPad = isWide ? 18 : 14;
  const nextRowMin = nextDensity === "is-compact" ? (isWide ? 48 : 42) : (isWide ? 62 : 50);
  const nextVisibleCount = computeGridFit(
    model.nextUp.length,
    nextCols,
    nextSize.h,
    nextRowMin,
    nextGap,
    nextPad,
    30,
  );
  const visibleNext = model.nextUp.slice(0, nextVisibleCount);
  const hiddenNextCount = Math.max(0, model.nextUp.length - visibleNext.length);

  const doneGap = isWide ? 8 : 5;
  const donePad = isWide ? 18 : 14;
  const doneRowMin = model.finished.length >= 12 ? (isWide ? 48 : 42) : (isWide ? 56 : 44);
  const doneVisibleCount = computeGridFit(
    model.finished.length,
    doneCols,
    doneSize.h,
    doneRowMin,
    doneGap,
    donePad,
    30,
  );
  const visibleDone = model.finished.slice(0, doneVisibleCount);
  const hiddenDoneCount = Math.max(0, model.finished.length - visibleDone.length);

  // Proportional column shares so sparse regions donate space to busy neighbors.
  const nextRows = Math.max(1, Math.ceil(model.nextUp.length / nextCols));
  const doneRows = Math.max(1, Math.ceil(model.finished.length / doneCols));
  const rightTotalRows = nextRows + doneRows;
  const nextGrow = model.nextUp.length > 0 && model.finished.length > 0
    ? Math.max(1, Math.min(4, nextRows / Math.max(1, rightTotalRows) * 4))
    : 1;
  const doneGrow = model.nextUp.length > 0 && model.finished.length > 0
    ? Math.max(1, Math.min(4, doneRows / Math.max(1, rightTotalRows) * 4))
    : 1;

  // Quiet-day band weighting: give Approved more height than Next up since Approved carries detail/chips.
  const approvedGrow = model.approved.length > 0 ? Math.min(1.25, 0.72 + model.approved.length * 0.14) : 0;

  const lampClass = disconnected
    ? "is-disconnected"
    : model.counts.blocked > 0 || model.counts.needs > 0
      ? "is-blocked"
      : model.counts.moving === 0
        ? "is-quiet"
        : "";

  const blockedTileTotal = model.counts.blocked + model.counts.needs;

  return (
    <section
      ref={attachRootRef}
      tabIndex={-1}
      className="floor-win"
      data-testid="floor-view"
      data-disconnected={disconnected ? "true" : undefined}
      data-quiet={model.isQuiet ? "true" : undefined}
      data-readonly={!canEdit ? "true" : undefined}
      data-flash-seq={flashSeq}
      aria-label={titleText}
    >
      {/* Slim header with account-wide fuel and existing view switch */}
      <header className="floor-head">
        <div className="floor-head-left">
          <span className="floor-title" data-testid="floor-title">{titleText}</span>
        </div>
        <div className="floor-head-right">
          {fuel && (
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
          {promiseSwitch}
        </div>
      </header>

      {/* One-line ticker bar + on-demand Feed button + sync readout */}
      <div className="floor-ticker-bar">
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
      </div>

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

      {/* Main body */}
      <div className={`floor-body${model.isEmpty ? " is-empty" : ""}`}>
        {/* Zone A: Fixed-position Project Map */}
        {model.mapTiles.length > 0 && (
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
                title="Tile counts match the visible Project Map tiles"
              >
                <span className="floor-cnt-live">{`${model.counts.live} Live`}</span>
                <span className="floor-cnt-moving">{`${model.counts.moving} Moving`}</span>
                <span className="floor-cnt-blocked">{`${blockedTileTotal} Blocked`}</span>
                {model.counts.builtNotLive > 0 && (
                  <span className="floor-cnt-ready">{`${model.counts.builtNotLive} Ready`}</span>
                )}
                <span className="floor-cnt-next">{`${model.counts.next} Next`}</span>
                {model.counts.unmapped > 0 && (
                  <span className="floor-cnt-unmapped">{`${model.counts.unmapped} Unmapped`}</span>
                )}
              </div>
            </div>

            <div className={`floor-map-grid cols-${cols}${isDenseMap ? " is-dense" : ""}${isUltraDenseMap ? " is-ultra" : ""}`}>
              {model.mapTiles.map(tile => {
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
                    {!isUltraDenseMap && tile.stepText && (
                      <span className="floor-tile-step" title={tile.stepText}>{tile.stepText}</span>
                    )}
                    {!isUltraDenseMap && (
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
              })}
            </div>
          </section>
        )}

        {/* Empty state when project has zero tracked items */}
        {model.isEmpty && (
          <div className="floor-empty-box is-centered" data-testid="floor-empty">
            <span className="floor-empty-title">
              {model.disconnected ? "Waiting for the feed" : "Nothing on the floor yet"}
            </span>
            <span className="floor-empty-sub">
              {model.disconnected
                ? "Cached project state is empty. Features, workers, and blockers will appear here once the feed reconnects."
                : "Features, active workers, blockers, and finished work will appear here once recorded."}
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
        {!model.isEmpty && (
          <div className={`floor-work${model.isQuiet ? " is-quiet" : ""}${model.moving.length === 1 && !showUnblock ? " is-solo-work" : ""}`}>
            {!model.isQuiet ? (
              <>
                <div className="floor-work-col is-left">
                  {/* Unblock first — takes zero space when empty */}
                  {showUnblock && (
                    <section className="floor-unblock" aria-label="Unblock first" data-testid="floor-unblock">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label is-alert">Unblock first</span>
                        <span className="floor-sec-meta">{`${model.unblock.length} open`}</span>
                      </div>
                      <div className="floor-unblock-box">
                        {visibleUnblock.map(ub => {
                          const ageText = ub.kind === "stalled"
                            ? ub.ageText
                            : formatLiveDuration(ub.ageSinceAt, ub.ageText, activityNow);
                          return (
                            <div
                              key={ub.key}
                              role="button"
                              tabIndex={0}
                              className={`floor-unblock-row kind-${ub.kind}${model.unblock.length >= 4 ? " is-compact" : ""}`}
                              data-testid={`floor-ub-${ub.key}`}
                              onClick={() => openInspector(ub.key)}
                              onKeyDown={e => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openInspector(ub.key);
                                }
                              }}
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
                    </section>
                  )}

                  {/* Moving now */}
                  <section className="floor-moving" aria-label="Moving now" data-testid="floor-moving">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">Moving now</span>
                      <span className="floor-sec-meta">
                        {`${model.moving.length} active${!movingFit.allFull && hiddenMovingCount === 0 ? " · compact rows" : ""}`}
                      </span>
                    </div>
                    {model.moving.length > 0 ? (
                      <div
                        ref={movingBoxRef}
                        className={`floor-stations-box${model.moving.length === 1 ? " is-solo" : model.moving.length === 2 ? " is-spacious" : ""}`}
                      >
                        {visibleMoving.map((card, idx) => {
                          const isSelected = selectedKey === card.key;
                          const isChanged = changedKeys.has(card.key);
                          const isCompact = idx >= movingFit.fullCount;
                          const isSolo = !isCompact && model.moving.length === 1;
                          const isSpacious = !isCompact && model.moving.length === 2;
                          const elapsedText = formatLiveDuration(card.startedAt, card.elapsedText, activityNow);

                          if (isCompact) {
                            return (
                              <div
                                key={card.key}
                                role="button"
                                tabIndex={0}
                                data-testid={`floor-station-${card.rowKey}`}
                                data-compact="true"
                                data-changed={isChanged ? "true" : undefined}
                                className={`floor-station is-compact state-${card.state}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
                                aria-pressed={isSelected}
                                onClick={() => openInspector(card.key)}
                                onKeyDown={e => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    openInspector(card.key);
                                  }
                                }}
                              >
                                <span className="floor-st-compact-name" title={card.title}>{card.title}</span>
                                <span className="floor-st-compact-step" title={card.stepText ?? card.pillLabel}>
                                  {card.stepText ?? card.pillLabel}
                                </span>
                                <span className="floor-st-right">
                                  {elapsedText && (
                                    <span className={`floor-st-elapsed state-${card.state}`}>{elapsedText}</span>
                                  )}
                                  <span
                                    className={`floor-hb is-sm state-${card.state}${card.stalled ? " is-flat" : ""}`}
                                    aria-hidden="true"
                                  >
                                    <span />
                                    <span />
                                    <span />
                                    <span />
                                  </span>
                                </span>
                              </div>
                            );
                          }

                          const showPieces = (isSolo || isSpacious) && card.pieces.length >= 2;
                          const showDeps = (isSolo || isSpacious) && (card.waitsOn.length > 0 || card.unblocks.length > 0);

                          return (
                            <div
                              key={card.key}
                              role="button"
                              tabIndex={0}
                              data-testid={`floor-station-${card.rowKey}`}
                              data-changed={isChanged ? "true" : undefined}
                              className={`floor-station state-${card.state}${isSolo ? " is-solo" : isSpacious ? " is-spacious" : ""}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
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
                                </span>
                                <span className="floor-st-right">
                                  {elapsedText && (
                                    <span className={`floor-st-elapsed state-${card.state}`}>{elapsedText}</span>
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

                              {(card.workerLabel || card.stepText) && (
                                <div className="floor-st-meta">
                                  <span className="floor-st-worker" title={card.workerLabel ?? undefined}>{card.workerLabel ?? ""}</span>
                                  {card.stepText && <span className="floor-st-step" title={card.stepText}>{card.stepText}</span>}
                                </div>
                              )}

                              <ChunkStrip chunks={card.chunks} />

                              {showPieces && (
                                <div className="floor-st-pieces">
                                  {card.pieces.slice(0, isSolo ? 6 : 4).map((p, i) => (
                                    <span key={p.key} className={`floor-st-piece state-${p.state}`} title={p.title}>
                                      {`${i + 1}. ${p.title}`}
                                    </span>
                                  ))}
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

                              {(card.lastLine || (card.agentId && onOpenAgent)) && (
                                <div className="floor-st-foot">
                                  {card.lastLine ? (
                                    <span className="floor-st-last" title={card.lastLine}>
                                      <strong>Last: </strong>
                                      {card.lastLine}
                                    </span>
                                  ) : (
                                    <span />
                                  )}
                                  {card.agentId && onOpenAgent && (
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
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {hiddenMovingCount > 0 && (
                          <button
                            type="button"
                            className="floor-more-btn"
                            data-testid="floor-moving-more"
                            onClick={() => openListDrawer("moving")}
                          >
                            {`+${hiddenMovingCount} more moving`}
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="floor-empty-box is-grow">
                        <span>No active workers moving right now.</span>
                      </div>
                    )}
                  </section>
                </div>

                {/* Right column: Next up + What finished */}
                <div className="floor-work-col is-right">
                  {model.nextUp.length > 0 && (
                    <section
                      className="floor-next"
                      style={{ flexGrow: nextGrow }}
                      aria-label="Next up"
                      data-testid="floor-next"
                    >
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{`${model.nextUp.length} queued`}</span>
                      </div>
                      <div
                        ref={nextBoxRef}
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
                    </section>
                  )}

                  <section
                    className="floor-done"
                    style={{ flexGrow: doneGrow }}
                    aria-label="What finished"
                    data-testid="floor-done"
                  >
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{`${model.finishedTodayCount} finished today`}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div
                        ref={doneBoxRef}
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
                    <section className="floor-next is-quiet-full" aria-label="Next up" data-testid="floor-next">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{`${model.nextUp.length} queued`}</span>
                      </div>
                      <div
                        ref={nextBoxRef}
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
                    </section>
                  ) : (
                    <div className="floor-empty-box is-grow is-centered">
                      <span className="floor-empty-title">Quiet day</span>
                      <span className="floor-empty-sub">No active blockers or moving workers right now.</span>
                    </div>
                  )}
                </div>

                <div className="floor-work-col">
                  <section className="floor-done" aria-label="What finished" data-testid="floor-done">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{`${model.finishedTodayCount} finished today`}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div
                        ref={doneBoxRef}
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

        {/* Zone C: Slim Finish Strip (Checking -> Ready) */}
        <footer className="floor-finish-strip" aria-label="Finish strip" data-testid="floor-finish-strip">
          <div className="floor-fs-stage">
            <span className="floor-fs-label is-chk">Checking</span>
            <div className="floor-fs-chips">
              {model.checkingStrip.length > 0 ? (
                model.checkingStrip.map(chip => (
                  <button
                    type="button"
                    key={chip.key}
                    className="floor-fs-chip is-chk"
                    title={chip.title}
                    onClick={() => openInspector(chip.targetKey)}
                  >
                    {chip.title}
                  </button>
                ))
              ) : (
                <span className="floor-fs-empty">none</span>
              )}
            </div>
          </div>
          <span className="floor-fs-arrow" aria-hidden="true">→</span>
          <div className="floor-fs-stage">
            <span className="floor-fs-label is-rdy">Ready</span>
            <div className="floor-fs-chips">
              {model.readyStrip.length > 0 ? (
                model.readyStrip.map(chip => (
                  <button
                    type="button"
                    key={chip.key}
                    className="floor-fs-chip is-rdy"
                    title={chip.title}
                    onClick={() => openInspector(chip.targetKey)}
                  >
                    {chip.title}
                  </button>
                ))
              ) : (
                <span className="floor-fs-empty">none</span>
              )}
            </div>
          </div>
          <span className="floor-fs-note">Live work appears in What finished above</span>
        </footer>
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
              {inspector.stepText && inspector.stepText !== inspector.reason && <span>{inspector.stepText}</span>}
              {(() => {
                const liveElapsed = formatLiveDuration(inspector.startedAt, inspector.elapsedText, activityNow);
                return liveElapsed ? <span>{`Elapsed: ${liveElapsed}`}</span> : null;
              })()}
            </div>

            {inspector.chunks.length > 0 && <ChunkStrip chunks={inspector.chunks} />}

            {inspector.reason && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Reason</span>
                <span>{inspector.reason}</span>
              </div>
            )}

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
                <div className="floor-insp-pieces">
                  {inspector.pieces.slice(0, 12).map(p => (
                    <span key={p.key} className="floor-insp-piece">
                      <span title={p.title}>{p.title}</span>
                      <span>{p.state}</span>
                    </span>
                  ))}
                  {inspector.pieces.length > 12 && (
                    <span className="floor-insp-piece">{`+${inspector.pieces.length - 12} more`}</span>
                  )}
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

            <div className="floor-insp-actions">
              {inspector.canDecide && onOpenDecide && (
                <button
                  type="button"
                  className="floor-btn floor-btn-primary"
                  data-testid="floor-insp-decide"
                  onClick={() => onOpenDecide(decideTargetFor(inspector))}
                >
                  {canEdit ? "Decide" : "View decision"}
                </button>
              )}
              {inspector.featureKey && onOpenFeature && (
                <button
                  type="button"
                  className="floor-btn floor-btn-cyan"
                  data-testid="floor-insp-feature"
                  onClick={() => onOpenFeature(inspector.featureKey!)}
                >
                  Open feature
                </button>
              )}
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
              {onAskOverlord && (
                <button
                  type="button"
                  className="floor-btn"
                  data-testid="floor-insp-ask"
                  onClick={() =>
                    onAskOverlord(
                      [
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
                  Ask Overlord
                </button>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* Overflow list drawer (+N more for Moving, Next up, or What finished) */}
      {listDrawer && (
        <aside ref={drawerRef} tabIndex={-1} className="floor-drawer" role="dialog" aria-label={listDrawer === "moving" ? "All moving work" : listDrawer === "next" ? "All queued items" : "All finished items"} data-testid="floor-list-drawer">
          <div className="floor-drawer-head">
            <span className="floor-drawer-title">
              {listDrawer === "moving"
                ? `Moving now (${model.moving.length})`
                : listDrawer === "next"
                  ? `Next up (${model.nextUp.length})`
                  : `What finished (${model.finished.length})`}
            </span>
            <button type="button" className="floor-btn" data-testid="floor-list-close" onClick={() => setListDrawer(null)}>
              Close
            </button>
          </div>
          <div className="floor-feed-list">
            {listDrawer === "moving" && model.moving.map(m => (
              <button
                type="button"
                key={m.key}
                className="floor-feed-row"
                onClick={() => openInspector(m.key)}
              >
                <span className="floor-feed-top">
                  <span title={m.title}>{m.title}</span>
                  <span className="floor-feed-time">{formatLiveDuration(m.startedAt, m.elapsedText, activityNow) ?? ""}</span>
                </span>
                <span className="floor-feed-detail">{[m.pillLabel, m.stepText].filter(Boolean).join(" · ")}</span>
              </button>
            ))}
            {listDrawer === "next" && model.nextUp.map(item => (
              <button
                type="button"
                key={item.key}
                className="floor-feed-row"
                onClick={() => openInspector(item.key)}
              >
                <span className="floor-feed-top">
                  <span title={item.title}>{item.title}</span>
                  <span className="floor-feed-time">{item.waitLabel ?? ""}</span>
                </span>
                {item.detail && (
                  <span className="floor-feed-detail">{item.detail}</span>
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
