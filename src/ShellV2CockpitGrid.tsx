import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { UnknownNote } from "./WorkingSignal";
import { useCockpitColumns } from "./ShellV2ChatSplitter";
import { CockpitNeedsContext, publishCockpitExtras, revealRailNeedsYou } from "./shellV2CockpitNeeds";
import {
  BuildStationIcon,
  ShellV2BuildTimelineStrip,
  useBuildPageModel,
  type BuildPageModel,
} from "./ShellV2BuildTimelineStrip";
import type { NeedsYouRow } from "./BoringInbox";
import type { ProposedSlot, SchedulerStatus, SchedulerWork } from "./shellV2Logic";
import "./shellV2CockpitGrid.css";

type CockpitCenterProps = {
  projectId: string;
  owner: boolean;
  status: SchedulerStatus | null;
  /** Last scheduler read failed (the status is the retained, stale one). */
  error?: boolean;
  work: SchedulerWork | null;
  selectedLaneId?: string | null;
  lanes: readonly { id: string; name: string }[];
  onOpenLane: (projectId: string, laneId: string) => void;
  proposal?: ProposedSlot;
  onRefresh: () => void;
  openAttention?: (row: NeedsYouRow) => void;
};

function BuildOverview({ model, projectId, onOpenLane }: {
  model: BuildPageModel;
  projectId: string;
  onOpenLane: (projectId: string, laneId: string) => void;
}) {
  // Agents run (roster) while no scheduled slice is active or ready: say "idle work · N agents running", never "Active / Ready 0".
  const idleWithAgents = model.slices.length === 0 && model.running > 0;
  return <div className="shell-v2-build-overview" data-testid="shell-v2-build-overview" aria-label="Build overview">

    <section className="shell-v2-build-slices" aria-labelledby="shell-v2-build-slices-title">
      <header>
        <h2 id="shell-v2-build-slices-title">{idleWithAgents ? "Idle work" : "Active / Ready"}</h2>
        {!idleWithAgents && <span className="shell-v2-build-count" data-testid="shell-v2-build-slices-count" title={model.unknown ? "Status unknown" : undefined} data-unknown={model.unknown || undefined}>{model.unknown ? "— unknown" : model.slices.length}</span>}
      </header>
      {model.slices.length ? <ul>
        {model.slices.map(slice => <li key={slice.id} data-state={slice.state} data-unknown={model.unknown || undefined}>
          <button type="button" title={`${slice.laneName} · ${slice.title}`} onClick={() => onOpenLane(projectId, slice.laneId)}>
            <span className="shell-v2-build-slice-dot" aria-hidden="true" />
            <span className="shell-v2-build-slice-copy"><b>{slice.laneName}</b><span>{slice.title}</span></span>
            <span className="shell-v2-build-slice-state">{slice.label}</span>
          </button>
        </li>)}
      </ul> : <p className="shell-v2-build-empty">{idleWithAgents
        ? `Nothing scheduled · ${model.running} ${model.running === 1 ? "agent" : "agents"} running`
        : model.unknown ? <UnknownNote text="Status unknown: cannot tell what is active or ready." /> : "Nothing active or ready."}</p>}
    </section>

    <details className="shell-v2-build-shipped" data-testid="shell-v2-build-shipped">
      <summary>
        <span>Recently shipped</span>
        {model.unknown
          ? <span className="shell-v2-build-count" data-unknown="true" title="Status unknown: the shipped list may be out of date">{model.shipped.length ? `last known ${model.shipped.length}` : "— unknown"}</span>
          : <span className="shell-v2-build-count">{model.shipped.length}</span>}
      </summary>
      {model.shipped.length ? <ul>
        {model.shipped.map(slice => <li key={slice.id}>
          <button type="button" title={`${slice.laneName} · ${slice.title}`} onClick={() => onOpenLane(projectId, slice.laneId)}>
            <span className="shell-v2-build-slice-dot" aria-hidden="true" />
            <span className="shell-v2-build-slice-copy"><b>{slice.laneName}</b><span>{slice.title}</span></span>
            <span className="shell-v2-build-slice-state">Shipped</span>
          </button>
        </li>)}
      </ul> : model.unknown ? <p className="shell-v2-build-empty"><UnknownNote text="Status unknown: shipped slices not known." /></p>
        : <p className="shell-v2-build-empty">No shipped slices in this scheduler snapshot.</p>}
    </details>
  </div>;
}

export function ShellV2CockpitGrid({ rail, track, right, station, stationId, more, ...center }: CockpitCenterProps & {
  stationId?: string;
  more?: ReactNode;
  rail: ReactNode;
  track: ReactNode;
  right: ReactNode;
  station: ReactNode;
}) {
  const model = useBuildPageModel(center);
  const build = !station;
  // One predicate: the Promise track (and its splitter) shows on non-Timeline stations only. Undo: `const showTrack = !build;`
  const showTrack = !build && stationId !== "timeline";
  const gridRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const toggle = gridRef.current?.querySelector(".shell-v2-right-toggle");
    toggle?.setAttribute("aria-label", build ? `Needs you and ${toggle.getAttribute("data-chat-label") ?? "Overlord chat"}` : "Needs you, Bugs and Overlord");
  });
  const onOpenDecide = useCallback(() => { revealRailNeedsYou(); }, []);
  const { trackSplitter, chatSplitter } = useCockpitColumns(gridRef, showTrack);
  // The rail's cards cover decisions, chat offers and attention rows themselves; the model contributes blocked promises and the proposal.
  const extra = useMemo(() => model.needs.filter(need => need.id.startsWith("blocked:") || need.id.startsWith("proposal:")), [model.needs]);
  const { projectId, proposal, onRefresh, openAttention, onOpenLane } = center;
  const needs = useMemo(() => ({ extra, onOpen: onOpenDecide, openAttention, onOpenLane, proposal, onRefresh, cockpit: true, more }),
    [extra, onOpenDecide, openAttention, onOpenLane, proposal, onRefresh, more]);
  // The project's rail badge counts the same blocked/proposal cards the rail lists.
  useEffect(() => { publishCockpitExtras({ projectId, extra }); });
  useEffect(() => () => publishCockpitExtras(null), []);
  return <CockpitNeedsContext.Provider value={needs}>
  <div ref={gridRef} className="shell-v2-cockpit-grid" data-testid="shell-v2-cockpit-grid" data-build={build || undefined} data-no-track={(!build && !showTrack) || undefined}>
    <div className="shell-v2-rail-slot">{rail}</div>
    {showTrack ? <>{track}{trackSplitter}</> : station ? null : <ShellV2BuildTimelineStrip key={center.projectId} model={model} onRefresh={center.onRefresh}
      onOpenLane={laneId => center.onOpenLane(center.projectId, laneId)} onOpenDecide={onOpenDecide} />}
    <div className="shell-v2-cockpit-center">
      {station || <BuildOverview key={center.projectId} model={model} projectId={center.projectId}
        onOpenLane={center.onOpenLane} />}
    </div>
    {chatSplitter}
    {right}
  </div>
  </CockpitNeedsContext.Provider>;
}
