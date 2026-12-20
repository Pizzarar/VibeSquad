import { useCallback, useMemo, useState } from "react";
import { isCountedAttention, withoutChatDecisionMirrors } from "./attentionItems";
import { BoringDecisionDesk, useDecisionScope } from "./BoringDecisionDesk";
import { BoringInbox, InboxChatDecisions, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { DecisionCard, type ChatDecisionState } from "./DecisionCard";
import { skyZonesFor } from "./skyZonesLogic";
import type { FolderDef, TeamView } from "./teams";
import { useDeviceRole, useLocalReadOnly } from "./userName";

const noFolders: FolderDef[] = [];

export function useDirectionQueue(view: TeamView | undefined, enabled = true) {
  const owner = useDeviceRole() === "owner";
  const readOnly = useLocalReadOnly();
  const canDecide = enabled && owner && !readOnly && !!view;
  const project = view?.team.id ?? "";
  const views = useMemo(() => view ? [view] : [], [view]);
  const scope = useDecisionScope(views, noFolders, project || null);
  const member = canDecide ? skyZonesFor(view).overlord.member : undefined;
  const agent = member?.agent;
  const [snapshot, setSnapshot] = useState<{ id: string; offers: ChatDecisionState[] }>();
  const noteOffers = useCallback((id: string, offers: ChatDecisionState[]) => {
    setSnapshot({ id, offers });
  }, []);
  const observer = member && <InboxChatDecisions key={member.agent.id} member={member} onChange={noteOffers} />;
  const offers = snapshot && snapshot.id === agent?.id ? snapshot.offers : [];
  const visibleItems = withoutChatDecisionMirrors(scope.visibleItems, project, offers);
  const askers = new Set(scope.visibleItems.map(item => item.asker?.id ?? item.askerId));
  if (agent && offers.some(offer => !offer.answered)) askers.add(agent.id);
  const now = Date.now();
  const rows = canDecide ? needsYouRows(views, now).filter(({ item }) => item.kind !== "label" || !askers.has(item.agent.id)) : [];
  const decisionCount = visibleItems.length + scope.waitingProposals;
  const count = canDecide
    ? decisionCount + offers.filter(offer => !offer.answered).length + rows.filter(({ item }) => isCountedAttention(item)).length
    : 0;

  return { observer, canDecide, views, scope: { ...scope, visibleItems, totalProposals: scope.waitingProposals }, offers, rows, decisionCount, count, now };
}

export function ShellV2DirectionQueue({ queue, onOpen }: {
  queue: ReturnType<typeof useDirectionQueue>;
  onOpen: (row: NeedsYouRow) => void;
}) {
  const { canDecide, views, scope, offers, rows, decisionCount, now } = queue;
  if (!views.length) return <p className="shell-v2-station-empty">Choose a project to open the Direction queue.</p>;
  if (!canDecide) return <p className="shell-v2-station-empty">The Direction queue is available to the owner with editing enabled.</p>;

  return <BoringDecisionDesk views={views} scope={scope} now={now} inWorkspace embedded
    attention={<BoringInbox views={views} rows={rows} now={now} onOpen={onOpen} showEveryRow decisionCount={decisionCount}
      chat={{ offers, render: (offer, agentId) => <DecisionCard agentId={agentId} variant="queue" offer={offer} /> }} />}
  />;
}
