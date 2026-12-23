// Watches which feature the open Decide question belongs to. Reads the same per-project feeds as the Feature page and
// keeps them fresh the same way. Draws nothing; the Decide page loads it only when the mock layout is on.
import { useEffect, useMemo, useState } from "react";
import { decideFeatureLink, type DecideFeatureAsk, type DecideFeatureLink } from "./decideFeatureLink";
import { FEATURE_STAGES } from "./featureDetailLogic";
import { usePendingPromises } from "./ShellV2PromiseTrack";
import { parseSchedulerStatus, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH, type SchedulerStatus } from "./shellV2Logic";
import { dedupedLoader, listenTabReturn } from "./tabReturn";
import type { TeamView } from "./teams";

export type DecideFeatureResult = DecideFeatureLink & { itemId: string; squad: string; stages: readonly string[] };

const STAGE_LABELS: readonly string[] = FEATURE_STAGES.map(({ label }) => label);

export function DecideFeatureWatch({ item, views, now, onChange }: {
  item: DecideFeatureAsk & { squad: string };
  views: TeamView[];
  now: number;
  onChange: (result: DecideFeatureResult | null) => void;
}) {
  const view = views.find((v) => v.team.id.toLowerCase() === item.squad.toLowerCase());
  const projectId = view?.team.id ?? "";
  const [feed, setFeed] = useState<{ projectId: string; status: SchedulerStatus | null; error: boolean }>({ projectId: "", status: null, error: false });
  useEffect(() => {
    if (!projectId || typeof fetch !== "function") return;
    let current = true;
    let revision = 0;
    const load = async () => {
      const at = ++revision;
      const status = await fetch(`${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(projectId)}`, { cache: "no-store" })
        .then(async (res) => (res.ok ? parseSchedulerStatus(await res.json()) : null))
        .catch(() => null);
      if (!current || at !== revision) return;
      setFeed((prev) => status
        ? { projectId, status, error: false }
        : { projectId, status: prev.projectId === projectId ? prev.status : null, error: true });
    };
    const onReturn = dedupedLoader(load);
    onReturn();
    const onChanged = () => void load();
    const timer = window.setInterval(onChanged, 30_000);
    const stopListening = listenTabReturn(onReturn);
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      current = false;
      window.clearInterval(timer);
      stopListening();
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [projectId]);
  const pending = usePendingPromises(projectId ? [projectId] : []);
  const status = feed.projectId === projectId ? feed.status : null;
  const link = useMemo(
    () => projectId
      ? decideFeatureLink({ ask: item, projectId, status, pending: pending.rows, view, now, live: !feed.error })
      : null,
    [item, projectId, status, pending.rows, view, now, feed.error],
  );
  // Report on the values, not the object: the link is rebuilt on every clock tick.
  const { id: itemId, squad } = item;
  const key = link?.key;
  const name = link?.name ?? "";
  const stageIndex = link?.stageIndex ?? 0;
  const stageLabel = link?.stageLabel ?? "";
  useEffect(() => {
    onChange(key === undefined ? null : { itemId, squad, key, name, stageIndex, stageLabel, stages: STAGE_LABELS });
  }, [onChange, itemId, squad, key, name, stageIndex, stageLabel]);
  return null;
}
