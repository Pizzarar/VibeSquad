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

export function useLaneStages(active: boolean) {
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
  }, [active]);
  return stages;
}

export function LaneStageBadges({ summary }: { summary: LaneStageSummary | undefined }) {
  return summary ? laneStageBadges(summary).map(({ kind, label }) => (
    <span key={kind} className="lane-stage-badge" data-kind={kind} title={`Lane · ${label}`}>
      {label}
    </span>
  )) : null;
}
