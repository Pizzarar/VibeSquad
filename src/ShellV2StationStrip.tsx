import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bustUrl } from "./boringBusts";
import { activeTabId, getPanes, resolveTabKind, subscribePanes } from "./panes";
import { useBoringDecisionView } from "./BoringDecisionDesk";
import { SHOW_DECIDE_EVENT } from "./decideLink";
import { readSkin, SKIN_EVENT } from "./shellV2Logic";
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

const subscribeSkin = (notify: () => void) => {
  window.addEventListener(SKIN_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(SKIN_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
};

const tryStationDescriptor: StationDescriptor = {
  id: "try",
  n: 0,
  label: "Try",
  forLine: "Run the preview and tell Bugs what looks wrong.",
  Body: ({ project }) => <ShellV2TryPanel projectId={project || null} />,
};

const readActiveTab = () => activeTabId(getPanes());
const compactQuery = "(max-width: 1399px)";
const readCompact = () => window.matchMedia(compactQuery).matches;
const subscribeCompact = (onChange: () => void) => {
  const query = window.matchMedia(compactQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const readCompactOnServer = () => false;
const catalogOrder = stationTabs.map(item => item.id);
const stationIconKeys = new Set(["home", "decide", "try", "conference", "search", "projects", "timeline"]);
const stationIconAliases: Record<string, string> = { direction: "decide" };

function StationArt({ item }: { item: StationTab }) {
  const key = stationIconAliases[item.id] ?? item.id;
  if (!stationIconKeys.has(key)) return <img className="shell-v2-station-fallback" src={bustUrl(item.role)} alt="" width={20} height={20} draggable={false} />;
  const base = `/ui/station-icons/${key}`;
  return <span className="shell-v2-station-art" aria-hidden="true">
    {(["dark", "light"] as const).map(theme => {
      const src = `${base}-${theme}-20.png`;
      return <img key={theme} className={`shell-v2-station-icon-${theme}`} src={src}
        srcSet={`${src} 1x, ${base}-${theme}-20@2x.png 2x`} alt="" width={20} height={20} draggable={false} />;
    })}
  </span>;
}

function stationAccent(id: string): CSSProperties {
  let hash = 0;
  for (let index = 0; index < id.length; index += 1) hash = Math.imul(hash, 31) + id.charCodeAt(index) | 0;
  return { "--station-accent": `hsl(${Math.abs(hash) % 360} 82% 58%)` } as CSSProperties;
}

export function ShellV2StationStrip({ project, owner, direction, directionRequested, onDirectionOpened, openAttention, renderCockpit, selectionState, hiddenByDecideState, overview }: {
  project: { id: string; name: string } | null;
  owner: boolean;
  direction: ReturnType<typeof useDirectionQueue>;
  directionRequested: boolean;
  onDirectionOpened: () => void;
  openAttention: (row: NeedsYouRow) => void;
  renderCockpit?: (controls: ReactNode, station: ReactNode, stationId: string) => ReactNode;
  selectionState?: [{ id: string; routeId: string | null } | undefined, (next: { id: string; routeId: string | null } | undefined) => void];
  hiddenByDecideState?: [boolean | undefined, (next: boolean) => void];
  /** Navigate → Project overview is on screen: the station panel stays mounted but hidden until a station button is pressed. */
  overview?: boolean;
}) {
  const strip = useRef<HTMLElement>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const narrow = useSyncExternalStore(subscribeCompact, readCompact, readCompactOnServer);
  const skinOn = useSyncExternalStore(subscribeSkin, readSkin, () => false);
  const cockpit = !!renderCockpit;
  const tryOpensPanel = !cockpit || skinOn;
  const collapsed = cockpit && narrow;
  const defaultStationOrder = cockpit ? cockpitDefaultOrder(catalogOrder) : catalogOrder;
  const [order, setOrder] = useState<string[]>(() => readStationOrder(defaultStationOrder));
  const [reordering, setReordering] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [orderNotice, setOrderNotice] = useState("");
  // Cockpit: the right rail's Needs you is the only place to see or answer asks, so there is no Direction tab or panel.
  const orderedIds = reconcileStationOrder(order, defaultStationOrder).filter(id => !(cockpit && id === "direction"));
  const orderedTabs = orderedIds.map(id => stationTabs.find(item => item.id === id)!).filter(Boolean);
  const groups = cockpit ? splitCockpitOrder(orderedIds) : { primary: orderedIds, more: [] as string[] };
  const tabsOf = (ids: string[]) => ids.map(id => orderedTabs.find(item => item.id === id)!).filter(Boolean);
  const primaryTabs = tabsOf(groups.primary);
  const moreTabs = tabsOf(groups.more);
  const moreRef = useRef<HTMLDetailsElement>(null);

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

  const routeId = useSyncExternalStore(subscribePanes, readActiveTab, () => null);
  const route = resolveTabKind(routeId);
  const decisionView = useBoringDecisionView();
  const internalHidden = useState(decisionView);
  const internalSelection = useState<{ id: string; routeId: string | null } | undefined>();
  const selection = selectionState ? selectionState[0] : internalSelection[0];
  const setSelection = selectionState ? selectionState[1] : internalSelection[1];
  const hiddenByDecide = hiddenByDecideState ? (hiddenByDecideState[0] ?? decisionView) : internalHidden[0];
  const setHiddenByDecide = hiddenByDecideState ? hiddenByDecideState[1] : internalHidden[1];
  if (selection && selection.routeId !== routeId) setSelection(undefined);
  const wasDecision = useRef(decisionView);
  useLayoutEffect(() => {
    const prev = wasDecision.current;
    wasDecision.current = decisionView;
    if (decisionView && !prev) {
      setHiddenByDecide(true);
    } else if (!decisionView && prev) {
      setHiddenByDecide(false);
      if (!cockpit && hiddenByDecide && (resolveTabKind(routeId) || selection)) setSelection(undefined);
    }
  }, [decisionView, routeId, selection, hiddenByDecide, cockpit, setHiddenByDecide, setSelection]);
  useLayoutEffect(() => {
    const onShowDecide = () => setHiddenByDecide(true);
    window.addEventListener(SHOW_DECIDE_EVENT, onShowDecide);
    return () => window.removeEventListener(SHOW_DECIDE_EVENT, onShowDecide);
  }, [setHiddenByDecide]);
  useEffect(() => {
    const onOpenStation = (event: Event) => {
      const stationId = (event as CustomEvent<{ stationId?: unknown }>).detail?.stationId;
      if (typeof stationId !== "string" || !stationId) return;
      setSelection({ id: stationId, routeId });
      setHiddenByDecide(false);
      setOverviewStation(true);
    };
    window.addEventListener(SHELL_OPEN_STATION_EVENT, onOpenStation);
    return () => window.removeEventListener(SHELL_OPEN_STATION_EVENT, onOpenStation);
  }, [routeId, setSelection, setHiddenByDecide]);
  useLayoutEffect(() => {
    if (!directionRequested || !direction.canDecide || cockpit) return;
    setSelection({ id: "direction", routeId });
    setHiddenByDecide(false);
    onDirectionOpened();
  }, [directionRequested, direction.canDecide, routeId, onDirectionOpened, cockpit]);
  const [host, setHost] = useState<Element | null>(null);
  const selected = selection && selection.routeId === routeId ? selection.id : route?.stationId ?? route?.kind;
  const matchedTab = selected ? orderedTabs.find(item => item.id === selected) : undefined;
  const tab = matchedTab ?? stationTabs[0];
  const activeTabIdForUi = matchedTab?.id ?? (tryOpensPanel ? undefined : "try");
  const stations = getStations();
  const station = tab.id === "try" && tryOpensPanel ? tryStationDescriptor : stations.find(item => item.id === tab.id);
  const open = tryOpensPanel ? !!matchedTab : tab.id !== "try";
  const [overviewStation, setOverviewStation] = useState(false);
  if (!overview && overviewStation) setOverviewStation(false);
  const hiddenByOverview = !!overview && !overviewStation;
  const panelHidden = open && (hiddenByDecide || hiddenByOverview) && !cockpit;

  const focusTab = useCallback((id: string) => {
    strip.current?.querySelector<HTMLButtonElement>(`#station-tab-${id}`)?.focus();
  }, []);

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
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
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
      // One Chat fold F15: Esc in a message box with a reply chip ("To: Release") clears the chip first; the next Esc closes the station.
      // Only the message box: Esc on a composer button never reaches the chip, so there it closes the station.
      if (event.target instanceof HTMLTextAreaElement && event.target.closest("#shell-v2-overlord-chat .composer")?.querySelector(".one-chat-armed")) return;
      const details = disclosure.current;
      if (!details?.open && !open) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (details?.open) {
        details.open = false;
        details.querySelector("summary")?.focus();
      } else {
        setSelection(tryOpensPanel ? undefined : { id: "try", routeId });
        if (details) details.querySelector("summary")?.focus();
        else focusTab(tryOpensPanel ? tab.id : "try");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, panelHidden, routeId, focusTab, collapsed, cockpit, tryOpensPanel, tab.id]);

  const commitOrder = (next: string[]) => {
    setOrder(next);
    setOrderNotice(writeStationOrder(next) ? "" : "Station order changed for this session only; browser storage is unavailable.");
  };
  const resetOrder = () => {
    setOrder(reset(defaultStationOrder));
    setOrderNotice(clearStationOrder() ? "" : "Station order reset for this session only; browser storage is unavailable.");
  };

  const renderTab = (item: StationTab, index: number, group: StationTab[], ids: string[]) => {
    const next = item.id !== "try" && item.id !== "direction" && !stations.some(entry => entry.id === item.id);
    return <div key={item.id} className="shell-v2-station-tab" style={stationAccent(item.id)} data-station-id={item.id}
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
      <button type="button" id={`station-tab-${item.id}`} aria-pressed={!panelHidden && activeTabIdForUi === item.id}
        aria-label={next ? `${item.label}, Next` : undefined} title={item.forLine} draggable
        onDragStart={event => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("application/x-vibesquad-station", item.id);
          event.dataTransfer.setData("text/plain", item.id);
          setDraggedId(item.id);
        }}
        onDragEnd={() => { setDraggedId(null); setDropTarget(null); }}
        onClick={() => {
          setSelection({ id: item.id, routeId });
          setHiddenByDecide(false);
          setOverviewStation(true);
          const details = disclosure.current;
          if (moreRef.current) moreRef.current.open = false;
          if (details) {
            details.open = false;
            details.querySelector("summary")?.focus();
          }
        }}>
        <StationArt item={item} />
        {item.label}
        {next && <i aria-hidden="true" />}
      </button>
      {reordering && <span className="shell-v2-station-move">
        <button type="button" aria-label={`Move ${item.label} left`} disabled={index === 0}
          onClick={() => commitOrder(moveWithin(orderedIds, ids, item.id, -1))}>◀</button>
        <button type="button" aria-label={`Move ${item.label} right`} disabled={index === group.length - 1}
          onClick={() => commitOrder(moveWithin(orderedIds, ids, item.id, 1))}>▶</button>
      </span>}
    </div>;
  };
  const moreActive = !panelHidden && !!activeTabIdForUi && moreTabs.some(item => item.id === activeTabIdForUi);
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

  const controls = <div className="shell-v2-station-scroll" data-more={cockpit ? "true" : undefined} onKeyDown={walkStrip}>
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
        {reordering && <button type="button" aria-label="Reset station order" onClick={resetOrder}>Reset</button>}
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
  const panel = open ? <ShellV2StationFrame
    key={JSON.stringify([project?.id, tab.id, routeId])} tab={tab} station={station}
    project={project?.id ?? ""} projectName={project?.name ?? "All projects"} owner={owner} hideTitle={cockpit}
    hidden={panelHidden}
    screenId={tab.id === route?.kind ? route?.screenId : undefined}
    artifactId={tab.id === route?.kind ? route?.artifactId : undefined} /> : null;

  return renderCockpit ? renderCockpit(stripContent, panel, tab.id) : <>
    {stripContent}
    {panel && host?.isConnected && createPortal(panel, host)}
  </>;
}
