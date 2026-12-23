import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FeedEntry } from "./demo";

export type LogLikeEntry = { type?: string; refs?: unknown; summary?: string; text?: string };
export type OpenMirrorItem = { squad: string; sourceRef?: string; ask?: string; rawText?: string };
export type ClosedMirrorOfferOpts = { summary?: string; ambiguous?: boolean; duplicateSummary?: boolean };
export type SourceRefAmbiguity = { shared: Set<string>; duplicateSummary: Set<string> };

type ClosedMirrorMeta = { hasUntexted: boolean; texts: Set<string> };

const normAskText = (s: string | undefined): string =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim().toLowerCase() : "";

const seenMetaByMap = new WeakMap<Map<string, Set<string>>, Map<string, ClosedMirrorMeta>>();
const closedMetaByResult = new WeakMap<Map<string, Set<string>>, Map<string, ClosedMirrorMeta>>();

function recordMeta(store: Map<string, ClosedMirrorMeta>, key: string, rawTexts: (string | undefined)[]) {
  let meta = store.get(key);
  if (!meta) {
    meta = { hasUntexted: false, texts: new Set<string>() };
    store.set(key, meta);
  }
  let added = false;
  for (const raw of rawTexts) {
    const t = normAskText(raw);
    if (t) {
      meta.texts.add(t);
      added = true;
    }
  }
  if (!added) meta.hasUntexted = true;
}

function mergeMeta(store: Map<string, ClosedMirrorMeta>, key: string, src: ClosedMirrorMeta | undefined) {
  if (!src) {
    recordMeta(store, key, []);
    return;
  }
  let meta = store.get(key);
  if (!meta) {
    meta = { hasUntexted: false, texts: new Set<string>() };
    store.set(key, meta);
  }
  if (src.hasUntexted) meta.hasUntexted = true;
  for (const t of src.texts) meta.texts.add(t);
}

/**
 * Identify message sourceRefs shared by 2+ distinct chat offers (and those where 2+ distinct offers share a summary).
 * When a message holds multiple asks, callers must keep unanswered siblings visible whenever matching is ambiguous.
 */
export function offerSourceRefAmbiguity(
  offers: Iterable<{ id: string; sourceRef?: string; summary?: string }>,
): SourceRefAmbiguity {
  const summariesByRef = new Map<string, Map<string, string>>();
  const duplicateSummary = new Set<string>();
  for (const offer of offers) {
    if (!offer.sourceRef) continue;
    let byId = summariesByRef.get(offer.sourceRef);
    if (!byId) {
      byId = new Map<string, string>();
      summariesByRef.set(offer.sourceRef, byId);
    }
    if (byId.has(offer.id)) continue;
    const sum = normAskText(offer.summary);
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
  return { shared, duplicateSummary };
}

/**
 * Pure computation of message sourceRefs belonging to logged `needs-you` entries that are no longer open.
 * - While `!decisionsKnown` (loading or error), returns an empty map so nothing is treated as closed.
 * - Any `sourceRef` currently present in `openItems` is never treated as closed (the open logged decision wins).
 * - Records every currently open `sourceRef` in `seenByProject` so a mirror that closes during this session
 *   stays closed even without refetching the team log.
 * - Records normalized ask/summary text so multi-ask messages never close an unanswered sibling ask.
 */
export function computeClosedMirrorRefs(params: {
  decisionsKnown: boolean;
  openItems: readonly OpenMirrorItem[];
  seenByProject: Map<string, Set<string>>;
  logsByTeam: Readonly<Record<string, readonly LogLikeEntry[]>>;
}): Map<string, Set<string>> {
  const { decisionsKnown, openItems, seenByProject, logsByTeam } = params;
  if (!decisionsKnown) return new Map<string, Set<string>>();

  let seenMeta = seenMetaByMap.get(seenByProject);
  if (!seenMeta) {
    seenMeta = new Map<string, ClosedMirrorMeta>();
    seenMetaByMap.set(seenByProject, seenMeta);
  }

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
    recordMeta(seenMeta, `${proj}\0${item.sourceRef}`, [item.ask, item.rawText]);
  }

  const closed = new Map<string, Set<string>>();
  const closedMeta = new Map<string, ClosedMirrorMeta>();
  const markClosed = (proj: string, ref: string, meta?: ClosedMirrorMeta | (string | undefined)[]) => {
    if (openByProject.get(proj)?.has(ref)) return;
    const set = closed.get(proj) ?? new Set<string>();
    set.add(ref);
    closed.set(proj, set);
    const key = `${proj}\0${ref}`;
    if (Array.isArray(meta)) recordMeta(closedMeta, key, meta);
    else mergeMeta(closedMeta, key, meta);
  };

  for (const [proj, refs] of seenByProject) {
    for (const ref of refs) markClosed(proj, ref, seenMeta.get(`${proj}\0${ref}`));
  }

  for (const [teamId, entries] of Object.entries(logsByTeam)) {
    const proj = teamId.toLowerCase();
    for (const entry of entries) {
      if (entry?.type !== "needs-you") continue;
      if (!Array.isArray(entry.refs)) continue;
      for (const r of entry.refs) {
        if (typeof r === "string" && r.startsWith("message:")) {
          markClosed(proj, r, [entry.summary, entry.text]);
        }
      }
    }
  }

  closedMetaByResult.set(closed, closedMeta);
  return closed;
}

export function isClosedMirrorRef(
  closedByProject: ReadonlyMap<string, ReadonlySet<string>>,
  projectId: string,
  sourceRef: string | undefined,
  opts?: ClosedMirrorOfferOpts,
): boolean {
  if (!sourceRef) return false;
  const proj = projectId.toLowerCase();
  if (!closedByProject.get(proj)?.has(sourceRef)) return false;
  if (!opts?.ambiguous) return true;
  if (opts.duplicateSummary) return false;
  const sum = normAskText(opts.summary);
  if (!sum) return false;
  const meta = closedMetaByResult.get(closedByProject as Map<string, Set<string>>)?.get(`${proj}\0${sourceRef}`);
  if (!meta || meta.hasUntexted) return false;
  return meta.texts.has(sum);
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
  seenMetaByMap.delete(seenLoggedMirrors);
  teamLogsState = {};
  fetchedTeams.clear();
  inFlightTeams.clear();
  pendingForceTeams.clear();
  notifyTeamLogs();
}
