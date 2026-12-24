// Timeline Promise views: Map and Donut (built from the owner's mock-2-map.png and mock-3-donut.png).
// Pure rendering over the GET /__vibesquad/timeline-promises contract; logic lives in timelinePromiseLogic.ts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  buildDonutSlices,
  countDonePieces,
  countReadyParts,
  defaultSelectedPartId,
  formatPartsCount,
  missingPiecesText,
  otherPromisesOf,
  partAccessibleLabel,
  promiseGroupsWithParts,
  safePartImageUrl,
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
}: {
  part: PromisePart;
  size: "sm" | "lg";
  light: boolean;
}) {
  const src = safePartImageUrl(part.image);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showImg = !!src && failedSrc !== src;
  const working = part.working.length > 0;
  return (
    <span className={`pv-thumb pv-thumb-${size}`} data-missing={!showImg || undefined}>
      {showImg ? (
        <img
          src={src!}
          alt=""
          loading="eager"
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span className="pv-thumb-placeholder" aria-hidden="true">
          <span className="pv-thumb-ph-grid" />
          <span className="pv-thumb-ph-label">{size === "lg" ? part.title : "No preview"}</span>
        </span>
      )}
      {working && size === "lg" && (
        <img
          className="pv-worker-sprite pv-worker-sprite-lg"
          src={workerSpriteSrc(light)}
          alt=""
          width={48}
          height={48}
          data-testid="pv-worker-sprite"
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

export function PromisePartDetail({
  part,
  light,
  onClose,
  headingId,
}: {
  part: PromisePart;
  light: boolean;
  onClose?: () => void;
  headingId?: string;
}) {
  const { done, total } = countDonePieces(part.pieces);
  const stateLabel = part.ready ? "Ready to check" : "Not ready yet";
  const pieceSummary = total > 0 ? `${done} of ${total} pieces done` : null;

  return (
    <div
      className="pv-detail"
      data-ready={part.ready || undefined}
      data-working={part.working.length > 0 || undefined}
      data-testid="pv-detail"
    >
      {onClose && (
        <button
          type="button"
          className="pv-detail-close"
          onClick={onClose}
          aria-label="Close part details"
          data-testid="pv-detail-close"
        >
          ×
        </button>
      )}
      <div className="pv-detail-media" data-ready={part.ready || undefined}>
        <PartThumbnail part={part} size="lg" light={light} />
      </div>
      <h3 className="mock-px pv-detail-title" id={headingId}>
        {part.title}
      </h3>
      <p className="pv-detail-state" data-ready={part.ready || undefined}>
        <span className="pv-state-glyph" aria-hidden="true">{part.ready ? "✓" : "○"}</span>
        <span>{stateLabel}</span>
        {pieceSummary && !part.ready && <span className="pv-detail-ratio"> · {pieceSummary}</span>}
      </p>
      {part.working.length > 0 && (
        <p className="pv-detail-working" data-testid="pv-detail-working">
          <img
            className="pv-worker-sprite pv-worker-sprite-inline"
            src={workerSpriteSrc(light)}
            alt=""
            width={18}
            height={18}
          />
          <span>Working: {part.working.map((w) => w.title).join(", ")}</span>
        </p>
      )}
      {part.pieces.length > 0 ? (
        <ul className="pv-piece-list" aria-label={`Pieces of ${part.title}`}>
          {part.pieces.map((piece) => (
            <li key={piece.id} className="pv-piece-item" data-done={piece.done || undefined}>
              <i className="pv-sq" data-done={piece.done || undefined} aria-hidden="true" />
              <span className="pv-sr-only">{piece.done ? "Done: " : "Open: "}</span>
              <span>{piece.text}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pv-detail-empty">No pieces listed yet.</p>
      )}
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
          left: r.left - rootRect.left + canvas.scrollLeft,
          right: r.right - rootRect.left + canvas.scrollLeft,
          top: r.top - rootRect.top + canvas.scrollTop,
          bottom: r.bottom - rootRect.top + canvas.scrollTop,
          cy: r.top - rootRect.top + canvas.scrollTop + r.height / 2,
        };
      };

      const paths: ConnectorPath[] = [];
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

          for (const part of g.parts) {
            const partEl = canvas.querySelector(`[data-pv-part-card="${CSS.escape(part.id)}"]`);
            if (!partEl) continue;
            const ptBox = rel(partEl);
            const gMidX = Math.round((gBox.right + ptBox.left) / 2);
            const pd = `M ${gBox.right.toFixed(1)} ${gBox.cy.toFixed(1)} H ${gMidX} V ${ptBox.cy.toFixed(1)} H ${ptBox.left.toFixed(1)}`;
            paths.push({ key: `g:${g.id}->${part.id}`, d: pd, ready: part.ready });
          }
        }
      }

      const nextW = Math.ceil(canvas.scrollWidth);
      const nextH = Math.ceil(canvas.scrollHeight);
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
      width={svgState.w || undefined}
      height={svgState.h || undefined}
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
            onClick={() => onPick(p.id)}
          >
            <span className="pv-other-name">{p.title}</span>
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
  selectedPartId,
  detailOpen,
  onOpenPart,
  onCloseDetail,
}: {
  promise: TimelinePromise;
  light: boolean;
  selectedPartId: string | null;
  detailOpen: boolean;
  onOpenPart: (partId: string) => void;
  onCloseDetail: () => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<string | null>(null);
  const groups = useMemo(() => promiseGroupsWithParts(promise), [promise]);
  const { ready, total } = countReadyParts(promise.parts);
  const selectedPart = detailOpen && selectedPartId ? promise.parts.find((p) => p.id === selectedPartId) ?? null : null;

  const handleClose = () => {
    const id = lastTriggerRef.current;
    onCloseDetail();
    if (id) {
      window.requestAnimationFrame(() => {
        wrapRef.current?.querySelector<HTMLButtonElement>(`[data-pv-part-btn="${CSS.escape(id)}"]`)?.focus();
      });
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape" && detailOpen) {
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    }
  };

  return (
    <div
      className="pv-map-wrap"
      ref={wrapRef}
      data-testid="pv-map-view"
      data-owns-escape={detailOpen ? "detail" : undefined}
      onKeyDown={handleKeyDown}
    >
      <div className="pv-map-scroll">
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
                    const working = part.working.length > 0;
                    return (
                      <button
                        key={part.id}
                        type="button"
                        className="pv-part-row"
                        data-pv-part-btn={part.id}
                        data-testid={`pv-map-part-${part.id}`}
                        data-ready={part.ready || undefined}
                        data-working={working || undefined}
                        aria-pressed={isSelected}
                        aria-label={partAccessibleLabel(part)}
                        onClick={() => {
                          lastTriggerRef.current = part.id;
                          onOpenPart(part.id);
                        }}
                      >
                        <span
                          className="pv-part-card"
                          data-pv-part-card={part.id}
                          data-ready={part.ready || undefined}
                          data-selected={isSelected || undefined}
                        >
                          <PartThumbnail part={part} size="sm" light={light} />
                          <span className="pv-part-name">{part.title}</span>
                          {working && (
                            <img
                              className="pv-worker-sprite pv-worker-sprite-sm"
                              src={workerSpriteSrc(light)}
                              alt=""
                              width={28}
                              height={28}
                              data-testid={`pv-map-worker-${part.id}`}
                            />
                          )}
                        </span>
                        <span className="pv-part-meta">
                          <PieceSquares part={part} />
                          <span className="pv-part-status" data-ready={part.ready || undefined}>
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
        <aside
          className="pv-map-drawer"
          role="region"
          aria-labelledby="pv-map-detail-heading"
          data-testid="pv-map-drawer"
        >
          <PromisePartDetail
            part={selectedPart}
            light={light}
            onClose={handleClose}
            headingId="pv-map-detail-heading"
          />
        </aside>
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
  selectedPartId,
  onSelectPart,
}: {
  promise: TimelinePromise;
  light: boolean;
  selectedPartId: string | null;
  onSelectPart: (partId: string) => void;
}) {
  const { ready, total } = countReadyParts(promise.parts);
  const slices = useMemo(
    () =>
      buildDonutSlices(promise.parts, {
        cx: DONUT_CX,
        cy: DONUT_CY,
        rInner: DONUT_R_IN,
        rOuter: DONUT_R_OUT,
        labelRadius: DONUT_LABEL_R,
      }),
    [promise.parts],
  );
  const selectedPart =
    (selectedPartId ? promise.parts.find((p) => p.id === selectedPartId) : null) ??
    promise.parts[0] ??
    null;

  return (
    <div className="pv-donut-wrap" data-testid="pv-donut-view">
      <div className="pv-donut-header">
        <span className="pv-eyebrow">The promise</span>
        <h1 className="pv-donut-title">{promise.title}</h1>
        {promise.detail && <p className="pv-donut-detail">{promise.detail}</p>}
      </div>

      <div className="pv-donut-body">
        <div className="pv-donut-stage">
          <div className="pv-donut-box">
            <svg
              className="pv-donut-svg"
              viewBox={`0 0 ${DONUT_VB_W} ${DONUT_VB_H}`}
              role="presentation"
            >
              {slices.map((s) => {
                const isSelected = selectedPart?.id === s.part.id;
                const working = s.part.working.length > 0;
                return (
                  <g
                    key={s.part.id}
                    className="pv-slice"
                    data-testid={`pv-donut-slice-${s.part.id}`}
                    data-ready={s.part.ready || undefined}
                    data-selected={isSelected || undefined}
                    data-working={working || undefined}
                    onClick={() => onSelectPart(s.part.id)}
                  >
                    <path className="pv-slice-track" d={s.outerPath} />
                    {s.fillPath && <path className="pv-slice-fill" d={s.fillPath} />}
                    <path className="pv-slice-edge" d={s.outerPath} />
                    {working && (
                      <image
                        className="pv-slice-sprite"
                        href={workerSpriteSrc(light)}
                        x={s.spriteX - 20}
                        y={s.spriteY - 22}
                        width={40}
                        height={40}
                        data-testid={`pv-donut-worker-${s.part.id}`}
                      />
                    )}
                  </g>
                );
              })}
            </svg>

            <div className="pv-donut-center" data-testid="pv-donut-center" aria-live="polite">
              <span className="mock-px-kpi pv-kpi-big">{ready} of {total}</span>
              <span className="pv-kpi-sub">parts ready<br />to check</span>
            </div>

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
                return (
                  <button
                    key={s.part.id}
                    type="button"
                    className="pv-donut-label"
                    style={style}
                    data-testid={`pv-donut-label-${s.part.id}`}
                    data-ready={s.part.ready || undefined}
                    data-selected={isSelected || undefined}
                    aria-pressed={isSelected}
                    aria-label={partAccessibleLabel(s.part)}
                    onClick={() => onSelectPart(s.part.id)}
                  >
                    {s.part.title}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <aside className="pv-donut-detail-col" aria-label="Selected part">
          {selectedPart ? (
            <PromisePartDetail part={selectedPart} light={light} />
          ) : (
            <p className="pv-detail-empty">No parts listed for this promise.</p>
          )}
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
  onRetry,
}: {
  promises: readonly TimelinePromise[];
  mode: "map" | "donut";
  onModeChange: (next: TimelinePromiseViewMode) => void;
  projectName: string;
  onAskOverlord: () => void;
  loading: boolean;
  error: string | null;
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

  return (
    <section
      className="pv-win mock-win"
      data-testid="promise-view"
      data-mode={mode}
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
          {countLabel && (
            <span className="pv-count-note" data-testid="pv-promises-count">
              {countLabel}
            </span>
          )}
          <PromiseViewSwitch mode={mode} onChange={onModeChange} />
        </div>
      </div>

      {error && (
        <div className="pv-state-box pv-state-error" role="alert" data-testid="pv-error">
          <p>{error}</p>
          <button type="button" className="mock-t pv-retry-btn" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}

      {!error && loading && !activePromise && (
        <div className="pv-state-box" role="status" data-testid="pv-loading">
          <p>Loading promises…</p>
        </div>
      )}

      {!error && activePromise && (
        <>
          <div className="pv-main">
            {mode === "map" ? (
              <PromiseMapView
                promise={activePromise}
                light={light}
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
                selectedPartId={selectedPartId}
                onSelectPart={(id) => setSelectedPartId(id)}
              />
            )}
          </div>
          <OtherPromisesBar promises={others} onPick={handlePickPromise} />
        </>
      )}
    </section>
  );
}
