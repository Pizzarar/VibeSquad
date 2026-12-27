import { ChatFileDialogHost } from "./ChatFileActions";
import { dismissDroppedQueued, useDroppedQueued } from "./composerQueue";
import { isTrustedWindowMessage } from "./trustedMessage";
import { type HandoffDraft, type OpenSuccessor } from "./handoffDraft";
import { focusInboxCard, refreshInboxCards, useInboxCards } from "./IdeaInbox";
import { ApplyToPromiseSheet } from "./ApplyToPromiseSheet";
import { FIRST_RUN_DONE_KEY, FirstRunModal, fetchFirstRunStatus, type FirstRunStatus } from "./FirstRunModal";
import { clearSession, isAndroidUserAgent, isRemote } from "./remoteSession";
import { statusDot } from "./daemonOverlay";
import { type ComponentProps, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PaseoAgent } from "./agentTypes";
import type { ProviderQuotaView } from "./antigravity";
import { dismissStaleBuild, dismissUpdateBanner, isStaleBuildUnknown, loadUpdaterStatus, setLanExposureState, setLocalAccess, setServerConfigWarnings, setStaleBuild, staleBuildReasonLabel, triggerUpdateInstall, useDeviceRole, useLocalReadOnly, useStaleBuild, useStaleBuildDismissed, useConfigWarnings, useExposedIpsStore, useUpdaterStatus } from "./userName";
import { archiveAgent, detachAgent, getPaseoState, hasAnyArchived, retireAgent, spawnTeamAgent, updateAgent, upsertLocalAgent, usePaseo } from "./paseo";
import { dateBucketBounds, mergeArchivedMembers, useArchivedQuery } from "./archivedQuery";
import { defaultSpawnConfigFor } from "./antigravity";
import { getProfilesState } from "./profiles";
import { DEMO } from "./demoFlag";
import {
  AGENT_TYPE_LABEL,
  leadVariant,
  budgetFor,
  chainedLeads,
  findCrossTeamBrainstorm,
  handoffPairs,
  isBrainstormAgent,
  isLanBannerDismissed,
  isTopicBrainstorm,
  isUnsortedMember,
  lanIpSetKey,
  ordOf,
  successorDue,
  topicOfBrainstorm,
  usedTokens,
  getLeadThresholds,
  TEAMS,
  UNASSIGNED,
  assignAgentToLane,
  getTeams,
  hasServerTeamsSnapshot,
  isExampleTeams,
  refreshTeams,
  teamsErrorNow,
  teamsSettledNow,
  leadLadderFor,
  matchesSearch,
  resolve,
  isHiddenLane,
  shownLanesOf,
  sortMembers,
  useTeams,
  type HandoffPair,
  type Member,
  type TeamView,
} from "./teams";
import { getFolders, isHubLaneId, titleFor } from "./teams";
import { CrunchToggle } from "./CrunchToggle";
import { resolveCurrentSquad, setCurrentSquadId } from "./currentSquad";
import { filterAwakeViews } from "./boringFolders";
import { agentDisplayName } from "./identity";
import { AgentPanes } from "./AgentPanes";
import { hubOpenAgent } from "./ctxMenuLogic";
import { ConferenceLaunchContext } from "./ConferenceLaunchCard";
import { ConferenceRoom } from "./ConferenceRoom";
import { CommandPaletteHost, agentCtxItems, dateBucket, teamCtxItems, openContextMenu, openOverlay, parseUrlState, serializeUrlState, type DateBucket } from "./CommandPalette";
import { RunnerUsageHeaderChip } from "./RunnerSettingsSection";
import { MobileBar, useMobileTeamView } from "./MobileBar";
import { BORING_OPEN_AGENT_EVENT, BoringApp, boringAgentLanding } from "./BoringAde";
import { consumeOverviewBackPop, overviewBackInFlight, useOverviewBackTick } from "./overviewHistory";
import { DECISION_DESK_DEFAULT_LANDING, getBoringDecisionView, refreshDecisions, useBoringDecisionView, useDecisionKnown, useOpenDecisions } from "./BoringDecisionDesk";
import { deskLandingAtLoad, deskLandingGate, urlSyncAgent, urlSyncDecision, urlSyncScreen } from "./urlSync";
import { BlueprintHost } from "./BlueprintView";
import { blueprintBackInFlight, closeBlueprint, getBlueprintTarget, readBlueprintProject, takeBlueprintReplace, useBlueprintTarget } from "./blueprintNavigation";
import { DarkroomHost } from "./DarkroomView";
import { closeDarkroom, darkroomBackInFlight, getDarkroomTarget, takeDarkroomReplace, useDarkroomTarget } from "./darkroomNavigation";
import { readDarkroomProject } from "./darkroomLogic";
import { storybookProjectFromSearch } from "./storybook/studioGraphModel";
import { StorybookHost, closeStorybook, getStorybookTarget, probeStorybook, storybookBackInFlight, takeStorybookReplace, useStorybookTarget } from "./StorybookView";
import { PhoneCockpit, getPhoneHistoryTab, usePhoneShell, withPhoneTab } from "./PhoneCockpit";
import { navigateFromPhoneLayersToUrl, takePhoneLayerReplace, withoutPhoneLayers } from "./phoneBack";
import { isPhoneShell } from "./phoneCockpitLogic";
import { useSkinAttribute } from "./useSkin";
import { openPhoneUsage } from "./phoneUsageStore";
import { PhonePairSheet } from "./PhonePairSheet";
import { PhoneBugPill } from "./PhoneBugSheet";
import { TesterCockpit } from "./TesterCockpit";
import { FocusRail } from "./FocusRail";
import { openDecideAt } from "./decideLink";
import { nowTickValue, useNowTick } from "./useNowTick";
import { BoringInbox, type NeedsYouRow } from "./BoringInbox";
import { attentionItems, needsYouCount, needsYouTotal } from "./attentionItems";
import { perfEndPainted, perfStart } from "./perf";
import { activateNth, getPanes, openAgent, openAgentInTab, setFocus, subscribePanes, toggleFocus, useFocusMode, useHasTabs } from "./panes";
import {
  AgentActions,
  AgentRow,
  Ago,
  AlertPill,
  BrainstormCtxPill,
  ConfirmButton,
  DiagBadges,
  StatusDot,
  TreeCaret,
  TreeChildren,
  alertOrder,
  clickable,
  derived,
  sameList,
  sameMember,
  selectAgent,
  setTreeShowClosed,
  shortPath,
  usePaneClass,
  useTreeState,
  IdeaInbox,
  SidebarInboxBadge,
  openAndScrollToInbox,
} from "./ui";
import { AttentionBadge } from "./AttentionList";
import { SESSION_ONLY_DISMISS_NOTICE, subscribeAttentionStorageFailure } from "./attentionLocal";
import { SquadQueue } from "./SquadQueue";
import { SquadFloor } from "./SquadFloor";
import { SkyZones } from "./SkyZones";
import { HubPages } from "./HubPages";
import { fetchHubCwd, hubOverlordError, hubSpinUpError, overlordProfile, skyZoneIds, skyZonesFor, spinUpOverlord } from "./skyZonesLogic";
import { FullToggle, PinGrid, QuickBugsChip, QuickWorkflowsChip, SidebarPins, SquadsHome, setFullView, useFullView, type PinHandler } from "./PinGrid";
import { hubPinForSquad, pinsForSquad, type Pin } from "./pins";
import { popAction, urlAgentFor } from "./pinFocusLogic";
import { clearPinFocus, enterSquadsHome, exitSquadsHome, focusPin, getPinFocus, getPinsHome, getSquadsHome, laneMemberIdsOf, openPinMember, spinUpPin, useFocusDrawerOpen, usePinFocus, useSkyRequest, useBoringShownAgent, getBoringShownAgent, useBoringScreenKeys, getBoringScreenKeys, useBoringLandedGen, getBoringLandedGen, usePinsHome, useSquadsHome } from "./pinFocus";
import { useSkyTakeover } from "./useSkyTakeover";
import { TopBreadcrumb } from "./Breadcrumb";
import { HubBar } from "./HubBar";
import { BugButton } from "./BugButton";
import { PinFocusHeader, PinRail } from "./PinRail";
import { PIN_RAIL_SESSION_KEY, railCollapsed, SIDEBAR_SESSION_KEY, useNarrowViewport, useRailOverride } from "./railCollapse";
import { PinToast, showPinToast } from "./PinIdeas";
import { NewSquadModal } from "./NewSquadModal";
import { AddBuddyModal, Modal, NewAgentModal, ProfileImportModal, useProfiles } from "./TeamActions";
import { AgentTitleEdit, TeamNameEdit, useAttentionTitle, useRestorePrune } from "./QuickWinsUi";
import { PairDeviceModal } from "./PairDeviceModal";
import { DaemonStatusBanner, DiagnosticsModal, HelpModal, checkForUpdates, updateLabel, type UpdateCheck } from "./DiagnosticsModal";
import { BriefEditorHost } from "./BriefEditor";
import { TeamFeed } from "./TeamFeed";
import { HandoffModal } from "./HandoffModal";
import { Avatar, TeamEmblem, TokenMeter, providerSpec } from "./pixel";
import { playAlertChime } from "./notifications";
import { claimAlert } from "./paseoAttention";
import { SettingsHome, requestSettingsTarget } from "./SettingsHome";
import { alertEnabled, consumeVibeMigratedToast, getPrefs, getPref , getRestoreLastView, setPref, usePref } from "./prefs";
import { setCloseGuard } from "./drafts";
import { QuotaAlertBanner } from "./QuotaAlertBanner";
import { OPEN_USAGE_EVENT, takeColdUsageFocus } from "./usageHelpers";
import {
  applyUiScaleToDom,
  cycleUiScalePreset,
  getUiScale,
  handleUiScaleKeyDown,
  useChatScale,
  useUiScale,
  useUiScaleHud,
} from "./uiScale";
import { etDateTime } from "./etTime";

function takeWorkspaceReplace() {
  const darkroom = takeDarkroomReplace();
  const blueprint = takeBlueprintReplace();
  const phoneLayer = takePhoneLayerReplace();
  return takeStorybookReplace() || darkroom || blueprint || phoneLayer;
}

/** Preserve vsOverview when pushing between tabs inside the same project's overview (idea-3839). */
function overviewPushState(o: {
  boring: boolean;
  agent: string | null;
  slot: string | null;
  lane?: string | null;
  workspaceView: string | null | undefined;
  squadsHome?: boolean;
  team: string | null;
  currentTeam: string | null;
  currentAgent: string | null;
  currentView: string | null | undefined;
}): { vsOverview: true } | null {
  return o.boring
    && !o.agent && !o.slot && !o.lane && !o.workspaceView && !o.squadsHome
    && !o.currentAgent && !o.currentView
    && o.team === o.currentTeam
    && Boolean(history.state?.vsOverview)
    ? { vsOverview: true }
    : null;
}

const COLLAPSED_TEAMS_KEY = "vibesquad.collapsedTeams";
const DISMISSED_LAN_IPS_KEY = "vibesquad.dismissedLanIps";
const SIDEBAR_COLLAPSED_KEY = "vibesquad.sidebarCollapsed";
const SIDEBAR_WIDTH_KEY = "vibesquad.sidebarWidth";
const SIDEBAR_MIN_W = 180;
const SIDEBAR_MAX_W = 440;
const SIDEBAR_DEFAULT_W = 265;

function readCollapsedTeams(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_TEAMS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function readSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= SIDEBAR_MIN_W && raw <= SIDEBAR_MAX_W) {
      return Math.round(raw);
    }
  } catch {}
  return SIDEBAR_DEFAULT_W;
}

export async function startLaneBrainstorm(opts: {
  teamId: string;
  laneId: string;
  laneName: string;
  cwd: string;
  onPick: (id: string) => void;
  agents?: Map<string, PaseoAgent>;
}): Promise<string | null> {
  const { teamId, laneId, laneName, cwd, onPick } = opts;
  const existing = findCrossTeamBrainstorm(resolve(opts.agents ?? getPaseoState().agents), laneId, "");
  if (existing) {
    onPick(existing.agent.id);
    return existing.agent.id;
  }
  const res = await fetch("/__vibesquad/brainstorm-restart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      teamId,
      laneId,
      laneName,
      // No cwd: the server derives it from the lane (and refuses it over the remote relay).
      reason: "start-brainstorm",
    }),
  });
  const body = await res.json().catch(() => ({}));
  if ((!res.ok || body.ok === false) && !DEMO) {
    throw new Error(body.error ?? `Start brainstorm failed (${res.status})`);
  }
  if (body.reused && (body.existingAgentId || body.newAgentId)) {
    const reusedId = String(body.existingAgentId || body.newAgentId);
    // Show it: a reopened or just-spawned Buddy may not be in local state yet, so the pick would land on nothing.
    if (body.agent?.id === reusedId) upsertLocalAgent(body.agent as PaseoAgent);
    onPick(reusedId);
    return reusedId;
  }
  const newAgentId: string = body.newAgentId || `demo-bs-${laneId}-${Date.now().toString(36)}`;
  const title: string = body.title || titleFor("brainstorm", laneName, { laneId });
  const createdAgent: PaseoAgent =
    body.agent ??
    ({
      id: newAgentId,
      title,
      provider: body.spawnConfig?.provider ?? "",
      model: body.spawnConfig?.model ?? null,
      cwd: body.spawnConfig?.cwd ?? (cwd || `/projects/${teamId}`),
      status: "idle",
      updatedAt: new Date().toISOString(),
      lastUsage: { contextWindowUsedTokens: 0, inputTokens: 0 },
      labels: {
        team: teamId,
        lane: laneId,
        lead: laneId,
        role: "brainstorm",
      },
    } as unknown as PaseoAgent);
  upsertLocalAgent(createdAgent);
  if (newAgentId) onPick(newAgentId);
  return newAgentId;
}

// Fire a desktop notification (and the optional chime) when an agent newly needs you. Settings ›
// Notifications picks which events alert. On a phone or remote session without OS notification
// permission, show a tappable in-app toast instead (never doubling up when OS notifications are granted).
function openAlertAgent(teamId: string, agentId: string, onPhone: boolean) {
  closeBlueprint("replace");
  closeDarkroom("replace");
  closeStorybook("replace");
  if (onPhone) {
    const search = serializeUrlState({ team: teamId, agent: agentId }, location.search);
    history.pushState({ phoneWorkerPushed: true }, "", `${location.pathname}${search}${location.hash}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    return;
  }
  selectAgent(agentId);
}

function useAttentionAlerts(members: Member[], phoneShell: boolean) {
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    const prefs = getPrefs();
    let chime = false;
    const osGranted = "Notification" in window && Notification.permission === "granted";
    const inAppFallback = !osGranted && (phoneShell || isRemote());
    const raised: Array<{ title: string; reason: string; tone: NonNullable<Member["attention"]>["tone"]; teamId: string; agentId: string }> = [];
    for (const m of members) {
      const key = m.attention ? `${m.attention.tone}:${m.attention.reason}` : "";
      const prev = seen.current.get(m.agent.id);
      seen.current.set(m.agent.id, key);
      // prev === undefined means first load: don't spam for everything already waiting.
      if (!key || prev === undefined || prev === key || !alertEnabled(m.attention!.tone, prefs)) continue;
      if (!claimAlert(m.agent.id, m.attention!.tone)) continue; // the daemon event already alerted
      chime = true;
      const title = `${m.team.name}: ${agentDisplayName(m.agent, { isHubLaneId })}`;
      const reason = m.attention!.reason;
      if (osGranted) {
        new Notification(title, { body: reason, tag: m.agent.id });
      } else if (inAppFallback) {
        raised.push({ title, reason, tone: m.attention!.tone, teamId: m.team.id, agentId: m.agent.id });
      }
    }
    if (raised.length > 0) {
      const first = raised[0];
      const extra = raised.length > 1 ? ` (+${raised.length - 1} more)` : "";
      const toNeeds = raised.length > 1 || first.tone === "needs-you";
      showPinToast(`${first.title}${extra}`, {
        detail: first.reason,
        durationMs: 6000,
        action: {
          label: toNeeds ? "Open Needs you" : "Open chat",
          onClick: () => {
            if (toNeeds) openTopNeedsYou();
            else openAlertAgent(first.teamId, first.agentId, phoneShell);
          },
        },
      });
    }
    if (chime && prefs["notify.sound"]) playAlertChime();
  }, [members, phoneShell]);
}

const quotaTone = (pct?: number) => (pct === undefined ? "" : pct >= 85 ? "hot" : pct >= 60 ? "warn" : "ok");

type PickTeamAgent = (teamId: string, agentId: string) => void;

const SidebarTeam = memo(function SidebarTeam({
  view: v,
  active,
  expanded,
  onTeamHeaderClick,
  onToggleExpand,
  onTeam,
  onAgent,
  onQuickStart,
}: {
  view: TeamView;
  active: boolean;
  expanded: boolean;
  onTeamHeaderClick: (id: string) => void;
  onToggleExpand: (id: string) => void;
  onTeam: (id: string) => void;
  onAgent: PickTeamAgent;
  onQuickStart: PinHandler;
}) {
  const pick = useCallback((id: string) => onAgent(v.team.id, id), [onAgent, v.team.id]);
  const onPin = useCallback(
    (pin: Pin) => void Promise.resolve(onQuickStart(pin)).catch((e) => alert(`Could not start ${pin.lane.name}: ${e}`)),
    [onQuickStart],
  );
  // Spine parity: the collapsed badge is needsYouCount at the shared tick (stalled included, finished excluded), the same number the
  // BoringInbox heading sums. Worst state colours it: any error -> err, otherwise attn. Expanded squads show their own lane badges instead.
  const now = useNowTick();
  const needs = needsYouCount(v.members, now);
  const needsTone = attentionItems(v.members, now).some((i) => i.kind === "error") ? "err" : "attn";
  return (
    <div className={`team ${active ? "active" : ""} ${expanded ? "expanded" : "collapsed"}`} data-testid={`sidebar-team-${v.team.id}`}>
      <div className="team-head-line">
        <button
          className="team-head"
          aria-expanded={expanded}
          onClick={() => onTeamHeaderClick(v.team.id)}
          data-testid={`team-head-${v.team.id}`}
        >
          <span
            className="team-chevron"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(v.team.id);
            }}
            title={expanded ? `Collapse ${v.team.name}` : `Expand ${v.team.name}`}
          >
            {expanded ? "▾" : "▸"}
          </span>
          <TeamEmblem name={v.team.name} color={v.team.color} size={18} />
          <span className="team-name"><TeamNameEdit team={v.team} /></span>
          {v.running > 0 && <span className="badge">{v.running}▶</span>}
        </button>
        {!expanded && needs > 0 && (
          <AttentionBadge view={v} onOpen={pick} hubQueueInstead count={needs} className={`badge alert team-needs ${needsTone}`} testId={`team-needs-${v.team.id}`} />
        )}
        {v.team.id !== UNASSIGNED.id && <BugButton view={v} onOpen={onPin} />}
        {v.team.id !== UNASSIGNED.id && (
          <button
            className="tchip"
            style={{ alignSelf: "center" }}
            aria-label={`${v.team.name} menu`}
            title="Team actions"
            data-testid={`team-menu-${v.team.id}`}
            onClick={(e) => openContextMenu(e, teamCtxItems(v))}
          >
            ⋯
          </button>
        )}
      </div>
      {expanded && v.team.id !== UNASSIGNED.id && <SidebarPins view={v} onPin={onPin} onOpenAgent={pick} />}
    </div>
  );
});

const Sidebar = memo(function Sidebar(props: {
  views: TeamView[];
  teamId: string;
  conn: string;
  connTitle: string;
  collapsedTeams: Set<string>;
  onTeamHeaderClick: (id: string) => void;
  onToggleTeamExpand: (id: string) => void;
  onToggleAllTeams: () => void;
  sidebarCollapsed: boolean;
  onToggleSidebarCollapse: () => void;
  onStartResize: (e: React.MouseEvent) => void;
  onTeam: (id: string) => void;
  onAgent: PickTeamAgent;
  onNeedsYouRow: (row: NeedsYouRow) => void;
  onQuickStart: PinHandler;
  onNewSquad: () => void;
  onPairDevice?: () => void;
  onAbout?: () => void;
  onHelp?: () => void;
  onDiagnostics?: () => void;
  onSettings: () => void;
  usage: ProviderQuotaView[];
  lanExposed?: boolean;
  lanIps?: string[];
}) {
  const { providers } = useProfiles();
  const signals = providers.filter((p) => !p.disabled && (p.status === "active" || p.status === "trial"))
    .map((p) => {
      const { color, symbol } = providerSpec(p.id, p.label);
      return { ...p, color, symbol };
    });
  const uiScale = useUiScale();
  const uiScalePct = Math.round(uiScale * 100);
  const views = props.views;
  const now = useNowTick();
  const allCollapsed = views.length > 0 && views.every((v) => props.collapsedTeams.has(v.team.id));
  const staleBuild = useStaleBuild();
  const [signalsOpen, setSignalsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem("vs.sidebarSignalsOpen") === "1";
    } catch {
      return false;
    }
  });
  const toggleSignals = () => {
    setSignalsOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("vs.sidebarSignalsOpen", next ? "1" : "0");
      } catch {}
      return next;
    });
  };
  return (
    <nav className={`sidebar ${props.sidebarCollapsed ? "collapsed" : ""}`} data-testid="sidebar">
      <div className="brand">
        <img src="/vibesquad-mark-dark.png" width={22} height={22} alt="" className="brand-mark brand-mark-dark" />
        <img src="/vibesquad-mark-light.png" width={22} height={22} alt="" className="brand-mark brand-mark-light" />
        <div className="brand-text">
          <span>VIBESQUAD</span>
          <span className="brand-sub">VIBE OS // 199X</span>
        </div>
        <span className={`conn ${props.conn}`} title={props.connTitle} />
        {props.lanExposed && (
          <span className="lan-status-dot badge warn" data-testid="lan-status-dot" title={`Exposed on LAN: ${(props.lanIps ?? []).join(", ")}`}>LAN</span>
        )}
        <button
          type="button"
          className="btn ghost small sidebar-collapse-btn"
          onClick={props.onToggleSidebarCollapse}
          title={props.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar to 56px rail"}
          aria-expanded={!props.sidebarCollapsed}
          data-testid="sidebar-collapse-toggle"
        >
          {props.sidebarCollapsed ? "»" : "«"}
        </button>
      </div>
      {!props.sidebarCollapsed && (
        <div className="sidebar-needs-spine" data-testid="sidebar-needs-spine">
          <BoringInbox views={views} onOpen={props.onNeedsYouRow} now={now} sidebarMenu />
        </div>
      )}
      <SidebarInboxBadge
        onSelect={() => {
          if (props.teamId) props.onTeam(props.teamId);
          openAndScrollToInbox();
        }}
      />
      <div className="sidebar-teams-header">
        <span className="sidebar-teams-label">SQUADS</span>
        <button
          type="button"
          className="btn ghost small sidebar-collapse-all-btn"
          onClick={props.onToggleAllTeams}
          data-testid="sidebar-collapse-all"
          title={allCollapsed ? "Expand all squads" : "Collapse all squads"}
        >
          {allCollapsed ? "Expand all" : "Collapse all"}
        </button>
      </div>
      <div className="sidebar-scroll" data-testid="sidebar-scroll">
        {views.map((v) => (
          <SidebarTeam
            key={v.team.id}
            view={v}
            active={v.team.id === props.teamId}
            expanded={!props.collapsedTeams.has(v.team.id)}
            onTeamHeaderClick={props.onTeamHeaderClick}
            onToggleExpand={props.onToggleTeamExpand}
            onTeam={props.onTeam}
            onAgent={props.onAgent}
            onQuickStart={props.onQuickStart}
          />
        ))}
        <button
          type="button"
          className="btn ghost small sidebar-new-squad-btn"
          data-testid="sidebar-new-squad-btn"
          title="Add a new squad (project folder)"
          onClick={props.onNewSquad}
        >
          {props.sidebarCollapsed ? "+" : "+ New squad"}
        </button>
      </div>
      <div className="sidebar-dock" data-testid="sidebar-dock">
        <button
          type="button"
          className="sidebar-signals-toggle"
          data-testid="sidebar-signals-toggle"
          onClick={toggleSignals}
          title="Toggle provider quota signals"
        >
          <span>PROVIDER SIGNALS {signalsOpen ? "▾" : "▸"}</span>
          <span className="sidebar-signals-dots">
            {signals.map(({ id, color, symbol }) => <span key={id} data-provider={id} style={{ color }}>{symbol}</span>)}
          </span>
        </button>
        {signalsOpen && (
          <div className="sidebar-legend">
            <div className="legend-title">PROVIDER SIGNALS</div>
            <div className="legend-row">
              {signals.map(({ id, color, symbol, label, status }) => (
                <span key={id} data-provider={id} data-testid={`provider-signal-${id}`} style={{ color }}>
                  {symbol} {label}{status === "trial" && <small> trial</small>}
                </span>
              ))}
            </div>
            {props.usage.map((u) => {
              const prov = providerSpec(u.provider);
              return (
                <div
                  key={`${u.provider}-${u.account ?? ""}`}
                  className={`quota-pill ${quotaTone(u.usedPct)}`}
                  title={[u.account, u.resetAt && `resets ${etDateTime(u.resetAt)}`, u.staleModelListWarning && "model list may be stale"].filter(Boolean).join(" · ")}
                >
                  <span style={{ color: prov.color }}>{prov.symbol} {prov.name}</span>
                  <span>{u.usedPct !== undefined ? `${Math.round(u.usedPct)}% used` : u.remainingLabel}</span>
                  <span className="quota-bar"><i style={{ width: `${u.usedPct ?? 0}%` }} /></span>
                </div>
              );
            })}
          </div>
        )}
        <div className="sidebar-footer-row">
          <div className="sidebar-footer-left">
            <button
              type="button"
              className={`btn ghost small ui-scale-sidebar-btn ${uiScalePct !== 100 ? "on" : ""}`}
              onClick={() => cycleUiScalePreset(true)}
              title="Cycle UI scale preset (Ctrl+= / Ctrl+- / Ctrl+0)"
              data-testid="sidebar-ui-scale-btn"
            >
              🔍 {uiScalePct}%
            </button>
            {isRemote() ? (
              <button
                type="button"
                className="btn ghost small sidebar-icon-btn"
                data-testid="sidebar-unpair-btn"
                onClick={() => {
                  clearSession();
                  location.reload();
                }}
                title="Unpair Device — forget the saved pairing and password on this browser"
                aria-label="Unpair Device"
              >
                🔌
              </button>
            ) : (
              <button
                type="button"
                className="btn ghost small sidebar-icon-btn"
                onClick={props.onPairDevice}
                title="Pair a phone or PC over LAN / Meshnet / Remote Relay"
                aria-label="Pair Device"
              >
                📱
              </button>
            )}
          </div>
          <div className="sidebar-footer-right">
            <button
              type="button"
              className="btn ghost small sidebar-icon-btn"
              data-testid="open-help-btn"
              onClick={props.onHelp}
              title="Help & Docs"
              aria-label="Help & Docs"
            >
              ❓
            </button>
            <button
              type="button"
              className="btn ghost small sidebar-icon-btn"
              data-testid="about-licenses-btn"
              onClick={props.onAbout}
              title="About VibeSquad & Third-Party Licenses"
              aria-label="About & Licenses"
            >
              ℹ
            </button>
            <button
              type="button"
              className="btn ghost small sidebar-icon-btn"
              data-testid="open-diagnostics-btn"
              onClick={props.onDiagnostics}
              title={isStaleBuildUnknown(staleBuild) ? `Diagnostics & Logs (build freshness unknown)` : staleBuild ? `Diagnostics & Logs (build ${staleBuild.behind} commit(s) behind)` : "Diagnostics & Logs"}
              aria-label="Diagnostics & Logs"
            >
              🩺
              {staleBuild && !isStaleBuildUnknown(staleBuild) && !isRemote() && <span className="sidebar-stale-dot" />}
            </button>
            <button
              type="button"
              className="btn ghost small sidebar-icon-btn sidebar-cog-btn"
              data-testid="sidebar-settings-btn"
              onClick={props.onSettings}
              title="Settings: app, chat, notifications, teams, runner, profiles"
              aria-label="Settings"
            >
              ⚙
            </button>
          </div>
        </div>
      </div>
      <div
        className="sidebar-resizer"
        data-testid="sidebar-resizer"
        onMouseDown={props.onStartResize}
        title="Drag to resize sidebar width"
      />
    </nav>
  );
});

const Section = memo(function Section({
  title,
  members,
  onPick,
  collapsed,
  archive,
}: {
  title: string;
  members: Member[];
  onPick: (id: string) => void;
  collapsed?: boolean;
  archive?: boolean;
}) {
  const [open, setOpen] = useState(!collapsed);
  if (!members.length) return null;
  return (
    <div className="section">
      <button className="section-head" onClick={() => setOpen(!open)}>
        <span className="section-chevron">{open ? "▾" : "▸"}</span> {title} <span className="muted">({members.length})</span>
      </button>
      {open &&
        sortMembers(members).map((m) => (
          <div key={m.agent.id} className="tree-root">
            <AgentRow m={m} onPick={onPick} archive={archive} caret />
            <TreeChildren parentId={m.agent.id} onPick={onPick} />
          </div>
        ))}
    </div>
  );
}, (p, n) => p.title === n.title && p.collapsed === n.collapsed && p.archive === n.archive && p.onPick === n.onPick && sameList(p.members, n.members));

type CardProps = { label: string; m: Member | null; onPick: (id: string) => void; onSuccessor?: (m: Member) => void };

const Card = memo(function Card({ label, m, onPick, onSuccessor }: CardProps) {
  const paneCls = usePaneClass(m?.agent.id ?? "");
  if (!m) return <div className="card empty">{label}: none</div>;
  const a = m.agent;
  const prov = providerSpec(a.provider);
  const isBs = m.kind === "brainstorm" || isBrainstormAgent(a);
  const isLead = m.kind === "lead";
  const hasNeedsYou = !!(m.attention && m.attention.tone !== "finished");
  const slotCls = isBs
    ? "card-primary-talk"
    : isLead
      ? `card-secondary-lead ${hasNeedsYou ? "card-lead-needs-you" : ""}`
      : "";
  return (
    <div
      className={`card ${paneCls} card-${m.agentType} ${slotCls}`}
      {...clickable(() => onPick(a.id))}
      onContextMenu={(ev) =>
        openContextMenu(
          ev,
          agentCtxItems(a, {
            open: () => onPick(a.id),
            split: () => openAgentInTab(a.id, "right"),
            archive: () => void archiveAgent(a.id),
          }),
        )
      }
    >
      <Avatar id={a.id} provider={a.provider} agentType={m.agentType} variant={leadVariant(m)} size={56} />
      <div className="card-body">
        <div className="card-top-row">
          <span className="card-label">{m.agentType === "brainstorm" ? (!isTopicBrainstorm(a) && isHubLaneId(m.laneId ?? undefined) ? "RIFFBOT" : "BRAINSTORM") : m.agentType === "lead" && isHubLaneId(m.laneId ?? undefined) ? "OVERLORD" : AGENT_TYPE_LABEL[m.agentType]}</span>
          <span className="card-top-right">
            <AgentActions agent={a} />
            <span className="prov-pill" style={{ color: prov.color, borderColor: prov.color }}>
              {prov.symbol} {prov.name}
            </span>
          </span>
        </div>
        <div className="card-title">
          <StatusDot agent={a} /> {agentDisplayName(a, { isHubLaneId })} <TreeCaret id={a.id} />
        </div>
        <div className="muted small">
          {isBs && (
            <b className="talk-here" data-testid="talk-here-badge">
              TALK HERE ·{" "}
            </b>
          )}
          {isLead && (
            <span className="runs-the-work" data-testid="runs-the-work-badge">
              RUNS THE WORK ·{" "}
            </span>
          )}
          {a.model} · {shortPath(a.cwd)} · <Ago iso={a.updatedAt} /> ago
        </div>
        {isBs ? (
          <BrainstormCtxPill agent={a} team={m.team} />
        ) : (
          <TokenMeter
            used={usedTokens(m)}
            budget={budgetFor(m)}
            ladder={isLead ? leadLadderFor(m.team) : undefined}
          />
        )}
        {m.attention && (
          <div className="card-alert">
            <AlertPill m={m} onOpen={onPick} named={false} />
            <span className="muted small">{m.attention.reason}</span>
          </div>
        )}
        <DiagBadges m={m} />
        {onSuccessor && successorDue(m) && (
          <button
            className={`btn successor ${usedTokens(m) >= getLeadThresholds(m.team).autoHandoffTokens ? "hot" : "warn"}`}
            onClick={(e) => {
              e.stopPropagation();
              onSuccessor(m);
            }}
          >
            SPAWN SUCCESSOR (ord{ordOf(a) + 1})
          </button>
        )}
      </div>
    </div>
  );
}, (p, n) => p.label === n.label && sameMember(p.m, n.m) && p.onPick === n.onPick && p.onSuccessor === n.onSuccessor);

function EmptyBrainstormCard({
  teamId,
  laneId,
  laneName,
  cwd,
  onPick,
}: {
  teamId: string;
  laneId: string;
  laneName: string;
  cwd: string;
  onPick: (id: string) => void;
}) {
  const [starting, setStarting] = useState(false);
  const handleStart = async () => {
    if (starting) return;
    setStarting(true);
    try {
      await startLaneBrainstorm({ teamId, laneId, laneName, cwd, onPick });
    } catch (err) {
      alert(`Start brainstorm failed: ${err}`);
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className="card card-brainstorm-empty card-primary-talk" data-testid={`brainstorm-empty-card-${laneId}`}>
      <Avatar id={`bs-empty-${teamId}-${laneId}`} provider="" agentType="brainstorm" size={56} />
      <div className="card-body">
        <div className="card-top-row">
          <span className="card-label">{isHubLaneId(laneId) ? "RIFFBOT" : "BRAINSTORM"}</span>
          <b className="talk-here" data-testid="talk-here-badge">
            TALK HERE
          </b>
        </div>
        <div className="card-title">{titleFor("brainstorm", laneName, { laneId })}</div>
        <div className="muted small">
          <b className="talk-here">TALK HERE · </b>
          Seeded from <code>docs/brainstorm/{laneId}.md</code>
        </div>
        <button
          type="button"
          className="btn ok start-brainstorm-btn"
          disabled={starting}
          data-testid={`start-brainstorm-${laneId}`}
          onClick={() => void handleStart()}
        >
          {starting ? "Starting Brainstorm…" : "+ Start Brainstorm"}
        </button>
      </div>
    </div>
  );
}

function ArchRow({ m }: { m: Member }) {
  const paneCls = usePaneClass(m.agent.id);
  return (
    <div className={`arch-row ${paneCls}`}>
      <Avatar id={m.agent.id} provider={m.agent.provider} agentType={m.agentType} variant={leadVariant(m)} size={32} />
      <span className="row-name">{agentDisplayName(m.agent, { isHubLaneId }) || m.agent.id.slice(0, 8)}</span>
      <span className="role-tag">{AGENT_TYPE_LABEL[m.agentType]}</span>
      <span className={`status-pill ${m.agent.status}`}>{m.agent.status}</span>
      <span className="muted small">archived <Ago iso={m.agent.archivedAt} /> ago</span>
    </div>
  );
}

function ArchivedSection({ members, total, loading, hasMore, onLoadMore }: { members: Member[]; total?: number; loading?: boolean; hasMore?: boolean; onLoadMore?: () => void }) {
  const countLabel = hasMore && typeof total === "number" ? `${members.length} of ${total}` : `${members.length}`;
  return (
    <section className="lane archived-lane">
      <h2>Archived ({countLabel})</h2>
      {loading && members.length === 0 && <div className="muted small" role="status" data-testid="archived-loading">Loading archived agents…</div>}
      {!loading && members.length === 0 && <div className="muted small">Nothing archived for this team.</div>}
      {[...members]
        .sort((a, b) => Date.parse(b.agent.archivedAt ?? "") - Date.parse(a.agent.archivedAt ?? ""))
        .map((m) => (
          <ArchRow key={m.agent.id} m={m} />
        ))}
      {hasMore && onLoadMore && (
        <button type="button" className="btn ghost small" data-testid="archived-load-more" disabled={loading} onClick={onLoadMore}>
          {loading ? "Loading…" : `Load more archived (${members.length} of ${total ?? "?"})`}
        </button>
      )}
    </section>
  );
}

type Handoff = { chained: Member[]; pairs: (HandoffPair & { laneName: string })[] };

function handoffOf(view: TeamView): Handoff {
  const laneName = (id: string | null) => view.lanes.find((l) => l.lane.id === id)?.lane.name ?? "—";
  return { chained: chainedLeads(view.members), pairs: handoffPairs(view.members).map((p) => ({ ...p, laneName: laneName(p.laneId) })) };
}

type PairRow = Handoff["pairs"][number];
const samePair = (x: PairRow, y: PairRow) =>
  sameMember(x.oldLead, y.oldLead) && sameMember(x.lead, y.lead) && x.liveWorkers === y.liveWorkers && x.laneName === y.laneName;

const parentOf = (m: Member) => String((m.agent.labels as Record<string, string>)["paseo.parent-agent-id"]);

const ChainedRow = memo(
  function ChainedRow({ m }: { m: Member }) {
    return (
      <div className="handoff-row warn">
        <span className="warn-badge">⚠ CHAINED</span>
        <span className="row-name">{agentDisplayName(m.agent, { isHubLaneId })}</span>
        <span className="muted small">still parented to {parentOf(m).slice(0, 8)}</span>
        <ConfirmButton
          label="Fix chain (detach)"
          armedLabel="Tap to detach"
          busyLabel="Detaching…"
          tone="warn"
          onConfirm={async () => {
            await detachAgent(m.agent.id);
            await updateAgent(m.agent.id, { labels: { ...(m.agent.labels as Record<string, string>), "paseo.parent-agent-id": "" } });
          }}
        />
      </div>
    );
  },
  (p, n) => sameMember(p.m, n.m),
);

const HandoffPairRow = memo(
  function HandoffPairRow({ p }: { p: PairRow }) {
    const rawOld = agentDisplayName(p.oldLead.agent, { isHubLaneId });
    const strippedOld = rawOld.toLowerCase().startsWith("(old)") ? rawOld.slice(5).trim() : rawOld;
    return (
      <div className="handoff-row">
        <span className="lane-tag">{p.laneName}</span>
        <span className="row-name">
          <span className="muted">(old)</span> {strippedOld}{" "}
          <span className="arrow">→</span>{" "}
          {p.lead ? <b className="cur-lead">★ {agentDisplayName(p.lead.agent, { isHubLaneId })}</b> : <span className="muted">no current lead</span>}
        </span>
        <span className={`badge ${p.liveWorkers ? "alert" : ""}`} title="workers still attached to the old lead">
          {p.liveWorkers} attached
        </span>
        <ConfirmButton
          label="Archive old lead"
          armedLabel="Tap to archive"
          busyLabel="Archiving…"
          tone="warn"
          onConfirm={async () => void (await archiveAgent(p.oldLead.agent.id))}
        />
      </div>
    );
  },
  (a, b) => samePair(a.p, b.p),
);

function HandoffPanel({ handoff }: { handoff: Handoff }) {
  const { chained, pairs } = handoff;
  if (!chained.length && !pairs.length) return null;
  return (
    <section className="handoff-panel">
      <h2>LEAD HANDOFF &amp; CHAIN</h2>
      {chained.map((m) => (
        <ChainedRow key={m.agent.id} m={m} />
      ))}
      {pairs.map((p) => (
        <HandoffPairRow key={p.oldLead.agent.id} p={p} />
      ))}
    </section>
  );
}

type Folders = [cwd: string, n: number][];
const LiveFolders = memo(
  function LiveFolders({ worktrees }: { worktrees: Folders }) {
    if (!worktrees.length) return null;
    return (
      <section className="lane">
        <h2>Live folders</h2>
        {worktrees.map(([cwd, n]) => (
          <div key={cwd} className="wt" title={cwd}>
            <TeamEmblem name={shortPath(cwd)} color="#64748b" size={14} /> <code>{shortPath(cwd)}</code>{" "}
            <span className="muted small">{cwd}</span> <span className="badge">{n}</span>
          </div>
        ))}
      </section>
    );
  },
  (p, n) => p.worktrees.length === n.worktrees.length && p.worktrees.every(([c, k], i) => c === n.worktrees[i][0] && k === n.worktrees[i][1]),
);

function UnassignedTray({
  members,
  onPick,
}: {
  members: Member[];
  onPick: (id: string) => void;
}) {
  const allLanes = useMemo(
    () =>
      TEAMS.flatMap((team) =>
        shownLanesOf(team).map((lane) => ({
          teamId: team.id,
          teamName: team.name,
          laneId: lane.id,
          laneName: lane.name,
        })),
      ),
    [],
  );
  const defaultLaneId = allLanes[0]?.laneId ?? "vibesquad";
  const [selectedByAgent, setSelectedByAgent] = useState<Record<string, string>>({});
  const [assigningId, setAssigningId] = useState<string | null>(null);

  if (!members.length) return null;

  const handleAssign = async (agent: PaseoAgent) => {
    const laneId = selectedByAgent[agent.id] || defaultLaneId;
    if (!laneId) return;
    setAssigningId(agent.id);
    try {
      await assignAgentToLane(agent, laneId, updateAgent);
    } catch (err) {
      alert(`Failed to assign lane: ${err}`);
    } finally {
      setAssigningId(null);
    }
  };

  return (
    <section className="lane unassigned-tray" data-testid="unassigned-tray">
      <h2>UNASSIGNED TRAY · ORPHAN AGENTS ({members.length})</h2>
      <div className="muted small" style={{ marginBottom: 8 }}>
        Agents whose labels and working folder did not match any registered team in <code>teams.json</code>. Assign each to a team with one click:
      </div>
      {members.map((m) => {
        const a = m.agent;
        const labels = (a.labels ?? {}) as Record<string, string>;
        const labelPairs = Object.entries(labels)
          .filter(([, v]) => v !== undefined && v !== "")
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        const selectedLane = selectedByAgent[a.id] || defaultLaneId;
        return (
          <div
            key={a.id}
            className="handoff-row warn unassigned-row"
            data-testid={`unassigned-agent-${a.id}`}
          >
            <StatusDot agent={a} />
            <span className="row-name" {...clickable(() => onPick(a.id))}>
              <b>{a.title || a.id}</b> <code className="muted small">({a.id.slice(0, 8)})</code>
            </span>
            <span className="muted small">
              cwd: <code>{a.cwd || "(none)"}</code> · labels: <code>{labelPairs || "(none)"}</code>
            </span>
            <select
              className="lane-select"
              data-testid={`assign-lane-select-${a.id}`}
              value={selectedLane}
              onChange={(e) =>
                setSelectedByAgent((prev) => ({
                  ...prev,
                  [a.id]: e.target.value,
                }))
              }
            >
              {allLanes.map((item) => (
                <option key={item.laneId} value={item.laneId}>
                  {item.teamName} · {item.laneName}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn ok"
              disabled={assigningId === a.id}
              data-testid={`assign-lane-btn-${a.id}`}
              onClick={() => void handleAssign(a)}
            >
              {assigningId === a.id ? "Assigning…" : "Assign to team"}
            </button>
          </div>
        );
      })}
    </section>
  );
}

function SquadUnsortedGroup({ view, onPick }: { view: TeamView; onPick: (id: string) => void }) {
  const unsorted = view.unsorted ?? [];
  const [selectedLanes, setSelectedLanes] = useState<Record<string, string>>(() => {
    const defaults: Record<string, string> = {};
    for (const m of unsorted) {
      defaults[m.agent.id] = view.team.lanes[0]?.id ?? "";
    }
    return defaults;
  });
  const [assigningId, setAssigningId] = useState<string | null>(null);
  if (!unsorted.length) return null;
  const allLanes = [
    ...shownLanesOf(view.team).map((l) => ({ teamId: view.team.id, laneId: l.id, label: `${view.team.name} / ${l.name}` })),
    ...TEAMS.filter((t) => t.id !== view.team.id).flatMap((t) =>
      shownLanesOf(t).map((l) => ({ teamId: t.id, laneId: l.id, label: `${t.name} / ${l.name}` })),
    ),
  ];
  const adopt = async (a: PaseoAgent) => {
    const laneId = selectedLanes[a.id] ?? allLanes[0]?.laneId ?? "";
    if (!laneId) return;
    setAssigningId(a.id);
    try {
      await assignAgentToLane(a, laneId, updateAgent);
    } catch (err) {
      alert(`Failed to assign lane: ${err}`);
    } finally {
      setAssigningId(null);
    }
  };
  return (
    <section data-testid="squad-unsorted-group" className="squad-unsorted-group">
      <h3>{`UNSORTED IN ${view.team.name.toUpperCase()} (${unsorted.length})`}</h3>
      {unsorted.map((m) => {
        const a = m.agent;
        return (
          <div key={a.id} data-testid={`unsorted-agent-${a.id}`} className="unsorted-agent-row">
            <button type="button" className="btn ghost small" onClick={() => onPick(a.id)}>
              {agentDisplayName(a, { isHubLaneId }) || a.id.slice(0, 8)}
            </button>
            <span className="muted small">{a.cwd}</span>
            <select
              data-testid={`adopt-lane-select-${a.id}`}
              value={selectedLanes[a.id] ?? ""}
              onChange={(e) => setSelectedLanes((prev) => ({ ...prev, [a.id]: e.target.value }))}
            >
              {allLanes.map((opt) => (
                <option key={opt.laneId} value={opt.laneId}>{opt.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="btn ok small"
              data-testid={`adopt-agent-btn-${a.id}`}
              disabled={assigningId === a.id}
              onClick={() => void adopt(a)}
            >
              {assigningId === a.id ? "Adopting…" : "Adopt into lane…"}
            </button>
          </div>
        );
      })}
    </section>
  );
}

const TeamPage = memo(function TeamPage(props: {
  view: TeamView;
  unassignedMembers: Member[];
  onPick: (id: string) => void;
  query: string;
  showOld: boolean;
  archivedMembers: Member[] | null;
  archivedMeta?: { total: number; loading: boolean; hasMore: boolean; onLoadMore: () => void };
  onAddBuddy: () => void;
  onNewAgent: () => void;
  onSettings: () => void;
  onSuccessor: (m: Member) => void;
  onQuickStart: PinHandler;
}) {
  const { view, unassignedMembers, onPick, query, showOld, archivedMembers } = props;
  const full = useFullView();
  const decisionsKnown = useDecisionKnown();
  const openDecisions = useOpenDecisions();
  const awakeIds = new Set(filterAwakeViews(derived().views, getFolders()).map((v) => v.team.id.toLowerCase()));
  const portfolioDecisions = openDecisions.filter((d) => awakeIds.has(d.squad.toLowerCase())).length;
  const teamDecisions = openDecisions.filter((d) => d.squad.toLowerCase() === view.team.id.toLowerCase()).length;
  const hubNeedCount = decisionsKnown ? Math.max(view.needsYou, portfolioDecisions) : null;
  const teamNeedCount = decisionsKnown ? Math.max(view.needsYou, teamDecisions) : null;
  const [showDoneAlerts, setShowDoneAlerts] = useState(false);
  const alerts = view.members.filter((m) => m.attention && m.attention.tone !== "finished" && m.kind !== "old-lead").sort(alertOrder);
  const doneAlerts = view.members.filter((m) => m.attention?.tone === "finished" && m.kind !== "old-lead").sort(alertOrder);
  const worktrees = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of view.members) if (m.agent.status !== "closed") map.set(m.agent.cwd, (map.get(m.agent.cwd) ?? 0) + 1);
    return [...map.entries()].sort((a, b) => b[1] - a[1]) as Folders;
  }, [view]);
  const hit = (m: Member | null) => (m && matchesSearch(m, query) ? m : null);
  const handoff = useMemo(() => handoffOf(view), [view]);

  // Default squad page: one tile per pinned Team. FULL brings back the plumbing view below.
  if (!full) {
    const teamCount = view.lanes.filter((l) => l.lane.id !== "_other" && l.lane.state !== "done" && l.lane.state !== "removed" && !isHiddenLane(view.team, l.lane)).length;
    return (
      <div className="team-body">
        <header className="team-header">
          <h1>
            <TeamEmblem name={view.team.name} color={view.team.color} size={32} />
            <TeamNameEdit team={view.team} />
            {view.team.id !== UNASSIGNED.id && (
              <>
                <QuickBugsChip view={view} onOpen={props.onQuickStart} />
                <QuickWorkflowsChip view={view} onOpen={props.onQuickStart} />
              </>
            )}
            <span className="h1-stats">
              {teamCount} TEAMS · <span className={(hubNeedCount ?? 0) > 0 ? "stat-alert" : ""}>{hubNeedCount ?? "—"} NEED YOU</span>
            </span>
          </h1>
          <div className="team-actions">
            <button className="btn ok" data-testid="add-buddy-btn" onClick={props.onAddBuddy} title="Add a Team with its own Brainstorm">
              + TEAM
            </button>
            <button className="btn ghost" onClick={props.onSettings}>
              ⚙ SETTINGS
            </button>
            <FullToggle />
          </div>
        </header>
        <PinGrid
          view={view}
          onOpenAgent={(id) => {
            const pin = pinsForSquad(view, { includeHidden: true }).pinned.find((p) => p.brainstorm?.agent.id === id);
            if (pin) void props.onQuickStart(pin);
            else onPick(id);
          }}
          onQuickStart={props.onQuickStart}
        />
        <SquadUnsortedGroup view={view} onPick={onPick} />
        <IdeaInbox team={view.team} view={view} onOpenLane={props.onQuickStart} />
      </div>
    );
  }

  return (
    <div className="team-body">
      <header className="team-header">
        <h1>
          <TeamEmblem name={view.team.name} color={view.team.color} size={32} />
          <TeamNameEdit team={view.team} />
          {view.team.id !== UNASSIGNED.id && (
            <>
              <QuickBugsChip view={view} onOpen={props.onQuickStart} />
              <QuickWorkflowsChip view={view} onOpen={props.onQuickStart} />
            </>
          )}
          <span className="h1-stats">
            <span className="stat-cyan">{view.running} WORKING</span> ·{" "}
            <span className={(teamNeedCount ?? 0) > 0 ? "stat-alert" : ""}>{teamNeedCount ?? "—"} NEED YOU</span> · {view.members.length} AGENTS
          </span>
        </h1>
        <div className="team-actions">
          <RunnerUsageHeaderChip onOpenSettings={props.onSettings} />
          <button className="btn ok" data-testid="add-buddy-btn" onClick={props.onAddBuddy}>
            + TEAM
          </button>
          <button className="btn ok" onClick={props.onNewAgent}>
            + NEW AGENT
          </button>
          <button className="btn ghost" onClick={props.onSettings}>
            ⚙ SETTINGS
          </button>
          <FullToggle />
        </div>
      </header>

      {(alerts.length > 0 || doneAlerts.length > 0) && (
        <div className="header-alerts">
          {alerts.map((m) => (
            <AlertPill key={m.agent.id} m={m} onOpen={onPick} />
          ))}
          {doneAlerts.length > 0 && (
            <button
              type="button"
              className="tchip"
              aria-expanded={showDoneAlerts}
              data-testid="team-completed-toggle"
              onClick={() => setShowDoneAlerts((v) => !v)}
            >
              {showDoneAlerts ? "▾" : "▸"} Completed ({doneAlerts.length})
            </button>
          )}
          {showDoneAlerts && doneAlerts.map((m) => <AlertPill key={m.agent.id} m={m} onOpen={onPick} />)}
        </div>
      )}
      <HandoffPanel handoff={handoff} />
      <UnassignedTray members={unassignedMembers} onPick={onPick} />
      <IdeaInbox team={view.team} view={view} onOpenLane={props.onQuickStart} />
      <TeamFeed team={view.team} />
      <SquadUnsortedGroup view={view} onPick={onPick} />

      {view.lanes.map(({ lane, lead, duplicateLeads, brainstorm, duplicateBrainstorms, topicBrainstorms, members }) => {
        const dupes = [...duplicateLeads, ...duplicateBrainstorms];
        const rest = members.filter((m) => m !== lead && m !== brainstorm && !dupes.includes(m) && !(topicBrainstorms ?? []).includes(m) && matchesSearch(m, query));
        const live = rest.filter((m) => m.kind !== "old-lead");
        const shownBs = query ? hit(brainstorm) : brainstorm;
        const shownLead = query ? hit(lead) : lead;
        return (
          <section key={lane.id} className="lane">
            <h2>{lane.name}</h2>
            {dupes.length > 0 && (
              <div className="dup-warning" role="alert">
                <b>⚠ DUPLICATE LIVE LEAD/BRAINSTORM · RETIRE ONE</b>
                {[lead, ...duplicateLeads, brainstorm, ...duplicateBrainstorms]
                  .filter((m): m is Member => !!m && (m === lead ? duplicateLeads.length > 0 : m === brainstorm ? duplicateBrainstorms.length > 0 : true))
                  .map((m) => (
                    <div key={m.agent.id} className="dup-row">
                      <span className="muted small">{m.kind}</span> {agentDisplayName(m.agent, { isHubLaneId })}{" "}
                      <ConfirmButton label={`Retire (${agentDisplayName(m.agent, { isHubLaneId })})`} armedLabel="Tap again to retire" busyLabel="Retiring…" tone="warn" onConfirm={() => retireAgent(m.agent, lane.name)} />
                    </div>
                  ))}
              </div>
            )}
            {lane.id !== "_other" && (
              <>
                {/* DESIGN T1-4: Brainstorm ("TALK HERE") in the top/primary slot; Lead ("RUNS THE WORK") in the secondary slot */}
                <div className="cards">
                  {shownBs ? (
                    <Card label="Brainstorm" m={shownBs} onPick={onPick} />
                  ) : !brainstorm ? (
                    <EmptyBrainstormCard
                      teamId={view.team.id}
                      laneId={lane.id}
                      laneName={lane.name}
                      cwd={lead?.agent.cwd || view.team.paths?.[0] || ""}
                      onPick={onPick}
                    />
                  ) : (
                    <Card label="Brainstorm" m={null} onPick={onPick} />
                  )}
                  <Card label="★ Lead" m={shownLead} onPick={onPick} onSuccessor={props.onSuccessor} />
                  {(topicBrainstorms ?? []).map((tb) => (
                    <Card key={tb.agent.id} label={`Topic Buddy · ${topicOfBrainstorm(tb.agent) || "topic"}`} m={tb} onPick={onPick} />
                  ))}
                </div>
                {[brainstorm, lead].map(
                  (m) =>
                    m && (
                      <div key={m.agent.id} className="card-tree">
                        <TreeChildren parentId={m.agent.id} onPick={onPick} />
                      </div>
                    ),
                )}
              </>
            )}
            <Section
              title="Needs you"
              members={live.filter((m) => m.attention && m.attention.tone !== "finished")}
              onPick={onPick}
            />
            <Section
              title="Working"
              members={live.filter((m) => !(m.attention && m.attention.tone !== "finished") && m.agent.status === "running")}
              onPick={onPick}
            />
            <Section
              title="Idle"
              members={live.filter(
                (m) => !(m.attention && m.attention.tone !== "finished") && m.agent.status !== "running" && m.agent.status !== "closed",
              )}
              onPick={onPick}
              collapsed
              archive
            />
            <Section title="Closed" collapsed members={live.filter((m) => m.agent.status === "closed")} onPick={onPick} archive />
            {showOld && (
              <Section title="Retired leads" collapsed members={rest.filter((m) => m.kind === "old-lead")} onPick={onPick} archive />
            )}
          </section>
        );
      })}
      {archivedMembers && <ArchivedSection members={archivedMembers} {...props.archivedMeta} />}
      <LiveFolders worktrees={worktrees} />
    </div>
  );
});

function ShowClosedChip() {
  const { showClosed } = useTreeState();
  return (
    <button
      className={`tchip ${showClosed ? "on" : ""}`}
      title="Show closed agents in the nested agent tree"
      onClick={() => setTreeShowClosed(!showClosed)}
    >
      Show closed
    </button>
  );
}

const Toolbar = memo(function Toolbar(props: {
  screen: "teams";
  onScreen: (s: "teams") => void;
  query: string;
  onQuery: (q: string) => void;
  showOld: boolean;
  onShowOld: (v: boolean) => void;
  showArchived: boolean;
  onShowArchived: (v: boolean) => void;
  dateGroup: DateBucket | "all";
  onDateGroup: (v: DateBucket | "all") => void;
  squadsHome: boolean;
  squadId: string;
  squadName: string;
  onSelectSquad: (id: string) => void;
}) {
  const uiScale = useUiScale();
  const uiScalePct = Math.round(uiScale * 100);
  const full = useFullView();
  useTeams();
  return (
    <div className="toolbar">
      <div className="seg">
        <button
          className={props.screen === "teams" ? "on" : ""}
          onClick={() => {
            setFullView(false);
            setFocus(false);
            if (props.screen !== "teams") props.onScreen("teams");
            enterSquadsHome();
          }}
        >
          SQUADS
        </button>
      </div>
      {props.screen === "teams" && (
        <TopBreadcrumb squadsHome={props.squadsHome} squadId={props.squadId} squadName={props.squadName} laneName={null} onSelectSquad={props.onSelectSquad} />
      )}
      {/* Agent search and plumbing chips only filter the FULL view. */}
      {props.screen === "teams" && full && (
        <>
          <input
            className="search"
            value={props.query}
            placeholder="Search title, id, model, label key=val…"
            onChange={(e) => props.onQuery(e.target.value)}
          />
          <button className={`tchip ${props.showOld ? "on" : ""}`} onClick={() => props.onShowOld(!props.showOld)}>
            Old leads
          </button>
          <button className={`tchip ${props.showArchived ? "on" : ""}`} onClick={() => props.onShowArchived(!props.showArchived)}>
            Archived
          </button>
          <ShowClosedChip />
        </>
      )}
      {props.screen === "teams" && (
        <select
          className="tchip"
          data-testid="roster-date-group-toggle"
          title="Find an agent by last-active day across all squads (enable Archived to include closed ones)"
          value={props.dateGroup}
          onChange={(e) => props.onDateGroup(e.target.value as DateBucket | "all")}
        >
          <option value="all">By squad</option>
          <option value="today">Today</option>
          <option value="yesterday">Yesterday</option>
          <option value="older">Older</option>
        </select>
      )}
      <CrunchToggle key={props.squadId} teamId={props.squadId} variant="psycho" />
      <button
        className="tchip"
        data-testid="toolbar-vibe-toggle"
        title="Switch to Normal mode"
        onClick={() => setPref("app.vibe", "boring")}
      >
        Normal mode
      </button>
      <button className="tchip" data-testid="global-transcript-search-btn" title="Search all transcripts" onClick={() => openOverlay("search")}>
        🔍
      </button>
      <button className="tchip" data-testid="shortcut-help-btn" title="Keyboard shortcuts (?)" onClick={() => openOverlay("shortcuts")}>
        ?
      </button>
      <button
        className={`tchip ui-scale-indicator ${uiScalePct !== 100 ? "on" : ""}`}
        onClick={() => cycleUiScalePreset(true)}
        title="Cycle UI scale (Ctrl+= / Ctrl+- / Ctrl+0)"
        data-testid="ui-scale-indicator"
      >
        {uiScalePct}%
      </button>
    </div>
  );
});

const useSheet = () => useSyncExternalStore(subscribePanes, () => getPanes().sheet);
const useSplit = () => useSyncExternalStore(subscribePanes, () => getPanes().split);

// Fixed keys: Ctrl+= / Ctrl+- / Ctrl+0 UI scale, Ctrl+1..9 tabs of the active pane. Esc stays the composer's.
// Rebindable ones (palette, Ctrl+. focus, Ctrl+J top NEEDS YOU, ...) go through the keymap in CommandPalette.tsx.
function onShortcut(e: KeyboardEvent) {
  if (handleUiScaleKeyDown(e)) return;
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (/^[1-9]$/.test(e.key)) activateNth(Number(e.key) - 1);
  else return;
  e.preventDefault();
}

function openTopNeedsYou() {
  closeBlueprint("replace");
  closeDarkroom("replace");
  closeStorybook("replace"); // a Storybook takeover must not swallow the jump
  openDecideAt();
}

const LICENSES_FALLBACK =
  "Agent orchestration originally built on Paseo by getpaseo — Apache-2.0, Copyright (c) 2025-present Mohamed Boudra. Full third-party license list unavailable offline.";

/** Reads the local server's access role and LAN addresses. */
function useServerHealth() {
  const exposedIps = useExposedIpsStore();
  const [ownerConfirmed, setOwnerConfirmed] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/__vibesquad/health")
      .then((r) => r.json())
      .then((h) => {
        if (alive && Array.isArray(h?.exposedIps)) {
          setLanExposureState(Boolean(h.lanEnabled), h.exposedIps.map(String));
        }
        if (alive && Array.isArray(h?.configWarnings)) {
          setServerConfigWarnings(h.configWarnings);
        }
        if (alive) setStaleBuild(h?.stale);
        if (alive) {
          setLocalAccess(h?.localAccess, h);
          setOwnerConfirmed(h?.localAccess === "owner" && (h?.role === undefined || h?.role === null || h?.role === "owner"));
        }
        // E6b: a scoped bug-tester device learns its role/allowedTeams/deviceName from /api/auth/status too.
        if (alive && (h?.localAccess === "bug-tester" || h?.role === "bug-tester") && !Array.isArray(h?.allowedTeams)) {
          return fetch("/api/auth/status")
            .then((r) => r.json())
            .then((s) => {
              if (alive) setLocalAccess(s?.localAccess ?? "bug-tester", s);
            });
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  return { exposedIps, ownerConfirmed };
}

function AboutLicensesModal({ onClose, onChecklist }: { onClose: () => void; onChecklist: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const updaterStatus = useUpdaterStatus();
  const [upd, setUpd] = useState<UpdateCheck["state"]>("idle");
  useEffect(() => {
    void loadUpdaterStatus();
    let alive = true;
    fetch("/THIRD-PARTY-LICENSES.txt")
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => alive && setText(t))
      .catch(() => alive && setText(LICENSES_FALLBACK));
    return () => {
      alive = false;
    };
  }, []);
  return (
    <Modal title="About VibeSquad & Third-Party Licenses" onClose={onClose} wide>
      <div data-testid="about-licenses-modal">
        <p data-testid="about-version-channel">
          <b>VibeSquad v{updaterStatus.currentVersion}</b> · Channel: <code>{updaterStatus.channel}</code>
        </p>
        <p>
          <button
            className="btn ghost small"
            data-testid="about-check-updates-btn"
            disabled={upd === "checking"}
            onClick={() => {
              setUpd("checking");
              void checkForUpdates().then((ok) => setUpd(ok ? "ok" : "error"));
            }}
          >
            {updateLabel(upd, updaterStatus.currentVersion)}
          </button>
        </p>
        <p>Agent orchestration originally built on Paseo by getpaseo (Apache-2.0).</p>
        <p>Licensed under the MIT License.</p>
        <p>
          <button className="btn ghost small" data-testid="about-setup-checklist-btn" onClick={onChecklist}>
            Setup Checklist
          </button>
        </p>
        <pre style={{ maxHeight: "50vh", overflow: "auto", whiteSpace: "pre-wrap", fontSize: 11 }}>{text ?? "Loading…"}</pre>
      </div>
    </Modal>
  );
}

function refreshPaletteObjects() {
  void refreshInboxCards();
  void refreshDecisions();
}

function DeskPalette(props: Omit<ComponentProps<typeof CommandPaletteHost>, "cards" | "decisions" | "onOpen">) {
  const cards = useInboxCards();
  const decisions = useOpenDecisions();
  return <CommandPaletteHost {...props} cards={cards} decisions={decisions} onOpen={refreshPaletteObjects} />;
}

export function App() {
  const { conn, runnerConn, archivedAgents, workspaces, providerUsage, agents, rosterLoaded } = usePaseo();
  const dot = statusDot({ runnerConn });
  const teamsVersion = useTeams();
  const { members, views } = derived();
  const full = useFullView();
  // The Unassigned tray is plumbing: only FULL lists it in the sidebar or lets it be the selected squad.
  const sidebarViews = useMemo(() => (full ? views : views.filter((v) => v.team.id !== UNASSIGNED.id)), [full, views]);
  const focus = useFocusMode();
  const hasTabs = useHasTabs();
  const sheet = useSheet();
  const split = useSplit();
  const mobileTeamView = useMobileTeamView();
  useSkinAttribute(); // before usePhoneShell, so html[data-skin] is right before a resize swaps the layout
  const phoneShell = usePhoneShell();
  const [vibe] = usePref("app.vibe");
  useEffect(() => {
    if (consumeVibeMigratedToast()) showPinToast("Normal is now the default. Psycho lives in Settings › About › Legacy: Psycho mode.");
  }, []);
  useEffect(
    () =>
      subscribeAttentionStorageFailure((kind) => {
        if (kind === "hide") showPinToast(SESSION_ONLY_DISMISS_NOTICE, { durationMs: 6000 });
      }),
    [],
  );
  const uiScale = useUiScale();
  const uiScaleHud = useUiScaleHud();
  const chatScale = useChatScale();
  const [modal, setModal] = useState<"new-agent" | "add-buddy" | "settings" | "pair-device" | "about" | "help" | "diagnostics" | "first-run" | "new-squad" | null>(null);
  const [firstRunStatus, setFirstRunStatus] = useState<FirstRunStatus | null>(null);
  const { exposedIps, ownerConfirmed } = useServerHealth();
  const [dismissedLanKey, setDismissedLanKey] = useState<string>(() => localStorage.getItem(DISMISSED_LAN_IPS_KEY) ?? "");
  useEffect(() => {
    if (exposedIps.length === 0 && dismissedLanKey !== "") {
      setDismissedLanKey("");
      localStorage.removeItem(DISMISSED_LAN_IPS_KEY);
    }
  }, [exposedIps, dismissedLanKey]);
  const updaterStatus = useUpdaterStatus();
  const configWarnings = useConfigWarnings();
  const staleBuild = useStaleBuild();
  const staleBuildDismissed = useStaleBuildDismissed();
  const droppedQueued = useDroppedQueued();
  const localReadOnly = useLocalReadOnly();
  const deviceRole = useDeviceRole();
  useEffect(() => {
    void loadUpdaterStatus();
    const id = setInterval(() => void loadUpdaterStatus(), 60_000);
    return () => clearInterval(id);
  }, []);
  const [successor, setSuccessor] = useState<{ id: string; profileName?: string; draft?: HandoffDraft } | null>(null);
  const [teamId, setTeamId] = useState(() => parseUrlState(location.search).team ?? (getRestoreLastView() ? localStorage.getItem("vs.team") : null) ?? views[0]?.team.id ?? "efi");
  const [requestedTeam, setRequestedTeam] = useState<string | null>(() => parseUrlState(location.search).team);
  const [dismissedMissingTeam, setDismissedMissingTeam] = useState<string | null>(null);
  const { needsSetup: profilesNeedSetup, setupDismissed: profilesSetupDismissed } = useProfiles();
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(() => readCollapsedTeams());
  const [sidebarPref, setSidebarPref] = useState<boolean>(() => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1");
  const narrow = useNarrowViewport();
  const [sidebarOverride, setSidebarOverride] = useRailOverride(SIDEBAR_SESSION_KEY);
  const [pinRailOverride, setPinRailOverride] = useRailOverride(PIN_RAIL_SESSION_KEY);
  const sidebarCollapsed = railCollapsed(narrow, sidebarOverride, sidebarPref);
  const pinRailCollapsed = railCollapsed(narrow, pinRailOverride, false);
  // Narrow windows keep the choice for the session only; the saved preference stays what the wide layout uses.
  const setSidebarCollapsed = useCallback(
    (c: boolean) => {
      if (narrow) setSidebarOverride(c);
      else setSidebarPref(c);
    },
    [narrow, setSidebarOverride],
  );
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readSidebarWidth());
  const [screen, setScreen] = useState<"teams">("teams");
  const sbTarget = useStorybookTarget();
  const storybookOpen = sbTarget != null;
  const darkroomTarget = useDarkroomTarget();
  const blueprintTarget = useBlueprintTarget();
  const [query, setQuery] = useState("");
  const [showOld, setShowOld] = useState(true);
  const [showArchived, setShowArchived] = useState(false);
  const [dateGroup, setDateGroup] = useState<DateBucket | "all">("all");
  const archivedMembers = useMemo(() => resolve(archivedAgents), [archivedAgents, teamsVersion]);
  useAttentionAlerts(members, phoneShell);
  // Settings › App › "Confirm before closing while agents run": the beforeunload hook in drafts.ts asks this.
  const membersRef = useRef(members);
  membersRef.current = members;
  useEffect(() => {
    setCloseGuard(() => !DEMO && getPref("app.confirmClose") && membersRef.current.some((m) => m.agent.status === "running"));
    return () => setCloseGuard(null);
  }, []);
  useAttentionTitle(filterAwakeViews(views, getFolders())); // B11b: asleep projects stay out of the tab-title badge
  useRestorePrune(agents, rosterLoaded);
  useEffect(() => {
    perfEndPainted("switch-team", teamId, `agents=${agents.size}`);
  }, [teamId, agents.size]);

  // Lead flag (leadFlagTokens) compact-first + fallback nudge: server/token-watch.mjs owns it (it must also message the lead). The browser used to pre-set
  // handoff-flagged here, which made the coordinator think the nudge had gone out.

  const emptyWorkspace = hasServerTeamsSnapshot() && (getTeams().length === 0 || isExampleTeams()) && rosterLoaded
    && agents.size === 0;
  useEffect(() => {
    if (DEMO || isRemote() || !ownerConfirmed || deviceRole !== "owner" || !emptyWorkspace || localStorage.getItem(FIRST_RUN_DONE_KEY)) return;
    let current = true;
    void hasAnyArchived()
      .catch(() => false)
      .then((anyArchived) => {
        if (!current || anyArchived || localStorage.getItem(FIRST_RUN_DONE_KEY)) return;
        return fetchFirstRunStatus();
      })
      .then((status) => {
        if (!current || !status || localStorage.getItem(FIRST_RUN_DONE_KEY)) return;
        const roster = getPaseoState();
        if ((getTeams().length > 0 && !isExampleTeams()) || roster.agents.size || roster.archivedAgents.size) return;
        setFirstRunStatus(status);
        setModal((open) => open ?? "first-run");
      });
    return () => { current = false; };
  }, [deviceRole, emptyWorkspace, ownerConfirmed]);

  useEffect(() => {
    applyUiScaleToDom(uiScale);
  }, [uiScale, chatScale]);

  useEffect(() => {
    localStorage.setItem("vs.team", teamId);
  }, [teamId]);

  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_TEAMS_KEY, JSON.stringify([...collapsedTeams]));
    } catch {}
  }, [collapsedTeams]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, sidebarPref ? "1" : "0");
    } catch {}
  }, [sidebarPref]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);

  useEffect(() => {
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);

  // usa-48: "open Usage" (banner button + ?focus=usage cold start). Normal: BoringApp switches to its usage mode itself;
  // Psycho: land on Squads Home (from any view) and scroll to the dashboard. No reload.
  useEffect(() => {
    const onOpenUsage = () => {
      if (getPref("app.vibe") === "boring" || isPhoneShell(isAndroidUserAgent(), window.innerWidth)) return; // phone: PhoneUsageView opens itself
      enterSquadsHome();
      setTimeout(() => document.querySelector('[data-testid="squads-dashboard"]')?.scrollIntoView?.({ behavior: "smooth", block: "start" }), 400);
    };
    window.addEventListener(OPEN_USAGE_EVENT, onOpenUsage);
    return () => window.removeEventListener(OPEN_USAGE_EVENT, onOpenUsage);
  }, []);

  // B1: App owns the pop alone. onPop sets popActive; while it is set every URL-sync write is replace-if-differs (never a pushState()).
  // A pop ends only on the first capture-phase pointerdown / keydown (or a vs:select-agent notification click, via stopPop), or is
  // retargeted by a newer pop; reaching the popped URL never ends it. Nothing depends on BoringApp being mounted (Storybook, phone, Psycho).
  // U2 (UX R33 m2): the page load is the first landing on an entry, like a pop: it starts active (armed below), so canonicalizing a pasted
  // or bookmarked URL (key order, ?tab=bogus, ?team=gone) replaces the loaded entry instead of pushing a second one behind a dead Back.
  const popActive = useRef(true);
  const popDisarm = useRef<(() => void) | null>(null);
  // D4 r2/r3 (UX R37 m3, R38 m1): a load with no ?team= / ?agent= (bare, or ?view=decisions) lands on the Decision Desk, so the first-project
  // fallback must not write ?team= for the frame before BoringApp switches mode. Cleared once the Desk lands, on the first input, or by any
  // pop (deskLandingGate), so it can never block a later navigation or a popped entry's canonicalization.
  const deskLandingPending = useRef(deskLandingAtLoad(parseUrlState(location.search), DECISION_DESK_DEFAULT_LANDING));
  const stopPop = useCallback(() => { popActive.current = false; popDisarm.current?.(); popDisarm.current = null; }, []);
  /** Arm the pop: the first user input (capture-phase pointerdown / keydown) ends it. A second arm drops the previous listeners. */
  const armPop = useCallback(() => {
    popActive.current = true;
    popDisarm.current?.();
    const end = stopPop;
    window.addEventListener("pointerdown", end, { capture: true, once: true });
    window.addEventListener("keydown", end, { capture: true, once: true });
    popDisarm.current = () => { window.removeEventListener("pointerdown", end, true); window.removeEventListener("keydown", end, true); };
  }, []);

  // Deep-link handling on startup (?agent=<id>&focus=needs-you) + service worker notificationclick messages.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const linkedAgent = params.get("agent");
    const linkedFocus = params.get("focus");
    if (linkedAgent) {
      openAgent(linkedAgent);
    }
    if (takeColdUsageFocus()) {
      if (isPhoneShell(isAndroidUserAgent(), window.innerWidth)) openPhoneUsage(); // quota-alert push (/?focus=usage) on the phone shell
      else if (vibe !== "boring") enterSquadsHome(); // Normal: BoringApp already started in usage mode
    }
    if (linkedFocus === "needs-you") {
      setFocus(true);
      setTimeout(() => {
        document.querySelector(".focus-rail, .header-alerts")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }, 60);
    }

    const onSwMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "vs:select-agent") {
        stopPop(); // a notification click is a new navigation: end any active pop so the URL sync pushes instead of overwriting the popped entry
        if (typeof data.agentId === "string" && data.agentId) {
          openAgent(data.agentId);
        }
        if (typeof data.url === "string" && data.url.includes("focus=needs-you")) {
          setFocus(true);
        }
      }
    };
    navigator.serviceWorker?.addEventListener("message", onSwMessage);
    const onWindowMessage = (event: MessageEvent) => {
      if (!isTrustedWindowMessage(event, window.location.origin, window)) return; // sandboxed mock frames post with origin "null"; reject child iframes
      onSwMessage(event);
    };
    window.addEventListener("message", onWindowMessage);
    return () => {
      navigator.serviceWorker?.removeEventListener("message", onSwMessage);
      window.removeEventListener("message", onWindowMessage);
    };
  }, []);

  const view = sidebarViews.find((v) => v.team.id === teamId) ?? sidebarViews[0] ?? views[0];
  const teamsReady = DEMO || teamsSettledNow();
  const missingProject = teamsReady && sidebarViews.length > 0 && requestedTeam
    && !sidebarViews.some((v) => v.team.id === requestedTeam)
    && dismissedMissingTeam !== requestedTeam
    ? requestedTeam
    : null;
  setCurrentSquadId(resolveCurrentSquad(view?.team.id, blueprintTarget?.projectId ?? sbTarget?.projectId, deviceRole));
  const activeTeamId = view?.team.id ?? teamId;

  // URL routing: ?team=&agent= mirrors the selection; Back/Forward restore it.
  const activeAgentId = useSyncExternalStore(subscribePanes, () => getPanes().leftActiveId);
  // B1: bump a navigation generation on popstate; BoringAde re-derives its mode + selection from the URL when it changes.
  const [navGen, setNavGen] = useState(0);
  const [conferenceTarget, setConferenceTarget] = useState(() => {
    const url = parseUrlState(location.search);
    return url.view === "conference" ? { squad: url.team, roomId: url.room ?? null } : null;
  });
  const conferenceReplaceRef = useRef(false);
  const openConference = useCallback((roomId: string | null = null, squad = activeTeamId, opts?: { replace?: boolean }) => {
    if (parseUrlState(location.search).view === "conference") return;
    closeBlueprint("replace");
    if (getStorybookTarget()) closeStorybook("replace");
    conferenceReplaceRef.current = Boolean(opts?.replace);
    setConferenceTarget({ squad, roomId });
  }, [activeTeamId]);
  const launchContext = useMemo(() => ({ squad: activeTeamId, openConference }), [activeTeamId, openConference]);
  const selectConferenceSquad = (squad: string) => setConferenceTarget({ squad, roomId: null });
  // Conference owns its URL while open. Entering from the hub pushes; switching squads replaces.
  useEffect(() => {
    if (!conferenceTarget) return;
    const { squad, roomId } = conferenceTarget;
    const url = parseUrlState(location.search);
    if (url.view === "conference" && url.team === squad && (url.room ?? null) === roomId) return;
    const search = serializeUrlState({ team: squad, agent: null, view: "conference", room: roomId }, location.search);
    const next = `${location.pathname}${search}${location.hash}`;
    const replace = conferenceReplaceRef.current;
    conferenceReplaceRef.current = false;
    if (url.view === "conference") history.replaceState(history.state, "", next);
    else if (replace) history.replaceState({ ...(withoutPhoneLayers(history.state) ?? {}), conferenceFromHub: true }, "", next);
    else history.pushState({ conferenceFromHub: true }, "", next);
  }, [conferenceTarget]);
  const closeConference = () => {
    if (history.state?.conferenceFromHub) {
      history.back();
      return;
    }
    const search = serializeUrlState({ team: conferenceTarget?.squad ?? activeTeamId, agent: null }, location.search);
    navigateFromPhoneLayersToUrl(`${location.pathname}${search}${location.hash}`, { replace: true });
  };
  const popGen = useRef(0); // U2: the latest pop, synchronously (navGen is its render-time copy); the URL sync waits for BoringApp to land it
  useEffect(() => {
    if (popActive.current && !popDisarm.current) armPop(); // U2: the load's landing (see popActive), unless input already ended it
    const onPop = () => {
      if (consumeOverviewBackPop()) return; // Project overview button/breadcrumb close pop already updated state; don't clobber a quick reopen or station click.
      armPop(); // a second pop retargets: drop the previous input listeners, arm fresh ones
      deskLandingPending.current = false; // D4 r3: a pop is a new landing; the load's Desk hold must not swallow its canonicalization
      popGen.current += 1;
      const u = parseUrlState(location.search);
      setConferenceTarget(u.view === "conference" ? { squad: u.team, roomId: u.room ?? null } : null);
      if (u.view === "conference") return;
      if (u.team) { setTeamId(u.team); setRequestedTeam(u.team); setDismissedMissingTeam(null); }
      const act = popAction(location.search);
      if (act === "agent" && u.agent) openAgent(u.agent);
      else if (act === "squads-home") enterSquadsHome();
      else exitSquadsHome(); // Back from a chat lands on the squad page, so the URL effect doesn't re-push ?agent=
      setNavGen(popGen.current);
    };
    window.addEventListener("popstate", onPop);
    return () => { window.removeEventListener("popstate", onPop); popDisarm.current?.(); popDisarm.current = null; };
  }, []);

  // Stable callbacks so the memoized sidebar and team page skip renders they do not need.
  // Switching teams never touches open tabs.
  const onTeam = useCallback((id: string) => {
    setFullView(false);
    setFocus(false);
    exitSquadsHome();
    setTeamId(id);
    setRequestedTeam(id);
    setDismissedMissingTeam(null);
    setScreen("teams");
    perfStart("switch-team", id);
    closeBlueprint("replace");
    closeDarkroom("replace");
    closeStorybook("replace"); // a palette/sidebar pick must leave a Storybook takeover (sync, order-independent; no-op otherwise)
  }, []);

  const onToggleTeamExpand = useCallback((id: string) => {
    setCollapsedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Clicking a squad name opens its overview (expanding it if collapsed); only the caret collapses.
  const onTeamHeaderClick = useCallback((id: string) => {
    setFullView(false);
    setFocus(false);
    exitSquadsHome();
    setTeamId(id);
    setScreen("teams");
    setCollapsedTeams((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    perfStart("switch-team", id);
  }, []);

  const onToggleAllTeams = useCallback(() => {
    setCollapsedTeams((prev) => {
      const allIds = sidebarViews.map((v) => v.team.id);
      const everyCollapsed = allIds.length > 0 && allIds.every((id) => prev.has(id));
      return everyCollapsed ? new Set() : new Set(allIds);
    });
  }, [sidebarViews]);

  const onToggleSidebarCollapse = useCallback(() => {
    setSidebarCollapsed(!sidebarCollapsed);
  }, [setSidebarCollapsed, sidebarCollapsed]);

  const onStartResize = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = sidebarCollapsed ? SIDEBAR_MIN_W : sidebarWidth;
      const scale = getUiScale() || 1;
      const onMove = (ev: MouseEvent) => {
        const rawW = startW + (ev.clientX - startX) / scale;
        if (rawW < 110) {
          setSidebarCollapsed(true);
        } else {
          setSidebarCollapsed(false);
          setSidebarWidth(Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, Math.round(rawW))));
        }
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [sidebarCollapsed, sidebarWidth, setSidebarCollapsed],
  );

  const onAgent = useCallback((tid: string, aid: string) => {
    closeBlueprint("replace");
    closeDarkroom("replace");
    closeStorybook("replace");
    setTeamId(tid);
    selectAgent(aid);
    setScreen("teams");
  }, []);
  // Return focus to whatever opened a modal once it closes (otherwise it falls to <body>).
  const lastOutside = useRef<HTMLElement | null>(null);
  const modalOpener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const onFocus = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && !t.closest?.(".modal-back")) lastOutside.current = t;
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  }, []);
  useEffect(() => {
    if (modal) {
      modalOpener.current ??= lastOutside.current;
    } else if (modalOpener.current) {
      const el = modalOpener.current;
      modalOpener.current = null;
      if (el.isConnected && el !== document.body) el.focus();
    }
  }, [modal]);

  const openSettings = useCallback(() => setModal("settings"), []);
  const openPairDevice = useCallback(() => setModal("pair-device"), []);
  const openAbout = useCallback(() => setModal("about"), []);
  const openHelp = useCallback(() => setModal("help"), []);
  const openDiagnostics = useCallback(() => setModal("diagnostics"), []);
  const openAddBuddy = useCallback(() => setModal("add-buddy"), []);
  const openNewAgent = useCallback(() => setModal("new-agent"), []);
  const openNewSquad = useCallback(() => setModal("new-squad"), []);
  const onSuccessor = useCallback((m: Member) => setSuccessor({ id: m.agent.id }), []);
  // Pin click (grid tile, sidebar pin, rail tile): focus that Team's Brainstorm in the middle with the
  // other pins in the right rail; a pin with no live Brainstorm quick-starts one from its brief.
  const onQuickStart = useCallback<PinHandler>((pin) => {
    setTeamId(pin.squad.id);
    setScreen("teams");
    return focusPin(pin);
  }, []);
  const onRailPick = useCallback(
    (pin: Pin) => void focusPin(pin).catch((e) => alert(`Could not start ${pin.lane.name}: ${e}`)),
    [],
  );
  const onSpinUpPin = useCallback(
    // A failed start is already recorded on pinFocus.spinUpError (spinUpPin), which the hub page shows under the TVs.
    (pin: Pin, profile?: string, into?: "right") => void spinUpPin(pin, profile, undefined, into).catch(() => {}),
    [],
  );
  // Spin Up / Resume Overlord (sky-CRT): spawn the hub lead with the Squad's Lead profile; the right zone picks it up from the store.
  const [overlordBusy, setOverlordBusy] = useState(false);
  const [overlordErr, setOverlordErr] = useState<{ squadId: string; message: string } | null>(null); // shown inline under the TVs (was alert()), scoped to its Squad
  const onSpinUpOverlord = useCallback((view: TeamView, profileOverride?: string): Promise<string | undefined> => {
    setOverlordBusy(true);
    setOverlordErr(null);
    const profile = overlordProfile(view, getProfilesState(), profileOverride);
    return spinUpOverlord(view, {
      spawn: spawnTeamAgent,
      retire: (m) => retireAgent(m.agent),
      profile,
      defaults: profile && defaultSpawnConfigFor(profile.provider),
      resolveCwd: (hub) => fetchHubCwd(hub),
    })
      .catch((e): undefined => { setOverlordErr({ squadId: view.team.id, message: e?.message ?? String(e) }); return undefined; })
      .finally(() => setOverlordBusy(false));
  }, []);
  // The pinned layout (focus view + rail, or the clean grid) is the default page only: FULL, focus mode
  // and the Workspaces screen show the panes as before.
  const pinFocus = usePinFocus();
  const pinsHome = usePinsHome();
  const squadsHome = useSquadsHome();
  const pinLayout = !full && !focus && screen === "teams";
  const pinFocusView = pinLayout && pinFocus ? views.find((v) => v.team.id === pinFocus.squadId) : undefined;
  const pinFocused = !!pinFocusView;
  const hubPinNow = pinFocusView ? hubPinForSquad(pinFocusView) : null;
  const hubFocused = !!pinFocus && !!hubPinNow && hubPinNow.lane.id === pinFocus.laneId;
  const hubSpinUpErr = hubSpinUpError(pinFocus, hubPinNow);
  const overlordErrMsg = hubOverlordError(overlordErr, pinFocusView?.team.id, pinFocusView ? skyZonesFor(pinFocusView).overlord.agentId : null);
  // Sky-gods hub: the two bots chat in the sky zones; any other agent opened on the hub lane takes the normal focus view.
  const hubAgentOpen = hubFocused && !!pinFocusView && hubOpenAgent(pinFocus?.agentId, activeAgentId, laneMemberIdsOf(hubPinNow), skyZoneIds(skyZonesFor(pinFocusView)));
  // Agents the sky zones own are not mounted in the panes (one mount each); only while the zones are actually shown.
  // The Squad hub page itself (not a hub agent's chat, not a feature lane): the TVs + tower own the width, so the PinRail steps aside.
  // A taken-over TV keeps the rail: its chat's drawer controls portal into the rail's card slot.
  const skyTakeover = useSkyTakeover(`${hubFocused}:${hubAgentOpen}`);
  const hubHome = hubFocused && !hubAgentOpen && !skyTakeover;
  const skyOwned = useMemo(() => (hubFocused && !hubAgentOpen && pinFocusView ? skyZoneIds(skyZonesFor(pinFocusView)) : undefined), [hubFocused, hubAgentOpen, pinFocusView]);
  const drawerOpen = useFocusDrawerOpen();
  const skyReq = useSkyRequest(); // a rail click on RiffBot / Overlord remounts the TVs with that bot's chat open
  const hidePanes = pinLayout && pinsHome && !pinFocused;
  const withPanes = (hasTabs || focus) && !pinFocused && !hidePanes;
  // R5-4: Normal's ?agent= is the agent BoringApp has on screen (none on Overview / usage); the active tab only until it reports.
  const boringShown = useBoringShownAgent();
  const boringScreen = useBoringScreenKeys(); // U1: ?slot= / ?tab= (render-time; the sync reads the live value)
  const boringLanded = useBoringLandedGen(); // U2: re-runs the URL sync once BoringApp has landed (and rendered) the latest pop
  const overviewBackTick = useOverviewBackTick(); // Re-runs URL sync after an async overview history.back() completes.
  const urlAgentId = vibe === "boring" ? (boringShown === undefined ? activeAgentId : boringShown) : urlAgentFor({ activeAgentId, onGrid: hidePanes, startFresh: pinFocused && !drawerOpen });
  // Storybook (SB5): any team/agent navigation (palette, Ctrl+J, sidebar) leaves the Storybook takeover so the screen matches the selection.
  // Declared BEFORE the URL sync so the close (which strips ?sb= in place) happens first and the sync can replace that same entry.
  // U1 r2: in Normal the key is the active agent, not urlAgentId: BoringApp's unmount under the takeover clears its shown agent, which
  // flips urlAgentId to the pane's agent without any navigation (it closed Storybook as soon as it opened over an Overview after a chat).
  const sbNavAgent = vibe === "boring" ? activeAgentId : urlAgentId;
  const sbNav = useRef(`${activeTeamId}|${sbNavAgent}`);
  // U2 (idea-971): unless the entry on screen IS a Storybook entry reached by Back/Forward (or the load): then the team/agent change is that
  // entry's own screen landing under the takeover, not a navigation away. Closing here stripped ?sb= from the popped entry in place.
  useEffect(() => {
    const k = `${activeTeamId}|${sbNavAgent}`;
    if (sbNav.current === k) return;
    sbNav.current = k;
    // A cold Studio finding link (?squad=…&ws=storybook&node=…) is a Storybook entry too: parse it like StorybookView does.
    if (popActive.current && (storybookProjectFromSearch(location.search) || readDarkroomProject(location.search) || readBlueprintProject(location.search))) return;
    closeBlueprint("replace");
    closeDarkroom("replace");
    closeStorybook("replace");
  }, [activeTeamId, sbNavAgent]);
  const boringDecisionView = useBoringDecisionView();
  useEffect(() => {
    // U1 r2 (UX R33 M1): while the Storybook takeover is open its entry is openStorybook's ({sb} state, which Esc's history.back() relies
    // on). Nothing App derives can name a new screen then: BoringApp unmounting clears its published agent / screen keys, which is not a
    // navigation. Any real navigation closes Storybook first (sbNav above, or the palette/sidebar handler), so the live target is null here.
    // Esc / Close (history.back()) likewise: until its pop lands the URL is still the Storybook entry (storybookBackInFlight).
    if (getStorybookTarget() || storybookBackInFlight() || getDarkroomTarget() || darkroomBackInFlight() || getBlueprintTarget() || blueprintBackInFlight() || overviewBackInFlight()) return;
    if (parseUrlState(location.search).view === "conference") return;
    // U2 (idea-983): a pop BoringApp has not landed yet. Its render still shows the screen before the pop, so writing now would put that
    // screen's URL into the popped entry; and if a second Back lands before the heal, the heal goes into the wrong entry. Write once it
    // has landed (boringLanded below re-runs this). Two pops before one render coalesce: BoringApp lands the latest URL, then this writes.
    const landed = getBoringLandedGen();
    if (vibe === "boring" && landed !== undefined && landed < popGen.current) return;
    const hold1 = deskLandingGate({ pending: deskLandingPending.current, decisionView: boringDecisionView || !!getBoringScreenKeys()?.homeView, popActive: popActive.current, boring: vibe === "boring" });
    deskLandingPending.current = hold1.pending;
    if (hold1.hold) return; // m3: the Desk lands next; don't write the first project's ?team= for a frame
    // B2: name the agent BoringApp published THIS commit (its effect ran first), not the render-time value: team + agent land as one push.
    // Only while that agent belongs to the team being written (a notification lands the agent a commit before its team: Gemini M1).
    const boringViews = sidebarViews.length > 0 ? sidebarViews : view ? [view] : []; // BoringApp's own `allViews`
    const teamOf = (id: string) => boringAgentLanding(boringViews, id)?.view?.team.id ?? null;
    const agent = urlSyncAgent({ boring: vibe === "boring", liveShown: getBoringShownAgent(), activeAgentId, rendered: urlAgentId, team: activeTeamId || null, teamOf });
    // U1: the empty Desk slot / Overview sub-tab on screen, read live like the agent (one push with the team), only for the team being written.
    const screenKeys = urlSyncScreen({ boring: vibe === "boring", live: getBoringScreenKeys(), rendered: boringScreen, team: activeTeamId || null, kept: parseUrlState(location.search) });
    const liveScreen = getBoringScreenKeys();
    const currentUrl = parseUrlState(location.search);
    const workspaceView = vibe === "boring" ? (liveScreen === undefined ? currentUrl.view : liveScreen.homeView ? "home" : liveScreen.returnView ? "return" : getBoringDecisionView() ? "decisions" : null) : null;
    const decisionProject = liveScreen === undefined ? currentUrl.decisionProject : liveScreen.decisionProject;
    const next = serializeUrlState({ team: activeTeamId || null, agent, ...screenKeys, view: workspaceView, decisionProject, squadsHome: pinLayout && pinsHome && squadsHome }, location.search);
    const d = urlSyncDecision({ next, current: location.search || "", popActive: popActive.current, storybookReplace: takeWorkspaceReplace });
    const phoneTab = getPhoneHistoryTab();
    const baseState = d.replace
      ? history.state ?? null
      : overviewPushState({
          boring: vibe === "boring", agent, slot: screenKeys.slot, lane: screenKeys.lane, workspaceView,
          squadsHome: pinLayout && pinsHome && squadsHome, team: activeTeamId || null,
          currentTeam: currentUrl.team, currentAgent: currentUrl.agent, currentView: currentUrl.view,
        });
    const nextState = phoneTab ? withPhoneTab(baseState, phoneTab) : baseState;
    if (d.write) history[d.replace ? "replaceState" : "pushState"](nextState, "", `${location.pathname}${next}${location.hash}`); // a replace keeps the entry's state (phone Usage depth tag)
  }, [activeTeamId, urlAgentId, pinLayout, pinsHome, squadsHome, boringScreen, boringLanded, overviewBackTick]);
  // D4: sync ?view=decisions when Decision Desk mounts/unmounts without altering U1/U2's dep list above.
  useEffect(() => {
    if (vibe !== "boring" || getStorybookTarget() || storybookBackInFlight() || getDarkroomTarget() || darkroomBackInFlight() || getBlueprintTarget() || blueprintBackInFlight() || overviewBackInFlight()) return;
    if (parseUrlState(location.search).view === "conference") return;
    const landed = getBoringLandedGen();
    if (landed !== undefined && landed < popGen.current) return;
    const hold2 = deskLandingGate({ pending: deskLandingPending.current, decisionView: boringDecisionView || !!getBoringScreenKeys()?.homeView, popActive: popActive.current, boring: true });
    deskLandingPending.current = hold2.pending; // D4 r3: the Desk landed (or input / a pop ended the load's landing): the hold is over
    if (hold2.hold) return;
    const screenKeys = urlSyncScreen({ boring: true, live: getBoringScreenKeys(), rendered: boringScreen, team: activeTeamId || null, kept: parseUrlState(location.search) });
    const liveScreen = getBoringScreenKeys();
    const currentUrl = parseUrlState(location.search);
    const agent = getBoringShownAgent() ?? null;
    const workspaceView = liveScreen?.homeView ? "home" : liveScreen?.returnView ? "return" : boringDecisionView ? "decisions" : null;
    const next = serializeUrlState({
      team: activeTeamId || null, agent, ...screenKeys,
      view: workspaceView,
      decisionProject: liveScreen?.decisionProject,
    }, location.search);
    const d = urlSyncDecision({ next, current: location.search || "", popActive: popActive.current, storybookReplace: takeWorkspaceReplace });
    const phoneTab = getPhoneHistoryTab();
    const baseState = d.replace
      ? history.state ?? null
      : overviewPushState({
          boring: true, agent, slot: screenKeys.slot, lane: screenKeys.lane, workspaceView,
          team: activeTeamId || null, currentTeam: currentUrl.team, currentAgent: currentUrl.agent, currentView: currentUrl.view,
        });
    const nextState = phoneTab ? withPhoneTab(baseState, phoneTab) : baseState;
    if (d.write) history[d.replace ? "replaceState" : "pushState"](nextState, "", `${location.pathname}${next}${location.hash}`); // a replace keeps the entry's state (phone Usage depth tag)
  }, [vibe, boringDecisionView, overviewBackTick]);
  useEffect(() => { views.forEach((v) => probeStorybook(v.team.id)); }, [views.map((v) => v.team.id).join("\n")]); // menu hides "Open Storybook" correctly on first open (R19 m6)
  // Esc on the squad page goes up to Squads Home (chat's own Esc handler runs first and marks the event handled).
  useEffect(() => {
    if (!pinLayout) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (getPinFocus() || !getPinsHome() || getSquadsHome()) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector(".modal-back, [role='dialog'], .phone-drawer")) return;
      if ([...document.querySelectorAll<HTMLElement>(".chat-tools-panel")].some(el => el.checkVisibility?.({ visibilityProperty: true }) !== false)) return;
      enterSquadsHome();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pinLayout]);
  // Psycho: the Squad home IS the hub page. Landing on the squad page (sidebar click, Esc from a lane, reload) focuses the hub pin,
  // so HubPages (SkyZones over SquadFloor) renders instead of the PinGrid. Squads Home, FULL, focus mode and Normal are untouched.
  useEffect(() => {
    if (vibe === "boring" || !pinLayout || !pinsHome || squadsHome || pinFocus) return;
    const hub = hubPinForSquad(view);
    if (hub) void focusPin(hub).catch(() => {});
  }, [vibe, pinLayout, pinsHome, squadsHome, pinFocus, view]);
  // Psycho Needs-you spine routing (the Sidebar's BoringInbox rows and Ctrl+J): the agent's own lane pin via openPinMember, else the plain onAgent.
  const routeNeedsYou = useCallback((v: TeamView, agentId: string) => {
    const { pinned, done } = pinsForSquad(v);
    const pin = [...pinned, ...done, hubPinForSquad(v)].find((p): p is Pin => !!p && laneMemberIdsOf(p).has(agentId));
    if (!pin) return onAgent(v.team.id, agentId);
    setFullView(false);
    setFocus(false);
    setTeamId(v.team.id);
    setScreen("teams");
    openPinMember(pin, agentId);
  }, [onAgent]);
  const onNeedsYouRow = useCallback((row: NeedsYouRow) => routeNeedsYou(row.view, row.item.id), [routeNeedsYou]);
  useEffect(() => {
    if (vibe === "boring") return;
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<{ agentId?: string }>).detail?.agentId;
      const v = id ? views.find((x) => x.members.some((m) => m.agent.id === id)) : undefined;
      if (!id || !v) return;
      e.preventDefault();
      routeNeedsYou(v, id);
    };
    window.addEventListener("vs:boring-open-agent", onOpen);
    return () => window.removeEventListener("vs:boring-open-agent", onOpen);
  }, [vibe, views, routeNeedsYou]);
  const leftPinLayout = useRef(false);
  useEffect(() => {
    if (!pinLayout) clearPinFocus();
    else if (leftPinLayout.current && !getSquadsHome()) exitSquadsHome(); // back from FULL / focus mode: land on the grid (unless SQUADS asked for Squads Home)
    leftPinLayout.current = !pinLayout;
  }, [pinLayout]);
  const dateArchivedOpts = useMemo(
    () => (dateGroup !== "all" && showArchived
      ? { slim: true, ...dateBucketBounds(dateGroup), q: query.trim() || undefined, sort: "updated" as const, limit: 50 }
      : null),
    [dateGroup, showArchived, query],
  );
  const dateArchivedQuery = useArchivedQuery(dateArchivedOpts, { debounceMs: 150 });
  const dateGrouped = useMemo(() => {
    if (dateGroup === "all") return null;
    const archivedPool = showArchived ? mergeArchivedMembers(archivedMembers, dateArchivedQuery.members) : [];
    const pool = showArchived ? [...members, ...archivedPool] : members;
    return pool
      .filter((m) => dateBucket(m.agent.updatedAt) === dateGroup && matchesSearch(m, query))
      .sort((a, b) => Date.parse(b.agent.updatedAt ?? "") - Date.parse(a.agent.updatedAt ?? ""));
  }, [dateGroup, showArchived, members, archivedMembers, dateArchivedQuery.members, query]);
  const paletteActions = useMemo(
    () => ({
      newAgent: openNewAgent,
      conference: openConference,
      settings: (target?: string) => {
        if (target) requestSettingsTarget(target);
        openSettings();
      },
      toggleFocus,
      needsYou: openTopNeedsYou,
    }),
    [openNewAgent, openSettings, openConference],
  );
  const onPaletteAgent = useCallback((m: Member) => {
    const panes = getPanes();
    const activeId = panes.split && panes.activePane === "right" ? panes.rightActiveId : panes.leftActiveId;
    if (vibe === "boring" && m.agent.id === activeId) {
      // The overview leaves the tab active. An explicit pick must still switch the shell back to chat.
      const event = new CustomEvent(BORING_OPEN_AGENT_EVENT, { detail: { agentId: activeId }, cancelable: true });
      if (!window.dispatchEvent(event)) return;
    }
    onAgent(m.team.id, m.agent.id);
  }, [vibe, onAgent]);
  const paneSuccessor = useCallback<OpenSuccessor>((id, profileName, draft) => setSuccessor({ id, profileName, draft }), []);

  // Entering focus with nothing open shows the team's brainstorm or lead (opens it; never spawns).
  const defaultFocusAgentId =
    view?.lanes.find((l) => l.brainstorm)?.brainstorm?.agent.id ??
    view?.lanes.find((l) => l.lead)?.lead?.agent.id;
  useEffect(() => {
    if (focus && defaultFocusAgentId && !getPanes().leftTabs.length) openAgent(defaultFocusAgentId);
  }, [focus, defaultFocusAgentId]);
  const successorLead = successor ? members.find((m) => m.agent.id === successor.id && m.kind === "lead") : undefined;
  const unassignedMembers = useMemo(
    () =>
      members.filter(
        (m) =>
          !m.agent.archivedAt &&
          m.agent.status !== "closed" &&
          (m.team.id === UNASSIGNED.id || (m.agent.labels as Record<string, string> | undefined)?.orphan === "1"),
      ),
    [members],
  );
  const teamLaneKeys = useMemo(
    () => (view ? [...new Set((view.team.lanes ?? []).flatMap((l) => [l.id, ...(l.aliases ?? [])]).map((s) => s.toLowerCase()))] : []),
    [view],
  );
  const teamArchivedOpts = useMemo(
    () => (showArchived && view
      ? { slim: true, team: view.team.id, teamLanes: teamLaneKeys, q: query.trim() || undefined, sort: "archived" as const, limit: 50 }
      : null),
    [showArchived, view, teamLaneKeys, query],
  );
  const teamArchivedQuery = useArchivedQuery(teamArchivedOpts, { debounceMs: 150 });
  const archivedForTeam = useMemo(() => {
    if (!showArchived || !view) return null;
    const local = archivedMembers.filter((m) => m.team.id === view.team.id && matchesSearch(m, query));
    return mergeArchivedMembers(local, teamArchivedQuery.members);
  }, [showArchived, view, archivedMembers, teamArchivedQuery.members, query]);
  const archivedMeta = useMemo(
    () => ({
      total: Math.max(teamArchivedQuery.total, archivedForTeam?.length ?? 0),
      loading: teamArchivedQuery.loading,
      hasMore: teamArchivedQuery.hasMore,
      onLoadMore: teamArchivedQuery.loadMore,
    }),
    [teamArchivedQuery.total, teamArchivedQuery.loading, teamArchivedQuery.hasMore, teamArchivedQuery.loadMore, archivedForTeam?.length],
  );

  const panesNode = (withPanes || pinFocused) ? (
    <AgentPanes
      onSuccessor={paneSuccessor}
      excludeIds={skyOwned}
      header={pinFocusView && pinFocus ? <PinFocusHeader view={pinFocusView} focus={pinFocus} spinUpError={pinFocus.spinUpError} onStart={onSpinUpPin} onSelectSquad={onTeam} belowBar={drawerOpen ? undefined : <HubBar view={pinFocusView} onOpen={onQuickStart} onConference={() => openConference()} />} /> : undefined}
    />
  ) : null;

  // Shared by the Vibespace and Boring Mode shells so every modal, shortcut host and toast works identically in both.
  const overlays = (
    <>
      <PinToast />
      <ChatFileDialogHost />
      {deviceRole === "owner" && !localReadOnly && <ApplyToPromiseSheet />}
      {modal === "add-buddy" && view && (
        <AddBuddyModal
          view={view}
          onClose={() => setModal(null)}
          onCreated={selectAgent}
          onOpenExisting={(id) => {
            selectAgent(id);
            setModal(null);
          }}
        />
      )}
      {modal === "new-agent" && view && <NewAgentModal view={view} onClose={() => setModal(null)} onCreated={selectAgent} />}
      {modal === "settings" && (
        <SettingsHome
          autoFocusSearch={!phoneShell}
          onClose={() => setModal(null)}
          onDiagnostics={openDiagnostics}
          onLicenses={openAbout}
          onChecklist={() => setModal("first-run")}
        />
      )}
      {modal === "pair-device" && <PairDeviceModal onClose={() => setModal(null)} />}
      {modal === "about" && <AboutLicensesModal onClose={() => setModal(null)} onChecklist={() => setModal("first-run")} />}
      {modal === "help" && <HelpModal onClose={() => setModal(null)} onTour={() => setModal("first-run")} />}
      {modal === "diagnostics" && <DiagnosticsModal onClose={() => setModal(null)} />}
      {modal === "first-run" && <FirstRunModal initial={firstRunStatus} onClose={() => setModal(null)} />}
      {modal === "new-squad" && (
        <NewSquadModal
          onClose={() => setModal(null)}
          onCreated={(newTeamId, pin) =>
            handleNewSquadCreated(newTeamId, pin, {
              closeModal: () => setModal(null),
              selectTeam: onTeam,
            })
          }
        />
      )}
      <DeskPalette
        members={members}
        archived={archivedMembers}
        views={views}
        onAgent={onPaletteAgent}
        onTeam={onTeam}
        onLane={(squadId, laneId) => {
          const squad = views.find((v) => v.team.id === squadId);
          if (!squad) return;
          const { pinned, done } = pinsForSquad(squad, { includeHidden: true });
          const pin = [...pinned, ...done].find((p) => p.lane.id === laneId);
          if (pin) void onQuickStart(pin);
        }}
        onCard={(squadId, cardId) => {
          onTeam(squadId);
          focusInboxCard(cardId);
        }}
        onDecision={() => {
          const search = serializeUrlState({ team: null, agent: null, view: "decisions" }, location.search);
          if (search === location.search) return;
          navigateFromPhoneLayersToUrl(`${location.pathname}${search}${location.hash}`);
        }}
        actions={paletteActions}
      />
      <BriefEditorHost />
      {!modal && profilesNeedSetup && !profilesSetupDismissed && <ProfileImportModal onClose={() => {}} />}
      {successorLead && (
        <HandoffModal
          view={views.find((v) => v.team.id === successorLead.team.id) ?? view!}
          lead={successorLead}
          initialProfileName={successor?.profileName}
          draft={successor?.draft}
          onClose={() => setSuccessor(null)}
          onCreated={selectAgent}
        />
      )}
    </>
  );

  // Storybook (SB5): read-only per-project view, opened from the project ⋯ menu; replaces the cockpit until Back.
  if (blueprintTarget && deviceRole !== "bug-tester") {
    const project = views.find(v => v.team.id === blueprintTarget.projectId);
    return (<><BlueprintHost project={project} />{overlays}</>);
  }
  if (darkroomTarget && deviceRole !== "bug-tester") {
    const project = views.find(v => v.team.id === darkroomTarget.projectId);
    return (<><DarkroomHost project={project} needsYou={needsYouTotal(filterAwakeViews(views, getFolders()), nowTickValue())} onNeedsYou={openTopNeedsYou} onJump={(id) => {
      closeDarkroom("replace");
      if (project && vibe !== "boring") routeNeedsYou(project, id);
      else onAgent(darkroomTarget.projectId, id);
    }} />{overlays}</>);
  }
  if (storybookOpen && deviceRole !== "bug-tester") return (<><StorybookHost needsYou={needsYouTotal(filterAwakeViews(views, getFolders()), nowTickValue())} onNeedsYou={openTopNeedsYou} projectName={(id) => views.find((v) => v.team.id === id)?.team.name} />{overlays}</>);

  // E6b: a scoped bug-tester device gets the Alpha Tester Desk on desktop AND phone: no IDE chrome, owner menus or pairing modals.
  if (deviceRole === "bug-tester") {
    return <TesterCockpit views={sidebarViews} view={view} onSquad={onTeam} runnerConn={runnerConn} />;
  }

  if (conferenceTarget) {
    return <><ConferenceRoom roomId={conferenceTarget.roomId} squad={conferenceTarget.squad ?? activeTeamId} squads={views.map(v => v.team)} onSquad={selectConferenceSquad} onExit={closeConference} />{overlays}</>;
  }

  const withConferenceLaunch = (children: React.ReactNode) => (
    <ConferenceLaunchContext.Provider value={launchContext}>
      {children}
    </ConferenceLaunchContext.Provider>
  );

  // E1: on a phone nothing else mounts. No desktop panels, no sidebar, no escape hatch (E3 passes bugSlot, E4b pairSlot).
  if (phoneShell) {
    return withConferenceLaunch(
      <>
      <QuotaAlertBanner canOpenUsage />
      <PhoneCockpit
        views={sidebarViews}
        folders={getFolders()}
        teamsLoaded={teamsSettledNow()}
        teamsError={teamsErrorNow()}
        onRetryTeams={refreshTeams}
        rosterLoaded={rosterLoaded}
        view={view}
        onSquad={onTeam}
        ownerCanFlip={ownerConfirmed && deviceRole === "owner" && !localReadOnly}
        runnerConn={runnerConn}
        navGen={navGen}
        onSuccessor={paneSuccessor}
        onHandoffCreated={selectAgent}
        onSpinUp={onSpinUpPin}
        onSpinUpOverlord={onSpinUpOverlord}
        overlordBusy={overlordBusy}
        overlordError={overlordErr}
        onSettings={openSettings}
        onConference={(opts) => openConference(null, activeTeamId, opts)}
        bugSlot={view ? <PhoneBugPill view={view} /> : undefined}
        pairSlot={<PhonePairSheet />}
      />
      {overlays}
      </>
    );
  }

  const topBanners = (
    <>
      <QuotaAlertBanner readOnly={localReadOnly && !isRemote()} />
      {exposedIps.length > 0 && !isRemote() && !isLanBannerDismissed(exposedIps, dismissedLanKey) && (
        <div className="exposed-network-banner" data-testid="exposed-network-banner" role="alert" style={{ gridColumn: "1 / -1", background: "#ff2a85", color: "#05060d", fontWeight: 800, padding: "6px 12px", textAlign: "center", display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          <span title={`EXPOSED ON ${exposedIps.join(", ")}: LAN/meshnet access enabled`}>{`⚠ EXPOSED ON ${exposedIps.join(", ")} — LAN/meshnet access enabled`}</span>
          <button
            type="button"
            data-testid="dismiss-lan-banner-btn"
            aria-label="Dismiss LAN exposure banner"
            style={{ background: "none", border: "none", cursor: "pointer", fontWeight: 900, fontSize: 16, color: "inherit", lineHeight: 1 }}
            onClick={() => {
              const key = lanIpSetKey(exposedIps);
              setDismissedLanKey(key);
              localStorage.setItem(DISMISSED_LAN_IPS_KEY, key);
            }}
          >
            ✕
          </button>
        </div>
      )}
      {staleBuild && !isRemote() && !staleBuildDismissed && (
        <div
          className="stale-build-banner"
          data-testid="stale-build-banner"
          data-unknown={isStaleBuildUnknown(staleBuild) ? "true" : undefined}
          role="status"
        >
          <span>
            {isStaleBuildUnknown(staleBuild)
              ? `Build freshness unknown (${staleBuildReasonLabel(staleBuild.reason)}).`
              : `Running an older build: ${staleBuild.behind} commit${staleBuild.behind === 1 ? "" : "s"} behind (${staleBuild.built} → ${staleBuild.head}).`}
          </span>
          <button
            type="button"
            className="btn small ghost"
            onClick={() => setModal("diagnostics")}
          >
            Diagnostics
          </button>
          <button
            type="button"
            className="btn small ghost"
            data-testid="dismiss-stale-build-btn"
            aria-label="Dismiss older build notice"
            onClick={() => dismissStaleBuild()}
          >
            ✕
          </button>
        </div>
      )}
      {droppedQueued.length > 0 && (
        <div
          className="dropped-queued-banner warning-banner"
          data-testid="dropped-queued-banner"
          role="alert"
        >
          <div>
            <strong>{`${droppedQueued.length} unsent queued ${droppedQueued.length === 1 ? "message" : "messages"} (agent left roster)`}</strong>
            <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
              {droppedQueued.map((item) => (
                <div key={`${item.agentId}:${item.id}`} data-testid={`dropped-queued-item-${item.id}`} style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                  <pre style={{ margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-word", flex: 1, fontFamily: "inherit" }}>{item.text}</pre>
                  <button
                    type="button"
                    className="btn small ghost"
                    data-testid={`copy-dropped-queued-${item.id}`}
                    aria-label="Copy unsent message"
                    onClick={() => void navigator.clipboard?.writeText(item.text).catch(() => {})}
                  >
                    Copy
                  </button>
                  <button
                    type="button"
                    className="btn small ghost"
                    data-testid={`dismiss-dropped-queued-${item.id}`}
                    aria-label="Dismiss unsent message"
                    onClick={() => dismissDroppedQueued(item.id)}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {configWarnings.length > 0 && (
        <div
          className="config-warning-banner"
          data-testid="config-warning-banner"
          role="alert"
          style={{
            gridColumn: "1 / -1",
            background: "#ffb000",
            color: "#05060d",
            fontWeight: 800,
            padding: "6px 12px",
            textAlign: "center",
          }}
        >
          {`⚠ Config warning: ${configWarnings.join(" · ")}`}
        </div>
      )}
      {updaterStatus.updateAvailable && (!isRemote() || isAndroidUserAgent()) && !updaterStatus.dismissed && (
        <div
          className="update-available-banner"
          data-testid="update-available-banner"
          role="alert"
          style={{
            gridColumn: "1 / -1",
            background: "#00f0ff",
            color: "#05060d",
            fontWeight: 800,
            padding: "6px 12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 12,
          }}
        >
          <span>{`Update available (v${updaterStatus.availableVersion}) — ${isAndroidUserAgent() ? "download APK?" : "restart?"}`}</span>
          <button
            type="button"
            className="btn small"
            data-testid="update-restart-btn"
            style={{ background: "var(--well)", color: "var(--cyan-t)", borderColor: "var(--well)" }}
            onClick={() => void triggerUpdateInstall()}
          >
            {isAndroidUserAgent() ? "Download Update" : "Restart & Update"}
          </button>
          <button
            type="button"
            className="btn small ghost"
            data-testid="update-later-btn"
            style={{ color: "#05060d", borderColor: "#05060d" }}
            onClick={() => dismissUpdateBanner()}
          >
            Later
          </button>
        </div>
      )}
      <DaemonStatusBanner onOpenDiagnostics={() => setModal("diagnostics")} />
    </>
  );

  if (vibe === "boring") {
    return withConferenceLaunch(
      <BoringApp
        views={sidebarViews}
        folders={getFolders()}
        ownerCanEdit={deviceRole === "owner" && !localReadOnly}
        ownerCanFlip={ownerConfirmed && deviceRole === "owner" && !localReadOnly}
        ownerCanLeave={deviceRole === "owner" && !localReadOnly}
        view={view}
        onSelectSquad={onTeam}
        onOpenPin={onQuickStart}
        onSpinUpPin={onSpinUpPin}
        onSpinUpOverlord={onSpinUpOverlord}
        overlordBusy={overlordBusy}
        overlordError={overlordErr}
        onAddBuddy={openAddBuddy}
        onNewSquad={openNewSquad}
        onSettings={openSettings}
        onSuccessor={paneSuccessor}
        onConference={() => openConference()}
        banners={topBanners}
        navGen={navGen}
        missingProject={missingProject}
        onDismissMissingProject={() => setDismissedMissingTeam(requestedTeam)}
      >
        {overlays}
      </BoringApp>
    );
  }

  return withConferenceLaunch(
    <div
      className={`app ${focus ? "focus" : ""} ${withPanes ? "with-panes" : ""} ${split && withPanes ? "split" : ""} ${pinFocused ? `pin-focus ${drawerOpen ? "" : "pin-no-drawer"} ${hubFocused ? "hub-focus" : ""} ${hubHome ? "hub-home" : ""}` : ""} ${hidePanes ? "pins-home" : ""} ${sheet ? "sheet-open" : ""} ${mobileTeamView ? "mobile-team-view" : ""} ${sidebarCollapsed ? "sidebar-collapsed" : ""} ${pinFocused && pinRailCollapsed ? "pin-rail-collapsed" : ""}`}
      style={{ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}
    >
      {topBanners}
      {!focus && (
        <Sidebar
          views={sidebarViews}
          teamId={view?.team.id ?? ""}
          conn={dot.conn}
          connTitle={dot.title}
          collapsedTeams={collapsedTeams}
          onTeamHeaderClick={onTeamHeaderClick}
          onToggleTeamExpand={onToggleTeamExpand}
          onToggleAllTeams={onToggleAllTeams}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebarCollapse={onToggleSidebarCollapse}
          onStartResize={onStartResize}
          usage={providerUsage}
          onTeam={onTeam}
          onPairDevice={openPairDevice}
          onAbout={openAbout}
          onHelp={openHelp}
          onDiagnostics={openDiagnostics}
          onSettings={openSettings}
          onAgent={onAgent}
          onNeedsYouRow={onNeedsYouRow}
          onQuickStart={onQuickStart}
          onNewSquad={openNewSquad}
          lanExposed={exposedIps.length > 0 && !isRemote()}
          lanIps={exposedIps}
        />
      )}
      {(focus || sheet) && (
        <FocusRail
          views={views}
          view={view}
          onTeam={onTeam}
          usage={providerUsage}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebarCollapse={onToggleSidebarCollapse}
          onStartResize={onStartResize}
        />
      )}
      {!focus && !pinFocused && (
        <main className="team-page main">
          <Toolbar
            screen={screen}
            onScreen={setScreen}
            query={query}
            onQuery={setQuery}
            showOld={showOld}
            onShowOld={setShowOld}
            showArchived={showArchived}
            onShowArchived={setShowArchived}
            dateGroup={dateGroup}
            onDateGroup={setDateGroup}
            squadsHome={pinLayout && pinsHome && squadsHome}
            squadId={view?.team.id ?? ""}
            squadName={view?.team.name ?? ""}
            onSelectSquad={onTeam}
          />
          {screen === "teams" && !(pinLayout && pinsHome && squadsHome) && <HubBar view={view} onOpen={onQuickStart} onConference={() => openConference()} />}
          {dateGrouped ? (
            <div className="team-body date-group-list" data-testid="roster-date-group-list">
              {showArchived && dateArchivedQuery.loading && (
                <div className="muted small" role="status" data-testid="date-archived-loading">Loading archived agents…</div>
              )}
              {dateGrouped.length === 0 && !dateArchivedQuery.loading && <div className="muted">No agents active {dateGroup === "older" ? "before yesterday" : dateGroup} in any squad.</div>}
              {dateGrouped.map((m) => (
                <div key={m.agent.id} onContextMenu={(ev) => openContextMenu(ev, agentCtxItems(m.agent, { open: () => onAgent(m.team.id, m.agent.id), split: () => openAgentInTab(m.agent.id, "right"), archive: () => void archiveAgent(m.agent.id) }))}>
                  <div className="muted small">{m.team.name}</div>
                  <AgentRow m={m} onPick={(id) => onAgent(m.team.id, id)} />
                </div>
              ))}
              {showArchived && dateArchivedQuery.hasMore && (
                <button type="button" className="btn ghost small" data-testid="date-archived-load-more" disabled={dateArchivedQuery.loading} onClick={dateArchivedQuery.loadMore}>
                  {dateArchivedQuery.loading ? "Loading…" : `Load more archived (${dateArchivedQuery.agents.length} of ${dateArchivedQuery.total})`}
                </button>
              )}
            </div>
          ) : pinLayout && pinsHome && squadsHome ? (
            <SquadsHome views={sidebarViews} onSelectSquad={onTeam} onOpenPin={onQuickStart} onNewSquad={openNewSquad} onOpenAgent={onAgent} />
          ) : view ? (
            <TeamPage
              view={view}
              unassignedMembers={unassignedMembers}
              onPick={selectAgent}
              query={query}
              showOld={showOld}
              archivedMembers={archivedForTeam}
              archivedMeta={archivedMeta}
              onAddBuddy={openAddBuddy}
              onNewAgent={openNewAgent}
              onSettings={openSettings}
              onSuccessor={onSuccessor}
              onQuickStart={onQuickStart}
            />
          ) : (
            <div className="muted">Connecting…</div>
          )}
        </main>
      )}
      {hubFocused ? (
        <div className={`hub-body${hubAgentOpen ? " hub-agent-open" : ""}`} data-testid="hub-body">
          {panesNode}
          {pinFocusView && (
            <HubPages
              agentOpen={hubAgentOpen}
              sky={<><SkyZones view={pinFocusView} key={skyReq.n} initialOpen={skyReq.bot} onSuccessor={paneSuccessor} onSpinUp={onSpinUpPin} onSpinUpOverlord={onSpinUpOverlord} overlordBusy={overlordBusy} />{hubSpinUpErr && <div className="pin-focus-spinup-error" role="alert" data-testid="sky-spin-up-error">Could not start RiffBot: {hubSpinUpErr}</div>}{overlordErrMsg && <div className="pin-focus-spinup-error" role="alert" data-testid="sky-overlord-error">Could not start the Overlord: {overlordErrMsg}</div>}</>}
              strip={null}
              tower={<SquadFloor view={pinFocusView} />}
            />
          )}
        </div>
      ) : (
        panesNode
      )}
      {pinFocusView && pinFocus && !hubHome && <PinRail view={pinFocusView} focus={pinFocus} onPick={onRailPick} collapsed={pinRailCollapsed} onToggleCollapsed={() => setPinRailOverride(!pinRailCollapsed)} />}
      <MobileBar />
      {(focus || pinFocused) && (
        <button
          className="tchip"
          data-testid="psycho-focus-normal-btn"
          title="Switch to Normal mode"
          style={{ position: "fixed", zIndex: 50, opacity: 0.8 }}
          onClick={() => setPref("app.vibe", "boring")}
        >
          Normal mode
        </button>
      )}
      {uiScaleHud && (
        <div className="ui-scale-hud" data-testid="ui-scale-hud" role="status" aria-live="polite">
          UI SCALE · {Math.round(uiScale * 100)}%
          {Math.round(chatScale * 100) !== Math.round(uiScale * 100) && <> · CHAT · {Math.round(chatScale * 100)}%</>}{" "}
          <span className="muted">(Ctrl+0 to reset)</span>
        </div>
      )}
      {overlays}
    </div>
  );
}

export function handleNewSquadCreated(
  newTeamId: string,
  pin: Pin | null,
  deps: {
    closeModal: () => void;
    selectTeam: (id: string) => void;
    spinUp?: (pin: Pin, profile?: string) => Promise<unknown>;
    toast?: (msg: string) => void;
  },
): void {
  deps.closeModal();
  deps.selectTeam(newTeamId);
  if (pin) {
    void (deps.spinUp ?? spinUpPin)(pin, pin.lane.lastProfile).catch((err) => {
      (deps.toast ?? showPinToast)(`${pin.lane.name} created, but its Buddy did not start: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
