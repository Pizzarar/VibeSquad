import { useEffect, useState } from "react";
import { laneStageBadges, type LaneStageSummary, type StudioLaneStages } from "./laneStage";
import "./laneStage.css";

let pendingStages: Promise<StudioLaneStages | null> | undefined;
const STAGES_CHANGED = "vs:proposal-stages-changed";

export function refreshLaneStages() {
  pendingStages = undefined;
  window.dispatchEvent(new Event(STAGES_CHANGED));
}

function fetchLaneStages() {
  if (pendingStages) return pendingStages;
  const request = fetch("/__vibesquad/proposals/stages")
    .then(async (response) => response.ok ? (await response.json()).stages ?? null : null)
    .catch(() => null)
    .finally(() => { if (pendingStages === request) pendingStages = undefined; });
  pendingStages = request;
  return request;
}

export function useLaneStages(active: boolean, refreshTick = 0) {
  const [stages, setStages] = useState<StudioLaneStages | null>(null);
  useEffect(() => {
    if (!active) {
      setStages(null);
      return;
    }
    let latest: ReturnType<typeof fetchLaneStages> | undefined;
    const load = () => {
      const request = fetchLaneStages();
      latest = request;
      void request.then((result) => {
        if (request === latest) setStages(result);
      });
    };
    load();
    window.addEventListener(STAGES_CHANGED, load);
    window.addEventListener("focus", load);
    return () => {
      latest = undefined;
      window.removeEventListener(STAGES_CHANGED, load);
      window.removeEventListener("focus", load);
    };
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
