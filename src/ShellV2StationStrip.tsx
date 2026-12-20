import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { bustUrl } from "./boringBusts";
import { activeTabId, getPanes, resolveTabKind, subscribePanes } from "./panes";
import type { NeedsYouRow } from "./BoringInbox";
import { ShellV2DirectionQueue, type useDirectionQueue } from "./ShellV2DirectionQueue";
import { ShellV2StationFrame } from "./ShellV2StationFrame";
import { stationTabs } from "./stations/catalog";
import { getStations } from "./stations";
import "./stations/builtins";
import "./shellV2Stations.css";

const readActiveTab = () => activeTabId(getPanes());
const compactQuery = "(max-width: 1399px)";
const readCompact = () => window.matchMedia(compactQuery).matches;
const subscribeCompact = (onChange: () => void) => {
  const query = window.matchMedia(compactQuery);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
};
const readCompactOnServer = () => false;

export function ShellV2StationStrip({ project, owner, direction, directionRequested, onDirectionOpened, openAttention, renderCockpit }: {
  project: { id: string; name: string } | null;
  owner: boolean;
  direction: ReturnType<typeof useDirectionQueue>;
  directionRequested: boolean;
  onDirectionOpened: () => void;
  openAttention: (row: NeedsYouRow) => void;
  renderCockpit?: (controls: ReactNode, station: ReactNode) => ReactNode;
}) {
  const strip = useRef<HTMLElement>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const narrow = useSyncExternalStore(subscribeCompact, readCompact, readCompactOnServer);
  const cockpit = !!renderCockpit;
  const collapsed = cockpit && narrow;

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
  const [selection, setSelection] = useState<{ id: string; routeId: string | null }>();
  if (selection && selection.routeId !== routeId) setSelection(undefined);
  useLayoutEffect(() => {
    if (!directionRequested || !direction.canDecide) return;
    setSelection({ id: "direction", routeId });
    onDirectionOpened();
  }, [directionRequested, direction.canDecide, routeId, onDirectionOpened]);
  const [host, setHost] = useState<Element | null>(null);
  const selected = selection && selection.routeId === routeId ? selection.id : route?.stationId ?? route?.kind;
  const tab = stationTabs.find(item => item.id === selected) ?? stationTabs[0];
  const stations = getStations();
  const station = stations.find(item => item.id === tab.id);
  const open = tab.id !== "try";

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
    if (!open && !collapsed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      if (event.target instanceof Element && event.target.closest(".shell-v2-cockpit-menu[open]")) return;
      const details = disclosure.current;
      if (!details?.open && !open) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (details?.open) {
        details.open = false;
        details.querySelector("summary")?.focus();
      } else {
        setSelection({ id: "try", routeId });
        if (details) details.querySelector("summary")?.focus();
        else focusTab("try");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, routeId, focusTab, collapsed]);

  const controls = <div className="shell-v2-station-scroll">
      <button type="button" className="shell-v2-station-scroll-button" aria-label="Scroll stations left"
        disabled={!edges.left} onClick={() => scrollStations(-1)}>‹</button>
      <nav ref={strip} onScroll={updateEdges} className="shell-v2-station-strip" aria-label="Cockpit stations" data-testid="shell-v2-station-strip"
        onKeyDown={event => {
          const index = stationTabs.findIndex(item => `station-tab-${item.id}` === (event.target as HTMLElement).id);
          if (index < 0) return;
          const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          const count = stationTabs.length;
          const next = step ? (index + step + count) % count : event.key === "Home" ? 0 : event.key === "End" ? count - 1 : -1;
          if (next < 0) return;
          event.preventDefault();
          focusTab(stationTabs[next].id);
        }}>
        {stationTabs.map(item => {
          const next = item.id !== "try" && item.id !== "direction" && !stations.some(entry => entry.id === item.id);
          return <button type="button" key={item.id} id={`station-tab-${item.id}`} aria-pressed={tab.id === item.id}
            aria-label={next ? `${item.label}, Next` : undefined} title={item.forLine}
            onClick={() => {
              setSelection({ id: item.id, routeId });
              const details = disclosure.current;
              if (details) {
                details.open = false;
                details.querySelector("summary")?.focus();
              }
            }}>
            <img src={bustUrl(item.role)} alt="" width={20} height={20} />
            {item.label}
            {item.id === "direction" && direction.count > 0 && <span className="shell-v2-decide-count" aria-label={`${direction.count} open`}>{direction.count}</span>}
            {next && <i aria-hidden="true" />}
          </button>;
        })}
      </nav>
      <button type="button" className="shell-v2-station-scroll-button" aria-label="Scroll stations right"
        disabled={!edges.right} onClick={() => scrollStations(1)}>›</button>
    </div>;
  const stripContent = collapsed ? <details ref={disclosure} className="shell-v2-cockpit-stations" onToggle={updateEdges}>
    <summary>Stations{direction.count > 0 && <span className="shell-v2-decide-count" title={`${direction.count} open in Direction queue`}>{direction.count}</span>}</summary>{controls}
  </details> : controls;
  const panel = tab.id === "direction" ? (
    <section className="shell-v2-station-panel" data-testid="shell-v2-station-panel" aria-labelledby="station-tab-direction">
      <header className="shell-v2-station-header"><strong>Direction queue</strong><span className="shell-v2-station-badge">{project?.name}</span></header>
      <div className="shell-v2-station-body shell-v2-direction-body">
        <ShellV2DirectionQueue key={project?.id} queue={direction} onOpen={openAttention} />
      </div>
    </section>
  ) : open ? <ShellV2StationFrame
    key={JSON.stringify([project?.id, tab.id, routeId])} tab={tab} station={station}
    project={project?.id ?? ""} projectName={project?.name ?? "All projects"} owner={owner}
    screenId={tab.id === route?.kind ? route?.screenId : undefined}
    artifactId={tab.id === route?.kind ? route?.artifactId : undefined} /> : null;

  return renderCockpit ? renderCockpit(stripContent, panel) : <>
    {stripContent}
    {panel && host?.isConnected && createPortal(panel, host)}
  </>;
}
