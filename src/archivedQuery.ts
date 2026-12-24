// On-demand archived agent queries (palette, Archived section, date finder, Remove lane dialog).
// Avoids fetching the full archived roster at startup or resolving all archived entries on teams updates.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PaseoAgent } from "./agentTypes";
import { getArchivedRev, isLocallyDeletedArchived, queryArchived, subscribeArchivedRev } from "./paseo";
import type { ArchivedQueryOpts } from "./runnerBridge";
import { resolve, useTeams, type Member } from "./teams";

export type DateBucketKey = "today" | "yesterday" | "older";

/** Local-midnight epoch bounds matching dateBucket() in CommandPalette.tsx. */
export function dateBucketBounds(bucket: DateBucketKey, now = Date.now()): { since?: number; until?: number; includeUndated?: boolean } {
  const d = new Date(now);
  const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (bucket === "today") return { since: startToday };
  if (bucket === "yesterday") return { since: startToday - 86_400_000, until: startToday };
  return { until: startToday - 86_400_000, includeUndated: true };
}

/** Merge local full archived records with on-demand slim query results, deduped and omitting locally deleted ids. */
export function mergeArchivedMembers(
  local: readonly Member[],
  queried: readonly Member[],
  isDeleted: (id: string) => boolean = isLocallyDeletedArchived,
): Member[] {
  const seen = new Set<string>();
  const out: Member[] = [];
  for (const m of local) {
    if (isDeleted(m.agent.id) || seen.has(m.agent.id)) continue;
    seen.add(m.agent.id);
    out.push(m);
  }
  for (const m of queried) {
    if (isDeleted(m.agent.id) || seen.has(m.agent.id)) continue;
    seen.add(m.agent.id);
    out.push(m);
  }
  return out;
}

export function archivedQueryKey(opts: ArchivedQueryOpts | null): string {
  if (!opts) return "";
  return JSON.stringify({
    slim: opts.slim !== false,
    q: opts.q?.trim() ?? "",
    team: opts.team?.trim() ?? "",
    teamLanes: opts.teamLanes ?? null,
    lane: opts.lane ?? null,
    since: opts.since ?? null,
    until: opts.until ?? null,
    includeUndated: Boolean(opts.includeUndated),
    sort: opts.sort ?? "archived",
    limit: opts.limit ?? 50,
  });
}

export type ArchivedQueryState = {
  agents: PaseoAgent[];
  members: Member[];
  total: number;
  loading: boolean;
  error: boolean;
  hasMore: boolean;
  loadMore: () => void;
};

/**
 * Queries archived agents on demand when `opts` is non-null.
 * Resets cleanly when the query key changes, drops stale responses, and hides locally hard-deleted entries immediately.
 */
export function useArchivedQuery(opts: ArchivedQueryOpts | null, { debounceMs = 150 }: { debounceMs?: number } = {}): ArchivedQueryState {
  const key = archivedQueryKey(opts);
  const teamsVersion = useTeams();
  const archivedRev = useSyncExternalStore(subscribeArchivedRev, getArchivedRev);
  const [agents, setAgents] = useState<PaseoAgent[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const genRef = useRef(0);
  const optsRef = useRef<ArchivedQueryOpts | null>(opts);
  optsRef.current = opts;
  const loadedKeyRef = useRef("");

  useEffect(() => {
    const curOpts = optsRef.current;
    if (!key || !curOpts) {
      genRef.current += 1;
      loadedKeyRef.current = "";
      setAgents([]);
      setTotal(0);
      setHasMore(false);
      setNextOffset(null);
      setLoading(false);
      setError(false);
      return;
    }
    const gen = ++genRef.current;
    const isInitialOpen = loadedKeyRef.current === "";
    setLoading(true);
    setError(false);
    const run = () => {
      void queryArchived({ ...curOpts, offset: 0 }).then(
        (res) => {
          if (genRef.current !== gen) return;
          loadedKeyRef.current = key;
          setAgents(res.agents);
          setTotal(res.total);
          setHasMore(res.hasMore);
          setNextOffset(res.nextOffset);
          setLoading(false);
        },
        () => {
          if (genRef.current !== gen) return;
          setError(true);
          setLoading(false);
        },
      );
    };
    const delay = isInitialOpen || !curOpts.q?.trim() ? 0 : debounceMs;
    if (delay <= 0) {
      run();
      return () => {
        if (genRef.current === gen) genRef.current += 1;
      };
    }
    const timer = setTimeout(run, delay);
    return () => {
      clearTimeout(timer);
      if (genRef.current === gen) genRef.current += 1;
    };
  }, [key, debounceMs]);

  const loadMore = useCallback(() => {
    const curOpts = optsRef.current;
    if (!curOpts || loading || !hasMore || nextOffset == null) return;
    const gen = genRef.current;
    setLoading(true);
    setError(false);
    void queryArchived({ ...curOpts, offset: nextOffset }).then(
      (res) => {
        if (genRef.current !== gen) return;
        setAgents((prev) => {
          const seen = new Set(prev.map((a) => a.id));
          const merged = [...prev];
          for (const a of res.agents) {
            if (!seen.has(a.id)) {
              seen.add(a.id);
              merged.push(a);
            }
          }
          return merged;
        });
        setTotal(res.total);
        setHasMore(res.hasMore);
        setNextOffset(res.nextOffset);
        setLoading(false);
      },
      () => {
        if (genRef.current !== gen) return;
        setError(true);
        setLoading(false);
      },
    );
  }, [loading, hasMore, nextOffset]);

  const visibleAgents = useMemo(
    () => agents.filter((a) => !isLocallyDeletedArchived(a.id)),
    [agents, archivedRev],
  );
  const members = useMemo(() => {
    if (!visibleAgents.length) return [];
    const map = new Map<string, PaseoAgent>();
    for (const a of visibleAgents) map.set(a.id, a);
    return resolve(map);
  }, [visibleAgents, teamsVersion]);

  return { agents: visibleAgents, members, total, loading, error, hasMore, loadMore };
}
