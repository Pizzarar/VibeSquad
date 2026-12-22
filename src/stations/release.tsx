import { useEffect, useMemo, useState } from "react";
import { fetchLog } from "../TeamFeed";
import { useStationProject } from "./project";
import { ReleaseInfoView } from "./ReleaseView";
import { recentReleaseLines, releaseMeta } from "./releaseLogic";
import type { FeedEntry } from "../demo";
import type { StationDescriptor } from "./types";

/** Read-only: one GET of the team feed, no writes. Releases are requested through the Release Desk. */
export function ReleaseStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  const view = useStationProject(project);
  const team = view?.team;
  const [entries, setEntries] = useState<FeedEntry[]>([]);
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
      .then((e) => !cancelled && setEntries(e))
      .catch((err) => !cancelled && (setEntries([]), setError(err instanceof Error ? err.message : String(err))))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [team?.id]);

  const meta = useMemo(() => releaseMeta(team?.direction?.releaseFreeze), [team?.direction?.releaseFreeze]);
  const lines = useMemo(() => recentReleaseLines(entries), [entries]);

  if (!team) return <div className="station-release"><div className="sr-status">Pick a project to see release info.</div></div>;
  return <ReleaseInfoView name={team.name} meta={meta} lines={lines} loading={loading} error={error} />;
}

export const releaseStation: StationDescriptor = {
  id: "release",
  n: 7,
  label: "Release",
  forLine: "Release info and recent release log lines. The Release Desk requests, verifies and publishes.",
  Body: ReleaseStationBody,
  readOnly: true,
};
