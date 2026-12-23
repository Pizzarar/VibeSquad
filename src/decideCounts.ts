import { withoutChatDecisionMirrors } from "./attentionItems.ts";
import { isViewAsleep } from "./boringFolders.ts";
import type { DecisionItem } from "./BoringDecisionDesk";
import type { ChatDecisionState } from "./DecisionCard";
import type { FolderDef, TeamView } from "./teams";

export type DecideCountInput = {
  /** Open logged decisions (off-screen ones included). */
  decisions: readonly DecisionItem[];
  /** All project views. */
  views: readonly TeamView[];
  /** Folder definitions (used to identify asleep projects). */
  folders: readonly FolderDef[];
  /** Unanswered chat asks per project (keyed by lowercase projectId). */
  chatOffersByProject: ReadonlyMap<string, readonly ChatDecisionState[]>;
  /** Waiting proposals per project (keyed by projectId, case-insensitive). */
  proposalCounts?: Readonly<Record<string, number>>;
  /** False while the decisions feed is still loading or has an error. */
  decisionsKnown: boolean;
};

export type DecideCounts = {
  /** Total open asks + waiting proposals in awake projects (deduped), or null when unknown. */
  total: number | null;
  /** Per-project count for awake projects (lowercase projectId -> count, includes waiting proposals). */
  byProject: ReadonlyMap<string, number>;
  /** Uncounted asks + waiting proposals in asleep projects (deduped). */
  asleepCount: number;
  /** Oldest asleep ask timestamp (ms), or null if none. */
  asleepOldestTs: number | null;
  /** Deduped awake logged decisions (with chat mirrors suppressed). */
  awakeDecisions: DecisionItem[];
  /** Deduped asleep logged decisions (with chat mirrors suppressed). */
  asleepDecisions: DecisionItem[];
};

function dedupeDecisions(decisions: readonly DecisionItem[]): DecisionItem[] {
  const seen = new Set<string>();
  const out: DecisionItem[] = [];
  for (const item of decisions) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function dedupeUnansweredOffers(offers: readonly ChatDecisionState[], seen: Set<string>): ChatDecisionState[] {
  const out: ChatDecisionState[] = [];
  for (const offer of offers) {
    if (offer.answered || seen.has(offer.id)) continue;
    seen.add(offer.id);
    out.push(offer);
  }
  return out;
}

/**
 * Single source of truth for Decide counts across every button, badge, tab, and the One Decide page.
 * Count = open logged decisions (off-screen included) + unanswered chat asks, in awake projects, deduped.
 * Stopped or errored agents never count. Asleep projects' asks are tracked separately and uncounted.
 * Unknown data (not yet loaded or feed error) yields `total: null`.
 */
export function computeDecideCounts(input: DecideCountInput): DecideCounts {
  const folders = [...input.folders];
  const asleepProjects = new Set(
    input.views
      .filter((view) => isViewAsleep(view, folders))
      .map((view) => view.team.id.toLowerCase()),
  );

  let dedupedDecisions = dedupeDecisions(input.decisions);
  for (const [projectId, offers] of input.chatOffersByProject) {
    if (offers.length) {
      dedupedDecisions = withoutChatDecisionMirrors(dedupedDecisions, projectId, offers);
    }
  }

  const awakeDecisions: DecisionItem[] = [];
  const asleepDecisions: DecisionItem[] = [];
  const byProject = new Map<string, number>();

  for (const view of input.views) {
    const id = view.team.id.toLowerCase();
    if (!asleepProjects.has(id)) byProject.set(id, 0);
  }

  for (const item of dedupedDecisions) {
    const projectId = item.squad.toLowerCase();
    if (asleepProjects.has(projectId)) {
      asleepDecisions.push(item);
    } else {
      awakeDecisions.push(item);
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
    }
  }

  const seenOffers = new Set<string>();
  let awakeOfferCount = 0;
  let asleepOfferCount = 0;
  let asleepOldestTs: number | null = null;

  const noteAsleepTs = (ts: number) => {
    if (!Number.isFinite(ts) || ts <= 0) return;
    asleepOldestTs = asleepOldestTs === null ? ts : Math.min(asleepOldestTs, ts);
  };

  for (const item of asleepDecisions) noteAsleepTs(item.ts);

  for (const [rawProjectId, offers] of input.chatOffersByProject) {
    const projectId = rawProjectId.toLowerCase();
    const unanswered = dedupeUnansweredOffers(offers, seenOffers);
    if (!unanswered.length) continue;
    if (asleepProjects.has(projectId)) {
      asleepOfferCount += unanswered.length;
    } else {
      awakeOfferCount += unanswered.length;
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + unanswered.length);
    }
  }

  let awakeProposalCount = 0;
  let asleepProposalCount = 0;
  for (const [rawProjectId, rawCount] of Object.entries(input.proposalCounts ?? {})) {
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    if (count === 0) continue;
    const projectId = rawProjectId.toLowerCase();
    if (asleepProjects.has(projectId)) {
      asleepProposalCount += count;
    } else {
      awakeProposalCount += count;
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + count);
    }
  }

  const total = input.decisionsKnown ? awakeDecisions.length + awakeOfferCount + awakeProposalCount : null;
  const asleepCount = asleepDecisions.length + asleepOfferCount + asleepProposalCount;

  return {
    total,
    byProject,
    asleepCount,
    asleepOldestTs,
    awakeDecisions,
    asleepDecisions,
  };
}

/** Format a Decide count for buttons/badges: `"—"` when unknown, else `String(count)`. */
export function formatDecideCount(count: number | null): string {
  return count === null ? "—" : String(count);
}
