import { useEffect, useMemo, useState } from "react";
import { fetchLog } from "../TeamFeed";
import { useStationProject } from "./project";
import { ReleaseReadinessView } from "./ReleaseView";
import { computeReadiness, feedComplete, type ReleaseFeedEntry } from "./releaseLogic";
import type { StationDescriptor } from "./types";

/** Read-only: one GET of the team feed, no writes. Releases are requested through the Release Desk. */
export function ReleaseStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  const view = useStationProject(project);
  const team = view?.team;
  const [entries, setEntries] = useState<ReleaseFeedEntry[]>([]);
  const [loading, setLoading] = useState(Boolean(team?.id));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!team?.id) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchLog(team.id)
      .then((e) => !cancelled && setEntries(e as ReleaseFeedEntry[]))
      .catch((err) => !cancelled && (setEntries([]), setError(err instanceof Error ? err.message : String(err))))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [team?.id]);

  const r = useMemo(
    () => computeReadiness(team?.direction?.releaseFreeze, entries, { complete: feedComplete(entries, !loading && !error) }),
    [team?.direction?.releaseFreeze, entries, loading, error],
  );

  if (!team) return <div className="station-release"><div className="sr-status">Pick a project to see release readiness.</div></div>;
  return <ReleaseReadinessView name={team.name} r={r} loading={loading} error={error} />;
}

export const releaseStation: StationDescriptor = {
  id: "release",
  n: 7,
  label: "Release",
  forLine: "See release readiness. The Release Desk signs and publishes.",
  Body: ReleaseStationBody,
  readOnly: true,
};
