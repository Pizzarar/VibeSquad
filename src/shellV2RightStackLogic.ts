import type { AnswerResultItem, DecisionItem } from "./BoringDecisionDesk";

const systemAskers = new Set(["plugin", "vibesquad-server"]);
export const RIGHT_STACK_DECISION_LIMIT = 5;

export function rightStackDecisions(items: readonly DecisionItem[], projectId: string | null): readonly DecisionItem[] {
  const project = projectId?.toLowerCase();
  return items.filter(item => {
    if (project !== undefined && item.squad.toLowerCase() !== project) return false;
    // idea-3134: old logged Disk low / Scratch budget cards (even ones carrying a sweep-apply action) stay hidden (only the vibesquad-server producer; an agent's lookalike card shows).
    if (item.action?.verb === "sweep-apply" && (item.askerId || item.asker?.id) === "vibesquad-server" && /^(?:Scratch budget exceeded\b|Disk low on\b)/i.test((item.rawText || item.ask || "").trim())) return false;
    if (item.cardType || item.action) return true;

    // Inferred choices can come from the Decision Assistant rewriting a raw notice.
    if (!item.inferred && (item.kind === "yesno" || item.kind === "answer" || item.kind === "offscreen"
      || item.decides?.trim() || item.lean?.trim() || item.alts?.some(alt => alt.trim()))) return true;

    // Check the producer's original text because log entries can be reassigned or rewritten.
    const text = (item.rawText || item.ask || "").trim();
    const lane = item.lane?.toLowerCase();
    if (/^(?:Scratch budget exceeded\b|No eligible pool\b|Disk low on\b)/i.test(text)
      || (lane === "usage" && /\d+% left, resets\s/i.test(text))) return false;

    return !systemAskers.has(item.askerId || item.asker?.id || "")
      || lane === "security" || Boolean(item.structured && !item.inferred);
  });
}

export function rightStackAnswerError(id: string, response: { results: AnswerResultItem[]; error?: string }): string | null {
  const result = response.results.find(item => item.id === id);
  if (result?.status === "delivered" || result?.already) return null;
  return result?.error ?? response.error ?? "Could not send the decision.";
}

/** Decisions the rail would list for other projects: the same notice filters as the rail, rows whose project differs from the current one. */
export function otherProjectDecisionCount(items: readonly DecisionItem[], projectId: string | null | undefined): number {
  if (!projectId) return 0;
  const project = projectId.toLowerCase();
  return rightStackDecisions(items, null).filter(item => item.squad.toLowerCase() !== project).length;
}
