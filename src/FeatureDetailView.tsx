// Feature detail page (docs/PLAN_FINAL_MOCK_1222.md, Block B3, mock 03-feature).
// Opened via route `feature:<key>` (from Timeline "Open feature" or Decide "The feature").
// Strictly reuses featureDetailLogic + featureTimelineLogic + featureTimelineTiming + featureGroups + SchedulerStatus — no new server fields.
// The plan, "Done when" and Park / Resume come from featurePageActions.ts. Sections without real data (per-line
// passed/checking words, cost split) are omitted.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { buildFeatureDetailModel, FEATURE_STAGES, type FeatureLinkRef, type FeaturePlanPicture } from "./featureDetailLogic.ts";
import { parkControl, useFeaturePlan, useTryBuild, useParkAction, type ParkControl } from "./featurePageActions.ts";
import type { FeatureAgentBadge } from "./featureTimelineTiming.ts";
import { cancelPick, noteOrigin, pickOnTimeline } from "./featurePageBack.ts";
import { useOpenDecisions } from "./BoringDecisionDesk.tsx";
import { openDecideAt } from "./decideLink.ts";
import { formatEtTime } from "./featureTimelineTiming.ts";
import { featureTabId, openAgent } from "./panes.ts";
import { resolveTimelineDecideTarget } from "./ShellV2Timeline.tsx";
import { formatIncompleteProposalsNote, formatProposalsErrorNote, resolveSkippedLaneLabels } from "./proposalsWaiting";
import { usePendingPromises } from "./ShellV2PromiseTrack.tsx";
import { useDeviceRole } from "./userName.ts";
import { SuiteProgressRow } from "./SuiteProgress.tsx";
import { useSuiteProgress } from "./suiteProgressStore.ts";
import { useRunnerLink } from "./WorkingSignal.tsx";
import { liveness } from "./workingSignalLogic.ts";
import { useStationProject } from "./stations/project.ts";
import { skyZonesFor } from "./skyZonesLogic.ts";
import { prefillOverlordChat } from "./prefillOverlordChat.ts";
import { dedupedLoader, listenTabReturn } from "./tabReturn.ts";
import {
  parseSchedulerStatus,
  SCHEDULER_CHANGED_EVENT,
  SCHEDULER_STATUS_PATH,
  type SchedulerStatus,
} from "./shellV2Logic.ts";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame.tsx";
import "./featureDetail.css";

export { buildFeatureDetailModel, FEATURE_STAGES } from "./featureDetailLogic.ts";
export type { FeatureDetailModel, FeaturePlanPicture, FeatureStageId, FeatureStageTone, FeatureTimelineEvent, FeatureWorkerItem, PlanPictureEdge, PlanPictureLegendItem, PlanPicturePiece, PlanPieceBucket, PlanPieceState } from "./featureDetailLogic.ts";

function mascotSrcFor(role: FeatureAgentBadge["role"], light: boolean): string {
  const theme = light ? "light" : "dark";
  if (role === "reviewer") return `/ui/shell-v2/mascot-reviewer-${theme}@2x.png`;
  if (role === "lead") return `/ui/shell-v2/mascot-art-spatial-${theme}@2x.png`;
  if (role === "buddy") return `/ui/shell-v2/mascot-ui-designer-${theme}@2x.png`;
  return `/ui/shell-v2/mascot-implementer-${theme}@2x.png`;
}

function useLightTheme(): boolean {
  const read = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  const [light, setLight] = useState(read);
  useEffect(() => {
    const sync = () => setLight(read());
    sync();
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo?.disconnect();
  }, []);
  return light;
}

type FeatureSchedulerState = { status: SchedulerStatus | null; error: boolean; loadedAt: number | null; loading: boolean };
const NOT_LOADED: FeatureSchedulerState = { status: null, error: false, loadedAt: null, loading: true };

/** Owner-only read: the server refuses other devices, so nothing is requested while `active` is false. */
function useFeatureScheduler(projectId: string, active: boolean) {
  const [state, setState] = useState<FeatureSchedulerState>(NOT_LOADED);
  const loadRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!active) {
      setState(NOT_LOADED);
      return;
    }
    let current = true;
    let revision = 0;
    const load = async () => {
      const at = ++revision;
      try {
        const url = projectId ? `${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(projectId)}` : SCHEDULER_STATUS_PATH;
        const response = await fetch(url, { cache: "no-store" });
        const status = response.ok ? parseSchedulerStatus(await response.json()) : null;
        if (!status) throw new Error("Could not load scheduler status");
        if (current && at === revision) setState({ status, error: false, loadedAt: Date.now(), loading: false });
      } catch {
        if (current && at === revision) setState(prev => ({ ...prev, error: true, loading: false }));
      }
    };
    loadRef.current = () => void load();
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    const onChanged = () => void load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      current = false;
      loadRef.current = null;
      window.clearInterval(timer);
      stopListening();
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [projectId, active]);
  // Retry goes straight to `load`: dedupedLoader drops calls made within a second of the last one.
  const reload = useCallback(() => {
    if (!loadRef.current) return;
    setState(prev => ({ ...prev, loading: true }));
    loadRef.current();
  }, []);
  return { ...state, reload };
}

const EVENTS_SHOWN = 8;
const WORKERS_SHOWN = 4;

/** "A, B and C", each opening its own Feature page. */
function FeatureLinks({ items }: { items: readonly FeatureLinkRef[] }) {
  return <>{items.map((item, i) => (
    <span key={item.key}>
      {i > 0 && (i === items.length - 1 ? " and " : ", ")}
      <button type="button" className="fd-link" onClick={() => openAgent(featureTabId(item.key))}>{item.name}</button>
    </span>
  ))}</>;
}

type MeasuredEdge = { from: number; to: number; d: string; arrow: string; skip: boolean };

function PlanPicture({
  picture,
  selectedKey,
  targetIds,
  onSelectPiece,
}: {
  picture: FeaturePlanPicture;
  selectedKey: string | null;
  targetIds: readonly string[];
  onSelectPiece: (pieceKey: string) => void;
}) {
  const selectedIndex = selectedKey !== null
    ? picture.pieces.find(p => p.key === selectedKey)?.index ?? null
    : null;
  const canvasRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const [svgSize, setSvgSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [measuredEdges, setMeasuredEdges] = useState<MeasuredEdge[]>([]);

  const measureEdges = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !picture.hasLinks) {
      setMeasuredEdges([]);
      setSvgSize({ w: 0, h: 0 });
      return;
    }
    const cRect = canvas.getBoundingClientRect();
    const w = Math.max(0, Math.round(canvas.clientWidth));
    const h = Math.max(0, Math.round(canvas.scrollHeight));
    const rects = new Map<number, { left: number; right: number; top: number; bottom: number; cx: number; cy: number; layer: number }>();
    for (const p of picture.pieces) {
      const el = nodeRefs.current.get(p.index);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      rects.set(p.index, {
        left: r.left - cRect.left,
        right: r.right - cRect.left,
        top: r.top - cRect.top,
        bottom: r.bottom - cRect.top,
        cx: r.left - cRect.left + r.width / 2,
        cy: r.top - cRect.top + r.height / 2,
        layer: p.layer,
      });
    }

    const next: MeasuredEdge[] = [];
    const total = picture.edges.length;
    const outGutterCounts = new Map<number, number>();
    // Spread departure/arrival X coordinates slightly when a node connects to multiple edges so arrowheads never stack.
    const outLists = new Map<number, number[]>();
    const inLists = new Map<number, number[]>();
    picture.edges.forEach((edge, idx) => {
      (outLists.get(edge.from) ?? outLists.set(edge.from, []).get(edge.from)!).push(idx);
      (inLists.get(edge.to) ?? inLists.set(edge.to, []).get(edge.to)!).push(idx);
    });
    const portX = (rect: { left: number; width: number; cx: number }, list: number[] | undefined, idx: number) => {
      const count = list?.length ?? 1;
      if (count <= 1) return Math.round(rect.cx);
      const pos = list!.indexOf(idx);
      const span = Math.min(rect.width - 28, (count - 1) * 18);
      return Math.round(rect.cx - span / 2 + (pos / (count - 1)) * span);
    };
    let skipLane = 0;

    picture.edges.forEach((edge, idx) => {
      const a = rects.get(edge.from);
      const b = rects.get(edge.to);
      if (!a || !b) return;
      const sameRow = Math.abs(a.cy - b.cy) < 12;
      if (sameRow) {
        const goRight = b.cx >= a.cx;
        const x1 = goRight ? a.right : a.left;
        const x2 = goRight ? b.left - 1 : b.right + 1;
        const y = a.cy;
        const dir = goRight ? 1 : -1;
        const d = `M ${x1} ${y} L ${x2} ${y}`;
        const arrow = `${x2},${y} ${x2 - 5 * dir},${y - 3.5} ${x2 - 5 * dir},${y + 3.5}`;
        next.push({ from: edge.from, to: edge.to, d, arrow, skip: false });
        return;
      }

      const goesDown = b.top >= a.bottom - 2;
      const x1 = portX({ left: a.left, width: a.right - a.left, cx: a.cx }, outLists.get(edge.from), idx);
      const y1 = Math.round(goesDown ? a.bottom : a.top);
      const x2 = portX({ left: b.left, width: b.right - b.left, cx: b.cx }, inLists.get(edge.to), idx);
      const y2 = Math.round(goesDown ? b.top - 1 : b.bottom + 1);
      const skip = b.layer - a.layer > 1;
      const isVerticalClear = Math.abs(x1 - x2) < 3 && !skip;

      let d = "";
      if (isVerticalClear) {
        d = `M ${x1} ${y1} L ${x2} ${y2}`;
      } else if (skip) {
        // Route skip-layer edges down the outer side so they never slice behind intermediate cards.
        const useRight = (a.cx + b.cx) / 2 >= w / 2;
        const laneStep = (skipLane++ % 3) * 5;
        const railX = useRight ? Math.max(8, w - 5 - laneStep) : Math.min(w - 8, 5 + laneStep);
        const yOut = goesDown ? y1 + 10 : y1 - 10;
        const yIn = goesDown ? y2 - 10 : y2 + 10;
        d = `M ${x1} ${y1} L ${x1} ${yOut} L ${railX} ${yOut} L ${railX} ${yIn} L ${x2} ${yIn} L ${x2} ${y2}`;
      } else {
        const gIdx = outGutterCounts.get(a.layer) ?? 0;
        outGutterCounts.set(a.layer, gIdx + 1);
        const gap = y2 - y1;
        const offset = total > 1 ? ((gIdx % 3) - 1) * 4 : 0;
        const midY = Math.round(y1 + gap * 0.5 + offset);
        const safeMidY = goesDown
          ? Math.max(y1 + 5, Math.min(y2 - 6, midY))
          : Math.min(y1 - 5, Math.max(y2 + 6, midY));
        d = `M ${x1} ${y1} L ${x1} ${safeMidY} L ${x2} ${safeMidY} L ${x2} ${y2}`;
      }
      const adir = goesDown ? 1 : -1;
      const arrow = `${x2},${y2} ${x2 - 4},${y2 - 5.5 * adir} ${x2 + 4},${y2 - 5.5 * adir}`;
      next.push({ from: edge.from, to: edge.to, d, arrow, skip });
    });

    setSvgSize({ w, h });
    setMeasuredEdges(next);
  }, [picture]);

  useLayoutEffect(() => {
    measureEdges();
    const canvas = canvasRef.current;
    if (!canvas || !picture.hasLinks) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measureEdges);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(canvas);
    window.addEventListener("resize", schedule);
    document.fonts?.ready?.then(schedule).catch(() => {});
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [measureEdges, picture.hasLinks]);

  const hasSkipEdges = picture.edges.some(e => {
    const from = picture.pieces[e.from];
    const to = picture.pieces[e.to];
    return from && to && to.layer - from.layer > 1;
  });

  return (
    <div
      className="fd-plan-picture"
      data-testid="fd-plan-picture"
      data-has-links={picture.hasLinks ? "true" : "false"}
      data-piece-count={picture.pieces.length}
    >
      <div className="fd-plan-legend" aria-label="Piece summary">
        {picture.legend.map(item => (
          <span key={item.state} className="fd-plan-legend-item" data-bucket={item.bucket} data-state={item.state}>
            <span className="fd-plan-legend-sym" aria-hidden="true">{item.symbol}</span>
            <span>{item.count} {item.label}</span>
          </span>
        ))}
        {!picture.hasLinks && <span className="fd-plan-legend-note">In order</span>}
      </div>

      <div className={`fd-plan-well${hasSkipEdges ? " fd-plan-well-gutter" : ""}`}>
        <div ref={canvasRef} className="fd-plan-canvas">
          {picture.hasLinks && svgSize.w > 0 && svgSize.h > 0 && (
            <svg
              className="fd-plan-edges"
              width={svgSize.w}
              height={svgSize.h}
              viewBox={`0 0 ${svgSize.w} ${svgSize.h}`}
              style={{ width: "100%", height: svgSize.h }}
              aria-hidden="true"
              data-testid="fd-plan-edges"
            >
              {measuredEdges.map(edge => {
                const active = selectedIndex !== null && (edge.from === selectedIndex || edge.to === selectedIndex);
                const dim = selectedIndex !== null && !active;
                return (
                  <g
                    key={`${edge.from}->${edge.to}`}
                    className="fd-plan-edge"
                    data-from={edge.from}
                    data-to={edge.to}
                    data-active={active ? "true" : undefined}
                    data-dim={dim ? "true" : undefined}
                    data-skip={edge.skip ? "true" : undefined}
                  >
                    <path d={edge.d} />
                    <polygon points={edge.arrow} />
                  </g>
                );
              })}
            </svg>
          )}

          <div className={`fd-plan-layers${picture.hasLinks ? " fd-plan-layers-linked" : ""}`}>
            {picture.layers.map((layerIds, layerIdx) => (
              <div
                key={layerIdx}
                className={picture.hasLinks ? "fd-plan-layer fd-plan-layer-linked" : "fd-plan-layer fd-plan-layer-flat"}
                data-layer={layerIdx}
              >
                {layerIds.map(idx => {
                  const piece = picture.pieces[idx];
                  const isSelected = selectedKey === piece.key;
                  const targetId = targetIds[piece.index];
                  const afterText = piece.dependsOn.length > 0 ? `After ${piece.dependsOn.map(i => i + 1).join(", ")}` : null;
                  return (
                    <button
                      key={piece.key}
                      ref={el => {
                        if (el) nodeRefs.current.set(piece.index, el);
                        else nodeRefs.current.delete(piece.index);
                      }}
                      type="button"
                      className="fd-plan-node"
                      data-testid={`fd-plan-node-${piece.index}`}
                      data-piece-key={piece.key}
                      data-bucket={piece.bucket}
                      data-state={piece.state}
                      data-selected={isSelected ? "true" : undefined}
                      aria-pressed={isSelected}
                      aria-controls={targetId}
                      title={piece.title}
                      aria-label={`Piece ${piece.index + 1} of ${picture.pieces.length}: ${piece.title}. ${piece.stateLabel}.${afterText ? ` ${afterText}.` : ""} Jump to its line in the plan.`}
                      onClick={() => onSelectPiece(piece.key)}
                    >
                      <span className="fd-plan-node-top">
                        <span className="fd-plan-node-num">{piece.index + 1}</span>
                        <span className="fd-plan-node-state">
                          <span aria-hidden="true">{piece.symbol}</span>
                          <span>{piece.stateLabel}</span>
                        </span>
                      </span>
                      <span className="fd-plan-node-title">{piece.title}</span>
                      {afterText && <span className="fd-plan-node-after">{afterText}</span>}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function FeatureDetailView({
  project,
  projectName,
  featureKey,
  onBack,
  onOpenTry,
  onOpenAgent,
}: {
  project: string;
  projectName: string;
  featureKey: string;
  onBack: () => void;
  onOpenTry?: () => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const inMockFrame = useStationMockFrame();
  const view = useStationProject(project);
  // "owner" until the first health answer, so a phone or read-only device can switch away from it later.
  const owner = useDeviceRole() === "owner";
  const scheduler = useFeatureScheduler(project, owner);
  const pending = usePendingPromises(owner && project ? [project] : []);
  const suiteProgress = useSuiteProgress({ enabled: owner && !!project, projectId: project });
  const link = useRunnerLink();
  const light = useLightTheme();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const gate = liveness(link, !!scheduler.status && !scheduler.error);
  const overlord = skyZonesFor(view).overlord.member?.agent;

  const model = useMemo(
    () => buildFeatureDetailModel({
      featureKey,
      projectId: project,
      status: scheduler.status,
      pending: pending.rows,
      view,
      now,
      live: gate.known,
      suiteProgressItems: suiteProgress.items,
      suiteProgressLive: suiteProgress.live,
    }),
    [featureKey, project, scheduler.status, pending.rows, view, now, gate.known, suiteProgress.items, suiteProgress.live],
  );

  const planState = useFeaturePlan(project, model.proposalId, model.proposalRevision);
  const sameText = (a: string, b: string) => a.trim().toLowerCase().replace(/[.!?]+$/, "") === b.trim().toLowerCase().replace(/[.!?]+$/, "");
  const recordedPlan = (planState.plan?.plan ?? []).filter(line => !sameText(line, model.title));
  const planLines = recordedPlan.length ? recordedPlan : model.planText ? [model.planText] : [];
  const doneWhen = planState.plan?.doneWhen ?? [];
  const planPicture = model.planPicture;
  const hasPlanPicture = planPicture.pieces.length >= 2;
  const [selectedPiece, setSelectedPiece] = useState<{ featureKey: string; pieceKey: string } | null>(null);
  const activePiece = hasPlanPicture && selectedPiece?.featureKey === featureKey
    ? planPicture.pieces.find(p => p.key === selectedPiece.pieceKey) ?? null
    : null;
  const activePieceKey = activePiece?.key ?? null;

  useEffect(() => {
    if (!selectedPiece) return;
    if (
      selectedPiece.featureKey !== featureKey
      || !hasPlanPicture
      || !planPicture.pieces.some(p => p.key === selectedPiece.pieceKey)
    ) {
      setSelectedPiece(null);
    }
  }, [selectedPiece, featureKey, hasPlanPicture, planPicture.pieces]);

  // Keep intro lines that don't duplicate a piece title; list every piece below in order with no gaps.
  const planLineMap = useMemo(() => {
    const introLines = recordedPlan.length > 0
      ? recordedPlan.filter(line => !planPicture.pieces.some(p => sameText(line, p.title)))
      : (model.planText && !planPicture.pieces.some(p => sameText(p.title, model.planText!)) ? [model.planText] : []);
    const targetIds = planPicture.pieces.map(piece => `fd-plan-line-${piece.index}`);
    return { introLines, targetIds };
  }, [recordedPlan, model.planText, planPicture.pieces]);

  const jumpToPiece = useCallback((pieceKey: string) => {
    const piece = planPicture.pieces.find(p => p.key === pieceKey);
    if (!piece) {
      setSelectedPiece(null);
      return;
    }
    setSelectedPiece({ featureKey, pieceKey: piece.key });
    const targetId = planLineMap.targetIds[piece.index];
    if (!targetId) return;
    const el = document.getElementById(targetId);
    if (!el) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    el.focus({ preventScroll: true });
  }, [featureKey, planPicture.pieces, planLineMap.targetIds]);

  const control = useMemo(
    () => (scheduler.error ? null : parkControl(scheduler.status, project, model.workIds)),
    [scheduler.error, scheduler.status, project, model.workIds],
  );
  const park = useParkAction(project, model.workIds, featureKey);
  // The feature whose failed load was retried: a second failure must read differently, or Retry looks dead.
  const [retried, setRetried] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ key: string; control: ParkControl } | null>(null);
  // The question goes away by itself when the feature or its state changes under it.
  const asking = asked && asked.key === featureKey && control?.action === asked.control.action ? asked.control : null;
  const parkBtnRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) confirmRef.current?.focus(); }, [asking]);
  const closeAsk = () => { setAsked(null); parkBtnRef.current?.focus(); };
  const parkWord = control?.action === "resume" ? "Resume" : "Park";

  const openDecisions = useOpenDecisions();
  const tryBuild = useTryBuild(project, owner && model.canTryEarly);
  // "Try it early" with nothing built opens an empty page, so it is shown switched off instead. "Ready to try" always keeps its button.
  const showTry = model.canTryEarly && !!onOpenTry && (tryBuild.build !== null || !tryBuild.known || model.stageId === "try-it");

  // Several lists can be opened in full; each choice belongs to the feature on screen.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const isOpen = (list: string) => opened.has(`${featureKey}|${list}`);
  const toggleList = (list: string) => setOpened(prev => {
    const next = new Set(prev);
    if (!next.delete(`${featureKey}|${list}`)) next.add(`${featureKey}|${list}`);
    return next;
  });
  const moreButton = (list: string, total: number, shown: number) => total > shown && (
    <button type="button" className="mock-t fd-more" data-testid={`fd-more-${list}`} aria-expanded={isOpen(list)} onClick={() => toggleList(list)}>
      {isOpen(list) ? "Show fewer" : `Show all ${total}`}
    </button>
  );

  // Read during the first draw for this feature: the app writes the page's own address right after it.
  const origin = useMemo(() => noteOrigin(featureKey), [featureKey]);
  const goBack = () => { if (origin) window.history.back(); else onBack(); };
  const backLabel = origin?.label ?? "Timeline";
  const backText = backLabel === "Back" ? "Go back" : `Back to ${backLabel}`;
  useEffect(() => {
    cancelPick();
    return () => pickOnTimeline(featureKey);
  }, [featureKey]);
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
      const at = document.activeElement;
      // Only while the keyboard is on this page or nowhere: Esc in the chat, a menu or a dialog is theirs.
      if (at && at !== document.body && !at.closest('[data-testid="feature-detail"], [data-testid="feature-detail-frame"]')) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], details.shell-v2-cockpit-menu[open]')) return;
      e.preventDefault();
      goBackRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const openDecide = () => {
    const target = model.holdUp?.decide;
    openDecideAt(target ? resolveTimelineDecideTarget(target, {
      project, openDecisions, pending: pending.rows, work: scheduler.status?.work ?? [], view: view ?? undefined, now,
    }) : undefined);
  };
  const askWhatHappened = () => {
    if (overlord) prefillOverlordChat(overlord.id, `What happened with "${model.title}"? ${model.subtitle}`.trim());
  };

  const askOverlord = () => {
    if (!overlord) return;
    prefillOverlordChat(overlord.id, model.askContext);
  };

  const planSection = (planLines.length > 0 || hasPlanPicture) ? (
    <section key="plan" className="fd-section" aria-labelledby="fd-sec-plan" data-testid="fd-plan">
      <div className="fd-sec-head">
        <h2 id="fd-sec-plan" className="mock-px">The plan</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      {hasPlanPicture ? (
        <>
          {planLineMap.introLines.map((line, i) => (
            <p key={i} className="fd-prose fd-plan-intro">{line}</p>
          ))}
          <PlanPicture
            picture={planPicture}
            selectedKey={activePieceKey}
            targetIds={planLineMap.targetIds}
            onSelectPiece={jumpToPiece}
          />
          <ol className="fd-plan-lines" data-testid="fd-plan-lines">
            {planPicture.pieces.map(piece => {
              const highlighted = activePieceKey === piece.key;
              return (
                <li
                  key={piece.key}
                  id={`fd-plan-line-${piece.index}`}
                  className="fd-plan-line"
                  data-testid={`fd-plan-line-${piece.index}`}
                  data-piece-key={piece.key}
                  data-bucket={piece.bucket}
                  data-highlighted={highlighted ? "true" : undefined}
                  tabIndex={-1}
                >
                  <span className="fd-plan-line-num">{piece.index + 1}.</span>
                  <span className="fd-plan-line-body">
                    <span className="fd-plan-line-title">{piece.title}</span>
                    <span className="fd-plan-line-state">
                      <span aria-hidden="true">{piece.symbol}</span> {piece.stateLabel}
                    </span>
                  </span>
                </li>
              );
            })}
          </ol>
        </>
      ) : (
        <>
          {planLines.map((line, i) => <p key={i} className="fd-prose">{line}</p>)}
          <p className="fd-quiet fd-plan-too-few" data-testid="fd-plan-too-few">
            {planPicture.pieces.length === 1
              ? "Only 1 piece so far, so no picture yet."
              : "No separate pieces recorded to draw yet."}
          </p>
        </>
      )}
    </section>
  ) : planState.error ? (
    <p key="plan" className="fd-quiet" data-testid="fd-plan-error">Couldn't load the plan. It will try again when you come back to this page.</p>
  ) : null;

  const doneSection = doneWhen.length > 0 ? (
    <section key="done" className="fd-section" aria-labelledby="fd-sec-done" data-testid="fd-done-when">
      <div className="fd-sec-head">
        <h2 id="fd-sec-done" className="mock-px">Done when</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-done">
        {doneWhen.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
    </section>
  ) : null;

  const onItSection = model.workers.length > 0 ? (
    <section key="on-it" className="fd-section" aria-labelledby="fd-sec-onit" data-testid="fd-on-it">
      <div className="fd-sec-head">
        <h2 id="fd-sec-onit" className="mock-px">{model.workers.every(w => w.frozen) ? "Who was on it" : "On it now"}</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-workers">
        {(isOpen("workers") ? model.workers : model.workers.slice(0, WORKERS_SHOWN)).map(w => (
          <li key={w.id} className="fd-worker">
            <img
              className="fd-mascot"
              data-frozen={w.frozen || undefined}
              src={mascotSrcFor(w.role, light)}
              alt=""
              width={64}
              height={64}
            />
            <div className="fd-worker-meta">
              {onOpenAgent ? (
                <button type="button" className="fd-worker-name" onClick={() => onOpenAgent(w.id)}>
                  {w.label}
                </button>
              ) : (
                <strong className="fd-worker-name">{w.label}</strong>
              )}
              <span className="fd-worker-activity">{w.activity}</span>
            </div>
          </li>
        ))}
      </ul>
      {moreButton("workers", model.workers.length, WORKERS_SHOWN)}
    </section>
  ) : null;

  const madeSection = model.outputs.length > 0 ? (
    <section key="made" className="fd-section" aria-labelledby="fd-sec-made" data-testid="fd-made">
      <div className="fd-sec-head">
        <h2 id="fd-sec-made" className="mock-px">Made so far</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-made">
        {model.outputs.map((out, i) => (
          <li key={i}>
            <span>{out.text}</span>
            {out.timeLabel && <span className="fd-made-when">{out.timeLabel}</span>}
          </li>
        ))}
      </ul>
    </section>
  ) : null;

  const soFarSection = model.events.length > 0 ? (
    <section key="so-far" className="fd-section" aria-labelledby="fd-sec-sofar" data-testid="fd-so-far">
      <div className="fd-sec-head">
        <h2 id="fd-sec-sofar" className="mock-px">So far</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ol className="fd-events">
        {(isOpen("events") ? model.events : model.events.slice(0, EVENTS_SHOWN)).map((ev, i) => (
          <li key={`${ev.ts}-${i}`} className="fd-event">
            <time dateTime={new Date(ev.ts).toISOString()}>{ev.timeLabel}</time>
            <span>{ev.text}</span>
          </li>
        ))}
      </ol>
      {moreButton("events", model.events.length, EVENTS_SHOWN)}
    </section>
  ) : null;

  const costSection = model.spend ? (
    <section key="cost" className="fd-section" aria-labelledby="fd-sec-cost" data-testid="fd-cost">
      <div className="fd-sec-head">
        <h2 id="fd-sec-cost" className="mock-px">Cost so far</h2>
        <span className="mock-rule" aria-hidden="true" />
        <strong className="fd-cost-val" data-testid="fd-cost-val">
          {model.spend.usdLabel ?? model.spend.tokensLabel}
        </strong>
      </div>
      {model.spend.usdLabel && model.spend.tokensLabel && (
        <p className="fd-cost-note">{model.spend.tokensLabel} tokens</p>
      )}
    </section>
  ) : null;

  const touchesSection = model.touches ? (
    <section key="touches" className="fd-section" aria-labelledby="fd-sec-touches" data-testid="fd-touches">
      <div className="fd-sec-head">
        <h2 id="fd-sec-touches" className="mock-px">What it touches</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <p className="fd-prose fd-touches-text">
        {[
          model.touches.lanes.length > 0 && <span key="part">Part of {model.touches.lanes.join(", ")}.</span>,
          model.waitsFor.length > 0 && <span key="waits">Waits for <FeatureLinks items={model.waitsFor} />.</span>,
          model.holdsUp.length > 0 && <span key="holds"><FeatureLinks items={model.holdsUp} /> {model.holdsUp.length > 1 ? "wait" : "waits"} for this one.</span>,
        ].filter(Boolean).flatMap((part, i) => (i ? [" ", part] : [part]))}
      </p>
    </section>
  ) : null;

  const leftSections: ReactNode[] = [];
  const rightSections: ReactNode[] = [];
  if (planSection || doneSection) {
    if (planSection) leftSections.push(planSection);
    if (doneSection) leftSections.push(doneSection);
    if (madeSection) leftSections.push(madeSection);
    if (onItSection) rightSections.push(onItSection);
    if (soFarSection) rightSections.push(soFarSection);
    if (costSection) rightSections.push(costSection);
    if (touchesSection) rightSections.push(touchesSection);
  } else {
    const rest = [madeSection, onItSection, soFarSection, costSection, touchesSection].filter((s) => s !== null);
    if (rest.length <= 1) {
      leftSections.push(...rest);
    } else if (soFarSection) {
      if (madeSection) leftSections.push(madeSection);
      leftSections.push(soFarSection);
      if (onItSection) rightSections.push(onItSection);
      if (costSection) rightSections.push(costSection);
      if (touchesSection) rightSections.push(touchesSection);
      if (rightSections.length === 3 && touchesSection) {
        leftSections.push(rightSections.pop()!);
      }
    } else {
      const mid = Math.ceil(rest.length / 2);
      leftSections.push(...rest.slice(0, mid));
      rightSections.push(...rest.slice(mid));
    }
  }
  // A planned feature often has nothing recorded yet: say so instead of leaving the page blank under its steps.
  if (leftSections.length + rightSections.length === 0 && !model.holdUp) {
    leftSections.push(<p key="empty" className="fd-prose" data-testid="fd-empty">Nothing recorded for this one yet. Its plan, who is on it and the cost show up here once work starts.</p>);
  }
  const hasLeft = leftSections.length > 0;
  const hasRight = rightSections.length > 0;
  const loading = scheduler.loading && !scheduler.status;
  const rampTitle = model.found ? `Feature: ${model.title}` : `Feature${projectName ? `: ${projectName}` : ""}`;
  useStationFrameTitle(inMockFrame ? rampTitle : null);

  const subbar = (
      <div className="fd-subbar">
        <div className="fd-subbar-left">
          <button
            type="button"
            className="mock-t"
            data-testid="fd-back"
            title={backText}
            onClick={goBack}
          >
            ◀ {backLabel}
          </button>
          <button
            type="button"
            className="mock-t"
            data-testid="fd-ask-overlord"
            disabled={!overlord}
            title={overlord ? "Starts a message about this feature in the chat. You send it." : "Start Overlord to ask in chat"}
            onClick={askOverlord}
          >
            Ask Overlord
          </button>
          {model.found && control && (
            <button
              ref={parkBtnRef}
              type="button"
              className="mock-t"
              data-testid="fd-park"
              aria-disabled={park.busy || undefined}
              aria-expanded={!!asking}
              title={control.action === "resume" ? "Let work start on this again" : "Put this on hold and stop the agents on it"}
              onClick={() => { if (!park.busy) setAsked(asking ? null : { key: featureKey, control }); }}
            >
              {park.busy ? "Working…" : parkWord}
            </button>
          )}
        </div>
        {model.found && model.waveNumber !== null && (
          <span className="fd-wave" data-testid="fd-wave">Wave {model.waveNumber}</span>
        )}
      </div>
  );

  return (
    <section
      className={inMockFrame ? "fd-win" : "fd-win mock-win"}
      data-testid="feature-detail"
      data-feature-key={featureKey}
      aria-label={rampTitle}
    >
      {inMockFrame ? (
        <StationSubbar ownActions>{subbar}</StationSubbar>
      ) : (
        <>
          <div className="mock-ramp fd-ramp">
            <span className="mock-px fd-ramp-title" title={rampTitle}>{rampTitle}</span>
            <div className="mock-win-btns" aria-hidden="true">
              <span className="mock-win-btn-min" />
              <span className="mock-win-btn-max" />
              <span className="mock-win-btn-close" />
            </div>
          </div>
          {subbar}
        </>
      )}

      <div className="fd-body">
        {!owner ? (
          <div className="fd-empty" data-testid="fd-unavailable">
            <p>This feature is unavailable on this device. Only the owner's device can open it.</p>
            <button type="button" className="mock-b2" onClick={goBack}>{backText}</button>
          </div>
        ) : !model.found && scheduler.error && !scheduler.status ? (
          <div className="fd-empty" data-testid="fd-load-error">
            <p role="alert">{retried === featureKey && !scheduler.loading
              ? "Still couldn't load this feature. Check that VibeSquad is running, then try again."
              : "Couldn't load this feature."}</p>
            <button
              type="button"
              className="mock-b2"
              data-testid="fd-retry"
              aria-disabled={scheduler.loading || undefined}
              onClick={() => { if (!scheduler.loading) { setRetried(featureKey); scheduler.reload(); } }}
            >
              {scheduler.loading ? "Loading…" : "Retry"}
            </button>
          </div>
        ) : loading && !model.found ? (
          <div className="fd-empty" data-testid="fd-loading">
            <p>Loading feature…</p>
          </div>
        ) : !model.found && (pending.error || !pending.complete) ? (
          <div
            className="fd-empty"
            data-testid="fd-proposals-incomplete"
            data-last-complete-at={pending.lastCompleteAt === null ? undefined : String(pending.lastCompleteAt)}
          >
            <p role="status">
              {pending.error
                ? formatProposalsErrorNote(pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
                : formatIncompleteProposalsNote(resolveSkippedLaneLabels(pending.skippedLanes, view ? [view] : []), pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })}
            </p>
            <button type="button" className="mock-b2" data-testid="fd-proposals-retry" onClick={pending.refresh}>Retry proposals</button>
            <button type="button" className="mock-b2" onClick={goBack}>{backText}</button>
          </div>
        ) : !model.found ? (
          <div className="fd-empty" data-testid="fd-not-found">
            <p>This feature is no longer in the timeline.</p>
            <button type="button" className="mock-b2" onClick={goBack}>{backText}</button>
          </div>
        ) : (
          <>
            <header className="fd-hero">
              <div className="fd-hero-copy">
                <h1 className="fd-title" data-testid="fd-title">{model.title}</h1>
                <p className="fd-subtitle" data-testid="fd-subtitle">{model.subtitle}</p>
                {model.suiteProgress && (
                  <SuiteProgressRow
                    item={model.suiteProgress.item}
                    lastKnown={!suiteProgress.live}
                    compact
                  />
                )}
                {scheduler.error && (
                  <p className="fd-stale" role="status" data-testid="fd-stale">
                    Couldn't refresh.{scheduler.loadedAt ? ` This is from ${formatEtTime(scheduler.loadedAt)} ET.` : ""}
                    <button type="button" className="fd-link" aria-disabled={scheduler.loading || undefined}
                      onClick={() => { if (!scheduler.loading) scheduler.reload(); }}>{scheduler.loading ? "Checking…" : "Check again"}</button>
                  </p>
                )}
              </div>
              {model.canTryEarly && onOpenTry && !showTry && model.stageTone !== "done" && (
                <button type="button" className="mock-b2 fd-try-btn" data-testid="fd-try-none" disabled>No build to try yet</button>
              )}
              {showTry && (
                <button
                  type="button"
                  className="mock-b1 fd-try-btn"
                  data-testid="fd-try-btn"
                  title={tryBuild.build ? `Opens the newest build: ${tryBuild.build.label}` : undefined}
                  onClick={onOpenTry}
                >
                  {model.tryLabel}
                </button>
              )}
            </header>

            {asking && (
              <div
                className="fd-confirm"
                role="group"
                aria-labelledby="fd-confirm-text"
                data-testid="fd-park-confirm"
                onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); closeAsk(); } }}
              >
                <p id="fd-confirm-text">
                  {asking.action === "park"
                    ? "Park this feature? Any agent working on it is stopped, and nothing runs on it until you resume."
                    : `Resume this feature?${asking.reason ? ` It was put on hold: ${asking.reason}` : " Work can start on it again."}`}
                </p>
                <button
                  ref={confirmRef}
                  type="button"
                  className="mock-b1"
                  data-testid="fd-park-yes"
                  onClick={() => { closeAsk(); void park.run(asking); }}
                >
                  {asking.action === "park" ? "Yes, park it" : "Yes, resume"}
                </button>
                <button type="button" className="mock-b2" data-testid="fd-park-no" onClick={closeAsk}>Cancel</button>
              </div>
            )}
            <p className="fd-park-error" role="alert" data-testid="fd-park-error">{park.error}</p>
            {(pending.error || !pending.complete) && (
              <p className="fd-quiet" role="status" data-testid="feature-proposals-incomplete" data-last-complete-at={pending.lastCompleteAt === null ? undefined : String(pending.lastCompleteAt)}>
                {pending.error
                  ? formatProposalsErrorNote(pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
                  : formatIncompleteProposalsNote(resolveSkippedLaneLabels(pending.skippedLanes, view ? [view] : []), pending.lastCompleteAt, now, { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })}
                {" "}
                <button type="button" className="mock-t" data-testid="fd-proposals-retry" onClick={pending.refresh}>Retry proposals</button>
              </p>
            )}

            <div className="fd-stages" role="group" aria-label="Feature progress" data-testid="fd-stages" data-stage={model.stageId}>
              {FEATURE_STAGES.map((step, i) => {
                const state = i < model.stageIndex ? "done" : i === model.stageIndex ? "current" : "future";
                const tone = state === "current" ? model.stageTone : state === "done" ? "done" : "future";
                return (
                  <div
                    key={step.id}
                    className="fd-stage"
                    data-state={state}
                    data-tone={tone}
                    aria-current={state === "current" ? "step" : undefined}
                  >
                    <span className="fd-stage-bar" aria-hidden="true" />
                    <span className="fd-stage-label">{step.label}</span>
                  </div>
                );
              })}
            </div>

            {model.holdUp && (
              <section className="fd-holdup" data-kind={model.holdUp.kind} aria-labelledby="fd-sec-holdup" data-testid="fd-holdup">
                <div className="fd-holdup-copy">
                  <h2 id="fd-sec-holdup">What's holding it up</h2>
                  <p>
                    {model.holdUp.text}
                    {model.holdUp.kind === "parked" && control?.action === "resume" && control.reason ? ` ${control.reason}` : ""}
                    {model.holdUp.waitsFor.length > 0 && <> Waits for <FeatureLinks items={model.holdUp.waitsFor} />.</>}
                  </p>
                </div>
                {model.holdUp.kind === "you" && (
                  <button type="button" className="mock-b1" data-testid="fd-go-decide" onClick={openDecide}>Go to Decide</button>
                )}
                {model.holdUp.kind === "stopped" && overlord && (
                  <button type="button" className="mock-b1" data-testid="fd-ask-what" onClick={askWhatHappened}>Ask what happened</button>
                )}
                {model.holdUp.kind === "parked" && control?.action === "resume" && !asking && (
                  <button type="button" className="mock-b1" data-testid="fd-holdup-resume" aria-disabled={park.busy || undefined}
                    onClick={() => { if (!park.busy) setAsked({ key: featureKey, control }); }}>Resume</button>
                )}
              </section>
            )}

            {(hasLeft || hasRight) && (
              <div className={`fd-grid${hasLeft && hasRight ? "" : " fd-grid-single"}`} data-testid="fd-grid">
                {hasLeft && (
                  <div className="fd-col-left" data-testid="fd-col-left">
                    {leftSections}
                  </div>
                )}

                {hasRight && (
                  <div className="fd-col-right" data-testid="fd-col-right">
                    {rightSections}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
