import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { directionPaletteActions } from "../BoringDirectionMenu";
import { useDecisionKnown, useDecisionLoaded, useOpenDecisions } from "../BoringDecisionDesk";
import { openDecideAt } from "../decideLink";
import { DEMO } from "../demoFlag";
import { prefillOverlordChat } from "../prefillOverlordChat";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "../shellV2BugsHits";
import { fetchLog } from "../TeamFeed";
import { isHubLane, saveTeamDirection, type TeamDef } from "../teams";
import { useDeviceRole, useLocalReadOnly } from "../userName";
import { useSkin } from "../useSkin";
import { useStationProject, useStationProjects } from "./project";
import { fetchHubCwd, skyZonesFor } from "../skyZonesLogic";
import { vsGitReleaseTip } from "../vsGit";
import { useFinishedFeatures } from "./releaseFinished";
import { ReleaseInfoView, ReleaseMockView, releaseRowKey, type NewestWork } from "./ReleaseView";
import {
  findChannelAsk, finishedSince, formatReleaseEtTime, nextReleaseRecord, parsePublishedReleases, recentReleaseLines, releaseCheckRows, releaseMeta, releaseRequestDraft,
  releasesOut, reportsSince, type ChannelAsk, type ReleaseRecord, type RequestChannel,
} from "./releaseLogic";
import { fetchReleaseRecords } from "./releaseRecords";
import { isBuilderName } from "../builderNames";
import type { FeedEntry } from "../demo";
import type { StationDescriptor } from "./types";

const NEWEST_WORK_TIMEOUT_MS = 10_000;

/**
 * The newest commit of the project's release branch, read once per opening of the hold box (`opening` is a new object each time).
 * A result only counts for the opening and folder it was read for. "failed" makes the box ask for the commit by hand.
 */
function useNewestWork(team: TeamDef | undefined, opening: object | null): NewestWork {
  const [read, setRead] = useState<{ opening: object; laneKey: string; value: NewestWork } | null>(null);
  const lane = team && (team.lanes.find((l) => isHubLane(team, l)) ?? { id: team.id });
  const laneKey = team && lane ? JSON.stringify([team.id, lane.id]) : "";
  useEffect(() => {
    setRead(null);
    if (!opening || !team || !lane) return;
    const ctrl = new AbortController();
    const finish = (value: NewestWork) => {
      if (ctrl.signal.aborted) return;
      setRead({ opening, laneKey, value });
      ctrl.abort();
    };
    const timer = setTimeout(() => finish("failed"), NEWEST_WORK_TIMEOUT_MS);
    fetchHubCwd({ squad: team, lane }, (url) => fetch(url, { signal: ctrl.signal }))
      .then(async (cwd) => {
        const tip = cwd ? (await vsGitReleaseTip(cwd, ctrl.signal)).commit : null;
        finish(tip?.sha ? { commit: tip.sha, date: formatReleaseEtTime(tip.authorDate) } : "failed");
      })
      .catch(() => finish("failed"))
      .finally(() => clearTimeout(timer));
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [opening, laneKey]);
  return read && read.opening === opening && read.laneKey === laneKey ? read.value : "reading";
}

function subscribeTheme(notify: () => void) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const obs = new MutationObserver(notify);
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => obs.disconnect();
}

function readTheme(): "dark" | "light" {
  return typeof document !== "undefined" && document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

/** Read-only display of release info. Under final-mock skin, "Hold releases" reuses the existing direction freeze action (PUT direction). */
export function ReleaseStationBody({ project }: { project: string; screenId?: string; artifactId?: string }) {
  // Keyed by project: open boxes, errors and half-read answers never carry over to another project.
  return <ReleaseStation key={project.toLowerCase()} project={project} />;
}

function ReleaseStation({ project }: { project: string }) {
  const view = useStationProject(project);
  const team = view?.team;
  const views = useStationProjects();
  const finalMock = useSkin();
  const theme = useSyncExternalStore<"dark" | "light">(subscribeTheme, readTheme, () => "dark");
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const ownerCanEdit = role === "owner" && !readOnly && !DEMO;

  const [entries, setEntries] = useState<FeedEntry[]>([]);
  const [loading, setLoading] = useState(Boolean(team?.id));
  const [error, setError] = useState<string | null>(null);

  const [bugsHits, setBugsHits] = useState<BugsHits | null>(null);
  const [bugsLoading, setBugsLoading] = useState(false);
  const [bugsError, setBugsError] = useState<string | null>(null);
  const [bugsRev, setBugsRev] = useState(0);

  const finished = useFinishedFeatures(finalMock && !DEMO, team?.id, views);
  const [requestOpen, setRequestOpen] = useState(false);
  const [freezeOpening, setFreezeOpening] = useState<object | null>(null);
  const freezeOpen = freezeOpening !== null;
  const newestWork = useNewestWork(team, ownerCanEdit && !team?.direction?.releaseFreeze?.commit ? freezeOpening : null);
  const freezeSaving = useRef(false);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);
  const [expandedReportKey, setExpandedReportKey] = useState<string | null>(null);
  const [records, setRecords] = useState<ReleaseRecord[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const openDecisions = useOpenDecisions();
  const decisionsKnown = useDecisionKnown();
  const decisionsLoaded = useDecisionLoaded();
  const outEl = useRef<HTMLElement | null>(null);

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

  useEffect(() => {
    setRecords([]);
    setRecordsError(null);
    if (!finalMock || !team?.id || DEMO) {
      setRecordsLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setRecordsLoading(true);
    fetchReleaseRecords(team.id, team.name, ctrl.signal)
      .then((res) => !ctrl.signal.aborted && setRecords(res))
      .catch((err) => !ctrl.signal.aborted && setRecordsError(err instanceof Error ? err.message : String(err)))
      .finally(() => !ctrl.signal.aborted && setRecordsLoading(false));
    return () => ctrl.abort();
  }, [finalMock, team?.id, team?.name]);

  const meta = useMemo(() => releaseMeta(team?.direction?.releaseFreeze), [team?.direction?.releaseFreeze]);
  const lines = useMemo(() => recentReleaseLines(entries), [entries]);
  const published = useMemo(() => releasesOut(records, parsePublishedReleases(entries, team ? [team.id, team.name] : []), meta.release), [records, entries, team?.id, team?.name, meta.release]);
  const nextRecord = useMemo(() => nextReleaseRecord(records, published, meta.release), [records, published, meta.release]);
  const channelItem = useMemo(() => (team?.id ? findChannelAsk(openDecisions, team.id) : null), [openDecisions, team?.id]);
  // A question already in hand stays usable while a later refresh fails; an empty list only counts when the read worked.
  const channelAsk: ChannelAsk = channelItem ? "open" : decisionsKnown ? "none" : "unknown";
  const checks = useMemo(() => releaseCheckRows(meta, channelAsk, nextRecord), [meta, channelAsk, nextRecord]);
  const freezeEtLabel = useMemo(() => formatReleaseEtTime(meta.at), [meta.at]);
  const latestTs = published[0]?.ts;
  const allFinished = useMemo(() => finishedSince(finished.items, latestTs), [finished.items, latestTs]);
  const finishedItems = useMemo(() => allFinished.filter((i) => !isBuilderName(i.name)), [allFinished]);
  const sinceHits = useMemo<BugsHits | null>(() => {
    if (!bugsHits) return null;
    const hits = reportsSince(bugsHits.hits, latestTs);
    // Hits come newest first, so once an older one shows up the uncounted rest is older too.
    return { hits, more: hits.length === bugsHits.hits.length ? bugsHits.more : 0 };
  }, [bugsHits, latestTs]);

  if (!team) {
    return <div className="station-release"><div className="sr-status">Pick a project to see release info.</div></div>;
  }

  if (!finalMock) {
    return <ReleaseInfoView name={team.name} meta={meta} lines={lines} loading={loading} error={error} />;
  }

  const [, freezeAction] = directionPaletteActions(team.id, team.direction, ownerCanEdit, (next) => saveTeamDirection(team.id, next));

  async function runFreeze(payload?: { commit: string; release?: string; items?: string[] }) {
    if (!ownerCanEdit || freezeSaving.current) return;
    if (payload && !payload.commit.trim()) {
      setFreezeError("Say which saved work to stop at.");
      return;
    }
    freezeSaving.current = true;
    setFreezeBusy(true);
    setFreezeError(null);
    try {
      await freezeAction.run(payload ? { ...payload, at: new Date().toISOString() } : undefined);
      setFreezeOpening(null);
    } catch (err) {
      setFreezeError(err instanceof Error ? err.message : "Could not save release scope.");
    } finally {
      freezeSaving.current = false;
      setFreezeBusy(false);
    }
  }

  const overlordId = view ? skyZonesFor(view).overlord.member?.agent.id : undefined;
  const chatTarget = () => overlordId ?? document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;

  function handleRequest(channel: RequestChannel) {
    const id = chatTarget();
    if (!id || !ownerCanEdit) return;
    prefillOverlordChat(id, releaseRequestDraft(team!.name, channel, meta, checks));
    setRequestOpen(false);
  }

  function handleAskOverlord() {
    const id = chatTarget();
    if (!id) return;
    const spot = [`Project: ${team!.name}`, "Station: Release", meta.release ? `Release: ${meta.release}` : "", meta.commit ? `Frozen commit: ${meta.commit}` : ""].filter(Boolean).join("\n");
    prefillOverlordChat(id, `${spot}\n`);
  }

  return (
    <ReleaseMockView
      name={team.name}
      meta={meta}
      published={published}
      checks={checks}
      finished={finishedItems}
      finishedBehind={allFinished.length - finishedItems.length}
      finishedLoading={finished.loading}
      finishedError={finished.error}
      canChat={Boolean(chatTarget())}
      requestOpen={requestOpen && ownerCanEdit}
      onToggleRequest={() => { if (freezeSaving.current) return; setFreezeOpening(null); setRequestOpen((o) => !o); }}
      onRequest={handleRequest}
      nextRecord={nextRecord}
      recordsLoading={recordsLoading}
      recordsError={recordsError}
      channelAsk={channelAsk}
      questionsLoading={!decisionsLoaded}
      freezeEtLabel={freezeEtLabel}
      bugsHits={sinceHits}
      bugsLoading={bugsLoading}
      bugsError={bugsError}
      loading={loading}
      error={error}
      theme={theme}
      ownerCanEdit={ownerCanEdit}
      freezeOpen={freezeOpen}
      newestWork={newestWork}
      freezeBusy={freezeBusy}
      freezeError={freezeError}
      expandedReportKey={expandedReportKey}
      onToggleReport={setExpandedReportKey}
      onToggleFreeze={() => { if (freezeSaving.current) return; setFreezeError(null); setRequestOpen(false); setFreezeOpening((o) => (o ? null : {})); }}
      onCloseFreeze={() => { if (freezeSaving.current) return; setFreezeError(null); setFreezeOpening(null); }}
      onFreezeSubmit={(payload) => void runFreeze(payload)}
      onUnfreezeConfirm={() => void runFreeze()}
      onPickChannel={() => channelItem && openDecideAt(channelItem.id)}
      onAskOverlord={handleAskOverlord}
      onLastReport={() => {
        if (!published[0]) return;
        setExpandedReportKey(releaseRowKey(published[0]));
        outEl.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      }}
      outRef={(el) => { outEl.current = el; }}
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
