import { useEffect, useMemo, useRef, useState } from "react";
import { bytesToDataUrl, formatFileSize } from "./FilePreview";
import { generatedMediaUrl, type MediaAsset } from "./darkroomLogic";
import { vsReadMedia } from "./vsFiles";
import {
  TEMPLATES_GROUP_LABEL,
  clampSortCursor,
  classifySortStatus,
  preloadSlice,
  type DedupedAsset,
  type UndoEntry,
} from "./darkroomSortLogic";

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
  onRedo,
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
  onKeep: (entry: DedupedAsset) => void;
  onRemove: (entry: DedupedAsset) => void;
  onRestore: (entry: DedupedAsset) => void;
  onRedo: (entry: DedupedAsset) => void;
  onUndo: () => void;
  onClose: () => void;
}) {
  const [checker, setChecker] = useState(true);
  const [pixelated, setPixelated] = useState(true);
  const [dims, setDims] = useState<{ key: string; width: number; height: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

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

  const actionsRef = useRef({ goPrev, goNext, current, isRemoved, writable, busy, canSend, lastUndo, onKeep, onRemove, onRestore, onRedo, onUndo, onClose });
  useEffect(() => {
    actionsRef.current = { goPrev, goNext, current, isRemoved, writable, busy, canSend, lastUndo, onKeep, onRemove, onRestore, onRedo, onUndo, onClose };
  });

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey) return;
      if (document.querySelector(".modal-back, [role='dialog'], :popover-open")) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;

      const a = actionsRef.current;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        a.onClose();
        return;
      }
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        a.goNext();
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        a.goPrev();
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "u") {
        if (!a.busy && a.lastUndo) {
          e.preventDefault();
          a.onUndo();
        }
        return;
      }
      if (!a.current) return;
      if (k === "r") {
        e.preventDefault();
        a.onRedo(a.current);
        return;
      }
      if (a.busy) return;
      if (k === "k" && a.canSend && a.writable) {
        e.preventDefault();
        if (a.isRemoved) a.onRestore(a.current);
        else a.onKeep(a.current);
      } else if (k === "x" && a.canSend && a.writable && !a.isRemoved) {
        e.preventDefault();
        a.onRemove(a.current);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const folderLabel = current ? (current.template ? TEMPLATES_GROUP_LABEL : current.folder) : "";
  const statusLabel = status === "kept" ? "Kept" : status === "removed" ? "Removed" : status === "redo" ? "Redo" : "To review";
  const currentDims = current && dims?.key === current.key ? dims : null;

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
          <span className="dr-sort-filter-pill">{filterLabel}</span>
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
          <button type="button" className="mock-t" aria-pressed={checker} onClick={() => setChecker(!checker)}>
            Grid
          </button>
          <button type="button" className="mock-t" aria-pressed={pixelated} onClick={() => setPixelated(!pixelated)}>
            Crisp
          </button>
          {lastUndo && (
            <button type="button" className="mock-b2" disabled={busy || !canSend} onClick={onUndo}>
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

      <div className={`dr-sort-stage ${checker ? "dr-checker" : ""}`}>
        {!current ? (
          <div className="dr-sort-done">
            <h2 className="mock-px">All done here</h2>
            <p>Nothing left in {filterLabel.toLowerCase()}.</p>
            <div className="dr-sort-done-actions">
              {lastUndo && (
                <button type="button" className="mock-b2" disabled={busy || !canSend} onClick={onUndo}>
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
          <div className="dr-sort-meta">
            {currentDims && <span>{currentDims.width} × {currentDims.height}</span>}
            {media && "size" in media && <span>{formatFileSize(media.size)}</span>}
          </div>
        )}
      </div>

      <footer className="dr-sort-actions" role="toolbar" aria-label="Sort actions">
        <button type="button" className="mock-b2 dr-sort-btn-nav" disabled={!canPrev} onClick={goPrev} aria-label="Previous picture">
          ← Prev
        </button>
        <button
          type="button"
          className="mock-b1 dr-sort-btn-keep"
          disabled={!current || !canSend || !writable || busy}
          onClick={() => current && (isRemoved ? onRestore(current) : onKeep(current))}
        >
          {isRemoved ? "Restore" : "Keep"} <kbd>K</kbd>
        </button>
        {!isRemoved && (
          <button
            type="button"
            className="mock-b2 dr-sort-btn-remove"
            disabled={!current || !canSend || !writable || busy}
            onClick={() => current && onRemove(current)}
          >
            Remove <kbd>X</kbd>
          </button>
        )}
        <button
          type="button"
          className="mock-b2 dr-sort-btn-redo"
          disabled={!current}
          onClick={() => current && onRedo(current)}
        >
          Redo <kbd>R</kbd>
        </button>
        <button type="button" className="mock-b2 dr-sort-btn-nav" disabled={!canNext} onClick={goNext}>
          Skip <kbd>→</kbd>
        </button>
        <button type="button" className="mock-b2 dr-sort-btn-undo" disabled={!lastUndo || !canSend || busy} onClick={onUndo}>
          Undo <kbd>U</kbd>
        </button>
      </footer>
    </section>
  );
}
