export const STATION_ORDER_STORAGE_KEY = "vs.shellV2.stationOrder.v1";

export type StationOrderStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Keep saved stations in their chosen order, then append stations added by a newer catalog. */
export function reconcileStationOrder(saved: unknown, stationIds: readonly string[]): string[] {
  const live = [...new Set(stationIds.filter(id => typeof id === "string" && id.length > 0))];
  if (!Array.isArray(saved)) return live;
  const available = new Set(live);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of saved) {
    if (typeof id !== "string" || !available.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  for (const id of live) if (!seen.has(id)) ordered.push(id);
  return ordered;
}

/** Move an id to its final zero-based index without mutating the input order. */
export function moveToIndex(order: readonly string[], id: string, index: number): string[] {
  const from = order.indexOf(id);
  if (from < 0 || !Number.isInteger(index)) return [...order];
  const to = Math.max(0, Math.min(order.length - 1, index));
  if (from === to) return [...order];
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

export function moveLeft(order: readonly string[], id: string): string[] {
  const index = order.indexOf(id);
  return index <= 0 ? [...order] : moveToIndex(order, id, index - 1);
}

export function moveRight(order: readonly string[], id: string): string[] {
  const index = order.indexOf(id);
  return index < 0 || index >= order.length - 1 ? [...order] : moveToIndex(order, id, index + 1);
}

export function reset(stationIds: readonly string[]): string[] {
  return reconcileStationOrder(null, stationIds);
}

function browserStorage(): StationOrderStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStationOrder(stationIds: readonly string[], storage: StationOrderStorage | null = browserStorage()): string[] {
  if (!storage) return reset(stationIds);
  try {
    const saved = storage.getItem(STATION_ORDER_STORAGE_KEY);
    return reconcileStationOrder(saved === null ? null : JSON.parse(saved), stationIds);
  } catch {
    return reset(stationIds);
  }
}

/** Returns false when browser storage is unavailable; callers can still keep the in-memory order. */
export function writeStationOrder(order: readonly string[], storage: StationOrderStorage | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(STATION_ORDER_STORAGE_KEY, JSON.stringify(order));
    return true;
  } catch {
    return false;
  }
}

export function clearStationOrder(storage: StationOrderStorage | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(STATION_ORDER_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** Cockpit strip: the default primary row, then the tabs behind "More". Non-cockpit pages keep the catalog order. */
export const COCKPIT_PRIMARY_IDS = ["timeline", "try", "storybook", "blueprint", "darkroom", "gallery", "wireframe", "conference", "usage"] as const;
/** Seam for B4: Direction stays in the primary row until its panel moves to cards, then delete this and its tab. */
export const COCKPIT_SEAM_IDS = ["direction"] as const;
export const COCKPIT_MORE_IDS = ["release", "playtest", "sound", "inbox", "squad", "phone", "dials"] as const;

export function cockpitDefaultOrder(stationIds: readonly string[]): string[] {
  const live = new Set(stationIds);
  const named = new Set<string>([...COCKPIT_PRIMARY_IDS, ...COCKPIT_SEAM_IDS, ...COCKPIT_MORE_IDS]);
  return [...COCKPIT_PRIMARY_IDS, ...COCKPIT_SEAM_IDS, ...COCKPIT_MORE_IDS, ...stationIds.filter(id => !named.has(id))].filter(id => live.has(id));
}

/** Split one order into the primary row and the More menu; each keeps its relative order. */
export function splitCockpitOrder(order: readonly string[]): { primary: string[]; more: string[] } {
  const primary = new Set<string>([...COCKPIT_PRIMARY_IDS, ...COCKPIT_SEAM_IDS]);
  return { primary: order.filter(id => primary.has(id)), more: order.filter(id => !primary.has(id)) };
}

/** Move one step within a group (the neighbour in that group), so a step is always visible. */
export function moveWithin(order: readonly string[], group: readonly string[], id: string, step: -1 | 1): string[] {
  const at = group.indexOf(id);
  const neighbour = group[at + step];
  if (at < 0 || neighbour === undefined) return [...order];
  return moveToIndex(order, id, order.indexOf(neighbour));
}
