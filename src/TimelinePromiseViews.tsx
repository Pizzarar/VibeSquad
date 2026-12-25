// Timeline Promise views: Map and Donut (built from the owner's mock-2-map.png and mock-3-donut.png).
// Pure rendering over the GET /__vibesquad/timeline-promises contract; logic lives in timelinePromiseLogic.ts.
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { ImageLightbox } from "./ImageLightbox";
import {
  buildDonutSlices,
  countDonePieces,
  countReadyParts,
  defaultSelectedPartId,
  donutUsesListLabels,
  formatEasternClockWithSeconds,
  formatEasternTime,
  formatPartsCount,
  lastChangeDisplay,
  missingPiecesText,
  otherPromisesOf,
  partAccessibleLabel,
  pieceEvidenceLabel,
  promiseGroupsWithParts,
  safePartImageUrl,
  workerNamesText,
  type PromiseGitStatus,
  type PromisePart,
  type TimelinePromise,
  type TimelinePromiseViewMode,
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

export function PromiseViewSwitch({
  mode,
  onChange,
}: {
  mode: TimelinePromiseViewMode;
  onChange: (next: TimelinePromiseViewMode) => void;
}) {
  const items: { id: TimelinePromiseViewMode; label: string }[] = [
    { id: "map", label: "Map" },
    { id: "donut", label: "Donut" },
    { id: "timeline", label: "Timeline" },
  ];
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

function PartThumbnail({
  part,
  size,
  light,
  workingUnavailable = false,
}: {
  part: PromisePart;
  size: "sm" | "lg";
  light: boolean;
  workingUnavailable?: boolean;
}) {
  const src = safePartImageUrl(part.image);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const showImg = !!src && failedSrc !== src;
  const working = !workingUnavailable && part.working.length > 0;
  const workerTitle = workerNamesText(part);

  useEffect(() => {
    setLightboxOpen(false);
  }, [src, part.id]);

  return (
    <span className={`pv-thumb pv-thumb-${size}`} data-missing={!showImg || undefined}>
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
      {working && size === "lg" && (
        <img
          className="pv-worker-sprite pv-worker-sprite-lg"
          src={workerSpriteSrc(light)}
          alt={workerTitle}
          title={workerTitle}
          width={48}
          height={48}
          data-testid="pv-worker-sprite"
        />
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
        <PartThumbnail part={part} size="lg" light={light} workingUnavailable={workingUnavailable} />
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

      const rel = (el: Element) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left - rootRect.left,
          right: r.right - rootRect.left,
          top: r.top - rootRect.top,
          bottom: r.bottom - rootRect.top,
          cy: r.top - rootRect.top + r.height / 2,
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

export function PromiseMapView({
  promise,
  light,
  workingUnavailable = false,
  selectedPartId,
  detailOpen,
  onOpenPart,
  onCloseDetail,
}: {
  promise: TimelinePromise;
  light: boolean;
  workingUnavailable?: boolean;
  selectedPartId: string | null;
  detailOpen: boolean;
  onOpenPart: (partId: string) => void;
  onCloseDetail: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<string | null>(null);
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

  const restoreFocus = () => {
    const id = lastTriggerRef.current;
    if (id) {
      window.requestAnimationFrame(() => {
        wrapRef.current?.querySelector<HTMLButtonElement>(`[data-pv-part-btn="${CSS.escape(id)}"]`)?.focus();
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
    if (!detailOpen) return;
    const onDocKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      const stationRoot = wrapRef.current?.closest(".shell-v2-timeline");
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
  }, [detailOpen, onCloseDetail]);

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
    if (!detailOpen) return;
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
  }, [detailOpen]);

  return (
    <div
      className="pv-map-wrap"
      ref={wrapRef}
      data-testid="pv-map-view"
      data-owns-escape={detailOpen ? "detail" : undefined}
    >
      <div className="pv-map-scroll" ref={scrollRef}>
        <div className="pv-map-canvas" ref={setCanvasEl}>
          <MapConnectors
            canvasEl={canvasEl}
            promise={promise}
            groups={groups}
            revision={`${promise.id}:${promise.updatedAt}:${promise.parts.length}`}
          />

          <div className="pv-map-promise-col">
            <div className="pv-promise-card" data-pv-promise-card>
              <span className="pv-eyebrow">The promise</span>
              <h1 className="pv-promise-card-title">{promise.title}</h1>
              {promise.detail && <p className="pv-promise-card-detail">{promise.detail}</p>}
              <div className="pv-promise-kpi" data-testid="pv-promise-count">
                <span className="mock-px-kpi pv-kpi-big">{ready} of {total}</span>
                <span className="pv-kpi-sub">parts ready to check</span>
              </div>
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
                          lastTriggerRef.current = part.id;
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
                          <PartThumbnail part={part} size="sm" light={light} workingUnavailable={workingUnavailable} />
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
      </div>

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
}: {
  promise: TimelinePromise;
  light: boolean;
  workingUnavailable?: boolean;
  selectedPartId: string | null;
  onSelectPart: (partId: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const { ready, total } = countReadyParts(promise.parts);
  const useListLabels = donutUsesListLabels(promise.parts.length);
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
  const selectedPart =
    (selectedPartId ? promise.parts.find((p) => p.id === selectedPartId) : null) ??
    promise.parts[0] ??
    null;
  const donutDetailScrollMore = useScrollMore(
    detailRef,
    `${selectedPart?.id ?? ""}:${selectedPart?.pieces.length ?? 0}:${selectedPart?.working.length ?? 0}:${selectedPart?.lastChange?.commit ?? ""}:${openParts.length}:${workingUnavailable}`,
  );

  const spriteSize = promise.parts.length > 24 ? 22 : 40;

  // U4: On phone/narrow stacked layout, tapping a part brings its detail into view.
  const handlePickPart = (partId: string) => {
    onSelectPart(partId);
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
                  const tx =
                    s.labelAlign === "left" ? "0%" : s.labelAlign === "right" ? "-100%" : "-50%";
                  const style: CSSProperties = {
                    left: `${leftPct.toFixed(2)}%`,
                    top: `${topPct.toFixed(2)}%`,
                    transform: `translate(${tx}, -50%)`,
                  };
                  const missing = s.part.ready ? "" : ` — ${missingPiecesText(s.part)}`;
                  const working = !workingUnavailable && s.part.working.length > 0;
                  return (
                    <button
                      key={s.part.id}
                      type="button"
                      className="pv-donut-label"
                      style={style}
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

        <aside className="pv-donut-detail-col" ref={detailRef} aria-label="Selected part">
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
}: {
  promises: readonly TimelinePromise[];
  mode: "map" | "donut";
  onModeChange: (next: TimelinePromiseViewMode) => void;
  projectName: string;
  onAskOverlord: () => void;
  loading: boolean;
  error: string | null;
  workingUnavailable?: boolean;
  gitStatus?: PromiseGitStatus | null;
  updatedAtMs?: number | null;
  onRetry: () => void;
}) {
  const light = useThemeLight();
  const [activePromiseId, setActivePromiseId] = useState<string | null>(() => promises[0]?.id ?? null);
  const activePromise = useMemo(
    () => promises.find((p) => p.id === activePromiseId) ?? promises[0] ?? null,
    [promises, activePromiseId],
  );
  const [selectedPartId, setSelectedPartId] = useState<string | null>(() =>
    defaultSelectedPartId(activePromise),
  );
  const [mapDetailOpen, setMapDetailOpen] = useState(false);

  // Sync active promise when list changes or first loads.
  useEffect(() => {
    if (!promises.length) {
      setActivePromiseId(null);
      setSelectedPartId(null);
      setMapDetailOpen(false);
      return;
    }
    if (!activePromiseId || !promises.some((p) => p.id === activePromiseId)) {
      const next = promises[0];
      setActivePromiseId(next.id);
      setSelectedPartId(defaultSelectedPartId(next));
      setMapDetailOpen(false);
    }
  }, [promises, activePromiseId]);

  // Close the Map drawer when leaving Map so returning from Donut shows an interactive map.
  useEffect(() => {
    if (mode !== "map") setMapDetailOpen(false);
  }, [mode]);

  // Keep selectedPartId valid when activePromise parts update.
  useEffect(() => {
    if (!activePromise) return;
    if (!selectedPartId || !activePromise.parts.some((p) => p.id === selectedPartId)) {
      setSelectedPartId(defaultSelectedPartId(activePromise));
    }
  }, [activePromise, selectedPartId]);

  const handlePickPromise = (id: string) => {
    const next = promises.find((p) => p.id === id);
    if (!next) return;
    setActivePromiseId(next.id);
    setSelectedPartId(defaultSelectedPartId(next));
    setMapDetailOpen(false);
  };

  const others = activePromise ? otherPromisesOf(promises, activePromise.id) : [];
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
  const ownsMapEscape = Boolean(activePromise) && mode === "map" && mapDetailOpen;

  return (
    <section
      className="pv-win mock-win"
      data-testid="promise-view"
      data-mode={mode}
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
          <PromiseViewSwitch mode={mode} onChange={onModeChange} />
        </div>
      </div>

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
                detailOpen={mapDetailOpen}
                onOpenPart={(id) => {
                  if (mapDetailOpen && selectedPartId === id) {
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
}: {
  projectName: string;
  slow: boolean;
  mode: TimelinePromiseViewMode;
  onModeChange: (next: TimelinePromiseViewMode) => void;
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
          <PromiseViewSwitch mode={mode} onChange={onModeChange} />
        </div>
      </div>
      <div className="pv-placeholder-body">
        {slow && <span className="pv-placeholder-text">Loading promises…</span>}
      </div>
    </section>
  );
}
