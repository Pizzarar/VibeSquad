import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { bustUrl } from "./boringBusts";
import { activeTabId, getPanes, resolveTabKind, subscribePanes } from "./panes";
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

export function ShellV2StationStrip({ project, owner, compact = false }: {
  project: { id: string; name: string } | null;
  owner: boolean;
  compact?: boolean;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLSpanElement>(null);
  const disclosure = useRef<HTMLDetailsElement>(null);
  const [footerHost, setFooterHost] = useState<Element | null>(null);
  const narrow = useSyncExternalStore(subscribeCompact, readCompact, readCompactOnServer);
  const collapsed = compact && (!footerHost || narrow);

  useLayoutEffect(() => {
    setFooterHost(compact && project ? anchor.current?.closest(".boring-app[data-cockpit]") ?? null : null);
  }, [compact, project?.id]);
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
  }, [updateEdges, collapsed, footerHost]);

  const scrollStations = (direction: number) => {
    const node = strip.current;
    if (node) node.scrollBy({ left: direction * node.clientWidth });
  };

  const routeId = useSyncExternalStore(subscribePanes, readActiveTab, () => null);
  const route = resolveTabKind(routeId);
  const [selection, setSelection] = useState<{ id: string; routeId: string | null }>();
  if (selection && selection.routeId !== routeId) setSelection(undefined);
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
    if (!open) return;
    const app = strip.current?.closest(".boring-app");
    const main = app?.querySelector(":scope > .boring-main");
    if (!app || !main) return;
    const place = () => setHost(main.querySelector(".shell-v2-cockpit-center, :scope > .shell-v2-workspace") ?? main);
    place();
    const observer = new MutationObserver(place);
    observer.observe(main, { childList: true });
    return () => observer.disconnect();
  }, [open, collapsed, footerHost]);

  useLayoutEffect(() => {
    if (!open && !collapsed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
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
      <div ref={strip} onScroll={updateEdges} className="shell-v2-station-strip" role="group" aria-label="Cockpit stations" data-testid="shell-v2-station-strip"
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
          const next = item.id !== "try" && !stations.some(entry => entry.id === item.id);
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
            {next && <i aria-hidden="true" />}
          </button>;
        })}
      </div>
      <button type="button" className="shell-v2-station-scroll-button" aria-label="Scroll stations right"
        disabled={!edges.right} onClick={() => scrollStations(1)}>›</button>
    </div>;
  const stripContent = collapsed ? <details ref={disclosure} className="shell-v2-cockpit-stations" onToggle={updateEdges}>
    <summary>Stations</summary>{controls}
  </details> : controls;
  return <>
    {compact && <span ref={anchor} hidden />}
    {footerHost ? createPortal(<div className="shell-v2-station-footer">{stripContent}</div>, footerHost) : stripContent}
    {open && host?.isConnected && createPortal(
      <ShellV2StationFrame key={JSON.stringify([project?.id, tab.id, routeId])} tab={tab} station={station}
        project={project?.id ?? ""} projectName={project?.name ?? "All projects"} owner={owner}
        screenId={tab.id === route?.kind ? route?.screenId : undefined}
        artifactId={tab.id === route?.kind ? route?.artifactId : undefined} />,
      host,
    )}
  </>;
}
