import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type PointerEvent, type ReactNode } from "react";
import { AskText, useDecisionKnown, type DecisionItem } from "./BoringDecisionDesk";
import { NEEDS_YOU_VISIBLE, needsYouReason, openNeedsYouRow, type NeedsYouRow } from "./BoringInbox";
import { openDecideAt, useRememberedChatAsks } from "./decideLink";
import { computeDecideCounts, formatDecideCount, isAnyProjectDecideIncomplete, isDecideCountDash, isProjectDecideIncomplete } from "./decideCounts";
import { buildLocalChatOffersByProject, useChatAsksAuthoritative, useChatAsksOk, useChatAsksUnreadable, useOpenChatAsks } from "./chatAskStore";
import { useClosedMirrorRefs, useTeamLogs } from "./closedMirrors";
import { DEMO } from "./demoFlag";
import { demoLog } from "./demo";
import { dismissedVersion, subscribeDismissed } from "./pinActions";
import { buildIncompleteProjectSet, useProposalCounts, useProposalLoadingActive, useProposalStatus, useProposalUnreadyKey } from "./proposalCounts";
import {
  buildHomePortfolio, buildProjectFeatureRows, computePortfolioSpend, computePromisedProgress,
  formatWaitingDuration, HOME_FEATURES_VISIBLE, homeLimitsRows, onlyOldCrashes, readTryHistory, recentAwayEntries,
  recordTryVisit, rememberUndatedResults, resolveProjectStatusLine, saveTryHistory, type HomeTryRow,
} from "./homePortfolio";
import { fetchReturnDigest, type ReturnDigest } from "./returnDigest";
import { refreshTeams, saveTeams, SLEEP_FOLDER_NAME, UNASSIGNED, type FolderDef, type TeamDef, type TeamView } from "./teams";
import { getLastFolder, migrateLastFolder, partitionViews, patchTeamsFolder, setLastFolder } from "./boringFolders";
import { FolderDeleteNote, FolderDialog, FolderNameField } from "./FolderDialog";
import { openContextMenu, teamCtxItems } from "./CommandPalette";
import { captureFocusReturn, restoreFocusReturn } from "./ctxMenuLogic";
import { Modal } from "./TeamActions";
import { createPortal } from "react-dom";
import type { boringSidebarModel } from "./BoringAde";
import { mainView } from "./projectOrder";
import { knownFolderNames, projectOrder } from "./projectOrderActions";
import { MainMarker } from "./MainMarker";
import { usePendingPromises } from "./ShellV2PromiseTrack";
import { formatIncompleteProposalsNote, formatProposalsErrorNote, resolveSkippedLaneLabels, type WaitingRow } from "./proposalsWaiting";
import { isThrowawayLane } from "../server/lane-pure.mjs";
import { UtilityIcon } from "./utilityIcons";
import { formatUsd, workStoppedNotes, type SchedulerStatus } from "./shellV2Logic";
import { useSkin } from "./useSkin";
import type { SchedulerFeed } from "./BoringShellV2";
import { OPEN_USAGE_EVENT, providerBoxes, USAGE_LIMITS_URL, type UsageLimits } from "./usageHelpers";
import { railInitials } from "./shellV2RailInitials";
import { inkFor } from "./pixel";
import { useHomeProjectStatuses, type HomeProjectStatus } from "./homeFeatureStatus";
import { featureTabId, openAgent } from "./panes";
import { useRunnerLink } from "./WorkingSignal";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import "./boringHome.css";
import "./boringHomeMock.css";

type Props = {
  owner: string;
  /** The shell's one scheduler feed. Missing means there is none, and the new look says so. */
  schedulerFeed?: SchedulerFeed;
  inWorkspace?: boolean;
  decisions: DecisionItem[];
  decideCount?: number | null;
  decideUnreadable?: number;
  decideIncomplete?: boolean;
  incompleteProjects?: ReadonlySet<string>;
  decideCountsByProject?: ReadonlyMap<string, number>;
  attention: NeedsYouRow[];
  onOpenAttentionRow: (row: NeedsYouRow) => void;
  views: TeamView[];
  folders: FolderDef[];
  projectModel: typeof boringSidebarModel;
  renderDirection: (team: TeamDef) => ReactNode;
  onNewProject?: () => void;
  now: number;
  onOpenDecide: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenLane: (view: TeamView, laneId: string, model: ReturnType<typeof boringSidebarModel>) => void;
  onOpenAttention: () => void;
  onOpenMain: (view: TeamView) => void;
};

export const HOME_TRY_VISIBLE = 5;
export const HOME_PROJECTS_VISIBLE = 6;
const HOME_DIGEST_TIMEOUT_MS = 15_000;

export function BoringHome({ owner, schedulerFeed, inWorkspace, decisions, decideCount, decideUnreadable, decideIncomplete, incompleteProjects, decideCountsByProject, attention, onOpenAttentionRow, views, folders, projectModel, renderDirection, now, onNewProject, onOpenDecide, onOpenProject, onOpenLane, onOpenAttention, onOpenMain }: Props) {
  const skinOn = useSkin();
  const runnerLink = useRunnerLink();
  const [digest, setDigest] = useState<ReturnDigest | null>(null);
  const [history, setHistory] = useState(() => readTryHistory(owner));
  const [error, setError] = useState(false);
  const [request, setRequest] = useState(0);
  const restoredFocus = useRef<string | null>(null);
  const [showAllTry, setShowAllTry] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    const deadline = setTimeout(() => {
      controller.abort();
      setError(true);
    }, HOME_DIGEST_TIMEOUT_MS);
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(result?.projects)) throw new Error("Invalid Home portfolio digest");
      setHistory(current => rememberUndatedResults(result, current, Date.now()));
      setDigest(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => clearTimeout(deadline));
    return () => {
      clearTimeout(deadline);
      controller.abort();
    };
  }, [request]);
  useEffect(() => saveTryHistory(owner, history), [owner, history]);

  const running = new Set(views.filter(view => view.running > 0).map(view => view.team.id));
  const { decide, active, discovery, watch } = buildHomePortfolio(digest, decisions, history, now, running);
  const decideRows = [
    ...attention.filter(row => Boolean(row.chatDecisionId)).map(row => ({ row, since: row.since, priority: row.item.kind === "error" || row.item.kind === "permission" ? 0 : 1 })),
    ...decide.map(item => ({ item, since: item.ts, priority: 1 })),
  ].sort((a, b) => a.priority - b.priority || a.since - b.since);
  const moreDecide = decideRows.length - NEEDS_YOU_VISIBLE;
  const proposalCounts = useProposalCounts();
  const proposalTeamIds = useMemo(() => views.map((v) => v.team.id), [views]);
  const proposalStatus = useProposalStatus(proposalTeamIds);
  const proposalLoadingActive = useProposalLoadingActive(proposalTeamIds);
  const proposalUnreadyKey = useProposalUnreadyKey(proposalTeamIds);
  const decisionsKnown = useDecisionKnown();
  const serverChatAsks = useOpenChatAsks();
  const chatAsksAuthoritative = useChatAsksAuthoritative();
  const chatAsksOk = useChatAsksOk();
  const chatAsksUnreadable = useChatAsksUnreadable();
  const rememberedChatAsks = useRememberedChatAsks();
  const dismissedRev = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const needsFallback = decideCount === undefined || decideCountsByProject === undefined;
  const fallbackTeamIdsKey = views.map((v) => v.team.id).join("|");
  const fallbackTeamIds = useMemo(() => (fallbackTeamIdsKey ? fallbackTeamIdsKey.split("|") : []), [fallbackTeamIdsKey]);
  const fallbackLogsByTeam = useTeamLogs(fallbackTeamIds, { enabled: needsFallback && fallbackTeamIds.length > 0, demoFallback: DEMO ? demoLog : undefined });
  const fallbackClosedMirrors = useClosedMirrorRefs(decisionsKnown, decisions, fallbackLogsByTeam);
  const fallbackChatOffers = useMemo(
    () => buildLocalChatOffersByProject(serverChatAsks, rememberedChatAsks, views, fallbackClosedMirrors),
    [serverChatAsks, rememberedChatAsks, views, fallbackClosedMirrors, dismissedRev],
  );
  const fallbackCounts = computeDecideCounts({
    decisions,
    views,
    folders,
    chatOffersByProject: fallbackChatOffers,
    proposalCounts,
    decisionsKnown: decisionsKnown && (!chatAsksAuthoritative || chatAsksOk),
    unreadableCount: chatAsksAuthoritative ? chatAsksUnreadable : 0,
  });
  const badgeCount = decideCount !== undefined ? decideCount : fallbackCounts.total;
  const badgeUnreadable = decideUnreadable !== undefined ? decideUnreadable : fallbackCounts.unreadableCount;
  const proposalLoading = views.length > 0 && proposalStatus === "loading" && proposalLoadingActive;
  const proposalUnknown = views.length > 0 && proposalStatus === "loading" && !proposalLoadingActive;
  const badgeIncomplete = decideIncomplete !== undefined
    ? decideIncomplete
    : (proposalStatus === "error" || proposalStatus === "incomplete" || proposalLoading || proposalUnknown);
  const effectiveIncompleteProjects = useMemo(() => {
    if (incompleteProjects) return incompleteProjects;
    return buildIncompleteProjectSet(proposalStatus, proposalTeamIds, proposalUnreadyKey);
  }, [incompleteProjects, proposalStatus, proposalTeamIds, proposalUnreadyKey]);
  const badgeUnknown = isDecideCountDash(badgeCount, badgeUnreadable, badgeIncomplete);
  const countsByProject = decideCountsByProject ?? fallbackCounts.byProject;
  const moreTry = active.length - HOME_TRY_VISIBLE;
  const record = (row: HomeTryRow, action: "openedAt" | "restoredAt") =>
    setHistory(current => recordTryVisit(current, row.id, action, Date.now()));
  const projectButton = (id: string, name: string) =>
    <button type="button" className="home-project-link" onClick={() => onOpenProject(id)}>{name}</button>;

  if (skinOn) {
    return (
      <HomeMockView
        schedulerFeed={schedulerFeed}
        digest={digest}
        error={error}
        onRetry={() => setRequest(value => value + 1)}
        decideRows={decideRows}
        badgeCount={badgeCount}
        badgeUnreadable={badgeUnreadable}
        badgeIncomplete={badgeIncomplete}
        incompleteProjects={effectiveIncompleteProjects}
        history={history}
        watch={watch}
        showAllTry={showAllTry}
        setShowAllTry={setShowAllTry}
        record={record}
        restoredFocus={restoredFocus}
        views={views}
        folders={folders}
        projectModel={projectModel}
        renderDirection={renderDirection}
        now={now}
        onNewProject={onNewProject}
        onOpenProject={onOpenProject}
        onOpenLane={onOpenLane}
        onOpenAttention={onOpenAttention}
        onOpenAttentionRow={onOpenAttentionRow}
        onOpenMain={onOpenMain}
        decideCountsByProject={countsByProject}
      />
    );
  }

  return (
    <div className="home-portfolio" data-testid="boring-home-view">
      <header className="home-header"><h1>Home</h1></header>
      {error && <p className="home-message home-load-error" role="alert">Could not load playable results or project status.{" "}
        <button type="button" className="home-action" onClick={() => setRequest(value => value + 1)}>Retry</button>
      </p>}
      <div className="home-columns" data-workspace={inWorkspace || undefined}>
        {!inWorkspace && <section className="home-column" aria-labelledby="home-decide">
          <div className="home-row-main"><h2 id="home-decide">Decide</h2><span className="home-badge" data-status={badgeUnknown ? "unknown" : undefined} title={badgeUnknown ? "Count unavailable" : "Open items"}>{badgeUnknown ? "Count unavailable" : formatDecideCount(badgeCount, badgeUnreadable, badgeIncomplete)}</span></div>
          {decideRows.length > 0 ? <ul className="home-list">
            {decideRows.slice(0, NEEDS_YOU_VISIBLE).map(entry => "row" in entry ? (
              <li className="home-row" key={`attention-${entry.row.item.id}`}>
                <button type="button" className="home-row-link" onClick={() => entry.row.chatDecisionId ? openDecideAt(entry.row.chatDecisionId) : openNeedsYouRow(entry.row, onOpenAttentionRow)}>{entry.row.who}</button>
                {projectButton(entry.row.teamId, entry.row.project)}
              </li>
            ) : (
              <li className="home-row" key={entry.item.id}>
                <button type="button" className="home-row-link" onClick={() => openDecideAt(entry.item.id)}>{entry.item.ask}</button>
                {projectButton(entry.item.squad, entry.item.squadName ?? entry.item.squad)}
              </li>
            ))}
          </ul> : badgeUnknown ? (
            <p className="home-message" data-status="unknown">Count unavailable — some proposals couldn&apos;t be checked.</p>
          ) : badgeIncomplete ? (
            <p className="home-message" data-status="unknown">{`${badgeCount}+ open — some proposals couldn't be checked.`}</p>
          ) : badgeCount !== null && badgeCount > 0 ? (
            <p className="home-message">{`${badgeCount} open in Decide.`}</p>
          ) : (
            <p className="home-message">Nothing needs you</p>
          )}
          {moreDecide > 0 && <button type="button" className="home-action" onClick={onOpenAttention}>▸ {moreDecide}{badgeIncomplete ? "+" : ""} more in Decide</button>}
        </section>}
        <section className="home-column" aria-labelledby="home-try">
          <h2 id="home-try">Try</h2>
          {active.length ? <ul className="home-list" aria-label="Unopened results">{(showAllTry ? active : active.slice(0, HOME_TRY_VISIBLE)).map(row => (
            <li className="home-row" key={row.id}>
              <div className="home-row-main">
                <a className="home-row-link" href={row.href} target="_blank" rel="noopener noreferrer"
                  ref={link => {
                    if (link && restoredFocus.current === row.id) {
                      link.focus();
                      restoredFocus.current = null;
                    }
                  }}
                  onClick={() => record(row, "openedAt")}
                  onAuxClick={event => { if (event.button === 1) record(row, "openedAt"); }}>{row.label}</a>
                {row.noteCount > 0 && <span className="home-badge">{row.noteCount} {row.noteCount === 1 ? "note" : "notes"}</span>}
              </div>
              {projectButton(row.projectId, row.projectName)}
            </li>
          ))}</ul> : !error && <p className="home-message" role="status">{digest ? "No unopened results" : "Loading playable results…"}</p>}
          {moreTry > 0 && <button type="button" className="home-action" aria-expanded={showAllTry}
            onClick={() => setShowAllTry(value => !value)}>{showAllTry ? "▾ Show fewer" : `▸ +${moreTry} more results`}</button>}
          {!!discovery.length && <details className="home-discovery">
            <summary>Discovery <span className="home-badge">{discovery.length}</span></summary>
            <ul className="home-list">{discovery.map(row => (
              <li className="home-row" key={row.id}>
                <div className="home-row-main">
                  <span>{row.label}</span>
                  <button type="button" className="home-action" aria-label={`Restore ${row.label}`} onClick={() => {
                    restoredFocus.current = row.id;
                    // A restored row may land past the cap; expand so its link mounts and takes focus.
                    if (active.length >= HOME_TRY_VISIBLE) setShowAllTry(true);
                    record(row, "restoredAt");
                  }}>Restore</button>
                </div>
                {projectButton(row.projectId, row.projectName)}
              </li>
            ))}</ul>
          </details>}
        </section>
      </div>
      <HomeProjects {...{ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention, onOpenMain }}
        decideCountsByProject={countsByProject} countsKnown={badgeCount !== null && !(badgeCount === 0 && badgeUnreadable > 0)} countsIncomplete={badgeIncomplete} incompleteProjects={effectiveIncompleteProjects} watch={watch} runnerKnown={runnerLink === "up"} />
    </div>
  );
}

type DecideEntry =
  | { row: NeedsYouRow; since: number; priority: number }
  | { item: DecisionItem; since: number; priority: number };

type HomeMockViewProps = {
  schedulerFeed?: SchedulerFeed;
  digest: ReturnDigest | null;
  error: boolean;
  onRetry: () => void;
  decideRows: DecideEntry[];
  badgeCount: number | null;
  badgeUnreadable: number;
  badgeIncomplete: boolean;
  incompleteProjects?: ReadonlySet<string>;
  history: ReturnType<typeof readTryHistory>;
  watch: ReturnType<typeof buildHomePortfolio>["watch"];
  showAllTry: boolean;
  setShowAllTry: (value: boolean | ((prev: boolean) => boolean)) => void;
  record: (row: HomeTryRow, action: "openedAt" | "restoredAt") => void;
  restoredFocus: React.MutableRefObject<string | null>;
  views: TeamView[];
  folders: FolderDef[];
  projectModel: typeof boringSidebarModel;
  renderDirection: (team: TeamDef) => ReactNode;
  now: number;
  onNewProject?: () => void;
  onOpenProject: (projectId: string) => void;
  onOpenLane: (view: TeamView, laneId: string, model: ReturnType<typeof boringSidebarModel>) => void;
  onOpenAttention: () => void;
  onOpenAttentionRow: (row: NeedsYouRow) => void;
  onOpenMain: (view: TeamView) => void;
  decideCountsByProject: ReadonlyMap<string, number>;
};

export function HomeMockView({
  schedulerFeed, digest, error, onRetry, decideRows, badgeCount, badgeUnreadable, badgeIncomplete, incompleteProjects, history, watch,
  showAllTry, setShowAllTry, record, restoredFocus,
  views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject,
  onOpenLane, onOpenAttention, onOpenAttentionRow, onOpenMain, decideCountsByProject,
}: HomeMockViewProps) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? "Home: all projects" : null);
  const [limits, setLimits] = useState<{ data: UsageLimits | null; error: boolean }>({ data: null, error: false });
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(USAGE_LIMITS_URL, { cache: "no-store" });
        if (!res.ok) throw new Error(`limits ${res.status}`);
        const json = (await res.json()) as UsageLimits;
        if (alive && Array.isArray(json?.providers)) setLimits({ data: json, error: false });
      } catch {
        if (alive) setLimits(prev => (prev.data ? prev : { data: null, error: true }));
      }
    };
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void load(); }, 60_000);
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, []);
  // Sorted so a drag reorder does not restart the feed.
  const okProjectIds = useMemo(() => views.map(view => view.team.id).filter(id => id !== UNASSIGNED.id).sort(), [views]);
  const waitingOk = usePendingPromises(okProjectIds);
  const statuses = useHomeProjectStatuses(okProjectIds);
  const statusFailed = [...statuses.byProject.values()].some(entry => entry.error);
  const stoppedNotes = workStoppedNotes([...statuses.byProject].map(([id, entry]) => ({
    id, name: views.find(view => view.team.id === id)?.team.name || id, note: entry.status?.workStopped,
  })), now);
  const runnerLink = useRunnerLink();
  const [projectsMenuOpen, setProjectsMenuOpen] = useState(false);
  const [newFolderSignal, setNewFolderSignal] = useState(0);
  const projectsMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!projectsMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (projectsMenuRef.current && !projectsMenuRef.current.contains(event.target as Node)) {
        setProjectsMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setProjectsMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [projectsMenuOpen]);

  const scheduler: SchedulerStatus | null = schedulerFeed?.status ?? null;
  const feedUnavailable = !schedulerFeed || (schedulerFeed.error && !scheduler);
  const totalSpend = useMemo(() => computePortfolioSpend(scheduler), [scheduler]);
  const units = useMemo(() => new Map([...statuses.byProject].map(([id, entry]) => [id, entry.status?.history?.units ?? []] as const)), [statuses.byProject]);
  const promised = useMemo(() => computePromisedProgress(scheduler, units), [scheduler, units]);
  const awayEntries = useMemo(() => recentAwayEntries(digest, 5, units), [digest, units]);
  const { active, discovery } = useMemo(() => buildHomePortfolio(digest, [], history, now, undefined, units), [digest, history, now, units]);
  const moreTry = active.length - HOME_TRY_VISIBLE;
  const limitRows = useMemo(() => {
    const boxes = providerBoxes(limits.data?.providers, now);
    return homeLimitsRows(boxes, 4);
  }, [limits.data?.providers, now]);

  const agentsWorking = views.reduce((sum, v) => sum + (v.running > 0 ? v.running : 0), 0);
  const topDecide = decideRows[0] ?? null;
  const busiest = runnerLink === "up" ? [...views].sort((a, b) => b.running - a.running).find(view => view.running > 0) : undefined;
  const decideCountUnknown = isDecideCountDash(badgeCount, badgeUnreadable, badgeIncomplete);
  // What to do first: answer, then try, then look at what is moving. Nothing is claimed clear while the count is unknown.
  const start: { title: string; meta: string; label?: string; primary?: boolean; run?: () => void; tryRow?: HomeTryRow } = (() => {
    if (topDecide) {
      const wait = formatWaitingDuration(topDecide.since, now);
      const waiting = wait === "just now" ? "asked just now" : wait ? `waiting ${wait}` : null;
      if ("row" in topDecide) {
        const { row } = topDecide;
        return {
          title: needsYouReason(row.item) || row.who, meta: [row.project, waiting, row.who].filter(Boolean).join(", "), label: "Decide", primary: true,
          run: () => row.chatDecisionId ? openDecideAt(row.chatDecisionId) : openNeedsYouRow(row, onOpenAttentionRow),
        };
      }
      const { item } = topDecide;
      const base = [item.squadName ?? item.squad, waiting].filter(Boolean).join(", ");
      const decides = item.decides?.trim();
      return { title: item.ask, meta: decides ? `${base}. ${decides}` : base, label: "Decide", primary: true, run: () => openDecideAt(item.id) };
    }
    if (badgeCount === null) return { title: "Checking what needs you", meta: "Your open decisions have not loaded yet.", label: "Open Decide", run: onOpenAttention };
    if (decideCountUnknown) return {
      title: "Some decisions couldn't be checked", meta: "Open Decide to retry or see what is waiting.", label: "Open Decide", run: onOpenAttention,
    };
    if (badgeCount > 0) return {
      title: `${badgeCount}${badgeIncomplete ? "+" : ""} ${badgeCount === 1 && !badgeIncomplete ? "thing waits" : "things wait"} for your answer`, meta: "Open Decide to see what each one changes.", label: "Decide", primary: true, run: onOpenAttention,
    };
    if (active[0]) return { title: `Try ${active[0].label}`, meta: `${active[0].projectName}. Nothing needs a decision, and this is ready for you to look at.`, label: "Try it", primary: true, tryRow: active[0] };
    if (busiest) return {
      title: "Nothing needs you right now", meta: `Most is moving in ${busiest.team.name}: ${busiest.running} ${busiest.running === 1 ? "agent" : "agents"} working.`,
      label: `Open ${busiest.team.name}`, run: () => onOpenProject(busiest.team.id),
    };
    return { title: "Nothing needs you right now", meta: "New decisions and results to try will show up here." };
  })();
  const jumpTo = (id: string) => {
    const target = document.getElementById(id);
    target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
  };

  const toolbar = (
    <div className="home-mock-toolbar" role="toolbar" aria-label="Home actions">
      <div className="home-mock-toolbar-left">
        {onNewProject && (
          <button type="button" id="home-new-project" className="mock-t" onClick={onNewProject}>
            New project
          </button>
        )}
        <button type="button" className="mock-t" onClick={() => setNewFolderSignal(n => n + 1)}>
          New folder
        </button>
        <div className="home-mock-projects-menu-wrap" ref={projectsMenuRef}>
          <button
            type="button"
            className="mock-t"
            aria-haspopup="menu"
            aria-expanded={projectsMenuOpen}
            onClick={() => setProjectsMenuOpen(open => !open)}
          >
            Projects ▾
          </button>
          {projectsMenuOpen && (
            <div className="home-mock-projects-menu" role="menu" aria-label="Jump to project">
              {views.length > 0 ? views.map(view => (
                <button
                  key={view.team.id}
                  type="button"
                  role="menuitem"
                  className="mock-t"
                  onClick={() => {
                    setProjectsMenuOpen(false);
                    onOpenProject(view.team.id);
                  }}
                >
                  <span>{view.team.name}</span>
                  {runnerLink === "up" && view.running > 0 && <span className="home-mock-lane-state">{view.running} active</span>}
                </button>
              )) : <div className="home-mock-projects-menu-empty">No projects</div>}
            </div>
          )}
        </div>
      </div>
      {totalSpend !== null && (
        <span className="home-mock-toolbar-spend" data-testid="home-mock-spend">
          {formatUsd(totalSpend)} spent
        </span>
      )}
      {feedUnavailable && (
        <span className="home-mock-toolbar-spend" data-testid="home-mock-spend">Spend unavailable</span>
      )}
    </div>
  );

  return (
    <div
      className={inMockFrame ? "home-portfolio home-mock-shell" : "home-portfolio home-mock-shell mock-win"}
      data-testid={inMockFrame ? undefined : "boring-home-view"}
    >
      {inMockFrame ? (
        <StationSubbar ownActions>{toolbar}</StationSubbar>
      ) : (
        <>
          <header className="mock-ramp home-mock-ramp">
            <h1 className="home-mock-ramp-title">Home: all projects</h1>
            <span className="mock-win-btns" aria-hidden="true">
              <span className="mock-win-btn-min" />
              <span className="mock-win-btn-max" />
              <span className="mock-win-btn-close" />
            </span>
          </header>
          {toolbar}
        </>
      )}

      <section className="home-mock-kpi-strip" aria-label="Studio status">
        <button type="button" className="home-mock-kpi" data-tone={decideCountUnknown ? "unknown" : "pink"} data-testid="home-kpi-decide" onClick={onOpenAttention}>
          <span className="home-mock-kpi-num">{formatDecideCount(badgeCount, badgeUnreadable, badgeIncomplete)}</span>
          <span className="home-mock-kpi-label">to decide</span>
        </button>
        <button type="button" className="home-mock-kpi" data-tone="amber" data-testid="home-kpi-try" onClick={() => jumpTo("home-try")}>
          <span className="home-mock-kpi-num">{digest ? active.length : "—"}</span>
          <span className="home-mock-kpi-label">to try</span>
        </button>
        <button type="button" className="home-mock-kpi" data-tone="mint" data-testid="home-kpi-working" disabled={!busiest}
          title={busiest ? `Open ${busiest.team.name}, where most agents are working` : runnerLink === "up" ? "No agents are working" : "Can't tell what is running right now"}
          onClick={() => busiest && onOpenProject(busiest.team.id)}>
          <span className="home-mock-kpi-num">{runnerLink === "up" ? agentsWorking : "—"}</span>
          <span className="home-mock-kpi-label">{runnerLink === "up" && agentsWorking === 1 ? "agent working" : "agents working"}</span>
        </button>
        <div
          className="home-mock-kpi"
          data-tone="muted"
          data-testid="home-kpi-promised"
          title={promised.pct !== null ? `${promised.done} of ${promised.total} promised items built` : feedUnavailable ? "Couldn't load promised work" : "No promised work tracked yet"}
        >
          <span className="home-mock-kpi-num">{promised.pct !== null ? `${promised.pct}%` : "—"}</span>
          <span className="home-mock-kpi-label">
            {promised.pct !== null ? "of promised work built" : feedUnavailable ? "promised work unavailable" : "promised work not tracked"}
          </span>
        </div>
      </section>

      <section className="home-mock-start" aria-labelledby="home-start-heading" data-testid="home-start-here">
        <div className="home-mock-start-copy">
          <h2 id="home-start-heading" className="home-mock-start-eyebrow">Start here</h2>
          <p className="home-mock-start-title"><AskText text={start.title} /></p>
          <p className="home-mock-start-meta"><AskText text={start.meta} /></p>
        </div>
        {start.tryRow ? (
          <a className="mock-b1 home-mock-start-cta" href={start.tryRow.href} target="_blank" rel="noopener noreferrer"
            onClick={() => record(start.tryRow!, "openedAt")}
            onAuxClick={event => { if (event.button === 1) record(start.tryRow!, "openedAt"); }}>{start.label}</a>
        ) : start.label && (
          <button type="button" className={`${start.primary ? "mock-b1" : "mock-b2"} home-mock-start-cta`} onClick={start.run}>{start.label}</button>
        )}
      </section>

      <div className="home-mock-body">
        {error && (
          <p className="home-mock-error" role="alert">
            <span>Could not load playable results or project status.</span>
            <button type="button" className="mock-b2" onClick={onRetry}>Retry</button>
          </p>
        )}
        {waitingOk.error && (
          <p className="home-mock-feed-note" role="status" data-testid="home-ok-feed-error" data-last-complete-at={waitingOk.lastCompleteAt === null ? undefined : String(waitingOk.lastCompleteAt)}>
            <span>{formatProposalsErrorNote(waitingOk.lastCompleteAt, now, { knownCount: waitingOk.freshCount, hasStaleRows: waitingOk.hasStaleRows })}</span>
            <button type="button" className="mock-t" aria-label="Retry proposals" onClick={waitingOk.refresh}>Retry proposals</button>
          </p>
        )}
        {!waitingOk.error && !waitingOk.complete && (
          <p className="home-mock-feed-note" role="status" data-testid="home-ok-feed-incomplete" data-last-complete-at={waitingOk.lastCompleteAt === null ? undefined : String(waitingOk.lastCompleteAt)}>
            <span>{formatIncompleteProposalsNote(resolveSkippedLaneLabels(waitingOk.skippedLanes, views), waitingOk.lastCompleteAt, now, { knownCount: waitingOk.freshCount, hasStaleRows: waitingOk.hasStaleRows })}</span>
            <button type="button" className="mock-t" aria-label="Retry proposals" onClick={waitingOk.refresh}>Retry proposals</button>
          </p>
        )}
        {stoppedNotes.map(note => (
          <p key={note.id} className="home-mock-feed-note" role="status" data-testid="home-work-stopped"><span>{note.text}</span></p>
        ))}
        {statusFailed && (
          <p className="home-mock-feed-note" role="status" data-testid="home-status-feed-error">
            <span>Some projects could not refresh. Their features may be out of date.</span>
            <button type="button" className="mock-t" aria-label="Retry loading features" onClick={statuses.refresh}>Retry</button>
          </p>
        )}

        <HomeProjects
          views={views}
          folders={folders}
          projectModel={projectModel}
          renderDirection={renderDirection}
          now={now}
          onNewProject={onNewProject}
          onOpenProject={onOpenProject}
          onOpenLane={onOpenLane}
          onOpenAttention={onOpenAttention}
          onOpenMain={onOpenMain}
          decideCountsByProject={decideCountsByProject}
          countsKnown={!decideCountUnknown}
          countsIncomplete={badgeIncomplete}
          incompleteProjects={incompleteProjects}
          watch={watch}
          mockLayout
          newFolderSignal={newFolderSignal}
          statuses={statuses.byProject}
          runnerKnown={runnerLink === "up"}
          activeTryRows={active}
          waitingOkRows={waitingOk.rows}
          onRecordTry={record}
        />

        <div className="home-mock-bottom-grid">
          <section className="home-mock-section" aria-labelledby="home-try">
            <div className="home-mock-section-head">
              <h2 id="home-try" tabIndex={-1} className="home-mock-section-title">Ready to try</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {active.length ? (
              <ul className="home-mock-list" aria-label="Unopened results">
                {(showAllTry ? active : active.slice(0, HOME_TRY_VISIBLE)).map(row => (
                  <li className="home-mock-try-row" key={row.id}>
                    <div className="home-mock-try-main">
                      <span className="home-mock-dot" data-tone="amber" aria-hidden="true" />
                      <span className="home-mock-try-label">{row.label}</span>
                      <button type="button" className="home-mock-try-project" onClick={() => onOpenProject(row.projectId)}>
                        {row.projectName}
                      </button>
                      {row.noteCount > 0 && <span className="home-mock-count-pill">{row.noteCount} {row.noteCount === 1 ? "note" : "notes"}</span>}
                    </div>
                    <a
                      className="mock-b2 home-mock-try-btn"
                      href={row.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      ref={link => {
                        if (link && restoredFocus.current === row.id) {
                          link.focus();
                          restoredFocus.current = null;
                        }
                      }}
                      onClick={() => record(row, "openedAt")}
                      onAuxClick={event => { if (event.button === 1) record(row, "openedAt"); }}
                    >
                      Try it
                    </a>
                  </li>
                ))}
              </ul>
            ) : !error && (
              <p className="home-mock-empty" role="status">
                {digest ? "Nothing new to try." : "Loading results to try…"}
              </p>
            )}
            {moreTry > 0 && (
              <button type="button" className="mock-t home-mock-lane-more" aria-expanded={showAllTry}
                onClick={() => setShowAllTry(value => !value)}>
                {showAllTry ? "▾ Show fewer" : `▸ +${moreTry} more results`}
              </button>
            )}
            {!!discovery.length && (
              <details className="home-mock-discovery">
                <summary>Older, not tried yet <span className="home-mock-count-pill">{discovery.length}</span></summary>
                <ul className="home-mock-list">
                  {discovery.map(row => (
                    <li className="home-mock-try-row" key={row.id}>
                      <div className="home-mock-try-main">
                        <span className="home-mock-dot" data-tone="muted" aria-hidden="true" />
                        <span className="home-mock-try-label">{row.label}</span>
                        <button type="button" className="home-mock-try-project" onClick={() => onOpenProject(row.projectId)}>
                          {row.projectName}
                        </button>
                      </div>
                      <button type="button" className="mock-t" aria-label={`Restore ${row.label}`} onClick={() => {
                        restoredFocus.current = row.id;
                        if (active.length >= HOME_TRY_VISIBLE) setShowAllTry(true);
                        record(row, "restoredAt");
                      }}>
                        Restore
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>

          <section className="home-mock-section" aria-labelledby="home-away">
            <div className="home-mock-section-head">
              <h2 id="home-away" className="home-mock-section-title">While you were away</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {awayEntries.length > 0 ? (
              <ul className="home-mock-list">
                {awayEntries.map(entry => {
                  return (
                    <li className="home-mock-away-row" key={entry.key}>
                      <button type="button" className="home-mock-lane-btn" title={`Open ${entry.projectName}`} onClick={() => onOpenProject(entry.projectId)}>
                        <span className="home-mock-dot" data-tone="mint" aria-hidden="true" />
                        <span>
                          <strong>{entry.text}</strong>{" "}
                          <span className="home-mock-away-meta">{entry.what}, {entry.projectName}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="home-mock-empty">
                {digest ? "Nothing went live in the last day." : error ? "Updates unavailable." : "Loading recent updates…"}
              </p>
            )}
          </section>

          <section className="home-mock-section" aria-labelledby="home-limits" data-testid="home-limits-panel">
            <div className="home-mock-section-head">
              <h2 id="home-limits" className="home-mock-section-title">Limits</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {limitRows.length > 0 ? (
              <ul className="home-mock-limits">
                {limitRows.map(row => (
                  <li
                    className="home-mock-limit-row"
                    key={row.id}
                    data-tone={row.tone}
                    data-stale={row.stale || undefined}
                    title={`${row.label} (${row.window}): ${row.leftText} · ${row.resetText}${row.stale ? " · stale" : ""}`}
                  >
                    <span className="home-mock-limit-name">{row.label}</span>
                    <span className="home-mock-limit-track" aria-hidden="true">
                      <span className="home-mock-limit-fill" style={{ width: `${row.usedPct}%` }} />
                    </span>
                    <span className="home-mock-limit-pct">
                      {row.leftPct}% left{row.stale ? " (old)" : ""}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="home-mock-empty">
                {limits.error ? "Limit data unavailable." : limits.data ? "No limit data yet." : "Loading limits…"}
              </p>
            )}
            <button type="button" className="mock-t home-mock-lane-more" onClick={() => window.dispatchEvent(new Event(OPEN_USAGE_EVENT))}>Open Usage</button>
          </section>
        </div>
      </div>
    </div>
  );
}

/** New folder (`moveIn`: also put this project in it; `created`: the folder already made by a try whose move failed), rename, or delete (`remove`). */
type HomeFolderDialog = { folder?: FolderDef; remove?: boolean; moveIn?: TeamDef; created?: string };

type ProjectsProps = Omit<Props, "owner" | "onOpenDecide" | "decisions" | "attention" | "onOpenAttentionRow" | "decideCount"> & {
  decideCountsByProject: ReadonlyMap<string, number>;
  /** False when the decisions/chat-ask total is unknown so project rows render "—". */
  countsKnown?: boolean;
  countsIncomplete?: boolean;
  incompleteProjects?: ReadonlySet<string>;
  watch: ReturnType<typeof buildHomePortfolio>["watch"];
  mockLayout?: boolean;
  newFolderSignal?: number;
  /** Each project's own status, the feed the Timeline reads. A project with no entry has not answered yet. */
  statuses?: ReadonlyMap<string, HomeProjectStatus>;
  /** False when it cannot be confirmed that anything is running. */
  runnerKnown?: boolean;
  activeTryRows?: readonly HomeTryRow[];
  waitingOkRows?: readonly WaitingRow[];
  onRecordTry?: (row: HomeTryRow, action: "openedAt" | "restoredAt") => void;
};

function HomeProjects({ views, folders, projectModel, renderDirection, now, onNewProject, onOpenProject, onOpenLane, onOpenAttention, onOpenMain, decideCountsByProject, countsKnown = true, countsIncomplete = false, incompleteProjects, watch, mockLayout, newFolderSignal, statuses, runnerKnown = true, activeTryRows = [], waitingOkRows = [], onRecordTry }: ProjectsProps) {
  // Only the Home cards use this roster. Project actions still receive the full view.
  const cardViews = new Map(views.map((view): [TeamView, TeamView] => {
    const lanes = view.lanes.filter(({ lane }) => !lane.id.toLowerCase().startsWith("bk-") && !isThrowawayLane(lane.id));
    if (lanes.length === view.lanes.length) return [view, view];
    const hiddenMembers = new Set(view.lanes.filter(lane => !lanes.includes(lane))
      .flatMap(lane => lane.members.map(member => member.agent.id)));
    const members = view.members.filter(member => !hiddenMembers.has(member.agent.id));
    return [view, { ...view, lanes, members, running: members.filter(member => member.agent.status === "running").length }];
  }));
  const projects = views.filter(view => view.team.id !== UNASSIGNED.id || projectModel(cardViews.get(view), now).totalNeedsYou > 0);
  const main = mainView(projects);
  const { activeViews: allActive, folderGroups } = partitionViews(projects.filter(view => view !== main), folders,
    view => {
      const model = projectModel(cardViews.get(view), now, folders.some(folder => folder.asleep && folder.name === view.team.folder));
      return { needsYou: decideCountsByProject.get(view.team.id.toLowerCase()) ?? 0, err: model.projectErr };
    });
  const [showAllProjects, setShowAllProjects] = useState(false);
  const mainCount = main ? 1 : 0;
  const hiddenProjects = Math.max(0, mainCount + allActive.length - HOME_PROJECTS_VISIBLE);
  const activeViews = showAllProjects ? allActive : allActive.slice(0, Math.max(0, HOME_PROJECTS_VISIBLE - mainCount));
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState("");
  // The message sits above the projects, so bring it into view: the card that was moved may be far down the page.
  const errorRef = useRef<HTMLParagraphElement>(null);
  const [failedMoves, setFailedMoves] = useState(0);
  useEffect(() => { if (failedMoves) errorRef.current?.scrollIntoView({ block: "center" }); }, [failedMoves]);
  const onFolderResult = mockLayout ? (message: string) => {
    setError(message);
    if (message) setFailedMoves(n => n + 1);
  } : undefined;
  const [folderDialog, setFolderDialog] = useState<HomeFolderDialog | null>(null);
  const folderDialogRef = useRef<HTMLDialogElement>(null);
  const [removing, setRemoving] = useState<{ team: TeamDef; returnTo: unknown } | null>(null);

  const knownFolders = knownFolderNames(folders);
  type Drag = { id: string; group: string; grip: HTMLElement; pointer: number; over?: string; where: "before" | "after" };
  const dragRef = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const updateDrag = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  const finishDrag = (commit: boolean) => {
    const current = dragRef.current;
    if (!current) return;
    updateDrag(null);
    if (current.grip.hasPointerCapture(current.pointer)) current.grip.releasePointerCapture(current.pointer);
    if (commit && current.over) void projectOrder.drop(current.id, current.over, current.where, knownFolders);
  };
  useEffect(() => {
    if (!drag) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && dragRef.current) {
        event.preventDefault();
        finishDrag(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drag, knownFolders]);
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const current = dragRef.current;
    if (!current || current.pointer !== event.pointerId) return;
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-order-id]");
    if (!hit || hit.dataset.orderId === current.id || hit.dataset.orderGroup !== current.group) {
      if (current.over) updateDrag({ ...current, over: undefined });
      return;
    }
    const rect = hit.getBoundingClientRect();
    const where = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    if (hit.dataset.orderId !== current.over || where !== current.where) updateDrag({ ...current, over: hit.dataset.orderId, where });
  };

  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>(() => {
    try {
      const value = JSON.parse(localStorage.getItem("vs.boringOpenFolders") ?? "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  });
  const rememberOpenFolders = (next: Record<string, boolean>) => {
    try { localStorage.setItem("vs.boringOpenFolders", JSON.stringify(next)); } catch {}
    return next;
  };
  const migrateOpenFolder = (from: string, to?: string) => setOpenFolders(current => {
    if (!Object.hasOwn(current, from)) return current;
    const next = { ...current };
    if (to) next[to] = next[from];
    delete next[from];
    return rememberOpenFolders(next);
  });

  const update = async (action: () => Promise<void>) => {
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      saving.current = false;
      setPending(false);
    }
  };
  const changeFolder = async (op: Parameters<typeof patchTeamsFolder>[0]) => {
    const result = await patchTeamsFolder(op);
    if (!result.ok) throw new Error(result.error || "Could not update project folders.");
  };
  const createFolder = () => { setError(""); setFolderDialog({}); };
  const lastFolderSignal = useRef(0);
  useEffect(() => {
    if (newFolderSignal && newFolderSignal !== lastFolderSignal.current) {
      lastFolderSignal.current = newFolderSignal;
      createFolder();
    }
  }, [newFolderSignal]);
  const renameFolder = (folder: FolderDef) => { setError(""); setFolderDialog({ folder }); };
  const newFolderFor = (moveIn: TeamDef) => { setError(""); setFolderDialog({ moveIn }); };
  const deleteFolder = (folder: FolderDef) => { setError(""); setFolderDialog({ folder, remove: true }); };
  const submitFolder = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (folderDialog?.remove && folderDialog.folder) {
      const { name } = folderDialog.folder;
      void update(async () => {
        await changeFolder({ op: "deleteFolder", name });
        migrateLastFolder(name);
        migrateOpenFolder(name);
        folderDialogRef.current?.close();
      });
      return;
    }
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    const { folder, moveIn, created } = folderDialog ?? {};
    if (!folderDialog || saving.current) return;
    if (!name) {
      setError("Enter a folder name.");
      event.currentTarget.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
      return;
    }
    setError("");
    if (name === folder?.name) {
      folderDialogRef.current?.close();
      return;
    }
    void update(async () => {
      if (folder) {
        await changeFolder({ op: "renameFolder", name: folder.name, newName: name });
        migrateLastFolder(folder.name, name);
        migrateOpenFolder(folder.name, name);
      } else if (created !== name) await changeFolder({ op: "createFolder", name });
      if (moveIn) {
        setFolderDialog({ moveIn, created: name }); // if the move fails, a second try must not make the folder again
        await changeFolder({ op: "setTeamFolder", teamId: moveIn.id, folder: name });
        setLastFolder(moveIn.id, null);
      }
      folderDialogRef.current?.close();
    });
  };
  const folderBox = folderDialog && createPortal(
    <FolderDialog dialogRef={folderDialogRef} saving={saving} pending={pending} error={error} onSubmit={submitFolder}
      title={folderDialog.remove ? `Delete the folder ${folderDialog.folder?.name}?` : folderDialog.folder ? "Rename folder" : "New folder"}
      submitLabel={folderDialog.remove ? "Delete folder" : folderDialog.folder ? "Rename" : "Create"}
      danger={Boolean(folderDialog.remove)}
      onClosed={() => { setFolderDialog(null); setError(""); }}>
      {folderDialog.remove && folderDialog.folder ? <FolderDeleteNote folder={folderDialog.folder} /> : <>
        <FolderNameField defaultValue={folderDialog.folder?.name} onChange={() => { if (error === "Enter a folder name.") setError(""); }} />
        {folderDialog.moveIn && <p>{folderDialog.moveIn.name} moves into it.</p>}
      </>}
    </FolderDialog>, document.body);
  const toggleProjectSleep = (team: TeamDef, folder?: FolderDef) => update(async () => {
    if (folder?.asleep) {
      await changeFolder({ op: "setTeamFolder", teamId: team.id, folder: null });
      setLastFolder(team.id, folder.name);
      return;
    }
    const asleep = folders.filter(f => f.asleep);
    let target = asleep.find(f => f.name === getLastFolder(team.id))?.name ?? asleep[0]?.name;
    if (!target) {
      target = SLEEP_FOLDER_NAME;
      for (let n = 2; folders.some(f => f.name === target); n++) target = `${SLEEP_FOLDER_NAME} ${n}`;
      await changeFolder({ op: "createFolder", name: target, asleep: true });
    }
    await changeFolder({ op: "setTeamFolder", teamId: team.id, folder: target });
    setLastFolder(team.id, null);
  });
  const dismiss = () => {
    restoreFocusReturn(removing?.returnTo);
    setRemoving(null);
    setError("");
  };
  const confirmRemove = (team: TeamDef) => update(async () => {
    const result = await saveTeams(current => current.filter(item => item.id !== team.id));
    if (!result.disk) {
      await refreshTeams();
      throw new Error("Could not remove the project from the registry.");
    }
    setLastFolder(team.id, null);
    setRemoving(null);
    document.getElementById("home-new-project")?.focus();
  });

  const [expandedLanes, setExpandedLanes] = useState<Record<string, boolean>>({});
  const card = (view: TeamView, folder?: FolderDef) => {
    const { team } = view;
    const cardView = cardViews.get(view) ?? view;
    const model = projectModel(cardView, now, folder?.asleep);
    const { conversations, projectErr, core, hubNeedsYou, deskErr } = model;
    const projectDecideCount = decideCountsByProject.get(team.id.toLowerCase()) ?? 0;
    const projectIncomplete = isProjectDecideIncomplete(countsIncomplete, incompleteProjects, team.id);
    const status = watch.find(project => project.projectId === team.id);
    const heldByDirection = Boolean(team.direction?.hold);
    const lanes = core.bugs.pin ? [...conversations, {
      laneId: "_bugs", name: core.bugs.label, err: core.bugs.err,
      needsYou: core.bugs.needsYou, running: core.bugs.pin.running,
      brainstormStatus: core.bugs.pin.brainstorm?.agent.status ?? "none",
      leadStatus: core.bugs.pin.lead?.agent.status ?? "none",
    }] : conversations;
    const deskRunning = [core.overlord.status, core.riffbot.status].filter(state => state === "running").length
      + core.deskWorkers.filter(worker => worker.agent.status === "running").length;
    const visibleLanes = hubNeedsYou || deskErr || deskRunning || !lanes.length ? [{
      laneId: "_desk", name: "Desk", err: deskErr, needsYou: hubNeedsYou, running: deskRunning,
      brainstormStatus: core.riffbot.status, leadStatus: core.overlord.status,
    }, ...lanes] : lanes;
    const lanePriority = (lane: (typeof visibleLanes)[number]) => lane.err || lane.needsYou ? 0 : lane.running ? 1 : 2;
    const sortedLanes = [...visibleLanes].sort((a, b) => lanePriority(a) - lanePriority(b));
    const laneLimit = sortedLanes.length === 6 ? 6 : 5;
    const moreLanes = sortedLanes.length - laneLimit;
    const expanded = Boolean(expandedLanes[team.id]);
    const sleepAction = folder?.asleep ? "Wake" : "Sleep";
    const isMain = view === main;
    const reorderable = !isMain && team.id !== UNASSIGNED.id;
    const group = folder?.name ?? "";
    if (mockLayout) {
      const tileColor = team.color || "#9b72e8";
      const tileInk = inkFor(tileColor);
      const isHeld = Boolean(status?.held) || heldByDirection;
      const projectStatus = statuses?.get(team.id);
      const featureRows = buildProjectFeatureRows({
        projectId: team.id,
        scheduler: projectStatus?.status ?? null,
        view,
        activeTryRows,
        pending: waitingOkRows,
        now,
      });
      const hasBuildingWork = featureRows.some(row => row.state === "building" || row.state === "checking");
      const statusLine = resolveProjectStatusLine({
        projectErr: Boolean(projectErr) && !onlyOldCrashes(view, now),
        isHeld,
        runningAgents: view.running,
        hasBuildingWork,
        decideCount: countsKnown ? projectDecideCount : 0,
        asleep: folder?.asleep,
        runnerKnown,
      });
      const moreFeatures = featureRows.length - HOME_FEATURES_VISIBLE;
      const visibleFeatures = expanded ? featureRows : featureRows.slice(0, HOME_FEATURES_VISIBLE);
      return (
        <article
          className="home-mock-project-card"
          key={team.id}
          data-testid={`home-project-${team.id}`}
          data-main={isMain || undefined}
          data-order-id={reorderable ? team.id : undefined}
          data-order-group={group}
          data-drop={drag?.over === team.id ? drag?.where : undefined}
        >
          <div className="home-mock-project-head">
            <button
              type="button"
              className="home-mock-tile"
              data-main={isMain || undefined}
              style={{ background: tileColor, color: tileInk }}
              aria-label={`Open ${team.name}`}
              onClick={() => onOpenProject(team.id)}
            >
              {railInitials(team.name)}
            </button>
            <div className="home-mock-project-head-copy">
              <div className="home-mock-project-title-row">
                <button type="button" className="home-mock-project-name" onClick={() => onOpenProject(team.id)}>
                  {team.name}
                </button>
                {isMain && <MainMarker />}
                <span className="home-mock-card-tools">
                  {reorderable && (
                    <span
                      className="home-drag-grip"
                      aria-hidden="true"
                      title="Drag to reorder (or use Move up and Move down in Actions)"
                      onPointerDown={event => {
                        if (event.button !== 0 || dragRef.current) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        updateDrag({ id: team.id, group, grip: event.currentTarget, pointer: event.pointerId, where: "before" });
                      }}
                      onPointerMove={moveDrag}
                      onPointerUp={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(true); }}
                      onPointerCancel={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}
                      onLostPointerCapture={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}
                    >
                      ⠿
                    </span>
                  )}
                  <button
                    type="button"
                    className="home-mock-icon-btn"
                    aria-label={`${team.name} actions`}
                    aria-haspopup="menu"
                    disabled={pending}
                    onClick={event => {
                      const trigger = event.currentTarget;
                      openContextMenu(event, [...teamCtxItems(view, { folders, onNewFolder: newFolderFor, onFolderResult }), {
                        label: "Remove project…", danger: true, separatorBefore: true,
                        run: () => { setError(""); setRemoving({ team, returnTo: captureFocusReturn(trigger) }); },
                      }]);
                    }}
                  >
                    ⋯
                  </button>
                </span>
              </div>
              <div className="home-mock-project-sub" data-state={statusLine.state}>
                <span>
                  {statusLine.lead}
                  {statusLine.needComma && countsKnown && statusLine.needCount > 0 ? "," : ""}
                </span>
                {!countsKnown ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="home-mock-need-btn"
                      data-testid={`home-needs-count-${team.id}`}
                      data-state="unknown"
                      aria-label={`Can't check what needs you in ${team.name}`}
                      onClick={onOpenAttention}
                    >
                      Count unavailable
                    </button>
                  </>
                ) : projectIncomplete ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      className="home-mock-need-btn"
                      data-testid={`home-needs-count-${team.id}`}
                      data-state={statusLine.needCount === 0 ? "unknown" : undefined}
                      aria-label={statusLine.needCount > 0 ? `${statusLine.needCount}+ need you in ${team.name}` : `Can't check what needs you in ${team.name}`}
                      onClick={onOpenAttention}
                    >
                      {statusLine.needCount > 0 ? `${statusLine.needCount}+ need you` : "—"}
                    </button>
                  </>
                ) : statusLine.needCount > 0 && (
                  <>
                    {!statusLine.needComma && <span aria-hidden="true">·</span>}
                    <button
                      type="button"
                      className="home-mock-need-btn"
                      data-testid={`home-needs-count-${team.id}`}
                      aria-label={`${statusLine.needCount} ${statusLine.needCount === 1 ? "needs" : "need"} you in ${team.name}`}
                      onClick={onOpenAttention}
                    >
                      {statusLine.needCount} {statusLine.needCount === 1 ? "needs" : "need"} you
                    </button>
                  </>
                )}
                {renderDirection(team)}
              </div>
            </div>
          </div>

          <span className="mock-rule home-mock-project-rule" aria-hidden="true" />

          {!projectStatus && team.id !== UNASSIGNED.id ? (
            <p className="home-mock-empty home-mock-no-features" role="status">Loading features…</p>
          ) : featureRows.length > 0 ? (
            <ul className="home-mock-lane-list" aria-label={`${team.name} features`}>
              {visibleFeatures.map(feature => (
                <li className="home-mock-lane-row" key={feature.key}>
                  {feature.state === "try it" && feature.href && feature.tryRow ? (
                    <a
                      className="home-mock-lane-btn"
                      href={feature.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => onRecordTry?.(feature.tryRow!, "openedAt")}
                      onAuxClick={event => { if (event.button === 1) onRecordTry?.(feature.tryRow!, "openedAt"); }}
                    >
                      <span className="home-mock-dot" data-tone={feature.dotTone} aria-hidden="true" />
                      <span className="home-mock-lane-name">{feature.name}</span>
                      <span className="home-mock-lane-state" data-status={feature.state}>{feature.state}</span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="home-mock-lane-btn"
                      onClick={() => {
                        if (feature.decideId) openDecideAt(feature.decideId);
                        else if (feature.state === "needs you" || feature.state === "needs your ok") onOpenAttention();
                        else {
                          onOpenProject(team.id);
                          if (feature.featureKey) openAgent(featureTabId(feature.featureKey));
                        }
                      }}
                    >
                      <span className="home-mock-dot" data-tone={feature.dotTone} aria-hidden="true" />
                      <span className="home-mock-lane-name">{feature.name}</span>
                      <span className="home-mock-lane-state" data-status={feature.state}>{feature.state}</span>
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="home-mock-empty home-mock-no-features">{projectStatus?.error && !projectStatus.status ? "Features could not load." : "Nothing in progress or planned."}</p>
          )}
          {projectStatus && moreFeatures > 0 && (
            <button
              type="button"
              className="mock-t home-mock-lane-more"
              aria-expanded={expanded}
              onClick={() => setExpandedLanes(current => ({ ...current, [team.id]: !expanded }))}
            >
              {expanded ? "Show fewer" : `${moreFeatures} more feature${moreFeatures === 1 ? "" : "s"}`}
            </button>
          )}
          <div className="home-mock-card-actions">
            <button
              type="button"
              className="mock-b2"
              aria-label={isMain ? `Open ${team.name} Buddy chat` : `Open ${team.name}`}
              onClick={() => isMain ? onOpenMain(view) : onOpenProject(team.id)}
            >
              Open
            </button>
            <button
              type="button"
              className="mock-t"
              disabled={pending}
              aria-label={`${sleepAction} ${team.name}`}
              onClick={() => void toggleProjectSleep(team, folder)}
            >
              {sleepAction}
            </button>
          </div>
        </article>
      );
    }
    return (
      <article className="home-column home-project-card" key={team.id} data-testid={`home-project-${team.id}`}
        data-main={isMain || undefined} data-order-id={reorderable ? team.id : undefined} data-order-group={group}
        data-drop={drag?.over === team.id ? drag?.where : undefined}>
        <div className="home-row-main">
          {reorderable && <span className="home-drag-grip" aria-hidden="true" title="Drag to reorder (or use Move up and Move down in Actions)"
            onPointerDown={event => {
              if (event.button !== 0 || dragRef.current) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              updateDrag({ id: team.id, group, grip: event.currentTarget, pointer: event.pointerId, where: "before" });
            }} onPointerMove={moveDrag}
            onPointerUp={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(true); }}
            onPointerCancel={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}
            onLostPointerCapture={event => { if (dragRef.current?.pointer === event.pointerId) finishDrag(false); }}>⠿</span>}
          <button type="button" className="home-row-link" onClick={() => onOpenProject(team.id)}>{team.name}</button>
          {isMain && <><MainMarker /><button type="button" className="home-action"
            aria-label={`Open ${team.name} Buddy chat`} onClick={() => onOpenMain(view)}>Open</button></>}
          <button type="button" className="home-action" aria-label={`${team.name} actions`} aria-haspopup="menu"
            disabled={pending} onClick={event => {
              const trigger = event.currentTarget;
              openContextMenu(event, [...teamCtxItems(view, { folders, onNewFolder: newFolderFor, onFolderResult }), {
                label: "Remove project…", danger: true, separatorBefore: true,
                run: () => { setError(""); setRemoving({ team, returnTo: captureFocusReturn(trigger) }); },
              }]);
            }}>⋯</button>
        </div>
        <div className="home-project-status">
          {renderDirection(team)}
          {runnerKnown && (cardView.running > 0 || status?.running) && <span className="home-badge" data-status="running">Running</span>}
          {status?.held && !heldByDirection && <span className="home-badge" data-status="held">Held</span>}
          {!countsKnown ? (
            <button type="button" className="home-badge home-attention"
              data-testid={`home-needs-count-${team.id}`}
              data-status="unknown" aria-label={`Can't check what needs you in ${team.name}`}
              onClick={onOpenAttention}>Count unavailable</button>
          ) : projectIncomplete ? (
            <button type="button" className="home-badge home-attention"
              data-testid={`home-needs-count-${team.id}`}
              data-status="unknown" aria-label={projectDecideCount > 0 ? `${projectDecideCount}+ need you in ${team.name}` : `Can't check what needs you in ${team.name}`}
              onClick={onOpenAttention}>{projectDecideCount > 0 ? `${projectDecideCount}+ need you` : "Count unavailable"}</button>
          ) : projectDecideCount > 0 && <button type="button" className="home-badge home-attention"
            data-testid={`home-needs-count-${team.id}`}
            data-status={projectErr ? "error" : "needs you"} aria-label={`${projectDecideCount} ${projectDecideCount === 1 ? "needs" : "need"} you in ${team.name}`}
            onClick={onOpenAttention}>{projectDecideCount} {projectDecideCount === 1 ? "needs" : "need"} you</button>}
        </div>
        {team.controller !== "one-chat" && (
          <>
            <ul className="home-list" aria-label={`${team.name} lanes`}>
              {(expanded ? sortedLanes : sortedLanes.slice(0, laneLimit)).map(lane => {
                const status = lane.err ? "Error" : lane.needsYou ? "Needs you" : !runnerKnown ? "Status unknown" : lane.running ? "Running"
                  : lane.brainstormStatus === "none" && lane.leadStatus === "none" ? "Ready to start" : "Idle";
                return <li className="home-row" key={lane.laneId}>
                  <button type="button" className="home-row-main home-lane-link" onClick={() => onOpenLane(view, lane.laneId, model)}>
                    <span>{lane.name}</span>
                    <span className="home-badge" data-status={status.toLowerCase()}>{status}</span>
                  </button>
                </li>;
              })}
            </ul>
            {moreLanes > 0 && <button type="button" className="home-action" aria-expanded={expanded}
              onClick={() => setExpandedLanes(current => ({ ...current, [team.id]: !expanded }))}>
              {expanded ? "▾ Show fewer" : `▸ ${moreLanes} more`}
            </button>}
          </>
        )}
        <button type="button" className="home-action home-sleep-action" disabled={pending}
          aria-label={`${sleepAction} ${team.name}`} onClick={() => void toggleProjectSleep(team, folder)}>{sleepAction}</button>
      </article>
    );
  };

  if (mockLayout) {
    return (
      <section aria-label="Projects" className="home-mock-projects-section">
        {error && !removing && !folderDialog && <p ref={errorRef} className="home-mock-error" role="alert">{error}</p>}
        {(main || allActive.length > 0) && (
          <div className="home-mock-projects-grid">
            {main && card(main, folders.find(folder => folder.name === main.team.folder))}
            {activeViews.map(view => card(view))}
          </div>
        )}
        {hiddenProjects > 0 && (
          <button type="button" className="mock-t home-mock-lane-more" aria-expanded={showAllProjects}
            onClick={() => setShowAllProjects(value => !value)}>
            {showAllProjects ? "▾ Show fewer" : `▸ +${hiddenProjects} more projects`}
          </button>
        )}
        {folderGroups.filter(({ folder, views: projects }) => !(folder.name === SLEEP_FOLDER_NAME && folder.asleep && projects.length === 0)).map(({ folder, views: projects, needsYou, err }) => {
          const groupIncomplete = isAnyProjectDecideIncomplete(countsIncomplete, incompleteProjects, projects.map((p) => p.team.id));
          return (
          <section key={folder.name} aria-label={folder.name} className="home-mock-folder">
            {folder.name !== SLEEP_FOLDER_NAME && (
              <div className="home-mock-folder-controls">
                <button type="button" className="mock-t" disabled={pending} aria-label={`${folder.name} folder actions`} aria-haspopup="menu"
                  onClick={event => openContextMenu(event, [
                    { label: "Rename folder…", run: () => renameFolder(folder) },
                    { label: "Delete folder…", danger: true, run: () => deleteFolder(folder) },
                  ])}>⋯</button>
                <button type="button" className="mock-t" disabled={pending}
                  aria-label={`${folder.asleep ? "Wake" : "Sleep"} folder ${folder.name}`}
                  onClick={() => void update(() => changeFolder({ op: "setFolderAsleep", name: folder.name, asleep: !folder.asleep }))}>
                  {folder.asleep ? "Wake folder" : "Sleep folder"}
                </button>
              </div>
            )}
            <details open={openFolders[folder.name] ?? !folder.asleep} onToggle={event => {
              const expanded = event.currentTarget.open;
              setOpenFolders(current => {
                if ((current[folder.name] ?? !folder.asleep) === expanded) return current;
                return rememberOpenFolders({ ...current, [folder.name]: expanded });
              });
            }}>
              <summary>
                {folder.name} <span className="home-mock-count-pill">{projects.length}</span>
                {folder.asleep && <span className="home-mock-count-pill">Asleep</span>}
                {needsYou > 0 ? <span className="home-mock-count-pill" data-status={err ? "error" : "needs you"}>{needsYou}{groupIncomplete ? "+" : ""} {needsYou === 1 && !groupIncomplete ? "needs" : "need"} you</span> : groupIncomplete && <span className="home-mock-count-pill" data-status="unknown">—</span>}
              </summary>
              {projects.length > 0 ? <div className="home-mock-projects-grid">{projects.map(view => card(view, folder))}</div>
                : <p className="home-mock-empty">No projects</p>}
            </details>
          </section>
          );
        })}
        {!main && allActive.length === 0 && folderGroups.length === 0 && <p className="home-mock-empty">No projects</p>}
        {folderBox}
        {removing && createPortal(
          <Modal title={`Remove ${removing.team.name}?`} onClose={pending ? () => {} : dismiss} footer={<>
            <button type="button" className="btn ghost small" disabled={pending} onClick={dismiss}>Cancel</button>
            <button type="button" className="btn bad small" disabled={pending}
              onClick={() => void confirmRemove(removing.team)}>{pending ? "Removing…" : "Remove project"}</button>
          </>}>
            <p>Removes the project from the shared registry. Agents and files are kept.</p>
            {error && <p role="alert">{error}</p>}
          </Modal>, document.body)}
      </section>
    );
  }

  return (
    <section aria-labelledby="home-projects" className="home-projects">
      <div className="home-header">
        <h2 id="home-projects">Projects</h2>
        <button type="button" className="home-action" disabled={pending} onClick={createFolder}>+ New folder</button>
        {onNewProject && <button type="button" id="home-new-project" className="home-action" aria-label="New project" onClick={onNewProject}><UtilityIcon kind="new-project" /><span>New project</span></button>}
      </div>
      {error && !removing && !folderDialog && <p className="home-message" role="alert">{error}</p>}
      {(main || allActive.length > 0) && <div className="home-columns">
        {main && card(main, folders.find(folder => folder.name === main.team.folder))}
        {activeViews.map(view => card(view))}
      </div>}
      {hiddenProjects > 0 && <button type="button" className="home-action" aria-expanded={showAllProjects}
        onClick={() => setShowAllProjects(value => !value)}>{showAllProjects ? "▾ Show fewer" : `▸ +${hiddenProjects} more projects`}</button>}
      {folderGroups.map(({ folder, views: projects, needsYou, err }) => {
        const groupIncomplete = isAnyProjectDecideIncomplete(countsIncomplete, incompleteProjects, projects.map((p) => p.team.id));
        return (
        <section key={folder.name} aria-label={folder.name} className="home-folder">
          {folder.name !== SLEEP_FOLDER_NAME && <div className="home-folder-controls">
            <button type="button" className="home-action" disabled={pending} aria-label={`${folder.name} folder actions`} aria-haspopup="menu"
              onClick={event => openContextMenu(event, [
                { label: "Rename folder…", run: () => renameFolder(folder) },
                { label: "Delete folder…", danger: true, run: () => deleteFolder(folder) },
              ])}>⋯</button>
            <button type="button" className="home-action home-folder-action" disabled={pending}
              aria-label={`${folder.asleep ? "Wake" : "Sleep"} folder ${folder.name}`} onClick={() => void update(() =>
                changeFolder({ op: "setFolderAsleep", name: folder.name, asleep: !folder.asleep }))}>{folder.asleep ? "Wake folder" : "Sleep folder"}</button>
          </div>}
          <details open={openFolders[folder.name] ?? !folder.asleep} onToggle={event => {
            const expanded = event.currentTarget.open;
            setOpenFolders(current => {
              if ((current[folder.name] ?? !folder.asleep) === expanded) return current;
              return rememberOpenFolders({ ...current, [folder.name]: expanded });
            });
          }}>
            <summary>{folder.name} <span className="home-badge">{projects.length}</span>
              {folder.asleep && <span className="home-badge">Asleep</span>}
              {needsYou > 0 ? <span className="home-badge" data-status={err ? "error" : "needs you"}>{needsYou}{groupIncomplete ? "+" : ""} {needsYou === 1 && !groupIncomplete ? "needs" : "need"} you</span> : groupIncomplete && <span className="home-badge" data-status="unknown">—</span>}
            </summary>
            {projects.length > 0 ? <div className="home-columns">{projects.map(view => card(view, folder))}</div>
              : <p className="home-message">No projects</p>}
          </details>
        </section>
        );
      })}
      {!main && allActive.length === 0 && folderGroups.length === 0 && <p className="home-message">No projects</p>}
      {folderBox}
      {removing && createPortal(
        <Modal title={`Remove ${removing.team.name}?`} onClose={pending ? () => {} : dismiss} footer={<>
          <button type="button" className="btn ghost small" disabled={pending} onClick={dismiss}>Cancel</button>
          <button type="button" className="btn bad small" disabled={pending}
            onClick={() => void confirmRemove(removing.team)}>{pending ? "Removing…" : "Remove project"}</button>
        </>}>
          <p>Removes the project from the shared registry. Agents and files are kept.</p>
          {error && <p role="alert">{error}</p>}
        </Modal>, document.body)}
    </section>
  );
}
