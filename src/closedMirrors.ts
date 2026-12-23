import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FeedEntry } from "./demo";

export type LogLikeEntry = { type?: string; refs?: unknown };
export type OpenMirrorItem = { squad: string; sourceRef?: string };

/**
 * Pure computation of message sourceRefs belonging to logged `needs-you` entries that are no longer open.
 * - While `!decisionsKnown` (loading or error), returns an empty map so nothing is treated as closed.
 * - Any `sourceRef` currently present in `openItems` is never treated as closed (the open logged decision wins).
 * - Records every currently open `sourceRef` in `seenByProject` so a mirror that closes during this session
 *   stays closed even without refetching the team log.
 */
export function computeClosedMirrorRefs(params: {
  decisionsKnown: boolean;
  openItems: readonly OpenMirrorItem[];
  seenByProject: Map<string, Set<string>>;
  logsByTeam: Readonly<Record<string, readonly LogLikeEntry[]>>;
}): Map<string, Set<string>> {
  const { decisionsKnown, openItems, seenByProject, logsByTeam } = params;
  if (!decisionsKnown) return new Map<string, Set<string>>();

  const openByProject = new Map<string, Set<string>>();
  for (const item of openItems) {
    if (!item.sourceRef) continue;
    const proj = item.squad.toLowerCase();
    const openSet = openByProject.get(proj) ?? new Set<string>();
    openSet.add(item.sourceRef);
    openByProject.set(proj, openSet);
    const seenSet = seenByProject.get(proj) ?? new Set<string>();
    seenSet.add(item.sourceRef);
    seenByProject.set(proj, seenSet);
  }

  const closed = new Map<string, Set<string>>();
  const markClosed = (proj: string, ref: string) => {
    if (openByProject.get(proj)?.has(ref)) return;
    const set = closed.get(proj) ?? new Set<string>();
    set.add(ref);
    closed.set(proj, set);
  };

  for (const [proj, refs] of seenByProject) {
    for (const ref of refs) markClosed(proj, ref);
  }

  for (const [teamId, entries] of Object.entries(logsByTeam)) {
    const proj = teamId.toLowerCase();
    for (const entry of entries) {
      if (entry?.type !== "needs-you") continue;
      if (!Array.isArray(entry.refs)) continue;
      for (const r of entry.refs) {
        if (typeof r === "string" && r.startsWith("message:")) markClosed(proj, r);
      }
    }
  }

  return closed;
}

export function isClosedMirrorRef(
  closedByProject: ReadonlyMap<string, ReadonlySet<string>>,
  projectId: string,
  sourceRef: string | undefined,
): boolean {
  if (!sourceRef) return false;
  return Boolean(closedByProject.get(projectId.toLowerCase())?.has(sourceRef));
}

// ---- Shared session state so One Decide and the Decide badge never diverge or duplicate fetches ----

const seenLoggedMirrors = new Map<string, Set<string>>();
let teamLogsState: Record<string, FeedEntry[]> = {};
const fetchedTeams = new Set<string>();
const inFlightTeams = new Map<string, Promise<void>>();
const pendingForceTeams = new Set<string>();
const teamLogsSubs = new Set<() => void>();
let cacheEpoch = 0;

function notifyTeamLogs() {
  for (const sub of teamLogsSubs) sub();
}

const subscribeTeamLogs = (sub: () => void) => {
  teamLogsSubs.add(sub);
  return () => { teamLogsSubs.delete(sub); };
};

const getTeamLogsSnapshot = () => teamLogsState;

function setTeamLogEntries(teamId: string, rows: FeedEntry[]) {
  const prev = teamLogsState[teamId];
  if (prev === rows) return;
  teamLogsState = { ...teamLogsState, [teamId]: rows };
  notifyTeamLogs();
}

/**
 * Fetch per-team logs once into the shared store (deduping in-flight requests across badge and One Decide).
 * Pass `force: true` to refresh already-fetched teams (e.g. after sending an answer or changing waivers).
 */
export function loadTeamLogs(
  teamIds: readonly string[],
  options: { force?: boolean; demoFallback?: () => FeedEntry[] } = {},
): void {
  const { force = false, demoFallback } = options;
  if (teamIds.length === 0) return;
  const uniqueIds = [...new Set(teamIds.filter(Boolean))];
  if (typeof fetch !== "function") {
    if (!demoFallback) return;
    let next: Record<string, FeedEntry[]> | null = null;
    for (const id of uniqueIds) {
      if (!force && fetchedTeams.has(id)) continue;
      fetchedTeams.add(id);
      if (!next) next = { ...teamLogsState };
      next[id] = demoFallback();
    }
    if (next) {
      teamLogsState = next;
      notifyTeamLogs();
    }
    return;
  }
  const myEpoch = cacheEpoch;
  for (const id of uniqueIds) {
    if (!force && (fetchedTeams.has(id) || inFlightTeams.has(id))) continue;
    if (force && inFlightTeams.has(id)) {
      pendingForceTeams.add(id);
      continue;
    }
    const req = (async () => {
      try {
        const res = await fetch(`/__vibesquad/log?team=${encodeURIComponent(id)}`);
        if (!res.ok) {
          if (demoFallback && myEpoch === cacheEpoch && !fetchedTeams.has(id)) {
            setTeamLogEntries(id, demoFallback());
          }
          return;
        }
        const rows = await res.json();
        if (myEpoch !== cacheEpoch || !Array.isArray(rows)) {
          if (demoFallback && myEpoch === cacheEpoch && !fetchedTeams.has(id)) {
            setTeamLogEntries(id, demoFallback());
          }
          return;
        }
        fetchedTeams.add(id);
        setTeamLogEntries(id, rows as FeedEntry[]);
      } catch {
        // Leave existing entries intact; fall back to demo rows only when nothing real has loaded yet.
        if (demoFallback && myEpoch === cacheEpoch && !fetchedTeams.has(id)) {
          setTeamLogEntries(id, demoFallback());
        }
      } finally {
        if (myEpoch === cacheEpoch) {
          inFlightTeams.delete(id);
          if (pendingForceTeams.delete(id)) {
            loadTeamLogs([id], { force: true, demoFallback });
          }
        }
      }
    })();
    inFlightTeams.set(id, req);
  }
}

/**
 * Subscribe to the shared per-team log store and load any missing teams when enabled.
 * Bumping `refreshKey` forces a one-shot refetch of the current teams.
 */
export function useTeamLogs(
  teamIds: readonly string[],
  options: { enabled: boolean; refreshKey?: number; demoFallback?: () => FeedEntry[] },
): Readonly<Record<string, FeedEntry[]>> {
  const { enabled, refreshKey = 0, demoFallback } = options;
  const logs = useSyncExternalStore(subscribeTeamLogs, getTeamLogsSnapshot, getTeamLogsSnapshot);
  const teamKey = teamIds.join("|");
  const lastRefreshKeyRef = useRef(refreshKey);
  useEffect(() => {
    const force = refreshKey !== lastRefreshKeyRef.current;
    lastRefreshKeyRef.current = refreshKey;
    if (!enabled || !teamKey) return;
    loadTeamLogs(teamKey.split("|"), { force, demoFallback });
  }, [enabled, teamKey, refreshKey, demoFallback]);
  return logs;
}

/** Shared hook returning closed logged-mirror message sourceRefs per lowercase project id. */
export function useClosedMirrorRefs(
  decisionsKnown: boolean,
  openItems: readonly OpenMirrorItem[],
  logsByTeam: Readonly<Record<string, readonly LogLikeEntry[]>>,
): Map<string, Set<string>> {
  return useMemo(
    () => computeClosedMirrorRefs({
      decisionsKnown,
      openItems,
      seenByProject: seenLoggedMirrors,
      logsByTeam,
    }),
    [decisionsKnown, openItems, logsByTeam],
  );
}

export function resetClosedMirrorsForTest(): void {
  cacheEpoch++;
  seenLoggedMirrors.clear();
  teamLogsState = {};
  fetchedTeams.clear();
  inFlightTeams.clear();
  pendingForceTeams.clear();
  notifyTeamLogs();
}
