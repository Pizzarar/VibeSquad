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
    const applied = new Map<string, number>();
    const pending = new Map<string, { at: number; entry: HomeProjectStatus | null }>();
    let rafId: number | null = null;
    let timerId: number | null = null;
    const cancelFlush = () => {
      if (rafId !== null) {
        if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };
    const flush = () => {
      cancelFlush();
      if (controller.signal.aborted || pending.size === 0) {
        pending.clear();
        return;
      }
      const updates: [string, HomeProjectStatus | null][] = [];
      for (const [id, item] of pending) {
        if (item.at > (applied.get(id) ?? 0)) {
          applied.set(id, item.at);
          updates.push([id, item.entry]);
        }
      }
      pending.clear();
      if (!updates.length) return;
      setByProject(current => {
        const next = new Map(current);
        for (const [id, entry] of updates) {
          next.set(id, entry ?? { status: current.get(id)?.status ?? null, error: true });
        }
        return next;
      });
    };
    const scheduleFlush = () => {
      if (rafId !== null || timerId !== null) return;
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (!hidden && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(flush);
        // Timer fallback so updates still apply when animation frames are throttled (e.g. background/hidden tabs).
        timerId = window.setTimeout(flush, 50);
      } else {
        timerId = window.setTimeout(flush, 16);
      }
    };
    const loadOne = async (id: string) => {
      const at = (revisions.get(id) ?? 0) + 1;
      revisions.set(id, at);
      const status = await fetch(`${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal })
        .then(async response => (response.ok ? parseSchedulerStatus(await response.json()) : null))
        .catch(() => null);
      if (controller.signal.aborted || revisions.get(id) !== at) return;
      if ((pending.get(id)?.at ?? 0) < at && (applied.get(id) ?? 0) < at) {
        pending.set(id, { at, entry: status ? { status, error: false } : null });
        scheduleFlush();
      }
    };
    const load = async () => { await Promise.all(ids.map(loadOne)); };
    reload.current = () => void load();
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    window.addEventListener(SCHEDULER_CHANGED_EVENT, reload.current);
    const onChanged = reload.current;
    return () => {
      controller.abort();
      cancelFlush();
      pending.clear();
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
