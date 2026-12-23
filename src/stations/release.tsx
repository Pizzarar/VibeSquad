import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { directionPaletteActions } from "../BoringDirectionMenu";
import { openDecideAt } from "../decideLink";
import { DEMO } from "../demoFlag";
import { prefillOverlordChat } from "../prefillOverlordChat";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "../shellV2BugsHits";
import { fetchLog } from "../TeamFeed";
import { saveTeamDirection } from "../teams";
import { getDeviceRole, useLocalReadOnly } from "../userName";
import { useStationProject } from "./project";
import { ReleaseInfoView, ReleaseMockView } from "./ReleaseView";
import { formatReleaseEtTime, parsePublishedReleases, recentReleaseLines, releaseCheckRows, releaseMeta } from "./releaseLogic";
import type { FeedEntry } from "../demo";
import type { StationDescriptor } from "./types";

function subscribeRootAttr(notify: () => void) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const obs = new MutationObserver(notify);
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin", "data-theme"] });
  return () => obs.disconnect();
}

function readFinalMockSkin() {
  return typeof document !== "undefined" && document.documentElement.dataset.skin === "final-mock";
}

function readTheme(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** Read-only display of release info. Under final-mock skin, "Hold releases" reuses the existing direction freeze action (PUT direction). */
export function ReleaseStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  const view = useStationProject(project);
  const team = view?.team;
  const finalMock = useSyncExternalStore(subscribeRootAttr, readFinalMockSkin, () => false);
  const theme = useSyncExternalStore<"dark" | "light">(subscribeRootAttr, readTheme, () => "dark");
  const readOnly = useLocalReadOnly();
  const ownerCanEdit = getDeviceRole() === "owner" && !readOnly && !DEMO;

  const [entries, setEntries] = useState<FeedEntry[]>([]);
  const [loading, setLoading] = useState(Boolean(team?.id));
  const [error, setError] = useState<string | null>(null);

  const [bugsHits, setBugsHits] = useState<BugsHits | null>(null);
  const [bugsLoading, setBugsLoading] = useState(false);
  const [bugsError, setBugsError] = useState<string | null>(null);
  const [bugsRev, setBugsRev] = useState(0);

  const [freezeOpen, setFreezeOpen] = useState(false);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);
  const [expandedReportKey, setExpandedReportKey] = useState<string | null>(null);
  const reportsEl = useRef<HTMLElement | null>(null);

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

  useEffect(() => {
    if (!finalMock || !team?.id) return;
    return subscribeBugsHits(team.id, () => setBugsRev((n) => n + 1));
  }, [finalMock, team?.id]);

  useEffect(() => {
    if (!finalMock || !team?.id) {
      setBugsHits(null);
      setBugsError(null);
      setBugsLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    setBugsLoading(true);
    setBugsError(null);
    fetchBugsHits(team.id, ctrl.signal)
      .then((res) => !cancelled && setBugsHits(res))
      .catch((err) => {
        if (cancelled || (err instanceof Error && err.name === "AbortError")) return;
        setBugsHits(null);
        setBugsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => !cancelled && setBugsLoading(false));
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [finalMock, team?.id, bugsRev]);

  const meta = useMemo(() => releaseMeta(team?.direction?.releaseFreeze), [team?.direction?.releaseFreeze]);
  const lines = useMemo(() => recentReleaseLines(entries), [entries]);
  const published = useMemo(() => parsePublishedReleases(lines), [lines]);
  const checks = useMemo(() => releaseCheckRows(meta), [meta]);
  const freezeEtLabel = useMemo(() => formatReleaseEtTime(meta.at), [meta.at]);

  if (!team) {
    return <div className="station-release"><div className="sr-status">Pick a project to see release info.</div></div>;
  }

  if (!finalMock) {
    return <ReleaseInfoView name={team.name} meta={meta} lines={lines} loading={loading} error={error} />;
  }

  const [, freezeAction] = directionPaletteActions(team.id, team.direction, ownerCanEdit, (next) => saveTeamDirection(team.id, next));

  async function runFreeze(payload?: { commit: string; release?: string; items?: string[] }) {
    if (!ownerCanEdit || freezeBusy) return;
    if (payload && !payload.commit.trim()) {
      setFreezeError("Enter a commit to freeze.");
      return;
    }
    setFreezeBusy(true);
    setFreezeError(null);
    try {
      await freezeAction.run(payload ? { ...payload, at: new Date().toISOString() } : undefined);
      setFreezeOpen(false);
    } catch (err) {
      setFreezeError(err instanceof Error ? err.message : "Could not save release scope.");
    } finally {
      setFreezeBusy(false);
    }
  }

  function handleAskOverlord() {
    const id = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;
    if (!id) return;
    const spot = [`Project: ${team!.name}`, "Station: Release", meta.release ? `Release: ${meta.release}` : "", meta.commit ? `Frozen commit: ${meta.commit}` : ""].filter(Boolean).join("\n");
    prefillOverlordChat(id, `${spot}\n`);
  }

  return (
    <ReleaseMockView
      name={team.name}
      meta={meta}
      lines={lines}
      published={published}
      checks={checks}
      freezeEtLabel={freezeEtLabel}
      bugsHits={bugsHits}
      bugsLoading={bugsLoading}
      bugsError={bugsError}
      loading={loading}
      error={error}
      theme={theme}
      ownerCanEdit={ownerCanEdit}
      freezeOpen={freezeOpen}
      freezeBusy={freezeBusy}
      freezeError={freezeError}
      expandedReportKey={expandedReportKey}
      onToggleReport={setExpandedReportKey}
      onToggleFreeze={() => { setFreezeError(null); setFreezeOpen((o) => !o); }}
      onCloseFreeze={() => { setFreezeError(null); setFreezeOpen(false); }}
      onFreezeSubmit={(payload) => void runFreeze(payload)}
      onUnfreezeConfirm={() => void runFreeze()}
      onPickChannel={() => openDecideAt()}
      onAskOverlord={handleAskOverlord}
      onLastReport={() => reportsEl.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" })}
      reportsRef={(el) => { reportsEl.current = el; }}
      formatEtTime={formatReleaseEtTime}
    />
  );
}

export const releaseStation: StationDescriptor = {
  id: "release",
  n: 7,
  label: "Release",
  forLine: "Release info and recent release log lines. The Release Desk requests, verifies and publishes.",
  Body: ReleaseStationBody,
  readOnly: true,
};
