import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseSchedulerStatus, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH, type SchedulerStatus } from "./shellV2Logic";
import { dedupedLoader, listenTabReturn } from "./tabReturn";

export type HomeProjectStatus = { status: SchedulerStatus | null; error: boolean };

function pruneByProject(current: ReadonlyMap<string, HomeProjectStatus>, allowed: ReadonlySet<string>): ReadonlyMap<string, HomeProjectStatus> {
  for (const id of current.keys()) {
    if (!allowed.has(id)) {
      const next = new Map<string, HomeProjectStatus>();
      for (const [key, value] of current) {
        if (allowed.has(key)) next.set(key, value);
      }
      return next;
    }
  }
  return current;
}

/**
 * The same per-project status the Timeline reads. Only a request that names a project carries its landing history,
 * so the shell's all-projects feed cannot tell finished work from work whose agent crashed.
 * A project missing from the map has not answered yet; a failed refresh keeps the last good status.
 */
export function useHomeProjectStatuses(projectIds: readonly string[]) {
  const [byProject, setByProject] = useState<ReadonlyMap<string, HomeProjectStatus>>(new Map());
  const reload = useRef<() => void>(() => {});
  const key = projectIds.join("\n");
  useEffect(() => {
    const ids = key ? key.split("\n") : [];
    const allowed = new Set(ids);
    setByProject(current => pruneByProject(current, allowed));
    const controller = new AbortController();
    const revisions = new Map<string, number>();
    const loadOne = async (id: string): Promise<[string, HomeProjectStatus | null] | null> => {
      const at = (revisions.get(id) ?? 0) + 1;
      revisions.set(id, at);
      const status = await fetch(`${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal })
        .then(async response => (response.ok ? parseSchedulerStatus(await response.json()) : null))
        .catch(() => null);
      if (controller.signal.aborted || revisions.get(id) !== at) return null;
      return [id, status ? { status, error: false } : null];
    };
    const load = async () => {
      const results = await Promise.all(ids.map(loadOne));
      if (controller.signal.aborted) return;
      const updates = results.filter((entry): entry is [string, HomeProjectStatus | null] => entry !== null);
      if (!updates.length) return;
      setByProject(current => {
        const next = new Map(current);
        for (const [id, entry] of updates) {
          next.set(id, entry ?? { status: current.get(id)?.status ?? null, error: true });
        }
        return next;
      });
    };
    reload.current = () => void load();
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    window.addEventListener(SCHEDULER_CHANGED_EVENT, reload.current);
    const onChanged = reload.current;
    return () => {
      controller.abort();
      window.clearInterval(timer);
      stopListening();
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [key]);
  const visible = useMemo(() => {
    const allowed = new Set(key ? key.split("\n") : []);
    return pruneByProject(byProject, allowed);
  }, [byProject, key]);
  return { byProject: visible, refresh: useCallback(() => reload.current(), []) };
}
