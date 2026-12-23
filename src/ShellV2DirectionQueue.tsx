import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { publishAttention } from "./shellV2AttentionCounts";
import { isCountedAttention, withoutChatDecisionMirrors } from "./attentionItems";
import { cockpitNeeds, cockpitNeedKinds, usePublishedExtras } from "./shellV2CockpitNeeds";
import { computeDecideCounts } from "./decideCounts";
import { useRememberedChatAsks } from "./decideLink";
import { scopedChatAskId } from "./decisionLogic";
import { isDecisionDismissed } from "./pinActions";
import { BoringDecisionDesk, useDecisionKnown, useDecisionScope, useOpenDecisions } from "./BoringDecisionDesk";
import { BoringInbox, chatAskMembersForView, InboxChatDecisions, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { DecisionCard, type ChatDecisionState } from "./DecisionCard";
import { hasWaitingProposalsOwner } from "./BoringProposalsWaiting";
import { isWaiting } from "./proposalsWaiting";
import type { ApplyItem } from "./proposalApplyLogic";
import { setProposalCounts, useProposalCounts } from "./proposalCounts";
import { skyZonesFor } from "./skyZonesLogic";
import type { FolderDef, TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";

const noFolders: FolderDef[] = [];

/** Counter and queue data shared by the desktop and phone cockpit. */
export function useCockpitAttention(views: TeamView[], enabled: boolean, folders: FolderDef[] = []) {
  const owner = useDeviceRole() === "owner";
  const readOnly = useLocalReadOnly();
  const canDecide = enabled && owner && !readOnly;
  const open = useOpenDecisions();
  const decisionsKnown = useDecisionKnown();
  const proposals = useProposalCounts();
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const teamIdsKey = views.map(view => view.team.id).join("|");
  useEffect(() => {
    if (!canDecide || !teamIdsKey || typeof fetch !== "function") return;
    let alive = true;
    let ac: AbortController | null = null;
    const ids = teamIdsKey.split("|");
    const load = async () => {
      if (hasWaitingProposalsOwner()) return;
      ac?.abort();
      const controller = new AbortController();
      ac = controller;
      const settled = await Promise.all(ids.map(async (teamId) => {
        try {
          const res = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, pending: "1" })}`, { signal: controller.signal });
          const body = await res.json().catch(() => null) as { ok?: boolean; items?: unknown } | null;
          if (!res.ok || !body?.ok || !Array.isArray(body.items)) return null;
          return { key: teamId.toLowerCase(), count: (body.items as ApplyItem[]).filter(isWaiting).length };
        } catch {
          return null;
        }
      }));
      if (!alive || controller.signal.aborted || hasWaitingProposalsOwner()) return;
      const next: Record<string, number> = { ...proposalsRef.current };
      let changed = false;
      for (const entry of settled) {
        if (!entry) continue;
        if (entry.count > 0) next[entry.key] = entry.count;
        else delete next[entry.key];
        changed = true;
      }
      if (changed) setProposalCounts(next);
    };
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
      ac?.abort();
    };
  }, [canDecide, teamIdsKey]);
  const published = usePublishedExtras();
  const rememberedChatAsks = useRememberedChatAsks();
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
  const chatOffersByProject = new Map<string, ChatDecisionState[]>();
  const queueOnly = new Map<string, number>();
  let items = open;
  const observers = canDecide ? views.flatMap(view => {
    const project = view.team.id.toLowerCase();
    const overlord = skyZonesFor(view).overlord.member;
    const members = chatAskMembersForView(view);
    const seenOfferIds = new Set<string>();
    const offers: ChatDecisionState[] = [];
    for (const m of members) {
      for (const raw of snapshots[m.agent.id] ?? []) {
        const canonicalId = scopedChatAskId(raw.id, project);
        if (seenOfferIds.has(canonicalId)) continue;
        seenOfferIds.add(canonicalId);
        offers.push(canonicalId === raw.id ? raw : { ...raw, id: canonicalId });
      }
    }
    for (const saved of rememberedChatAsks.values()) {
      if (saved.projectId.toLowerCase() !== project) continue;
      const canonicalId = scopedChatAskId(saved.offer.id, project);
      if (seenOfferIds.has(canonicalId) || isDecisionDismissed(canonicalId)) continue;
      seenOfferIds.add(canonicalId);
      offers.push({ ...saved.offer, id: canonicalId, answered: false });
    }
    if (offers.length) chatOffersByProject.set(project, offers);
    const visibleItems = withoutChatDecisionMirrors(open.filter(item => item.squad.toLowerCase() === project), project, offers);
    if (offers.length) items = withoutChatDecisionMirrors(items, project, offers);
    const askers = new Set(visibleItems.map(item => item.asker?.id ?? item.askerId));
    const unanswered = offers.filter(offer => !offer.answered);
    if (overlord && unanswered.length) askers.add(overlord.agent.id);
    const allRows = needsYouRows([view], now);
    const rows = allRows.filter(({ item }) => item.kind !== "label" || !askers.has(item.agent.id));
    const onScreen = published?.projectId.toLowerCase() === project;
    const cards = cockpitNeeds({ decisions: open, projectId: project, offers, offerAgentId: overlord?.agent.id, attention: allRows, extra: onScreen ? published.extra : [] });
    const kinds = cockpitNeedKinds(cards);
    const extra = kinds.offer + kinds.attention;
    if (extra > 0) queueOnly.set(view.team.id, extra);
    projects.set(project, { offers, rows });
    return members.map(m => <InboxChatDecisions key={m.agent.id} member={m} onChange={noteOffers} />);
  }) : [];
  for (const saved of rememberedChatAsks.values()) {
    const project = saved.projectId.toLowerCase();
    if (!project || views.some(v => v.team.id.toLowerCase() === project)) continue;
    const canonicalId = scopedChatAskId(saved.offer.id, project);
    if (isDecisionDismissed(canonicalId)) continue;
    const list = chatOffersByProject.get(project) ?? [];
    if (!list.some(o => o.id === canonicalId)) {
      chatOffersByProject.set(project, [...list, { ...saved.offer, id: canonicalId, answered: false }]);
    }
  }
  const decideCounts = computeDecideCounts({ decisions: open, views, folders, chatOffersByProject, proposalCounts: proposals, decisionsKnown });
  const counts = decideCounts.byProject;
  const total = canDecide ? decideCounts.total : 0;
  useEffect(() => {
    publishAttention(canDecide ? { total, counts } : null);
  });
  useEffect(() => () => publishAttention(null), []);
  return { canDecide, counts, decideCounts, items, now, observers, projects, queueOnly, total };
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

  return <BoringDecisionDesk views={views} scope={scope} now={now} inWorkspace embedded
    attention={<BoringInbox views={views} rows={rows} now={now} onOpen={onOpen} showEveryRow hideEmpty
      chat={{ offers, render: (offer, agentId) => <DecisionCard agentId={agentId} variant="queue" offer={offer} /> }} />}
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
    <BoringDecisionDesk views={views} scope={scope} now={now} inWorkspace embedded moreOnly />
    <BoringInbox views={views} rows={rows} now={now} onOpen={onOpen} showEveryRow doneOnly />
  </div>;
}
