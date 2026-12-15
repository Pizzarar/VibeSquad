import { useEffect, useState } from "react";
import { laneStageBadges, type LaneStageSummary, type StudioLaneStages } from "./laneStage";
import "./laneStage.css";

let pendingStages: Promise<StudioLaneStages | null> | undefined;

function fetchLaneStages() {
  pendingStages ??= fetch("/__vibesquad/proposals/stages")
    .then(async (response) => response.ok ? (await response.json()).stages ?? null : null)
    .catch(() => null)
    .finally(() => { pendingStages = undefined; });
  return pendingStages;
}

export function useLaneStages(active: boolean, refreshTick = 0) {
  const [stages, setStages] = useState<StudioLaneStages | null>(null);
  useEffect(() => {
    if (!active) {
      setStages(null);
      return;
    }
    let current = true;
    void fetchLaneStages().then((result) => {
      if (current) setStages(result);
    });
    return () => { current = false; };
  }, [active, refreshTick]);
  return stages;
}

export function LaneStageBadges({
  summary,
  prefixLane = false,
}: {
  summary: LaneStageSummary | undefined;
  prefixLane?: boolean;
}) {
  return summary ? laneStageBadges(summary).map(({ kind, label, description }) => (
    <span
      key={kind}
      className="lane-stage-badge"
      data-kind={kind}
      role="img"
      aria-label={description}
      title={description}
    >
      {prefixLane && kind === summary.stage ? `Lane: ${label}` : label}
    </span>
  )) : null;
}
