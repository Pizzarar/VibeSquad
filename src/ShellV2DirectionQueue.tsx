import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { publishAttention } from "./shellV2AttentionCounts";
import { isCountedAttention, withoutChatDecisionMirrors } from "./attentionItems";
import { cockpitNeeds, cockpitNeedKinds, usePublishedExtras } from "./shellV2CockpitNeeds";
import { isClosedMirrorRef, offerSourceRefAmbiguity, useClosedMirrorRefs, useTeamLogs } from "./closedMirrors";
import { computeDecideCounts } from "./decideCounts";
import { useChatAsksAuthoritative, useChatAsksOk, useChatAsksUnreadable, useChatAsksUnreadableByProject, useOpenChatAsks } from "./chatAskStore";
import { DEMO } from "./demoFlag";
import { demoLog } from "./demo";
import { forgetRememberedChatAsk, useRememberedChatAsks } from "./decideLink";
import { ambiguousChatAskBases, chatAskDismissKey, parseScopedChatAskId, scopedChatAskId } from "./decisionLogic";
import { dismissedVersion, isDecisionDismissed, setAmbiguousChatAskBases, subscribeDismissed } from "./pinActions";
import { forgetAskSend } from "./paseo";
import { BoringDecisionDesk, useDecisionKnown, useDecisionScope, useOpenDecisions } from "./BoringDecisionDesk";
import { BoringInbox, chatAskMembersForView, InboxChatDecisions, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { DecisionCard, type ChatDecisionState } from "./DecisionCard";
import { hasWaitingProposalsOwner } from "./BoringProposalsWaiting";
import { isWaiting, parsePendingProposalsReply } from "./proposalsWaiting";
import { buildIncompleteProjectSet, mergeProposalIncompleteForTeams, pruneProposalReadiness, recordProposalComplete, registerProposalFetcher, setProposalCounts, useProposalCounts, useProposalLoadingActive, useProposalStatus, useProposalUnreadyKey } from "./proposalCounts";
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
  const serverChatAsks = useOpenChatAsks();
  const chatAsksAuthoritative = useChatAsksAuthoritative();
  const chatAsksOk = useChatAsksOk();
  const chatAsksUnreadable = useChatAsksUnreadable();
  const chatAsksUnreadableByProject = useChatAsksUnreadableByProject();
  const teamIdsKey = views.map(view => view.team.id).join("|");
  const teamIds = useMemo(() => (teamIdsKey ? teamIdsKey.split("|") : []), [teamIdsKey]);
  const proposals = useProposalCounts();
  const proposalStatus = useProposalStatus(teamIds);
  const proposalLoadingActive = useProposalLoadingActive(teamIds);
  const proposalUnreadyKey = useProposalUnreadyKey(teamIds);
  const proposalsRef = useRef(proposals);
  proposalsRef.current = proposals;
  const logsByTeam = useTeamLogs(teamIds, { enabled: canDecide, demoFallback: DEMO ? demoLog : undefined });
  const closedMirrorRefsByProject = useClosedMirrorRefs(decisionsKnown, open, logsByTeam);
  useEffect(() => {
    if (!canDecide || typeof fetch !== "function") return;
    if (!teamIdsKey) {
      if (!hasWaitingProposalsOwner()) {
        setProposalCounts({});
        pruneProposalReadiness([]);
      }
      return;
    }
    let alive = true;
    let ac: AbortController | null = null;
    const ids = teamIdsKey.split("|");
    const unregisterFetcher = registerProposalFetcher(ids);
    const activeKeys = new Set(ids.map((id) => id.toLowerCase()));
    if (!hasWaitingProposalsOwner()) {
      const pruned: Record<string, number> = {};
      for (const [k, v] of Object.entries(proposalsRef.current)) {
        if (activeKeys.has(k.toLowerCase())) pruned[k] = v;
      }
      setProposalCounts(pruned);
      pruneProposalReadiness(ids);
    }
    const load = async () => {
      if (hasWaitingProposalsOwner()) return;
      ac?.abort();
      const controller = new AbortController();
      ac = controller;
      const settled = await Promise.all(ids.map(async (teamId) => {
        try {
          const res = await fetch(`/__vibesquad/proposals/find?${new URLSearchParams({ teamId, pending: "1" })}`, { signal: controller.signal });
          const body = await res.json().catch(() => null);
          if (!res.ok) return null;
          const parsed = parsePendingProposalsReply(body);
          return {
            teamId,
            key: teamId.toLowerCase(),
            count: parsed.items.filter(isWaiting).length,
            complete: parsed.complete,
            skippedLanes: parsed.skippedLanes,
          };
        } catch {
          return null;
        }
      }));
      if (!alive || controller.signal.aborted || hasWaitingProposalsOwner()) return;
      const next: Record<string, number> = {};
      const errorTeamIds: string[] = [];
      const skippedByTeam: Record<string, string[]> = {};
      const nowMs = Date.now();
      settled.forEach((entry, index) => {
        if (!entry) {
          errorTeamIds.push(ids[index]);
          return;
        }
        if (entry.count > 0) next[entry.key] = entry.count;
        if (!entry.complete || entry.skippedLanes.length > 0) {
          skippedByTeam[entry.teamId] = entry.skippedLanes;
        } else {
          recordProposalComplete(entry.teamId, nowMs);
        }
      });
      setProposalCounts(next);
      mergeProposalIncompleteForTeams(ids, skippedByTeam, errorTeamIds.length > 0, errorTeamIds);
    };
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
      ac?.abort();
      unregisterFetcher();
    };
  }, [canDecide, teamIdsKey]);
  const published = usePublishedExtras();
  const rememberedChatAsks = useRememberedChatAsks();
  const dismissedRev = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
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

  const { ambiguousBaseIds, refAmbiguityByProject } = useMemo(() => {
    const entries: { baseId: string; scope: string }[] = [];
    const offersByProj = new Map<string, { id: string; sourceRef?: string; summary?: string }[]>();
    const recordOffer = (proj: string, id: string, sourceRef: string | undefined, summary: string | undefined) => {
      const canonicalId = scopedChatAskId(id, proj);
      entries.push({ baseId: parseScopedChatAskId(canonicalId).baseId, scope: proj });
      const list = offersByProj.get(proj) ?? [];
      list.push({ id: canonicalId, sourceRef, summary });
      offersByProj.set(proj, list);
    };
    if (chatAsksAuthoritative) {
      for (const entry of serverChatAsks) {
        recordOffer(entry.projectId.toLowerCase(), entry.offer.id, entry.offer.sourceRef, entry.offer.summary);
      }
    } else {
      for (const v of views) {
        const proj = v.team.id.toLowerCase();
        for (const m of chatAskMembersForView(v)) {
          for (const raw of snapshots[m.agent.id] ?? []) {
            recordOffer(proj, raw.id, raw.sourceRef, raw.summary);
          }
        }
      }
    }
    for (const saved of rememberedChatAsks.values()) {
      const proj = saved.projectId.toLowerCase();
      if (!proj) continue;
      recordOffer(proj, saved.offer.id, saved.offer.sourceRef, saved.offer.summary);
    }
    const refAmbiguity = new Map<string, ReturnType<typeof offerSourceRefAmbiguity>>();
    for (const [proj, list] of offersByProj) {
      refAmbiguity.set(proj, offerSourceRefAmbiguity(list));
    }
    return { ambiguousBaseIds: ambiguousChatAskBases(entries), refAmbiguityByProject: refAmbiguity };
  }, [views, snapshots, serverChatAsks, chatAsksAuthoritative, rememberedChatAsks]);

  const closedOptsFor = (proj: string, sourceRef: string | undefined, summary: string | undefined) => {
    if (!sourceRef) return undefined;
    const ambig = refAmbiguityByProject.get(proj);
    return {
      summary,
      ambiguous: Boolean(ambig?.shared.has(sourceRef)),
      duplicateSummary: Boolean(ambig?.duplicateSummary.has(sourceRef)),
    };
  };

  useEffect(() => {
    if (!canDecide) return;
    setAmbiguousChatAskBases(ambiguousBaseIds);
  }, [canDecide, ambiguousBaseIds]);

  const now = Date.now();
  const projects = new Map<string, { offers: ChatDecisionState[]; rows: NeedsYouRow[] }>();
  const chatOffersByProject = new Map<string, ChatDecisionState[]>();
  const queueOnly = new Map<string, number>();
  const forgettableRemembered: { canonicalId: string; sourceRef?: string }[] = [];
  let items = open;
  const observers = canDecide ? views.flatMap(view => {
    const project = view.team.id.toLowerCase();
    const overlord = skyZonesFor(view).overlord.member;
    const members = chatAskMembersForView(view);
    const offerIndex = new Map<string, number>();
    const offers: ChatDecisionState[] = [];
    const rawOffersForView = chatAsksAuthoritative
      ? serverChatAsks.filter(entry => entry.projectId.toLowerCase() === project).map(entry => entry.offer)
      : members.flatMap(m => snapshots[m.agent.id] ?? []);
    for (const raw of rawOffersForView) {
      const canonicalId = scopedChatAskId(raw.id, project);
      const baseId = parseScopedChatAskId(canonicalId).baseId;
      const closedMirror = isClosedMirrorRef(closedMirrorRefsByProject, project, raw.sourceRef, closedOptsFor(project, raw.sourceRef, raw.summary));
      const answered = raw.answered || closedMirror || isDecisionDismissed(canonicalId, [], {
        allowLegacyBase: !ambiguousBaseIds.has(baseId),
        sourceRef: raw.sourceRef,
      });
      const normalized = canonicalId === raw.id && answered === raw.answered ? raw : { ...raw, id: canonicalId, answered };
      const existingIdx = offerIndex.get(canonicalId);
      if (existingIdx != null) {
        if (offers[existingIdx].answered && !normalized.answered) offers[existingIdx] = normalized;
        continue;
      }
      offerIndex.set(canonicalId, offers.length);
      offers.push(normalized);
    }
    for (const saved of rememberedChatAsks.values()) {
      if (saved.projectId.toLowerCase() !== project) continue;
      const canonicalId = scopedChatAskId(saved.offer.id, project);
      const baseId = parseScopedChatAskId(canonicalId).baseId;
      const existingIdx = offerIndex.get(canonicalId);
      const existing = existingIdx != null ? offers[existingIdx] : undefined;
      const matchingAnswered = existing?.answered && (!saved.offer.sourceRef || !existing.sourceRef || existing.sourceRef === saved.offer.sourceRef);
      const closedMirror = isClosedMirrorRef(closedMirrorRefsByProject, project, saved.offer.sourceRef, closedOptsFor(project, saved.offer.sourceRef, saved.offer.summary));
      const dismissed = isDecisionDismissed(canonicalId, [], {
        allowLegacyBase: !ambiguousBaseIds.has(baseId),
        sourceRef: saved.offer.sourceRef,
      });
      if (matchingAnswered || closedMirror || dismissed) {
        forgettableRemembered.push({ canonicalId, sourceRef: saved.offer.sourceRef });
        continue;
      }
      if (existingIdx != null) {
        // An unanswered newer remembered ask with the same wording must win over an older answered/closed occurrence.
        if (existing?.answered) {
          offers[existingIdx] = { ...saved.offer, id: canonicalId, answered: false };
        }
        continue;
      }
      offerIndex.set(canonicalId, offers.length);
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
    return decisionsKnown && !chatAsksAuthoritative ? members.map(m => <InboxChatDecisions key={m.agent.id} member={m} onChange={noteOffers} />) : [];
  }) : [];
  for (const saved of rememberedChatAsks.values()) {
    const project = saved.projectId.toLowerCase();
    if (project && views.some(v => v.team.id.toLowerCase() === project)) continue;
    const canonicalId = scopedChatAskId(saved.offer.id, project);
    const baseId = parseScopedChatAskId(canonicalId).baseId;
    const closedMirror = isClosedMirrorRef(closedMirrorRefsByProject, project, saved.offer.sourceRef, closedOptsFor(project, saved.offer.sourceRef, saved.offer.summary));
    if (closedMirror || isDecisionDismissed(canonicalId, [], {
      allowLegacyBase: !ambiguousBaseIds.has(baseId),
      sourceRef: saved.offer.sourceRef,
    })) {
      forgettableRemembered.push({ canonicalId, sourceRef: saved.offer.sourceRef });
      continue;
    }
    const list = chatOffersByProject.get(project) ?? [];
    if (!list.some(o => o.id === canonicalId)) {
      chatOffersByProject.set(project, [...list, { ...saved.offer, id: canonicalId, answered: false }]);
    }
  }
  const forgettableKey = forgettableRemembered.map(f => `${f.canonicalId}\u0000${f.sourceRef ?? ""}`).join("\n");
  useEffect(() => {
    if (!canDecide || !forgettableKey) return;
    for (const line of forgettableKey.split("\n")) {
      const [canonicalId, ref] = line.split("\u0000");
      if (!canonicalId) continue;
      const sourceRef = ref || undefined;
      forgetRememberedChatAsk(canonicalId, sourceRef);
      forgetAskSend(chatAskDismissKey(canonicalId, sourceRef));
      forgetAskSend(canonicalId);
    }
  }, [canDecide, forgettableKey, dismissedRev]);
  const decideCounts = computeDecideCounts({ decisions: open, views, folders, chatOffersByProject, proposalCounts: proposals, decisionsKnown: decisionsKnown && (!chatAsksAuthoritative || chatAsksOk), unreadableCount: chatAsksAuthoritative ? chatAsksUnreadable : 0 });
  const proposalLoading = teamIds.length > 0 && proposalStatus === "loading" && proposalLoadingActive;
  const proposalUnknown = teamIds.length > 0 && proposalStatus === "loading" && !proposalLoadingActive;
  const incomplete = proposalStatus === "error"
    || proposalStatus === "incomplete"
    || proposalLoading
    || proposalUnknown;
  const incompleteProjects = useMemo(
    () => buildIncompleteProjectSet(proposalStatus, teamIds, proposalUnreadyKey),
    [proposalStatus, teamIds, proposalUnreadyKey],
  );
  const counts = decideCounts.byProject;
  const total = canDecide ? decideCounts.total : 0;
  const unreadable = canDecide ? decideCounts.unreadableCount : 0;
  const unreadableByProject = canDecide && chatAsksAuthoritative && unreadable > 0
    ? chatAsksUnreadableByProject
    : undefined;
  const publishedIncomplete = canDecide ? incomplete : false;
  const publishedLoading = canDecide ? proposalLoading : false;
  useEffect(() => {
    publishAttention(canDecide ? { total, counts, unreadable, unreadableByProject, incomplete: publishedIncomplete, incompleteProjects, loading: publishedLoading } : null);
  });
  useEffect(() => () => publishAttention(null), []);
  return { canDecide, counts, decideCounts, items, now, observers, projects, queueOnly, total, unreadable, unreadableByProject, incomplete: publishedIncomplete, incompleteProjects, loading: publishedLoading };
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
