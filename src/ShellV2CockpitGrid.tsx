import { useEffect, useRef, useState, type ReactNode } from "react";
import { ShellV2ChatSplitter } from "./ShellV2ChatSplitter";
import {
  BuildStationIcon,
  ShellV2BuildTimelineStrip,
  useBuildPageModel,
  type BuildPageModel,
} from "./ShellV2BuildTimelineStrip";
import type { ProposedSlot, SchedulerStatus, SchedulerWork } from "./shellV2Logic";
import "./shellV2CockpitGrid.css";

type CockpitCenterProps = {
  projectId: string;
  owner: boolean;
  status: SchedulerStatus | null;
  work: SchedulerWork | null;
  selectedLaneId?: string | null;
  lanes: readonly { id: string; name: string }[];
  onOpenLane: (projectId: string, laneId: string) => void;
  proposal?: ProposedSlot;
  onRefresh: () => void;
};

function openDirectionQueue() {
  const tab = document.getElementById("station-tab-direction");
  if (tab instanceof HTMLButtonElement) {
    tab.click();
    return;
  }
  const decide = document.querySelector<HTMLAnchorElement>('a[href="?view=decisions"]');
  if (decide) decide.click();
  else window.location.assign("?view=decisions");
}

function BuildOverview({ model, projectId, onOpenLane, onOpenDecide }: {
  model: BuildPageModel;
  projectId: string;
  onOpenLane: (projectId: string, laneId: string) => void;
  onOpenDecide: () => void;
}) {
  const [needsExpanded, setNeedsExpanded] = useState(false);
  const needsLimit = 3;
  const hiddenNeeds = model.needs.length - needsLimit;
  const visibleNeeds = needsExpanded ? model.needs : model.needs.slice(0, needsLimit);
  return <div className="shell-v2-build-overview" data-testid="shell-v2-build-overview" aria-label="Build overview">
    {model.needs.length > 0 && <section className="shell-v2-build-needs" aria-label="Gating needs you" data-testid="shell-v2-build-needs">
      <header>
        <BuildStationIcon kind="needs-you" />
        <h2>Needs you</h2>
        <span className="shell-v2-build-section-label">Gating</span>
        <span className="shell-v2-build-count" aria-label={`${model.needs.length} open`}>{model.needs.length}</span>
      </header>
      <ul id="shell-v2-build-needs-list">
        {visibleNeeds.map(need => <li key={need.id}>
          <button type="button" title={`${need.laneName} · ${need.title} — open Decide`} onClick={onOpenDecide}>
            <span className="shell-v2-build-need-copy">
              <strong>{need.title}</strong>
              <span>{need.laneName} · {need.reason}</span>
            </span>
            <span className="shell-v2-build-need-action">Decide <span aria-hidden="true">→</span></span>
          </button>
        </li>)}
      </ul>
      {hiddenNeeds > 0 && <button type="button" className="shell-v2-build-needs-toggle"
        aria-expanded={needsExpanded} aria-controls="shell-v2-build-needs-list"
        onClick={() => setNeedsExpanded(expanded => !expanded)}>
        {needsExpanded ? "Show less" : `Show ${hiddenNeeds} more`}
      </button>}
    </section>}

    <section className="shell-v2-build-slices" aria-labelledby="shell-v2-build-slices-title">
      <header>
        <h2 id="shell-v2-build-slices-title">Active / Ready</h2>
        <span className="shell-v2-build-count">{model.slices.length}</span>
      </header>
      {model.slices.length ? <ul>
        {model.slices.map(slice => <li key={slice.id} data-state={slice.state}>
          <button type="button" title={`${slice.laneName} · ${slice.title}`} onClick={() => onOpenLane(projectId, slice.laneId)}>
            <span className="shell-v2-build-slice-dot" aria-hidden="true" />
            <span className="shell-v2-build-slice-copy"><b>{slice.laneName}</b><span>{slice.title}</span></span>
            <span className="shell-v2-build-slice-state">{slice.label}</span>
          </button>
        </li>)}
      </ul> : <p className="shell-v2-build-empty">Nothing active or ready.</p>}
    </section>

    <details className="shell-v2-build-shipped" data-testid="shell-v2-build-shipped">
      <summary>
        <span>Recently shipped</span>
        <span className="shell-v2-build-count">{model.shipped.length}</span>
      </summary>
      {model.shipped.length ? <ul>
        {model.shipped.map(slice => <li key={slice.id}>
          <button type="button" title={`${slice.laneName} · ${slice.title}`} onClick={() => onOpenLane(projectId, slice.laneId)}>
            <span className="shell-v2-build-slice-dot" aria-hidden="true" />
            <span className="shell-v2-build-slice-copy"><b>{slice.laneName}</b><span>{slice.title}</span></span>
            <span className="shell-v2-build-slice-state">Shipped</span>
          </button>
        </li>)}
      </ul> : <p className="shell-v2-build-empty">No shipped slices in this scheduler snapshot.</p>}
    </details>
  </div>;
}

export function ShellV2CockpitGrid({ rail, track, right, station, ...center }: CockpitCenterProps & {
  rail: ReactNode;
  track: ReactNode;
  right: ReactNode;
  station: ReactNode;
}) {
  const model = useBuildPageModel(center);
  const build = !station;
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const toggle = gridRef.current?.querySelector(".shell-v2-right-toggle");
    toggle?.setAttribute("aria-label", build ? toggle.getAttribute("data-chat-label") ?? "Overlord chat" : "Decisions, Bugs and Overlord");
  });
  const onOpenDecide = openDirectionQueue;
  return <div ref={gridRef} className="shell-v2-cockpit-grid" data-testid="shell-v2-cockpit-grid" data-build={build || undefined}>
    <div className="shell-v2-rail-slot">{rail}</div>
    {station ? track : <ShellV2BuildTimelineStrip key={center.projectId} model={model} onRefresh={center.onRefresh}
      onOpenLane={laneId => center.onOpenLane(center.projectId, laneId)} onOpenDecide={onOpenDecide} />}
    <div className="shell-v2-cockpit-center">
      {station || <BuildOverview key={center.projectId} model={model} projectId={center.projectId}
        onOpenLane={center.onOpenLane} onOpenDecide={onOpenDecide} />}
    </div>
    {station && <ShellV2ChatSplitter />}
    {right}
  </div>;
}
