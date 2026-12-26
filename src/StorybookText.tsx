// Storybook Review tab body (PLAN_STORYBOOK_V2 V3): the whole text inventory as one reading queue. Story first, then flavor, then
// toasts/system/UI; grouped by speaker or screen; full line text (never truncated); one search box over lines and entities.
// Row hook for V6: every row carries data-sb-row=<row.id> and an action slot (`renderActions`) for OK / Redo / Edit; nothing writes here.
// Fast triage (sb-review-speed): global keyboard shortcuts on the Review tab, One-at-a-time mode, Next not checked across closed groups,
// remembered Move-on-after-OK switch, viewport-only row virtualization for 4,000+ rows, and a banner when type filters hide search matches.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  applyLiveUnreviewed, wordDiff, groupRows, filterRows, type ReviewGroup, searchEntities, speakerEntityKey,
  describeRowLocation, classCounts, ROW_CLASSES, ROW_CLASS_LABEL, ROW_CLASS_HELP, type ReviewRow, type RowClass,
  flattenReviewBlocks, findNextUncheckedEntry, findNextUncheckedIndex, countHiddenSearchMatches, formatReviewCountSummary,
  readAutoAdvance, writeAutoAdvance, readReviewMode, readSavedReviewMode, writeReviewMode, type ReviewMode,
  computeVirtualWindow, estimateRowOffset,
} from "./storybookReview";
import { lineSpeakerKey, type EntityIndex, type SbEntity, type TextChanges } from "./storybookLogic";
import { PROGRESS_AREA_LABEL, PROGRESS_BUCKET_LABEL, statusBucket, type ProgressAreaId, type ProgressTextBucket, type SbProgress } from "./storybookProgressLogic";
import { groupFlaggedRows, SEVERITY_LABEL, type FlaggedCardItem, type MatchedSuggestion, type SuggestionsSummary } from "./storybookSuggestionsLogic";
import { StorybookFocusReview, type FocusDraftsApi, type FocusKeyHandler, type MarksProps } from "./StorybookFocusReview";
import { ReviewMarkQueue, type QueuedMarkItem } from "./storybookReviewQueue";

const GROUP_PAGE = 60; // fallback slice size when no browser scroll viewport exists (SSR / Node unit tests)
const DEFAULT_ROW_HEIGHT = 96;
const VIRTUAL_THRESHOLD = 20; // groups larger than this render only the on-screen window in the browser

export type TextFocus = { id: string; n: number } | null;
export type { TextChanges };
export type TextPreset = {
  only?: "flagged" | "changed" | "contracts" | "unreviewed" | null;
  area?: ProgressAreaId | null;
  entityKey?: string | null;
  entityLabel?: string | null;
  status?: ProgressTextBucket | null;
  n: number;
} | null;

function matchesEntityKey(r: ReviewRow, idx: EntityIndex, ek: string, progress?: SbProgress | null): boolean {
  if (r.kind !== "line") return false;
  const sheets = progress?.lineSheets?.[r.entityId]; // same attribution the sheet bars were counted with
  if (sheets) return sheets.includes(ek);
  const e = idx.get("line", r.entityId);
  if (!e) return false;
  const i = ek.indexOf(":");
  if (i < 0) return false;
  const kind = ek.slice(0, i);
  const id = ek.slice(i + 1);
  if (kind === "location" || kind === "item") return e.links.some((l) => l.kind === kind && l.id === id);
  if (kind === "enemy") return e.links.some((l) => l.kind === "enemy" && l.id.toLowerCase() === id.toLowerCase());
  return lineSpeakerKey(e) === ek;
}

function extractMarksProps(renderActions: ((row: ReviewRow) => React.ReactNode) | undefined, row: ReviewRow | null): MarksProps | null {
  if (!renderActions || !row) return null;
  const el = renderActions(row);
  if (!el || typeof el !== "object" || !("props" in el)) return null;
  const p = (el as { props?: { e?: SbEntity; m?: MarksProps["m"] } }).props;
  if (!p?.e || !p.m || typeof p.m.mark !== "function" || typeof p.m.stateOf !== "function") return null;
  return { e: p.e, m: p.m };
}

function isDialogOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"], dialog[open]'));
}

function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const cs = getComputedStyle(cur);
    if (/(auto|scroll)/.test(cs.overflowY) && cur.clientHeight > 0) return cur;
    cur = cur.parentElement;
  }
  return null;
}

export function StorybookText({ rows, idx, renderChip, focus, onFocusConsumed, renderActions, renderGroupExtra, mineTest, header, changes = null, preset = null, onPresetConsumed, progress = null, rowStatusBucket, suggestions = null, onAdoptSuggestion, onAdoptSuggestionGroup, onDismissSuggestion, onDismissSuggestionGroup, onUndoDismissSuggestion, adoptDisabled = false, onFocusChromeFoldChange }: {
  changes?: TextChanges; preset?: TextPreset; onPresetConsumed?: () => void;
  rows: ReviewRow[]; idx: EntityIndex; renderChip: (e: SbEntity, label?: string) => React.ReactNode; focus: TextFocus; onFocusConsumed?: () => void; renderActions?: (row: ReviewRow) => React.ReactNode;
  /** V6: progress + batch marks on a group header. */ renderGroupExtra?: (g: ReviewGroup) => React.ReactNode;
  /** V6 "My marks" filter: rows the owner has marked. */ mineTest?: (row: ReviewRow) => boolean;
  /** V6 session bar above the search. */ header?: React.ReactNode;
  /** V12 progress rollup (for area filtering). */ progress?: SbProgress | null;
  /** V12 live status bucket per row (reflects V6 marks immediately). */ rowStatusBucket?: (row: ReviewRow) => ProgressTextBucket | null;
  /** V13a AI pre-review suggestions (open flags matched to live rows). */ suggestions?: SuggestionsSummary | null;
  onAdoptSuggestion?: (row: ReviewRow, matched: MatchedSuggestion) => Promise<boolean>;
  onAdoptSuggestionGroup?: (items: FlaggedCardItem[]) => Promise<boolean>;
  onDismissSuggestion?: (matched: MatchedSuggestion) => Promise<boolean>;
  onDismissSuggestionGroup?: (items: MatchedSuggestion[]) => Promise<boolean>;
  onUndoDismissSuggestion?: (matched: MatchedSuggestion) => Promise<boolean>;
  adoptDisabled?: boolean;
  /** Notifies StorybookView to fold/expand the tab strip while in One at a time mode. */
  onFocusChromeFoldChange?: (folded: boolean) => void;
}) {
  const [query, setQuery] = useState("");
  const [speakerFilter, setSpeakerFilter] = useState<{ key: string; label: string; entity: SbEntity } | null>(null);
  const [areaFilter, setAreaFilter] = useState<ProgressAreaId | null>(null);
  const [entityFilter, setEntityFilter] = useState<{ key: string; label: string } | null>(null);
  const [statusFilter, setStatusFilter] = useState<ProgressTextBucket | null>(null);
  const [classes, setClasses] = useState<ReadonlySet<RowClass>>(new Set());
  const [tooLong, setTooLong] = useState(false);
  const [unreviewed, setUnreviewed] = useState(false);
  const [mine, setMine] = useState(false);
  const [toggled, setToggled] = useState<Record<string, boolean>>({}); // explicit user open/collapse overrides (always win over defaults/search)
  const [flagged, setFlagged] = useState(false);
  const [only, setOnly] = useState<"changed" | "contracts" | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const [flagBusy, setFlagBusy] = useState<{ key: string; kind: "adopt" | "dismiss" } | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [lastDismissed, setLastDismissed] = useState<MatchedSuggestion[] | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);

  // sb-review-speed / sb-review-flow state
  const [mode, setMode] = useState<ReviewMode>(() => {
    const saved = readSavedReviewMode();
    if (saved) return saved;
    const hasAnyMarks = rows.some((r) => r.kind === "line" && !r.unreviewed);
    return readReviewMode(undefined, { hasAnyMarks });
  });
  const [focusControlsOpen, setFocusControlsOpen] = useState(false);
  const [resumeNote, setResumeNote] = useState<string | null>(null);
  const focusInitializedRef = useRef(false);
  const [autoAdvance, setAutoAdvance] = useState<boolean>(() => readAutoAdvance());
  const [activeRowId, setActiveRowId] = useState<string | null>(null);
  const [navNote, setNavNote] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ id: string; groupId: string; focus: boolean; flash: boolean; block: ScrollLogicalPosition; n: number } | null>(null);
  const [scrollTick, setScrollTick] = useState<{ scrollTop: number; viewportHeight: number }>({ scrollTop: 0, viewportHeight: 900 });

  const root = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const rowHeightsRef = useRef<Map<string, number>>(new Map());
  const groupTopsRef = useRef<Map<string, number>>(new Map());
  const groupListsRef = useRef<Map<string, HTMLUListElement>>(new Map());
  const focusKeyRef = useRef<FocusKeyHandler | null>(null);
  const marksApiRef = useRef<MarksProps["m"] | null>(null);
  const draftsMapRef = useRef<Map<string, string>>(new Map());
  const [, setDraftRev] = useState(0);
  const draftsApi = useMemo<FocusDraftsApi>(() => ({
    get: (k) => draftsMapRef.current.get(k),
    has: (k) => draftsMapRef.current.has(k),
    set: (k, v) => { draftsMapRef.current.set(k, v); setDraftRev((n) => n + 1); },
    clear: (k) => { if (draftsMapRef.current.delete(k)) setDraftRev((n) => n + 1); },
  }), []);
  const markQueueRef = useRef<ReviewMarkQueue | null>(null);
  if (!markQueueRef.current) {
    markQueueRef.current = new ReviewMarkQueue(async (item) => {
      const api = marksApiRef.current;
      if (!api) return { ok: false, error: "Marks unavailable." };
      try {
        const ok = await api.mark([item.mark]);
        if (ok) return { ok: true };
        return { ok: false, error: "Could not save. Check your connection or session bar, then retry." };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }, {
      onDone: (item, res) => {
        if (res.ok && item.formUsed) {
          const dk = `${item.rowId}\u0000${item.formUsed}`;
          // Only clear the draft if the owner hasn't typed newer text while the save was in flight.
          if (item.draftText === undefined || draftsMapRef.current.get(dk) === item.draftText) {
            if (draftsMapRef.current.delete(dk)) setDraftRev((n) => n + 1);
          }
        }
      },
    });
  }
  const queueSnap = useSyncExternalStore(
    markQueueRef.current.subscribe,
    markQueueRef.current.getSnapshot,
    markQueueRef.current.getSnapshot,
  );
  const pendingAdvanceRef = useRef<{ id: string; sawBusy: boolean; prevKind: string; at: number } | null>(null);
  const jumpAttemptsRef = useRef<{ n: number; count: number }>({ n: 0, count: 0 });
  const jumpRafRef = useRef<number>(0);
  const keyStateRef = useRef<{
    mode: ReviewMode;
    entries: ReturnType<typeof flattenReviewBlocks>;
    activeRowId: string | null;
    autoAdvance: boolean;
    goNextUnchecked: (fromId?: string | null) => void;
    jumpToRow: (id: string, opts?: { focus?: boolean; flash?: boolean; block?: ScrollLogicalPosition }) => void;
    beginAutoAdvance: (rowId: string) => void;
  } | null>(null);

  useEffect(() => {
    if (!lastDismissed || undoBusy) return;
    const t = setTimeout(() => setLastDismissed(null), 6000);
    return () => clearTimeout(t);
  }, [lastDismissed, undoBusy]);

  useEffect(() => {
    if (!navNote) return;
    const t = setTimeout(() => setNavNote(null), 3500);
    return () => clearTimeout(t);
  }, [navNote]);

  const runAdopt = async (row: ReviewRow, matched: MatchedSuggestion) => {
    if (!onAdoptSuggestion) return;
    setFlagBusy({ key: matched.key, kind: "adopt" });
    try { await onAdoptSuggestion(row, matched); } finally { setFlagBusy((cur) => (cur?.key === matched.key ? null : cur)); }
  };
  const runAdoptGroup = async (groupId: string, items: FlaggedCardItem[]) => {
    if (!onAdoptSuggestionGroup) return;
    setFlagBusy({ key: groupId, kind: "adopt" });
    try { await onAdoptSuggestionGroup(items); } finally { setFlagBusy((cur) => (cur?.key === groupId ? null : cur)); }
  };
  const runDismiss = async (matched: MatchedSuggestion) => {
    if (!onDismissSuggestion) return;
    setFlagBusy({ key: matched.key, kind: "dismiss" });
    try {
      if (await onDismissSuggestion(matched)) setLastDismissed([matched]);
    } finally {
      setFlagBusy((cur) => (cur?.key === matched.key ? null : cur));
    }
  };
  const runDismissGroup = async (groupId: string, items: MatchedSuggestion[]) => {
    const fn = onDismissSuggestionGroup ?? (onDismissSuggestion ? async (list: MatchedSuggestion[]) => {
      let ok = true;
      for (const m of list) if (!(await onDismissSuggestion(m))) ok = false;
      return ok;
    } : null);
    if (!fn) return;
    setFlagBusy({ key: groupId, kind: "dismiss" });
    try {
      if (await fn(items)) setLastDismissed(items);
    } finally {
      setFlagBusy((cur) => (cur?.key === groupId ? null : cur));
    }
  };
  const runUndoDismiss = async () => {
    if (!onUndoDismissSuggestion || !lastDismissed?.length) return;
    setUndoBusy(true);
    try {
      let allOk = true;
      for (const m of lastDismissed) {
        if (!(await onUndoDismissSuggestion(m))) allOk = false;
      }
      if (allOk) setLastDismissed(null);
    } finally {
      setUndoBusy(false);
    }
  };

  const liveRows = useMemo(() => applyLiveUnreviewed(rows, rowStatusBucket), [rows, rowStatusBucket]);
  const isChanged = (r: ReviewRow) => changes != null && (changes.changedIds.has(r.id) || Object.hasOwn(changes.changed, r.id) || changes.added.has(r.id));
  const nChanged = useMemo(() => {
    if (!changes) return 0;
    const src = flagged ? liveRows.filter((r) => Boolean(suggestions?.byRowId.has(r.id))) : liveRows;
    return src.filter(isChanged).length;
  }, [liveRows, flagged, suggestions, changes]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = useMemo(() => {
    let list = flagged
      ? liveRows.filter((r) => Boolean(suggestions?.byRowId.has(r.id)))
      : liveRows;
    if (only === "changed") list = list.filter(isChanged);
    else if (only === "contracts") list = list.filter((r) => r.kind === "contract");
    if (areaFilter && progress) list = list.filter((r) => r.kind === "line" && progress.lineAreas[r.entityId] === areaFilter);
    if (entityFilter) list = list.filter((r) => matchesEntityKey(r, idx, entityFilter.key, progress));
    if (statusFilter) list = list.filter((r) => r.kind === "line" && (rowStatusBucket ? rowStatusBucket(r) : statusBucket(r.status)) === statusFilter);
    return list;
  }, [liveRows, flagged, only, suggestions, changes, areaFilter, progress, entityFilter, idx, statusFilter, rowStatusBucket]); // eslint-disable-line react-hooks/exhaustive-deps
  // A bar/area/status filter counts text lines only (contracts have no bar), so its denominator is the line total, not all rows.
  const lineFiltered = areaFilter != null || entityFilter != null || statusFilter != null;
  const nLines = useMemo(() => liveRows.filter((r) => r.kind === "line").length, [liveRows]);
  const nTotalContracts = useMemo(() => liveRows.filter((r) => r.kind === "contract").length, [liveRows]);
  const denom = lineFiltered ? nLines : liveRows.length;
  const speakerKey = speakerFilter?.key ?? null;
  const searched = useMemo(() => filterRows(base, { query, speakerKey, classes: new Set(), tooLong: false, unreviewed: false }), [base, query, speakerKey]);
  const filter = useMemo(() => ({ query: "", classes, tooLong, unreviewed }), [classes, tooLong, unreviewed]);
  const filtered = useMemo(() => { const f = filterRows(searched, filter); return mine && mineTest ? f.filter(mineTest) : f; }, [searched, filter, mine, mineTest]);
  const nContracts = useMemo(() => {
    let list = flagged ? liveRows.filter((r) => Boolean(suggestions?.byRowId.has(r.id))) : liveRows;
    if (only === "changed") list = list.filter(isChanged);
    if (areaFilter && progress) list = list.filter((r) => r.kind === "line" && progress.lineAreas[r.entityId] === areaFilter);
    if (entityFilter) list = list.filter((r) => matchesEntityKey(r, idx, entityFilter.key, progress));
    if (statusFilter) list = list.filter((r) => r.kind === "line" && (rowStatusBucket ? rowStatusBucket(r) : statusBucket(r.status)) === statusFilter);
    const f = filterRows(list, { query, speakerKey, classes, tooLong, unreviewed });
    return (mine && mineTest ? f.filter(mineTest) : f).filter((r) => r.kind === "contract").length;
  }, [liveRows, flagged, suggestions, only, changes, areaFilter, progress, entityFilter, idx, statusFilter, rowStatusBucket, query, speakerKey, classes, tooLong, unreviewed, mine, mineTest]); // eslint-disable-line react-hooks/exhaustive-deps
  const nMine = useMemo(() => (mineTest ? liveRows.filter(mineTest).length : 0), [liveRows, mineTest]);
  const hiddenMatches = useMemo(() => {
    let list = flagged ? liveRows.filter((r) => Boolean(suggestions?.byRowId.has(r.id))) : liveRows;
    if (only === "changed") list = list.filter(isChanged);
    if (areaFilter && progress) list = list.filter((r) => r.kind === "line" && progress.lineAreas[r.entityId] === areaFilter);
    if (entityFilter) list = list.filter((r) => matchesEntityKey(r, idx, entityFilter.key, progress));
    if (statusFilter) list = list.filter((r) => r.kind === "line" && (rowStatusBucket ? rowStatusBucket(r) : statusBucket(r.status)) === statusFilter);
    return countHiddenSearchMatches(list, {
      query,
      speakerKey,
      classes,
      onlyContracts: only === "contracts",
      tooLong,
      unreviewed,
      mine,
      mineTest,
    });
  }, [liveRows, flagged, suggestions, only, changes, areaFilter, progress, entityFilter, idx, statusFilter, rowStatusBucket, query, speakerKey, classes, tooLong, unreviewed, mine, mineTest]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!preset) return;
    onPresetConsumed?.();
    setFlagged(preset.only === "flagged");
    setOnly(preset.only === "changed" || preset.only === "contracts" ? preset.only : null);
    setAreaFilter(preset.area ?? null);
    setEntityFilter(preset.entityKey ? { key: preset.entityKey, label: preset.entityLabel ?? preset.entityKey } : null);
    setStatusFilter(preset.status ?? null);
    setQuery("");
    setSpeakerFilter(null);
    setClasses(new Set());
    setTooLong(false);
    setUnreviewed(preset.only === "unreviewed");
    setMine(false);
  }, [preset, onPresetConsumed]);

  const blocks = useMemo(() => (flagged ? [] : groupRows(filtered, query)), [filtered, query, flagged]);
  const flaggedBlocks = useMemo(() => (flagged && suggestions ? groupFlaggedRows(filtered, suggestions.byRowId) : null), [filtered, flagged, suggestions]);
  const flatEntries = useMemo(() => {
    if (flagged && flaggedBlocks) {
      return flaggedBlocks.flatMap((fb) => {
        const list = fb.rows;
        return list.map((r, i) => ({ row: r, cls: r.cls, groupId: fb.severity, groupLabel: fb.label, indexInGroup: i, groupSize: list.length }));
      });
    }
    return flattenReviewBlocks(blocks);
  }, [flagged, flaggedBlocks, blocks]);
  const counts = useMemo(() => classCounts(filterRows(searched, { query: "", classes: new Set(), tooLong, unreviewed })), [searched, tooLong, unreviewed]);
  const nTooLong = useMemo(() => filterRows(searched, { query: "", classes, tooLong: false, unreviewed }).filter((r) => r.tooLong).length, [searched, classes, unreviewed]);
  const nUnrev = useMemo(() => filterRows(searched, { query: "", classes, tooLong, unreviewed: false }).filter((r) => r.unreviewed).length, [searched, classes, unreviewed]);
  const ents = useMemo(() => searchEntities(idx, query), [idx, query]);
  const searching = query.trim() !== "" || speakerFilter != null || areaFilter != null || entityFilter != null || statusFilter != null || tooLong || unreviewed || mine || flagged || only != null;
  const isOpen = (cls: RowClass, gid: string): boolean => (Object.hasOwn(toggled, gid) ? toggled[gid] : searching || cls === "story");
  const toggle = (cls: RowClass, gid: string) => {
    const was = isOpen(cls, gid);
    setToggled((m) => ({ ...m, [gid]: !was }));
  };

  // Sample marks props for observing auto-advance & live mark states in Focus mode.
  const activeEntryIndex = useMemo(() => {
    if (!flatEntries.length) return -1;
    if (!activeRowId) return 0;
    const i = flatEntries.findIndex((e) => e.row.id === activeRowId);
    return i >= 0 ? i : 0;
  }, [flatEntries, activeRowId]);
  const focusEntry = activeEntryIndex >= 0 ? flatEntries[activeEntryIndex] : null;
  const focusMarksInfo = useMemo(
    () => (mode === "focus" ? extractMarksProps(renderActions, focusEntry?.row ?? null) : null),
    [mode, renderActions, focusEntry],
  );
  // Keep a live MarksApi ref even when in List mode so in-flight Focus saves finish draining across mode switches.
  const sampledMarksInfo = focusMarksInfo ?? extractMarksProps(renderActions, flatEntries[0]?.row ?? null);
  marksApiRef.current = sampledMarksInfo?.m ?? null;

  // Warn before closing/reloading the page if saves are still pending or failed.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (queueSnap.pendingCount === 0 && queueSnap.failed.length === 0) return;
    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [queueSnap.pendingCount, queueSnap.failed.length]);

  const enqueueMark = (item: Omit<QueuedMarkItem, "seq">) => markQueueRef.current!.enqueue(item);
  const popUndo = () => markQueueRef.current!.popUndo((rowId) => {
    const row = rows.find((x) => x.id === rowId);
    const info = row ? extractMarksProps(renderActions, row) : null;
    return info ? info.m.stateOf(info.e) : null;
  });
  const retryFailed = (rowId: string) => {
    const api = marksApiRef.current;
    if (api?.error?.session) api.dismissError();
    markQueueRef.current!.retry(rowId);
  };
  const dismissFailed = (rowId: string) => markQueueRef.current!.dismissFailed(rowId);
  const clearAllFilters = () => {
    setQuery(""); setSpeakerFilter(null); setAreaFilter(null); setEntityFilter(null); setStatusFilter(null);
    setClasses(new Set()); setTooLong(false); setUnreviewed(false); setMine(false); setFlagged(false); setOnly(null);
  };
  const revealRow = (rowId: string) => {
    clearAllFilters();
    const row = rows.find((x) => x.id === rowId);
    if (row) setToggled((m) => ({ ...m, [row.groupId]: true }));
    setActiveRowId(rowId);
    if (mode === "list" && row) {
      setJumpTarget({ id: row.id, groupId: row.groupId, focus: true, flash: true, block: "center", n: Date.now() });
    }
  };
  const nFilteredLines = useMemo(() => filtered.filter((r) => r.kind === "line").length, [filtered]);
  const nFilteredContracts = useMemo(() => filtered.filter((r) => r.kind === "contract").length, [filtered]);
  const countSummary = formatReviewCountSummary({
    total: denom,
    lines: nLines,
    contracts: nTotalContracts,
    filteredTotal: filtered.length,
    filteredLines: nFilteredLines,
    filteredContracts: nFilteredContracts,
    lineFiltered,
  });
  const isRowChecked = (r: ReviewRow): boolean => {
    if (queueSnap.pendingByRow.has(r.id)) return true;
    return !r.unreviewed;
  };
  const uncheckedCount = useMemo(() => flatEntries.filter((e) => e.row.unreviewed).length, [flatEntries]);

  const switchMode = (next: ReviewMode) => {
    setMode(next);
    writeReviewMode(next);
    if (next === "focus") {
      setFocusControlsOpen(false);
      if (!activeRowId && flatEntries.length > 0) {
        const firstIdx = findNextUncheckedIndex(flatEntries, -1, (r) => !r.unreviewed, (r) => r.markable !== false);
        const startIdx = firstIdx >= 0 ? firstIdx : 0;
        setActiveRowId(flatEntries[startIdx].row.id);
        if (firstIdx > 0) {
          setResumeNote(`Continue at line ${(firstIdx + 1).toLocaleString()} (${uncheckedCount.toLocaleString()} left)`);
        }
      }
    }
  };
  const toggleAutoAdvance = (next: boolean) => {
    setAutoAdvance(next);
    writeAutoAdvance(next);
  };

  // Report folded chrome state to StorybookView so the tab strip collapses behind one button in One at a time mode.
  const focusChromeFolded = mode === "focus" && !focusControlsOpen;
  useEffect(() => {
    onFocusChromeFoldChange?.(focusChromeFolded);
    return () => { onFocusChromeFoldChange?.(false); };
  }, [focusChromeFolded, onFocusChromeFoldChange]);

  // On initial mount into Focus mode (no explicit jump), land on the first unchecked markable line and show the resume note if > line 1.
  useEffect(() => {
    if (focusInitializedRef.current || mode !== "focus" || !flatEntries.length || focus) return;
    focusInitializedRef.current = true;
    if (activeRowId) return;
    const firstIdx = findNextUncheckedIndex(flatEntries, -1, (r) => !r.unreviewed, (r) => r.markable !== false);
    const startIdx = firstIdx >= 0 ? firstIdx : 0;
    setActiveRowId(flatEntries[startIdx].row.id);
    if (firstIdx > 0) {
      setResumeNote(`Continue at line ${(firstIdx + 1).toLocaleString()} (${uncheckedCount.toLocaleString()} left)`);
    }
  }, [mode, flatEntries, activeRowId, focus, uncheckedCount]);

  // Scroll container listener for viewport-only virtualization (no forced layout reads on every scroll frame).
  useEffect(() => {
    if (typeof window === "undefined" || mode !== "list") return;
    const sc = findScrollContainer(root.current);
    scrollContainerRef.current = sc;
    let raf = 0;
    let resized = false;
    const readScroll = () => {
      raf = 0;
      const force = resized;
      resized = false;
      const top = sc ? sc.scrollTop : window.scrollY;
      const vh = sc ? sc.clientHeight : window.innerHeight;
      setScrollTick((prev) => {
        if (!force && Math.abs(prev.scrollTop - top) < 4 && Math.abs(prev.viewportHeight - vh) < 4) return prev;
        return { scrollTop: top, viewportHeight: force && vh === prev.viewportHeight ? vh + 0.01 : vh };
      });
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(readScroll);
    };
    const onResize = () => {
      resized = true;
      if (!raf) raf = requestAnimationFrame(readScroll);
    };
    readScroll();
    const target: HTMLElement | Window = sc ?? window;
    target.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      target.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [mode, blocks.length]);

  // Measure mounted rows and group offsets after render (runs one extra pass if newly discovered off-screen groups can unmount).
  useEffect(() => {
    if (typeof window === "undefined" || mode !== "list" || !root.current) return;
    const sc = scrollContainerRef.current ?? findScrollContainer(root.current);
    scrollContainerRef.current = sc;
    const scRectTop = sc ? sc.getBoundingClientRect().top : 0;
    const scTop = sc ? sc.scrollTop : window.scrollY;
    const vh = sc ? sc.clientHeight : window.innerHeight;
    let newlyMeasured = false;
    for (const [gid, ul] of groupListsRef.current.entries()) {
      if (ul && ul.isConnected) {
        const nextTop = ul.getBoundingClientRect().top - scRectTop + scTop;
        const prevTop = groupTopsRef.current.get(gid);
        if (prevTop === undefined || Math.abs(prevTop - nextTop) > 40) {
          groupTopsRef.current.set(gid, nextTop);
          if (prevTop === undefined && nextTop > scTop + vh + 480) newlyMeasured = true;
        }
      }
    }
    const items = root.current.querySelectorAll<HTMLElement>("li[data-sb-row]");
    for (const el of items) {
      const id = el.getAttribute("data-sb-row");
      if (!id) continue;
      const h = el.getBoundingClientRect().height;
      if (h > 10) rowHeightsRef.current.set(id, h);
    }
    if (newlyMeasured) {
      setScrollTick((prev) => ({ scrollTop: scTop, viewportHeight: vh === prev.viewportHeight ? vh + 0.01 : vh }));
    }
  });

  const jumpToRow = (id: string, opts?: { focus?: boolean; flash?: boolean; block?: ScrollLogicalPosition }) => {
    const entry = flatEntries.find((e) => e.row.id === id);
    if (!entry) return;
    if (id !== activeRowId) setActiveRowId(id);
    if (mode === "focus") return;
    if (!isOpen(entry.cls, entry.groupId)) {
      setToggled((m) => (m[entry.groupId] ? m : { ...m, [entry.groupId]: true }));
    }
    if (opts?.flash) setFlash({ id, n: Date.now() });
    setJumpTarget({
      id,
      groupId: entry.groupId,
      focus: opts?.focus ?? true,
      flash: opts?.flash ?? false,
      block: opts?.block ?? "center",
      n: Date.now(),
    });
  };

  const goNextUnchecked = (fromId: string | null = activeRowId) => {
    const next = findNextUncheckedEntry(flatEntries, fromId, isRowChecked, (r) => r.markable !== false);
    if (!next) {
      setNavNote("All markable lines in this view are checked.");
      return;
    }
    if (mode === "focus") {
      setActiveRowId(next.row.id);
      return;
    }
    jumpToRow(next.row.id, { focus: true, flash: true, block: "center" });
  };

  // Resolve jumpTarget on next animation frame: prevents synchronous setState feedback loops when holding j/k.
  useEffect(() => {
    if (!jumpTarget || mode !== "list") return;
    if (typeof document === "undefined") return;
    if (jumpRafRef.current) cancelAnimationFrame(jumpRafRef.current);
    jumpRafRef.current = requestAnimationFrame(() => {
      jumpRafRef.current = 0;
      const findEl = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-sb-row]") ?? [])].find((n) => n.getAttribute("data-sb-row") === jumpTarget.id) ?? null;
      const el = findEl();
      if (el) {
        el.scrollIntoView({ block: jumpTarget.block });
        if (jumpTarget.focus) el.focus({ preventScroll: true });
        if (jumpTarget.flash) {
          el.classList.add("sb-flash");
          setTimeout(() => el.classList.remove("sb-flash"), 1800);
        }
        setJumpTarget((cur) => (cur?.n === jumpTarget.n ? null : cur));
        return;
      }
      // Row is inside an open group, outside the current virtual window -> scroll container to its estimated offset (capped).
      if (jumpAttemptsRef.current.n !== jumpTarget.n) {
        jumpAttemptsRef.current = { n: jumpTarget.n, count: 0 };
      }
      if (jumpAttemptsRef.current.count >= 4) {
        setJumpTarget((cur) => (cur?.n === jumpTarget.n ? null : cur));
        return;
      }
      const entry = flatEntries.find((e) => e.row.id === jumpTarget.id);
      const ul = groupListsRef.current.get(jumpTarget.groupId);
      if (!entry || !ul) return;
      const sc = scrollContainerRef.current ?? findScrollContainer(root.current);
      const scTop = sc ? sc.scrollTop : window.scrollY;
      const scRectTop = sc ? sc.getBoundingClientRect().top : 0;
      const vh = sc ? sc.clientHeight : window.innerHeight;
      const groupTop = ul.getBoundingClientRect().top - scRectTop + scTop;
      const grp = blocks.flatMap((b) => b.groups).find((g) => g.id === jumpTarget.groupId);
      if (!grp) return;
      const estOffset = estimateRowOffset(grp.rows.length, entry.indexInGroup, (i) => rowHeightsRef.current.get(grp.rows[i].id) ?? DEFAULT_ROW_HEIGHT);
      const targetTop = Math.max(0, groupTop + estOffset - Math.max(120, vh * 0.4));
      jumpAttemptsRef.current.count++;
      if (sc) sc.scrollTop = targetTop;
      else window.scrollTo(0, targetTop);
      setScrollTick((prev) => (Math.abs(prev.scrollTop - targetTop) < 1 && Math.abs(prev.viewportHeight - vh) < 1 ? prev : { scrollTop: targetTop, viewportHeight: vh }));
    });
    return () => {
      if (jumpRafRef.current) { cancelAnimationFrame(jumpRafRef.current); jumpRafRef.current = 0; }
    };
  }, [jumpTarget, mode, scrollTick, flatEntries, blocks, toggled]);

  // "→ line": clear filters, open + jump to the row's group, then scroll to it and flash it.
  useEffect(() => {
    if (!focus) return;
    onFocusConsumed?.();
    const row = rows.find((r) => r.id === focus.id);
    if (!row) return;
    setQuery(""); setSpeakerFilter(null); setAreaFilter(null); setEntityFilter(null); setStatusFilter(null); setClasses(new Set()); setTooLong(false); setUnreviewed(false); setMine(false); setFlagged(false); setOnly(null);
    setToggled((m) => ({ ...m, [row.groupId]: true }));
    setActiveRowId(row.id);
    setFlash({ id: row.id, n: focus.n });
    setJumpTarget({ id: row.id, groupId: row.groupId, focus: true, flash: true, block: "center", n: focus.n });
  }, [focus, rows, onFocusConsumed]);

  useEffect(() => {
    if (!flash || typeof document === "undefined") return;
    const el = [...(root.current?.querySelectorAll<HTMLElement>("[data-sb-row]") ?? [])].find((n) => n.getAttribute("data-sb-row") === flash.id);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.classList.add("sb-flash");
    const t = setTimeout(() => el.classList.remove("sb-flash"), 1800);
    return () => clearTimeout(t);
  }, [flash]);

  // Watch pending auto-advance in List mode: ONLY advance after the server confirms OK with no error.
  const beginAutoAdvance = (rowId: string) => {
    if (!autoAdvance || mode !== "list") return;
    const entry = flatEntries.find((e) => e.row.id === rowId);
    const info = extractMarksProps(renderActions, entry?.row ?? null);
    if (!info) return;
    const prevKind = info.m.stateOf(info.e).kind;
    pendingAdvanceRef.current = { id: rowId, sawBusy: info.m.busy, prevKind, at: Date.now() };
  };

  useEffect(() => {
    const pend = pendingAdvanceRef.current;
    if (!pend || mode !== "list") return;
    if (Date.now() - pend.at > 15_000) {
      pendingAdvanceRef.current = null;
      return;
    }
    const entry = flatEntries.find((e) => e.row.id === pend.id);
    const info = extractMarksProps(renderActions, entry?.row ?? null);
    if (!info) return;
    if (info.m.busy) {
      pend.sawBusy = true;
      return;
    }
    if (info.m.error) {
      // Save failed: never advance!
      pendingAdvanceRef.current = null;
      return;
    }
    const curKind = info.m.stateOf(info.e).kind;
    if ((pend.sawBusy && curKind === "ok") || (pend.prevKind !== "ok" && curKind === "ok")) {
      pendingAdvanceRef.current = null;
      // Only move the reader if they are still on the row this save started on.
      if (activeRowId === pend.id) goNextUnchecked(pend.id);
    } else if (pend.sawBusy) {
      pendingAdvanceRef.current = null;
    }
  });

  // Keep latest state for the single window keydown listener on the Review tab.
  keyStateRef.current = { mode, entries: flatEntries, activeRowId, autoAdvance, goNextUnchecked, jumpToRow, beginAutoAdvance };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onWindowKey = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey) return;
      const t = ev.target as HTMLElement | null;
      if (t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable)) return;
      if (isDialogOpen()) return;
      const s = keyStateRef.current;
      if (!s) return;
      const k = ev.key;

      // Ignore held-down keys (ev.repeat) for mark & undo keys in both One at a time and List.
      if (ev.repeat && (k === "1" || k === "2" || k === "3" || k === "u" || k === "U")) {
        ev.preventDefault();
        return;
      }

      if (s.mode === "focus") {
        if (focusKeyRef.current?.(k, ev)) return;
        return;
      }

      // List mode keys: work anywhere on Review tab (no need to focus inside .sb-text first!).
      if (k === "j" || k === "ArrowDown" || k === "k" || k === "ArrowUp") {
        if (!s.entries.length) return;
        const at = s.activeRowId ? s.entries.findIndex((e) => e.row.id === s.activeRowId) : -1;
        const nextIdx = k === "j" || k === "ArrowDown"
          ? Math.min(s.entries.length - 1, at + 1)
          : Math.max(0, at <= 0 ? 0 : at - 1);
        ev.preventDefault();
        s.jumpToRow(s.entries[nextIdx].row.id, { focus: true, block: "nearest" });
        return;
      }
      if (k === "n") {
        ev.preventDefault();
        s.goNextUnchecked(s.activeRowId);
        return;
      }
      if (k === "1" || k === "2" || k === "3") {
        const targetId = s.activeRowId;
        if (!targetId) {
          setNavNote("Press j or click a line first.");
          return;
        }
        const rowEl = [...(root.current?.querySelectorAll<HTMLElement>("[data-sb-row]") ?? [])].find((n) => n.getAttribute("data-sb-row") === targetId);
        if (!rowEl) {
          s.jumpToRow(targetId, { focus: true, block: "center" });
          return;
        }
        const b = rowEl.querySelector<HTMLButtonElement>(`[data-mark-key="${k}"]`);
        if (b && !b.disabled) {
          ev.preventDefault();
          if (k === "1") s.beginAutoAdvance(targetId);
          b.click();
        }
      }
    };
    window.addEventListener("keydown", onWindowKey);
    return () => window.removeEventListener("keydown", onWindowKey);
  }, []);

  const toggleClass = (c: RowClass) => setClasses((s) => { const n = new Set(s); if (n.has(c)) n.delete(c); else n.add(c); return n; });
  const nSecFilters = (only ? 1 : 0) + classes.size + (unreviewed ? 1 : 0) + (tooLong ? 1 : 0);
  const active = query !== "" || speakerFilter != null || areaFilter != null || entityFilter != null || statusFilter != null || classes.size > 0 || tooLong || unreviewed || mine || flagged || only != null;

  const pickSpeaker = (e: SbEntity, key: string) => {
    setSpeakerFilter((cur) => (cur?.key === key ? null : { key, label: e.display, entity: e }));
    setQuery("");
  };

  const showHiddenMatches = () => {
    setClasses(new Set());
    if (only === "contracts") setOnly(null);
  };

  const hasBrowserViewport = typeof window !== "undefined";
  const hiddenBreakdown = hiddenMatches.hidden > 0
    ? ROW_CLASSES.filter((c) => hiddenMatches.byClass[c] > 0).map((c) => `${ROW_CLASS_LABEL[c]}: ${hiddenMatches.byClass[c]}`).join(", ")
    : "";

  return (
    <div
      ref={root}
      className="sb-text"
      data-testid="sb-text"
      onFocusCapture={(ev) => {
        const el = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-sb-row]");
        const id = el?.getAttribute("data-sb-row");
        if (id && id !== activeRowId) setActiveRowId(id);
      }}
      onClickCapture={(ev) => {
        const t = ev.target as HTMLElement | null;
        const rowEl = t?.closest<HTMLElement>("[data-sb-row]");
        const id = rowEl?.getAttribute("data-sb-row");
        if (id) {
          if (id !== activeRowId) setActiveRowId(id);
          if (t?.closest('[data-mark-key="1"]')) {
            beginAutoAdvance(id);
          }
        }
      }}
    >
      {mode === "focus" && (
        <div className="sb-focus-topbar" data-testid="sb-focus-topbar">
          <div className="sb-focus-topbar-left">
            <button
              type="button"
              className="sb-btn sb-focus-topbtn"
              data-testid="sb-mode-list"
              onClick={() => switchMode("list")}
            >
              ← List
            </button>
            <span className="sb-focus-counter" data-testid="sb-focus-counter">
              {flatEntries.length ? `${(activeEntryIndex + 1).toLocaleString()} of ${flatEntries.length.toLocaleString()}` : "0 of 0"}
            </span>
            <span className="sb-focus-left" data-testid="sb-focus-left">
              {uncheckedCount === 0 ? "All lines checked" : `${uncheckedCount.toLocaleString()} ${uncheckedCount === 1 ? "line" : "lines"} left`}
            </span>
            {queueSnap.pendingCount > 0 && (
              <span className="sb-saving-pill" data-testid="sb-focus-saving" role="status">
                Saving {queueSnap.pendingCount}…
              </span>
            )}
          </div>
          <button
            type="button"
            className="sb-btn sb-focus-topbtn sb-focus-chrome-toggle"
            data-testid="sb-focus-chrome-toggle"
            aria-expanded={focusControlsOpen}
            onClick={() => setFocusControlsOpen((v) => !v)}
          >
            {focusControlsOpen ? "Hide filters & tabs ▴" : `Filters & tabs${active ? " •" : ""} ▾`}
          </button>
        </div>
      )}

      {header}

      {(!focusChromeFolded) && (
        <>
          <div className="sb-search">
            <input type="search" className="sb-search-input" data-testid="sb-text-search" placeholder="Search lines and entities: text, speaker, key, file" aria-label="Search text" value={query} onChange={(e) => setQuery(e.target.value)} />
            <span className="sb-search-n" data-testid="sb-text-n" role="status">{countSummary}</span>
          </div>
          <div className="sb-filter" role="group" aria-label="Filter text" data-testid="sb-text-filter">
            {suggestions?.exists && (suggestions.openCount > 0 || flagged) && (
              <button
                type="button"
                className="sb-fbtn sb-fbtn-flagged"
                aria-pressed={flagged}
                data-testid="sb-text-flagged"
                title={suggestions.staleCount > 0 ? `AI-flagged rows (${suggestions.staleCount} stale hidden)` : "AI-flagged rows sorted by severity, then story-first"}
                onClick={() => setFlagged((v) => !v)}
              >
                Flagged <span className="sb-count">{suggestions.openCount}</span>
                {suggestions.judge && <span className="sb-flag-judge"> · judge {suggestions.judge}</span>}
              </button>
            )}
            <button type="button" className="sb-fbtn sb-filter-toggle" aria-expanded={filtersOpen} data-testid="sb-text-filters-toggle" onClick={() => setFiltersOpen((v) => !v)}>
              Filters{nSecFilters > 0 && <span className="sb-count">{nSecFilters}</span>} <span aria-hidden="true">{filtersOpen ? "▾" : "▸"}</span>
            </button>
            {mineTest && <button type="button" className="sb-fbtn" aria-pressed={mine} data-testid="sb-text-mine" title="Rows you marked OK / Redo / Edit" onClick={() => setMine((v) => !v)}>My marks <span className="sb-count">{nMine}</span></button>}
            {areaFilter && (
              <button type="button" className="sb-fbtn" aria-pressed={true} data-testid="sb-text-area-filter" title="Filter to this area (click to clear)" onClick={() => setAreaFilter(null)}>
                Area: {PROGRESS_AREA_LABEL[areaFilter]} ×
              </button>
            )}
            {entityFilter && (
              <button type="button" className="sb-fbtn" aria-pressed={true} data-testid="sb-text-entity-filter" title="Filter to this sheet (click to clear)" onClick={() => setEntityFilter(null)}>
                Sheet: {entityFilter.label} ×
              </button>
            )}
            {statusFilter && (
              <button type="button" className="sb-fbtn" aria-pressed={true} data-testid="sb-text-status-filter" title="Filter to this text status (click to clear)" onClick={() => setStatusFilter(null)}>
                Status: {PROGRESS_BUCKET_LABEL[statusFilter]} ×
              </button>
            )}
            {speakerFilter && (
              <button type="button" className="sb-fbtn" aria-pressed={true} data-testid="sb-text-speaker-filter" title="Filter to this speaker only (click to clear)" onClick={() => setSpeakerFilter(null)}>
                Speaker: {speakerFilter.label} ×
              </button>
            )}
            <span className={`sb-filter-more${filtersOpen ? " sb-filter-more-open" : ""}`} data-testid="sb-text-filter-more">
              {nChanged > 0 && <button type="button" className="sb-fbtn" aria-pressed={only === "changed"} data-testid="sb-text-changed" title="New or edited since your last session" onClick={() => setOnly((v) => (v === "changed" ? null : "changed"))}>Changed <span className="sb-count">{nChanged}</span></button>}
              {(nContracts > 0 || only === "contracts") && <button type="button" className="sb-fbtn" aria-pressed={only === "contracts"} data-testid="sb-text-contracts" title="Contract titles and details as the player sees them" onClick={() => setOnly((v) => (v === "contracts" ? null : "contracts"))}>Contracts <span className="sb-count">{nContracts}</span></button>}
              {ROW_CLASSES.filter((c) => c !== "contracts" && (counts[c] > 0 || classes.has(c))).map((c) => (
                <button key={c} type="button" className="sb-fbtn" aria-pressed={classes.has(c)} data-testid={`sb-text-class-${c}`} title={ROW_CLASS_HELP[c]} onClick={() => toggleClass(c)}>{ROW_CLASS_LABEL[c]} <span className="sb-count">{counts[c]}</span></button>
              ))}
              {(nUnrev > 0 || unreviewed) && <button type="button" className="sb-fbtn" aria-pressed={unreviewed} data-testid="sb-text-unreviewed" title="Not yet marked OWNER-OK" onClick={() => setUnreviewed((v) => !v)}>Unreviewed <span className="sb-count">{nUnrev}</span></button>}
              {(nTooLong > 0 || tooLong) && <button type="button" className="sb-fbtn" aria-pressed={tooLong} data-testid="sb-text-toolong" title="Longer than its screen budget (check #18)" onClick={() => setTooLong((v) => !v)}>Too long <span className="sb-count">{nTooLong}</span></button>}
            </span>
            {active && <button type="button" className="sb-fbtn sb-fclear" onClick={() => { setQuery(""); setSpeakerFilter(null); setAreaFilter(null); setEntityFilter(null); setStatusFilter(null); setClasses(new Set()); setTooLong(false); setUnreviewed(false); setMine(false); setFlagged(false); setOnly(null); }}>Clear</button>}
          </div>

          {/* Fast triage toolbar: List / One at a time switch, Next not checked, Move on after OK */}
          <div className="sb-triage-bar" data-testid="sb-triage-bar">
            <div className="sb-seg sb-mode-seg" role="group" aria-label="Review layout">
              <button
                type="button"
                className="sb-seg-btn sb-triage-btn"
                aria-pressed={mode === "list"}
                data-testid={mode === "focus" ? "sb-mode-list-expanded" : "sb-mode-list"}
                onClick={() => switchMode("list")}
              >
                List
              </button>
              <button
                type="button"
                className="sb-seg-btn sb-triage-btn"
                aria-pressed={mode === "focus"}
                data-testid="sb-mode-focus"
                onClick={() => switchMode("focus")}
              >
                One at a time
              </button>
            </div>
            {mode === "list" && (
              <>
                <button
                  type="button"
                  className="sb-btn sb-triage-btn sb-next-btn"
                  data-testid="sb-next-unreviewed"
                  onClick={() => goNextUnchecked(activeRowId)}
                >
                  Next not checked{uncheckedCount > 0 ? ` (${uncheckedCount.toLocaleString()})` : ""}
                </button>
                <label className="sb-auto-adv" data-testid="sb-auto-advance-label">
                  <input
                    type="checkbox"
                    data-testid="sb-auto-advance"
                    checked={autoAdvance}
                    onChange={(e) => toggleAutoAdvance(e.target.checked)}
                  />
                  <span>Move on after OK</span>
                </label>
              </>
            )}
          </div>
        </>
      )}

      {mode === "list" && (
        <p className="sb-keyhint" data-testid="sb-keyhint">
          Keys: j/k move · 1 OK · 2 Redo · 3 Edit · n next not checked
          {navNote ? <span className="sb-nav-note" role="status"> · {navNote}</span> : null}
        </p>
      )}

      {hiddenMatches.hidden > 0 && (
        <div className="sb-hidden-banner" role="status" data-testid="sb-hidden-matches">
          <span>
            {hiddenMatches.hidden.toLocaleString()} more {hiddenMatches.hidden === 1 ? "match" : "matches"} hidden by {hiddenMatches.hiddenByContractsOnly ? "Contracts filter" : "type filters"}
            {hiddenBreakdown ? ` (${hiddenBreakdown})` : ""}.
          </span>
          <button
            type="button"
            className="sb-btn sb-hidden-show"
            data-testid="sb-show-hidden-matches"
            onClick={showHiddenMatches}
          >
            Show all {(filtered.length + hiddenMatches.hidden).toLocaleString()}
          </button>
        </div>
      )}

      {ents.length > 0 && mode === "list" && (
        <div className="sb-ents" data-testid="sb-text-ents">
          <span className="sb-ents-lbl">Entities</span>
          {ents.map((e) => {
            const sk = speakerEntityKey(e);
            return (
              <span key={`${e.kind}\u0000${e.id}`} className="sb-ent">
                {sk ? (
                  <button type="button" className={`sb-chip sb-k-${e.kind} sb-ent-filter`} aria-pressed={speakerFilter?.key === sk} data-testid={`sb-ent-filter-${e.kind}-${e.id}`} title={`Filter Review to ${e.display} only`} onClick={() => pickSpeaker(e, sk)}>
                    {e.display}
                  </button>
                ) : renderChip(e)}
                <span className="sb-kind">{e.kind.replace(/_/g, " ")}</span>
              </span>
            );
          })}
        </div>
      )}
      {flagged && suggestions && suggestions.staleCount > 0 && (
        <p className="sb-flag-stale" data-testid="sb-flag-stale">
          {suggestions.staleCount} stale suggestion{suggestions.staleCount === 1 ? "" : "s"} hidden (text changed since judge run).
        </p>
      )}
      {lastDismissed && lastDismissed.length > 0 && onUndoDismissSuggestion && (
        <div className="sb-flag-undo" role="status" data-testid="sb-flag-undo">
          <span>{lastDismissed.length === 1 ? "Dismissed" : `Dismissed ${lastDismissed.length}`}</span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className={`sb-mbtn sb-flag-undo-btn${undoBusy ? " sb-mbtn-busy" : ""}`}
            data-testid="sb-flag-undo-btn"
            aria-busy={undoBusy || undefined}
            disabled={undoBusy}
            onClick={() => void runUndoDismiss()}
          >
            {undoBusy ? "Undoing…" : "Undo"}
          </button>
        </div>
      )}

      {queueSnap.failed.length > 0 && (
        <div className="sb-failed-saves" role="alert" data-testid="sb-failed-saves">
          <div className="sb-failed-head">
            <strong data-testid="sb-failed-count">{queueSnap.failed.length} didn&apos;t save</strong>
            <span className="sb-failed-sub">These lines are not marked saved. Retry or jump to review them.</span>
          </div>
          <ul className="sb-failed-list">
            {queueSnap.failed.map((f) => (
              <li key={f.rowId} className="sb-failed-item" data-testid="sb-failed-item" data-failed-row={f.rowId}>
                <span className="sb-failed-txt">
                  <span className="sb-failed-kind">{f.kind === "ok" ? "OK" : f.kind === "redo" ? "Redo" : f.kind === "edit" ? "Edit" : f.kind === "note" ? "Note" : f.kind === "undo" ? "Undo" : "Clear"}</span>
                  {" "}&ldquo;{f.snippet}&rdquo;
                  <span className="sb-failed-err"> — {f.error}</span>
                </span>
                <span className="sb-failed-btns">
                  <button type="button" className="sb-mbtn sb-failed-btn" data-testid="sb-failed-retry" onClick={() => retryFailed(f.rowId)}>Retry</button>
                  <button type="button" className="sb-mbtn sb-failed-btn" data-testid="sb-failed-jump" onClick={() => revealRow(f.rowId)}>Jump</button>
                  <button type="button" className="sb-mbtn sb-failed-btn" aria-label="Dismiss failed save notice" onClick={() => dismissFailed(f.rowId)}>×</button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {mode === "focus" ? (
        <StorybookFocusReview
          entries={flatEntries}
          index={activeEntryIndex}
          onIndexChange={(nextIdx) => {
            const target = flatEntries[nextIdx];
            if (target) setActiveRowId(target.row.id);
          }}
          onNextUnchecked={() => goNextUnchecked(focusEntry?.row.id ?? null)}
          onRevealRow={revealRow}
          onExit={() => switchMode("list")}
          idx={idx}
          renderChip={renderChip}
          renderActions={renderActions}
          marksInfo={focusMarksInfo}
          queueSnap={queueSnap}
          enqueueMark={enqueueMark}
          onPopUndo={popUndo}
          onRetryFailed={retryFailed}
          drafts={draftsApi}
          resumeNote={resumeNote}
          onDismissResume={() => setResumeNote(null)}
          onJumpToStart={() => { if (flatEntries[0]) setActiveRowId(flatEntries[0].row.id); }}
          matchedSuggestion={focusEntry ? (suggestions?.byRowId.get(focusEntry.row.id) ?? null) : null}
          oldText={focusEntry && changes && Object.hasOwn(changes.changed, focusEntry.row.id) ? changes.changed[focusEntry.row.id] : null}
          isChangedRow={focusEntry ? (changes?.changedIds.has(focusEntry.row.id) ?? false) : false}
          isNew={focusEntry ? (changes?.added.has(focusEntry.row.id) ?? false) : false}
          uncheckedCount={uncheckedCount}
          keyHandlerRef={focusKeyRef}
        />
      ) : flagged ? (
        flaggedBlocks && flaggedBlocks.length > 0 ? (
          flaggedBlocks.map((fb) => (
            <section key={fb.severity} className="sb-section sb-class" data-testid={`sb-flagged-block-${fb.severity}`}>
              <h3 className="sb-h">
                {fb.severity === "balance" ? fb.label : `${fb.label} severity`} <span className="sb-count">{fb.rows.length}</span>
              </h3>
              <ul className="sb-rows">
                {fb.cards.map((card) => {
                  if (card.kind === "row") {
                    const r = card.row;
                    return (
                      <Row
                        key={r.id}
                        r={r}
                        groupLabel=""
                        idx={idx}
                        active={activeRowId === r.id}
                        renderChip={renderChip}
                        renderActions={renderActions}
                        oldText={changes && Object.hasOwn(changes.changed, r.id) ? changes.changed[r.id] : null}
                        isChangedRow={changes?.changedIds.has(r.id) ?? false}
                        isNew={changes?.added.has(r.id) ?? false}
                        matchedSuggestion={card.matched}
                        onAdoptSuggestion={onAdoptSuggestion ? runAdopt : undefined}
                        onDismissSuggestion={onDismissSuggestion ? runDismiss : undefined}
                        flagBusyKind={flagBusy && card.matched.key === flagBusy.key ? flagBusy.kind : null}
                        adoptDisabled={adoptDisabled}
                      />
                    );
                  }
                  const open = Boolean(expandedGroups[card.id]);
                  const gBusy = flagBusy?.key === card.id ? flagBusy.kind : null;
                  return (
                    <li key={card.id} className="sb-row sb-flag-group" data-testid="sb-flag-contract-group" data-severity={card.severity}>
                      <div className="sb-flag-group-head">
                        <span className={`sb-tag sb-flag-sev sb-flag-sev-${card.severity}`} data-testid="sb-flag-severity">{SEVERITY_LABEL[card.severity]}</span>
                        <span className="sb-tag sb-flag-group-count" data-testid="sb-flag-group-count">{card.items.length} contracts</span>
                        {card.tags.map((tag) => <span key={tag} className="sb-tag sb-flag-tag" data-testid="sb-flag-tag">{tag}</span>)}
                      </div>
                      <p className="sb-row-text sb-flag-group-tpl">{card.templateText}</p>
                      <div className="sb-flag-box" data-severity={card.severity}>
                        <div className="sb-flag-meta">
                          <span className="sb-row-sub sb-mono">{card.templateFile}{card.templateLine ? `:${card.templateLine}` : ""}</span>
                        </div>
                        <p className="sb-flag-note" data-testid="sb-flag-note">{card.summaryNote}</p>
                        <div className="sb-flag-actions">
                          {onAdoptSuggestionGroup && (
                            <button
                              type="button"
                              className={`sb-mbtn sb-flag-adopt${gBusy === "adopt" ? " sb-mbtn-busy" : ""}`}
                              data-testid="sb-flag-group-adopt"
                              aria-busy={gBusy === "adopt" || undefined}
                              disabled={adoptDisabled || gBusy !== null}
                              title={`Write one per-contract Note mark for each of the ${card.items.length} contracts (never marks the shared template line, never OK or rewrite)`}
                              onClick={() => void runAdoptGroup(card.id, card.items)}
                            >
                              {gBusy === "adopt" ? "Adopting…" : `Adopt as Note (${card.items.length})`}
                            </button>
                          )}
                          {(onDismissSuggestionGroup || onDismissSuggestion) && (
                            <button
                              type="button"
                              className={`sb-mbtn sb-flag-dismiss${gBusy === "dismiss" ? " sb-mbtn-busy" : ""}`}
                              data-testid="sb-flag-group-dismiss"
                              aria-busy={gBusy === "dismiss" || undefined}
                              disabled={gBusy !== null}
                              title={`Hide all ${card.items.length} contract suggestions (saved server-side, never writes to EFI)`}
                              onClick={() => void runDismissGroup(card.id, card.items.map((it) => it.matched))}
                            >
                              {gBusy === "dismiss" ? "Dismissing…" : `Dismiss (${card.items.length})`}
                            </button>
                          )}
                          <button
                            type="button"
                            className="sb-mbtn sb-flag-group-expand"
                            data-testid="sb-flag-group-expand"
                            aria-expanded={open}
                            onClick={() => setExpandedGroups((m) => ({ ...m, [card.id]: !m[card.id] }))}
                          >
                            {open ? `Hide ${card.items.length} contracts ▾` : `Show ${card.items.length} contracts ▸`}
                          </button>
                        </div>
                      </div>
                      {open && (
                        <ul className="sb-rows sb-flag-group-list" data-testid="sb-flag-group-list">
                          {card.items.map(({ row: r, matched }) => (
                            <Row
                              key={r.id}
                              r={r}
                              groupLabel=""
                              idx={idx}
                              active={activeRowId === r.id}
                              renderChip={renderChip}
                              renderActions={renderActions}
                              oldText={changes && Object.hasOwn(changes.changed, r.id) ? changes.changed[r.id] : null}
                              isChangedRow={changes?.changedIds.has(r.id) ?? false}
                              isNew={changes?.added.has(r.id) ?? false}
                              matchedSuggestion={matched}
                              onAdoptSuggestion={onAdoptSuggestion ? runAdopt : undefined}
                              onDismissSuggestion={onDismissSuggestion ? runDismiss : undefined}
                              flagBusyKind={flagBusy && matched.key === flagBusy.key ? flagBusy.kind : null}
                              adoptDisabled={adoptDisabled}
                            />
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        ) : (
          <p className="sb-empty" data-testid="sb-text-empty">{suggestions && suggestions.openCount === 0 ? "All flagged rows resolved." : "Nothing matches this search."}</p>
        )
      ) : (
        <>
          {blocks.length === 0 && <p className="sb-empty" data-testid="sb-text-empty">{rows.length === 0 ? "No text in this snapshot." : "Nothing matches this search."}</p>}
          {blocks.map((b) => (
            <section key={b.cls} className="sb-section sb-class" data-testid={`sb-text-block-${b.cls}`}>
              <h3 className="sb-h">{b.label} <span className="sb-count">{b.n}</span></h3>
              {b.groups.map((g) => {
                const o = isOpen(b.cls, g.id);
                let start = 0;
                let end = g.rows.length;
                let topPad = 0;
                let bottomPad = 0;
                if (o && g.rows.length > 0) {
                  if (hasBrowserViewport) {
                    const knownTop = groupTopsRef.current.get(g.id);
                    const viewMin = Math.max(0, scrollTick.scrollTop - 480);
                    const viewMax = scrollTick.scrollTop + Math.max(100, scrollTick.viewportHeight) + 480;
                    if (knownTop !== undefined) {
                      const estTotal = g.rows.reduce((sum, row, i) => sum + (rowHeightsRef.current.get(row.id) ?? DEFAULT_ROW_HEIGHT) + (i < g.rows.length - 1 ? 4 : 0), 0);
                      if (knownTop > viewMax || knownTop + estTotal < viewMin) {
                        // Entire group is off-screen: render zero rows, keep exact height spacer!
                        start = 0;
                        end = 0;
                        topPad = estTotal;
                        bottomPad = 0;
                      } else {
                        const localScrollTop = Math.max(0, scrollTick.scrollTop - knownTop);
                        const localViewport = knownTop > scrollTick.scrollTop
                          ? Math.max(0, scrollTick.scrollTop + scrollTick.viewportHeight - knownTop)
                          : scrollTick.viewportHeight;
                        const win = computeVirtualWindow({
                          count: g.rows.length,
                          getHeight: (i) => rowHeightsRef.current.get(g.rows[i].id) ?? DEFAULT_ROW_HEIGHT,
                          localScrollTop,
                          viewportHeight: localViewport,
                        });
                        start = win.start;
                        end = win.end;
                        topPad = win.topPad;
                        bottomPad = win.bottomPad;
                      }
                    } else if (g.rows.length > VIRTUAL_THRESHOLD) {
                      const win = computeVirtualWindow({
                        count: g.rows.length,
                        getHeight: (i) => rowHeightsRef.current.get(g.rows[i].id) ?? DEFAULT_ROW_HEIGHT,
                        localScrollTop: Math.max(0, scrollTick.scrollTop),
                        viewportHeight: scrollTick.viewportHeight,
                      });
                      start = win.start;
                      end = win.end;
                      topPad = win.topPad;
                      bottomPad = win.bottomPad;
                    }
                  } else if (g.rows.length > VIRTUAL_THRESHOLD) {
                    end = Math.min(g.rows.length, GROUP_PAGE);
                  }
                }
                const shown = o ? g.rows.slice(start, end) : [];
                return (
                  <div key={g.id} className="sb-tgroup" data-testid="sb-text-group">
                    <button type="button" className="sb-tgroup-head" aria-expanded={o} onClick={() => toggle(b.cls, g.id)}>
                      <span className="sb-tgroup-caret" aria-hidden="true">{o ? "▾" : "▸"}</span> {g.label} <span className="sb-count">{g.rows.length}</span>
                    </button>
                    {renderGroupExtra && <div className="sb-tgroup-extra">{renderGroupExtra(g)}</div>}
                    {o && (
                      <ul
                        className="sb-rows"
                        ref={(el) => {
                          if (el) groupListsRef.current.set(g.id, el);
                          else groupListsRef.current.delete(g.id);
                        }}
                      >
                        {topPad > 0 && <li aria-hidden="true" className="sb-vspacer" style={{ height: `${Math.round(topPad)}px` }} />}
                        {shown.map((r) => (
                          <Row
                            key={r.id}
                            r={r}
                            groupLabel={g.label}
                            idx={idx}
                            active={activeRowId === r.id}
                            renderChip={renderChip}
                            renderActions={renderActions}
                            oldText={changes && Object.hasOwn(changes.changed, r.id) ? changes.changed[r.id] : null}
                            isChangedRow={changes?.changedIds.has(r.id) ?? false}
                            isNew={changes?.added.has(r.id) ?? false}
                            matchedSuggestion={suggestions?.byRowId.get(r.id) ?? null}
                            onAdoptSuggestion={onAdoptSuggestion ? runAdopt : undefined}
                            onDismissSuggestion={onDismissSuggestion ? runDismiss : undefined}
                            flagBusyKind={flagBusy && suggestions?.byRowId.get(r.id)?.key === flagBusy.key ? flagBusy.kind : null}
                            adoptDisabled={adoptDisabled}
                          />
                        ))}
                        {bottomPad > 0 && <li aria-hidden="true" className="sb-vspacer" style={{ height: `${Math.round(bottomPad)}px` }} />}
                      </ul>
                    )}
                  </div>
                );
              })}
            </section>
          ))}
        </>
      )}
    </div>
  );
}

function Row({ r, groupLabel, idx, active = false, renderChip, renderActions, oldText = null, isChangedRow = false, isNew = false, matchedSuggestion = null, onAdoptSuggestion, onDismissSuggestion, flagBusyKind = null, adoptDisabled = false }: {
  oldText?: string | null; isChangedRow?: boolean; isNew?: boolean; active?: boolean; r: ReviewRow; groupLabel: string; idx: EntityIndex; renderChip: (e: SbEntity, label?: string) => React.ReactNode; renderActions?: (row: ReviewRow) => React.ReactNode;
  matchedSuggestion?: MatchedSuggestion | null;
  onAdoptSuggestion?: (row: ReviewRow, matched: MatchedSuggestion) => Promise<void>;
  onDismissSuggestion?: (matched: MatchedSuggestion) => Promise<void>;
  flagBusyKind?: "adopt" | "dismiss" | null;
  adoptDisabled?: boolean;
}) {
  const inOwnGroup = Boolean(r.speaker && (groupLabel === r.speaker || groupLabel === `Contracts · ${r.speaker}`));
  const sp = !inOwnGroup && r.speakerRef ? idx.get(r.speakerRef.kind, r.speakerRef.id) : null;
  const showSpeaker = !inOwnGroup && Boolean(sp || (r.speaker && r.kind === "line"));
  const st = r.status ? r.status.toLowerCase().replace(/[^a-z]+/g, "-") : "";
  const loc = describeRowLocation(r, idx);
  const sug = matchedSuggestion?.suggestion ?? null;
  return (
    <li className={`sb-row${active ? " sb-row-active" : ""}`} data-sb-row={r.id} data-testid="sb-row" data-active={active ? "true" : undefined} tabIndex={-1}>
      {(showSpeaker || r.title) && (
        <div className="sb-row-head">
          {showSpeaker && (sp ? renderChip(sp, r.speaker) : <span className="sb-row-speaker">{r.speaker}</span>)}
          {r.title && <span className="sb-row-title">{r.title}</span>}
        </div>
      )}
      {oldText != null ? (
        <p className="sb-row-text sb-diff" data-testid="sb-row-diff" aria-label="Changed since your last session">
          <span className="sb-tag sb-tag-changed">changed</span>{" "}
          {wordDiff(oldText, r.text).map((g, i) => g.k === "same" ? <span key={i}>{g.t}</span> : g.k === "del" ? <del key={i} className="sb-del">{g.t}</del> : <ins key={i} className="sb-ins">{g.t}</ins>)}
        </p>
      ) : r.text && <p className="sb-row-text">{isChangedRow ? <><span className="sb-tag sb-tag-changed">changed</span>{" "}</> : isNew && <span className="sb-tag sb-tag-new" data-testid="sb-row-new">new </span>}{r.text}</p>}
      {sug && matchedSuggestion && (
        <div className="sb-flag-box" data-testid="sb-flag-box" data-severity={sug.severity}>
          <div className="sb-flag-meta">
            <span className={`sb-tag sb-flag-sev sb-flag-sev-${sug.severity}`} data-testid="sb-flag-severity">{SEVERITY_LABEL[sug.severity]}</span>
            {sug.tags.map((tag) => <span key={tag} className="sb-tag sb-flag-tag" data-testid="sb-flag-tag">{tag}</span>)}
          </div>
          <p className="sb-flag-note" data-testid="sb-flag-note">{sug.note}</p>
          <div className="sb-flag-actions">
            {onAdoptSuggestion && (
              <button
                type="button"
                className={`sb-mbtn sb-flag-adopt${flagBusyKind === "adopt" ? " sb-mbtn-busy" : ""}`}
                data-testid="sb-flag-adopt"
                aria-busy={flagBusyKind === "adopt" || undefined}
                disabled={adoptDisabled || flagBusyKind !== null}
                title={sug.contract ? "Save this suggestion as a per-contract Redo note (never sets OK or rewrite)" : "Save this suggestion as a Redo note (never sets OK or rewrite)"}
                onClick={() => void onAdoptSuggestion(r, matchedSuggestion)}
              >
                {flagBusyKind === "adopt" ? "Adopting…" : r.kind === "contract" ? "Adopt as Note" : "Adopt as Redo note"}
              </button>
            )}
            {onDismissSuggestion && (
              <button
                type="button"
                className={`sb-mbtn sb-flag-dismiss${flagBusyKind === "dismiss" ? " sb-mbtn-busy" : ""}`}
                data-testid="sb-flag-dismiss"
                aria-busy={flagBusyKind === "dismiss" || undefined}
                disabled={flagBusyKind !== null}
                title="Hide this suggestion (saved server-side, never writes to EFI)"
                onClick={() => void onDismissSuggestion(matchedSuggestion)}
              >
                {flagBusyKind === "dismiss" ? "Dismissing…" : "Dismiss"}
              </button>
            )}
          </div>
        </div>
      )}
      <div className="sb-row-foot">
        <span className="sb-row-meta">
          <span className="sb-row-sub" title={loc.title}>{loc.label}</span>
          {r.status && <span className={`sb-status sb-st-${st}`}>{r.status}</span>}
          {r.tooLong && <span className="sb-tag sb-cat-toolong" data-testid="sb-row-toolong" title="Check #18">Too long · {r.tooLong}</span>}
        </span>
        <span className="sb-row-actions" data-slot="row-actions">{renderActions?.(r)}</span>
      </div>
    </li>
  );
}
