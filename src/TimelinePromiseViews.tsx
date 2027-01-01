// Timeline Promise views: Map and Donut (built from the owner's mock-2-map.png and mock-3-donut.png).
// Pure rendering over the GET /__vibesquad/timeline-promises contract; logic lives in timelinePromiseLogic.ts.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ImageLightbox } from "./ImageLightbox";
import { PromisePartsProgress } from "./PromisePartsProgress";
import {
  buildDonutSlices,
  countDonePieces,
  countReadyParts,
  countWorkingParts,
  defaultSelectedPartId,
  donutUsesListLabels,
  filterPromises,
  formatEasternClockWithSeconds,
  formatEasternTime,
  formatPartsCount,
  lastChangeDisplay,
  missingPiecesText,
  otherPromisesOf,
  partAccessibleLabel,
  pieceEvidenceLabel,
  PROMISE_SORT_OPTIONS,
  promiseGroupsWithParts,
  promiseSummaryLine,
  readPromiseSortMode,
  safePartImageUrl,
  sortPromises,
  workerNamesText,
  writePromiseSortMode,
  type PromiseGitStatus,
  type PromisePart,
  type TimelineOtherViewMode,
  type TimelinePromise,
  type TimelinePromiseSortMode,
  type TimelinePromiseViewMode,
  type TimelineViewSelection,
} from "./timelinePromiseLogic";
import "./timelinePromiseViews.css";

function isLightTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.dataset.theme === "light";
}

function useThemeLight(): boolean {
  const [light, setLight] = useState(isLightTheme);
  useEffect(() => {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const obs = new MutationObserver(() => setLight(isLightTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return light;
}

function workerSpriteSrc(light: boolean): string {
  return light
    ? "/ui/shell-v2/mascot-implementer-light@2x.png"
    : "/ui/shell-v2/mascot-implementer-dark@2x.png";
}

const OTHER_VIEW_LABELS: Record<TimelineViewSelection, string> = {
  floor: "Floor",
  map: "Map",
  donut: "Donut",
  timeline: "Timeline",
  features: "Features",
  board: "Board",
  waves: "Waves",
};

export function PromiseViewSwitch({
  mode,
  onChange,
  modes = ["map", "donut", "timeline", "floor"],
  activeSelection,
  onSelectOther,
}: {
  mode: TimelinePromiseViewMode;
  onChange: (next: TimelinePromiseViewMode) => void;
  modes?: readonly TimelinePromiseViewMode[];
  activeSelection?: TimelineViewSelection;
  onSelectOther?: (next: TimelineOtherViewMode) => void;
}) {
  const showMenu = modes.includes("floor");
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<"checked" | "first" | "last" | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (buttons.length > 0) {
      const intent = pendingFocusRef.current ?? "checked";
      pendingFocusRef.current = null;
      if (intent === "first") {
        buttons[0]?.focus();
      } else if (intent === "last") {
        buttons[buttons.length - 1]?.focus();
      } else {
        const checked = buttons.find((b) => b.getAttribute("aria-checked") === "true");
        (checked ?? buttons[0])?.focus();
      }
    }
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  // Phone mode (["map", "donut"]): keep compact segmented toggle unchanged.
  if (!showMenu) {
    const allItems: { id: TimelinePromiseViewMode; label: string }[] = [
      { id: "map", label: "Map" },
      { id: "donut", label: "Donut" },
      { id: "timeline", label: "Timeline" },
      { id: "floor", label: "Floor" },
    ];
    const items = allItems.filter((item) => modes.includes(item.id));
    return (
      <div className="pv-switch" role="group" aria-label="Timeline view mode" data-testid="pv-switch">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="pv-switch-btn"
            data-mode={item.id}
            data-testid={`pv-switch-${item.id}`}
            aria-pressed={mode === item.id}
            onClick={() => onChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
    );
  }

  const currentSelection: TimelineViewSelection = activeSelection ?? mode;
  const isFloor = currentSelection === "floor";
  const primaryOtherItems: { id: TimelinePromiseViewMode; label: string }[] = (
    [
      { id: "map", label: "Map" },
      { id: "donut", label: "Donut" },
      { id: "timeline", label: "Timeline" },
    ] as const
  ).filter((item) => modes.includes(item.id));
  const secondaryOtherItems: { id: TimelineOtherViewMode; label: string }[] = onSelectOther
    ? [
        { id: "features", label: "Features" },
        { id: "board", label: "Board" },
        { id: "waves", label: "Waves" },
      ]
    : [];

  const handleMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(idx + 1) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  return (
    <div
      ref={wrapRef}
      className="pv-switch"
      role="group"
      aria-label="Timeline view mode"
      data-testid="pv-switch"
      onBlur={(e) => {
        if (!menuOpen) return;
        const next = e.relatedTarget as Node | null;
        if (next && !wrapRef.current?.contains(next)) {
          setMenuOpen(false);
        }
      }}
    >
      <button
        type="button"
        className="pv-switch-btn"
        data-mode="floor"
        data-testid="pv-switch-floor"
        aria-pressed={isFloor}
        onClick={() => {
          setMenuOpen(false);
          onChange("floor");
        }}
      >
        Floor
      </button>
      <div className="pv-other-wrap">
        <button
          ref={triggerRef}
          type="button"
          className="pv-switch-btn pv-other-btn"
          data-testid="pv-other-views-btn"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-pressed={!isFloor}
          onClick={() => {
            if (!menuOpen) pendingFocusRef.current = "checked";
            setMenuOpen((o) => !o);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              pendingFocusRef.current = "checked";
              setMenuOpen(true);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              pendingFocusRef.current = "last";
              setMenuOpen(true);
            }
          }}
        >
          <span>{isFloor ? "Other views" : `Other views · ${OTHER_VIEW_LABELS[currentSelection]}`}</span>
          <span className="pv-other-caret" aria-hidden="true">▾</span>
        </button>
        {menuOpen && (
          <div
            ref={menuRef}
            className="pv-other-menu"
            role="menu"
            aria-label="Other Timeline views"
            data-testid="pv-other-views-menu"
            onKeyDown={handleMenuKeyDown}
          >
            {primaryOtherItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={currentSelection === item.id}
                className="pv-other-item"
                data-mode={item.id}
                data-testid={`pv-switch-${item.id}`}
                onClick={() => {
                  setMenuOpen(false);
                  onChange(item.id);
                }}
              >
                {item.label}
              </button>
            ))}
            {secondaryOtherItems.length > 0 && primaryOtherItems.length > 0 && (
              <div className="pv-other-sep" role="separator" />
            )}
            {secondaryOtherItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={currentSelection === item.id}
                className="pv-other-item"
                data-mode={item.id}
                data-testid={`pv-switch-${item.id}`}
                onClick={() => {
                  setMenuOpen(false);
                  onSelectOther?.(item.id);
                }}
              >
                {item.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PartThumbnail({
  part,
  size,
}: {
  part: PromisePart;
  size: "sm" | "lg";
}) {
  const src = safePartImageUrl(part.image);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [natSize, setNatSize] = useState<{ src: string; w: number; h: number } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const showImg = !!src && failedSrc !== src;
  const activeNat = showImg && natSize && natSize.src === src && natSize.w > 0 && natSize.h > 0
    ? natSize
    : null;
  const thumbStyle: CSSProperties | undefined = size === "lg" && activeNat
    ? ({ "--pv-img-ar": `${activeNat.w} / ${activeNat.h}` } as CSSProperties)
    : undefined;

  useEffect(() => {
    setLightboxOpen(false);
  }, [src, part.id]);

  return (
    <span
      className={`pv-thumb pv-thumb-${size}`}
      data-missing={!showImg || undefined}
      style={thumbStyle}
    >
      {showImg ? (
        size === "lg" ? (
          <button
            ref={openBtnRef}
            type="button"
            className="pv-thumb-open"
            data-testid="pv-preview-open"
            aria-label={`View full-size preview of ${part.title}`}
            title="Click to view full size"
            onClick={() => setLightboxOpen(true)}
          >
            <img
              src={src!}
              alt={`${part.title} preview`}
              loading="eager"
              decoding="async"
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0 && src) {
                  setNatSize({ src, w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setFailedSrc(src)}
            />
            <span className="pv-thumb-zoom-hint" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M8.5 2H12v3.5M12 2L8 6M5.5 12H2V8.5M2 12l4-4" />
              </svg>
            </span>
          </button>
        ) : (
          <img
            src={src!}
            alt=""
            loading="eager"
            decoding="async"
            onError={() => setFailedSrc(src)}
          />
        )
      ) : (
        <span className="pv-thumb-placeholder" aria-hidden="true">
          <span className="pv-thumb-ph-grid" />
          <span className="pv-thumb-ph-label" title={part.title}>
            {size === "lg" ? part.title : "No preview"}
          </span>
        </span>
      )}
      {lightboxOpen && showImg && src && (
        <ImageLightbox
          src={src}
          alt={`${part.title} full-size preview`}
          title={part.title}
          onClose={() => setLightboxOpen(false)}
          returnFocusRef={openBtnRef}
        />
      )}
    </span>
  );
}

function PieceSquares({ part }: { part: PromisePart }) {
  if (!part.pieces.length) return null;
  return (
    <span className="pv-squares" aria-hidden="true">
      {part.pieces.map((piece) => (
        <i key={piece.id} className="pv-sq" data-done={piece.done || undefined} title={piece.text} />
      ))}
    </span>
  );
}

function useScrollMore(ref: RefObject<HTMLElement | null>, depKey: string): boolean {
  const [more, setMore] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      setMore(false);
      return;
    }
    const update = () => {
      const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
      setMore(remaining > 4);
    };
    update();
    const raf = requestAnimationFrame(update);
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    ro?.observe(el);
    for (const child of Array.from(el.children)) ro?.observe(child);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("scroll", update);
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [ref, depKey]);
  return more;
}

function ScrollCue({ testId }: { testId: string }) {
  return (
    <div className="pv-scroll-cue" data-testid={testId} aria-hidden="true">
      <div className="pv-scroll-cue-inner">
        <span className="pv-scroll-cue-label">More below ↓</span>
      </div>
    </div>
  );
}

export function PromisePartDetail({
  part,
  light,
  workingUnavailable = false,
  onClose,
  headingId,
  closeButtonRef,
}: {
  part: PromisePart;
  light: boolean;
  workingUnavailable?: boolean;
  onClose?: () => void;
  headingId?: string;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { done, total } = countDonePieces(part.pieces);
  const stateLabel = part.ready ? "Ready to check" : "Not ready yet";
  const pieceSummary = total > 0 ? `${done} of ${total} pieces done` : null;
  const working = !workingUnavailable && part.working.length > 0;
  const workerTitle = workerNamesText(part);
  const lastChange = lastChangeDisplay(part.lastChange);

  return (
    <div
      className="pv-detail"
      data-ready={part.ready || undefined}
      data-working={working || undefined}
      data-working-unknown={workingUnavailable || undefined}
      data-closable={Boolean(onClose) || undefined}
      data-testid="pv-detail"
    >
      {onClose && (
        <button
          ref={closeButtonRef}
          type="button"
          className="pv-detail-close"
          onClick={onClose}
          aria-label="Close part details"
          data-testid="pv-detail-close"
        >
          ×
        </button>
      )}
      <h3 className="mock-px pv-detail-title" id={headingId}>
        {part.title}
      </h3>
      <p className="pv-detail-state" data-ready={part.ready || undefined}>
        <span className="pv-state-glyph" aria-hidden="true">{part.ready ? "✓" : "○"}</span>
        <span>{stateLabel}</span>
        {pieceSummary && !part.ready && <span className="pv-detail-ratio"> · {pieceSummary}</span>}
      </p>
      {workingUnavailable ? (
        <p className="pv-detail-working pv-detail-working-unknown" data-testid="pv-detail-working-unavailable">
          Could not load who is working
        </p>
      ) : working ? (
        <div className="pv-detail-working pv-detail-working-live" data-testid="pv-detail-working">
          <div className="pv-detail-working-head">
            <img
              className="pv-worker-sprite pv-worker-sprite-inline"
              src={workerSpriteSrc(light)}
              alt=""
              title={workerTitle}
              width={18}
              height={18}
            />
            <span>Working right now</span>
          </div>
          <ul className="pv-working-list" aria-label="Agents working on this part">
            {part.working.map((worker) => (
              <li key={worker.agentId} className="pv-working-item">{worker.title}</li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="pv-detail-working pv-detail-working-idle" data-testid="pv-detail-working-none">
          Nobody working right now
        </p>
      )}
      {lastChange && (
        <p className="pv-detail-last-change" data-testid="pv-detail-last-change">
          <span className="pv-detail-last-change-time">Last changed {lastChange.time}</span>
          {lastChange.title && (
            <span className="pv-detail-last-change-title">{lastChange.title}</span>
          )}
        </p>
      )}
      {part.pieces.length > 0 ? (
        <ul className="pv-piece-list" aria-label={`Pieces of ${part.title}`}>
          {part.pieces.map((piece) => {
            const evLabel = pieceEvidenceLabel(piece);
            return (
              <li key={piece.id} className="pv-piece-item" data-done={piece.done || undefined}>
                <i className="pv-sq" data-done={piece.done || undefined} aria-hidden="true" />
                <span className="pv-piece-body">
                  <span className="pv-sr-only">{piece.done ? "Done: " : "Open: "}</span>
                  <span className="pv-piece-text">{piece.text}</span>
                  {evLabel && (
                    <span
                      className="pv-piece-evidence"
                      data-evidence-kind={piece.evidence?.kind ?? "none"}
                      data-testid={`pv-piece-evidence-${piece.id}`}
                    >
                      {evLabel}
                    </span>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="pv-detail-empty">No pieces listed yet.</p>
      )}
      <div className="pv-detail-media" data-ready={part.ready || undefined}>
        <PartThumbnail part={part} size="lg" />
      </div>
    </div>
  );
}

type ConnectorPath = { key: string; d: string; ready: boolean };

function MapConnectors({
  canvasEl,
  promise,
  groups,
  revision,
}: {
  canvasEl: HTMLDivElement | null;
  promise: TimelinePromise;
  groups: ReturnType<typeof promiseGroupsWithParts>;
  revision: string;
}) {
  const [svgState, setSvgState] = useState<{ w: number; h: number; paths: ConnectorPath[] }>({ w: 0, h: 0, paths: [] });

  useLayoutEffect(() => {
    const canvas = canvasEl;
    if (!canvas) return;
    let raf = 0;
    let alive = true;

    const compute = () => {
      if (!alive || !canvas.isConnected) return;
      const rootRect = canvas.getBoundingClientRect();
      if (rootRect.width <= 0 || rootRect.height <= 0) return;
      // Compensate when an ancestor applies a CSS scale transform (phone pan/zoom Map).
      const sx = canvas.offsetWidth > 0 && Math.abs(rootRect.width - canvas.offsetWidth) > 1 ? rootRect.width / canvas.offsetWidth : 1;
      const sy = canvas.offsetHeight > 0 && Math.abs(rootRect.height - canvas.offsetHeight) > 1 ? rootRect.height / canvas.offsetHeight : 1;

      const rel = (el: Element) => {
        const r = el.getBoundingClientRect();
        return {
          left: (r.left - rootRect.left) / sx,
          right: (r.right - rootRect.left) / sx,
          top: (r.top - rootRect.top) / sy,
          bottom: (r.bottom - rootRect.top) / sy,
          cy: (r.top - rootRect.top + r.height / 2) / sy,
        };
      };

      const paths: ConnectorPath[] = [];
      let maxX = 0;
      let maxY = 0;
      const track = (x: number, y: number) => {
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      };
      const cardEl = canvas.querySelector("[data-pv-promise-card]");
      if (cardEl) {
        const pBox = rel(cardEl);
        for (const g of groups) {
          const gEl = canvas.querySelector(`[data-pv-group-box="${CSS.escape(g.id)}"]`);
          if (!gEl) continue;
          const gBox = rel(gEl);
          const midX = Math.round((pBox.right + gBox.left) / 2);
          const d = `M ${pBox.right.toFixed(1)} ${pBox.cy.toFixed(1)} H ${midX} V ${gBox.cy.toFixed(1)} H ${gBox.left.toFixed(1)}`;
          paths.push({ key: `p->${g.id}`, d, ready: g.allReady });
          track(pBox.right, pBox.cy);
          track(midX, gBox.cy);
          track(gBox.left, gBox.cy);

          for (const part of g.parts) {
            const partEl = canvas.querySelector(`[data-pv-part-card="${CSS.escape(part.id)}"]`);
            if (!partEl) continue;
            const ptBox = rel(partEl);
            const gMidX = Math.round((gBox.right + ptBox.left) / 2);
            const pd = `M ${gBox.right.toFixed(1)} ${gBox.cy.toFixed(1)} H ${gMidX} V ${ptBox.cy.toFixed(1)} H ${ptBox.left.toFixed(1)}`;
            paths.push({ key: `g:${g.id}->${part.id}`, d: pd, ready: part.ready });
            track(gBox.right, gBox.cy);
            track(gMidX, ptBox.cy);
            track(ptBox.left, ptBox.cy);
          }
        }
      }

      // Size from real connector geometry, never canvas.scrollWidth/scrollHeight
      // (which includes this SVG and creates a ratchet loop that never shrinks).
      const nextW = maxX > 0 ? Math.ceil(maxX + 2) : 0;
      const nextH = maxY > 0 ? Math.ceil(maxY + 2) : 0;
      setSvgState((prev) => {
        if (
          prev.w === nextW &&
          prev.h === nextH &&
          prev.paths.length === paths.length &&
          prev.paths.every((p, i) => p.key === paths[i].key && p.d === paths[i].d && p.ready === paths[i].ready)
        ) {
          return prev;
        }
        return { w: nextW, h: nextH, paths };
      });
    };

    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(compute);
    };

    compute();
    schedule();
    const t = window.setTimeout(compute, 120);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(canvas);
    const promiseCol = canvas.querySelector(".pv-map-promise-col");
    if (promiseCol) ro?.observe(promiseCol);
    const groupsCol = canvas.querySelector(".pv-map-groups-col");
    if (groupsCol) ro?.observe(groupsCol);
    window.addEventListener("resize", schedule);
    void document.fonts?.ready.then(() => { if (alive) compute(); });
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      window.clearTimeout(t);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [canvasEl, promise, groups, revision]);

  return (
    <svg
      className="pv-map-lines"
      width={svgState.w}
      height={svgState.h}
      aria-hidden="true"
    >
      {svgState.paths.map((p) => (
        <path
          key={p.key}
          d={p.d}
          className={p.ready ? "pv-line-ready" : "pv-line-open"}
        />
      ))}
    </svg>
  );
}

function OtherPromisesBar({
  promises,
  onPick,
}: {
  promises: readonly TimelinePromise[];
  onPick: (id: string) => void;
}) {
  if (!promises.length) return null;
  return (
    <footer className="pv-others" data-testid="pv-others" aria-label="Other promises">
      <div className="pv-others-head">
        <h2 className="mock-px pv-others-title">Other promises</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <div className="pv-others-grid">
        {promises.map((p) => (
          <button
            key={p.id}
            type="button"
            className="pv-other-btn"
            data-testid={`pv-other-${p.id}`}
            title={p.title}
            onClick={() => onPick(p.id)}
          >
            <span className="pv-other-name" title={p.title}>{p.title}</span>
            <span className="pv-other-count">{formatPartsCount(p.parts)}</span>
          </button>
        ))}
      </div>
    </footer>
  );
}

function DonutPromiseNav({
  promises,
  activePromiseId,
  sortMode,
  onSortModeChange,
  onPickPromise,
  workingUnavailable = false,
}: {
  promises: readonly TimelinePromise[];
  activePromiseId: string;
  sortMode: TimelinePromiseSortMode;
  onSortModeChange: (next: TimelinePromiseSortMode) => void;
  onPickPromise: (id: string) => void;
  workingUnavailable?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [focusedId, setFocusedId] = useState<string | null>(activePromiseId);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const filtered = useMemo(() => filterPromises(promises, query), [promises, query]);
  const isFiltered = query.trim().length > 0;

  useEffect(() => {
    setFocusedId(activePromiseId);
  }, [activePromiseId]);

  const tabStopId = useMemo(() => {
    if (!filtered.length) return null;
    if (focusedId && filtered.some((p) => p.id === focusedId)) return focusedId;
    if (filtered.some((p) => p.id === activePromiseId)) return activePromiseId;
    return filtered[0].id;
  }, [filtered, focusedId, activePromiseId]);

  const focusRowAt = useCallback((idx: number) => {
    const target = filtered[idx];
    const el = rowRefs.current[idx];
    if (!target || !el) return;
    setFocusedId(target.id);
    el.focus();
    el.scrollIntoView?.({ block: "nearest" });
  }, [filtered]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    } else if (e.key === "ArrowDown" && filtered.length > 0) {
      e.preventDefault();
      focusRowAt(0);
    }
  };

  const handleListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const count = filtered.length;
    if (!count) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const activeEl = document.activeElement;
    let currentIdx = rowRefs.current.findIndex((el) => el === activeEl);
    if (currentIdx < 0) {
      currentIdx = tabStopId ? filtered.findIndex((p) => p.id === tabStopId) : 0;
    }
    if (e.key === "ArrowDown") {
      focusRowAt((currentIdx + 1) % count);
    } else if (e.key === "ArrowUp") {
      focusRowAt(currentIdx <= 0 ? count - 1 : currentIdx - 1);
    } else if (e.key === "Home") {
      focusRowAt(0);
    } else if (e.key === "End") {
      focusRowAt(count - 1);
    }
  };

  const showWorkingSortFallbackNote = workingUnavailable && sortMode === "working";
  const countHeading = isFiltered ? `Promises (${filtered.length} of ${promises.length})` : `Promises (${promises.length})`;

  return (
    <nav
      className="pv-donut-promises"
      aria-label="All promises"
      data-testid="pv-donut-promises"
    >
      <div className="pv-donut-promises-head">
        <h2 className="mock-px pv-donut-promises-title">{countHeading}</h2>
        <label className="pv-donut-sort-wrap">
          <span className="pv-donut-sort-label">Sort</span>
          <select
            className="pv-donut-sort-select"
            data-testid="pv-donut-sort"
            aria-label="Sort promises"
            value={sortMode}
            onChange={(e) => onSortModeChange(e.target.value as TimelinePromiseSortMode)}
          >
            {PROMISE_SORT_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="pv-donut-search-bar">
        <div className="pv-donut-search-wrap">
          <input
            ref={searchInputRef}
            type="search"
            className="pv-donut-search-input"
            data-testid="pv-donut-search"
            aria-label="Filter promises"
            placeholder="Search promises…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query && (
            <button
              type="button"
              className="pv-donut-search-clear"
              data-testid="pv-donut-search-clear"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>
        {showWorkingSortFallbackNote && (
          <p
            className="pv-donut-sort-note"
            data-testid="pv-donut-sort-note"
            role="status"
          >
            Workers unavailable — showing our order
          </p>
        )}
      </div>
      <div
        className="pv-donut-promises-scroll"
        data-testid="pv-donut-promises-scroll"
        onKeyDown={handleListKeyDown}
      >
        {filtered.length === 0 ? (
          <div className="pv-donut-search-empty" data-testid="pv-donut-search-empty" role="status">
            <span>No promises match &ldquo;{query.trim()}&rdquo;</span>
            <button
              type="button"
              className="pv-donut-search-empty-btn"
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              Clear search
            </button>
          </div>
        ) : (
          filtered.map((p, idx) => {
            const isCurrent = p.id === activePromiseId;
            const { ready, total } = countReadyParts(p.parts);
            const working = !workingUnavailable && countWorkingParts(p.parts) > 0;
            const summary = promiseSummaryLine(p, workingUnavailable);
            const countText = formatPartsCount(p.parts);
            const rowTitle = `${p.title} (${countText}) — ${summary}`;
            return (
              <button
                key={p.id}
                ref={(el) => { rowRefs.current[idx] = el; }}
                type="button"
                className="pv-promise-nav-row"
                data-testid={`pv-donut-promise-${p.id}`}
                data-active={isCurrent || undefined}
                data-working={working || undefined}
                data-all-ready={(total > 0 && ready === total) || undefined}
                aria-current={isCurrent ? "true" : undefined}
                tabIndex={p.id === tabStopId ? 0 : -1}
                title={rowTitle}
                onFocus={() => setFocusedId(p.id)}
                onClick={() => {
                  setFocusedId(p.id);
                  onPickPromise(p.id);
                }}
              >
                <span className="pv-promise-nav-top">
                  <span className="pv-promise-nav-title" title={p.title}>{p.title}</span>
                  <span className="pv-promise-nav-count">{countText}</span>
                </span>
                <span className="pv-promise-nav-bar" aria-hidden="true">
                  {p.parts.length > 0 ? (
                    p.parts.map((part) => (
                      <i
                        key={part.id}
                        className="pv-promise-nav-seg"
                        data-ready={part.ready || undefined}
                        data-working={(!workingUnavailable && Array.isArray(part.working) && part.working.length > 0) || undefined}
                      />
                    ))
                  ) : (
                    <i className="pv-promise-nav-seg pv-promise-nav-seg-empty" />
                  )}
                </span>
                <span className="pv-promise-nav-sub" title={summary}>
                  {summary}
                </span>
              </button>
            );
          })
        )}
      </div>
    </nav>
  );
}

function SegmentedProgressBar({ part }: { part: PromisePart }) {
  if (!part.pieces.length) return null;
  return (
    <span className="pv-segbar" aria-hidden="true">
      {part.pieces.map((piece) => (
        <i key={piece.id} className="pv-seg" data-done={piece.done || undefined} title={piece.text} />
      ))}
    </span>
  );
}

const PAN_ZOOM_PAD = 10;
const DRAG_THRESHOLD_PX = 8;
const MIN_ZOOM_FLOOR = 0.96;
const MAX_ZOOM_DEFAULT = 2.5;
const ZOOM_STEP = 1.35;
const PAN_KEY_STEP = 60;

type MapTransform = { x: number; y: number; scale: number };
type MapZoomReadout = { pct: number; atMin: boolean; atMax: boolean; atFit: boolean };

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampMapTranslate(
  x: number,
  y: number,
  scale: number,
  vw: number,
  vh: number,
  cw: number,
  ch: number,
  fitScale: number,
): { x: number; y: number } {
  if (vw <= 0 || vh <= 0 || cw <= 0 || ch <= 0) return { x, y };
  const sw = cw * scale;
  const sh = ch * scale;
  const isFit = scale <= fitScale * 1.01;
  const padX = Math.min(48, vw * 0.12);
  const padY = Math.min(48, vh * 0.12);

  let nx: number;
  if (sw <= vw && isFit) {
    nx = (vw - sw) / 2;
  } else {
    nx = clampNum(x, Math.min(0, vw - sw) - padX, Math.max(0, vw - sw) + padX);
  }

  let ny: number;
  if (sh <= vh && isFit) {
    ny = (vh - sh) / 2;
  } else {
    ny = clampNum(y, Math.min(0, vh - sh) - padY, Math.max(0, vh - sh) + padY);
  }

  return { x: nx, y: ny };
}

function useMapPanZoom({
  enabled,
  viewportRef,
  layerRef,
  canvasEl,
  resetKey,
}: {
  enabled: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
  layerRef: RefObject<HTMLDivElement | null>;
  canvasEl: HTMLDivElement | null;
  resetKey: string;
}) {
  const txRef = useRef<MapTransform>({ x: 0, y: 0, scale: 1 });
  const boundsRef = useRef({ vw: 0, vh: 0, cw: 0, ch: 0, fitScale: 1, minScale: 0.25, maxScale: MAX_ZOOM_DEFAULT });
  const hasInteractedRef = useRef(false);
  const [readout, setReadout] = useState<MapZoomReadout>({ pct: 100, atMin: true, atMax: false, atFit: true });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureRef = useRef<{
    startSingle: { x: number; y: number } | null;
    lastSingle: { x: number; y: number } | null;
    lastPinch: { midX: number; midY: number; dist: number } | null;
    pinchIds: [number, number] | null;
    hasDragged: boolean;
    capturedId: number | null;
    suppressClick: boolean;
    suppressTimer: number | null;
    readoutTimer: number | null;
  }>({
    startSingle: null,
    lastSingle: null,
    lastPinch: null,
    pinchIds: null,
    hasDragged: false,
    capturedId: null,
    suppressClick: false,
    suppressTimer: null,
    readoutTimer: null,
  });

  const syncReadout = () => {
    const { scale } = txRef.current;
    const { fitScale, minScale, maxScale } = boundsRef.current;
    const next: MapZoomReadout = {
      pct: Math.round(scale * 100),
      atMin: scale <= minScale + 0.005,
      atMax: scale >= maxScale - 0.005,
      atFit: Math.abs(scale - fitScale) <= 0.015,
    };
    setReadout((prev) =>
      prev.pct === next.pct && prev.atMin === next.atMin && prev.atMax === next.atMax && prev.atFit === next.atFit
        ? prev
        : next,
    );
  };

  const scheduleReadout = () => {
    const g = gestureRef.current;
    if (g.readoutTimer !== null) return;
    g.readoutTimer = window.setTimeout(() => {
      g.readoutTimer = null;
      syncReadout();
    }, 120);
  };

  const applyTransform = (animate = false) => {
    const layer = layerRef.current;
    const vp = viewportRef.current;
    const { x, y, scale } = txRef.current;
    if (layer) {
      layer.style.transition = animate && !prefersReducedMotion() ? "transform 180ms ease-out" : "none";
      layer.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    }
    if (vp) {
      vp.dataset.zoomScale = scale.toFixed(4);
      vp.dataset.zoomX = x.toFixed(2);
      vp.dataset.zoomY = y.toFixed(2);
    }
  };

  const measureAndComputeFit = () => {
    const vp = viewportRef.current;
    const canvas = canvasEl;
    if (!vp || !canvas) return null;
    const vw = vp.clientWidth;
    const vh = vp.clientHeight;
    const cw = canvas.offsetWidth;
    const ch = canvas.offsetHeight;
    if (vw <= 0 || vh <= 0 || cw <= 0 || ch <= 0) return null;
    const fitW = Math.max(1, vw - PAN_ZOOM_PAD * 2) / cw;
    const fitH = Math.max(1, vh - PAN_ZOOM_PAD * 2) / ch;
    const fitScale = Math.max(MIN_ZOOM_FLOOR, Math.min(1, Math.min(fitW, fitH)));
    const minScale = fitScale;
    const maxScale = Math.max(MAX_ZOOM_DEFAULT, fitScale * 6);
    boundsRef.current = { vw, vh, cw, ch, fitScale, minScale, maxScale };
    return boundsRef.current;
  };

  const fitToView = (animate = false) => {
    const b = measureAndComputeFit();
    if (!b) return;
    hasInteractedRef.current = true;
    const { vw, vh, cw, ch, fitScale } = b;
    const x = (vw - cw * fitScale) / 2;
    const y = (vh - ch * fitScale) / 2;
    txRef.current = { x, y, scale: fitScale };
    applyTransform(animate);
    syncReadout();
  };

  const focusInitialReadableView = (animate = false) => {
    const b = measureAndComputeFit();
    const canvas = canvasEl;
    if (!b || !canvas) return;
    const { vw, vh, cw, ch, fitScale, minScale, maxScale } = b;
    // Part names are 12.5px at scale 1.0, so 1.0 keeps text >= 12px on screen.
    const initialScale = clampNum(1, minScale, maxScale);

    const canvasRect = canvas.getBoundingClientRect();
    const sx = canvas.offsetWidth > 0 && canvasRect.width > 0 ? canvasRect.width / canvas.offsetWidth : 1;
    const sy = canvas.offsetHeight > 0 && canvasRect.height > 0 ? canvasRect.height / canvas.offsetHeight : 1;

    const workingCard =
      canvas.querySelector<HTMLElement>('[data-pv-part-btn][data-working="true"] [data-pv-part-card]') ??
      canvas.querySelector<HTMLElement>('[data-pv-part-btn][data-working="true"]');
    const target = workingCard ?? canvas.querySelector<HTMLElement>("[data-pv-promise-card]");

    let rawX = PAN_ZOOM_PAD;
    let rawY = PAN_ZOOM_PAD;
    if (target) {
      const tr = target.getBoundingClientRect();
      const tLeft = (tr.left - canvasRect.left) / sx;
      const tTop = (tr.top - canvasRect.top) / sy;
      const tH = tr.height / sy;
      const leftMargin = workingCard ? Math.min(36, Math.max(12, vw * 0.08)) : 12;
      rawX = leftMargin - tLeft * initialScale;
      rawY = vh / 2 - (tTop + tH / 2) * initialScale;
    }

    const clamped = clampMapTranslate(rawX, rawY, initialScale, vw, vh, cw, ch, fitScale);
    // When the full canvas height fits at readable scale, prefer leaving room above bottom zoom controls.
    const y = ch * initialScale <= vh ? Math.min(clamped.y, Math.max(PAN_ZOOM_PAD, (vh - ch * initialScale) / 2)) : clamped.y;
    txRef.current = { x: clamped.x, y, scale: initialScale };
    applyTransform(animate);
    syncReadout();
  };

  const zoomAt = (fx: number, fy: number, targetScale: number, animate = false) => {
    const b = boundsRef.current;
    if (b.vw <= 0 || b.cw <= 0) return;
    hasInteractedRef.current = true;
    const prev = txRef.current;
    const nextScale = clampNum(targetScale, b.minScale, b.maxScale);
    const cx = (fx - prev.x) / prev.scale;
    const cy = (fy - prev.y) / prev.scale;
    const clamped = clampMapTranslate(
      fx - cx * nextScale,
      fy - cy * nextScale,
      nextScale,
      b.vw,
      b.vh,
      b.cw,
      b.ch,
      b.fitScale,
    );
    txRef.current = { x: clamped.x, y: clamped.y, scale: nextScale };
    applyTransform(animate);
    syncReadout();
  };

  const zoomBy = (factor: number) => {
    const b = boundsRef.current;
    zoomAt(b.vw / 2, b.vh / 2, txRef.current.scale * factor, true);
  };

  const panBy = (dx: number, dy: number) => {
    const b = boundsRef.current;
    hasInteractedRef.current = true;
    const prev = txRef.current;
    const clamped = clampMapTranslate(prev.x + dx, prev.y + dy, prev.scale, b.vw, b.vh, b.cw, b.ch, b.fitScale);
    txRef.current = { ...prev, x: clamped.x, y: clamped.y };
    applyTransform(false);
    syncReadout();
  };

  // Open at a readable scale on work in progress (or promise start) on enable / promise change.
  useLayoutEffect(() => {
    if (!enabled || !canvasEl) return;
    hasInteractedRef.current = false;
    focusInitialReadableView(false);
    const raf = window.requestAnimationFrame(() => {
      if (!hasInteractedRef.current) focusInitialReadableView(false);
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, canvasEl, resetKey]);

  // Refit or re-clamp on resize / orientation change.
  useLayoutEffect(() => {
    if (!enabled || !canvasEl) return;
    const vp = viewportRef.current;
    if (!vp) return;
    const handleResize = () => {
      if (!hasInteractedRef.current) {
        focusInitialReadableView(false);
        return;
      }
      const prevFit = boundsRef.current.fitScale;
      const wasAtFit = Math.abs(txRef.current.scale - prevFit) <= 0.02;
      const b = measureAndComputeFit();
      if (!b) return;
      if (wasAtFit) {
        txRef.current = {
          x: (b.vw - b.cw * b.fitScale) / 2,
          y: (b.vh - b.ch * b.fitScale) / 2,
          scale: b.fitScale,
        };
      } else {
        const nextScale = clampNum(txRef.current.scale, b.minScale, b.maxScale);
        const clamped = clampMapTranslate(
          txRef.current.x,
          txRef.current.y,
          nextScale,
          b.vw,
          b.vh,
          b.cw,
          b.ch,
          b.fitScale,
        );
        txRef.current = { x: clamped.x, y: clamped.y, scale: nextScale };
      }
      applyTransform(false);
      syncReadout();
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(handleResize) : null;
    ro?.observe(vp);
    ro?.observe(canvasEl);
    window.addEventListener("orientationchange", handleResize);
    return () => {
      ro?.disconnect();
      window.removeEventListener("orientationchange", handleResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, canvasEl]);

  // Cleanup timers on unmount.
  useEffect(() => {
    const g = gestureRef.current;
    return () => {
      if (g.suppressTimer !== null) window.clearTimeout(g.suppressTimer);
      if (g.readoutTimer !== null) window.clearTimeout(g.readoutTimer);
    };
  }, []);

  // Direct DOM pointer/wheel listeners so moves never trigger React reconciliation.
  useEffect(() => {
    if (!enabled) return;
    const vp = viewportRef.current;
    if (!vp) return;
    const pointers = pointersRef.current;
    const g = gestureRef.current;

    const toLocal = (clientX: number, clientY: number) => {
      const r = vp.getBoundingClientRect();
      return { x: clientX - r.left, y: clientY - r.top };
    };

    const getPinch = () => {
      const ids = g.pinchIds;
      if (!ids) return null;
      const a = pointers.get(ids[0]);
      const b = pointers.get(ids[1]);
      if (!a || !b) return null;
      return {
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        dist: Math.hypot(b.x - a.x, b.y - a.y),
      };
    };

    const releaseCap = (pointerId: number) => {
      if (g.capturedId === pointerId) {
        try { vp.releasePointerCapture(pointerId); } catch {}
        g.capturedId = null;
      }
    };

    const clearMapSelection = () => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed) return;
      const anchorInVp = sel.anchorNode ? vp.contains(sel.anchorNode) : false;
      const focusInVp = sel.focusNode ? vp.contains(sel.focusNode) : false;
      if (anchorInVp || focusInVp) sel.removeAllRanges();
    };

    const scheduleSuppressClear = () => {
      if (g.suppressTimer !== null) window.clearTimeout(g.suppressTimer);
      g.suppressTimer = window.setTimeout(() => {
        g.suppressTimer = null;
        g.suppressClick = false;
      }, 350);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-pv-map-controls]")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;

      clearMapSelection();

      if (g.suppressTimer !== null) {
        window.clearTimeout(g.suppressTimer);
        g.suppressTimer = null;
      }
      if (pointers.size === 0) {
        g.hasDragged = false;
        g.suppressClick = false;
        // Refresh bounds cheaply at gesture start if missing.
        if (boundsRef.current.cw <= 0) measureAndComputeFit();
      }

      const pt = toLocal(e.clientX, e.clientY);
      pointers.set(e.pointerId, pt);

      if (g.pinchIds) {
        // Pinch already locked to two pointer IDs; ignore additional fingers.
        g.hasDragged = true;
        g.suppressClick = true;
        return;
      }

      if (pointers.size === 1) {
        g.startSingle = pt;
        g.lastSingle = pt;
        g.lastPinch = null;
      } else if (pointers.size === 2) {
        // Second finger arriving mid-drag switches seamlessly to pinch and cancels tap.
        const [idA, idB] = Array.from(pointers.keys());
        g.pinchIds = [idA, idB];
        g.hasDragged = true;
        g.suppressClick = true;
        g.lastSingle = null;
        g.lastPinch = getPinch();
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId)) return;
      const pt = toLocal(e.clientX, e.clientY);
      pointers.set(e.pointerId, pt);

      if (g.pinchIds) {
        if (e.pointerId !== g.pinchIds[0] && e.pointerId !== g.pinchIds[1]) {
          e.preventDefault();
          return;
        }
        const nextPinch = getPinch();
        const prevPinch = g.lastPinch;
        if (nextPinch && prevPinch && prevPinch.dist > 1 && nextPinch.dist > 1) {
          const b = boundsRef.current;
          const prev = txRef.current;
          const nextScale = clampNum(prev.scale * (nextPinch.dist / prevPinch.dist), b.minScale, b.maxScale);
          const cx = (prevPinch.midX - prev.x) / prev.scale;
          const cy = (prevPinch.midY - prev.y) / prev.scale;
          const clamped = clampMapTranslate(
            nextPinch.midX - cx * nextScale,
            nextPinch.midY - cy * nextScale,
            nextScale,
            b.vw,
            b.vh,
            b.cw,
            b.ch,
            b.fitScale,
          );
          txRef.current = { x: clamped.x, y: clamped.y, scale: nextScale };
          hasInteractedRef.current = true;
          applyTransform(false);
        }
        g.lastPinch = nextPinch;
        g.hasDragged = true;
        g.suppressClick = true;
        clearMapSelection();
        e.preventDefault();
        return;
      }

      if (pointers.size >= 2) {
        // Pinch pair broke while extra fingers remain: wait until <= 1 finger is down.
        e.preventDefault();
        return;
      }

      // Single finger pan.
      if (!g.lastSingle) {
        g.lastSingle = pt;
        return;
      }
      if (!g.hasDragged && g.startSingle) {
        if (Math.hypot(pt.x - g.startSingle.x, pt.y - g.startSingle.y) < DRAG_THRESHOLD_PX) {
          return;
        }
        g.hasDragged = true;
        g.suppressClick = true;
        try {
          vp.setPointerCapture(e.pointerId);
          g.capturedId = e.pointerId;
        } catch {}
      }

      const dx = pt.x - g.lastSingle.x;
      const dy = pt.y - g.lastSingle.y;
      const b = boundsRef.current;
      const prev = txRef.current;
      const clamped = clampMapTranslate(
        prev.x + dx,
        prev.y + dy,
        prev.scale,
        b.vw,
        b.vh,
        b.cw,
        b.ch,
        b.fitScale,
      );
      txRef.current = { x: clamped.x, y: clamped.y, scale: prev.scale };
      hasInteractedRef.current = true;
      g.lastSingle = pt;
      clearMapSelection();
      applyTransform(false);
      e.preventDefault();
    };

    const endPointer = (e: PointerEvent, cancelled: boolean) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      releaseCap(e.pointerId);

      if (cancelled) {
        g.hasDragged = true;
        g.suppressClick = true;
      }

      const wasPinchPointer =
        g.pinchIds !== null && (e.pointerId === g.pinchIds[0] || e.pointerId === g.pinchIds[1]);
      if (pointers.size >= 2) {
        if (wasPinchPointer) {
          // One of the locked pinch fingers lifted while >= 2 remain: stop pinching instead of jumping to a new pair.
          g.pinchIds = null;
          g.lastPinch = null;
          g.startSingle = null;
          g.lastSingle = null;
        }
      } else if (pointers.size === 1) {
        // One finger lifted during pinch: re-anchor remaining pointer without jump or tap.
        const [remaining] = Array.from(pointers.values());
        g.pinchIds = null;
        g.lastPinch = null;
        g.startSingle = remaining;
        g.lastSingle = remaining;
        g.hasDragged = true;
        g.suppressClick = true;
      } else {
        g.pinchIds = null;
        g.startSingle = null;
        g.lastSingle = null;
        g.lastPinch = null;
        if (g.hasDragged) {
          scheduleSuppressClear();
        }
        syncReadout();
      }
    };

    const onPointerUp = (e: PointerEvent) => endPointer(e, false);
    const onPointerCancel = (e: PointerEvent) => endPointer(e, true);

    const onClickCapture = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-pv-map-controls]")) return;
      clearMapSelection();
      if (g.suppressClick) {
        e.preventDefault();
        e.stopPropagation();
        if (g.suppressTimer !== null) {
          window.clearTimeout(g.suppressTimer);
          g.suppressTimer = null;
        }
        g.suppressClick = false;
      }
    };

    const onWindowBlur = () => {
      if (g.capturedId !== null) releaseCap(g.capturedId);
      pointers.clear();
      g.pinchIds = null;
      g.startSingle = null;
      g.lastSingle = null;
      g.lastPinch = null;
    };

    const onWheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-pv-map-controls]")) return;
      const b = boundsRef.current;
      if (b.vw <= 0 || b.cw <= 0) return;
      e.preventDefault();
      const pt = toLocal(e.clientX, e.clientY);
      const factor = Math.exp(-e.deltaY * 0.002);
      const prev = txRef.current;
      const nextScale = clampNum(prev.scale * factor, b.minScale, b.maxScale);
      const cx = (pt.x - prev.x) / prev.scale;
      const cy = (pt.y - prev.y) / prev.scale;
      const clamped = clampMapTranslate(
        pt.x - cx * nextScale,
        pt.y - cy * nextScale,
        nextScale,
        b.vw,
        b.vh,
        b.cw,
        b.ch,
        b.fitScale,
      );
      txRef.current = { x: clamped.x, y: clamped.y, scale: nextScale };
      hasInteractedRef.current = true;
      applyTransform(false);
      scheduleReadout();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [data-pv-map-controls]")) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomBy(ZOOM_STEP);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomBy(1 / ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        fitToView(true);
      } else if (e.target === vp) {
        if (e.key === "ArrowLeft") { e.preventDefault(); panBy(PAN_KEY_STEP, 0); }
        else if (e.key === "ArrowRight") { e.preventDefault(); panBy(-PAN_KEY_STEP, 0); }
        else if (e.key === "ArrowUp") { e.preventDefault(); panBy(0, PAN_KEY_STEP); }
        else if (e.key === "ArrowDown") { e.preventDefault(); panBy(0, -PAN_KEY_STEP); }
      }
    };

    vp.addEventListener("pointerdown", onPointerDown);
    vp.addEventListener("pointermove", onPointerMove);
    vp.addEventListener("pointerup", onPointerUp);
    vp.addEventListener("pointercancel", onPointerCancel);
    vp.addEventListener("click", onClickCapture, true);
    vp.addEventListener("wheel", onWheel, { passive: false });
    vp.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      vp.removeEventListener("pointerdown", onPointerDown);
      vp.removeEventListener("pointermove", onPointerMove);
      vp.removeEventListener("pointerup", onPointerUp);
      vp.removeEventListener("pointercancel", onPointerCancel);
      vp.removeEventListener("click", onClickCapture, true);
      vp.removeEventListener("wheel", onWheel);
      vp.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onWindowBlur);
      if (g.capturedId !== null) releaseCap(g.capturedId);
      pointers.clear();
      g.pinchIds = null;
      g.startSingle = null;
      g.lastSingle = null;
      g.lastPinch = null;
      if (g.suppressTimer !== null) {
        window.clearTimeout(g.suppressTimer);
        g.suppressTimer = null;
      }
      if (g.readoutTimer !== null) {
        window.clearTimeout(g.readoutTimer);
        g.readoutTimer = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, canvasEl]);

  return {
    readout,
    zoomIn: () => zoomBy(ZOOM_STEP),
    zoomOut: () => zoomBy(1 / ZOOM_STEP),
    resetFit: () => fitToView(true),
  };
}

export function PromiseMapView({
  promise,
  light,
  workingUnavailable = false,
  selectedPartId,
  detailOpen,
  onOpenPart,
  onCloseDetail,
  phone = false,
}: {
  promise: TimelinePromise;
  light: boolean;
  workingUnavailable?: boolean;
  selectedPartId: string | null;
  detailOpen: boolean;
  onOpenPart: (partId: string) => void;
  onCloseDetail: () => void;
  phone?: boolean;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<{ source: "map" | "parallel"; id: string } | null>(null);
  const wasOpenRef = useRef(false);
  const groups = useMemo(() => promiseGroupsWithParts(promise), [promise]);
  const { ready, total } = countReadyParts(promise.parts);
  const selectedPart = detailOpen && selectedPartId ? promise.parts.find((p) => p.id === selectedPartId) ?? null : null;
  const drawerScrollMore = useScrollMore(
    drawerRef,
    selectedPart
      ? `${selectedPart.id}:${selectedPart.pieces.length}:${selectedPart.working.length}:${selectedPart.lastChange?.commit ?? ""}:${workingUnavailable}`
      : "closed",
  );
  const panZoom = useMapPanZoom({
    enabled: phone,
    viewportRef: scrollRef,
    layerRef,
    canvasEl,
    resetKey: promise.id,
  });

  const restoreFocus = () => {
    const trigger = lastTriggerRef.current;
    if (trigger) {
      const selector = trigger.source === "parallel"
        ? `[data-pv-parallel-btn="${CSS.escape(trigger.id)}"]`
        : `[data-pv-part-btn="${CSS.escape(trigger.id)}"]`;
      window.requestAnimationFrame(() => {
        wrapRef.current
          ?.querySelector<HTMLButtonElement>(selector)
          ?.focus(phone ? { preventScroll: true } : undefined);
      });
    }
  };

  const handleClose = () => {
    onCloseDetail();
    restoreFocus();
  };

  // Move focus into the drawer when opening a part (U3), without stealing focus moved elsewhere before the frame runs.
  useEffect(() => {
    const isOpen = Boolean(selectedPart);
    if (isOpen && !wasOpenRef.current) {
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active !== document.body && active !== document.documentElement && !wrapRef.current?.contains(active)) {
          return;
        }
        if (closeBtnRef.current) {
          closeBtnRef.current.focus();
        } else {
          drawerRef.current?.focus();
        }
      });
    }
    wasOpenRef.current = isOpen;
  }, [selectedPart]);

  // L1: Escape closes the map drawer wherever focus is in the Timeline, without closing the station.
  useEffect(() => {
    if (!selectedPart) return;
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      const stationRoot = wrapRef.current?.closest(phone ? ".pv-win" : ".shell-v2-timeline");
      const target = e.target;
      const insideTimeline =
        target instanceof Node && stationRoot
          ? stationRoot.contains(target)
          : target === document.body || target === document.documentElement;
      if (!insideTimeline) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      onCloseDetail();
      restoreFocus();
    };
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [selectedPart, onCloseDetail, phone]);

  // Keep the covered map behind the backdrop inert so Tab from either side cannot enter it.
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    if (!selectedPart) {
      scrollEl.inert = false;
      return;
    }
    const syncInert = () => {
      const bd = backdropRef.current;
      scrollEl.inert = Boolean(bd && getComputedStyle(bd).display !== "none");
    };
    syncInert();
    const winEl = wrapRef.current?.closest(".pv-win") ?? wrapRef.current;
    const ro = typeof ResizeObserver === "function" && winEl ? new ResizeObserver(syncInert) : null;
    if (ro && winEl) ro.observe(winEl);
    window.addEventListener("resize", syncInert);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncInert);
      scrollEl.inert = false;
    };
  }, [selectedPart]);

  // Trap Tab focus inside the drawer only when focus is inside the covered area
  // (or was lost to body while the drawer is the covering layer).
  useEffect(() => {
    if (!selectedPart) return;
    const getActiveBackdrop = () => {
      const bd = backdropRef.current;
      return bd && getComputedStyle(bd).display !== "none" ? bd : null;
    };
    const getCoveredLayer = (bd: HTMLDivElement) =>
      getComputedStyle(bd).position === "fixed"
        ? wrapRef.current?.closest<HTMLElement>(".pv-win") ?? wrapRef.current
        : wrapRef.current;
    const getFocusable = () => {
      const drawer = drawerRef.current;
      if (!drawer) return [];
      return Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => {
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && el.getClientRects().length > 0;
      });
    };
    const onTabKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Tab" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      const bd = getActiveBackdrop();
      if (!bd) return;
      const drawer = drawerRef.current;
      if (!drawer) return;
      const active = document.activeElement;
      const coveredLayer = getCoveredLayer(bd);
      const inCoveredArea = Boolean(active && coveredLayer?.contains(active));
      const lostToBody = !active || active === document.body || active === document.documentElement;
      if (!inCoveredArea) {
        if (!lostToBody) return;
        if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      }
      const items = getFocusable();
      if (!items.length) {
        e.preventDefault();
        drawer.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!drawer.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onTabKeyDown, true);
    return () => document.removeEventListener("keydown", onTabKeyDown, true);
  }, [selectedPart]);

  const mapCanvas = (
    <div className="pv-map-canvas" ref={setCanvasEl}>
      <MapConnectors
        canvasEl={canvasEl}
        promise={promise}
        groups={groups}
        revision={`${promise.id}:${promise.updatedAt}:${promise.parts.length}:${phone ? "p" : "d"}`}
      />

      <div className="pv-map-promise-col">
        <div className="ppp-map-col-stack">
          <div className="pv-promise-card" data-pv-promise-card>
            <span className="pv-eyebrow">The promise</span>
            <h1 className="pv-promise-card-title">{promise.title}</h1>
            {promise.detail && <p className="pv-promise-card-detail">{promise.detail}</p>}
            <div className="pv-promise-kpi" data-testid="pv-promise-count">
              <span className="mock-px-kpi pv-kpi-big">{ready} of {total}</span>
              <span className="pv-kpi-sub">parts ready to check</span>
            </div>
          </div>
          {!phone && (
            <PromisePartsProgress
              parts={promise.parts}
              workingUnavailable={workingUnavailable}
              selectedPartId={detailOpen ? selectedPartId : null}
              variant="column"
              detailRegionId="pv-map-detail-panel"
              onDrilldown={(id) => {
                lastTriggerRef.current = { source: "parallel", id };
                onOpenPart(id);
              }}
            />
          )}
        </div>
      </div>

      <div className="pv-map-groups-col">
        {groups.map((g) => (
          <section key={g.id} className="pv-group-row" aria-label={g.title}>
            <div className="pv-group-box-col">
              <div
                className="pv-group-box"
                data-pv-group-box={g.id}
                data-ready={g.allReady || undefined}
                data-testid={`pv-group-${g.id}`}
              >
                <strong className="pv-group-title">{g.title}</strong>
                <span className="pv-group-status" data-ready={g.allReady || undefined}>
                  {g.statusText}
                </span>
              </div>
            </div>
            <div className="pv-group-parts-col">
              {g.parts.map((part) => {
                const isSelected = detailOpen && selectedPartId === part.id;
                const missingText = missingPiecesText(part);
                const working = !workingUnavailable && part.working.length > 0;
                const workerTitle = workerNamesText(part);
                return (
                  <button
                    key={part.id}
                    type="button"
                    className="pv-part-row"
                    data-pv-part-btn={part.id}
                    data-testid={`pv-map-part-${part.id}`}
                    data-ready={part.ready || undefined}
                    data-working={working || undefined}
                    data-working-unknown={workingUnavailable || undefined}
                    aria-pressed={isSelected}
                    aria-label={partAccessibleLabel(part, workingUnavailable)}
                    onClick={() => {
                      lastTriggerRef.current = { source: "map", id: part.id };
                      onOpenPart(part.id);
                    }}
                  >
                    <span
                      className="pv-part-card"
                      data-pv-part-card={part.id}
                      data-ready={part.ready || undefined}
                      data-working={working || undefined}
                      data-working-unknown={workingUnavailable || undefined}
                      data-selected={isSelected || undefined}
                    >
                      <PartThumbnail part={part} size="sm" />
                      <span className="pv-part-name" title={part.title}>{part.title}</span>
                      {working && (
                        <span className="pv-map-worker-mark" title={workerTitle}>
                          <img
                            className="pv-worker-sprite pv-worker-sprite-sm"
                            src={workerSpriteSrc(light)}
                            alt={workerTitle}
                            title={workerTitle}
                            width={28}
                            height={28}
                            data-testid={`pv-map-worker-${part.id}`}
                          />
                          {part.working.length > 1 && (
                            <span className="pv-worker-count" aria-hidden="true">
                              {part.working.length}
                            </span>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="pv-part-meta">
                      <PieceSquares part={part} />
                      <span className="pv-part-status" data-ready={part.ready || undefined} title={missingText}>
                        {missingText}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );

  return (
    <div
      className="pv-map-wrap"
      ref={wrapRef}
      data-testid="pv-map-view"
      data-phone={phone || undefined}
      data-owns-escape={selectedPart ? "detail" : undefined}
    >
      <div
        className={phone ? "pv-map-scroll pv-map-viewport" : "pv-map-scroll"}
        ref={scrollRef}
        tabIndex={phone ? 0 : undefined}
        aria-label={phone ? "Promise map. Drag to pan, pinch to zoom, arrow keys to move, plus and minus to zoom, zero to reset view." : undefined}
        data-testid={phone ? "pv-map-viewport" : undefined}
      >
        {phone ? (
          <div className="pv-map-panzoom-layer" ref={layerRef} data-testid="pv-map-panzoom-layer">
            {mapCanvas}
          </div>
        ) : (
          mapCanvas
        )}
      </div>

      {phone && (
        <div className="ppp-dock-wrap-map">
          <PromisePartsProgress
            parts={promise.parts}
            workingUnavailable={workingUnavailable}
            selectedPartId={detailOpen ? selectedPartId : null}
            variant="dock"
            defaultExpanded={false}
            inert={Boolean(selectedPart)}
            detailRegionId="pv-map-detail-panel"
            onDrilldown={(id) => {
              lastTriggerRef.current = { source: "parallel", id };
              onOpenPart(id);
            }}
          />
        </div>
      )}

      {phone && (
        <div className="pv-map-controls" data-pv-map-controls role="group" aria-label="Map zoom controls" data-testid="pv-map-controls">
          <button
            type="button"
            className="pv-map-ctrl-btn"
            data-testid="pv-map-zoom-out"
            aria-label="Zoom out"
            disabled={panZoom.readout.atMin}
            onClick={panZoom.zoomOut}
          >
            −
          </button>
          <button
            type="button"
            className="pv-map-ctrl-btn"
            data-testid="pv-map-zoom-in"
            aria-label="Zoom in"
            disabled={panZoom.readout.atMax}
            onClick={panZoom.zoomIn}
          >
            +
          </button>
        </div>
      )}

      {selectedPart && (
        <>
          <div
            ref={backdropRef}
            className="pv-map-backdrop"
            data-testid="pv-map-backdrop"
            aria-hidden="true"
            onClick={handleClose}
          />
          <aside
            ref={drawerRef}
            id="pv-map-detail-panel"
            tabIndex={-1}
            className="pv-map-drawer"
            role="region"
            aria-labelledby="pv-map-detail-heading"
            data-testid="pv-map-drawer"
          >
            <PromisePartDetail
              part={selectedPart}
              light={light}
              workingUnavailable={workingUnavailable}
              onClose={handleClose}
              headingId="pv-map-detail-heading"
              closeButtonRef={closeBtnRef}
            />
            {drawerScrollMore && <ScrollCue testId="pv-map-drawer-more" />}
          </aside>
        </>
      )}
    </div>
  );
}

const DONUT_VB_W = 700;
const DONUT_VB_H = 500;
const DONUT_CX = 350;
const DONUT_CY = 250;
const DONUT_R_IN = 94;
const DONUT_R_OUT = 172;
const DONUT_LABEL_R = 202;

export function PromiseDonutView({
  promise,
  light,
  workingUnavailable = false,
  selectedPartId,
  onSelectPart,
  phone = false,
  detailOpen = false,
  onOpenPart,
  onCloseDetail,
  otherPromises,
  onPickPromise,
  allPromises,
  sortMode = "order",
  onSortModeChange,
}: {
  promise: TimelinePromise;
  light: boolean;
  workingUnavailable?: boolean;
  selectedPartId: string | null;
  onSelectPart: (partId: string) => void;
  phone?: boolean;
  detailOpen?: boolean;
  onOpenPart?: (partId: string) => void;
  onCloseDetail?: () => void;
  otherPromises?: readonly TimelinePromise[];
  onPickPromise?: (id: string) => void;
  allPromises?: readonly TimelinePromise[];
  sortMode?: TimelinePromiseSortMode;
  onSortModeChange?: (next: TimelinePromiseSortMode) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const sheetCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastTriggerRef = useRef<{ source: "donut" | "parallel"; id: string } | null>(null);
  const wasSheetOpenRef = useRef(false);
  const { ready, total } = countReadyParts(promise.parts);
  const useListLabels = phone || donutUsesListLabels(promise.parts.length);
  const slices = useMemo(
    () =>
      buildDonutSlices(promise.parts, {
        cx: DONUT_CX,
        cy: DONUT_CY,
        rInner: DONUT_R_IN,
        rOuter: DONUT_R_OUT,
        labelRadius: DONUT_LABEL_R,
        gapRad: promise.parts.length > 28 ? 0.025 : undefined,
      }),
    [promise.parts],
  );
  const openParts = useMemo(() => promise.parts.filter((p) => !p.ready), [promise.parts]);
  const exactSelectedPart = selectedPartId
    ? promise.parts.find((p) => p.id === selectedPartId) ?? null
    : null;
  const selectedPart = exactSelectedPart ?? promise.parts[0] ?? null;
  const donutDetailScrollMore = useScrollMore(
    detailRef,
    `${selectedPart?.id ?? ""}:${selectedPart?.pieces.length ?? 0}:${selectedPart?.working.length ?? 0}:${selectedPart?.lastChange?.commit ?? ""}:${openParts.length}:${workingUnavailable}`,
  );
  const sheetPart = phone && detailOpen ? exactSelectedPart : null;
  const sheetScrollMore = useScrollMore(
    sheetRef,
    sheetPart
      ? `${sheetPart.id}:${sheetPart.pieces.length}:${sheetPart.working.length}:${sheetPart.lastChange?.commit ?? ""}:${workingUnavailable}`
      : "closed",
  );

  const spriteSize = promise.parts.length > 24 ? 22 : 40;

  const restoreDonutFocus = () => {
    const trigger = lastTriggerRef.current;
    if (trigger) {
      const selector = trigger.source === "parallel"
        ? `[data-pv-parallel-btn="${CSS.escape(trigger.id)}"]`
        : `[data-pv-donut-trigger="${CSS.escape(trigger.id)}"]`;
      window.requestAnimationFrame(() => {
        wrapRef.current?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
      });
    }
  };

  const handleCloseSheet = () => {
    onCloseDetail?.();
    restoreDonutFocus();
  };

  useEffect(() => {
    const isOpen = Boolean(sheetPart);
    if (isOpen && !wasSheetOpenRef.current) {
      window.requestAnimationFrame(() => {
        if (sheetCloseBtnRef.current) sheetCloseBtnRef.current.focus();
        else sheetRef.current?.focus();
      });
    }
    wasSheetOpenRef.current = isOpen;
  }, [sheetPart]);

  useEffect(() => {
    if (!sheetPart) return;
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      onCloseDetail?.();
      restoreDonutFocus();
    };
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [sheetPart, onCloseDetail]);

  // Keep background scroll region inert while phone detail sheet covers it.
  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    el.inert = Boolean(sheetPart);
    return () => { el.inert = false; };
  }, [sheetPart]);

  // U4: On phone/narrow stacked layout, tapping a part opens the detail sheet (in phone mode) or brings detail into view.
  const handlePickPart = (partId: string, openSheet = false, source: "donut" | "parallel" = "donut") => {
    lastTriggerRef.current = { source, id: partId };
    if (phone && openSheet && onOpenPart) {
      onOpenPart(partId);
      return;
    }
    onSelectPart(partId);
    if (phone) return;
    const isNarrow =
      (typeof window !== "undefined" && window.matchMedia?.("(max-width: 740px)").matches) ||
      (wrapRef.current?.clientWidth ?? 9999) <= 740;
    if (isNarrow && detailRef.current) {
      const reduced =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      window.requestAnimationFrame(() => {
        detailRef.current?.scrollIntoView({
          behavior: reduced ? "auto" : "smooth",
          block: "start",
        });
      });
    }
  };

  if (phone) {
    const selDone = selectedPart ? countDonePieces(selectedPart.pieces) : { done: 0, total: 0 };
    const selWorking = selectedPart && !workingUnavailable && selectedPart.working.length > 0;
    return (
      <div className="pv-phone-donut-shell" data-testid="pv-donut-view" data-label-layout="list">
        <div className="pv-donut-wrap pv-phone-donut-scroll" ref={wrapRef} data-testid="pv-phone-donut-scroll">
          <div className="pv-donut-header">
            <span className="pv-eyebrow">The promise</span>
            <h1 className="pv-donut-title">{promise.title}</h1>
          </div>

          <div className="pv-donut-stage">
            <div className="pv-donut-box pv-phone-donut-box" data-list-labels="true">
              <svg
                className="pv-donut-svg"
                viewBox={`${DONUT_CX - 180} ${DONUT_CY - 180} 360 360`}
                role="presentation"
              >
                {slices.map((s) => {
                  const isSelected = selectedPart?.id === s.part.id;
                  const working = !workingUnavailable && s.part.working.length > 0;
                  const workerTitle = workerNamesText(s.part);
                  return (
                    <g
                      key={s.part.id}
                      className="pv-slice"
                      data-testid={`pv-donut-slice-${s.part.id}`}
                      data-ready={s.part.ready || undefined}
                      data-selected={isSelected || undefined}
                      data-working={working || undefined}
                      data-working-unknown={workingUnavailable || undefined}
                      onClick={() => handlePickPart(s.part.id, true)}
                    >
                      <title>{s.part.ready ? `${s.part.title} — Ready to check` : `${s.part.title} — ${missingPiecesText(s.part)}`}</title>
                      <path className="pv-slice-track" d={s.outerPath} />
                      {s.fillPath && <path className="pv-slice-fill" d={s.fillPath} />}
                      <path className="pv-slice-edge" d={s.outerPath} />
                      {working && (
                        <image
                          className="pv-slice-sprite"
                          href={workerSpriteSrc(light)}
                          x={s.spriteX - spriteSize / 2}
                          y={s.spriteY - spriteSize / 2 - 2}
                          width={spriteSize}
                          height={spriteSize}
                          aria-label={workerTitle}
                          data-testid={`pv-donut-worker-${s.part.id}`}
                        >
                          <title>{workerTitle}</title>
                        </image>
                      )}
                    </g>
                  );
                })}
              </svg>
              <div className="pv-donut-center" data-testid="pv-donut-center" aria-live="polite">
                <span className="mock-px-kpi pv-kpi-big">{ready} of {total}</span>
                <span className="pv-kpi-sub">parts ready<br />to check</span>
              </div>
            </div>
          </div>

          {selectedPart ? (
            <section
              className="pv-phone-preview-card"
              data-ready={selectedPart.ready || undefined}
              data-working={selWorking || undefined}
              aria-label={`Preview of ${selectedPart.title}`}
              data-testid="pv-phone-preview-card"
            >
              <div className="pv-phone-preview-head">
                <div className="pv-phone-preview-meta">
                  <h2 className="mock-px pv-phone-preview-title">{selectedPart.title}</h2>
                  <p className="pv-phone-preview-status" data-ready={selectedPart.ready || undefined}>
                    {selectedPart.ready
                      ? "Ready to check"
                      : selDone.total > 0
                        ? `${selDone.done} of ${selDone.total} pieces done`
                        : "Not ready yet"}
                    {selWorking && (
                      <span className="pv-phone-preview-worker">
                        {" · "}
                        <img
                          className="pv-worker-sprite pv-worker-sprite-inline"
                          src={workerSpriteSrc(light)}
                          alt=""
                          width={16}
                          height={16}
                        />
                        {" "}
                        {selectedPart.working.map((w) => w.title).join(", ")}
                      </span>
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  className="pv-phone-open-btn"
                  data-pv-donut-trigger={selectedPart.id}
                  data-testid="pv-phone-open-pieces"
                  onClick={() => handlePickPart(selectedPart.id, true)}
                >
                  Pieces
                </button>
              </div>
              <SegmentedProgressBar part={selectedPart} />
              <div className="pv-detail-media pv-phone-preview-media" data-ready={selectedPart.ready || undefined}>
                <PartThumbnail part={selectedPart} size="lg" />
              </div>
            </section>
          ) : (
            <p className="pv-detail-empty">No parts listed for this promise.</p>
          )}

          {slices.length > 0 && (
            <PromisePartsProgress
              parts={promise.parts}
              workingUnavailable={workingUnavailable}
              selectedPartId={selectedPart?.id ?? null}
              variant="dock"
              defaultExpanded={false}
              detailRegionId="pv-donut-sheet-panel"
              onDrilldown={(id) => handlePickPart(id, true, "parallel")}
            />
          )}

          {slices.length > 0 && (
            <nav className="pv-phone-parts-grid" aria-label={`Parts of ${promise.title}`} data-testid="pv-donut-part-list">
              <div className="pv-phone-parts-head">
                <span>All parts ({slices.length})</span>
                {openParts.length > 0 && <span className="pv-phone-open-count">{openParts.length} open</span>}
              </div>
              <div className="pv-phone-parts-cards">
                {slices.map((s) => {
                  const isSelected = selectedPart?.id === s.part.id;
                  const working = !workingUnavailable && s.part.working.length > 0;
                  const { done, total: pieceTotal } = countDonePieces(s.part.pieces);
                  return (
                    <button
                      key={s.part.id}
                      type="button"
                      className="pv-phone-part-chip"
                      data-pv-donut-trigger={s.part.id}
                      data-testid={`pv-donut-label-${s.part.id}`}
                      data-ready={s.part.ready || undefined}
                      data-working={working || undefined}
                      data-selected={isSelected || undefined}
                      aria-pressed={isSelected}
                      aria-label={partAccessibleLabel(s.part, workingUnavailable)}
                      onClick={() => handlePickPart(s.part.id, true)}
                    >
                      <span className="pv-phone-chip-top">
                        <span className="pv-state-glyph" aria-hidden="true">{s.part.ready ? "✓" : "○"}</span>
                        {working && <span className="pv-work-dot" aria-hidden="true" />}
                        <span className="pv-phone-chip-name">{s.part.title}</span>
                        {pieceTotal > 0 && <span className="pv-phone-chip-ratio">{done}/{pieceTotal}</span>}
                      </span>
                      <SegmentedProgressBar part={s.part} />
                    </button>
                  );
                })}
              </div>
            </nav>
          )}

          {otherPromises && otherPromises.length > 0 && onPickPromise && (
            <OtherPromisesBar promises={otherPromises} onPick={onPickPromise} />
          )}
        </div>

        {sheetPart && (
          <>
            <div
              className="pv-map-backdrop pv-phone-sheet-backdrop"
              data-testid="pv-donut-backdrop"
              aria-hidden="true"
              onClick={handleCloseSheet}
            />
            <aside
              ref={sheetRef}
              id="pv-donut-sheet-panel"
              tabIndex={-1}
              className="pv-map-drawer pv-phone-sheet"
              role="region"
              aria-labelledby="pv-donut-detail-heading"
              data-testid="pv-donut-drawer"
            >
              <PromisePartDetail
                part={sheetPart}
                light={light}
                workingUnavailable={workingUnavailable}
                onClose={handleCloseSheet}
                headingId="pv-donut-detail-heading"
                closeButtonRef={sheetCloseBtnRef}
              />
              {sheetScrollMore && <ScrollCue testId="pv-donut-drawer-more" />}
            </aside>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      className="pv-donut-wrap"
      ref={wrapRef}
      data-testid="pv-donut-view"
      data-label-layout={useListLabels ? "list" : "radial"}
    >
      <div className="pv-donut-header">
        <span className="pv-eyebrow">The promise</span>
        <h1 className="pv-donut-title">{promise.title}</h1>
        {promise.detail && <p className="pv-donut-detail">{promise.detail}</p>}
      </div>

      <div className="pv-donut-body" data-list-labels={useListLabels || undefined}>
        <div className="pv-donut-left">
          <div className="pv-donut-stage">
            <div className="pv-donut-box" data-list-labels={useListLabels || undefined}>
              <svg
                className="pv-donut-svg"
                viewBox={
                  useListLabels
                    ? `${DONUT_CX - 186} ${DONUT_CY - 186} 372 372`
                    : `0 0 ${DONUT_VB_W} ${DONUT_VB_H}`
                }
                role="presentation"
              >
                {slices.map((s) => {
                  const isSelected = selectedPart?.id === s.part.id;
                  const working = !workingUnavailable && s.part.working.length > 0;
                  const workerTitle = workerNamesText(s.part);
                  return (
                    <g
                      key={s.part.id}
                      className="pv-slice"
                      data-testid={`pv-donut-slice-${s.part.id}`}
                      data-ready={s.part.ready || undefined}
                      data-selected={isSelected || undefined}
                      data-working={working || undefined}
                      data-working-unknown={workingUnavailable || undefined}
                      onClick={() => handlePickPart(s.part.id)}
                    >
                      <title>{s.part.ready ? `${s.part.title} — Ready to check` : `${s.part.title} — ${missingPiecesText(s.part)}`}</title>
                      <path className="pv-slice-track" d={s.outerPath} />
                      {s.fillPath && <path className="pv-slice-fill" d={s.fillPath} />}
                      <path className="pv-slice-edge" d={s.outerPath} />
                      {working && (
                        <image
                          className="pv-slice-sprite"
                          href={workerSpriteSrc(light)}
                          x={s.spriteX - spriteSize / 2}
                          y={s.spriteY - spriteSize / 2 - 2}
                          width={spriteSize}
                          height={spriteSize}
                          aria-label={workerTitle}
                          data-testid={`pv-donut-worker-${s.part.id}`}
                        >
                          <title>{workerTitle}</title>
                        </image>
                      )}
                    </g>
                  );
                })}
              </svg>

              <div className="pv-donut-center" data-testid="pv-donut-center" aria-live="polite">
                <span className="mock-px-kpi pv-kpi-big">{ready} of {total}</span>
                <span className="pv-kpi-sub">parts ready<br />to check</span>
              </div>

              {!useListLabels && (
                <div className="pv-donut-labels" role="group" aria-label={`Parts of ${promise.title}`}>
                  {slices.map((s) => {
                    const isSelected = selectedPart?.id === s.part.id;
                    const leftPct = (s.labelX / DONUT_VB_W) * 100;
                    const topPct = (s.labelY / DONUT_VB_H) * 100;
                    // The label grows outward from its anchor. Bound its width by the space in that direction.
                    const spaceBefore = leftPct;
                    const spaceAfter = 100 - leftPct;
                    const maxWidth = s.labelAlign === "left" ? spaceAfter
                      : s.labelAlign === "right" ? spaceBefore : 2 * Math.min(spaceBefore, spaceAfter);
                    const style: CSSProperties & { "--pv-label-width": string } = {
                      left: `${leftPct.toFixed(2)}%`,
                      top: `${topPct.toFixed(2)}%`,
                      "--pv-label-width": `${maxWidth.toFixed(2)}%`,
                    };
                    const missing = s.part.ready ? "" : ` — ${missingPiecesText(s.part)}`;
                    const working = !workingUnavailable && s.part.working.length > 0;
                    return (
                      <button
                        key={s.part.id}
                        type="button"
                        className="pv-donut-label"
                        style={style}
                        data-align={s.labelAlign}
                        data-testid={`pv-donut-label-${s.part.id}`}
                        data-ready={s.part.ready || undefined}
                        data-working={working || undefined}
                        data-selected={isSelected || undefined}
                        aria-pressed={isSelected}
                        aria-label={partAccessibleLabel(s.part, workingUnavailable)}
                        title={`${s.part.title}${missing}${working ? ` — ${workerNamesText(s.part)}` : ""}`}
                        onClick={() => handlePickPart(s.part.id)}
                      >
                        {working && <span className="pv-work-dot" aria-hidden="true" />}
                        {s.part.title}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {allPromises && allPromises.length > 1 ? (
            <PromisePartsProgress
              parts={promise.parts}
              workingUnavailable={workingUnavailable}
              selectedPartId={selectedPart?.id ?? null}
              variant="strip"
              defaultExpanded={false}
              detailRegionId="pv-donut-detail-panel"
              onDrilldown={(id) => handlePickPart(id, false, "parallel")}
            />
          ) : (
            <div className="ppp-donut-single">
              <PromisePartsProgress
                parts={promise.parts}
                workingUnavailable={workingUnavailable}
                selectedPartId={selectedPart?.id ?? null}
                variant="strip"
                defaultExpanded
                detailRegionId="pv-donut-detail-panel"
                onDrilldown={(id) => handlePickPart(id, false, "parallel")}
              />
            </div>
          )}

          {allPromises && allPromises.length > 1 && onPickPromise && onSortModeChange && (
            <DonutPromiseNav
              promises={allPromises}
              activePromiseId={promise.id}
              sortMode={sortMode}
              onSortModeChange={onSortModeChange}
              onPickPromise={onPickPromise}
              workingUnavailable={workingUnavailable}
            />
          )}
        </div>

        {useListLabels && (
          <nav
            className="pv-donut-part-list"
            aria-label={`Parts of ${promise.title}`}
            data-testid="pv-donut-part-list"
          >
            <div className="pv-donut-list-head">
              <span>All parts ({slices.length})</span>
            </div>
            <div className="pv-donut-list-scroll">
              {slices.map((s) => {
                const isSelected = selectedPart?.id === s.part.id;
                const missing = missingPiecesText(s.part);
                const working = !workingUnavailable && s.part.working.length > 0;
                return (
                  <button
                    key={s.part.id}
                    type="button"
                    className="pv-donut-list-item"
                    data-testid={`pv-donut-label-${s.part.id}`}
                    data-ready={s.part.ready || undefined}
                    data-working={working || undefined}
                    data-selected={isSelected || undefined}
                    aria-pressed={isSelected}
                    aria-label={partAccessibleLabel(s.part, workingUnavailable)}
                    title={s.part.ready ? s.part.title : `${s.part.title} — ${missing}`}
                    onClick={() => handlePickPart(s.part.id)}
                  >
                    <span className="pv-donut-list-top">
                      <span className="pv-state-glyph" aria-hidden="true">{s.part.ready ? "✓" : "○"}</span>
                      {working && <span className="pv-work-dot" aria-hidden="true" />}
                      <span className="pv-donut-list-name">{s.part.title}</span>
                    </span>
                    {!s.part.ready && (
                      <span className="pv-donut-list-missing" title={missing}>
                        {missing}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </nav>
        )}

        <aside
          id="pv-donut-detail-panel"
          className="pv-donut-detail-col"
          ref={detailRef}
          aria-label="Selected part"
        >
          {selectedPart ? (
            <PromisePartDetail part={selectedPart} light={light} workingUnavailable={workingUnavailable} />
          ) : (
            <p className="pv-detail-empty">No parts listed for this promise.</p>
          )}

          {openParts.length > 0 && (
            <section
              className="pv-still-open"
              aria-label="Still open parts"
              data-testid="pv-donut-still-open"
            >
              <h2 className="pv-still-open-head">Still open ({openParts.length})</h2>
              <ul className="pv-still-open-list">
                {openParts.map((part) => {
                  const missing = missingPiecesText(part);
                  const isSelected = selectedPart?.id === part.id;
                  return (
                    <li key={part.id}>
                      <button
                        type="button"
                        className="pv-still-open-item"
                        data-selected={isSelected || undefined}
                        data-testid={`pv-still-open-${part.id}`}
                        title={`${part.title} — ${missing}`}
                        onClick={() => handlePickPart(part.id)}
                      >
                        <span className="pv-still-open-name">{part.title}</span>
                        <span className="pv-still-open-missing">{missing}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {donutDetailScrollMore && <ScrollCue testId="pv-donut-detail-more" />}
        </aside>
      </div>
    </div>
  );
}

const PV_SHEET_HISTORY_KEY = "__vsPvPartSheet";
let pvSheetHistorySeq = 0;

export function TimelinePromiseView({
  promises,
  mode,
  onModeChange,
  projectName,
  onAskOverlord,
  loading,
  error,
  workingUnavailable = false,
  gitStatus = null,
  updatedAtMs = null,
  onRetry,
  proposalNotice = null,
  proposalLastCompleteAt = null,
  onRetryProposals,
  phone = false,
  promiseSwitch,
}: {
  promises: readonly TimelinePromise[];
  mode: "map" | "donut";
  onModeChange: (next: TimelinePromiseViewMode) => void;
  projectName: string;
  onAskOverlord?: () => void;
  loading: boolean;
  error: string | null;
  workingUnavailable?: boolean;
  gitStatus?: PromiseGitStatus | null;
  updatedAtMs?: number | null;
  proposalNotice?: string | null;
  proposalLastCompleteAt?: number | null;
  onRetryProposals?: () => void;
  onRetry: () => void;
  phone?: boolean;
  promiseSwitch?: ReactNode;
}) {
  const light = useThemeLight();
  const [sortMode, setSortMode] = useState<TimelinePromiseSortMode>(() =>
    readPromiseSortMode(typeof localStorage !== "undefined" ? localStorage : null),
  );
  const handleSortModeChange = useCallback((next: TimelinePromiseSortMode) => {
    setSortMode(next);
    writePromiseSortMode(typeof localStorage !== "undefined" ? localStorage : null, next);
  }, []);
  const sortedPromises = useMemo(
    () => sortPromises(promises, sortMode, { workingUnavailable }),
    [promises, sortMode, workingUnavailable],
  );
  const [activePromiseId, setActivePromiseId] = useState<string | null>(() => promises[0]?.id ?? null);
  const activePromise = useMemo(
    () => promises.find((p) => p.id === activePromiseId) ?? promises[0] ?? null,
    [promises, activePromiseId],
  );
  const [selectedPartId, setSelectedPartId] = useState<string | null>(() =>
    defaultSelectedPartId(activePromise),
  );
  const [mapDetailOpen, setMapDetailOpen] = useState(false);
  const [donutDetailOpen, setDonutDetailOpen] = useState(false);

  // Sync active promise when list changes or first loads.
  useEffect(() => {
    if (!promises.length) {
      setActivePromiseId(null);
      setSelectedPartId(null);
      setMapDetailOpen(false);
      setDonutDetailOpen(false);
      return;
    }
    if (!activePromiseId || !promises.some((p) => p.id === activePromiseId)) {
      const next = promises[0];
      setActivePromiseId(next.id);
      setSelectedPartId(defaultSelectedPartId(next));
      setMapDetailOpen(false);
      setDonutDetailOpen(false);
    }
  }, [promises, activePromiseId]);

  // Close the Map/Donut detail sheet when switching modes.
  useEffect(() => {
    if (mode !== "map") setMapDetailOpen(false);
    if (mode !== "donut") setDonutDetailOpen(false);
  }, [mode]);

  // Keep selectedPartId valid when activePromise parts update; close open sheets when their part disappears.
  useEffect(() => {
    if (!activePromise) return;
    if (!selectedPartId || !activePromise.parts.some((p) => p.id === selectedPartId)) {
      setSelectedPartId(defaultSelectedPartId(activePromise));
      setMapDetailOpen(false);
      setDonutDetailOpen(false);
    }
  }, [activePromise, selectedPartId]);

  const selectedPartPresent = Boolean(
    activePromise && selectedPartId && activePromise.parts.some((p) => p.id === selectedPartId),
  );
  const effectiveMapDetailOpen = mapDetailOpen && selectedPartPresent;
  const effectiveDonutDetailOpen = donutDetailOpen && selectedPartPresent;
  const phoneSheetOpen =
    phone &&
    Boolean(activePromise) &&
    ((mode === "map" && effectiveMapDetailOpen) || (mode === "donut" && effectiveDonutDetailOpen));

  const pushedSheetTokenRef = useRef<string | null>(null);
  const pendingSheetBackRef = useRef(false);
  const latestPhoneSheetOpenRef = useRef(phoneSheetOpen);
  latestPhoneSheetOpenRef.current = phoneSheetOpen;

  const pushSheetHistory = useCallback(() => {
    if (typeof window === "undefined" || pushedSheetTokenRef.current || pendingSheetBackRef.current) return;
    pvSheetHistorySeq += 1;
    const token = `pv-${Date.now()}-${pvSheetHistorySeq}`;
    const baseState = window.history.state && typeof window.history.state === "object" ? window.history.state : {};
    try {
      window.history.pushState({ ...baseState, [PV_SHEET_HISTORY_KEY]: token }, "", window.location.href);
      pushedSheetTokenRef.current = token;
    } catch {
      pushedSheetTokenRef.current = null;
    }
  }, []);

  const unwindSheetHistory = useCallback(() => {
    const token = pushedSheetTokenRef.current;
    if (!token) return;
    pushedSheetTokenRef.current = null;
    if (typeof window === "undefined") return;
    const st = window.history.state;
    if (st && typeof st === "object" && (st as Record<string, unknown>)[PV_SHEET_HISTORY_KEY] === token) {
      pendingSheetBackRef.current = true;
      window.history.back();
    }
  }, []);

  // Android system Back closes an open phone part sheet without leaving the Timeline.
  useEffect(() => {
    if (!phone) return;
    const onPopState = () => {
      if (pendingSheetBackRef.current) {
        pendingSheetBackRef.current = false;
        if (latestPhoneSheetOpenRef.current && !pushedSheetTokenRef.current) {
          pushSheetHistory();
        }
        return;
      }
      const token = pushedSheetTokenRef.current;
      if (!token) return;
      const st = window.history.state;
      const stillOnSheetEntry =
        Boolean(st && typeof st === "object" && (st as Record<string, unknown>)[PV_SHEET_HISTORY_KEY] === token);
      if (!stillOnSheetEntry) {
        pushedSheetTokenRef.current = null;
        setMapDetailOpen(false);
        setDonutDetailOpen(false);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => {
      window.removeEventListener("popstate", onPopState);
      pendingSheetBackRef.current = false;
      unwindSheetHistory();
    };
  }, [phone, pushSheetHistory, unwindSheetHistory]);

  // Keep phone history balanced when a sheet opens or closes via button, Escape, mode switch, or refresh.
  useEffect(() => {
    if (!phone) return;
    if (phoneSheetOpen) {
      pushSheetHistory();
    } else {
      unwindSheetHistory();
    }
  }, [phone, phoneSheetOpen, pushSheetHistory, unwindSheetHistory]);

  const handlePickPromise = (id: string) => {
    const next = promises.find((p) => p.id === id);
    if (!next) return;
    setActivePromiseId(next.id);
    setSelectedPartId(defaultSelectedPartId(next));
    setMapDetailOpen(false);
    setDonutDetailOpen(false);
  };

  const others = activePromise ? otherPromisesOf(promises, activePromise.id) : [];
  const showDonutPromiseNav = !phone && mode === "donut" && promises.length > 1;
  const countLabel = promises.length
    ? `${promises.length} ${promises.length === 1 ? "promise" : "promises"}`
    : "";
  const updatedLabel = formatEasternTime(updatedAtMs);
  const updatedFullLabel = formatEasternClockWithSeconds(updatedAtMs);
  const changesStale = gitStatus?.stale === true;
  const changesAsOfLabel = changesStale ? formatEasternTime(gitStatus.asOf) : null;
  const changesAsOfFullLabel = changesStale ? formatEasternClockWithSeconds(gitStatus.asOf) : null;
  const changesAsOfText = changesAsOfLabel ? `Changes as of ${changesAsOfLabel}` : "Changes may be older";
  const changesAsOfTitle = changesStale
    ? `${changesAsOfFullLabel ? `Changes as of ${changesAsOfFullLabel}` : changesAsOfText}${
      gitStatus.reason === "git-failed"
        ? " (git read failed; showing last good evidence)"
        : gitStatus.reason === "fetch-failed"
          ? " (could not fetch latest changes)"
          : ""
    }`
    : undefined;
  const refreshFailed = Boolean(error) && Boolean(activePromise);
  const refreshShortText = `Showing older data${updatedLabel ? ` from ${updatedLabel}` : ""}`;
  const refreshNarrowText = updatedLabel ? `Older data · ${updatedLabel}` : "Older data";
  const refreshFullText = `Could not load fresh data — showing older data${updatedLabel ? ` from ${updatedLabel}` : ""}.`;
  const refreshTitle = `Could not load fresh data — showing older data${updatedFullLabel ? ` from ${updatedFullLabel}` : updatedLabel ? ` from ${updatedLabel}` : ""}.`;
  const ownsMapEscape = Boolean(activePromise) && mode === "map" && effectiveMapDetailOpen;
  const ownsDonutEscape = Boolean(activePromise) && phone && mode === "donut" && effectiveDonutDetailOpen;

  if (phone) {
    return (
      <section
        className="pv-win pv-phone"
        data-testid="promise-view"
        data-mode={mode}
        data-phone="true"
        data-owns-escape={ownsMapEscape || ownsDonutEscape ? "detail" : undefined}
        aria-label="Timeline promises"
      >
        <div className="pv-phone-bar">
          {promiseSwitch ?? <PromiseViewSwitch mode={mode} onChange={onModeChange} modes={["map", "donut"]} />}
          {promises.length > 1 && activePromise ? (
            <label className="pv-phone-promise-picker">
              <span className="pv-sr-only">Choose promise</span>
              <select
                className="pv-phone-promise-select"
                data-testid="pv-phone-promise-select"
                aria-label="Choose promise"
                value={activePromise.id}
                onChange={(e) => handlePickPromise(e.target.value)}
              >
                {promises.map((p) => {
                  const { ready, total } = countReadyParts(p.parts);
                  return (
                    <option key={p.id} value={p.id}>
                      {p.title} ({ready} of {total})
                    </option>
                  );
                })}
              </select>
            </label>
          ) : (
            onAskOverlord && (
              <button type="button" className="pv-phone-ask-btn" onClick={onAskOverlord}>
                Ask Overlord
              </button>
            )
          )}
        </div>

        {(refreshFailed || workingUnavailable || changesStale || proposalNotice) && (
          <div className="pv-phone-notices">
            {proposalNotice && (
              <div className="pv-refresh-notice pv-phone-refresh-notice" role="status" data-testid="pv-proposals-incomplete" data-last-complete-at={proposalLastCompleteAt === null ? undefined : String(proposalLastCompleteAt)}>
                <span className="pv-refresh-notice-text">{proposalNotice}</span>
                {onRetryProposals && (
                  <button type="button" className="pv-phone-inline-retry" data-testid="pv-proposals-retry" onClick={onRetryProposals}>
                    Retry proposals
                  </button>
                )}
              </div>
            )}
            {workingUnavailable && (
              <span className="pv-workers-unavailable" data-testid="pv-workers-unavailable" role="status">
                Could not load who is working
              </span>
            )}
            {refreshFailed ? (
              <div className="pv-refresh-notice pv-phone-refresh-notice" role="alert" data-testid="pv-refresh-error" data-stale="true">
                <span className="pv-refresh-notice-text">{refreshNarrowText}</span>
                <button type="button" className="pv-phone-inline-retry" onClick={onRetry}>
                  Retry
                </button>
              </div>
            ) : changesStale ? (
              <span className="pv-updated-at pv-changes-as-of" data-testid="pv-changes-as-of" data-stale="true" role="status">
                {changesAsOfText}
              </span>
            ) : null}
          </div>
        )}

      {error && !activePromise && (
          <div className="pv-state-box pv-state-error" role="alert" data-testid="pv-error">
            <p>{error}</p>
            <button type="button" className="pv-retry-btn" onClick={onRetry}>
              Retry
            </button>
          </div>
        )}

        {!error && loading && !activePromise && (
          <div className="pv-state-box" role="status" data-testid="pv-loading">
            <p>Loading timeline…</p>
          </div>
        )}

        {!error && !loading && !activePromise && (
          <div className="pv-state-box" role="status" data-testid="pv-empty">
            <p>No promises yet for this project.</p>
            <p className="pv-state-hint">Promises show up here once a plan is added.</p>
            <button type="button" className="pv-retry-btn" onClick={onRetry}>
              Refresh
            </button>
          </div>
        )}

        {activePromise && (
          <div className="pv-phone-stage">
            {mode === "map" ? (
              <PromiseMapView
                promise={activePromise}
                light={light}
                workingUnavailable={workingUnavailable}
                selectedPartId={selectedPartId}
                detailOpen={effectiveMapDetailOpen}
                phone
                onOpenPart={(id) => {
                  if (effectiveMapDetailOpen && selectedPartId === id) {
                    setMapDetailOpen(false);
                  } else {
                    setSelectedPartId(id);
                    setMapDetailOpen(true);
                  }
                }}
                onCloseDetail={() => setMapDetailOpen(false)}
              />
            ) : (
              <PromiseDonutView
                promise={activePromise}
                light={light}
                workingUnavailable={workingUnavailable}
                selectedPartId={selectedPartId}
                phone
                detailOpen={effectiveDonutDetailOpen}
                onSelectPart={(id) => setSelectedPartId(id)}
                onOpenPart={(id) => {
                  setSelectedPartId(id);
                  setDonutDetailOpen(true);
                }}
                onCloseDetail={() => setDonutDetailOpen(false)}
                otherPromises={others}
                onPickPromise={handlePickPromise}
              />
            )}
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      className="pv-win mock-win"
      data-testid="promise-view"
      data-mode={mode}
      data-donut-promises={showDonutPromiseNav || undefined}
      data-owns-escape={ownsMapEscape ? "detail" : undefined}
      aria-label="Timeline promises"
    >
      <header className="mock-ramp fg-ramp">
        <span className="mock-px fg-ramp-title">
          {projectName ? `Timeline: ${projectName}` : "Timeline"}
        </span>
        <span className="mock-win-btns" aria-hidden="true">
          <i className="mock-win-btn-min" />
          <i className="mock-win-btn-max" />
          <i className="mock-win-btn-close" />
        </span>
      </header>

      <div className="pv-subbar">
        <button type="button" className="mock-t pv-ask-btn" onClick={onAskOverlord}>
          Ask Overlord
        </button>
        <div className="pv-subbar-right">
          {workingUnavailable && (
            <span className="pv-workers-unavailable" data-testid="pv-workers-unavailable" role="status">
              Workers unavailable
            </span>
          )}
          {refreshFailed ? (
            <div
              className="pv-refresh-notice"
              role="alert"
              data-testid="pv-refresh-error"
              data-stale="true"
              title={refreshTitle}
            >
              <span className="pv-refresh-notice-text" aria-hidden="true">
                <span className="pv-refresh-msg-desktop">{refreshShortText}</span>
                <span className="pv-refresh-msg-narrow">{refreshNarrowText}</span>
              </span>
              <span className="pv-sr-only">{refreshFullText}</span>
              <button type="button" onClick={onRetry}>
                Retry
              </button>
            </div>
          ) : changesStale ? (
            <span
              className="pv-updated-at pv-changes-as-of"
              data-testid="pv-changes-as-of"
              data-stale="true"
              data-reason={gitStatus.reason ?? "stale"}
              role="status"
              title={changesAsOfTitle}
            >
              {changesAsOfText}
            </span>
          ) : (
            updatedLabel && (
              <span
                className="pv-updated-at"
                data-testid="pv-updated-at"
                title={updatedFullLabel ? `Updated ${updatedFullLabel}` : undefined}
              >
                Updated {updatedLabel}
              </span>
            )
          )}
          {countLabel && (
            <span className="pv-count-note" data-testid="pv-promises-count">
              {countLabel}
            </span>
          )}
          {promiseSwitch ?? <PromiseViewSwitch mode={mode} onChange={onModeChange} />}
        </div>
      </div>

      {proposalNotice && (
        <div
          className="pv-refresh-notice"
          role="status"
          data-testid="pv-proposals-incomplete"
          data-last-complete-at={proposalLastCompleteAt === null ? undefined : String(proposalLastCompleteAt)}
        >
          <span className="pv-refresh-notice-text">{proposalNotice}</span>
          {onRetryProposals && (
            <button type="button" data-testid="pv-proposals-retry" onClick={onRetryProposals}>
              Retry proposals
            </button>
          )}
        </div>
      )}

      {error && !activePromise && (
        <div className="pv-state-box pv-state-error" role="alert" data-testid="pv-error">
          <p>{error}</p>
          <button type="button" className="pv-retry-btn" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {!error && loading && !activePromise && (
        <div className="pv-state-box" role="status" data-testid="pv-loading">
          <p>Loading promises…</p>
        </div>
      )}

      {activePromise && (
        <div className="pv-body-scroll">
          <div className="pv-main">
            {mode === "map" ? (
              <PromiseMapView
                promise={activePromise}
                light={light}
                workingUnavailable={workingUnavailable}
                selectedPartId={selectedPartId}
                detailOpen={effectiveMapDetailOpen}
                onOpenPart={(id) => {
                  if (effectiveMapDetailOpen && selectedPartId === id) {
                    setMapDetailOpen(false);
                  } else {
                    setSelectedPartId(id);
                    setMapDetailOpen(true);
                  }
                }}
                onCloseDetail={() => setMapDetailOpen(false)}
              />
            ) : (
              <PromiseDonutView
                promise={activePromise}
                light={light}
                workingUnavailable={workingUnavailable}
                selectedPartId={selectedPartId}
                onSelectPart={(id) => setSelectedPartId(id)}
                allPromises={sortedPromises}
                sortMode={sortMode}
                onSortModeChange={handleSortModeChange}
                onPickPromise={handlePickPromise}
              />
            )}
          </div>
          <OtherPromisesBar promises={others} onPick={handlePickPromise} />
        </div>
      )}
    </section>
  );
}

/** Quiet placeholder during initial promise fetch so neither Timeline nor Map flashes (L2). */
export function TimelinePromisePlaceholder({
  projectName,
  slow,
  mode,
  onModeChange,
  promiseSwitch,
}: {
  projectName: string;
  slow: boolean;
  mode: TimelinePromiseViewMode;
  onModeChange: (next: TimelinePromiseViewMode) => void;
  promiseSwitch?: ReactNode;
}) {
  return (
    <section
      className="pv-win mock-win pv-placeholder"
      role="status"
      aria-busy="true"
      aria-live="polite"
      data-testid="pv-loading-placeholder"
    >
      <header className="mock-ramp fg-ramp">
        <span className="mock-px fg-ramp-title">
          {projectName ? `Timeline: ${projectName}` : "Timeline"}
        </span>
        <span className="mock-win-btns" aria-hidden="true">
          <i className="mock-win-btn-min" />
          <i className="mock-win-btn-max" />
          <i className="mock-win-btn-close" />
        </span>
      </header>
      <div className="pv-subbar">
        <span />
        <div className="pv-subbar-right">
          {promiseSwitch ?? <PromiseViewSwitch mode={mode} onChange={onModeChange} />}
        </div>
      </div>
      <div className="pv-placeholder-body">
        {slow && <span className="pv-placeholder-text">Loading promises…</span>}
      </div>
    </section>
  );
}
