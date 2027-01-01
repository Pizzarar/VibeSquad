import { useSyncExternalStore } from "react";

/**
 * One source of truth for the Shell v2 attention badges.
 *  - Decide: everything waiting on the owner across ALL projects (open decisions + proposals + queue-only attention).
 *    Every "Decide N" surface (top nav, rail, second header row, phone tab) shows this one number.
 *  - Direction queue: the part of Decide that belongs to the selected project (never larger than Decide).
 *  - Needs you (right column): this project's open chat offers and decisions only. A different, project-scoped list.
 * useCockpitAttention publishes the snapshot; surfaces that live outside its tree read it here.
 */
export type AttentionSnapshot = {
  total: number | null;
  counts: ReadonlyMap<string, number>;
  unreadable?: number;
  unreadableByProject?: ReadonlyMap<string, number>;
  incomplete?: boolean;
  incompleteProjects?: ReadonlySet<string>;
  loading?: boolean;
};

export function attentionBadges(snapshot: AttentionSnapshot | null, projectId: string | null) {
  if (!snapshot) return null;
  const direction = projectId ? snapshot.counts.get(projectId) ?? snapshot.counts.get(projectId.toLowerCase()) ?? 0 : null;
  return {
    decide: snapshot.total,
    direction: direction === null ? null : snapshot.total === null ? direction : Math.min(direction, snapshot.total),
  };
}

/** The Decide number every surface shows: the published portfolio total, or the caller's local count while no snapshot exists. */
export function decideBadgeCount(snapshot: AttentionSnapshot | null, projectId: string | null, fallback: number | null): number | null {
  if (!snapshot) return fallback;
  return snapshot.total;
}

let current: AttentionSnapshot | null = null;
const listeners = new Set<() => void>();

function sameSet(a?: ReadonlySet<string>, b?: ReadonlySet<string>): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return (a?.size ?? 0) === 0 && (b?.size ?? 0) === 0;
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function sameNumberMap(a?: ReadonlyMap<string, number>, b?: ReadonlyMap<string, number>): boolean {
  if (a === b) return true;
  const aSize = a?.size ?? 0;
  const bSize = b?.size ?? 0;
  if (aSize !== bSize) return false;
  if (aSize === 0) return true;
  for (const [k, v] of a!) if (b!.get(k) !== v) return false;
  return true;
}

export function publishAttention(next: AttentionSnapshot | null) {
  if (current === next) return;
  if (current && next && current.total === next.total
    && (current.unreadable ?? 0) === (next.unreadable ?? 0)
    && sameNumberMap(current.unreadableByProject, next.unreadableByProject)
    && Boolean(current.incomplete) === Boolean(next.incomplete)
    && Boolean(current.loading) === Boolean(next.loading)
    && sameSet(current.incompleteProjects, next.incompleteProjects)
    && current.counts.size === next.counts.size
    && [...next.counts].every(([id, count]) => current!.counts.get(id) === count)) return;
  current = next;
  listeners.forEach(listener => listener());
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const usePublishedAttention = () => useSyncExternalStore(subscribe, () => current, () => null);

/**
 * The rail's Needs you number, published by the mounted rail so the cockpit header's "Decide N" can show the very same rows it
 * links to (railNeedsCount, this project only). Null while no owner rail is mounted.
 */
export type RailNeedsSnapshot = { projectId: string | null; count: number };
let railNeeds: RailNeedsSnapshot | null = null;
const railListeners = new Set<() => void>();
export function publishRailNeeds(next: RailNeedsSnapshot | null) {
  if (railNeeds === next || (railNeeds && next && railNeeds.projectId === next.projectId && railNeeds.count === next.count)) return;
  railNeeds = next;
  railListeners.forEach(listener => listener());
}
const subscribeRail = (listener: () => void) => { railListeners.add(listener); return () => { railListeners.delete(listener); }; };
export const usePublishedRailNeeds = () => useSyncExternalStore(subscribeRail, () => railNeeds, () => null);
