// Finished features for the Release page, from the same feed the Timeline reads. GET only.
import { useEffect, useMemo, useState } from "react";
import { buildFeatureTimeline, featureName } from "../featureTimelineLogic";
import { parseSchedulerStatus, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH, type SchedulerStatus } from "../shellV2Logic";
import { refusalText } from "../ownerOnly.ts";
import type { TeamView } from "../teams.ts";
import type { FinishedItem } from "./releaseLogic";

export function finishedFeatures(status: SchedulerStatus | null, projectId: string, views: readonly TeamView[], now: number): FinishedItem[] {
  if (!status) return [];
  const rows = buildFeatureTimeline({ status, projectId, pending: [], views, now }).landed ?? [];
  const promises = (status.promises ?? []).filter((p) => p.project.toLowerCase() === projectId.toLowerCase() && p.landing === "landed" && p.landedAt);
  return [
    ...promises.map((p) => ({ key: `promise:${p.proposalId}`, name: featureName(p.title), landedAt: Date.parse(p.landedAt!) })),
    ...rows.map((r) => ({ key: r.row.key, name: r.row.name, landedAt: r.landedAt })),
  ];
}

export function useFinishedFeatures(active: boolean, projectId: string | undefined, views: readonly TeamView[]) {
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setStatus(null);
    setError(null);
    if (!active || !projectId) return;
    let alive = true;
    const load = () => void fetch(`${SCHEDULER_STATUS_PATH}?${new URLSearchParams({ project: projectId })}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(refusalText(res.status, await res.json().catch(() => null)));
        const next = parseSchedulerStatus(await res.json());
        if (!next) throw new Error(`the server answered ${res.status}`);
        if (alive) { setStatus(next); setError(null); }
      })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, load);
    return () => { alive = false; window.removeEventListener(SCHEDULER_CHANGED_EVENT, load); };
  }, [active, projectId]);
  const items = useMemo(() => (projectId ? finishedFeatures(status, projectId, views, Date.now()) : []), [status, projectId, views]);
  return { items, loading: active && !status && !error, error: status ? null : error };
}
