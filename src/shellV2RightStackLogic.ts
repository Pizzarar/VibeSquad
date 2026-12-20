import type { AnswerResultItem, DecisionItem } from "./BoringDecisionDesk";

const systemAskers = new Set(["plugin", "vibesquad-server"]);
export const RIGHT_STACK_DECISION_LIMIT = 5;

export function rightStackDecisions(items: readonly DecisionItem[], projectId: string | null): readonly DecisionItem[] {
  const project = projectId?.toLowerCase();
  return items.filter(item => {
    if (project !== undefined && item.squad.toLowerCase() !== project) return false;
    if (!systemAskers.has(item.askerId || item.asker?.id || "")) return true;

    // The Decision Assistant can infer choices for raw alerts. Keep owner actions
    // and decisions with fields supplied by the original asker.
    return Boolean(item.lane?.toLowerCase() === "security" || item.cardType || item.action || item.structured
      || (!item.inferred && (item.kind === "yesno" || item.kind === "answer" || item.kind === "offscreen"
        || item.decides?.trim() || item.lean?.trim() || item.alts?.some(alt => alt.trim()))));
  });
}

export function rightStackAnswerError(id: string, response: { results: AnswerResultItem[]; error?: string }): string | null {
  const result = response.results.find(item => item.id === id);
  if (result?.status === "delivered" || result?.already) return null;
  return result?.error ?? response.error ?? "Could not send the decision.";
}
