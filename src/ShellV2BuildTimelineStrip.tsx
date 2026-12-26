import { useEffect, useRef, useSyncExternalStore } from "react";
import { isCountedAttention } from "./attentionItems";
import { needsYouReason, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import type { ProposedSlot, SchedulerStatus, SchedulerWork } from "./shellV2Logic";
import { RIGHT_STACK_DECISION_LIMIT, rightStackDecisions } from "./shellV2RightStackLogic";
import { countsAsNeedsYou, isHiddenLane, type TeamView } from "./teams";
import { holdReason, workWaitsOnOwner } from "./timelineBoardLogic";
import { derived, subscribeTree } from "./ui";
import { openDecideAt } from "./decideLink";
import { plainOwnerReason } from "./featureTimelineTiming";
import { readSkin } from "./skin";
import { runningCopy, liveRunning, liveClaim, lastKnownCopy, type RunnerLink } from "./workingSignalLogic";
import { UnknownNote, useRunnerLink } from "./WorkingSignal";

const readViews = () => derived().views;

export type BuildFlowState = "active" | "queued" | "gated";
export type BuildFlowNode = {
  id: string;
  laneId: string;
  laneName: string;
  title: string;
  state: BuildFlowState;
  label: string;
};
export type BuildNeed = {
  id: string;
  projectId?: string;
  projectName?: string;
  laneId: string;
  laneName: string;
  title: string;
  reason: string;
  /** Blocked work only: the recorded reason in plain words, absent when none was recorded. */
  blockReason?: string;
  /** Blocked work only: the reason as recorded, when the plain wording leaves part of it out. */
  blockDetail?: string;
  workId?: string;
  since?: number;
  agentIds?: string[];
};
export type BuildPageModel = {
  nodes: BuildFlowNode[];
  slices: BuildFlowNode[];
  shipped: BuildFlowNode[];
  needs: BuildNeed[];
  /** Lanes with active work slices (a lane count, not an agent count). */
  building: number;
  /** Runner-confirmed running agents (an agent count). */
  running: number;
  loading: boolean;
  /** True when the scheduler read failed (unavailable), distinct from initial load (`loading`). */
  unavailable?: boolean;
  /** No live scheduler claim: snapshot missing/errored or the runner link is not up. */
  unknown: boolean;
  /** Runner link the model was built under; anything but "up" means scheduler state is last known, not live. */
  link: RunnerLink;
};

type Lane = { id: string; name: string };
type ModelInput = {
  projectId: string;
  owner: boolean;
  status: SchedulerStatus | null;
  /** The last scheduler read failed: the retained snapshot is stale, so it makes no live claim. */
  error?: boolean;
  lanes: readonly Lane[];
  proposal?: ProposedSlot;
};

const text = (value: string | null | undefined) => value?.trim() || "";
const workTitle = (work: SchedulerWork) => text(work.nextAction) || text(work.promiseRef) || work.workId;
const stateLabel = (state: string) => ({
  active: "Building",
  queued: "Queued",
  blocked: "Gated",
  done: "Shipped",
  "evidence-ready": "Ready",
  ready: "Ready",
  held: "Held",
  parked: "Parked",
} as Record<string, string>)[state] ?? state.replaceAll("-", " ");

function flowState(work: SchedulerWork): BuildFlowState | "shipped" {
  if (work.state === "active") return "active";
  if (work.state === "blocked") return "gated";
  if (work.state === "done") return "shipped";
  return "queued";
}

function makeNode(work: SchedulerWork, laneName: string): BuildFlowNode {
  const state = flowState(work);
  return {
    id: `${state === "gated" ? "blocked" : "work"}:${work.workId}`, // a blocked promise has the same id as its entry in the rail's Needs you
    laneId: work.lane,
    laneName,
    title: workTitle(work),
    state: state === "shipped" ? "queued" : state,
    label: stateLabel(work.state),
  };
}

function laneDefinitions(view: TeamView | undefined, lanes: readonly Lane[]) {
  const names = new Map(lanes.map(lane => [lane.id.toLowerCase(), lane.name || lane.id]));
  for (const lane of view?.team.lanes ?? []) {
    if (!names.has(lane.id.toLowerCase())) names.set(lane.id.toLowerCase(), lane.name || lane.id);
  }
  const visible = (laneId: string) => {
    const definition = view?.team.lanes.find(lane => lane.id.toLowerCase() === laneId.toLowerCase());
    return !definition || (definition.state !== "removed" && !isHiddenLane(view?.team ?? { id: "", lanes: [] }, definition));
  };
  return { names, visible };
}

function decisionNeed(item: DecisionItem, laneName: (id: string) => string): BuildNeed {
  return {
    id: `decision:${item.id}`,
    laneId: item.lane,
    laneName: laneName(item.lane),
    title: item.ask,
    reason: text(item.decides) || "Owner decision required",
  };
}

function attentionNeed(row: NeedsYouRow, laneName: (id: string) => string): BuildNeed {
  return {
    id: `attention:${row.item.id}`,
    laneId: row.member.laneId ?? "",
    laneName: row.lane || laneName(row.member.laneId ?? ""),
    title: row.who,
    reason: needsYouReason(row.item),
  };
}

/** Blocked scheduler promises for one project, in the same shape as the old right rail's `blocked:` cards. */
export function blockedWorkNeeds(
  projectId: string,
  status: SchedulerStatus | null,
  view: TeamView | undefined,
  lanes: readonly Lane[] = [],
): BuildNeed[] {
  const project = projectId.toLowerCase();
  const { names, visible } = laneDefinitions(view, lanes);
  const laneName = (id: string) => names.get(id.toLowerCase()) || id;
  const out: BuildNeed[] = [];
  for (const item of status?.work ?? []) {
    if (item.project.toLowerCase() !== project || !visible(item.lane) || item.state !== "blocked") continue;
    const node = makeNode(item, laneName(item.lane));
    const recorded = text(item.blockReason);
    const plain = recorded && plainOwnerReason(recorded, undefined, { oldLook: !readSkin() });
    out.push({
      id: `blocked:${item.workId}`,
      projectId: view?.team.id ?? projectId,
      projectName: view?.team.name || view?.team.id || projectId,
      laneId: item.lane,
      laneName: node.laneName,
      title: node.title,
      reason: text(item.promiseRef) || "Promise blocked — owner action required",
      ...(plain ? { blockReason: plain } : {}),
      ...(plain && plain !== recorded && /\s/.test(recorded) ? { blockDetail: recorded } : {}),
    });
  }
  return out;
}

/** Held scheduler work waiting on the owner to resume it (same rule as the Timeline). */
export function heldWorkNeeds(
  projectId: string,
  status: SchedulerStatus | null,
  view: TeamView | undefined,
  lanes: readonly Lane[] = [],
): BuildNeed[] {
  const project = projectId.toLowerCase();
  const { names } = laneDefinitions(view, lanes);
  const laneName = (id: string) => names.get(id.toLowerCase()) || id;
  const out: BuildNeed[] = [];
  for (const item of status?.work ?? []) {
    if (item.project.toLowerCase() !== project || !workWaitsOnOwner(item)) continue;
    const node = makeNode(item, laneName(item.lane));
    const heldRaw = item.heldAt || item.updatedAt || item.createdAt || "";
    const parsedTs = heldRaw ? Date.parse(heldRaw) : Number.NaN;
    const agentIds = Array.from(new Set(
      (item.dispatch?.attempts ?? [])
        .map(att => att?.agentId)
        .filter((id): id is string => typeof id === "string" && id.length > 0),
    ));
    out.push({
      id: `held:${item.workId}`,
      workId: item.workId,
      projectId: view?.team.id ?? projectId,
      projectName: view?.team.name || view?.team.id || projectId,
      laneId: item.lane,
      laneName: node.laneName,
      title: node.title,
      reason: holdReason(item, "held") || text(item.blockReason) || "On hold — waiting for your resume",
      ...(Number.isFinite(parsedTs) && parsedTs > 0 ? { since: parsedTs } : {}),
      ...(agentIds.length > 0 ? { agentIds } : {}),
    });
  }
  return out;
}

export function modelFor(input: ModelInput, view: TeamView | undefined, decisions: readonly DecisionItem[], attention: NeedsYouRow[], link: RunnerLink = "up"): BuildPageModel {
  const { projectId, status, lanes, proposal } = input;
  const project = projectId.toLowerCase();
  const { names, visible } = laneDefinitions(view, lanes);
  const laneName = (id: string) => names.get(id.toLowerCase()) || id;
  const work = (status?.work ?? []).filter(item => item.project.toLowerCase() === project && visible(item.lane));
  // No scheduler snapshot (status unavailable) is as stale as a down link: neither may claim "Building".
  const isLive = link === "up" && !!status && !input.error;
  const nodes: BuildFlowNode[] = [];
  // Original (pre-unknown) label per node: the Active/Ready list filters on it, then the unknown copy is applied.
  const original = new Map<BuildFlowNode, string>();
  const shipped: BuildFlowNode[] = [];
  const needs: BuildNeed[] = [];
  const activeWorkLanes = new Set<string>();
  const blockedWorkLanes = new Set<string>();

  const blockedNeeds = blockedWorkNeeds(projectId, status, view, lanes);
  const blockedById = new Map(blockedNeeds.map(item => [item.id, item]));
  for (const item of work) {
    const node = makeNode(item, laneName(item.lane));
    original.set(node, node.label);
    if (!isLive && node.state === "active") node.label = "Status unknown";
    else if (!isLive && item.state !== "done") node.label = `last known: ${node.label.toLowerCase()}`;
    if (item.state === "done") {
      shipped.push(node);
      continue;
    }
    if (node.state === "active" && !isLive) activeWorkLanes.add(item.lane.toLowerCase());
    if (node.state === "gated") {
      blockedWorkLanes.add(item.lane.toLowerCase());
      const need = blockedById.get(node.id);
      if (need) needs.push(need);
    }
    nodes.push(node);
  }

  const live = new Map<string, { running: number; gated: boolean; reason?: string }>();
  for (const laneView of view?.lanes ?? []) {
    const laneId = laneView.lane.id;
    if (!visible(laneId)) continue;
    for (const member of laneView.members) {
      if (member.kind === "old-lead" || member.agent.archivedAt || member.agent.archived) continue;
      const key = laneId.toLowerCase();
      const state = live.get(key) ?? { running: 0, gated: false };
      if (countsAsNeedsYou(member, laneView.members)) {
        state.gated = true;
        state.reason ||= member.attention?.reason?.trim() || undefined;
      } else if (member.agent.status === "running") state.running += 1;
      live.set(key, state);
    }
  }

  // "Building" means a running agent in the lane; a scheduler-only active row reads "queued for build".
  if (isLive) for (const node of nodes) {
    if (node.state !== "active" || !node.id.startsWith("work:")) continue;
    const key = node.laneId.toLowerCase();
    if ((live.get(key)?.running ?? 0) > 0) activeWorkLanes.add(key);
    else node.label = "Queued for build";
  }

  for (const [key, state] of live) {
    const laneId = view?.lanes.find(item => item.lane.id.toLowerCase() === key)?.lane.id ?? key;
    // Cached roster members make no live claim once the runner link is not up.
    if (isLive && state.running > 0 && !activeWorkLanes.has(key)) {
      nodes.push({
        id: `live:${key}`,
        laneId,
        laneName: laneName(laneId),
        title: `${state.running} ${state.running === 1 ? "agent" : "agents"} in flight`,
        state: "active",
        label: "Building",
      });
      activeWorkLanes.add(key);
    }
    const decisionAskers = new Set(decisions.map(d => d.asker?.id ?? d.askerId).filter((id): id is string => Boolean(id)));
    if (state.gated && !blockedWorkLanes.has(key)) {
      const laneRow = attention.find(row =>
        (row.member.laneId ?? "").toLowerCase() === key
        && !row.chatDecisionId
        && (row.item.kind !== "label" || !decisionAskers.has(row.item.agent.id)));
      nodes.push({
        id: laneRow ? `attention:${laneRow.item.id}` : `gate:${key}`,
        laneId,
        laneName: laneName(laneId),
        title: state.reason || laneRow?.who || "Lane needs an owner decision",
        state: "gated",
        label: "Gated",
      });
    }
  }

  for (const item of decisions) {
    const need = decisionNeed(item, laneName);
    needs.push(need);
    nodes.push({ ...need, state: "gated", label: "Gated" });
  }
  for (const row of attention) {
    const need = attentionNeed(row, laneName);
    needs.push(need);
  }
  if (proposal) {
    const need: BuildNeed = {
      id: proposal.key.startsWith("proposal:") ? proposal.key : `proposal:${proposal.key}`,
      laneId: proposal.row.laneId,
      laneName: laneName(proposal.row.laneId),
      title: proposal.title,
      reason: "Promise approval required",
    };
    needs.push(need);
    nodes.push({ ...need, state: "gated", label: "Gated" });
  }

  const rank: Record<BuildFlowState, number> = { gated: 0, active: 1, queued: 2 };
  nodes.sort((a, b) => rank[a.state] - rank[b.state]);
  const slices = nodes.filter(node => node.state === "active"
    || (node.state === "queued" && ["Queued", "Ready"].includes(original.get(node) ?? node.label)));
  // Stale status makes no live claim: queued rows keep their place but read "last known: ready/queued" (set in the loop above).
  return {
    nodes,
    slices,
    shipped: shipped.reverse(),
    needs,
    building: activeWorkLanes.size,
    running: isLive ? view?.running ?? 0 : 0,
    loading: !status && !input.error,
    unavailable: !!input.error,
    unknown: !isLive,
    link,
  };
}

export function useBuildPageModel(input: ModelInput): BuildPageModel {
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const openDecisions = useOpenDecisions();
  const link = useRunnerLink();
  const project = input.projectId.toLowerCase();
  const view = views.find(item => item.team.id.toLowerCase() === project);
  const decisions = input.owner ? rightStackDecisions(openDecisions, input.projectId) : [];
  const attention = input.owner && view
    ? needsYouRows([view], Date.now()).filter(({ item }) => isCountedAttention(item))
    : [];
  return modelFor(input, view, decisions, attention, link);
}

export function BuildStationIcon({ kind, size = 20 }: { kind: "broken-link" | "needs-you"; size?: 16 | 20 }) {
  const base = `/ui/station-icons-b/${kind}-${size}`;
  return <span className="shell-v2-build-station-icon" data-icon={kind} aria-hidden="true">
    <img className="shell-v2-build-icon-dark" src={`${base}-dark.png`}
      srcSet={`${base}-dark.png 1x, ${base}-dark@2x.png 2x`} width={size} height={size} alt="" />
    <img className="shell-v2-build-icon-light" src={`${base}-light.png`}
      srcSet={`${base}-light.png 1x, ${base}-light@2x.png 2x`} width={size} height={size} alt="" />
  </span>;
}

type FlowTile = { kind: "node"; node: BuildFlowNode } | { kind: "overflow"; count: number };
/** One tile per node, each linking to its own rail row. Decisions past the rail's list limit have no row to open: they share one "Open Needs you (N)" tile. */
function flowTiles(nodes: readonly BuildFlowNode[]): FlowTile[] {
  const tiles: FlowTile[] = [];
  let decisions = 0;
  let overflow = 0;
  for (const node of nodes) {
    if (node.id.startsWith("decision:") && ++decisions > RIGHT_STACK_DECISION_LIMIT) {
      if (!overflow++) tiles.push({ kind: "overflow", count: 0 });
      continue;
    }
    tiles.push({ kind: "node", node });
  }
  return tiles.map(tile => tile.kind === "overflow" ? { ...tile, count: overflow } : tile);
}

/** Scheduler snapshot missing or errored with the link up: no "building" claim, retained lanes are labelled last known. */
export const statusUnknownCopy = (lanes: number) => lanes > 0 ? `Status unknown · last known: ${lanes} ${lanes === 1 ? "lane" : "lanes"}` : "Status unknown";

export function ShellV2BuildTimelineStrip({ model, onOpenLane, onOpenDecide }: {
  model: BuildPageModel;
  onRefresh?: () => void;
  onOpenLane: (laneId: string) => void;
  onOpenDecide?: (needId?: string) => void;
}) {
  const openDecide = (needId?: string) => {
    if (onOpenDecide) onOpenDecide(needId);
    else openDecideAt(needId);
  };
  const flowRef = useRef<HTMLOListElement>(null);
  const tiles = flowTiles(model.nodes);
  const link = useRunnerLink();
  const runningNow = liveRunning(model.running, link);
  const lanesClaim = liveClaim(link, model.building);
  const lanesBuilding = lanesClaim.n;
  const stale = link !== "up";
  const noSnapshot = model.loading || Boolean(model.unavailable);
  const presenceCopy = model.unavailable
    ? statusUnknownCopy(model.building)
    : stale
      ? lastKnownCopy(link, lanesClaim.lastKnown)
      : model.loading
        ? "Loading status…"
        : runningCopy(lanesBuilding, runningNow);
  useEffect(() => {
    const flow = flowRef.current;
    if (!flow) return;
    const updateEdges = () => {
      const offset = Math.abs(flow.scrollLeft);
      flow.toggleAttribute("data-more-before", offset > 1);
      flow.toggleAttribute("data-more-after", flow.scrollWidth - flow.clientWidth - offset > 1);
    };
    const observer = new ResizeObserver(updateEdges);
    observer.observe(flow);
    flow.addEventListener("scroll", updateEdges, { passive: true });
    updateEdges();
    return () => {
      observer.disconnect();
      flow.removeEventListener("scroll", updateEdges);
    };
  }, [model.nodes.length]);

  return <section className="shell-v2-build-timeline" aria-label="Build timeline" data-testid="shell-v2-build-timeline">
    <header className="shell-v2-build-timeline-header">
      <h2>Build flow</h2>
      <div className="shell-v2-build-status-actions">
        <div className="shell-v2-build-presence" data-quiet={!noSnapshot && !stale && lanesBuilding === 0 && runningNow === 0 || undefined}
          data-offline={stale || undefined} data-warn={noSnapshot || stale || undefined}
          data-unknown={noSnapshot || stale || undefined}
          data-testid="shell-v2-build-presence" role="status" aria-live="polite">
          <span className="shell-v2-build-presence-dot" aria-hidden="true" />
          <strong>{presenceCopy}</strong>
          {!noSnapshot && !stale && lanesBuilding + runningNow > 0 && <span>{model.slices.filter(node => node.state === "queued").length} ready</span>}
        </div>
      </div>
    </header>
    {model.nodes.length ? <ol ref={flowRef} className="shell-v2-build-flow" aria-label="Gated, active and queued slices">
      {tiles.map(tile => {
        if (tile.kind === "overflow") {
          return <li key="needs-overflow" data-state="gated" data-testid="shell-v2-build-node-gated">
            <button type="button" title={`${tile.count} more waiting decisions — Open in Decide`}
              aria-label={`Open in Decide (${tile.count})`} onClick={() => openDecide()}>
              <BuildStationIcon kind="broken-link" />
              <span className="shell-v2-build-node-copy"><strong>Open in Decide ({tile.count})</strong></span>
            </button>
          </li>;
        }
        const { node } = tile;
        const gated = node.state === "gated";
        const needId = node.id.startsWith("decision:")
          ? node.id.slice("decision:".length)
          : (node.id.startsWith("blocked:") || node.id.startsWith("proposal:") || node.id.startsWith("attention:"))
            ? node.id
            : undefined;
        const hasDecideTarget = Boolean(needId);
        return <li key={node.id} data-state={node.state} data-stale={node.state === "active" && (stale || model.loading) || undefined} data-unknown={!gated && model.unknown || undefined} data-testid={`shell-v2-build-node-${node.state}`}>
        <button type="button" title={hasDecideTarget ? `${node.laneName} · ${node.title} — Open in Decide` : `${node.laneName} · ${node.title} · ${node.label}`}
          aria-label={hasDecideTarget ? `${node.laneName} · ${node.title} · Gated — Open in Decide` : `${node.laneName} · ${node.title} · ${node.label}`}
          onClick={() => hasDecideTarget ? openDecide(needId) : onOpenLane(node.laneId)}>
          {gated ? <BuildStationIcon kind="broken-link" /> : <span className="shell-v2-build-node-dot" aria-hidden="true" />}
          <span className="shell-v2-build-node-copy">
            <span className="shell-v2-build-node-lane">{node.laneName}</span>
            <strong title={node.title}>{node.title}</strong>
          </span>
          <span className="shell-v2-build-node-state">{hasDecideTarget ? "Open in Decide" : node.label}</span>
        </button>
      </li>;
      })}
    </ol> : <div className="shell-v2-build-flow-empty">
      {model.loading && !stale
        ? <UnknownNote text="Loading build status…" testId="shell-v2-build-flow-unknown" />
        : model.unknown
          ? <UnknownNote text="Status unknown: cannot tell what is active or queued." testId="shell-v2-build-flow-unknown" />
          : <span>No active, queued, or gated slices.</span>}
    </div>}
  </section>;
}
