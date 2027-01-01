// Shared count of Decide proposals that still need action, per Squad (@desk A4 idea-2694).
// BoringProposalsWaiting publishes it; the project pills and the Decide summary read it so all four counts agree.
import { useSyncExternalStore } from "react";

export type ProposalCounts = Readonly<Record<string, number>>;
const EMPTY: ProposalCounts = {};
let current: ProposalCounts = EMPTY;
const subs = new Set<() => void>();

export function setProposalCounts(next: ProposalCounts): void {
  const a = Object.keys(next), b = Object.keys(current);
  if (a.length === b.length && a.every((k) => next[k] === current[k])) return;
  current = next;
  subs.forEach((f) => f());
}
export function useProposalCounts(): ProposalCounts {
  return useSyncExternalStore((f) => { subs.add(f); return () => void subs.delete(f); }, () => current, () => EMPTY);
}

// Whether the pending-proposal check has answered, so Decide never claims all-clear before it knows (R4 M1).
export type ProposalStatus = "loading" | "ready" | "incomplete" | "error";
export type ResolvedProposalStatus = ProposalStatus | "unknown";
type TeamProposalReadiness =
  | { state: "loading" }
  | { state: "ready" }
  | { state: "incomplete"; rawTeamId: string; skippedLanes: readonly string[] }
  | { state: "error" };

let readinessByTeam: Record<string, TeamProposalReadiness> = {};
let status: ProposalStatus = "loading";
const statusSubs = new Set<() => void>();

// Live proposal fetcher registry: distinguishes genuine in-flight/mounted loading from no-fetcher "unknown".
let nextFetcherId = 1;
const activeFetchers = new Map<number, ReadonlySet<string>>();
const fetcherSubs = new Set<() => void>();

function notifyFetchers(): void {
  fetcherSubs.forEach((f) => f());
}

/** Register a live proposal fetcher for the given Squad ids; call the returned function on unmount or disable. */
export function registerProposalFetcher(teamIds: readonly string[]): () => void {
  const keys = new Set(teamIds.map((id) => id.toLowerCase()).filter(Boolean));
  if (keys.size === 0) return () => {};
  const id = nextFetcherId++;
  activeFetchers.set(id, keys);
  notifyFetchers();
  return () => {
    if (activeFetchers.delete(id)) notifyFetchers();
  };
}

function isTeamFetcherActive(key: string): boolean {
  for (const keys of activeFetchers.values()) {
    if (keys.has(key)) return true;
  }
  return false;
}

/** True when a live proposal fetcher covers the requested Squads (or any Squad when omitted/empty). */
export function hasProposalFetcher(teamIds?: readonly string[]): boolean {
  if (teamIds === undefined) return activeFetchers.size > 0;
  const keys = teamIds.map((id) => id.toLowerCase()).filter(Boolean);
  if (keys.length === 0) return activeFetchers.size > 0;
  return keys.every(isTeamFetcherActive);
}

/** True while at least one requested Squad lacks a settled readiness entry AND has a live fetcher mounted. */
export function isProposalLoadingActive(teamIds: readonly string[]): boolean {
  const keys = teamIds.map((id) => id.toLowerCase()).filter(Boolean);
  if (keys.length === 0) return false;
  for (const key of keys) {
    const entry = readinessByTeam[key];
    if ((!entry || entry.state === "loading") && isTeamFetcherActive(key)) return true;
  }
  return false;
}

/** Resolved status for UI: settles "loading" to "unknown" when no live fetcher covers the unsettled Squads. */
export function resolveProposalStatus(teamIds?: readonly string[]): ResolvedProposalStatus {
  const s = getProposalStatusForTeams(teamIds);
  if (s !== "loading") return s;
  if (teamIds === undefined) return activeFetchers.size > 0 ? "loading" : "unknown";
  return isProposalLoadingActive(teamIds) ? "loading" : "unknown";
}

/** Lowercase ids of requested Squads whose readiness is not confirmed "ready". */
export function getUnreadyTeamIds(teamIds: readonly string[]): string[] {
  const out: string[] = [];
  for (const teamId of teamIds) {
    const key = teamId.toLowerCase();
    if (!key) continue;
    const entry = readinessByTeam[key];
    if (!entry || entry.state !== "ready") out.push(key);
  }
  return out;
}

export function useProposalLoadingActive(teamIds: readonly string[]): boolean {
  const key = teamIds.map((id) => id.toLowerCase()).filter(Boolean).join("|");
  return useSyncExternalStore(
    (f) => {
      statusSubs.add(f);
      fetcherSubs.add(f);
      return () => { statusSubs.delete(f); fetcherSubs.delete(f); };
    },
    () => isProposalLoadingActive(key ? key.split("|") : []),
    () => false,
  );
}

/** Reactive pipe-delimited lowercase ids of requested Squads not yet confirmed "ready". */
export function useProposalUnreadyKey(teamIds: readonly string[]): string {
  const key = teamIds.map((id) => id.toLowerCase()).filter(Boolean).join("|");
  return useSyncExternalStore(
    (f) => { statusSubs.add(f); return () => void statusSubs.delete(f); },
    () => (key ? getUnreadyTeamIds(key.split("|")).join("|") : ""),
    () => key,
  );
}

/**
 * Build the set of lowercase Squad ids whose proposal count is incomplete/unready.
 * In both "incomplete" and "loading", derive membership from proposalUnreadyKey
 * (every Squad not confirmed "ready") so a Squad still in flight or pruned never
 * shows an exact 0 while another Squad has already settled incomplete.
 */
export function buildIncompleteProjectSet(
  proposalStatus: ProposalStatus,
  teamIds: readonly string[],
  proposalUnreadyKey: string,
): Set<string> {
  const out = new Set<string>();
  if (proposalStatus === "error") {
    for (const id of teamIds) {
      const key = id.toLowerCase();
      if (key) out.add(key);
    }
  } else if ((proposalStatus === "incomplete" || proposalStatus === "loading") && proposalUnreadyKey) {
    for (const id of proposalUnreadyKey.split("|")) {
      if (id) out.add(id);
    }
  }
  return out;
}

export type ProposalIncompleteInfo = {
  skippedLanes: readonly string[];
  skippedByTeam?: Readonly<Record<string, readonly string[]>>;
  lastCompleteAt: number | null;
};
let incompleteInfo: ProposalIncompleteInfo | null = null;
const incompleteSubs = new Set<() => void>();
const derivedIncompleteCache = new Map<string, ProposalIncompleteInfo | null>();

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function sameReadiness(a: TeamProposalReadiness | undefined, b: TeamProposalReadiness): boolean {
  if (!a || a.state !== b.state) return false;
  if (a.state !== "incomplete" || b.state !== "incomplete") return true;
  return a.rawTeamId === b.rawTeamId && sameStringList(a.skippedLanes, b.skippedLanes);
}
function deriveStatus(keys: readonly string[], hasScope: boolean): ProposalStatus {
  if (keys.length === 0) return hasScope ? "loading" : status;
  let hasIncomplete = false;
  let hasLoading = false;
  for (const key of keys) {
    const entry = readinessByTeam[key];
    if (!entry || entry.state === "loading") {
      hasLoading = true;
    } else if (entry.state === "error") {
      return "error";
    } else if (entry.state === "incomplete") {
      hasIncomplete = true;
    }
  }
  if (hasIncomplete) return "incomplete";
  if (hasLoading) return "loading";
  return "ready";
}
function computeIncomplete(keys: readonly string[]): ProposalIncompleteInfo | null {
  const skippedByTeam: Record<string, readonly string[]> = {};
  const skippedTeamKeys: string[] = [];
  for (const key of keys) {
    const entry = readinessByTeam[key];
    if (entry?.state === "incomplete" && entry.skippedLanes.length > 0) {
      skippedByTeam[entry.rawTeamId] = entry.skippedLanes;
      skippedTeamKeys.push(entry.rawTeamId);
    }
  }
  if (skippedTeamKeys.length === 0) return null;
  const multi = skippedTeamKeys.length > 1;
  const skippedLanes: string[] = [];
  for (const teamId of skippedTeamKeys) {
    for (const laneId of skippedByTeam[teamId]) {
      const label = multi ? `${teamId}/${laneId}` : laneId;
      if (!skippedLanes.includes(label)) skippedLanes.push(label);
    }
  }
  return {
    skippedLanes,
    skippedByTeam,
    lastCompleteAt: getProposalLastCompleteAt(skippedTeamKeys),
  };
}
function getDerivedIncomplete(keys: readonly string[], cacheKey: string): ProposalIncompleteInfo | null {
  if (keys.length === 0) return null;
  if (derivedIncompleteCache.has(cacheKey)) return derivedIncompleteCache.get(cacheKey)!;
  const value = computeIncomplete(keys);
  derivedIncompleteCache.set(cacheKey, value);
  return value;
}

export function getProposalStatusForTeams(teamIds?: readonly string[]): ProposalStatus {
  if (teamIds === undefined) return status;
  const keys = teamIds.map((id) => id.toLowerCase()).filter(Boolean);
  return deriveStatus(keys, true);
}
export function setProposalStatus(next: ProposalStatus): void {
  if (next === status) return;
  status = next;
  statusSubs.forEach((f) => f());
}
export function useProposalStatus(teamIds?: readonly string[]): ProposalStatus {
  const hasScope = teamIds !== undefined;
  const key = hasScope ? teamIds.map((id) => id.toLowerCase()).filter(Boolean).join("|") : "";
  return useSyncExternalStore(
    (f) => { statusSubs.add(f); return () => void statusSubs.delete(f); },
    () => (hasScope ? deriveStatus(key ? key.split("|") : [], true) : status),
    () => "loading",
  );
}

function sameSkippedByTeam(
  a?: Readonly<Record<string, readonly string[]>>,
  b?: Readonly<Record<string, readonly string[]>>,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => {
    const la = a[k], lb = b[k];
    return Array.isArray(lb) && la.length === lb.length && la.every((v, i) => v === lb[i]);
  });
}
export function getProposalIncompleteForTeams(teamIds?: readonly string[]): ProposalIncompleteInfo | null {
  if (teamIds === undefined) return incompleteInfo;
  const keys = teamIds.map((id) => id.toLowerCase()).filter(Boolean);
  return getDerivedIncomplete(keys, keys.join("|"));
}
export function setProposalIncomplete(next: ProposalIncompleteInfo | null): void {
  const same = next === incompleteInfo || (
    next !== null &&
    incompleteInfo !== null &&
    next.lastCompleteAt === incompleteInfo.lastCompleteAt &&
    next.skippedLanes.length === incompleteInfo.skippedLanes.length &&
    next.skippedLanes.every((l, i) => l === incompleteInfo!.skippedLanes[i]) &&
    sameSkippedByTeam(next.skippedByTeam, incompleteInfo.skippedByTeam)
  );
  if (same) return;
  incompleteInfo = next;
  incompleteSubs.forEach((f) => f());
}
export function useProposalIncomplete(teamIds?: readonly string[]): ProposalIncompleteInfo | null {
  const hasScope = teamIds !== undefined;
  const key = hasScope ? teamIds.map((id) => id.toLowerCase()).filter(Boolean).join("|") : "";
  return useSyncExternalStore(
    (f) => { incompleteSubs.add(f); return () => void incompleteSubs.delete(f); },
    () => (hasScope ? getDerivedIncomplete(key ? key.split("|") : [], key) : incompleteInfo),
    () => null,
  );
}

/** Remove readiness entries for Squads no longer in the active view list so returning to one starts as loading, never stale ready. */
export function pruneProposalReadiness(activeTeamIds: readonly string[]): void {
  const activeKeys = new Set(activeTeamIds.map((id) => id.toLowerCase()).filter(Boolean));
  let changed = false;
  for (const key of Object.keys(readinessByTeam)) {
    if (!activeKeys.has(key)) {
      delete readinessByTeam[key];
      changed = true;
    }
  }
  if (!changed) return;
  derivedIncompleteCache.clear();
  const allKeys = Object.keys(readinessByTeam);
  status = allKeys.length === 0 ? "loading" : deriveStatus(allKeys, false);
  incompleteInfo = computeIncomplete(allKeys);
  statusSubs.forEach((f) => f());
  incompleteSubs.forEach((f) => f());
}

/** Update per-Squad readiness for a subset of teams without overwriting other Squads or publishing for an empty scope. */
export function mergeProposalIncompleteForTeams(
  teamIds: readonly string[],
  skippedByTeamUpdate: Readonly<Record<string, readonly string[]>>,
  hasError: boolean,
  errorTeamIds?: readonly string[],
): void {
  if (teamIds.length === 0) return;
  const skippedMap = new Map<string, { rawTeamId: string; lanes: readonly string[] }>();
  for (const [rawTeamId, lanes] of Object.entries(skippedByTeamUpdate)) {
    const key = rawTeamId.toLowerCase();
    if (key && lanes.length > 0) skippedMap.set(key, { rawTeamId, lanes });
  }
  const errorSet = errorTeamIds ? new Set(errorTeamIds.map((id) => id.toLowerCase()).filter(Boolean)) : null;
  let changed = false;
  for (const rawTeamId of teamIds) {
    const key = rawTeamId.toLowerCase();
    if (!key) continue;
    const skipped = skippedMap.get(key);
    let nextEntry: TeamProposalReadiness;
    if (errorSet) {
      if (errorSet.has(key)) nextEntry = { state: "error" };
      else if (skipped) nextEntry = { state: "incomplete", rawTeamId: skipped.rawTeamId, skippedLanes: [...skipped.lanes] };
      else nextEntry = { state: "ready" };
    } else if (skipped) {
      nextEntry = { state: "incomplete", rawTeamId: skipped.rawTeamId, skippedLanes: [...skipped.lanes] };
    } else if (hasError) {
      nextEntry = { state: "error" };
    } else {
      nextEntry = { state: "ready" };
    }
    if (!sameReadiness(readinessByTeam[key], nextEntry)) {
      readinessByTeam[key] = nextEntry;
      changed = true;
    }
  }
  if (!changed) return;
  derivedIncompleteCache.clear();
  const allKeys = Object.keys(readinessByTeam);
  status = deriveStatus(allKeys, false);
  incompleteInfo = computeIncomplete(allKeys);
  statusSubs.forEach((f) => f());
  incompleteSubs.forEach((f) => f());
}

// Shared last-complete-refresh timestamp per project (lowercase teamId -> epoch ms), read by Floor, Home, FeatureDetail, and Decide.
let lastCompleteByTeam: Readonly<Record<string, number>> = {};
const completeSubs = new Set<() => void>();

export function recordProposalComplete(teamId: string, at = Date.now()): void {
  const key = teamId.toLowerCase();
  if (!key || !Number.isFinite(at)) return;
  const prev = lastCompleteByTeam[key];
  if (typeof prev === "number" && at <= prev) return;
  lastCompleteByTeam = { ...lastCompleteByTeam, [key]: at };
  derivedIncompleteCache.clear();
  completeSubs.forEach((f) => f());
}

export function getProposalLastCompleteAt(teamIds: readonly string[]): number | null {
  if (teamIds.length === 0) return null;
  let min: number | null = null;
  for (const teamId of teamIds) {
    const ts = lastCompleteByTeam[teamId.toLowerCase()];
    if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
    min = min === null ? ts : Math.min(min, ts);
  }
  return min;
}

export function useProposalLastCompleteAt(teamIds: readonly string[]): number | null {
  const key = teamIds.map((id) => id.toLowerCase()).join("|");
  return useSyncExternalStore(
    (f) => { completeSubs.add(f); return () => void completeSubs.delete(f); },
    () => (key ? getProposalLastCompleteAt(key.split("|")) : null),
    () => null,
  );
}

export function resetProposalStoreForTest(): void {
  current = EMPTY;
  readinessByTeam = {};
  status = "loading";
  incompleteInfo = null;
  derivedIncompleteCache.clear();
  lastCompleteByTeam = {};
  activeFetchers.clear();
  subs.forEach((f) => f());
  statusSubs.forEach((f) => f());
  incompleteSubs.forEach((f) => f());
  completeSubs.forEach((f) => f());
  fetcherSubs.forEach((f) => f());
}
