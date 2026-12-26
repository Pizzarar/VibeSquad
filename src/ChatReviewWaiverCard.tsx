import { useMemo } from "react";
import { OwnerActionCard, refreshDecisions, useDecideOwnsAction, type DecisionItem } from "./BoringDecisionDesk";
import { getTeams, type TeamView } from "./teams";

const NY_CARD_ID_RE = /\bny-[0-9a-f]{20}\b/gi;

/** Extract unique lowercase server-format ny-... decision card IDs mentioned in message text. */
export function extractWaiverCardIds(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(NY_CARD_ID_RE)) {
    const id = match[0].toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Filter live open decisions down to server-validated review-waiver cards in the given Squad. */
export function indexOpenWaiverDecisions(
  openDecisions: readonly DecisionItem[],
  teamId: string | undefined,
): Map<string, DecisionItem> {
  const map = new Map<string, DecisionItem>();
  if (!teamId) return map;
  const want = teamId.toLowerCase();
  for (const item of openDecisions) {
    if (!item || typeof item.id !== "string") continue;
    const id = item.id.toLowerCase();
    if (!/^ny-[0-9a-f]{20}$/.test(id)) continue;
    if (item.action?.verb !== "review-waiver") continue;
    if (typeof item.squad !== "string" || item.squad.toLowerCase() !== want) continue;
    if (!map.has(id)) map.set(id, item);
  }
  return map;
}

function viewForSquad(teamId: string): TeamView[] {
  const team = getTeams().find((t) => t.id.toLowerCase() === teamId.toLowerCase());
  if (!team) return [];
  return [{
    team,
    members: [],
    lanes: team.lanes.map((lane) => ({
      lane,
      lead: null,
      duplicateLeads: [],
      brainstorm: null,
      duplicateBrainstorms: [],
      topicBrainstorms: [],
      members: [],
    })),
    needsYou: 0,
    running: 0,
    unsorted: [],
  }];
}

function focusDecideCard(cardId: string) {
  const safe = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(cardId) : cardId;
  const host = document.querySelector<HTMLElement>(`[data-owner-action-card="${safe}"][data-surface="decide"]`);
  if (!host) return;
  host.scrollIntoView?.({ block: "center" });
  const firstBtn = host.querySelector<HTMLElement>("button:not(:disabled)");
  firstBtn?.focus({ preventScroll: true });
}

/**
 * Inline chat card for a live, server-validated review-waiver decision item.
 * Never displays raw card IDs and never constructs fields from message prose.
 */
export function ChatReviewWaiverCard({
  item,
  phoneChat = false,
}: {
  item: DecisionItem;
  phoneChat?: boolean;
}) {
  const decideOwns = useDecideOwnsAction(item.id);
  const views = useMemo(() => viewForSquad(item.squad), [item.squad]);
  const teamLabel = views[0]?.team.name || item.squadName || item.squad;
  const laneLabel = views[0]?.team.lanes.find((l) => l.id === item.lane)?.name || item.lane;
  const branch = typeof item.action?.args?.branch === "string" ? item.action.args.branch : "";
  const workLabel = [teamLabel, laneLabel, branch].filter(Boolean).join(" · ");

  if (decideOwns) {
    return (
      <section className="tl-waiver-card tl-waiver-card-linked" data-testid="tl-waiver-card-linked" aria-label="Review skip request">
        <div className="tl-waiver-card-head">
          <strong className="tl-waiver-card-title">Review skip waiting in Decide</strong>
          {workLabel && <span className="tl-waiver-card-meta">{workLabel}</span>}
        </div>
        <button
          type="button"
          className="tl-waiver-open-decide"
          data-testid="tl-waiver-open-decide"
          onClick={() => focusDecideCard(item.id)}
        >
          Open in Decide
        </button>
      </section>
    );
  }

  return (
    <section className="tl-waiver-card" data-testid="tl-waiver-card" aria-label="Review skip request">
      <div className="tl-waiver-card-head">
        <strong className="tl-waiver-card-title">Allow a one-time review skip?</strong>
        {workLabel && <span className="tl-waiver-card-meta">{workLabel}</span>}
      </div>
      <OwnerActionCard
        plain
        slotSurface="chat"
        slideConfirm={phoneChat}
        views={views}
        item={item}
        onSweep={() => {}}
        onCatchUp={() => {}}
        onWaiver={() => { void refreshDecisions(); }}
      />
    </section>
  );
}
