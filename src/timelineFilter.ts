// Pure helpers for timeline filters, search hits and prompt jumps (no daemon imports, node --test friendly).
import { joinTarget, joinInto, canExtendThought, coalesceReplies, joinPages, markTurnBoundary, firstSeqOf, lastSeqOf } from "../server/reply-coalesce.mjs";
export { coalesceReplies, joinPages, markTurnBoundary };
export type TimelineFilter = "all" | "text" | "tools" | "errors";
export const TIMELINE_FILTERS: TimelineFilter[] = ["all", "text", "tools", "errors"];

type Ent = { item: any; timestamp?: string; seqStart?: number; seqEnd?: number; sourceSeqRanges?: { startSeq: number; endSeq: number }[]; liveSeqs?: number[]; segStart?: number; turnId?: string; turnEnd?: boolean };

const isFailed = (it: any) =>
  it.status === "failed" || it.status === "error" || !!it.error || (it.detail?.exitCode != null && it.detail.exitCode !== 0);

export function matchesFilter(it: any, f: TimelineFilter): boolean {
  if (f === "all") return true;
  if (!it || typeof it !== "object") return false;
  const t = String(it.type ?? "");
  switch (f) {
    case "text":
      return t === "user_message" || t === "assistant_message" || t === "reasoning" || t === "provider_switch" || t === "handoff_pickup";
    case "tools":
      return t === "tool_call";
    case "errors":
      return t === "error" || (t === "tool_call" && isFailed(it));
  }
}

export function filterEntries<T extends Ent>(entries: T[], f: TimelineFilter): T[] {
  return f === "all" ? entries : entries.filter((e) => matchesFilter(e.item, f));
}

export type SearchLocation = { seq: number; role: "user" | "assistant"; count?: number };

/** Search hits sorted ascending by seq, de-duplicated. */
export function sortedHits(locations: SearchLocation[]): SearchLocation[] {
  const seen = new Set<number>();
  return [...locations].filter((l) => !seen.has(l.seq) && !!seen.add(l.seq)).sort((a, b) => a.seq - b.seq);
}

/** Index of the entry a seq falls in: the last entry whose seqStart <= seq. -1 when none is loaded. */
export function entryIndexForSeq(entries: Ent[], seq: number): number {
  // A reply that absorbed later text spans past the thought row after it: prefer the row whose range holds the seq.
  const holds = entries.findIndex((e) => typeof e.seqStart === "number" && e.seqStart <= seq && seq <= (e.seqEnd ?? e.seqStart));
  if (holds >= 0) return holds;
  let idx = -1;
  for (let i = 0; i < entries.length; i++) {
    const s = entries[i].seqStart;
    if (typeof s === "number" && s <= seq) idx = i;
    else if (typeof s === "number" && s > seq) break;
  }
  return idx;
}

/** Wrap-around step through a list of length n; returns -1 for an empty list. */
export function stepIndex(cur: number, dir: 1 | -1, n: number): number {
  if (n <= 0) return -1;
  if (cur < 0) return dir === 1 ? 0 : n - 1;
  return (cur + dir + n) % n;
}

/** Prompt to jump to relative to the first prompt visible at/after `seq` (prev < seq < next). */
export function adjacentPrompt<P extends { seq: number }>(prompts: P[], seq: number, dir: 1 | -1): P | null {
  const sorted = [...prompts].sort((a, b) => a.seq - b.seq);
  if (dir === 1) return sorted.find((p) => p.seq > seq) ?? null;
  for (let i = sorted.length - 1; i >= 0; i--) if (sorted[i].seq < seq) return sorted[i];
  return null;
}

const entryText = (it: any): string =>
  typeof it?.text === "string" ? it.text : typeof it?.message === "string" ? it.message : "";

/** Client-side stand-in for the daemon search (demo mode): user/assistant messages only. */
export function localSearch(entries: Ent[], query: string): SearchLocation[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const out: SearchLocation[] = [];
  entries.forEach((e, i) => {
    const t = e.item?.type;
    if (t !== "user_message" && t !== "assistant_message") return;
    const hay = entryText(e.item).toLowerCase();
    let count = 0;
    for (let p = hay.indexOf(q); p !== -1; p = hay.indexOf(q, p + q.length)) count++;
    if (count) out.push({ seq: e.seqStart ?? i, role: t === "user_message" ? "user" : "assistant", count });
  });
  return out;
}

export type TimelinePrompt = { seq: number; timestamp: string; preview: string };

export function localPrompts(entries: Ent[]): TimelinePrompt[] {
  const out: TimelinePrompt[] = [];
  entries.forEach((e, i) => {
    if (e.item?.type === "user_message") out.push({ seq: e.seqStart ?? i, timestamp: e.timestamp ?? "", preview: entryText(e.item).slice(0, 120) });
  });
  return out;
}

// ---- live stream merging (optimistic entries until the authoritative refetch lands) ----

/** Thought text across provider shapes (antigravity-cli puts it in summary/thinking/detail). */
export function reasoningText(it: any): string {
  return String(it?.text ?? it?.summary ?? it?.thinking ?? it?.detail?.text ?? "");
}

const STREAMED = new Set(["assistant_message", "reasoning"]);

/**
 * Fold one live `timeline` stream item into the loaded entries. Streamed text/reasoning chunks extend the
 * tail entry of the same type, a tool_call with the same callId replaces its row, anything else appends.
 * The debounced projected refetch replaces the whole list, so optimistic rows never linger or duplicate.
 */
const coversSeq = (e: Ent, seq: number) =>
  e.liveSeqs?.includes(seq) ||
  (e.sourceSeqRanges ? e.sourceSeqRanges.some((r) => seq >= r.startSeq && seq <= r.endSeq) : e.seqStart != null && seq >= e.seqStart && seq <= (e.seqEnd ?? e.seqStart));

/**
 * `seq` is the canonical row number of the stream event: a seq already folded into (or loaded in) an entry is
 * ignored, so redelivered events can't append their text twice. Chunk text is treated as a delta (each seq is one
 * canonical row and the projection concatenates rows via "assistant_merge"/"reasoning_merge").
 */
export function mergeLiveItem<T extends Ent>(entries: T[], item: any, timestamp?: string, seq?: number, turnId?: string): T[] {
  if (!item || typeof item !== "object") return entries;
  if (seq != null && entries.some((e) => coversSeq(e, seq))) return entries;
  const type = String(item.type ?? "");
  const last = entries[entries.length - 1];
  // Assistant text continues the last non-thought row when it is an assistant message of the same turn / message:
  // a thought in between does not split the reply (shared with toTimeline, the projected refetch and page joins).
  if (type === "assistant_message") {
    const next = { item, liveSeqs: seq != null ? [seq] : undefined, ...(turnId != null ? { turnId } : {}) } as T;
    const i = joinTarget(entries, next);
    if (i >= 0) return [...entries.slice(0, i), joinInto(entries[i], next, { trailing: entries.slice(i + 1), snapshot: true }), ...entries.slice(i + 1)];
  } else if (type === "reasoning" && canExtendThought(entries)) {
    const field = last.item.text == null && last.item.summary != null ? "summary" : "text";
    const prev = String(last.item[field] ?? "");
    const add = reasoningText(item);
    // Snapshot providers resend the whole text; delta providers send only the new part. A strictly longer text
    // that extends the tail is a snapshot (replace), everything else is a delta (append).
    const text = add.length > prev.length && add.startsWith(prev) ? add : prev + add;
    return [...entries.slice(0, -1), { ...last, item: { ...last.item, [field]: text }, liveSeqs: seq != null ? [...(last.liveSeqs ?? []), seq] : last.liveSeqs }];
  }
  if (type === "tool_call" && item.callId != null) {
    for (let i = entries.length - 1; i >= 0 && i >= entries.length - 20; i--) {
      const x = entries[i].item;
      if (x && x.type === "tool_call" && x.callId === item.callId) {
        const next = entries.slice();
        next[i] = { ...entries[i], liveSeqs: seq != null ? [...(entries[i].liveSeqs ?? []), seq] : entries[i].liveSeqs, item: { ...x, ...item, detail: { ...(x.detail ?? {}), ...(item.detail ?? {}) } } };
        return next;
      }
    }
  }
  return [...entries, { item, timestamp, liveSeqs: seq != null ? [seq] : undefined, ...(turnId != null ? { turnId } : {}) } as T];
}

/**
 * Index of the most recent reasoning entry, or -1. A thought the reply carried on past (the nearest assistant message
 * before it spans beyond the thought's seqs) is settled: it stays collapsed instead of being expanded under a finished reply.
 */
export function latestReasoningIndex(entries: Ent[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].item?.type !== "reasoning") continue;
    for (let j = i - 1; j >= 0; j--) {
      if (entries[j].item?.type !== "assistant_message") continue;
      const mFirst = firstSeqOf(entries[j]);
      const mLast = lastSeqOf(entries[j]);
      const rFirst = firstSeqOf(entries[i]);
      const rLast = lastSeqOf(entries[i]);
      if (mFirst != null && mLast != null && rFirst != null && rLast != null && mFirst <= rFirst && mLast > rLast) return -1;
      break;
    }
    return i;
  }
  return -1;
}

/** Highest canonical seq covered by the loaded entries (null when none carry a seq). */
export function maxEntrySeq(entries: Ent[]): number | null {
  let max: number | null = null;
  const bump = (n: number | undefined) => {
    if (n != null && (max === null || n > max)) max = n;
  };
  for (const e of entries) {
    bump(e.seqEnd ?? e.seqStart);
    e.liveSeqs?.forEach(bump);
    e.sourceSeqRanges?.forEach((r) => bump(r.endSeq));
  }
  return max;
}

/**
 * Whether a live stream event needs a healing refetch. Live events already fold into the entries
 * (mergeLiveItem), so the per-event refetch only guards against lost events:
 *  - "gap": seq jumped past lastSeq+1, rows are missing, refetch soon.
 *  - "unverified": no seq or no baseline to compare, refetch once the stream goes quiet.
 *  - "none": contiguous or redelivered, nothing to heal.
 */
export function syncNeeded(lastSeq: number | null, seq: number | undefined): "none" | "gap" | "unverified" {
  if (seq == null || lastSeq == null) return "unverified";
  return seq > lastSeq + 1 ? "gap" : "none";
}

/** Lowest canonical seq covered by the loaded entries (null when none carry a seq). */
export function minEntrySeq(entries: Ent[]): number | null {
  let min: number | null = null;
  const bump = (n: number | undefined) => {
    if (n != null && (min === null || n < min)) min = n;
  };
  for (const e of entries) {
    bump(e.seqStart ?? e.seqEnd);
    e.liveSeqs?.forEach(bump);
    e.sourceSeqRanges?.forEach((r) => bump(r.startSeq));
  }
  return min;
}

function serverMaxSeq(entries: Ent[]): number | null {
  let max: number | null = null;
  for (const e of entries) {
    if (typeof e.seqStart !== "number") continue;
    const hi = e.seqEnd ?? e.seqStart;
    if (max === null || hi > max) max = hi;
  }
  return max;
}

function hasDivergedOverlap(prev: Ent[], next: Ent[]): boolean {
  const bySeq = new Map<number, Ent>();
  for (const e of prev) {
    if (typeof e.seqStart === "number") bySeq.set(e.seqStart, e);
  }
  for (const e of next) {
    if (typeof e.seqStart !== "number") continue;
    const old = bySeq.get(e.seqStart);
    if (!old) continue;
    const oldType = old.item?.type;
    const nextType = e.item?.type;
    if (oldType !== nextType) return true;
    if (oldType === "user_message" && old.item?.text !== e.item?.text) return true;
  }
  return false;
}

export type TailMergeOpts = {
  prevCursor: any;
  prevEpoch: string | null;
  prevHasMore: boolean;
  nextCursor: any;
  nextEpoch: string | null;
  nextHasMore: boolean;
};

export type TailMergeResult<T extends Ent> =
  | { kind: "replace"; entries: T[]; earliestCursor: any; earliestEpoch: string | null; hasMore: boolean }
  | { kind: "merge"; entries: T[]; earliestCursor: any; earliestEpoch: string | null; hasMore: boolean }
  | { kind: "keep" }
  | { kind: "gap" };

/**
 * Merge a freshly fetched tail page into the currently loaded entries for the same agent.
 * Never drops already-loaded older messages on normal overlapping refetches; preserves the older
 * cursor/epoch/hasMore; keeps trailing optimistic live items ahead of a lagging refetch; signals
 * "gap" when the new tail does not overlap what is loaded; and replaces on real resets
 * (new real epoch, empty clear, rewind where server max seq drops, or diverged overlapping seqStart).
 */
export function mergeTailPage<T extends Ent>(prev: T[], next: T[], opts: TailMergeOpts): TailMergeResult<T> {
  const { prevCursor, prevEpoch, prevHasMore, nextCursor, nextEpoch, nextHasMore } = opts;
  const replace = (): TailMergeResult<T> => ({
    kind: "replace",
    entries: next,
    earliestCursor: nextCursor,
    earliestEpoch: nextEpoch,
    hasMore: nextHasMore,
  });

  if (prev.length === 0) return replace();
  if (prevEpoch && nextEpoch && prevEpoch !== nextEpoch) return replace();
  if (next.length === 0) return nextHasMore ? { kind: "keep" } : replace();

  const nextFirstSeq = firstSeqOf(next[0]);
  const nextLastSeq = maxEntrySeq(next);
  const prevServerMax = serverMaxSeq(prev);
  const prevMax = prevServerMax ?? maxEntrySeq(prev);

  if (nextFirstSeq == null || nextLastSeq == null || prevMax == null) return replace();
  // Real server rewind: the authoritative tail now ends strictly before the highest server-loaded seq.
  if (prevServerMax != null && nextLastSeq < prevServerMax) return replace();
  // Non-overlapping window: caller must bridge the gap or fall back to a contiguous window (never a silent hole).
  if (nextFirstSeq > prevMax) return { kind: "gap" };
  if (hasDivergedOverlap(prev, next)) return replace();

  // Keep older entries strictly before `nextFirstSeq`, plus any trailing thought row that sits inside
  // the last kept coalesced reply's seq range (e.g. `[msg(1..3), thought(2)]` when `next` starts at 2).
  const prefix: T[] = [];
  let prefixMaxEnd = -Infinity;
  for (const e of prev) {
    const lo = firstSeqOf(e);
    const hi = lastSeqOf(e);
    if (lo != null && lo < nextFirstSeq) {
      prefix.push(e);
      if (hi != null && hi > prefixMaxEnd) prefixMaxEnd = hi;
    } else if (e.item?.type === "reasoning" && hi != null && hi <= prefixMaxEnd) {
      prefix.push(e);
    } else if (typeof e.seqStart === "number" && e.seqStart >= nextFirstSeq) {
      break;
    }
  }

  // Keep trailing unconfirmed live SSE items whose seq lies past the fetched tail.
  const trailingLive: T[] = [];
  for (let i = prev.length - 1; i >= 0; i--) {
    const e = prev[i];
    if (typeof e.seqStart === "number") break;
    const lo = firstSeqOf(e);
    if (lo != null && lo > nextLastSeq) trailingLive.unshift(e);
  }

  // If the last entry in `prefix` already absorbed rows past `nextFirstSeq` (coalesced reply), skip those duplicated rows.
  let tail = next;
  if (prefix.length > 0) {
    const coveredEnd = maxEntrySeq(prefix);
    if (coveredEnd != null && coveredEnd >= nextFirstSeq) {
      let skip = 0;
      while (skip < tail.length) {
        const hi = lastSeqOf(tail[skip]);
        if (hi != null && hi <= coveredEnd) skip++;
        else break;
      }
      if (skip > 0) tail = tail.slice(skip);
    }
  }

  const mergedCore = prefix.length > 0 ? joinPages(prefix, tail) : tail;
  const entries = trailingLive.length > 0 ? [...mergedCore, ...trailingLive] : mergedCore;

  if (prefix.length > 0) {
    return {
      kind: "merge",
      entries,
      earliestCursor: prevCursor,
      earliestEpoch: prevEpoch,
      hasMore: prevHasMore,
    };
  }
  return {
    kind: "merge",
    entries,
    earliestCursor: nextCursor,
    earliestEpoch: nextEpoch,
    hasMore: nextHasMore,
  };
}

/** "Load older" stays available when the daemon says so, else when the raw (pre-coalesce) page was full. */
export function hasMoreOf(t: { hasOlder?: boolean; entries?: unknown[] }, limit = 60): boolean {
  return t.hasOlder ?? (t.entries?.length ?? 0) >= limit;
}
