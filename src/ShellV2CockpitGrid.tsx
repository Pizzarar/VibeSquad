import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { FeedTab } from "./BoringContextPanel";
import { ShellV2ChatSplitter } from "./ShellV2ChatSplitter";
import { ApprovalDialog } from "./ShellV2PromiseTrack";
import { ShellV2TryPanel } from "./ShellV2TryMonitor";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { cockpitTrack, formatUsd, type ProposedSlot, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic";
import { agentDisplayName } from "./identity";
import { pinStateOf } from "./pins";
import { countsAsNeedsYou, getTeams, isHiddenLane, isHubLane } from "./teams";
import { Ago, derived, subscribeTree } from "./ui";
import "./shellV2CockpitGrid.css";

function YourHits({ projectId }: { projectId: string }) {
  const [hits, setHits] = useState<BugsHits>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let request: AbortController | undefined;
    function load() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      fetchBugsHits(projectId, controller.signal).then(result => {
        if (!controller.signal.aborted) { setHits(result); setError(false); }
      }).catch(() => { if (!controller.signal.aborted) setError(true); });
    }
    load();
    const unsubscribe = subscribeBugsHits(projectId, load);
    return () => { request?.abort(); unsubscribe(); };
  }, [projectId]);
  return <details className="shell-v2-stage-hits">
    <summary>Your hits {hits && `(${hits.hits.length + hits.more})`}</summary>
    {error && <p role="status">Could not load preview hits.</p>}
    {hits?.hits.length ? <ul>{hits.hits.map(hit => <li key={hit.id}>{hit.title}</li>)}</ul>
      : !error && <p>{hits ? "No preview hits yet." : "Loading preview hits…"}</p>}
  </details>;
}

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

const readViews = () => derived().views;

function InspectorLaneActivity({ projectId, laneId, children }: {
  projectId: string;
  laneId: string;
  children?: ReactNode;
}) {
  const [showMetrics, setShowMetrics] = useState(false);
  return <div className="shell-v2-inspector-activity">
    <div className="shell-v2-inspector-activity-heading">
      <h3>Lane activity</h3>
      <button type="button" aria-pressed={showMetrics} data-testid="shell-v2-inspector-metrics-toggle"
        onClick={() => setShowMetrics(show => !show)}>Show metrics</button>
    </div>
    {children}
    <FeedTab teamId={projectId} laneId={laneId} scrollLabel="Lane activity" excludeMetrics={!showMetrics} />
  </div>;
}

function LaneInspector({ projectId, status, lanes, selectedLaneId, onOpenLane }: CockpitCenterProps) {
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const projectKey = projectId.toLowerCase();
  const view = views.find(item => item.team.id.toLowerCase() === projectKey);
  const team = getTeams().find(item => item.id.toLowerCase() === projectKey) ?? view?.team;
  const activeLanes = new Set(status?.work
    .filter(item => item.project.toLowerCase() === projectKey && item.state === "active")
    .map(item => item.lane.toLowerCase()));
  const selectedLane = view?.lanes.find(({ lane }) => lane.id.toLowerCase() === selectedLaneId)?.lane;
  const inspectorLanes = selectedLane && !lanes.some(lane => lane.id.toLowerCase() === selectedLaneId)
    ? [...lanes, { id: selectedLane.id, name: selectedLane.name || selectedLane.id }] : lanes;
  const candidates = inspectorLanes.flatMap(lane => {
    const key = lane.id.toLowerCase();
    const definition = team?.lanes.find(item => item.id.toLowerCase() === key);
    if (team && definition) {
      const pinState = pinStateOf(definition);
      if (isHiddenLane(team, definition) || pinState === "removed"
        || (pinState === "done" && key !== selectedLaneId)) return [];
    }
    const laneView = view?.lanes.find(item => item.lane.id.toLowerCase() === key);
    const members = laneView?.members.filter(({ agent }) => !agent.archivedAt) ?? [];
    return [{
      lane, key, members, lead: laneView?.lead,
      inFlight: members.filter(({ agent }) => agent.status === "running").length,
      hub: !!(team && definition && isHubLane(team, definition)),
    }];
  });
  const detail = candidates.find(item => item.key === selectedLaneId?.toLowerCase())
    ?? candidates.find(item => activeLanes.has(item.key))
    ?? candidates.find(item => item.inFlight > 0)
    ?? candidates.find(item => item.hub)
    ?? candidates[0];

  if (!detail) return <div className="shell-v2-inspector-body shell-v2-inspector-guidance">
    <h3>No lanes to inspect yet</h3>
    <p>Details appear here when this project has a lane or you select a Promise card.</p>
  </div>;

  const { lane, members, lead, inFlight, hub } = detail;
  const latest = members.reduce<string | undefined>((last, { agent }) => {
    const stamp = agent.updatedAt;
    return stamp && Date.parse(stamp) > (last ? Date.parse(last) : -Infinity) ? stamp : last;
  }, undefined);

  return <div className="shell-v2-inspector-body" data-testid="shell-v2-inspector-lane" data-lane-id={lane.id}>
    <div className="shell-v2-inspector-summary">
      <h3>{lane.name}</h3>
      <dl>
        <div><dt>Lead</dt><dd>{lead ? agentDisplayName(lead.agent, { hub }) || lead.agent.id : "No lead assigned"}</dd></div>
        <div><dt>In flight</dt><dd>{inFlight}</dd></div>
        <div><dt>Last activity</dt><dd>{latest ? <Ago iso={latest} /> : "No activity yet"}</dd></div>
      </dl>
      <button type="button" onClick={() => onOpenLane(projectId, lane.id)}>Open lane</button>
    </div>
    <InspectorLaneActivity key={lane.id} projectId={projectId} laneId={lane.id} />
  </div>;
}

function LaneStrip({ projectId, lanes, status, work, onOpenLane }: Pick<CockpitCenterProps,
  "projectId" | "lanes" | "status" | "work" | "onOpenLane">) {
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const projectKey = projectId.toLowerCase();
  const view = views.find(item => item.team.id.toLowerCase() === projectKey);
  // The registry retains removed lanes even when an old agent still carries their label.
  const team = getTeams().find(item => item.id.toLowerCase() === projectKey) ?? view?.team;
  const workByLane = new Map<string, "active" | "blocked">();
  for (const item of status?.work ?? []) {
    if (item.project.toLowerCase() !== projectKey) continue;
    const key = item.lane.toLowerCase();
    if (item.state === "blocked") workByLane.set(key, "blocked");
    else if (item.state === "active" && !workByLane.has(key)) workByLane.set(key, "active");
  }

  const attention: typeof lanes[number][] = [];
  const building: typeof lanes[number][] = [];
  const idle: typeof lanes[number][] = [];
  for (const lane of lanes) {
    const id = lane.id.toLowerCase();
    const definition = team?.lanes.find(item => item.id.toLowerCase() === id);
    if (team && definition && (isHiddenLane(team, definition) || pinStateOf(definition) !== "pinned")) continue;
    const members = view?.lanes.find(item => item.lane.id.toLowerCase() === id)?.members ?? [];
    const schedulerState = workByLane.get(id);
    if (schedulerState === "blocked" || members.some(countsAsNeedsYou)) attention.push(lane);
    else if (schedulerState === "active" || members.some(member => member.agent.status === "running" && !member.agent.archivedAt)) building.push(lane);
    else idle.push(lane);
  }

  if (!attention.length && !building.length && !idle.length) return null;
  function chip(lane: typeof lanes[number], label: "Needs you" | "Building" | "Idle") {
    return <button key={lane.id} type="button" data-status={label}
      title={`${lane.name} · ${label}`}
      aria-label={label === "Idle" ? lane.name : `${lane.name} · ${label}`}
      aria-current={lane.id.toLowerCase() === work?.lane.toLowerCase() ? "true" : undefined}
      onClick={event => {
        const overflow = event.currentTarget.closest("details");
        if (overflow) {
          overflow.open = false;
          overflow.querySelector("summary")?.focus();
        }
        onOpenLane(projectId, lane.id);
      }}>
      <span>{lane.name}</span>
    </button>;
  }

  const active = attention.length + building.length;
  return <nav className="shell-v2-lanes" aria-label="Project lanes">
    <span className="shell-v2-lanes-label">Lanes <span>{active} active</span></span>
    <div className="shell-v2-lanes-active">
      {attention.map(lane => chip(lane, "Needs you"))}
      {building.map(lane => chip(lane, "Building"))}
    </div>
    {idle.length > 0 && <details className="shell-v2-lanes-more" onKeyDown={event => {
      if (event.key !== "Escape" || !event.currentTarget.open) return;
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector("summary")?.focus();
    }}>
      <summary>+{idle.length} more</summary>
      <ul>{idle.map(lane => <li key={lane.id}>{chip(lane, "Idle")}</li>)}</ul>
    </details>}
  </nav>;
}

export function ShellV2CockpitGrid({ rail, track, right, station, ...center }: CockpitCenterProps & {
  rail: ReactNode;
  track: ReactNode;
  right: ReactNode;
  station: ReactNode;
}) {
  return <div className="shell-v2-cockpit-grid" data-testid="shell-v2-cockpit-grid">
    <div className="shell-v2-rail-slot">{rail}</div>
    {track}
    <CockpitCenter key={center.projectId} {...center} station={station} />
    <ShellV2ChatSplitter />
    {right}
  </div>;
}

function CockpitCenter(props: CockpitCenterProps & { station: ReactNode }) {
  const { projectId, owner, status, work, lanes, onOpenLane, proposal, onRefresh, station } = props;
  const [deferred, setDeferred] = useState<string>();
  const [approval, setApproval] = useState<ProposedSlot | null>(null);
  const slot = work && cockpitTrack(status, projectId, []).slots.find(item => item.state !== "proposed" && item.work === work);
  if (station) return <div className="shell-v2-cockpit-center">{station}</div>;
  return <div className="shell-v2-cockpit-center">
    <ShellV2TryPanel key={projectId} projectId={projectId} reportHits={owner}>
      {owner && <div className="shell-v2-stage-actions">
        {proposal && deferred !== proposal.key && <div className="shell-v2-stage-proposal">
          <strong>{proposal.title}</strong>
          <button type="button" onClick={() => setApproval(proposal)}>Approve</button>
          <button type="button" onClick={() => setDeferred(proposal.key)}>Not now</button>
        </div>}
        <YourHits projectId={projectId} />
      </div>}
    </ShellV2TryPanel>
    {approval && owner && <ApprovalDialog slot={approval} close={() => setApproval(null)} refresh={onRefresh} />}
    <section className="shell-v2-inspector" aria-label="Inspector" data-testid="shell-v2-inspector">
      <header><h2>Inspector</h2>{slot && <><strong>{slot.title}</strong><span>{slot.label}</span></>}</header>
      {slot && slot.state !== "proposed" ? <div className="shell-v2-inspector-body"
        data-testid="shell-v2-selected-card" data-work-id={slot.work.workId}>
        <div>
          <h3>Segments</h3>
          <ol>{slot.segments.map(segment => <li key={segment.label} data-tone={segment.tone}>{segment.label}</li>)}</ol>
          <h3>Promise</h3>
          {slot.work.promiseRef && <p>{slot.work.promiseRef}</p>}
          <dl>{[
            ["Spent", slot.work.spend?.usd],
            ["Cap", slot.work.spendingLimit?.maxUsd],
            ["Tokens", slot.work.spend?.tokens],
            ["Commits", slot.commits],
          ].map(([label, value]) => <div key={label}>
            <dt>{label}</dt><dd>{typeof value !== "number" || !Number.isFinite(value) ? "—"
              : label === "Spent" || label === "Cap" ? formatUsd(value) : value.toLocaleString()}</dd>
          </div>)}</dl>
          <button type="button" onClick={() => onOpenLane(projectId, slot.work.lane)}>Open lane</button>
        </div>
        <InspectorLaneActivity key={slot.work.lane} projectId={projectId} laneId={slot.work.lane}>
          {slot.now.map(row => <p key={row.agent}><strong>{row.agent}</strong> · {row.text}</p>)}
        </InspectorLaneActivity>
      </div> : <LaneInspector {...props} />}
    </section>
    <LaneStrip projectId={projectId} lanes={lanes} status={status} work={work} onOpenLane={onOpenLane} />
  </div>;
}
