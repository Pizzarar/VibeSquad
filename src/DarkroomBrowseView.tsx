import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BoardThumbnail } from "./DarkroomView";
import { assembleBulkRedoBrief, assembleDeleteRequestBrief } from "./darkroomDispatch";
import type { BoardAsset } from "./darkroomBoard";
import type { MediaAsset, SkippedFolder } from "./darkroomLogic";
import { DEMO, sendMessage } from "./paseo";
import {
  SORT_FILTER_OPTIONS,
  TEMPLATES_GROUP_ID,
  applySelectionClick,
  classifySortStatus,
  collectRemovedPaths,
  computeVisibleWindow,
  countByFilter,
  defaultCollapsedGroups,
  emptySelection,
  filterSortEntries,
  formatSkippedWarning,
  groupEntriesByFolder,
  loadCollapsedGroups,
  pickDefaultSortFilter,
  saveCollapsedGroups,
  splitFilenameForDisplay,
  toggleFolderSelection,
  type DedupedAsset,
  type FolderGroup,
  type SelectionState,
  type SortFilter,
  type UndoEntry,
} from "./darkroomSortLogic";

type TargetAgent = { id: string; title?: string | null; labels: Readonly<Record<string, string | undefined>> };

const ROW_HEIGHT = 192;
const PHONE_ROW_HEIGHT = 232;
const MIN_CARD_WIDTH = 172;
const GRID_GAP = 10;

function VirtualFolderGrid({
  cwd,
  group,
  scrollEl,
  verdicts,
  selectedKeys,
  activeKey,
  canSend,
  busy,
  onTileClick,
  onTileDoubleClick,
  onToggleCheck,
  onQuickKeep,
  onQuickRemove,
  onQuickRestore,
}: {
  cwd: string;
  group: FolderGroup;
  scrollEl: HTMLDivElement | null;
  verdicts: Readonly<Record<string, string>>;
  selectedKeys: ReadonlySet<string>;
  activeKey?: string;
  canSend: boolean;
  busy: boolean;
  onTileClick: (entry: DedupedAsset, e: MouseEvent) => void;
  onTileDoubleClick: (entry: DedupedAsset) => void;
  onToggleCheck: (entry: DedupedAsset) => void;
  onQuickKeep: (entry: DedupedAsset) => void;
  onQuickRemove: (entry: DedupedAsset) => void;
  onQuickRestore: (entry: DedupedAsset) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [measure, setMeasure] = useState({ width: 960, localScrollTop: 0, viewportHeight: 800 });

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let raf = 0;

    const update = () => {
      raf = 0;
      const width = Math.max(MIN_CARD_WIDTH, host.clientWidth || 960);
      if (!scrollEl) {
        setMeasure((prev) => (prev.width === width ? prev : { ...prev, width }));
        return;
      }
      const scrollRect = scrollEl.getBoundingClientRect();
      const hostRect = host.getBoundingClientRect();
      const localScrollTop = Math.max(0, scrollRect.top - hostRect.top);
      const viewportHeight = Math.max(ROW_HEIGHT, scrollEl.clientHeight || 800);
      setMeasure((prev) =>
        Math.abs(prev.width - width) < 2
          && Math.abs(prev.localScrollTop - localScrollTop) < 8
          && Math.abs(prev.viewportHeight - viewportHeight) < 8
          ? prev
          : { width, localScrollTop, viewportHeight },
      );
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };

    update();
    const ro = new ResizeObserver(schedule);
    ro.observe(host);
    if (scrollEl) {
      ro.observe(scrollEl);
      scrollEl.addEventListener("scroll", schedule, { passive: true });
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      if (scrollEl) scrollEl.removeEventListener("scroll", schedule);
    };
  }, [scrollEl, group.entries.length]);

  const rowHeight = measure.width < 520 ? PHONE_ROW_HEIGHT : ROW_HEIGHT;
  const win = computeVisibleWindow({
    totalItems: group.entries.length,
    containerWidth: measure.width,
    scrollTop: measure.localScrollTop,
    viewportHeight: measure.viewportHeight,
    minCardWidth: MIN_CARD_WIDTH,
    rowHeight,
    gap: GRID_GAP,
    overscanRows: 2,
  });

  const visibleSlice = group.entries.slice(win.startIndex, win.endIndex);

  return (
    <div ref={hostRef} className="dr-browse-virtual" style={{ height: `${win.totalHeight}px` }}>
      <div
        className="dr-browse-grid"
        style={{
          transform: `translateY(${win.offsetTop}px)`,
          gridTemplateColumns: `repeat(${win.columns}, minmax(0, 1fr))`,
          gap: `${GRID_GAP}px`,
        }}
      >
        {visibleSlice.map((entry) => {
          const isSelected = selectedKeys.has(entry.key);
          const isActive = activeKey === entry.key;
          const status = classifySortStatus(entry.asset, verdicts);
          const writable = !entry.asset.manifest?.pruned && entry.asset.manifest?.source !== "repo-scratch";
          const copiesTitle = entry.copies.map((c) => c.path).join("\n");
          const nameParts = splitFilenameForDisplay(entry.asset.name);
          return (
            <div
              key={entry.key}
              className="dr-browse-card"
              data-selected={isSelected || undefined}
              data-active={isActive || undefined}
              data-status={status}
              data-testid="dr-browse-card"
            >
              <button
                type="button"
                className="dr-browse-check"
                aria-label={isSelected ? `Deselect ${entry.asset.name}` : `Select ${entry.asset.name}`}
                aria-pressed={isSelected}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleCheck(entry);
                }}
              >
                {isSelected ? "✓" : ""}
              </button>
              <button
                type="button"
                className="dr-browse-tile"
                aria-label={entry.asset.name}
                aria-pressed={isSelected}
                title={copiesTitle}
                onClick={(e) => onTileClick(entry, e)}
                onDoubleClick={() => onTileDoubleClick(entry)}
              >
                <span className="dr-browse-thumb">
                  <BoardThumbnail key={entry.key} cwd={cwd} asset={entry.asset} />
                </span>
                <span className="dr-browse-caption">
                  <strong className="dr-browse-name" title={copiesTitle}>
                    <span className="dr-browse-name-head">{nameParts.head}</span>
                    {nameParts.tail && <span className="dr-browse-name-tail">{nameParts.tail}</span>}
                  </strong>
                  <span className="dr-browse-meta">
                    <span className="dr-browse-status" data-status={status}>
                      {status === "kept" ? "Kept" : status === "removed" ? "Hidden" : status === "redo" ? "Redo" : "To review"}
                    </span>
                    {entry.duplicateCount > 1 && (
                      <span className="dr-browse-copies">{entry.duplicateCount} copies</span>
                    )}
                  </span>
                </span>
              </button>
              {writable && canSend && (
                <div className="dr-browse-quick">
                  {status !== "kept" && status !== "removed" && (
                    <button type="button" disabled={busy || DEMO} onClick={() => onQuickKeep(entry)}>
                      Keep
                    </button>
                  )}
                  {status === "removed" ? (
                    <button type="button" disabled={busy || DEMO} onClick={() => onQuickRestore(entry)}>
                      Restore
                    </button>
                  ) : (
                    <button type="button" title="Hides it from the board only. Files stay." disabled={busy || DEMO} onClick={() => onQuickRemove(entry)}>
                      Hide
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function DarkroomBrowseView({
  projectId,
  projectName,
  cwd,
  entries,
  verdicts,
  filter,
  onFilterChange,
  search,
  onSearchChange,
  folderFilter,
  onFolderFilterChange,
  canSend,
  busy,
  lastUndo,
  notice,
  error,
  skippedFolders,
  filesTruncated,
  deleteTarget,
  redoTarget,
  activeKey,
  onStartSort,
  onBackToViews,
  onOpenAsset,
  onBatchKeep,
  onBatchRemove,
  onBatchRestore,
  onBatchRedo,
  onUndo,
  scrollRef,
}: {
  projectId: string;
  projectName: string;
  cwd: string;
  entries: readonly DedupedAsset[];
  verdicts: Readonly<Record<string, string>>;
  filter: SortFilter;
  onFilterChange: (next: SortFilter) => void;
  search: string;
  onSearchChange: (next: string) => void;
  folderFilter: string;
  onFolderFilterChange: (next: string) => void;
  canSend: boolean;
  busy: boolean;
  lastUndo?: UndoEntry;
  notice: string;
  error: string;
  skippedFolders?: readonly SkippedFolder[];
  filesTruncated?: boolean;
  deleteTarget?: TargetAgent;
  redoTarget?: TargetAgent;
  activeKey?: string;
  onStartSort: (entries: readonly DedupedAsset[], startIndex: number) => void;
  onBackToViews?: () => void;
  onOpenAsset: (asset: MediaAsset) => void;
  onBatchKeep: (entries: readonly DedupedAsset[]) => void;
  onBatchRemove: (entries: readonly DedupedAsset[]) => void;
  onBatchRestore: (entries: readonly DedupedAsset[]) => void;
  onBatchRedo: (entries: readonly DedupedAsset[], note: string) => Promise<void>;
  onUndo: () => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const setCombinedScrollRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, [scrollRef]);

  const [selection, setSelection] = useState<SelectionState>(() => emptySelection());
  const [savedCollapsed, setSavedCollapsed] = useState<Record<string, boolean>>(() =>
    loadCollapsedGroups(projectId, localStorage),
  );
  const [foldersOpenMobile, setFoldersOpenMobile] = useState(false);

  // Bulk redo shared-note state
  const [redoOpen, setRedoOpen] = useState(false);
  const [redoNote, setRedoNote] = useState("");
  const [redoSending, setRedoSending] = useState(false);

  // Overlord delete-request preview state (NEVER sent automatically)
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteText, setDeleteText] = useState("");
  const [deleteSending, setDeleteSending] = useState(false);
  const [deleteStatus, setDeleteStatus] = useState("");
  const [deleteError, setDeleteError] = useState("");

  useEffect(() => {
    setSavedCollapsed(loadCollapsedGroups(projectId, localStorage));
  }, [projectId]);

  const counts = useMemo(() => countByFilter(entries, verdicts), [entries, verdicts]);

  // All folders under current status filter (ignoring folder dropdown) for the sidebar & dropdown.
  const statusEntries = useMemo(
    () => filterSortEntries(entries, verdicts, { filter, search }),
    [entries, verdicts, filter, search],
  );
  const allGroups = useMemo(() => groupEntriesByFolder(statusEntries, verdicts), [statusEntries, verdicts]);
  const folderOptions = useMemo(() => groupEntriesByFolder(entries, verdicts), [entries, verdicts]);

  const filteredEntries = useMemo(
    () => (folderFilter ? statusEntries.filter((e) => e.folder === folderFilter) : statusEntries),
    [statusEntries, folderFilter],
  );
  const groups = useMemo(
    () => (folderFilter ? allGroups.filter((g) => g.id === folderFilter) : allGroups),
    [allGroups, folderFilter],
  );

  const defaults = useMemo(
    () => defaultCollapsedGroups(allGroups, entries.length),
    [allGroups, entries.length],
  );

  const isCollapsed = (group: FolderGroup) => {
    if (search.trim()) return false;
    if (folderFilter && folderFilter === group.id) return false;
    return Object.hasOwn(savedCollapsed, group.id) ? savedCollapsed[group.id] : (defaults[group.id] ?? false);
  };

  const persistCollapsed = (next: Record<string, boolean>) => {
    setSavedCollapsed(next);
    saveCollapsedGroups(projectId, localStorage, next);
  };

  const toggleGroup = (group: FolderGroup) => {
    const nextValue = !isCollapsed(group);
    persistCollapsed({ ...savedCollapsed, [group.id]: nextValue });
  };

  const setAllGroupsCollapsed = (collapse: boolean) => {
    const next = { ...savedCollapsed };
    for (const g of allGroups) next[g.id] = collapse;
    persistCollapsed(next);
  };

  const orderedKeys = useMemo(
    () => groups.flatMap((g) => g.entries.map((e) => e.key)),
    [groups],
  );
  const entriesByKey = useMemo(
    () => new Map(entries.map((e) => [e.key, e])),
    [entries],
  );
  const selectedEntries = useMemo(
    () => [...selection.selectedKeys].flatMap((k) => {
      const entry = entriesByKey.get(k);
      return entry ? [entry] : [];
    }),
    [selection.selectedKeys, entriesByKey],
  );
  const selectedHasRemoved = useMemo(
    () => selectedEntries.some((e) => classifySortStatus(e.asset, verdicts) === "removed"),
    [selectedEntries, verdicts],
  );
  const selectedHasNonRemoved = useMemo(
    () => selectedEntries.some((e) => classifySortStatus(e.asset, verdicts) !== "removed"),
    [selectedEntries, verdicts],
  );

  const skippedWarning = formatSkippedWarning(skippedFolders, filesTruncated);
  const removedEntries = useMemo(
    () => entries.filter((e) => classifySortStatus(e.asset, verdicts) === "removed"),
    [entries, verdicts],
  );
  const removedPaths = useMemo(() => collectRemovedPaths(removedEntries), [removedEntries]);

  const jumpToFolder = (group: FolderGroup) => {
    setFoldersOpenMobile(false);
    if (folderFilter && folderFilter !== group.id) onFolderFilterChange("");
    if (isCollapsed(group)) {
      persistCollapsed({ ...savedCollapsed, [group.id]: false });
    }
    requestAnimationFrame(() => {
      const container = scrollRef.current;
      const target = container?.querySelector<HTMLElement>(`[data-folder-id="${CSS.escape(group.id)}"]`);
      if (target) target.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  };

  const handleTileClick = (entry: DedupedAsset, e: MouseEvent) => {
    setSelection((prev) => applySelectionClick(prev, orderedKeys, entry.key, {
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
    }));
  };

  const handleToggleCheck = (entry: DedupedAsset) => {
    setSelection((prev) => applySelectionClick(prev, orderedKeys, entry.key, { ctrlKey: true }));
  };

  const openDeletePreview = () => {
    if (!removedPaths.length) return;
    setDeleteText(assembleDeleteRequestBrief(projectName, removedPaths));
    setDeleteStatus("");
    setDeleteError("");
    setDeleteOpen(true);
  };

  const sendDeleteRequest = async () => {
    if (!canSend || !deleteTarget || !deleteText.trim() || deleteSending || DEMO) return;
    setDeleteSending(true);
    setDeleteError("");
    setDeleteStatus("");
    try {
      await sendMessage(deleteTarget.id, deleteText.trim());
      setDeleteStatus(`Sent to ${deleteTarget.title || deleteTarget.id}.`);
      setDeleteOpen(false);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Could not send request.");
    } finally {
      setDeleteSending(false);
    }
  };

  const submitBulkRedo = async () => {
    if (!selectedEntries.length || redoSending) return;
    setRedoSending(true);
    setDeleteError("");
    setDeleteStatus("");
    try {
      await onBatchRedo(selectedEntries, redoNote.trim());
      if (redoNote.trim() && canSend && redoTarget && !DEMO) {
        const paths = selectedEntries.flatMap((e) => e.copies.map((c) => c.path));
        try {
          await sendMessage(redoTarget.id, assembleBulkRedoBrief(paths, redoNote.trim()));
          setDeleteStatus(`Redo note sent to ${redoTarget.title || redoTarget.id}.`);
        } catch (err) {
          setDeleteError(err instanceof Error ? err.message : "Marked redo, but could not send the note.");
        }
      }
      setRedoNote("");
      setRedoOpen(false);
      setSelection(emptySelection());
    } finally {
      setRedoSending(false);
    }
  };

  const startSortFromCurrent = () => {
    const list = groups.flatMap((g) => g.entries);
    if (!list.length) return;
    const firstSelected = selectedEntries[0];
    const startIdx = firstSelected ? Math.max(0, list.findIndex((e) => e.key === firstSelected.key)) : 0;
    onStartSort(list, startIdx);
  };

  const anyExpanded = allGroups.some((g) => !isCollapsed(g));
  const redundantRemovedNotice = filter === "removed" && /^(Removed|Hidden):\s*\d+\.?$/.test(notice.trim());

  return (
    <div className="dr-browse" data-testid="dr-browse">
      <div className="dr-browse-bar">
        {onBackToViews && (
          <button
            type="button"
            className="mock-t dr-browse-views-back"
            onClick={onBackToViews}
            title="Show Darkroom views"
          >
            ← Views
          </button>
        )}
        <div className="dr-browse-filters" role="group" aria-label="Picture status">
          {SORT_FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="mock-t dr-browse-pill"
              aria-pressed={filter === opt.id}
              onClick={() => {
                onFilterChange(opt.id);
                setSelection(emptySelection());
                setRedoOpen(false);
                if (scrollRef.current) scrollRef.current.scrollTop = 0;
              }}
            >
              {opt.label} <span className="dr-board-count">{counts[opt.id]}</span>
            </button>
          ))}
        </div>

        <div className="dr-browse-tools">
          <input
            type="search"
            className="dr-browse-search"
            aria-label="Search name or folder"
            placeholder="Search name or folder…"
            value={search}
            onChange={(e) => {
              onSearchChange(e.target.value);
              setSelection(emptySelection());
            }}
          />
          <select
            className="dr-browse-folder-select"
            aria-label="Folder"
            value={folderFilter}
            onChange={(e) => {
              onFolderFilterChange(e.target.value);
              setSelection(emptySelection());
            }}
          >
            <option value="">All folders</option>
            {folderOptions.map((g) => (
              <option key={g.id} value={g.id}>
                {g.label} ({g.count})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="mock-t dr-browse-folders-toggle"
            aria-expanded={foldersOpenMobile}
            onClick={() => setFoldersOpenMobile(!foldersOpenMobile)}
          >
            Folders
          </button>
          {allGroups.length > 1 && (
            <button
              type="button"
              className="mock-t"
              onClick={() => setAllGroupsCollapsed(anyExpanded)}
            >
              {anyExpanded ? "Collapse all" : "Expand all"}
            </button>
          )}
          {lastUndo && (
            <button type="button" className="mock-b2" disabled={busy || !canSend} onClick={onUndo}>
              Undo
            </button>
          )}
          <button
            type="button"
            className="mock-b1 dr-sort-go-btn"
            data-testid="dr-go-through-btn"
            disabled={!orderedKeys.length}
            onClick={startSortFromCurrent}
          >
            Go through them
          </button>
        </div>
      </div>

      {skippedWarning && (
        <div className="dr-browse-alert" role="status" data-testid="dr-skipped-warning">
          {skippedWarning}
        </div>
      )}
      {(error || deleteError || deleteStatus || (notice && !redundantRemovedNotice)) && (
        <div className="dr-browse-alert" role={error || deleteError ? "alert" : "status"}>
          {error || deleteError || deleteStatus || notice}
        </div>
      )}

      {filter === "removed" && (
        <div className="dr-browse-removed-banner" data-testid="dr-removed-banner">
          <span>
            {counts.removed} hidden — hidden here only. No files are deleted yet.
          </span>
          <button
            type="button"
            className="mock-b2"
            disabled={!removedPaths.length}
            onClick={openDeletePreview}
          >
            Ask to delete files…
          </button>
        </div>
      )}

      {deleteOpen && (
        <div className="dr-delete-preview" role="dialog" aria-label="Request file cleanup" data-testid="dr-delete-preview">
          <div className="dr-delete-preview-head">
            <h3 className="mock-px">Ask {deleteTarget?.title || "Overlord"} to delete these files</h3>
            <span className="dr-browse-muted">Nothing is sent until you press Send request.</span>
          </div>
          <textarea
            aria-label="Delete request message"
            rows={10}
            value={deleteText}
            onChange={(e) => setDeleteText(e.target.value)}
          />
          {deleteError && <p className="dr-browse-err" role="alert">{deleteError}</p>}
          {!deleteTarget && (
            <p className="dr-browse-muted">No live lead is running in this project right now. You can copy this text to send later.</p>
          )}
          <div className="dr-delete-preview-actions">
            <button
              type="button"
              className="mock-b1"
              disabled={!canSend || !deleteTarget || !deleteText.trim() || deleteSending || DEMO}
              onClick={() => void sendDeleteRequest()}
            >
              {deleteSending ? "Sending…" : "Send request"}
            </button>
            <button
              type="button"
              className="mock-b2"
              onClick={() => setDeleteOpen(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {selectedEntries.length > 0 && (
        <div className="dr-bulk-bar" role="toolbar" aria-label="Selected pictures" data-testid="dr-bulk-bar">
          <strong>{selectedEntries.length} selected</strong>
          {(filter === "removed" || selectedHasRemoved) && (
            <button
              type="button"
              className="mock-b1"
              disabled={!canSend || busy || DEMO}
              onClick={() => {
                onBatchRestore(selectedEntries);
                setSelection(emptySelection());
              }}
            >
              Restore
            </button>
          )}
          {filter !== "removed" && selectedHasNonRemoved && (
            <button
              type="button"
              className="mock-b1"
              disabled={!canSend || busy || DEMO}
              onClick={() => {
                onBatchKeep(selectedEntries);
                setSelection(emptySelection());
              }}
            >
              Keep
            </button>
          )}
          {filter !== "removed" && selectedHasNonRemoved && (
            <>
              <button
                type="button"
                className="mock-b2 dr-bulk-remove"
                title="Hides selected items from the board only. Files stay."
                disabled={!canSend || busy || DEMO}
                onClick={() => {
                  onBatchRemove(selectedEntries);
                  setSelection(emptySelection());
                }}
              >
                Hide
              </button>
              <span className="dr-bulk-hide-hint" data-testid="dr-bulk-hide-hint">Hides only. Files stay.</span>
            </>
          )}
          <button
            type="button"
            className="mock-b2"
            disabled={!canSend || busy || DEMO}
            onClick={() => setRedoOpen(!redoOpen)}
          >
            Redo
          </button>
          <button type="button" className="mock-t" onClick={() => { setSelection(emptySelection()); setRedoOpen(false); }}>
            Clear
          </button>
          {lastUndo && (
            <button type="button" className="mock-t" disabled={!canSend || busy} onClick={onUndo}>
              Undo
            </button>
          )}
        </div>
      )}

      {redoOpen && selectedEntries.length > 0 && (
        <form
          className="dr-bulk-redo"
          onSubmit={(e) => {
            e.preventDefault();
            void submitBulkRedo();
          }}
        >
          <input
            aria-label="Shared redo note"
            placeholder="One note for all selected pictures…"
            value={redoNote}
            maxLength={500}
            onChange={(e) => setRedoNote(e.target.value)}
            autoFocus
          />
          <button type="submit" className="mock-b1" disabled={redoSending || busy}>
            {redoSending ? "Saving…" : "Mark redo"}
          </button>
          <button type="button" className="mock-b2" onClick={() => setRedoOpen(false)}>
            Cancel
          </button>
        </form>
      )}

      <div className="dr-browse-layout">
        <nav
          className="dr-folder-sidebar"
          data-open-mobile={foldersOpenMobile || undefined}
          aria-label="Folders"
        >
          <div className="dr-folder-sidebar-head">
            <span>Folders</span>
            <button type="button" className="mock-t dr-folder-sidebar-close" onClick={() => setFoldersOpenMobile(false)}>
              Close
            </button>
          </div>
          {!allGroups.length ? (
            <p className="dr-browse-muted">No folders here.</p>
          ) : (
            <ul>
              {allGroups.map((group) => {
                const active = folderFilter === group.id;
                return (
                  <li key={group.id} data-template={group.template || undefined}>
                    <button
                      type="button"
                      className="mock-t dr-folder-jump"
                      aria-current={active ? "true" : undefined}
                      onClick={() => jumpToFolder(group)}
                    >
                      <span className="dr-folder-jump-name">{group.label}</span>
                      <span className="dr-folder-jump-count">{group.count}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </nav>

        <div className="dr-browse-scroll" ref={setCombinedScrollRef} data-testid="dr-browse-scroll">
          {!groups.length ? (
            <p className="dr-browse-empty">
              {search ? "No matching pictures." : filter === "removed" ? "Nothing hidden." : filter === "redo" ? "Nothing marked for redo." : filter === "kept" ? "Nothing kept yet." : filter === "review" ? "Nothing left to review." : "No pictures found."}
            </p>
          ) : (
            groups.map((group) => {
              const collapsed = isCollapsed(group);
              const folderKeys = group.entries.map((e) => e.key);
              const allSelected = folderKeys.length > 0 && folderKeys.every((k) => selection.selectedKeys.has(k));
              return (
                <section
                  key={group.id}
                  className="dr-browse-group"
                  data-folder-id={group.id}
                  data-template={group.template || undefined}
                >
                  <div className="dr-browse-group-head">
                    <button
                      type="button"
                      className="dr-browse-group-toggle"
                      aria-expanded={!collapsed}
                      onClick={() => toggleGroup(group)}
                    >
                      <span className="dr-browse-chevron" aria-hidden="true">{collapsed ? "▸" : "▾"}</span>
                      <h3 className="mock-px">{group.label}</h3>
                      <span className="dr-browse-group-count">{group.count}</span>
                    </button>
                    <div className="mock-rule" aria-hidden="true" />
                    <button
                      type="button"
                      className="mock-t dr-browse-select-all"
                      onClick={() => setSelection((prev) => toggleFolderSelection(prev, folderKeys))}
                    >
                      {allSelected ? "Unselect all" : "Select all"}
                    </button>
                  </div>
                  {!collapsed && (
                    <VirtualFolderGrid
                      cwd={cwd}
                      group={group}
                      scrollEl={scrollEl}
                      verdicts={verdicts}
                      selectedKeys={selection.selectedKeys}
                      activeKey={activeKey}
                      canSend={canSend}
                      busy={busy}
                      onTileClick={handleTileClick}
                      onTileDoubleClick={(entry) => onOpenAsset(entry.asset)}
                      onToggleCheck={handleToggleCheck}
                      onQuickKeep={(entry) => onBatchKeep([entry])}
                      onQuickRemove={(entry) => onBatchRemove([entry])}
                      onQuickRestore={(entry) => onBatchRestore([entry])}
                    />
                  )}
                </section>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

export { pickDefaultSortFilter, TEMPLATES_GROUP_ID };
export type { BoardAsset };
