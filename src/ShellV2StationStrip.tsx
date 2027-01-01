import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bustUrl } from "./boringBusts";
import { activeTabId, getPanes, openAgent, resolveTabKind, subscribePanes } from "./panes";
import { setStationCoversDecide, useBoringDecisionView } from "./BoringDecisionDesk";
import { SHOW_DECIDE_EVENT } from "./decideLink";
import { useSkin } from "./useSkin";
import { pageQuestionOpen } from "./ResetConfirm";
import type { NeedsYouRow } from "./BoringInbox";
import type { useDirectionQueue } from "./ShellV2DirectionQueue";
import { ShellV2StationFrame } from "./ShellV2StationFrame";
import { ShellV2TryPanel } from "./ShellV2TryMonitor";
import { stationTabs, type StationTab } from "./stations/catalog";
import { getStations } from "./stations";
import type { StationDescriptor } from "./stations/types";
import { clearStationOrder, cockpitDefaultOrder, moveToIndex, moveWithin, splitCockpitOrder, readStationOrder, reconcileStationOrder, reset, writeStationOrder } from "./shellV2StationOrder";
import "./stations/builtins";
import "./shellV2Stations.css";

export const SHELL_OPEN_STATION_EVENT = "vs:shell-open-station";
export function openShellStation(stationId: string) {
  window.dispatchEvent(new CustomEvent(SHELL_OPEN_STATION_EVENT, { detail: { stationId } }));
}

export function initialStationSelection(): { id: string; routeId: string | null } | undefined {
  if (typeof location === "undefined") return undefined;
  const p = new URLSearchParams(location.search);
  if (p.get("view") !== "home") return undefined;
  const urlAgent = p.get("agent");
  const urlRoute = urlAgent ? resolveTabKind(urlAgent) : null;
  if (urlRoute?.kind === "station" && urlRoute.stationId && NO_PROJECT_STATIONS.has(urlRoute.stationId)) return undefined;
  const active = readActiveTab();
  return active && resolveTabKind(active) ? { id: "__closed__", routeId: active } : undefined;
}

const tryStationDescriptor: StationDescriptor = {
  id: "try",
  n: 0,
  label: "Try",
  forLine: "Run the preview and tell Bugs what looks wrong.",
  Body: ({ project }) => <ShellV2TryPanel projectId={project || null} />,
};

const readActiveTab = () => activeTabId(getPanes());
// The tab that Back stepped out of. It stays the active tab (closing it would bring the next one forward, such as a Feature page),
// so BoringAde reads this to leave it out of the URL: otherwise the entry Back landed on names it and a reload reopens it.
let backedOutTab: string | null = null;
const backedOutSubs = new Set<() => void>();
function setBackedOutTab(id: string | null) {
  if (id === backedOutTab) return;
  backedOutTab = id;
  for (const notify of backedOutSubs) notify();
}
const subscribeBackedOut = (notify: () => void) => {
  backedOutSubs.add(notify);
  return () => void backedOutSubs.delete(notify);
};
export const useBackedOutTab = () => useSyncExternalStore(subscribeBackedOut, () => backedOutTab, () => null);
const isLostFocus = (el: Element | null) => !el || el === document.body || el === document.documentElement || !el.isConnected;
const compactQuery = "(max-width: 1399px)";
const readCompact = () => window.matchMedia(compactQuery).matches;
const subscribeCompact = (onChange: () => void) => {
  const query = window.matchMedia(compactQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const readCompactOnServer = () => false;
const catalogOrder = stationTabs.map(item => item.id);
/** Stations that show something without a project (ShellV2StationFrame). */
const NO_PROJECT_STATIONS = new Set(["usage", "gallery"]);
const MOCK_MORE_ORDER = ["release", "inbox", "squad", "playtest", "phone", "dials", "sound"] as const;
const stationIconKeys = new Set(["home", "decide", "try", "conference", "search", "projects", "timeline"]);
const stationIconAliases: Record<string, string> = { direction: "decide" };

export type MockBarChrome = {
  wordmark: ReactNode;
  projectSwitcher: ReactNode;
  rightCluster: ReactNode;
  moreActions: ReactNode;
  closeMoreRef?: MutableRefObject<((opts?: { restoreFocus?: boolean }) => void) | null>;
  onMoreOpen?: () => void;
};

function mockDefaultOrder(stationIds: readonly string[]): string[] {
  const base = cockpitDefaultOrder(stationIds);
  const live = new Set(base);
  const primary = splitCockpitOrder(base).primary;
  const more = [...MOCK_MORE_ORDER.filter(id => live.has(id)), ...base.filter(id => !primary.includes(id) && !(MOCK_MORE_ORDER as readonly string[]).includes(id))];
  return [...primary, ...more];
}

function StationArt({ item, size = 20 }: { item: StationTab; size?: number }) {
  const key = stationIconAliases[item.id] ?? item.id;
  if (!stationIconKeys.has(key)) return <img className="shell-v2-station-fallback" src={bustUrl(item.role)} alt="" width={size} height={size} draggable={false} />;
  const base = `/ui/station-icons/${key}`;
  return <span className="shell-v2-station-art" aria-hidden="true">
    {(["dark", "light"] as const).map(theme => {
      const src = `${base}-${theme}-20.png`;
      return <img key={theme} className={`shell-v2-station-icon-${theme}`} src={src}
        srcSet={`${src} 1x, ${base}-${theme}-20@2x.png 2x`} alt="" width={size} height={size} draggable={false} />;
    })}
  </span>;
}

function stationAccent(id: string): CSSProperties {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = Math.imul(hash, 31) + id.charCodeAt(index) | 0;
  return { "--station-accent": `hsl(${Math.abs(hash) % 360} 82% 58%)` } as CSSProperties;
}

export function applyStationStripPop({
  isMock,
  selectionRef,
  commitSelection,
  setHiddenByDecide,
}: {
  isMock: boolean;
  selectionRef: MutableRefObject<{ id: string; routeId: string | null } | undefined>;
  commitSelection: (next: { id: string; routeId: string | null } | undefined) => void;
  setHiddenByDecide: (next: boolean) => void;
}) {
  const p = new URLSearchParams(location.search);
  const view = p.get("view");
  if (view === "home" || view === "decisions" || view === "return") {
    const urlAgent = p.get("agent");
    const urlRoute = urlAgent ? resolveTabKind(urlAgent) : null;
    if (view === "home" && urlRoute?.kind === "station" && urlRoute.stationId && NO_PROJECT_STATIONS.has(urlRoute.stationId)) {
      const cur = selectionRef.current;
      if (cur?.id === "__closed__") commitSelection(undefined);
      setBackedOutTab(null);
      setHiddenByDecide(false);
      return;
    }
    const active = readActiveTab();
    if (active && resolveTabKind(active)) {
      commitSelection({ id: "__closed__", routeId: active });
      setBackedOutTab(view === "home" ? active : null);
    } else {
      commitSelection(undefined);
      setBackedOutTab(null);
    }
    if (view === "decisions" || view === "return") setHiddenByDecide(true);
    return;
  }
  const urlAgent = p.get("agent");
  if (urlAgent && resolveTabKind(urlAgent)) {
    const cur = selectionRef.current;
    if (cur?.id === "__closed__") commitSelection(undefined);
    setBackedOutTab(null);
    setHiddenByDecide(false);
  } else if ((isMock || p.get("tab") === "inbox" || p.get("tab") === "standup") && !urlAgent && !view) {
    // Back past the station: its tab is still the active one, so close it here or this step would do nothing.
    // Gate on isMock, not timelineInUrl, because Back can pass through a non-cockpit view (?view=decisions/home) first.
    const active = readActiveTab();
    if (active && resolveTabKind(active)) {
      commitSelection({ id: "__closed__", routeId: active });
      setBackedOutTab(active);
    }
    setHiddenByDecide(false);
  }
}

export function ShellV2StationStrip({ project, owner, direction, directionRequested, onDirectionOpened, openAttention, renderCockpit, selectionState, hiddenByDecideState, overview, overviewRequest, navGen = 0, mockBar, onNeedsProject, onStationOpen, onExitOverview }: {
  project: { id: string; name: string } | null;
  owner: boolean;
  direction: ReturnType<typeof useDirectionQueue>;
  directionRequested: boolean;
  onDirectionOpened: () => void;
  openAttention: (row: NeedsYouRow) => void;
  renderCockpit?: (controls: ReactNode, station: ReactNode, stationId: string, stationHidden: boolean) => ReactNode;
  selectionState?: [{ id: string; routeId: string | null } | undefined, (next: { id: string; routeId: string | null } | undefined) => void];
  hiddenByDecideState?: [boolean | undefined, (next: boolean) => void];
  /** Navigate → Project overview is on screen: the station panel stays mounted but hidden until a station button is pressed. */
  overview?: boolean;
  /** Incremented on every explicit Project overview action so it re-shows overview even when overview is already true. */
  overviewRequest?: number;
  /** App's popstate generation: clears transient overview-launched Try in lockstep with BoringShellV2/BoringAde. */
  navGen?: number;
  /** No project is chosen (Home): opens the last used one, for a station that works on a project. */
  onNeedsProject?: () => void;
  /** New look: called when a station is opened so Home/Decide/Return exit and the URL tracks the station. */
  onStationOpen?: (stationId: string) => void;
  /** Called when opening a station directly from Project overview so overview state and breadcrumb exit cleanly (idea-3560). */
  onExitOverview?: (pushesRoute?: boolean) => void;
  /** Final mock skin: renders a single 50px top bar spanning left chrome, station tabs + More, and right cluster. */
  mockBar?: MockBarChrome;
}) {
  const strip = useRef<HTMLElement>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const mockHeaderRef = useRef<HTMLElement>(null);
  const mockSlotRef = useRef<HTMLDivElement>(null);
  const mockMeasureRef = useRef<HTMLDivElement>(null);
  const mockWideMeasureRef = useRef<HTMLDivElement>(null);
  const pendingFocusTabRef = useRef<string | null>(null);
  const focusedDisclosureTargetRef = useRef<{ kind: "summary" | "more" } | { kind: "tab"; id: string } | null>(null);
  const focusedStripTabRef = useRef<string | null>(null);
  const narrow = useSyncExternalStore(subscribeCompact, readCompact, readCompactOnServer);
  const skinOn = useSkin();
  const isMock = !!mockBar;
  const cockpit = !!renderCockpit;
  const collapsed = cockpit && narrow && !isMock;
  const defaultStationOrder = isMock ? mockDefaultOrder(catalogOrder) : cockpit ? cockpitDefaultOrder(catalogOrder) : catalogOrder;
  const [order, setOrder] = useState<string[]>(() => readStationOrder(defaultStationOrder));
  const [reordering, setReordering] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [orderNotice, setOrderNotice] = useState("");
  // Cockpit and final-mock skin: decisions live only in Decide, so there is no Direction tab or panel.
  const orderedIds = reconcileStationOrder(order, defaultStationOrder).filter(id => !((cockpit || isMock) && id === "direction"));
  const orderedTabs = orderedIds.map(id => stationTabs.find(item => item.id === id)!).filter(Boolean);
  const groups = (cockpit || isMock) ? splitCockpitOrder(orderedIds) : { primary: orderedIds, more: [] as string[] };
  const tabsOf = (ids: string[]) => ids.map(id => orderedTabs.find(item => item.id === id)!).filter(Boolean);
  const primaryTabs = tabsOf(groups.primary);
  const moreTabs = tabsOf(groups.more);
  const moreRef = useRef<HTMLDetailsElement>(null);
  const [fitCount, setFitCount] = useState<number>(primaryTabs.length);
  const [wideTabs, setWideTabs] = useState(false);

  if (mockBar?.closeMoreRef) {
    mockBar.closeMoreRef.current = (opts) => {
      const more = moreRef.current;
      if (more?.open) {
        more.open = false;
        if (opts?.restoreFocus !== false) more.querySelector("summary")?.focus();
      }
    };
  }

  // Close the mock More menu on outside click.
  useEffect(() => {
    if (!isMock) return;
    const onPointerDown = (event: PointerEvent) => {
      const more = moreRef.current;
      if (more?.open && !more.contains(event.target as Node)) more.open = false;
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isMock]);

  const routeId = useSyncExternalStore(subscribePanes, readActiveTab, () => null);
  const route = resolveTabKind(routeId);
  const decisionView = useBoringDecisionView();
  const internalHidden = useState(decisionView);
  const internalSelection = useState<{ id: string; routeId: string | null } | undefined>(initialStationSelection);
  const selection = selectionState ? selectionState[0] : internalSelection[0];
  const setSelection = selectionState ? selectionState[1] : internalSelection[1];
  const hiddenByDecide = hiddenByDecideState ? (hiddenByDecideState[0] ?? decisionView) : internalHidden[0];
  const setHiddenByDecide = hiddenByDecideState ? hiddenByDecideState[1] : internalHidden[1];
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const commitSelection = useCallback((next: { id: string; routeId: string | null } | undefined) => {
    selectionRef.current = next;
    setSelection(next);
  }, [setSelection]);
  if (selection && selection.routeId !== routeId) commitSelection(undefined);
  const wasDecision = useRef(decisionView);
  useLayoutEffect(() => {
    const prev = wasDecision.current;
    wasDecision.current = decisionView;
    if (decisionView && !prev) {
      setHiddenByDecide(true);
    } else if (!decisionView && prev) {
      setHiddenByDecide(false);
      if (!cockpit && hiddenByDecide && (resolveTabKind(routeId) || selection)) commitSelection({ id: "__closed__", routeId });
    }
  }, [decisionView, routeId, selection, hiddenByDecide, cockpit, setHiddenByDecide, commitSelection]);
  useLayoutEffect(() => {
    const onShowDecide = () => setHiddenByDecide(true);
    window.addEventListener(SHOW_DECIDE_EVENT, onShowDecide);
    return () => window.removeEventListener(SHOW_DECIDE_EVENT, onShowDecide);
  }, [setHiddenByDecide]);
  // In the new look, every station goes into the URL via the existing pane route so reload, Back/Forward and pasted addresses work.
  const timelineInUrl = isMock && cockpit;
  const [overviewStation, setOverviewStation] = useState(false);
  const [tryPanelFromOverview, setTryPanelFromOverview] = useState(false);
  const tryPanelFromOverviewRef = useRef(tryPanelFromOverview);
  tryPanelFromOverviewRef.current = tryPanelFromOverview;
  // Clear a transient overview-launched plain Try monitor on App's navGen (after consumeOverviewBackPop, before applyStationStripPop).
  const navGen0 = useRef(navGen);
  useLayoutEffect(() => {
    if (!navGen || navGen === navGen0.current) return;
    navGen0.current = navGen;
    if (!tryPanelFromOverviewRef.current) return;
    tryPanelFromOverviewRef.current = false;
    setTryPanelFromOverview(false);
    if (!isMock && selectionRef.current?.id === "try") commitSelection(undefined);
  }, [navGen, isMock, commitSelection]);
  const [seenOverviewRequest, setSeenOverviewRequest] = useState(overviewRequest);
  if (!overview && overviewStation) setOverviewStation(false);
  if (overviewRequest !== seenOverviewRequest) {
    setSeenOverviewRequest(overviewRequest);
    if (overviewStation) setOverviewStation(false);
    if (tryPanelFromOverview) setTryPanelFromOverview(false);
  }
  const hiddenByOverview = !!overview && !overviewStation;
  const activeRouteStation = !selection || selection.routeId !== routeId ? (route?.stationId ?? route?.kind ?? null) : null;
  const showStation = useCallback((stationId: string) => {
    const openProject = !project && !NO_PROJECT_STATIONS.has(stationId) ? onNeedsProject : undefined;
    openProject?.();
    const sameOverviewRoute = hiddenByOverview && !openProject && activeRouteStation === stationId;
    const pushesRoute = Boolean((isMock || (openProject && stationId === "timeline")) && !sameOverviewRoute);
    if (isMock || (openProject && stationId === "timeline")) {
      commitSelection(undefined);
      if (!sameOverviewRoute) openAgent(`station:${stationId}`);
      if (isMock && (project || openProject)) onStationOpen?.(stationId);
    } else {
      commitSelection({ id: stationId, routeId });
    }
    // Keep the plain Try monitor open when Try is launched from overview/inbox/feed with skin off, even as onExitOverview clears overview.
    setTryPanelFromOverview(prev => cockpit && !skinOn && !isMock && stationId === "try" && (hiddenByOverview || prev));
    setHiddenByDecide(false);
    setOverviewStation(true);
    if (hiddenByOverview) onExitOverview?.(pushesRoute);
  }, [isMock, cockpit, skinOn, project, onNeedsProject, onStationOpen, onExitOverview, routeId, activeRouteStation, hiddenByOverview, commitSelection, setHiddenByDecide]);
  useEffect(() => {
    const onOpenStation = (event: Event) => {
      const stationId = (event as CustomEvent<{ stationId?: unknown }>).detail?.stationId;
      if (typeof stationId !== "string" || !stationId) return;
      if (stationId === "__close__") {
        if (routeId && resolveTabKind(routeId)) {
          commitSelection({ id: "__closed__", routeId });
          setBackedOutTab(routeId);
        } else {
          commitSelection(undefined);
        }
        return;
      }
      showStation(stationId);
    };
    window.addEventListener(SHELL_OPEN_STATION_EVENT, onOpenStation);
    return () => window.removeEventListener(SHELL_OPEN_STATION_EVENT, onOpenStation);
  }, [routeId, commitSelection, showStation]);
  // With no selection over it the active tab is on screen again, so the URL names it again.
  useLayoutEffect(() => {
    if (!selection) setBackedOutTab(null);
  }, [selection]);
  useLayoutEffect(() => {
    if (!directionRequested || !direction.canDecide || cockpit) return;
    commitSelection({ id: "direction", routeId });
    setHiddenByDecide(false);
    onDirectionOpened();
  }, [directionRequested, direction.canDecide, routeId, onDirectionOpened, cockpit, commitSelection]);
  const [host, setHost] = useState<Element | null>(null);
  const [dismissedMissingStation, setDismissedMissingStation] = useState<string | null>(null);
  const chosen = selection && selection.routeId === routeId ? selection.id : route?.stationId ?? route?.kind;
  const activeTryPanelFromOverview = tryPanelFromOverview && cockpit && !skinOn && !overview && selection?.id === "try" && selection.routeId === routeId;
  if (tryPanelFromOverview && !activeTryPanelFromOverview) setTryPanelFromOverview(false);
  const tryOpensPanel = !cockpit || skinOn || !!overview || activeTryPanelFromOverview;
  const unknownStationId = isMock && cockpit && route?.kind === "station" && route.stationId && !selection && !orderedTabs.some(item => item.id === route.stationId)
    ? route.stationId
    : null;
  // The new look has no Build page: a project with no page open (or a dead station address) shows Timeline. The selection itself stays closed, so Back and Forward still work.
  const selected = timelineInUrl && (!chosen || chosen === "__closed__" || !!unknownStationId) ? "timeline" : chosen;
  const missingStationNotice = unknownStationId && dismissedMissingStation !== routeId ? (
    <div className="shell-v2-missing-notice" role="status" data-testid="station-missing-notice">
      <span>{`Couldn't find the "${unknownStationId}" page. Showing Timeline instead.`}</span>
      <button type="button" className="mock-t" onClick={() => setDismissedMissingStation(routeId)}>Dismiss</button>
    </div>
  ) : null;
  const matchedTab = selected ? orderedTabs.find(item => item.id === selected) : undefined;
  const tab = matchedTab ?? stationTabs[0];
  // Final mock: a Feature page is opened from the Timeline, so that tab stays lit. Home and Decide are not the cockpit, so it never lights there.
  const featureTabId = isMock && cockpit && route?.kind === "feature" && !selection ? "timeline" : undefined;
  const activeTabIdForUi = matchedTab?.id ?? featureTabId ?? (tryOpensPanel ? undefined : "try");
  const stations = getStations();
  const station = tab.id === "try" && tryOpensPanel ? tryStationDescriptor : stations.find(item => item.id === tab.id);
  const open = tryOpensPanel ? !!matchedTab : tab.id !== "try";
  const panelHidden = open && (hiddenByOverview || (!cockpit && hiddenByDecide));
  // idea-3579: when a station covers the mounted Decide page, tell Decide to release the notice host so AnswerNoticeDock displays notices.
  const coversDecide = !cockpit && decisionView && open && !panelHidden;
  useLayoutEffect(() => {
    setStationCoversDecide(coversDecide);
  }, [coversDecide]);
  useLayoutEffect(() => () => setStationCoversDecide(false), []);

  // Final mock, wide spacing: with room for it, More reads the name of the open station that lives in it.
  const moreStationLabel = isMock && !panelHidden ? moreTabs.find(item => item.id === activeTabIdForUi)?.label : undefined;

  // Measure how many primary tabs fit in the single 50px bar without clipping; the rest move into More.
  // Everything is read from the hidden measuring rows, which never change with the result, so the spacing cannot flip back and forth.
  useLayoutEffect(() => {
    if (!isMock) return;
    const calc = () => {
      const slot = mockSlotRef.current;
      const measure = mockMeasureRef.current;
      const wideMeasure = mockWideMeasureRef.current;
      if (!slot || !measure || !wideMeasure) return;
      const slotWidth = slot.getBoundingClientRect().width;
      const children = [...measure.children].map(el => el.getBoundingClientRect().width);
      const moreWidth = children.pop() || 68;
      const wide = wideMeasure.getBoundingClientRect().width <= slotWidth - 4;
      setWideTabs(wide);
      const available = Math.max(0, slotWidth - moreWidth - 4);
      let used = 0;
      let count = 0;
      for (let i = 0; i < children.length; i += 1) {
        const next = used + children[i] + (i > 0 ? 2 : 0);
        if (next > available) break;
        used = next;
        count += 1;
      }
      setFitCount(wide ? children.length : count);
    };
    calc();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(calc) : null;
    if (ro) {
      if (mockHeaderRef.current) ro.observe(mockHeaderRef.current);
      if (mockSlotRef.current) ro.observe(mockSlotRef.current);
    }
    window.addEventListener("resize", calc);
    void document.fonts?.ready?.then(calc);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", calc);
    };
  }, [isMock, primaryTabs.length, groups.primary.join(","), reordering, activeTabIdForUi, panelHidden, moreStationLabel]);

  const [edges, setEdges] = useState({ left: false, right: false });
  const updateEdges = useCallback(() => {
    const node = strip.current;
    if (!node) return;
    const left = node.scrollLeft > 1;
    const right = node.scrollWidth - node.clientWidth - node.scrollLeft > 1;
    setEdges(current => current.left === left && current.right === right ? current : { left, right });
  }, []);

  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    updateEdges();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateEdges);
      return () => window.removeEventListener("resize", updateEdges);
    }
    const observer = new ResizeObserver(updateEdges);
    observer.observe(node);
    for (const station of node.children) observer.observe(station);
    return () => observer.disconnect();
  }, [updateEdges, collapsed]);

  const scrollStations = (direction: number) => {
    const node = strip.current;
    if (node) node.scrollBy({ left: direction * node.clientWidth });
  };

  const focusTab = useCallback((id: string) => {
    const tabBtn = strip.current?.querySelector<HTMLButtonElement>(`#station-tab-${id}`);
    if (tabBtn && tabBtn.getClientRects().length > 0) {
      tabBtn.focus();
      return true;
    }
    const moreSummary = moreRef.current?.querySelector<HTMLElement>("summary");
    if (moreSummary && moreSummary.getClientRects().length > 0) {
      moreSummary.focus();
      return true;
    }
    const firstVisibleTab = [...(strip.current?.querySelectorAll<HTMLButtonElement>("button[id^='station-tab-']") ?? [])]
      .find(node => node.getClientRects().length > 0);
    if (firstVisibleTab) {
      firstVisibleTab.focus();
      return true;
    }
    return false;
  }, []);

  // Track focus on the narrow Stations disclosure or strip tabs so layout switches never drop focus to body
  // while never stealing focus the user put somewhere else.
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const details = disclosure.current;
      const directSummary = details?.querySelector(":scope > summary") ?? null;
      if (details?.contains(target)) {
        if (target === directSummary) focusedDisclosureTargetRef.current = { kind: "summary" };
        else if (target.matches("button[id^='station-tab-']")) focusedDisclosureTargetRef.current = { kind: "tab", id: target.id.slice("station-tab-".length) };
        else if (target.matches("summary.shell-v2-station-more-summary")) focusedDisclosureTargetRef.current = { kind: "more" };
        else focusedDisclosureTargetRef.current = null;
      } else {
        focusedDisclosureTargetRef.current = null;
      }
      if (pendingFocusTabRef.current && target !== directSummary) {
        pendingFocusTabRef.current = null;
      }
      if (strip.current?.contains(target) && target.matches("button[id^='station-tab-']")) {
        focusedStripTabRef.current = target.id.slice("station-tab-".length);
      } else {
        focusedStripTabRef.current = null;
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      const details = disclosure.current;
      if (target instanceof Element && details?.contains(target)) return;
      focusedDisclosureTargetRef.current = null;
      pendingFocusTabRef.current = null;
      if (!(target instanceof Element && strip.current?.contains(target))) {
        focusedStripTabRef.current = null;
      }
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  const wasCollapsedRef = useRef(collapsed);
  useLayoutEffect(() => {
    const wasCollapsed = wasCollapsedRef.current;
    wasCollapsedRef.current = collapsed;
    if (wasCollapsed && !collapsed) {
      const pending = pendingFocusTabRef.current;
      const prevTarget = focusedDisclosureTargetRef.current;
      pendingFocusTabRef.current = null;
      focusedDisclosureTargetRef.current = null;
      if (isLostFocus(document.activeElement)) {
        if (pending) focusTab(pending);
        else if (prevTarget?.kind === "summary") focusTab(activeTabIdForUi ?? tab.id);
        else if (prevTarget?.kind === "tab") focusTab(prevTarget.id);
        else if (prevTarget?.kind === "more") moreRef.current?.querySelector<HTMLElement>("summary")?.focus();
      }
    }
  }, [collapsed, activeTabIdForUi, tab.id, focusTab]);

  useLayoutEffect(() => {
    if (!open || cockpit) return;
    const app = strip.current?.closest(".boring-app");
    const main = app?.querySelector(":scope > .boring-main");
    if (!app || !main) return;
    const place = () => setHost(main.querySelector(":scope > .shell-v2-workspace") ?? main);
    place();
    const observer = new MutationObserver(place);
    observer.observe(main, { childList: true });
    return () => observer.disconnect();
  }, [open, cockpit]);

  useLayoutEffect(() => {
    if ((!open || panelHidden) && !collapsed && !cockpit) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back") || pageQuestionOpen()) return;
      if (event.target instanceof Element && event.target.closest(".shell-v2-cockpit-menu[open]")) return;
      // A station view with an open inner pane (Timeline feature detail) closes that pane on Esc itself; the next Esc comes here.
      if (event.target instanceof Element && event.target.closest("[data-owns-escape]")) return;
      const more = moreRef.current;
      if (more?.open) {
        event.preventDefault();
        event.stopImmediatePropagation();
        more.open = false;
        more.querySelector("summary")?.focus();
        return;
      }
      const isVisible = (el: HTMLElement) => {
        if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return false;
        if (el.getClientRects().length === 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
      };
      // An open, visible menu (e.g. context menu) takes Esc before closing the station, even when chat Tools is closed.
      if ([...document.querySelectorAll<HTMLElement>('[role="menu"]')].some(isVisible)) return;
      // An open, visible chat Tools panel takes Esc before closing the station, even when focus is outside the chat drawer.
      if ([...document.querySelectorAll<HTMLElement>(".chat-tools-panel")].some(isVisible)) return;
      // One Chat fold F15: Esc in a message box with a reply chip ("To: Release") clears the chip first; the next Esc closes the station.
      // Only the message box: Esc on a composer button never reaches the chip, so there it closes the station.
      if (event.target instanceof HTMLTextAreaElement && event.target.closest("#shell-v2-overlord-chat .composer")?.querySelector(".one-chat-armed")) return;
      const details = disclosure.current;
      if (!details?.open && (!open || panelHidden)) return;
      if (!details?.open && timelineInUrl && selected === "timeline" && !unknownStationId) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (details?.open) {
        details.open = false;
        const targetId = activeTabIdForUi ?? tab.id;
        if (readCompact()) {
          details.querySelector("summary")?.focus();
          focusedDisclosureTargetRef.current = { kind: "summary" };
          pendingFocusTabRef.current = targetId;
        } else {
          pendingFocusTabRef.current = targetId;
        }
      } else {
        const hasUrlStation = !!routeId && !!resolveTabKind(routeId);
        const targetId = tryOpensPanel ? tab.id : "try";
        if (hasUrlStation && tryOpensPanel) {
          commitSelection({ id: "__closed__", routeId });
          setBackedOutTab(routeId);
        } else {
          commitSelection(tryOpensPanel ? undefined : { id: "try", routeId });
        }
        if (details) {
          if (readCompact()) {
            details.querySelector("summary")?.focus();
            focusedDisclosureTargetRef.current = { kind: "summary" };
            pendingFocusTabRef.current = targetId;
          } else {
            pendingFocusTabRef.current = targetId;
          }
        } else {
          pendingFocusTabRef.current = null;
          focusedDisclosureTargetRef.current = null;
          focusTab(targetId);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, panelHidden, routeId, focusTab, collapsed, cockpit, tryOpensPanel, activeTabIdForUi, tab.id, selected, unknownStationId, timelineInUrl, commitSelection]);

  const commitOrder = (next: string[]) => {
    setOrder(next);
    setOrderNotice(writeStationOrder(next) ? "" : "Station order changed for this session only; browser storage is unavailable.");
  };
  const resetOrder = () => {
    setOrder(reset(defaultStationOrder));
    setOrderNotice(clearStationOrder() ? "" : "Station order reset for this session only; browser storage is unavailable.");
  };

  const renderTab = (item: StationTab, index: number, group: StationTab[], ids: string[], inMore = false) => {
    const descriptor = item.id === "try" && tryOpensPanel ? tryStationDescriptor : stations.find(entry => entry.id === item.id);
    const notReady = item.id !== "try" && item.id !== "direction" && !descriptor?.Body;
    const next = isMock ? notReady : item.id !== "try" && item.id !== "direction" && !descriptor;
    const mockNotReadyInMore = isMock && inMore && notReady;
    return <div key={item.id} className="shell-v2-station-tab" style={stationAccent(item.id)} data-station-id={item.id}
      data-not-ready={mockNotReadyInMore ? "true" : undefined}
      data-drop-target={dropTarget === item.id ? "true" : undefined}
      onDragOver={event => {
        if (!draggedId || draggedId === item.id) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropTarget(item.id);
      }}
      onDrop={event => {
        event.preventDefault();
        const source = draggedId ?? event.dataTransfer.getData("application/x-vibesquad-station");
        if (source && source !== item.id) commitOrder(moveToIndex(orderedIds, source, orderedIds.indexOf(item.id)));
        setDraggedId(null);
        setDropTarget(null);
      }}>
      <button type="button" id={`station-tab-${item.id}`} aria-pressed={!hiddenByOverview && !panelHidden && activeTabIdForUi === item.id}
        aria-label={mockNotReadyInMore ? `${item.label} (coming soon) — ${item.forLine}` : next ? (isMock ? `${item.label} (coming soon)` : `${item.label}, Next`) : undefined}
        title={mockNotReadyInMore ? `Coming soon: ${item.forLine}` : item.forLine} draggable={reordering && !mockNotReadyInMore} disabled={mockNotReadyInMore}
        onDragStart={event => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-vibesquad-station", item.id);
          event.dataTransfer.setData("text/plain", item.id);
          setDraggedId(item.id);
        }}
        onDragEnd={() => { setDraggedId(null); setDropTarget(null); }}
        onClick={() => {
          showStation(item.id);
          const details = disclosure.current;
          if (moreRef.current) moreRef.current.open = false;
          if (details) {
            details.open = false;
            details.querySelector("summary")?.focus();
          }
        }}>
        <StationArt item={item} size={isMock ? 16 : 20} />
        {mockNotReadyInMore ? (
          <span className="shell-v2-mock-tab-copy">
            <span className="shell-v2-mock-tab-head">
              <span className="shell-v2-mock-tab-label">{item.label}</span>
              <span className="shell-v2-mock-not-ready">Coming soon</span>
            </span>
            <span className="shell-v2-mock-tab-for">{item.forLine}</span>
          </span>
        ) : (
          <>
            <span>{item.label}</span>
            {next && (isMock && inMore ? <span className="shell-v2-mock-not-ready">Coming soon</span> : <i aria-hidden="true" />)}
          </>
        )}
      </button>
      {reordering && <span className="shell-v2-station-move">
        <button type="button" aria-label={`Move ${item.label} left`} disabled={index === 0}
          onClick={() => commitOrder(moveWithin(orderedIds, ids, item.id, -1))}>◀</button>
        <button type="button" aria-label={`Move ${item.label} right`} disabled={index === group.length - 1}
          onClick={() => commitOrder(moveWithin(orderedIds, ids, item.id, 1))}>▶</button>
      </span>}
    </div>;
  };
  const visiblePrimary = isMock ? primaryTabs.slice(0, fitCount) : primaryTabs;
  const overflowPrimary = isMock ? primaryTabs.slice(fitCount) : [];
  const visiblePrimaryKey = visiblePrimary.map(item => item.id).join(",");
  const prevVisiblePrimaryIdsRef = useRef<string[]>([]);
  useLayoutEffect(() => {
    if (!isMock) {
      prevVisiblePrimaryIdsRef.current = [];
      return;
    }
    const prevIds = prevVisiblePrimaryIdsRef.current;
    const nextIds = visiblePrimaryKey ? visiblePrimaryKey.split(",") : [];
    prevVisiblePrimaryIdsRef.current = nextIds;
    const focusedId = focusedStripTabRef.current;
    if (focusedId && prevIds.includes(focusedId) && !nextIds.includes(focusedId)) {
      focusedStripTabRef.current = null;
      if (isLostFocus(document.activeElement)) {
        focusTab(focusedId);
      }
    }
  }, [isMock, visiblePrimaryKey, focusTab]);
  const moreActive = !hiddenByOverview && !panelHidden && !!activeTabIdForUi && (moreTabs.some(item => item.id === activeTabIdForUi) || overflowPrimary.some(item => item.id === activeTabIdForUi));
  // Arrow keys walk every visible station button plus the More summary, in DOM order.
  const walkStrip = (event: ReactKeyboardEvent<HTMLElement>) => {
    const root = event.currentTarget.closest<HTMLElement>(".shell-v2-station-scroll");
    const target = event.target as HTMLElement;
    if (!root || !target.matches("button[id^='station-tab-'], summary.shell-v2-station-more-summary")) return;
    const stops = [...root.querySelectorAll<HTMLElement>(".shell-v2-station-strip button[id^='station-tab-'], summary.shell-v2-station-more-summary, .shell-v2-station-more-menu button[id^='station-tab-']")]
      .filter(node => node.getClientRects().length > 0);
    const index = stops.indexOf(target);
    if (index < 0) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const count = stops.length;
    const next = step ? (index + step + count) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    stops[next].focus();
  };

  const measureTabs = isMock && primaryTabs.map(item => (
    <span key={item.id} className="shell-v2-mock-measure-tab" data-active={(!panelHidden && activeTabIdForUi === item.id) || undefined}>
      <StationArt item={item} size={16} />
      <span>{item.label}</span>
      {reordering && <span className="shell-v2-mock-measure-move" />}
    </span>
  ));
  const controls = isMock ? (
    <header ref={mockHeaderRef} className="shell-v2-frame shell-v2-mock-topbar" data-testid="shell-v2-frame" aria-label="Shell v2">
      <div className="shell-v2-mock-left">
        {mockBar.wordmark}
        {mockBar.projectSwitcher}
      </div>
      <div ref={mockSlotRef} className="shell-v2-mock-tabs-slot" data-wide={wideTabs || undefined} onKeyDown={walkStrip}>
        <nav ref={strip} className="shell-v2-station-strip shell-v2-mock-strip" aria-label="Cockpit stations" data-testid="shell-v2-station-strip">
          {visiblePrimary.map((item, index) => renderTab(item, index, primaryTabs, groups.primary))}
        </nav>
        <details ref={moreRef} className="shell-v2-station-more shell-v2-mock-more" data-active={moreActive || undefined}
          onToggle={event => {
            if (event.currentTarget.open) mockBar.onMoreOpen?.();
          }}
          onKeyDown={event => {
            if (event.key !== "Escape" || event.defaultPrevented || !event.currentTarget.open) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }}>
          <summary className="shell-v2-station-more-summary shell-v2-mock-more-summary" aria-label={wideTabs && moreStationLabel ? `${moreStationLabel}, more stations` : "More stations"} data-testid="shell-v2-mock-more-trigger"
            onClick={event => {
              const details = event.currentTarget.closest("details");
              if (details && !details.open) mockBar.onMoreOpen?.();
            }}>{wideTabs && moreStationLabel ? moreStationLabel : "More"} ▾</summary>
          <div className="shell-v2-station-more-menu shell-v2-mock-more-menu" role="group" aria-label="More stations" data-testid="shell-v2-mock-more-menu">
            {overflowPrimary.length > 0 && <div className="shell-v2-mock-more-group" data-testid="shell-v2-mock-overflow-tabs">
              {overflowPrimary.map((item, index) => renderTab(item, fitCount + index, primaryTabs, groups.primary, true))}
            </div>}
            <div className="shell-v2-mock-more-group" data-testid="shell-v2-mock-secondary-tabs">
              {moreTabs.map((item, index) => renderTab(item, index, moreTabs, groups.more, true))}
            </div>
            <div className="shell-v2-mock-more-divider" role="separator" />
            <div className="shell-v2-mock-more-actions">
              {mockBar.moreActions}
              <button type="button" className="shell-v2-mock-more-action shell-v2-station-reorder" aria-pressed={reordering}
                data-testid="shell-v2-mock-reorder-btn"
                onClick={() => setReordering(value => !value)}>
                <span>{reordering ? "Done reordering" : "Reorder tabs"}</span>
              </button>
              {reordering && <button type="button" className="shell-v2-mock-more-action" aria-label="Reset tab order" onClick={resetOrder}>Reset tab order</button>}
            </div>
            <span className="shell-v2-sr-only" role="status">{orderNotice}</span>
          </div>
        </details>
        <div ref={mockMeasureRef} className="shell-v2-mock-measure" aria-hidden="true">
          {measureTabs}
          <span className="shell-v2-mock-measure-more">More ▾</span>
        </div>
        <div ref={mockWideMeasureRef} className="shell-v2-mock-measure" data-wide="true" aria-hidden="true">
          {measureTabs}
          <span className="shell-v2-mock-measure-more">{moreStationLabel ?? "More"} ▾</span>
        </div>
      </div>
      <div className="shell-v2-mock-right">
        {mockBar.rightCluster}
      </div>
    </header>
  ) : <div className="shell-v2-station-scroll" data-more={cockpit ? "true" : undefined} onKeyDown={walkStrip}>
      <button type="button" className="shell-v2-station-scroll-button" aria-label="Scroll stations left"
        disabled={!edges.left} onClick={() => scrollStations(-1)}>‹</button>
      <nav ref={strip} onScroll={updateEdges} className="shell-v2-station-strip" aria-label="Cockpit stations" data-testid="shell-v2-station-strip">
        {primaryTabs.map((item, index) => renderTab(item, index, primaryTabs, groups.primary))}
      </nav>
      {cockpit && <details ref={moreRef} className="shell-v2-station-more" data-active={moreActive || undefined}>
        <summary className="shell-v2-station-more-summary" aria-label="More stations">More ▾</summary>
        <div className="shell-v2-station-more-menu" role="group" aria-label="More stations">
          {moreTabs.map((item, index) => renderTab(item, index, moreTabs, groups.more))}
        </div>
      </details>}
      <button type="button" className="shell-v2-station-scroll-button" aria-label="Scroll stations right"
        disabled={!edges.right} onClick={() => scrollStations(1)}>›</button>
      <div className="shell-v2-station-order-actions" role="group" aria-label="Station order">
        {reordering && <button type="button" aria-label="Reset tab order" onClick={resetOrder}>Reset</button>}
        <button type="button" className="shell-v2-station-reorder" aria-pressed={reordering}
          aria-label={reordering ? "Done" : "Reorder"} title={reordering ? "Done" : "Reorder"}
          onClick={() => setReordering(value => !value)}>
          <span className="shell-v2-station-reorder-label">{reordering ? "Done" : "Reorder"}</span>
          <span className="shell-v2-station-reorder-icon" aria-hidden="true">{reordering ? "✓" : "↔"}</span>
        </button>
        <span className="shell-v2-sr-only" role="status">{orderNotice}</span>
      </div>
    </div>;
  const stripContent = collapsed ? <details ref={disclosure} className="shell-v2-cockpit-stations" onToggle={updateEdges}>
    <summary>Stations</summary>{controls}
  </details> : controls;
  const panel = open ? (tab.id === "try" && tryOpensPanel && !project?.id ? (
    <section key={`try-no-project:${routeId}`} className="shell-v2-station-panel" data-testid="shell-v2-station-panel" hidden={panelHidden || undefined} aria-labelledby="station-tab-try">
      <ShellV2TryPanel projectId={null} />
    </section>
  ) : <ShellV2StationFrame
    key={JSON.stringify([project?.id, tab.id, tab.id === "wireframe" ? "" : routeId])} tab={tab} station={station}
    project={project?.id ?? ""} projectName={project?.name ?? "All projects"} owner={owner} hideTitle={cockpit}
    hidden={panelHidden}
    notice={missingStationNotice}
    screenId={tab.id === route?.kind ? route?.screenId : undefined}
    artifactId={tab.id === route?.kind ? route?.artifactId : undefined} />) : null;

  return renderCockpit ? renderCockpit(stripContent, panel, tab.id, panelHidden || hiddenByOverview) : <>
    {stripContent}
    {panel && host?.isConnected && createPortal(panel, host)}
  </>;
}
