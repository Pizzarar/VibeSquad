import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bytesToDataUrl, formatFileSize } from "./FilePreview";
import { generatedMediaUrl, type MediaAsset } from "./darkroomLogic";
import { vsReadMedia } from "./vsFiles";
import {
  TEMPLATES_GROUP_LABEL,
  clampSortCursor,
  classifySortStatus,
  computeSortMediaScale,
  loadSortFitMode,
  preloadSlice,
  saveSortFitMode,
  type DedupedAsset,
  type SortFitMode,
  type UndoEntry,
} from "./darkroomSortLogic";

export type SortActionOutcome = { ok: boolean; succeededCount: number; failedCount: number };
type QueuedSortAction =
  | { type: "keep" | "remove" | "restore" | "undo" | "next" | "prev" }
  | { type: "redo"; note: string };

type MediaEntry = { url: string; size: number } | { error: string };

const MEDIA_CACHE_LIMIT = 12;

function usePreloadedSortMedia(cwd: string, current: MediaAsset | undefined, preload: readonly MediaAsset[]) {
  const cacheRef = useRef(new Map<string, { url: string; size: number }>());
  const inflightRef = useRef(new Map<string, Promise<MediaEntry>>());
  const [, setTick] = useState(0);
  const [errorKey, setErrorKey] = useState<{ key: string; message: string } | null>(null);

  const keyOf = (asset: MediaAsset) => `${asset.manifest?.source ?? "project"}:${asset.path}`;

  const loadOne = (asset: MediaAsset) => {
    const key = keyOf(asset);
    if (cacheRef.current.has(key) || asset.manifest?.pruned || asset.kind === "audio") return;
    if (inflightRef.current.has(key)) return;
    const read = asset.manifest
      ? fetch(generatedMediaUrl(cwd, asset.manifest)).then((response) => {
          if (!response.ok) throw new Error("Could not load picture.");
          return response.blob();
        })
      : vsReadMedia(cwd, asset.path, AbortSignal.timeout(30_000));

    const promise = read.then(async (blob): Promise<MediaEntry> => {
      if (blob.type === "image/svg+xml") {
        const data = new Uint8Array(await blob.arrayBuffer());
        return { url: bytesToDataUrl(data, blob.type), size: blob.size };
      }
      return { url: URL.createObjectURL(blob), size: blob.size };
    }).then((result) => {
      if ("url" in result) {
        const cache = cacheRef.current;
        if (cache.size >= MEDIA_CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest) {
            const old = cache.get(oldest);
            if (old?.url.startsWith("blob:")) URL.revokeObjectURL(old.url);
            cache.delete(oldest);
          }
        }
        cache.set(key, result);
        setTick((t) => t + 1);
      }
      return result;
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : "Could not load picture.";
      setErrorKey({ key, message });
      return { error: message };
    }).finally(() => {
      inflightRef.current.delete(key);
    });

    inflightRef.current.set(key, promise);
  };

  useEffect(() => {
    if (current) loadOne(current);
    for (const item of preload) loadOne(item);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, current?.path, current?.manifest?.source, preload.map((p) => `${p.manifest?.source ?? "project"}:${p.path}`).join("|")]);

  useEffect(() => {
    const cache = cacheRef.current;
    return () => {
      for (const entry of cache.values()) {
        if (entry.url.startsWith("blob:")) URL.revokeObjectURL(entry.url);
      }
      cache.clear();
    };
  }, [cwd]);

  if (!current) return undefined;
  const currentKey = keyOf(current);
  const hit = cacheRef.current.get(currentKey);
  if (hit) return hit;
  if (errorKey?.key === currentKey) return { error: errorKey.message };
  return undefined;
}

export function DarkroomSortMode({
  cwd,
  entries,
  cursor,
  onCursor,
  verdicts,
  filterLabel,
  busy,
  canSend,
  error,
  notice,
  lastUndo,
  onKeep,
  onRemove,
  onRestore,
  onRedoNote,
  onAnnotate,
  onUndo,
  onClose,
}: {
  cwd: string;
  entries: readonly DedupedAsset[];
  cursor: number;
  onCursor: (next: number) => void;
  verdicts: Readonly<Record<string, string>>;
  filterLabel: string;
  busy: boolean;
  canSend: boolean;
  error?: string;
  notice?: string;
  lastUndo?: UndoEntry;
  onKeep: (entry: DedupedAsset) => Promise<SortActionOutcome> | void;
  onRemove: (entry: DedupedAsset) => Promise<SortActionOutcome> | void;
  onRestore: (entry: DedupedAsset) => Promise<SortActionOutcome> | void;
  onRedoNote: (entry: DedupedAsset, note: string) => Promise<SortActionOutcome> | void;
  onAnnotate: (entry: DedupedAsset) => void;
  onUndo: () => Promise<SortActionOutcome> | void;
  onClose: () => void;
}) {
  const [checker, setChecker] = useState(true);
  const [pixelated, setPixelated] = useState(true);
  const [fitMode, setFitMode] = useState<SortFitMode>(() => loadSortFitMode(localStorage));
  const [dims, setDims] = useState<{ key: string; width: number; height: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [redoOpen, setRedoOpen] = useState(false);
  const [redoNote, setRedoNote] = useState("");
  const [queuedCount, setQueuedCount] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const redoInputRef = useRef<HTMLInputElement>(null);

  const queueRef = useRef<QueuedSortAction[]>([]);
  const drainingRef = useRef(false);
  const lastMutatedKeyRef = useRef<string | null>(null);
  const renderWaitersRef = useRef<Array<() => void>>([]);

  const safeCursor = clampSortCursor(cursor, entries.length);
  const current = entries[safeCursor];
  const preload = useMemo(() => preloadSlice(entries, safeCursor, 4, 1).map((entry) => entry.asset), [entries, safeCursor]);
  const media = usePreloadedSortMedia(cwd, current?.asset, preload);
  const status = current ? classifySortStatus(current.asset, verdicts) : undefined;
  const isRemoved = status === "removed";
  const writable = current ? !current.asset.manifest?.pruned && current.asset.manifest?.source !== "repo-scratch" : false;

  const canPrev = safeCursor > 0;
  const canNext = safeCursor < entries.length - 1;
  const goPrev = () => { if (canPrev) onCursor(safeCursor - 1); };
  const goNext = () => { if (canNext) onCursor(safeCursor + 1); };

  // Resolve any queue step waiting for React to commit the next item after a mutation.
  useEffect(() => {
    const waiters = renderWaitersRef.current;
    if (!waiters.length) return;
    renderWaitersRef.current = [];
    for (const resolve of waiters) resolve();
  }, [current?.key, entries.length, safeCursor, lastUndo?.id, busy]);

  // Close inline redo box if the picture changes underneath us.
  useEffect(() => {
    if (redoOpen && !current) {
      setRedoOpen(false);
      setRedoNote("");
    }
  }, [redoOpen, current]);

  useEffect(() => {
    if (redoOpen) {
      requestAnimationFrame(() => redoInputRef.current?.focus());
    }
  }, [redoOpen]);

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const style = getComputedStyle(el);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const width = Math.max(0, Math.floor(el.clientWidth - padX));
      const height = Math.max(0, Math.floor(el.clientHeight - padY));
      setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const updateFitMode = (next: SortFitMode) => {
    setFitMode(next);
    saveSortFitMode(localStorage, next);
  };

  const waitForRender = () =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      renderWaitersRef.current.push(finish);
      window.setTimeout(finish, 80);
    });

  const actionsRef = useRef({ goPrev, goNext, current, isRemoved, writable, busy, canSend, lastUndo, redoOpen, onKeep, onRemove, onRestore, onRedoNote, onUndo, onClose });
  useEffect(() => {
    actionsRef.current = { goPrev, goNext, current, isRemoved, writable, busy, canSend, lastUndo, redoOpen, onKeep, onRemove, onRestore, onRedoNote, onUndo, onClose };
  });

  const clearQueue = useCallback(() => {
    queueRef.current.length = 0;
    setQueuedCount(0);
  }, []);

  const drainQueue = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    try {
      while (queueRef.current.length > 0) {
        const nextAction = queueRef.current[0];
        const a = actionsRef.current;

        if (nextAction.type === "next" || nextAction.type === "prev") {
          queueRef.current.shift();
          setQueuedCount(queueRef.current.length);
          lastMutatedKeyRef.current = null;
          if (nextAction.type === "next") a.goNext();
          else a.goPrev();
          await waitForRender();
          continue;
        }

        if (nextAction.type === "undo") {
          if (!a.canSend || !a.lastUndo) {
            queueRef.current.shift();
            setQueuedCount(queueRef.current.length);
            continue;
          }
          queueRef.current.shift();
          setQueuedCount(queueRef.current.length);
          lastMutatedKeyRef.current = null;
          const res = await a.onUndo();
          if (res && !res.ok) {
            clearQueue();
            break;
          }
          await waitForRender();
          continue;
        }

        // Mutation action: keep / remove / restore / redo
        if (!a.current || !a.canSend || !a.writable) {
          clearQueue();
          break;
        }
        // Never apply two queued mutations to the same picture: wait for cursor advance first.
        if (lastMutatedKeyRef.current === a.current.key) {
          await waitForRender();
          const refreshed = actionsRef.current;
          if (!refreshed.current || refreshed.current.key === lastMutatedKeyRef.current) {
            clearQueue();
            break;
          }
          continue;
        }

        const latest = actionsRef.current;
        if (!latest.current || !latest.writable || !latest.canSend) {
          clearQueue();
          break;
        }
        if (nextAction.type === "remove" && latest.isRemoved) {
          queueRef.current.shift();
          setQueuedCount(queueRef.current.length);
          continue;
        }

        queueRef.current.shift();
        setQueuedCount(queueRef.current.length);
        const target = latest.current;
        lastMutatedKeyRef.current = target.key;

        let res: SortActionOutcome | void;
        if (nextAction.type === "redo") res = await latest.onRedoNote(target, nextAction.note);
        else if (nextAction.type === "remove") res = await latest.onRemove(target);
        else if (nextAction.type === "restore" || latest.isRemoved) res = await latest.onRestore(target);
        else res = await latest.onKeep(target);

        if (res && !res.ok) {
          lastMutatedKeyRef.current = null;
          clearQueue();
          break;
        }
        await waitForRender();
        if (actionsRef.current.current?.key !== target.key) {
          lastMutatedKeyRef.current = null;
        }
      }
    } finally {
      drainingRef.current = false;
      setQueuedCount(queueRef.current.length);
    }
  }, [clearQueue]);

  const enqueueAction = useCallback((action: QueuedSortAction) => {
    queueRef.current.push(action);
    setQueuedCount(queueRef.current.length);
    void drainQueue();
  }, [drainQueue]);

  const openRedoBox = () => {
    if (!current) return;
    actionsRef.current.redoOpen = true;
    setRedoNote("");
    setRedoOpen(true);
  };

  const cancelRedoBox = () => {
    actionsRef.current.redoOpen = false;
    setRedoOpen(false);
    setRedoNote("");
    requestAnimationFrame(() => rootRef.current?.focus({ preventScroll: true }));
  };

  const submitRedoBox = () => {
    if (!current) return;
    const note = redoNote.trim();
    actionsRef.current.redoOpen = false;
    setRedoOpen(false);
    setRedoNote("");
    enqueueAction({ type: "redo", note });
    requestAnimationFrame(() => rootRef.current?.focus({ preventScroll: true }));
  };

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
      if (document.querySelector(".modal-back, [role='dialog'], :popover-open")) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;

      const a = actionsRef.current;
      if (a.redoOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelRedoBox();
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        clearQueue();
        a.onClose();
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        enqueueAction({ type: "next" });
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        enqueueAction({ type: "prev" });
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "u") {
        if (a.lastUndo && a.canSend) {
          e.preventDefault();
          enqueueAction({ type: "undo" });
        }
        return;
      }
      if (!a.current) return;
      if (k === "r") {
        e.preventDefault();
        openRedoBox();
        return;
      }
      if (k === "k" && a.canSend && a.writable) {
        e.preventDefault();
        enqueueAction({ type: a.isRemoved ? "restore" : "keep" });
      } else if (k === "x" && a.canSend && a.writable && !a.isRemoved) {
        e.preventDefault();
        enqueueAction({ type: "remove" });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [clearQueue, enqueueAction]);

  const folderLabel = current ? (current.template ? TEMPLATES_GROUP_LABEL : current.folder) : "";
  const statusLabel = status === "kept" ? "Kept" : status === "removed" ? "Hidden" : status === "redo" ? "Redo" : "To review";
  const currentDims = current && dims?.key === current.key ? dims : null;
  const displayScale = useMemo(() => {
    if (!currentDims) return null;
    return computeSortMediaScale({
      naturalWidth: currentDims.width,
      naturalHeight: currentDims.height,
      stageWidth: stageSize.width,
      stageHeight: stageSize.height,
      fitMode,
    });
  }, [currentDims, stageSize.width, stageSize.height, fitMode]);
  const scaleLabel = displayScale
    ? displayScale.scale >= 1
      ? `${displayScale.scale}×`
      : `${Math.max(1, Math.round(displayScale.scale * 100))}%`
    : null;

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      className="dr-sort-mode"
      aria-label="Go through pictures"
      data-testid="dr-sort-mode"
      data-owns-escape=""
    >
      <header className="dr-sort-top">
        <button type="button" className="mock-b2 dr-sort-back" onClick={onClose}>
          ← Back
        </button>
        <div className="dr-sort-heading">
          <span className="dr-sort-counter" data-testid="dr-sort-counter">
            {entries.length ? `${safeCursor + 1} of ${entries.length}` : "0 of 0"}
          </span>
          {filterLabel !== statusLabel && <span className="dr-sort-filter-pill">{filterLabel}</span>}
          {current && (
            <span className="dr-sort-title" title={current.asset.path}>
              <strong>{current.asset.name}</strong>
              <span className="dr-sort-folder">{folderLabel}</span>
              <span className="dr-sort-badge" data-status={status}>{statusLabel}</span>
              {current.duplicateCount > 1 && (
                <span className="dr-sort-badge" title={current.copies.map((c) => c.path).join("\n")}>
                  {current.duplicateCount} copies
                </span>
              )}
            </span>
          )}
        </div>
        <div className="dr-sort-top-tools">
          {(busy || queuedCount > 0) && (
            <span className="dr-sort-saving" role="status" data-testid="dr-sort-saving">
              {queuedCount > 0 ? `Saving (${queuedCount} queued)` : "Saving…"}
            </span>
          )}
          <div className="dr-sort-fit-group" role="group" aria-label="Picture size">
            <button type="button" className="mock-t" aria-pressed={fitMode === "1x"} onClick={() => updateFitMode("1x")}>
              1x
            </button>
            <button type="button" className="mock-t" aria-pressed={fitMode === "fit"} onClick={() => updateFitMode("fit")}>
              Fit
            </button>
          </div>
          <button type="button" className="mock-t" aria-pressed={checker} onClick={() => setChecker(!checker)}>
            Grid
          </button>
          <button type="button" className="mock-t" aria-pressed={pixelated} onClick={() => setPixelated(!pixelated)}>
            Crisp
          </button>
          {current && (
            <button type="button" className="mock-t dr-sort-annotate-btn" onClick={() => onAnnotate(current)}>
              Annotate
            </button>
          )}
          {lastUndo && (
            <button type="button" className="mock-b2" disabled={!canSend} onClick={() => enqueueAction({ type: "undo" })}>
              Undo
            </button>
          )}
        </div>
      </header>
      {(error || notice) && (
        <div className="dr-sort-alert" role={error ? "alert" : "status"} data-testid="dr-sort-alert">
          {error || notice}
        </div>
      )}

      <div ref={stageRef} className={`dr-sort-stage ${checker ? "dr-checker" : ""}`} data-fit-mode={fitMode}>
        {!current ? (
          <div className="dr-sort-done">
            <h2 className="mock-px">All done here</h2>
            <p>Nothing left in {filterLabel.toLowerCase()}.</p>
            <div className="dr-sort-done-actions">
              {lastUndo && (
                <button type="button" className="mock-b2" disabled={busy || !canSend} onClick={() => enqueueAction({ type: "undo" })}>
                  Undo last action
                </button>
              )}
              <button type="button" className="mock-b1" onClick={onClose}>
                Back to grid
              </button>
            </div>
          </div>
        ) : current.asset.manifest?.pruned ? (
          <p className="dr-sort-message">This file was deleted earlier. Only its info is left.</p>
        ) : !media ? (
          <p className="dr-sort-message" role="status">Loading picture…</p>
        ) : "error" in media ? (
          <p className="dr-sort-message" role="status">{media.error}</p>
        ) : current.asset.kind === "video" ? (
          <video className="dr-sort-media" src={media.url} controls playsInline />
        ) : (
          <img
            className="dr-sort-media"
            data-pixelated={pixelated || undefined}
            data-scaled={displayScale?.integerScaled || undefined}
            data-scale={displayScale?.scale}
            style={displayScale ? (
              displayScale.contain
                ? { maxWidth: "100%", maxHeight: "100%", width: "auto", height: "auto" }
                : { width: `${displayScale.width}px`, height: `${displayScale.height}px`, maxWidth: "none", maxHeight: "none" }
            ) : undefined}
            src={media.url}
            alt={current.asset.name}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth && el.naturalHeight) {
                setDims({ key: current.key, width: el.naturalWidth, height: el.naturalHeight });
              }
            }}
          />
        )}
        {current && (currentDims || (media && "size" in media)) && (
          <div className="dr-sort-meta" data-testid="dr-sort-meta">
            {currentDims && <span>{currentDims.width} × {currentDims.height}</span>}
            {scaleLabel && <span>{scaleLabel}</span>}
            {media && "size" in media && <span>{formatFileSize(media.size)}</span>}
          </div>
        )}
      </div>

      {redoOpen && current && (
        <form
          className="dr-sort-inline-redo"
          data-testid="dr-sort-inline-redo"
          onSubmit={(e) => {
            e.preventDefault();
            void submitRedoBox();
          }}
        >
          <label htmlFor="dr-sort-redo-input">Redo note</label>
          <input
            id="dr-sort-redo-input"
            ref={redoInputRef}
            aria-label="Redo note"
            placeholder="What should change? (optional)"
            value={redoNote}
            maxLength={500}
            onChange={(e) => setRedoNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                cancelRedoBox();
              }
            }}
          />
          <button type="submit" className="mock-b1" disabled={!canSend || !writable}>
            Mark Redo <kbd>Enter</kbd>
          </button>
          <button type="button" className="mock-b2" onClick={cancelRedoBox}>
            Cancel <kbd>Esc</kbd>
          </button>
        </form>
      )}

      <footer className="dr-sort-actions" role="toolbar" aria-label="Sort actions">
        <button type="button" className="mock-b2 dr-sort-btn-nav" disabled={!canPrev} onClick={() => enqueueAction({ type: "prev" })} aria-label="Previous picture">
          ← Prev
        </button>
        <button
          type="button"
          className="mock-b1 dr-sort-btn-keep"
          disabled={!current || !canSend || !writable}
          onClick={() => current && enqueueAction({ type: isRemoved ? "restore" : "keep" })}
        >
          {isRemoved ? "Restore" : "Keep"} <kbd>K</kbd>
        </button>
        {!isRemoved && (
          <span className="dr-sort-remove-wrap">
            <button
              type="button"
              className="mock-b2 dr-sort-btn-remove"
              title="Hides it here only. Restore or undo any time."
              disabled={!current || !canSend || !writable}
              onClick={() => current && enqueueAction({ type: "remove" })}
            >
              Hide <kbd>X</kbd>
            </button>
            <span className="dr-sort-remove-hint">Hides only · undo any time</span>
          </span>
        )}
        <button
          type="button"
          className="mock-b2 dr-sort-btn-redo"
          disabled={!current}
          aria-expanded={redoOpen}
          onClick={openRedoBox}
        >
          Redo <kbd>R</kbd>
        </button>
        <button type="button" className="mock-b2 dr-sort-btn-nav" disabled={!canNext} onClick={() => enqueueAction({ type: "next" })}>
          Skip <kbd>→</kbd>
        </button>
        <button type="button" className="mock-b2 dr-sort-btn-undo" disabled={!lastUndo || !canSend} onClick={() => enqueueAction({ type: "undo" })}>
          Undo <kbd>U</kbd>
        </button>
      </footer>
    </section>
  );
}
