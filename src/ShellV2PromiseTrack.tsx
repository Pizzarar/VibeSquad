import { Fragment, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import type { SchedulerFeed } from "./BoringShellV2";
import type { StudioLaneStages } from "./laneStage";
import { ProposalApplyCard } from "./ProposalApplyCard";
import { capsText, type ApplyItem } from "./proposalApplyLogic";
import type { WaitingRow } from "./proposalsWaiting";
import { cockpitTrack, exploringLaneKey, exploringLanes, EXPLORING_VISIBLE, formatUsd, promiseTrack, type CockpitSlot, type ProposedSlot } from "./shellV2Logic";
import { countsAsNeedsYou, isHiddenLane } from "./teams";
import { derived, subscribeTree } from "./ui";

const readViews = () => derived().views;
const explorationStages = { captured: "Captured", exploring: "Exploring", authorized: "Authorized", unknown: "Stage unavailable" };

export function usePendingPromises(projectIds: readonly string[]) {
  const scope = projectIds.join("|");
  const [result, setResult] = useState({ scope, rows: [] as WaitingRow[], error: false });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const ids = scope ? scope.split("|") : [];
    let current = true;
    let revision = 0;
    async function load() {
      const at = ++revision;
      const results = await Promise.allSettled(ids.map(async teamId => {
        const query = new URLSearchParams({ teamId, pending: "1" });
        const response = await fetch(`/__vibesquad/proposals/find?${query}`);
        const body = await response.json();
        if (!response.ok || !body?.ok || !Array.isArray(body.items)) throw new Error("Could not load proposals");
        return (body.items as ApplyItem[]).filter(item => typeof item?.laneId === "string"
          && typeof item.proposal?.id === "string").map(item => ({ ...item, teamId }));
      }));
      if (!current || at !== revision) return;
      setResult(previous => ({
        scope,
        rows: results.flatMap((entry, index) => entry.status === "fulfilled" ? entry.value
          : previous.scope === scope ? previous.rows.filter(row => row.teamId === ids[index]) : []),
        error: results.some(entry => entry.status === "rejected"),
      }));
    }
    void load();
    if (!ids.length) return;
    const timer = window.setInterval(load, 30_000);
    return () => { current = false; window.clearInterval(timer); };
  }, [scope, tick]);
  return {
    rows: result.scope === scope ? result.rows : [],
    error: result.scope === scope && result.error,
    refresh: () => setTick(value => value + 1),
  };
}

function Tile({ label, value, title }: { label: string; value: string | number | null; title?: string }) {
  return <div className="shell-v2-tile" data-metric={label} title={title ?? (value === null ? `${label} unavailable` : undefined)}>
    <span>{label}</span><b>{value ?? <span aria-label="Unavailable">—</span>}</b>
  </div>;
}

function AgentMark({ agent }: { agent: string }) {
  return <span className="shell-v2-track-agent-mark" aria-hidden="true" title={agent}>
    {Array.from(agent.trim())[0]?.toUpperCase() ?? "?"}
  </span>;
}

function Segments({ slot, expanded = false }: { slot: Exclude<CockpitSlot, ProposedSlot>; expanded?: boolean }) {
  return <span className="shell-v2-slot-segments" data-expanded={expanded || undefined} aria-hidden={!expanded || undefined}>
    {slot.segments.map(segment => <span key={segment.label} data-tone={segment.tone} title={segment.label}
      role={expanded ? "img" : undefined} aria-label={expanded ? segment.label : undefined} />)}
  </span>;
}

function SlotDetail({ slot, onApprove }: { slot: CockpitSlot; onApprove: (slot: ProposedSlot) => void }) {
  if (slot.state === "proposed") {
    return <div className="shell-v2-slot-detail">
      <p>{capsText(slot.row.proposal.promise).join(" · ") || "Spending limits unavailable"}</p>
      <button type="button" className="shell-v2-approve" onClick={() => onApprove(slot)}>Approve Promise</button>
    </div>;
  }
  const spend = slot.work.spend?.usd;
  const landed = [slot.commits ? `${slot.commits} recorded ${slot.commits === 1 ? "commit" : "commits"}` : null,
    typeof spend === "number" && Number.isFinite(spend) && spend >= 0 ? `${formatUsd(spend)} spent` : null].filter(Boolean);
  const detail = {
    landed: landed.join(" · ") || "Commit count and cost unavailable",
    queued: "Queued. Starts when a lane frees up.",
    later: `Moved to ${slot.label.toLowerCase()}.`,
    active: slot.work.nextAction?.trim() || "Worker activity unavailable",
    blocked: slot.work.nextAction?.trim() || "Waiting on a blocker.",
    held: "On hold.", parked: "Parked.", ready: "Evidence is ready for the next step.", unknown: slot.label,
  }[slot.state];
  return <div className="shell-v2-slot-detail">
    {slot.state === "active" && <Segments slot={slot} expanded />}
    {slot.now.length ? slot.now.map(row => <div className="shell-v2-agent-now" key={row.agent}>
      <AgentMark agent={row.agent} /><b>{row.agent}</b><span>{row.text}</span>
    </div>)
      : <p>{detail}</p>}
  </div>;
}

function moveSlotFocus(event: KeyboardEvent<HTMLOListElement>) {
  if (!(event.target instanceof HTMLButtonElement) || !event.target.classList.contains("shell-v2-slot-toggle")) return;
  const slots = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".shell-v2-slot-toggle")];
  const index = slots.indexOf(event.target);
  const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: slots.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  slots[Math.max(0, Math.min(slots.length - 1, next))]?.focus();
}

export function ApprovalDialog({ slot, close, refresh }: { slot: ProposedSlot; close: () => void; refresh: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="shell-v2-approval" aria-labelledby={titleId} onClose={close}>
    <div className="shell-v2-spend-head"><h3 id={titleId}>Approve Promise</h3>
      <button type="button" onClick={() => dialog.current?.close()}>Close</button></div>
    <ProposalApplyCard teamId={slot.row.teamId} laneId={slot.row.laneId} proposalId={slot.row.proposal.id}
      onDismiss={() => dialog.current?.close()} onActionable={actionable => { if (!actionable) refresh(); }} />
  </dialog>;
}

export function ShellV2PromiseTrack({ owner, project, pending, feed, stages, workspace, selected, setSelected, laneLabel, projectLabel, projectHeld }: {
  owner: boolean;
  project: { id: string; name: string } | null;
  pending: ReturnType<typeof usePendingPromises>;
  feed: SchedulerFeed;
  stages: StudioLaneStages | null;
  workspace: boolean;
  selected: string | null;
  setSelected: (id: string | null) => void;
  laneLabel: (projectId: string, laneId: string) => string;
  projectLabel?: (projectId: string) => string;
  projectHeld: boolean;
}) {
  const [proposalKey, setProposalKey] = useState<string | null>(null);
  const [approval, setApproval] = useState<ProposedSlot | null>(null);
  const track = cockpitTrack(owner ? feed.status : null, project?.id ?? null, owner ? pending.rows : []);
  const context = promiseTrack(feed.status, project?.id ?? null, stages);
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const liveLanes = views.flatMap(({ team, lanes }) => {
    if (project && project.id.toLowerCase() !== team.id.toLowerCase()) return [];
    return lanes.flatMap(({ lane, members }) => {
      const definition = team.lanes.find(item => item.id.toLowerCase() === lane.id.toLowerCase()) ?? lane;
      if (definition.state === "removed" || isHiddenLane(team, definition)) return [];
      const running = members.some(member => member.kind !== "old-lead" && member.agent.status === "running" && !member.agent.archivedAt);
      const state = members.some(countsAsNeedsYou) ? "Needs you" as const : running ? "Running" as const : null;
      return state ? [{ projectId: team.id, laneId: lane.id, state }] : [];
    });
  });
  const exploring = exploringLanes(feed.status, project?.id ?? null, stages, liveLanes);
  const scope = project?.name ?? "all projects";
  const empty = track.slots.length === 0;
  const loadError = owner && feed.error && !feed.status;
  const kickoffLabel = `kickoff scope above, ${track.growth} added since`;
  const spendTop = track.agentSpend[0]?.usd || 1;
  const titleId = useId();
  const exploringTitle = useId();
  return <aside className="shell-v2-track" data-testid="shell-v2-track" aria-labelledby={titleId}
    data-read-only={!owner || undefined} data-empty={(empty && !exploring.length) || undefined} data-compact-error={(workspace && loadError && empty) || undefined}>
    <div className="shell-v2-track-heading">
      <span className="shell-v2-track-grip" aria-hidden="true" />
      <h2 id={titleId}>Promise track</h2>
      <span title={track.wave === null ? "Wave number unavailable" : undefined}>{track.wave === null ? "Wave —" : `Wave ${track.wave}`}</span>
    </div>
    {owner && feed.status && !empty && <div className="shell-v2-tiles">
      <Tile label="Built" title="Share of scheduled cards landed" value={track.accepted ? `${Math.round(track.done / track.accepted * 100)}%` : null} />
      <Tile label="Cards" value={`${track.done}/${track.accepted}`} />
      <Tile label="Scope" title={track.growth === null ? "Kickoff scope unavailable" : "Cards added since kickoff"}
        value={track.growth === null ? null : track.growth ? `+${track.growth}` : "±0"} />
      <Tile label="Live" title="Active cards" value={track.active} />
    </div>}
    {empty && <div className="shell-v2-track-empty">
      <span data-testid="shell-v2-track-empty">
        {!owner ? "Promise progress is shown to the owner."
          : loadError ? "Could not load Promise progress."
          : !feed.status ? "Loading Promise progress…"
          : context.noAuthorizedWork ? `No authorized work in ${scope}` : `No scheduled work in ${scope} yet`}
      </span>
    </div>}
    {owner && (feed.error || pending.error || projectHeld) && <div className="shell-v2-track-notice">
      {projectHeld && <span>All held</span>}
      {feed.error && <button type="button" onClick={feed.refresh}>{loadError ? "Retry" : "Retry progress refresh"}</button>}
      {pending.error && <button type="button" onClick={pending.refresh}>Retry proposals</button>}
    </div>}
    {!empty && <ol className="shell-v2-slots" aria-label="Promise cards" onKeyDown={moveSlotFocus}>
      {track.kickoffAfter === null && (track.growth ?? 0) > 0 && <li className="shell-v2-kickoff">{kickoffLabel}</li>}
      {track.slots.map((slot, index) => {
        const expanded = slot.state === "proposed" ? !selected && proposalKey === slot.key : selected === slot.work.workId;
        const projectId = slot.state === "proposed" ? slot.row.teamId : slot.work.project;
        const laneId = slot.state === "proposed" ? slot.row.laneId : slot.work.lane;
        const location = [laneLabel(projectId, laneId), !project && (projectLabel?.(projectId) ?? projectId)].filter(Boolean).join(" · ");
        const toggle = () => {
          if (slot.state === "proposed") {
            setSelected(null);
            setProposalKey(expanded ? null : slot.key);
          } else {
            setProposalKey(null);
            setSelected(expanded ? null : slot.work.workId);
          }
        };
        return <Fragment key={slot.key}>
          <li className="shell-v2-track-row" data-state={slot.state}
            data-review={slot.state === "active" && slot.segments.some(segment => segment.tone === "review") || undefined} data-open={expanded || undefined}>
            <button type="button" className="shell-v2-slot-toggle" data-testid="shell-v2-promise-slot" aria-expanded={expanded}
              aria-label={`${slot.title} · ${location} · ${slot.label}`} title={`${slot.title} · ${location}`} onClick={toggle}>
              <span className="shell-v2-slot-number" aria-hidden="true">{index + 1}</span>
              <span className="shell-v2-slot-title">{slot.title}</span>
              {expanded ? <span className="shell-v2-slot-chip">{slot.label}</span>
                : slot.state === "proposed" ? <span className="shell-v2-slot-meta">{slot.cost === null ? "Cost —" : formatUsd(slot.cost)}</span>
                : slot.state === "later" || slot.state === "held" || slot.state === "parked" || slot.state === "ready" || slot.state === "unknown"
                  ? <span className="shell-v2-slot-meta">{slot.label}</span>
                  : <>
                    {slot.now.map(row => <AgentMark key={row.agent} agent={row.agent} />)}
                    <Segments slot={slot} />
                  </>}
            </button>
            {expanded && <SlotDetail slot={slot} onApprove={setApproval} />}
          </li>
          {track.kickoffAfter === slot.key && <li className="shell-v2-kickoff">{kickoffLabel}</li>}
        </Fragment>;
      })}
    </ol>}
    {(exploring.length > 0 || (empty && (owner ? feed.status : project))) && <section className="shell-v2-exploring" aria-labelledby={exploringTitle}>
      <h3 id={exploringTitle}>Exploring</h3>
      {exploring.length ? <ul>
        {exploring.slice(0, EXPLORING_VISIBLE).map(({ projectId, laneId, stage, state }) => {
          const key = exploringLaneKey(projectId, laneId);
          const name = laneLabel(projectId, laneId);
          const code = `@${laneId}`;
          const location = project ? code : `${code} · ${projectLabel?.(projectId) ?? projectId}`;
          const title = `${name} · ${location} · ${explorationStages[stage]} · ${state}`;
          const card = <>
            <span className="shell-v2-exploring-glyph" aria-hidden={state === "Exploring"}
              aria-label={state === "Exploring" ? undefined : state} role="img" />
            <span className="shell-v2-exploring-label"><b>{name}</b><small>{location}</small></span>
            <span className="shell-v2-exploring-stage">{explorationStages[stage]}</span>
          </>;
          return <li key={key}>
            {owner ? <button type="button" className="shell-v2-exploring-card" data-state={state}
              aria-pressed={selected === key} title={title}
              onClick={() => { setProposalKey(null); setSelected(selected === key ? null : key); }}>
              {card}
            </button> : <div className="shell-v2-exploring-card" data-state={state} title={title}>{card}</div>}
          </li>;
        })}
        {exploring.length > EXPLORING_VISIBLE && <li className="shell-v2-exploring-more">+{exploring.length - EXPLORING_VISIBLE} more</li>}
      </ul> : <p>{stages ? "No lanes exploring." : "Lane stages unavailable."}</p>}
    </section>}
    {owner && !empty && <footer className="shell-v2-track-spend">
      <h3>Today</h3>
      <div className="shell-v2-tiles">{["Landed", "Hits fixed", "Decided"].map((label, index) =>
        <Tile key={label} label={label} value={track.today[index]} />)}</div>
      <div className="shell-v2-spend-head"><h3>Spend</h3><span>
        {track.usd === null ? "—" : formatUsd(track.usd)}{track.capUsd !== null && ` of ${formatUsd(track.capUsd)}`}
      </span></div>
      {track.agentSpend.length ? <div className="shell-v2-track-agents">
        {track.agentSpend.map(row => <div className="shell-v2-agent-spend" key={row.agent}>
          <AgentMark agent={row.agent} />
          <span className="shell-v2-agent-name" title={row.agent}>{row.agent}</span>
          <meter min={0} max={spendTop} value={row.usd} aria-label={`${row.agent} spend`} />
          <span className="shell-v2-agent-cost">{formatUsd(row.usd)}</span>
        </div>)}
      </div> : <p>Per-agent spend unavailable</p>}
    </footer>}
    {approval && owner && <ApprovalDialog slot={approval} close={() => setApproval(null)}
      refresh={() => { pending.refresh(); feed.refresh(); }} />}
  </aside>;
}
