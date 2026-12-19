import type { AnswerResultItem, DecisionItem } from "./BoringDecisionDesk";

export function rightStackDecisions(items: readonly DecisionItem[], projectId: string | null): readonly DecisionItem[] {
  if (projectId === null) return items;
  const project = projectId.toLowerCase();
  return items.filter(item => item.squad.toLowerCase() === project);
}

export function rightStackAnswerError(id: string, response: { results: AnswerResultItem[]; error?: string }): string | null {
  const result = response.results.find(item => item.id === id);
  if (result?.status === "delivered" || result?.already) return null;
  return result?.error ?? response.error ?? "Could not send the decision.";
}
