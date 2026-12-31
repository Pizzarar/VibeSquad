// One Chat backstage folding & summary helpers (idea-3077).
// Folds routine handoffs, restarts, routing/failover notices, and routine check-ins into one
// collapsed expandable summary row while keeping decisions, mixed-intent acks, changed outcomes,
// and material blockers visible in the main One Chat thread.

import { hasOneChatAck } from "./oneChatAck.ts";
import { isConversationBoundary, isHandoffBootEntry } from "./oneChatHandoff.ts";

export type BackstageCategory = "handoffs" | "restarts" | "routing" | "status";

export type BackstageRun = {
  key: string;
  count: number;
  categories: BackstageCategory[];
};

export type BackstageEntryLike = {
  item?: any;
  seqStart?: number;
  turnOwner?: string;
  turnOwnerQueued?: boolean;
  turnEnd?: boolean;
  ownerBoundary?: boolean;
  oneChatAck?: unknown;
  commitments?: unknown;
};

const OWNER_CALLOUT_TYPES = new Set([
  "needs-you",
  "needs_you",
  "decision",
  "blocker",
  "outcome_changed",
]);

const ROUTINE_BACKSTAGE_TYPES = new Set([
  "handoff",
  "restart",
  "failover",
  "routing",
  "status_checkin",
]);

const CATEGORY_ORDER: BackstageCategory[] = ["handoffs", "restarts", "routing", "status"];

function isAgentTrafficItem(item: any): boolean {
  if (!item || typeof item !== "object" || item.type !== "user_message") return false;
  return Boolean(
    item.owner === false ||
    (typeof item.senderId === "string" && item.senderId) ||
    item.serverPing === true ||
    (typeof item.origin === "string" && item.origin) ||
    item.resume === true,
  );
}

function isInternalStepEntry(
  entry: BackstageEntryLike,
  compactOverlordChat: boolean,
  opts: { isFailedTool: (item: any) => boolean },
): boolean {
  const type = entry.item?.type;
  if (type === "reasoning") return true;
  if (type === "tool_call") return !(compactOverlordChat && opts.isFailedTool(entry.item));
  return false;
}

function isNonOwnerEntry(entry: BackstageEntryLike): boolean {
  if (entry.turnOwner && entry.turnOwner !== "owner") return true;
  return isAgentTrafficItem(entry.item);
}

function isOwnerContextAt(entries: readonly BackstageEntryLike[], index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const e = entries[i];
    if (isConversationBoundary(e)) return false;
    if (e.turnEnd || e.ownerBoundary) return false;
    // A queued input did not produce the open turn's output; keep looking for the actual owner context.
    if (e.turnOwnerQueued) continue;
    if (e.turnOwner === "owner") return true;
    if (e.turnOwner && e.turnOwner !== "owner") return false;
    if (e.item?.type === "user_message") return !isAgentTrafficItem(e.item);
  }
  return false;
}

function hasAdjacentNonOwner(entries: readonly BackstageEntryLike[], index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const e = entries[i];
    if (isConversationBoundary(e)) break;
    if (e.turnOwner) return e.turnOwner !== "owner";
    if (e.item?.type === "user_message") return isAgentTrafficItem(e.item);
  }
  for (let i = index + 1; i < entries.length; i++) {
    const e = entries[i];
    if (isConversationBoundary(e)) break;
    if (e.turnOwner) return e.turnOwner !== "owner";
    if (e.item?.type === "user_message") return isAgentTrafficItem(e.item);
  }
  return false;
}

export function isRoutineBackstageEntry(entry: BackstageEntryLike): boolean {
  if (!entry) return false;
  if (entry.turnOwner && entry.turnOwner !== "owner") return true;
  const it = entry.item;
  if (!it || typeof it !== "object") return false;
  if (it.backstage === true) return true;
  if (isAgentTrafficItem(it)) return true;
  if (typeof it.type === "string" && ROUTINE_BACKSTAGE_TYPES.has(it.type)) return true;
  return false;
}

export function isOwnerCalloutEntry(
  entry: BackstageEntryLike,
  hasVsFence: (text: string) => boolean,
): boolean {
  if (!entry) return false;
  if (hasOneChatAck(entry)) return true;
  const it = entry.item;
  if (it && typeof it === "object") {
    if (typeof it.type === "string" && OWNER_CALLOUT_TYPES.has(it.type)) return true;
    if (it.materialBlocker === true || it.outcomeChanged === true) return true;
    if (typeof it.text === "string" && hasVsFence(it.text)) return true;
  }
  return false;
}

function hasCleanTurnEnd(
  entries: readonly BackstageEntryLike[],
  from: number,
  first: BackstageEntryLike,
  compactOverlordChat: boolean,
  opts: {
    hasVsFence: (text: string) => boolean;
    isFailedTool: (item: any) => boolean;
  },
): boolean {
  for (let i = from; i < entries.length; i++) {
    const e = entries[i];
    if (isConversationBoundary(e)) return false;
    if (i > from && e.item?.type === "user_message") return false;
    if (e.turnOwner === "owner") return false;
    if (e.turnOwner && first.turnOwner && e.turnOwner !== first.turnOwner) return false;
    if (isOwnerCalloutEntry(e, opts.hasVsFence)) return false;
    if (e.item?.type === "error" || e.item?.error || opts.isFailedTool(e.item)) return false;
    if (e.turnEnd) return true;
    if (e.ownerBoundary) return false;
    if (!isInternalStepEntry(e, compactOverlordChat, opts) && e.item?.type !== "assistant_message") {
      return false;
    }
  }
  return false;
}

function isUnownedAgentReply(
  entries: readonly BackstageEntryLike[],
  start: number,
  end: number,
  firstNonOwner: boolean,
  compactOverlordChat: boolean,
  opts: {
    hasVsFence: (text: string) => boolean;
    isFailedTool: (item: any) => boolean;
  },
): boolean {
  const first = entries[start];
  const entry = entries[end];
  if (!firstNonOwner || first.turnOwnerQueued || first.turnOwner === "owner") return false;
  if (entry.turnOwner || entry.item?.type !== "assistant_message") return false;
  if (!first.turnOwner && isOwnerContextAt(entries, start)) return false;
  if (isOwnerContextAt(entries, end) || isOwnerCalloutEntry(entry, opts.hasVsFence)) return false;
  if (entry.item?.error || opts.isFailedTool(entry.item)) return false;
  if (entries.slice(start, end).some((e) => e.item?.type === "error" || opts.isFailedTool(e.item))) return false;
  const prev = entries[end - 1];
  if (end > start + 1 && isInternalStepEntry(prev, compactOverlordChat, opts)) return true;
  // Fold direct acks and multi-reply/stream rows without an immediately preceding internal step
  // only when grounded in a non-owner user_message and a clean turnEnd (still fail-open when
  // unclosed, interrupted by ownerBoundary/conversation boundary, or clipped).
  if (first.item?.type !== "user_message") return false;
  const followsNonOwnerTurn =
    prev === first ||
    isInternalStepEntry(prev, compactOverlordChat, opts) ||
    (prev.item?.type === "assistant_message" &&
      (!prev.turnOwner || (Boolean(first.turnOwner) && prev.turnOwner === first.turnOwner)));
  if (!followsNonOwnerTurn) return false;
  return hasCleanTurnEnd(entries, end, first, compactOverlordChat, opts);
}

export function classifyBackstageTurn(turn: readonly BackstageEntryLike[]): BackstageCategory[] {
  const found = new Set<BackstageCategory>();
  for (const entry of turn) {
    const type = typeof entry.item?.type === "string" ? entry.item.type.toLowerCase() : "";
    const owner = typeof entry.turnOwner === "string" ? entry.turnOwner.toLowerCase() : "";
    const text = typeof entry.item?.text === "string" ? entry.item.text : "";

    if (type === "handoff" || owner === "handoff" || /\bhandoff\b|\bhanded off\b|\bhanding off\b/i.test(text)) {
      found.add("handoffs");
    }
    if (type === "restart" || owner === "restart" || /\brestart(?:ed|ing)?\b|\brespawn(?:ed)?\b|\bsuccessor\b/i.test(text)) {
      found.add("restarts");
    }
    if (type === "failover" || type === "routing" || owner === "failover" || owner === "routing" || /\bfailover\b|\brerout(?:ed|ing)\b|\brouting\b/i.test(text)) {
      found.add("routing");
    }
  }
  if (found.size === 0) found.add("status");
  return CATEGORY_ORDER.filter((c) => found.has(c));
}

function mergeCategories(existing: BackstageCategory[], incoming: BackstageCategory[]): BackstageCategory[] {
  const set = new Set<BackstageCategory>([...existing, ...incoming]);
  return CATEGORY_ORDER.filter((c) => set.has(c));
}

/** True when `entries` contains at least one readable message authored by the owner (not agent traffic, server pings, or boot prompts). */
export function hasOwnerReadableMessage(entries: readonly BackstageEntryLike[]): boolean {
  for (const entry of entries) {
    const it = entry?.item;
    if (!it || typeof it !== "object" || it.type !== "user_message") continue;
    if (it.owner === false) continue;
    if (isAgentTrafficItem(it)) continue;
    if (entry.turnOwner && entry.turnOwner !== "owner") continue;
    if (isHandoffBootEntry(entry)) continue;
    return true;
  }
  return false;
}

/**
 * Newest non-empty assistant reply whose enclosing turn has finished (`turnEnd`, `ownerBoundary`,
 * conversation boundary, or a subsequent non-queued user turn). Partial streaming replies return null
 * so the previous finished reply stays visible while a new turn is still running.
 */
export function findLatestFinishedReply<T extends BackstageEntryLike>(entries: readonly T[]): T | null {
  let sawTurnEnd = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry) continue;
    if (isConversationBoundary(entry)) {
      sawTurnEnd = true;
      continue;
    }
    if (entry.item?.type === "assistant_message") {
      const text = typeof entry.item.text === "string" ? entry.item.text : "";
      if ((entry.turnEnd || entry.ownerBoundary || sawTurnEnd) && text.trim().length > 0) {
        return entry;
      }
    }
    if (entry.turnEnd || entry.ownerBoundary || (entry.item?.type === "user_message" && !entry.turnOwnerQueued)) {
      sawTurnEnd = true;
    }
  }
  return null;
}

export function computeBackstageRuns<T extends BackstageEntryLike>(
  entries: readonly T[],
  compactOverlordChat: boolean,
  opts: {
    hasVsFence: (text: string) => boolean;
    isFailedTool: (item: any) => boolean;
    /** idea-3139: a tool call open right now. Its row stays out of the fold; the rest of its turn folds as usual. */
    isOpenTool?: (entry: T) => boolean;
    /** Keep the newest finished assistant reply readable even when an agent or server started that turn. Defaults to `compactOverlordChat`. */
    keepLatestReply?: boolean;
  },
): Map<T, BackstageRun> {
  const isOpen = (entry: T) => opts.isOpenTool?.(entry) ?? false;
  const latestFinishedReply = (opts.keepLatestReply ?? compactOverlordChat) ? findLatestFinishedReply(entries) : null;
  const runs = new Map<T, BackstageRun>();
  let run: BackstageRun | undefined;
  const lastBoundary = entries.reduce((last, entry, idx) => (isConversationBoundary(entry) ? idx : last), -1);
  const boundaryCount = entries.reduce((n, entry) => n + (isConversationBoundary(entry) ? 1 : 0), 0);
  let segment = 0;

  for (let start = 0; start < entries.length;) {
    const first = entries[start];
    if (isConversationBoundary(first)) {
      run = undefined;
      segment++;
      start++;
      continue;
    }
    const firstNonOwner = isNonOwnerEntry(first) && first.turnOwner !== "owner";
    const unownedNonOwnerStep =
      compactOverlordChat &&
      !first.turnOwner &&
      isInternalStepEntry(first, compactOverlordChat, opts) &&
      !isOwnerContextAt(entries, start) &&
      (run !== undefined || hasAdjacentNonOwner(entries, start));
    const firstBackstage = isRoutineBackstageEntry(first) || unownedNonOwnerStep;
    let end = start + 1;
    while (
      !isConversationBoundary(first) &&
      end < entries.length &&
      !(entries[end - 1].turnEnd || entries[end - 1].ownerBoundary) &&
      entries[end].item?.type !== "user_message" &&
      !isConversationBoundary(entries[end]) &&
      (entries[end].turnOwner === first.turnOwner ||
        (firstNonOwner && !entries[end].turnOwner && isInternalStepEntry(entries[end], compactOverlordChat, opts)) ||
        (unownedNonOwnerStep && !entries[end].turnOwner && isInternalStepEntry(entries[end], compactOverlordChat, opts)) ||
        isUnownedAgentReply(entries, start, end, firstNonOwner, compactOverlordChat, opts)) &&
      (isRoutineBackstageEntry(entries[end]) === firstBackstage ||
        (firstNonOwner && !entries[end].turnOwner && isInternalStepEntry(entries[end], compactOverlordChat, opts)) ||
        (unownedNonOwnerStep && !entries[end].turnOwner && isInternalStepEntry(entries[end], compactOverlordChat, opts)) ||
        isUnownedAgentReply(entries, start, end, firstNonOwner, compactOverlordChat, opts))
    ) {
      end++;
    }

    const runKeyAt = (idx: number, entry: T) => {
      const prefix = idx < lastBoundary ? "previous" : "current";
      const src = typeof (entry as any).sourceAgentId === "string" && (entry as any).sourceAgentId ? `${(entry as any).sourceAgentId}:` : "";
      const seg = !src && boundaryCount > 1 ? `s${segment}:` : "";
      return `${prefix}:${src}${seg}${entry.seqStart ?? idx}`;
    };

    if (!firstBackstage) {
      run = undefined;
    } else {
      const turn = entries.slice(start, end);
      const keepVisible = turn.some(
        (entry) =>
          isOwnerCalloutEntry(entry, opts.hasVsFence) ||
          (compactOverlordChat && (entry.item?.type === "error" || opts.isFailedTool(entry.item))),
      );
      if (keepVisible) {
        const categories = classifyBackstageTurn(turn);
        let folded = false;
        for (let k = 0; k < turn.length; k++) {
          const entry = turn[k];
          if (isOpen(entry)) continue;
          const isInternal =
            isInternalStepEntry(entry, compactOverlordChat, opts) &&
            !isOwnerCalloutEntry(entry, opts.hasVsFence);
          if (isInternal) {
            if (!run) {
              run = {
                key: runKeyAt(start + k, entry),
                count: 0,
                categories: [],
              };
            }
            if (!folded) {
              run.count++;
              run.categories = mergeCategories(run.categories, categories);
              folded = true;
            }
            runs.set(entry, run);
          } else if (!(compactOverlordChat && isAgentTrafficItem(entry.item))) {
            run = undefined;
            folded = false;
          }
        }
        run = undefined;
      } else if (!turn.every((entry) => isOpen(entry) || entry === latestFinishedReply)) {
        const categories = classifyBackstageTurn(turn);
        let folded = false;
        for (let k = 0; k < turn.length; k++) {
          const entry = turn[k];
          if (isOpen(entry)) continue;
          if (entry === latestFinishedReply) {
            // Leave the newest finished reply visible in place and end the run so backstage rows stay contiguous.
            run = undefined;
            folded = false;
            continue;
          }
          if (!run) {
            run = {
              key: runKeyAt(start + k, entry),
              count: 0,
              categories: [],
            };
          }
          if (!folded) {
            run.count++;
            run.categories = mergeCategories(run.categories, categories);
            folded = true;
          }
          runs.set(entry, run);
        }
        if (latestFinishedReply && turn.includes(latestFinishedReply)) {
          run = undefined;
        }
      }
    }
    start = end;
  }
  return runs;
}

export function formatBackstageSummary(run: BackstageRun, expanded: boolean): string {
  const noun = run.count === 1 ? "agent update" : "agent updates";
  const nonStatus = run.categories.filter((c) => c !== "status");
  const detail = nonStatus.length > 0 ? ` (${run.categories.join(", ")})` : "";
  const action = expanded ? "Hide" : "Show";
  return `${run.count} ${noun}${detail} · ${action}`;
}
