import { useEffect, useRef, useSyncExternalStore } from "react";
import { isCountedAttention } from "./attentionItems";
import { needsYouReason, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import type { ProposedSlot, SchedulerStatus, SchedulerWork } from "./shellV2Logic";
import { rightStackDecisions } from "./shellV2RightStackLogic";
import { countsAsNeedsYou, isHiddenLane, type TeamView } from "./teams";
import { derived, subscribeTree } from "./ui";
import { runningCopy, liveRunning, lastKnownCopy, type RunnerLink } from "./workingSignal";
import { useRunnerLink } from "./WorkingSignal";
import { UtilityIcon } from "./utilityIcons";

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
  laneId: string;
  laneName: string;
  title: string;
  reason: string;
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
  /** Runner link the model was built under; anything but "up" means scheduler state is last known, not live. */
  link: RunnerLink;
};

type Lane = { id: string; name: string };
type ModelInput = {
  projectId: string;
  owner: boolean;
  status: SchedulerStatus | null;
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
    id: `work:${work.workId}`,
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

export function modelFor(input: ModelInput, view: TeamView | undefined, decisions: readonly DecisionItem[], attention: NeedsYouRow[], link: RunnerLink = "up"): BuildPageModel {
  const { projectId, status, lanes, proposal } = input;
  const project = projectId.toLowerCase();
  const { names, visible } = laneDefinitions(view, lanes);
  const laneName = (id: string) => names.get(id.toLowerCase()) || id;
  const work = (status?.work ?? []).filter(item => item.project.toLowerCase() === project && visible(item.lane));
  const isLive = link === "up";
  const nodes: BuildFlowNode[] = [];
  const shipped: BuildFlowNode[] = [];
  const needs: BuildNeed[] = [];
  const activeWorkLanes = new Set<string>();
  const blockedWorkLanes = new Set<string>();

  for (const item of work) {
    const node = makeNode(item, laneName(item.lane));
    if (!isLive && node.state === "active") node.label = "Last known: Building";
    if (item.state === "done") {
      shipped.push(node);
      continue;
    }
    if (node.state === "active") activeWorkLanes.add(item.lane.toLowerCase());
    if (node.state === "gated") {
      blockedWorkLanes.add(item.lane.toLowerCase());
      needs.push({
        id: `blocked:${item.workId}`,
        laneId: item.lane,
        laneName: node.laneName,
        title: node.title,
        reason: text(item.promiseRef) || "Promise blocked — owner action required",
      });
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
      if (countsAsNeedsYou(member)) {
        state.gated = true;
        state.reason ||= member.attention?.reason?.trim() || undefined;
      } else if (member.agent.status === "running") state.running += 1;
      live.set(key, state);
    }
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
    if (state.gated && !blockedWorkLanes.has(key)) {
      nodes.push({
        id: `gate:${key}`,
        laneId,
        laneName: laneName(laneId),
        title: state.reason || "Lane needs an owner decision",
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
      id: `proposal:${proposal.key}`,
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
  return {
    nodes,
    slices: nodes.filter(node => node.state === "active"
      || (node.state === "queued" && ["Queued", "Ready"].includes(node.label))),
    shipped: shipped.reverse(),
    needs,
    building: activeWorkLanes.size,
    running: isLive ? view?.running ?? 0 : 0,
    loading: !status,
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

export function ShellV2BuildTimelineStrip({ model, onRefresh, onOpenLane, onOpenDecide }: {
  model: BuildPageModel;
  onRefresh: () => void;
  onOpenLane: (laneId: string) => void;
  onOpenDecide: () => void;
}) {
  const flowRef = useRef<HTMLOListElement>(null);
  const gatedCount = model.nodes.filter(node => node.state === "gated").length;
  const link = useRunnerLink();
  const runningNow = liveRunning(model.running, link);
  const lanesBuilding = model.building;
  const stale = link !== "up";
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
        <div className="shell-v2-build-presence" data-quiet={!model.loading && !stale && lanesBuilding === 0 && runningNow === 0 || undefined}
          data-offline={stale || undefined}
          data-testid="shell-v2-build-presence" role="status" aria-live="polite">
          <span className="shell-v2-build-presence-dot" aria-hidden="true" />
          <strong>{model.loading ? "Build status unavailable" : stale ? lastKnownCopy(link, lanesBuilding) : runningCopy(lanesBuilding, runningNow)}</strong>
          {!model.loading && !stale && lanesBuilding + runningNow > 0 && <span>{model.slices.filter(node => node.state === "queued").length} ready</span>}
        </div>
        {gatedCount > 0 && <button type="button" className="shell-v2-build-gated-chip" onClick={onOpenDecide}>
          <UtilityIcon kind="warn" /> {gatedCount} gated <span aria-hidden="true">→</span> Decide
        </button>}
        {model.loading && <button type="button" onClick={onRefresh}>Retry</button>}
      </div>
    </header>
    {model.nodes.length ? <ol ref={flowRef} className="shell-v2-build-flow" aria-label="Gated, active and queued slices">
      {model.nodes.map(node => <li key={node.id} data-state={node.state} data-testid={`shell-v2-build-node-${node.state}`}>
        <button type="button" title={`${node.laneName} · ${node.title} · ${node.label}`}
          aria-label={node.state === "gated" ? `${node.laneName} · ${node.title} · Gated — open Decide` : `${node.laneName} · ${node.title} · ${node.label}`}
          onClick={() => node.state === "gated" ? onOpenDecide() : onOpenLane(node.laneId)}>
          {node.state === "gated" ? <BuildStationIcon kind="broken-link" /> : <span className="shell-v2-build-node-dot" aria-hidden="true" />}
          <span className="shell-v2-build-node-copy">
            <span className="shell-v2-build-node-lane">{node.laneName}</span>
            <strong>{node.title}</strong>
          </span>
          <span className="shell-v2-build-node-state">{node.label}</span>
        </button>
      </li>)}
    </ol> : <div className="shell-v2-build-flow-empty">
      <span>{model.loading ? "No scheduler snapshot yet." : "No active, queued, or gated slices."}</span>
    </div>}
  </section>;
}
