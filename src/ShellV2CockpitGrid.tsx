import { useEffect, useState, type ReactNode } from "react";
import { FeedTab } from "./BoringContextPanel";
import { ApprovalDialog } from "./ShellV2PromiseTrack";
import { ShellV2TryPanel } from "./ShellV2TryMonitor";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { cockpitTrack, formatUsd, type ProposedSlot, type SchedulerStatus, type SchedulerWork } from "./shellV2Logic";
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
  lanes: readonly { id: string; name: string }[];
  onOpenLane: (projectId: string, laneId: string) => void;
  proposal?: ProposedSlot;
  onRefresh: () => void;
};

export function ShellV2CockpitGrid({ rail, track, right, ...center }: CockpitCenterProps & {
  rail: ReactNode;
  track: ReactNode;
  right: ReactNode;
}) {
  return <div className="shell-v2-cockpit-grid" data-testid="shell-v2-cockpit-grid">
    <div className="shell-v2-rail-slot">{rail}</div>
    {track}
    <CockpitCenter key={center.projectId} {...center} />
    {right}
  </div>;
}

function CockpitCenter({ projectId, owner, status, work, lanes, onOpenLane, proposal, onRefresh }: CockpitCenterProps) {
  const [deferred, setDeferred] = useState<string>();
  const [approval, setApproval] = useState<ProposedSlot | null>(null);
  const slot = work && cockpitTrack(status, projectId, []).slots.find(item => item.state !== "proposed" && item.work === work);
  const laneList = work && !lanes.some(lane => lane.id === work.lane) ? [...lanes, { id: work.lane, name: work.lane }] : lanes;
  return <div className="shell-v2-cockpit-center">
    <ShellV2TryPanel key={projectId} projectId={projectId} reportHits={owner}>
      <div className="shell-v2-stage-actions">
        {proposal && deferred !== proposal.key && <div className="shell-v2-stage-proposal">
          <strong>{proposal.title}</strong>
          <button type="button" onClick={() => setApproval(proposal)}>Approve</button>
          <button type="button" onClick={() => setDeferred(proposal.key)}>Not now</button>
        </div>}
        {owner && <YourHits projectId={projectId} />}
      </div>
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
        <div className="shell-v2-inspector-activity">
          <h3>Lane activity</h3>
          {slot.now.map(row => <p key={row.agent}><strong>{row.agent}</strong> · {row.text}</p>)}
          {owner && <FeedTab key={slot.work.lane} teamId={projectId} laneId={slot.work.lane} />}
        </div>
      </div> : <p className="shell-v2-inspector-empty">Select a card on the Promise track.</p>}
      {laneList.length > 0 && <footer><span>Lanes</span>{laneList.map(lane =>
        <button type="button" key={lane.id} aria-current={lane.id === work?.lane ? "true" : undefined}
          onClick={() => onOpenLane(projectId, lane.id)}>{lane.name}</button>)}</footer>}
    </section>
  </div>;
}
