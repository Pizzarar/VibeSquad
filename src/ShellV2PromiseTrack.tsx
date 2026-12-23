import { Fragment, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import type { FeedEntry } from "./demo";
import { agentDisplayName } from "./identity";
import type { SchedulerFeed } from "./BoringShellV2";
import type { StudioLaneStages } from "./laneStage";
import { ProposalApplyCard } from "./ProposalApplyCard";
import { capsText, type ApplyItem } from "./proposalApplyLogic";
import { resolveQuickBugsLane } from "./pins";
import type { WaitingRow } from "./proposalsWaiting";
import { cockpitTrack, trackMode, parseExploringLaneKey, exploringLaneKey, exploringLanes, EXPLORING_VISIBLE, formatUsd, type CockpitSlot, type ProposedSlot } from "./shellV2Logic";
import { stampFor, type Stamp } from "./shellV2Stamp";
import { StampRow } from "./ShellV2Weird";
import { StationConceptCard } from "./stations/StationConceptCard";
import { countsAsNeedsYou, isHiddenLane, isHubLane, UNASSIGNED, type TeamView } from "./teams";
import { derived, subscribeTree } from "./ui";
import { dedupedLoader, listenTabReturn } from "./tabReturn";
import { UtilityIcon } from "./utilityIcons";
import { UnknownNote, useLiveness, useRunnerLink } from "./WorkingSignal";

const readViews = () => derived().views;
export const explorationStages = { captured: "Captured", exploring: "Exploring", authorized: "Authorized", unknown: "Stage unavailable" };

export function usePendingPromises(projectIds: readonly string[]) {
  const scope = projectIds.join("|");
  const [result, setResult] = useState({ scope, rows: [] as WaitingRow[], error: false, loadedAt: null as number | null });
  const [tick, setTick] = useState(0);
  // When the first attempt began for this scope and retry: with no success yet, the board judges a stall from this age.
  const [started, setStarted] = useState(() => ({ scope, at: Date.now() }));
  useEffect(() => {
    setStarted({ scope, at: Date.now() });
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
        // Time of the last load where every project answered: the board says how old its proposals are from this.
        loadedAt: results.every(entry => entry.status === "fulfilled") ? Date.now() : previous.scope === scope ? previous.loadedAt : null,
      }));
    }
    const onReturn = dedupedLoader(load);
    onReturn();
    if (!ids.length) return;
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    return () => { current = false; window.clearInterval(timer); stopListening(); };
  }, [scope, tick]);
  return {
    rows: result.scope === scope ? result.rows : [],
    error: result.scope === scope && result.error,
    loadedAt: result.scope === scope ? result.loadedAt : null,
    startedAt: started.scope === scope ? started.at : null,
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

function SlotDetail({ slot, stamp, onApprove, openLane }: { slot: CockpitSlot; stamp: Stamp | null; onApprove: (slot: ProposedSlot) => void; openLane?: () => void }) {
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
    {stamp && <StampRow stamp={stamp} text={stamp === "HELD" ? detail : undefined} />}
    {slot.now.length ? slot.now.map(row => <div className="shell-v2-agent-now" key={row.agent}>
      <AgentMark agent={row.agent} /><b>{row.agent}</b><span>{row.text}</span>
    </div>)
      : stamp !== "HELD" && <p>{detail}</p>}
    {openLane && <a className="shell-v2-open-lane" data-testid="shell-v2-slot-open" href={`?team=${encodeURIComponent(slot.work.project)}&lane=${encodeURIComponent(slot.work.lane)}`}
      onClick={event => { event.preventDefault(); openLane(); }}>Open lane</a>}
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

const laneUrgency = ["Needs you", "Running", "Error", "Idle"] as const;

type LaneMembers = TeamView["lanes"][number]["members"];
const liveLaneMembers = (members: LaneMembers) =>
  members.filter(({ kind, agent }) => kind !== "old-lead" && !agent.archivedAt && !agent.archived);
/** The one activity rule for a lane (any live Lead, Brainstorm or worker running). Track rows, Exploring rows and the Selected card all read it. */
export const liveLaneRunning = (members: LaneMembers) =>
  liveLaneMembers(members).some(({ agent }) => agent.status === "running");
/** The one live-state rule for a lane: the track row, the Exploring row and the Selected card cannot disagree. */
export function liveLaneState(members: LaneMembers): typeof laneUrgency[number] {
  const live = liveLaneMembers(members);
  if (live.some((member) => countsAsNeedsYou(member, members))) return "Needs you";
  if (liveLaneRunning(members)) return "Running";
  return live.some(({ agent }) => agent.status === "error") ? "Error" : "Idle";
}

function liveLaneRows(views: readonly TeamView[], logs: Record<string, FeedEntry[]>) {
  return views.flatMap(({ team, lanes }) => {
    if (team.id === UNASSIGNED.id) return [];
    const events = new Map<string, FeedEntry>();
    for (const entry of logs[team.id] ?? []) {
      if (entry.type === "metric" || !entry.lane || !entry.text?.trim()) continue;
      const key = entry.lane.replace(/^@/, "").toLowerCase();
      const previous = events.get(key);
      if (!previous || entry.ts >= previous.ts) events.set(key, entry);
    }
    const bugsLaneId = resolveQuickBugsLane(team)?.id.toLowerCase();
    return lanes.flatMap(({ lane, lead, members }) => {
      const definition = team.lanes.find(item => item.id.toLowerCase() === lane.id.toLowerCase()) ?? lane;
      if (lane.id === "_other" || definition.state === "removed" || isHiddenLane(team, definition)) return [];
      const live = liveLaneMembers(members);
      const blockers = live.filter((member) => countsAsNeedsYou(member, members));
      const workers = live.filter(({ kind, agent }) => kind === "worker" && agent.status === "running");
      const running = liveLaneRunning(members);
      const errorAgents = live.filter(({ agent }) => agent.status === "error");
      const state = liveLaneState(members);
      const currentLead = lead && live.includes(lead) && lead.agent.status !== "closed" ? lead.agent : null;
      const job = currentLead?.labels?.job?.trim();
      const name = currentLead && agentDisplayName(currentLead, { hub: isHubLane(team, definition) });
      const leadLabel = job && name !== job && !name?.endsWith(` · ${job}`) ? [name, job].filter(Boolean).join(" · ") : name;
      const errorEntries = errorAgents.map((member, index) => {
        const who = agentDisplayName(member.agent);
        const why = member.agent.lastError?.trim() || member.attention?.reason?.trim();
        const message = why || "error";
        return [member, { key: member.agent.id || `error-${index}`, message, text: `${who}: ${message}` }] as const;
      });
      const errorByMember = new Map(errorEntries);
      const errors = errorEntries.map(([, entry]) => entry);
      const reasons = [...new Set(blockers.flatMap(member => {
        const reason = member.attention?.reason?.trim();
        if (!reason) return [];
        const err = errorByMember.get(member);
        return err && (err.message === reason || err.text === reason) ? [] : [reason];
      }))];
      const hub = isHubLane(team, definition);
      const bugs = Boolean(bugsLaneId && lane.id.toLowerCase() === bugsLaneId);
      const brainstorm = live.find(({ kind }) => kind === "brainstorm");
      const slot = hub
        ? (lead?.agent.status === "error" || lead?.attention?.tone === "error"
          || (currentLead && brainstorm?.agent.status !== "error" && brainstorm?.attention?.tone !== "error" && brainstorm?.agent.status !== "running"))
          ? "overlord" : "riffbot"
        : bugs ? "bugs" : null;
      return [{ projectId: team.id, laneId: lane.id, slot, state, running, leadLabel, workers, errors,
        reasons,
        event: [lane.id, definition.code?.replace(/^@/, ""), ...(definition.aliases ?? [])]
          .map(id => events.get(id?.toLowerCase() ?? ""))
          .reduce<FeedEntry | undefined>((latest, entry) => entry && (!latest || entry.ts > latest.ts) ? entry : latest, undefined) }];
    });
  }).sort((a, b) => laneUrgency.indexOf(a.state) - laneUrgency.indexOf(b.state));
}

const noLaneTarget = "No conversation for this lane yet.";

export function ShellV2PromiseTrack({ owner, project, pending, feed, stages, workspace, selected, setSelected, laneLabel, projectLabel, projectHeld, awakeViews = [], projectLogs = {}, onOpenLane, onOpenExploringLane, canOpenLane, exploringExpanded = false }: {
  exploringExpanded?: boolean;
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
  awakeViews?: readonly TeamView[];
  projectLogs?: Record<string, FeedEntry[]>;
  onOpenLane?: (projectId: string, laneId: string) => void;
  /** Opens an Exploring lane's own chat (RiffBot/Overlord), not the Desk's attention/audit-worker routing. */
  onOpenExploringLane?: (projectId: string, laneId: string) => void;
  canOpenLane?: (projectId: string, laneId: string) => boolean;
}) {
  const [proposalKey, setProposalKey] = useState<string | null>(null);
  const [approval, setApproval] = useState<ProposedSlot | null>(null);
  const [exploringOpen, setExploringOpen] = useState(false);
  const [exploringShown, setExploringShown] = useState(exploringExpanded);
  const gate = useLiveness(!!feed.status && !feed.error);
  const link = useRunnerLink();
  const track = cockpitTrack(owner ? feed.status : null, project?.id ?? null, owner ? pending.rows : []);
  const { hasScheduledWork, showSlots } = trackMode(owner ? feed.status : null, project?.id ?? null, owner ? pending.rows : []);
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const activeExplorations = hasScheduledWork ? views.flatMap(({ team, lanes }) => {
    if (project && project.id.toLowerCase() !== team.id.toLowerCase()) return [];
    return lanes.flatMap(({ lane, members }) => {
      const definition = team.lanes.find(item => item.id.toLowerCase() === lane.id.toLowerCase()) ?? lane;
      if (definition.state === "removed" || isHiddenLane(team, definition)) return [];
      const state = liveLaneState(members);
      return state === "Needs you" || state === "Running" ? [{ projectId: team.id, laneId: lane.id, state }] : [];
    });
  }) : [];
  const selectedLane = parseExploringLaneKey(selected);
  const selectedExists = !!selectedLane && views.some(({ team, lanes }) => team.id.toLowerCase() === selectedLane.projectId
    && (!project || project.id.toLowerCase() === selectedLane.projectId)
    && lanes.some(({ lane }) => {
      const definition = team.lanes.find(item => item.id.toLowerCase() === lane.id.toLowerCase()) ?? lane;
      return lane.id.toLowerCase() === selectedLane.laneId && definition.state !== "removed" && !isHiddenLane(team, definition);
    }));
  // A lane the registry marks removed or hidden never returns through stale stage data. Lanes the registry doesn't know stay.
  const laneGone = ({ projectId, laneId }: { projectId: string; laneId: string }) => {
    const team = views.find(view => view.team.id.toLowerCase() === projectId.toLowerCase())?.team;
    // A stage row under an old alias of a removed or hidden lane is gone too.
    const needle = laneId.toLowerCase();
    const definition = team?.lanes.find(item => item.id.toLowerCase() === needle)
      ?? team?.lanes.find(item => item.aliases?.some(alias => alias.toLowerCase() === needle));
    return !!team && !!definition && (definition.state === "removed" || isHiddenLane(team, definition));
  };
  const exploring = hasScheduledWork ? exploringLanes(feed.status, project?.id ?? null, stages, activeExplorations,
    selectedExists ? selectedLane : null, laneGone) : [];
  // The selected row always gets one of the visible slots, even when it sorts below the cut.
  const visibleExploring = exploringOpen ? exploring : exploring.slice(0, EXPLORING_VISIBLE);
  const selectedRow = exploring.findIndex(lane => exploringLaneKey(lane.projectId, lane.laneId) === selected);
  if (!exploringOpen && selectedRow >= EXPLORING_VISIBLE) visibleExploring[EXPLORING_VISIBLE - 1] = exploring[selectedRow];
  const liveLanes = owner && !showSlots ? liveLaneRows(project
    ? views.filter(({ team }) => team.id.toLowerCase() === project.id.toLowerCase())
    : awakeViews, projectLogs) : [];
  const live = liveLanes.length > 0;
  const empty = !showSlots && !live;
  const concept = owner && empty && !!feed.status && !feed.error && gate.known;
  const unknownTrack = owner && !!feed.status && !feed.error && !gate.known;
  const loadError = owner && !live && feed.error && !feed.status;
  const kickoffLabel = `kickoff scope above, ${track.growth} added since`;
  const spendTop = track.agentSpend[0]?.usd || 1;
  const hasTodayData = track.today.some(value => value !== null);
  const hasSpendData = track.usd !== null || track.capUsd !== null || track.agentSpend.length > 0;
  // Only numbers the feed really carries: unknown tiles and sections are hidden, a known zero still prints 0.
  const showFooter = owner && (hasTodayData || hasSpendData);
  const titleId = useId();
  const exploringTitle = useId();
  // Slot labels (Building, ready…) are cached scheduler states: without a confirmed link they are only "last known".
  const slotLabelNode = (slot: { state: string; label: string }) => gate.known || slot.state === "proposed" ? slot.label : <UnknownNote text={`last known: ${slot.label}`} />;
  const slotLabel = (slot: { state: string; label: string }) => gate.known || slot.state === "proposed" ? slot.label : `last known: ${slot.label}`;

  return <aside id="shell-v2-track" className="shell-v2-track" data-testid="shell-v2-track" aria-labelledby={titleId}
    data-read-only={!owner || undefined} data-empty={empty || undefined} data-compact-error={(workspace && loadError && empty) || undefined}>
    <div className="shell-v2-track-heading">
      <span className="shell-v2-track-grip" aria-hidden="true" />
      <h2 id={titleId}><UtilityIcon kind="promise-track" /> Promise track</h2>
      {live || concept ? <span className="shell-v2-station-badge">{live ? (gate.known ? "Live" : "Last known") : "Concept"}</span>
        : <span title={track.wave === null ? "Wave number unavailable" : undefined}>{track.wave === null ? "Wave —" : gate.known ? `Wave ${track.wave}` : `Wave ${track.wave} · last known`}</span>}
    </div>
    {unknownTrack && showSlots && <UnknownNote text="Status unknown: Built, Cards and Scope are hidden until the link is confirmed." />}
    {owner && feed.status && showSlots && gate.known && <div className="shell-v2-tiles shell-v2-track-summary" role="group" aria-label="Wave summary">
      <Tile label="Built" title="Share of scheduled cards landed" value={track.accepted ? `${Math.round(track.done / track.accepted * 100)}%` : null} />
      <Tile label="Cards" value={`${track.done}/${track.accepted}`} />
      <Tile label="Scope" title={track.growth === null ? "Kickoff scope unavailable" : "Cards added since kickoff"}
        value={track.growth === null ? null : track.growth ? `+${track.growth}` : "±0"} />
      <Tile label="Live" title="Active cards" value={gate.known ? track.active : null} />
    </div>}
    {concept ? <StationConceptCard description="Lane jobs and Promise cards will appear here as work is added." />
      : empty && <div className="shell-v2-track-empty">
        <span data-testid="shell-v2-track-empty">
          {unknownTrack ? <UnknownNote text="Status unknown: Promise cards appear here once the runner link is confirmed." /> : !owner ? "Promise progress is shown to the owner."
            : feed.error ? "Could not load Promise progress."
            : "Loading Promise progress…"}
        </span>
      </div>}
    {owner && (feed.error || pending.error || projectHeld) && <div className="shell-v2-track-notice">
      {projectHeld && <span>All held</span>}
      {feed.error && <button type="button" onClick={feed.refresh}>{loadError ? "Retry" : "Retry progress refresh"}</button>}
      {pending.error && <button type="button" onClick={pending.refresh}>Retry proposals</button>}
    </div>}
    {live && <>
      <div className="shell-v2-tiles">
        <Tile label="Lanes" title="Lanes with live work" value={gate.known ? liveLanes.length : null} />
        <Tile label="Active" title="Lanes with running leads or workers" value={gate.known ? liveLanes.filter(lane => lane.running).length : null} />
        <Tile label="Workers" title="Workers in flight" value={gate.known ? liveLanes.reduce((count, lane) => count + lane.workers.length, 0) : null} />
        <Tile label="Blocked" title="Lanes that need you" value={gate.known ? liveLanes.filter(lane => lane.state === "Needs you").length : null} />
      </div>
      <ol className="shell-v2-slots shell-v2-live-lanes" aria-label="Live lanes" onKeyDown={moveSlotFocus}>
        {liveLanes.map(({ projectId, laneId, slot, state, leadLabel, workers, errors, reasons, event }) => {
          const key = exploringLaneKey(projectId, laneId);
          const pressed = selected === key;
          const name = [laneLabel(projectId, laneId), !project && (projectLabel?.(projectId) ?? projectId)].filter(Boolean).join(" · ");
          const workerSummary = workers.length ? `${gate.known ? "" : "last known: "}${workers.length} ${workers.length === 1 ? "worker" : "workers"} in flight` : "";
          const workerTitles = workers.map(({ agent }) => agentDisplayName(agent)).filter(Boolean).join(" · ");
          const detail = [leadLabel, workerSummary].filter(Boolean).join(" · ");
          const hasSummary = Boolean(detail || reasons.length > 0 || errors.length > 0 || event);
          return <li key={key} className="shell-v2-track-row" data-state={state} data-open={pressed || undefined}
            data-testid="shell-v2-live-lane">
            <button type="button" className="shell-v2-slot-toggle" aria-pressed={pressed} title={name}
              onClick={() => setSelected(pressed ? null : key)}>
              <span className="shell-v2-slot-title">{name}</span>
              <span className="shell-v2-slot-chip">{gate.known ? state : <UnknownNote text={`last known: ${state}`} />}</span>
            </button>
            {(hasSummary || pressed) && <div className="shell-v2-live-lane-detail">
              {detail && <p title={detail}>{detail}</p>}
              {reasons.map(reason => <p key={reason} title={reason}>{reason}</p>)}
              {errors.map(({ key: errKey, text }) => <p key={errKey} className="shell-v2-live-lane-error" title={text}>{text}</p>)}
              {event && <p title={event.text}>{event.text}</p>}
              {pressed && <div className="shell-v2-live-lane-inspector" data-testid="shell-v2-live-lane-inspector">
                {workerTitles ? <><p>{`Status: ${gate.known ? state : `last known: ${state}`}`}</p><p>{workerTitles}</p></>
                  : <p>{`Status: ${gate.known ? state : `last known: ${state}`}`}{!leadLabel ? (gate.known ? " · No active lead" : " · no lead known") : ""} · {gate.known ? "0 workers in flight" : <UnknownNote text="workers: status unknown" />}</p>}
                {onOpenLane && canOpenLane && !canOpenLane(projectId, laneId) && <button type="button" className="shell-v2-open-lane" data-testid="shell-v2-live-lane-open-disabled" disabled title={noLaneTarget}>Open lane</button>}
                {onOpenLane && (!canOpenLane || canOpenLane(projectId, laneId)) && <a className="shell-v2-open-lane" data-testid="shell-v2-live-lane-open"
                  href={slot
                    ? `?team=${encodeURIComponent(projectId)}&slot=${encodeURIComponent(slot)}`
                    : `?team=${encodeURIComponent(projectId)}&lane=${encodeURIComponent(laneId)}`}
                  onClick={event => { event.preventDefault(); onOpenLane(projectId, laneId); }}>Open lane</a>}
              </div>}
            </div>}
          </li>;
        })}
      </ol>
    </>}
    {showSlots && <ol className="shell-v2-slots" aria-label="Promise cards" onKeyDown={moveSlotFocus}>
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
              aria-label={`${slot.title} · ${location} · ${slotLabel(slot)}`} title={`${slot.title} · ${location}`} onClick={toggle}>
              <span className="shell-v2-slot-number" aria-hidden="true">{index + 1}</span>
              <span className="shell-v2-slot-title">{slot.title}</span>
              {expanded ? <span className="shell-v2-slot-chip">{slotLabelNode(slot)}</span>
                : slot.state === "proposed" ? <span className="shell-v2-slot-meta">{slot.cost === null ? "Cost —" : formatUsd(slot.cost)}</span>
                : slot.state === "later" || slot.state === "held" || slot.state === "parked" || slot.state === "ready" || slot.state === "unknown" || !gate.known
                  ? <span className="shell-v2-slot-meta">{slotLabelNode(slot)}</span>
                  : <>
                    {slot.now.map(row => <AgentMark key={row.agent} agent={row.agent} />)}
                    <Segments slot={slot} />
                  </>}
            </button>
            {expanded && <SlotDetail slot={slot} stamp={gate.known && slot.state !== "proposed" ? stampFor(slot.work, feed.status?.promises) : null} onApprove={setApproval}
              openLane={slot.state !== "proposed" && onOpenLane && (!canOpenLane || canOpenLane(projectId, laneId)) ? () => onOpenLane(projectId, laneId) : undefined} />}
          </li>
          {track.kickoffAfter === slot.key && <li className="shell-v2-kickoff">{kickoffLabel}</li>}
        </Fragment>;
      })}
    </ol>}
    {exploring.length > 0 && <section className="shell-v2-exploring" aria-labelledby={exploringTitle}>
      <h3 id={exploringTitle}><button type="button" className="shell-v2-exploring-head" aria-expanded={exploringShown}
        onClick={() => setExploringShown(open => !open)}>Exploring · {exploring.length} <span aria-hidden="true">{exploringShown ? "▾" : "▸"}</span></button></h3>
      {exploringShown && <ul>
        {visibleExploring.map(({ projectId, laneId, stage, state }) => {
          const key = exploringLaneKey(projectId, laneId);
          const name = laneLabel(projectId, laneId);
          const code = `@${laneId}`;
          const location = project ? code : `${code} · ${projectLabel?.(projectId) ?? projectId}`;
          const title = `${name} · ${location}${stage === "unknown" ? "" : ` · ${explorationStages[stage]}`} · ${gate.known ? state : `last known: ${state}`}`;
          const card = <>
            <span className="shell-v2-exploring-glyph" aria-hidden={state === "Exploring"}
              aria-label={state === "Exploring" ? undefined : gate.known ? state : `last known: ${state}`} role="img" />
            <span className="shell-v2-exploring-label"><b>{name}</b><small>{location}</small></span>
            {stage !== "unknown" && <span className="shell-v2-exploring-stage">{explorationStages[stage]}</span>}
          </>;
          return <li key={key}>
            <button type="button" className="shell-v2-exploring-card" data-state={state}
              aria-pressed={selected === key} title={title}
              onClick={() => { setProposalKey(null); setSelected(selected === key ? null : key); }}>
              {card}
            </button>
            {selected === key && <div className="shell-v2-live-lane-inspector" data-testid="shell-v2-exploring-inspector">
              <p>{gate.known ? state : `last known: ${state}`}{stage !== "unknown" ? ` · ${explorationStages[stage]}` : ""}</p>
              {onOpenLane && canOpenLane && !canOpenLane(projectId, laneId) && <button type="button" className="shell-v2-open-lane" data-testid="shell-v2-exploring-open-disabled" disabled title={noLaneTarget}>Open lane</button>}
              {onOpenLane && (!canOpenLane || canOpenLane(projectId, laneId)) && <a className="shell-v2-open-lane" data-testid="shell-v2-exploring-open"
                href={`?team=${encodeURIComponent(projectId)}&lane=${encodeURIComponent(laneId)}`}
                onClick={event => { event.preventDefault(); (onOpenExploringLane ?? onOpenLane)?.(projectId, laneId); }}>Open lane</a>}
            </div>}
          </li>;
        })}
        {exploring.length > EXPLORING_VISIBLE && <li className="shell-v2-exploring-more">
          <button type="button" aria-expanded={exploringOpen} onClick={() => setExploringOpen(open => !open)}>
            {exploringOpen ? "Show fewer" : `+${exploring.length - EXPLORING_VISIBLE} more`}</button></li>}
      </ul>}
    </section>}
    {showFooter && <footer className="shell-v2-track-spend">
      {hasTodayData && <>
        <h3>Today</h3>
        <div className="shell-v2-tiles">{["Landed", "Hits fixed", "Decided"].flatMap((label, index) =>
          track.today[index] === null ? [] : [<Tile key={label} label={label} value={track.today[index]} />])}</div>
      </>}
      {hasSpendData && <>
        <div className="shell-v2-spend-head"><h3>Spend</h3>
          {(track.usd !== null || track.capUsd !== null) && <span>
            {track.usd !== null ? formatUsd(track.usd) : "Cap"}{track.capUsd !== null && `${track.usd !== null ? " of" : ""} ${formatUsd(track.capUsd)}`}
          </span>}</div>
        {track.agentSpend.length ? <div className="shell-v2-track-agents">
          {track.agentSpend.map(row => <div className="shell-v2-agent-spend" key={row.agent}>
            <AgentMark agent={row.agent} />
            <span className="shell-v2-agent-name" title={row.agent}>{row.agent}</span>
            <meter min={0} max={spendTop} value={row.usd} aria-label={`${row.agent} spend`} />
            <span className="shell-v2-agent-cost">{formatUsd(row.usd)}</span>
          </div>)}
        </div> : null}
      </>}
    </footer>}
    {approval && owner && <ApprovalDialog slot={approval} close={() => setApproval(null)}
      refresh={() => { pending.refresh(); feed.refresh(); }} />}
  </aside>;
}
