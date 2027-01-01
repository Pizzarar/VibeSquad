import { matchesChatDecision } from "./attentionItems.ts";
import { isViewAsleep } from "./boringFolders.ts";
import { messageSource } from "./contextChipLogic.ts";
import type { DecisionItem } from "./BoringDecisionDesk";
import type { ChatDecisionState } from "./DecisionCard";
import { scopedChatAskId } from "./decisionLogic.ts";
import type { FolderDef, TeamView } from "./teams";

export type DecideCountInput = {
  /** Open logged decisions (off-screen ones included). */
  decisions: readonly DecisionItem[];
  /** All project views. */
  views: readonly TeamView[];
  /** Folder definitions (used to identify asleep projects). */
  folders: readonly FolderDef[];
  /** Unanswered (and answered, for mirror suppression) chat asks per project (keyed by lowercase projectId). */
  chatOffersByProject: ReadonlyMap<string, readonly ChatDecisionState[]>;
  /** Waiting proposals per project (keyed by projectId, case-insensitive). */
  proposalCounts?: Readonly<Record<string, number>>;
  /** False while the decisions feed is still loading or has an error. */
  decisionsKnown: boolean;
  /** Number of chats that could not be read completely (e.g. after 10m give-up or dropped oversized line). */
  unreadableCount?: number;
};

export type DecideCounts = {
  /** Total open asks + waiting proposals in awake projects (deduped, without `older` asks), or null when unknown. */
  total: number | null;
  /** Waiting proposals counted inside `total` (awake projects). */
  proposalTotal: number;
  /** Number of chats that could not be read completely. */
  unreadableCount: number;
  /** Per-project count for awake projects (lowercase projectId -> count, includes waiting proposals). */
  byProject: ReadonlyMap<string, number>;
  /** Uncounted asks + waiting proposals in asleep projects (deduped). */
  asleepCount: number;
  /** Oldest asleep ask timestamp (ms), or null if none. */
  asleepOldestTs: number | null;
  /** Deduped awake logged decisions (canonical; kept over unanswered chat mirrors). */
  awakeDecisions: DecisionItem[];
  /** Deduped asleep logged decisions (canonical; kept over unanswered chat mirrors). */
  asleepDecisions: DecisionItem[];
  /** Deduped unanswered unlogged chat asks per project (canonical scoped ids; same collection counted in total & byProject). */
  unloggedChatOffersByProject: ReadonlyMap<string, ChatDecisionState[]>;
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

/**
 * Single source of truth for Decide counts and outstanding asks across every button, badge, tab, and One Decide.
 * Canonical precedence:
 * - An open logged decision (`ny-`/`nl-`) wins over any unanswered chat mirror of the same ask, so answering uses
 *   the server's claim/closed checks and the ask is counted once.
 * - An answered chat offer suppresses its matching logged mirror (the ask was already answered in chat).
 * - Unlogged unanswered chat asks are scoped by project (`scopedChatAskId`) so identical choice asks from different
 *   projects stay distinct with their own counts, drafts, and dismissals.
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

  // Build normalized chat offer list per project (lowercase key), scoping ids to their project origin.
  const normSummary = (s: string | undefined) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().toLowerCase() : "");
  const normalizedOffersByProject = new Map<string, ChatDecisionState[]>();
  const answeredByProject = new Map<string, ChatDecisionState[]>();
  const ambiguityByProject = new Map<string, { shared: Set<string>; duplicateSummary: Set<string> }>();
  for (const [rawProjectId, offers] of input.chatOffersByProject) {
    const projectId = rawProjectId.toLowerCase();
    const list = normalizedOffersByProject.get(projectId) ?? [];
    const answered = answeredByProject.get(projectId) ?? [];
    for (const offer of offers) {
      const canonical = { ...offer, id: scopedChatAskId(offer.id, projectId) };
      list.push(canonical);
      if (canonical.answered) answered.push(canonical);
    }
    if (list.length) {
      normalizedOffersByProject.set(projectId, list);
      const summariesByRef = new Map<string, Map<string, string>>();
      const duplicateSummary = new Set<string>();
      for (const offer of list) {
        if (!offer.sourceRef) continue;
        let byId = summariesByRef.get(offer.sourceRef);
        if (!byId) {
          byId = new Map<string, string>();
          summariesByRef.set(offer.sourceRef, byId);
        }
        if (byId.has(offer.id)) continue;
        const sum = normSummary(offer.summary);
        if (sum) {
          for (const other of byId.values()) {
            if (other === sum) {
              duplicateSummary.add(offer.sourceRef);
              break;
            }
          }
        }
        byId.set(offer.id, sum);
      }
      const shared = new Set<string>();
      for (const [ref, byId] of summariesByRef) {
        if (byId.size > 1) shared.add(ref);
      }
      ambiguityByProject.set(projectId, { shared, duplicateSummary });
    }
    if (answered.length) answeredByProject.set(projectId, answered);
  }

  // Only answered chat offers suppress matching logged decisions; unanswered chat mirrors yield to the logged decision.
  const dedupedDecisions = dedupeDecisions(input.decisions).filter((item) => {
    const projectId = item.squad.toLowerCase();
    const answered = answeredByProject.get(projectId);
    const ambig = ambiguityByProject.get(projectId);
    return !answered || !answered.some((offer) => matchesChatDecision(item, offer, offer.sourceRef && ambig ? {
      ambiguousSourceRef: ambig.shared.has(offer.sourceRef),
      duplicateSummary: ambig.duplicateSummary.has(offer.sourceRef),
    } : undefined));
  });

  const awakeDecisions: DecisionItem[] = [];
  const asleepDecisions: DecisionItem[] = [];
  const byProject = new Map<string, number>();

  for (const view of input.views) {
    const id = view.team.id.toLowerCase();
    if (!asleepProjects.has(id)) byProject.set(id, 0);
  }

  const openDecisionsByProject = new Map<string, DecisionItem[]>();
  for (const item of dedupedDecisions) {
    const projectId = item.squad.toLowerCase();
    const projList = openDecisionsByProject.get(projectId) ?? [];
    projList.push(item);
    openDecisionsByProject.set(projectId, projList);
    if (asleepProjects.has(projectId)) {
      asleepDecisions.push(item);
    } else {
      awakeDecisions.push(item);
      if (item.older) continue; // folded under "Older questions" on Decide, so no badge asks for it
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + 1);
    }
  }

  const seenOffers = new Set<string>();
  const unloggedChatOffersByProject = new Map<string, ChatDecisionState[]>();
  let awakeOfferCount = 0;
  let asleepOfferCount = 0;
  let asleepOldestTs: number | null = null;

  const noteAsleepTs = (ts: number) => {
    if (!Number.isFinite(ts) || ts <= 0) return;
    asleepOldestTs = asleepOldestTs === null ? ts : Math.min(asleepOldestTs, ts);
  };

  for (const item of asleepDecisions) noteAsleepTs(item.ts);

  for (const [projectId, offers] of normalizedOffersByProject) {
    const openDecisions = openDecisionsByProject.get(projectId) ?? [];
    const ambig = ambiguityByProject.get(projectId);
    const unlogged: ChatDecisionState[] = [];
    for (const offer of offers) {
      if (offer.answered || seenOffers.has(offer.id)) continue;
      if (openDecisions.some((item) => matchesChatDecision(item, offer, offer.sourceRef && ambig ? {
        ambiguousSourceRef: ambig.shared.has(offer.sourceRef),
        duplicateSummary: ambig.duplicateSummary.has(offer.sourceRef),
      } : undefined))) continue;
      seenOffers.add(offer.id);
      unlogged.push(offer);
    }
    if (!unlogged.length) continue;
    unloggedChatOffersByProject.set(projectId, unlogged);
    if (asleepProjects.has(projectId)) {
      asleepOfferCount += unlogged.length;
      for (const offer of unlogged) noteAsleepTs(Date.parse(messageSource(offer.sourceRef)?.timestamp ?? ""));
    } else {
      awakeOfferCount += unlogged.length;
      byProject.set(projectId, (byProject.get(projectId) ?? 0) + unlogged.length);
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

  const total = input.decisionsKnown ? awakeDecisions.filter((item) => !item.older).length + awakeOfferCount + awakeProposalCount : null;
  const asleepCount = asleepDecisions.length + asleepOfferCount + asleepProposalCount;
  const unreadableCount = typeof input.unreadableCount === "number" && Number.isFinite(input.unreadableCount) && input.unreadableCount > 0
    ? Math.floor(input.unreadableCount)
    : 0;

  return {
    total,
    proposalTotal: awakeProposalCount,
    unreadableCount,
    byProject: input.decisionsKnown ? byProject : new Map(),
    asleepCount,
    asleepOldestTs,
    awakeDecisions,
    asleepDecisions,
    unloggedChatOffersByProject,
  };
}

/** True when a count should render as the neutral grey unknown dash (unknown, or 0 known with unreadable chats / incomplete proposals). */
export function isDecideCountDash(count: number | null, unreadable = 0, incomplete = false): boolean {
  return count === null || ((unreadable > 0 || incomplete) && count === 0);
}

/**
 * Return the unreadable chat count applicable to a single project.
 * Missing, empty, blank-only, or partial attribution fails closed to conservative unknown
 * (any unattributed remainder is added so a healthy project never shows a false 0).
 */
export function projectUnreadableCount(
  globalUnreadable: number,
  unreadableByProject: ReadonlyMap<string, number> | undefined,
  projectId: string,
): number {
  const total = typeof globalUnreadable === "number" && Number.isFinite(globalUnreadable) && globalUnreadable > 0
    ? Math.floor(globalUnreadable)
    : 0;
  if (total === 0) return 0;
  if (!unreadableByProject || unreadableByProject.size === 0) return total;
  const key = projectId.trim().toLowerCase();
  let attributedSum = 0;
  let own = 0;
  for (const [rawKey, rawVal] of unreadableByProject) {
    const norm = rawKey.trim().toLowerCase();
    const count = typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0 ? Math.floor(rawVal) : 0;
    if (!norm || count === 0) continue;
    attributedSum += count;
    if (norm === key) own += count;
  }
  if (attributedSum === 0) return total;
  const unattributed = Math.max(0, total - attributedSum);
  return own + unattributed;
}

/** True when a single project's Decide count is incomplete/unready (empty or omitted set fails closed). */
export function isProjectDecideIncomplete(
  incomplete: boolean,
  incompleteProjects: ReadonlySet<string> | undefined,
  projectId: string,
): boolean {
  return incomplete && (!incompleteProjects || incompleteProjects.size === 0 || incompleteProjects.has(projectId.toLowerCase()));
}

/** True when any project in a group (e.g. a Home folder) has an incomplete/unready Decide count. */
export function isAnyProjectDecideIncomplete(
  incomplete: boolean,
  incompleteProjects: ReadonlySet<string> | undefined,
  projectIds: readonly string[],
): boolean {
  return incomplete && (!incompleteProjects || incompleteProjects.size === 0 || projectIds.some((id) => incompleteProjects.has(id.toLowerCase())));
}

/** Format a Decide count for buttons/badges: `"—"` when unknown or 0-with-unreadable/incomplete, `"3+"` when partial, else `String(count)`. */
export function formatDecideCount(count: number | null, unreadable = 0, incomplete = false): string {
  if (count === null) return "—";
  if (unreadable > 0 || incomplete) return count > 0 ? `${count}+` : "—";
  return String(count);
}

/** Banner copy on the Decide page when one or more chats could not be read completely. */
export function unreadableChatsCopy(count: number): string {
  return `${count} ${count === 1 ? "chat" : "chats"} could not be read, so there may be more.`;
}

/** Decide heading: names proposals apart from asks so "2 asks, 1 proposal need you" never reads as "3 asks". */
export function decideHeadingLabel(total: number, proposals: number, partial = false): string {
  const plus = partial ? "+" : "";
  const p = Math.max(0, Math.min(proposals, total));
  const asks = total - p;
  if (p === 0) return `${total}${plus} ${total === 1 && !partial ? "ask needs" : "asks need"} you`;
  if (asks === 0) return `${total}${plus} ${total === 1 && !partial ? "proposal needs" : "proposals need"} you`;
  return `${total}${plus} items need you (${asks} ${asks === 1 ? "ask" : "asks"}, ${p} ${p === 1 ? "proposal" : "proposals"})`;
}
