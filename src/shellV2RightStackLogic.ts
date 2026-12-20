import type { AnswerResultItem, DecisionItem } from "./BoringDecisionDesk";

const systemAskers = new Set(["plugin", "vibesquad-server"]);
export const RIGHT_STACK_DECISION_LIMIT = 5;

export function rightStackDecisions(items: readonly DecisionItem[], projectId: string | null): readonly DecisionItem[] {
  const project = projectId?.toLowerCase();
  return items.filter(item => !systemAskers.has(item.askerId ?? item.asker?.id ?? "")
    && (project === undefined || item.squad.toLowerCase() === project));
}

export function rightStackAnswerError(id: string, response: { results: AnswerResultItem[]; error?: string }): string | null {
  const result = response.results.find(item => item.id === id);
  if (result?.status === "delivered" || result?.already) return null;
  return result?.error ?? response.error ?? "Could not send the decision.";
}
