import type { DocDiff, LessonEntry, LineDiff, ProposalBuildAuthState, ProposalRecord } from "./proposalsViewTypes";

export type ProposalViewMode = "all" | "today-vs-proposed" | "open-assumptions" | "open-dissent" | "compact" | "authorized";
export const DEFAULT_PROPOSAL_VIEW_MODE = "compact";
export type ViewProposal = ProposalRecord & { authorizationState: ProposalBuildAuthState; laneId?: string };

export function proposalViewKey({ id, laneId }: Pick<ViewProposal, "id" | "laneId">) {
  return JSON.stringify([laneId, id]);
}

export function buildEligible({ status }: Pick<ProposalRecord, "status">) {
  return status !== "rejected" && status !== "superseded";
}

export function getAuthBadgeInfo(proposal: Pick<ProposalRecord, "revision" | "buildAuthorization" | "targetSha"> & {
  authorizationState?: ProposalBuildAuthState;
}) {
  const auth = proposal.buildAuthorization;
  const state = proposal.authorizationState ?? (auth?.revokedAt ? "revoked" :
    !auth ? "none" : auth.revision === proposal.revision && auth.targetSha === proposal.targetSha ? "authorized" : "stale");
  switch (state) {
    case "authorized": return { state, label: `Authorized (rev ${proposal.revision})`, tone: "ok" };
    case "stale": return { state, label: `Stale (auth rev ${auth?.revision ?? "?"} / current rev ${proposal.revision})`, tone: "stat-alert" };
    case "revoked": return { state, label: "Revoked", tone: "muted" };
    case "none": return { state, label: "Draft / Not authorized", tone: "muted" };
  }
}

export function filterProposalsForView(proposals: ViewProposal[], mode: ProposalViewMode) {
  return proposals.flatMap((proposal) => {
    if (mode === "authorized" && (!proposal.promise || !buildEligible(proposal) || getAuthBadgeInfo(proposal).state !== "authorized")) return [];
    const full = mode === "all" || mode === "authorized";
    const comparisons = full || mode === "today-vs-proposed" ? proposal.comparisons : [];
    const assumptions = full ? proposal.assumptions : mode === "open-assumptions"
      ? proposal.assumptions.filter((item) => item.status === "unverified") : [];
    const dissents = full ? proposal.dissents : mode === "open-dissent"
      ? proposal.dissents.filter((item) => item.status === "open") : [];
    if (!full && mode !== "compact" && !comparisons.length && !assumptions.length && !dissents.length) return [];
    const { id, laneId, title, status, revision } = proposal;
    return [{
      id, laneId, title, status, revision, auth: getAuthBadgeInfo(proposal), comparisons, assumptions, dissents,
      details: full ? proposal : undefined,
      counts: { comparisons: proposal.comparisons.length, assumptions: proposal.assumptions.length, dissents: proposal.dissents.length },
    }];
  });
}

export function parsePresentationDefaults(lessons: Pick<LessonEntry, "category" | "title" | "rule">[]): ProposalViewMode {
  // A comma starts a new clause only before an explicit directive, so a list stays in scope of its negation.
  const negation = /\b(?:do\s+not|don't|never|avoid)\b/;
  const preference = /(?:show|use|start\s+with|highlight)\s+(?:the\s+)?(?:all\s+proposals|authorized\s+view|compact|today\s+vs\s+proposed|comparisons?|(?:open\s+)?(?:dissents?|assumptions?))\b/;
  const clauseBoundary = new RegExp(`[.!?;\\n]+|,\\s*(?=(?:but\\s+)?(?:${negation.source}|${preference.source}))`);
  // The API returns the shared presentation lessons newest first.
  for (const { category, title, rule } of lessons) {
    if (category !== "presentation") continue;
    const words = `${title} ${rule}`.toLowerCase().replace(/[-–—]/g, " ");
    const affirmative = words.split(clauseBoundary).filter((clause) => !negation.test(clause)).join(". ");
    if (/\bcompact\b/.test(affirmative)) return "compact";
    if (/\btoday\s+vs\.?\s+proposed\b|\bcomparisons?\b/.test(affirmative)) return "today-vs-proposed";
    if (/\bdissents?\b/.test(affirmative)) return "open-dissent";
    if (/\bassumptions?\b/.test(affirmative)) return "open-assumptions";
    if (/\bshow\s+all\s+proposals\b/.test(affirmative)) return "all";
    if (/\buse\s+(?:the\s+)?authorized\s+view\b/.test(affirmative)) return "authorized";
  }
  return DEFAULT_PROPOSAL_VIEW_MODE;
}

export function formatDiffHunks(diff: LineDiff) {
  const prefix = { context: " ", add: "+", remove: "-" };
  return diff.hunks.map(({ type, line }) => `${prefix[type]} ${line}`);
}

export function summarizeDocDiff({ firstRead, changed, truncated, diff }: DocDiff) {
  if (firstRead) return { summary: "No read saved yet.", entries: [], lines: [], truncated };
  if (!changed) return { summary: "No changes since last read.", entries: [], lines: [], truncated };
  if ("lineDiff" in diff) {
    const entries = [
      ...diff.added.map(({ title, revision }) => `Added ${title} (rev ${revision})`),
      ...diff.removed.map(({ title, revision }) => `Removed ${title} (rev ${revision})`),
      ...diff.updated.map(({ title, beforeRevision, afterRevision, changes }) => {
        const revision = beforeRevision === afterRevision ? `rev ${afterRevision}` : `rev ${beforeRevision} → ${afterRevision}`;
        return `Updated ${title} (${[revision, ...changes].join(", ")})`;
      }),
    ];
    return { summary: "Proposals changed since last read.", entries, lines: formatDiffHunks(diff.lineDiff), truncated };
  }
  return { summary: `+${diff.addedLines} / −${diff.removedLines} lines`, entries: [], lines: formatDiffHunks(diff), truncated };
}
