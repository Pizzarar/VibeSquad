import { useCallback, useEffect, useMemo, useState } from "react";
import { publishAttention } from "./shellV2AttentionCounts";
import { isCountedAttention, withoutChatDecisionMirrors } from "./attentionItems";
import { cockpitNeeds, cockpitNeedKinds, usePublishedExtras } from "./shellV2CockpitNeeds";
import { BoringDecisionDesk, useDecisionScope, useOpenDecisions } from "./BoringDecisionDesk";
import { BoringInbox, InboxChatDecisions, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { DecisionCard, type ChatDecisionState } from "./DecisionCard";
import { useProposalCounts } from "./proposalCounts";
import { skyZonesFor } from "./skyZonesLogic";
import type { FolderDef, TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";

const noFolders: FolderDef[] = [];

/** Counter and queue data shared by the desktop and phone cockpit. */
export function useCockpitAttention(views: TeamView[], enabled: boolean) {
  const owner = useDeviceRole() === "owner";
  const readOnly = useLocalReadOnly();
  const canDecide = enabled && owner && !readOnly;
  const open = useOpenDecisions();
  const proposals = useProposalCounts();
  const published = usePublishedExtras();
  const [snapshots, setSnapshots] = useState<Record<string, ChatDecisionState[]>>({});
  const noteOffers = useCallback((id: string, offers: ChatDecisionState[]) => {
    setSnapshots(previous => {
      if (offers.length) return { ...previous, [id]: offers };
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }, []);

  const now = Date.now();
  const projects = new Map<string, { offers: ChatDecisionState[]; rows: NeedsYouRow[] }>();
  const counts = new Map<string, number>();
  const queueOnly = new Map<string, number>();
  let items = open;
  const observers = canDecide ? views.map(view => {
    const project = view.team.id.toLowerCase();
    const member = skyZonesFor(view).overlord.member;
    const offers = (member && snapshots[member.agent.id]) || [];
    const visibleItems = withoutChatDecisionMirrors(open.filter(item => item.squad.toLowerCase() === project), project, offers);
    if (offers.length) items = withoutChatDecisionMirrors(items, project, offers);
    const askers = new Set(visibleItems.map(item => item.asker?.id ?? item.askerId));
    const unanswered = offers.filter(offer => !offer.answered);
    if (member && unanswered.length) askers.add(member.agent.id);
    const allRows = needsYouRows([view], now);
    const rows = allRows.filter(({ item }) => item.kind !== "label" || !askers.has(item.agent.id));
    // The project's count IS its Needs you card list (cockpitNeeds). Blocked and proposal cards are known only for the project on screen;
    // other projects fall back to the shared proposal count.
    const onScreen = published?.projectId.toLowerCase() === project;
    const cards = cockpitNeeds({ decisions: open, projectId: project, offers, offerAgentId: member?.agent.id, attention: allRows, extra: onScreen ? published.extra : [] });
    const kinds = cockpitNeedKinds(cards);
    const extra = kinds.offer + kinds.attention;
    if (extra > 0) queueOnly.set(view.team.id, extra);
    const count = cards.length + (onScreen ? 0 : proposals[project] ?? 0);
    projects.set(project, { offers, rows });
    counts.set(project, count);
    return member && <InboxChatDecisions key={member.agent.id} member={member} onChange={noteOffers} />;
  }) : [];
  // The portfolio still includes open records for projects absent from the registry.
  const otherItems = items.filter(item => !projects.has(item.squad.toLowerCase())).length;
  const otherProposals = Object.entries(proposals).reduce((sum, [id, count]) => sum + (projects.has(id) ? 0 : count), 0);
  const total = canDecide ? [...counts.values()].reduce((sum, count) => sum + count, otherItems + otherProposals) : 0;
  useEffect(() => {
    publishAttention(canDecide ? { total, counts } : null);
  });
  useEffect(() => () => publishAttention(null), []);
  return { canDecide, counts, items, now, observers, projects, queueOnly, total };
}

export function DirectionQueueSummary({ counts, projectId, onOpen }: {
  counts: ReadonlyMap<string, number>;
  projectId?: string;
  onOpen: (id: string) => void;
}) {
  const target = projectId && counts.has(projectId) ? projectId : counts.keys().next().value;
  if (!target) return null;
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return <div className="boring-decision-card">
    <span role="status">{total} {total === 1 ? "chat-only item" : "chat-only items"}</span>
    <div className="boring-decision-choices">
      <button type="button" className="btn" onClick={() => onOpen(target)}>Open chat-only items</button>
    </div>
  </div>;
}

export function useDirectionQueue(view: TeamView | undefined, attention: ReturnType<typeof useCockpitAttention>) {
  const project = view?.team.id.toLowerCase();
  const views = useMemo(() => view ? [view] : [], [view]);
  const scope = useDecisionScope(views, noFolders, view?.team.id ?? null);
  const data = project ? attention.projects.get(project) : undefined;
  const visibleItems = attention.items.filter(item => item.squad.toLowerCase() === project);
  return {
    canDecide: attention.canDecide && !!view, views, scope: { ...scope, visibleItems, totalProposals: scope.waitingProposals },
    offers: data?.offers ?? [], rows: data?.rows ?? [], count: project ? attention.counts.get(project) ?? 0 : 0, now: attention.now,
  };
}

export function ShellV2DirectionQueue({ queue, onOpen }: {
  queue: ReturnType<typeof useDirectionQueue>;
  onOpen: (row: NeedsYouRow) => void;
}) {
  const { canDecide, views, scope, offers, rows, now } = queue;
  if (!views.length) return <p className="shell-v2-station-empty">Choose a project to open the Direction queue.</p>;
  if (!canDecide) return <p className="shell-v2-station-empty">The Direction queue is available to the owner with editing enabled.</p>;

  return <BoringDecisionDesk views={views} scope={scope} now={now} inWorkspace embedded answerInRail
    attention={<BoringInbox views={views} rows={rows} now={now} onOpen={onOpen} showEveryRow hideEmpty
      chat={{ offers, render: (offer, agentId) => <DecisionCard agentId={agentId} variant="queue" offer={offer} answerInRail /> }} />}
  />;
}

/** The Needs-you panel's More body: filters, standing waivers, Live status and Done recently. The cards themselves are the panel's. */
export function ShellV2NeedsMore({ queue, onOpen }: {
  queue: ReturnType<typeof useDirectionQueue>;
  onOpen: (row: NeedsYouRow) => void;
}) {
  const { canDecide, views, scope, rows, now } = queue;
  if (!views.length || !canDecide) return <p className="shell-v2-station-empty">Available to the owner with editing enabled.</p>;
  return <div data-testid="needs-you-more-body">
    <BoringDecisionDesk views={views} scope={scope} now={now} inWorkspace embedded answerInRail moreOnly />
    <BoringInbox views={views} rows={rows} now={now} onOpen={onOpen} showEveryRow doneOnly />
  </div>;
}
