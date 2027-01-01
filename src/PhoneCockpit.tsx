import { useCockpitAttention } from "./ShellV2DirectionQueue";
import { CardResumeControl, useSchedulerStatus } from "./BoringShellV2";
import { blockedWorkNeeds, heldWorkNeeds } from "./ShellV2BuildTimelineStrip";
import { filterAwakeViews, folderSlug, patchTeamsFolder, setLastFolder, type FolderOp } from "./boringFolders";
import { BoringInbox, needsYouRows } from "./BoringInbox";
import { isCountedAttention } from "./attentionItems";
import { clearDecideTarget, getDecideTarget, OPEN_DECIDE_EVENT } from "./decideLink";
import { canRouteAskToOneChat, OneChatAsks } from "./OneChatAsks";
import type { RailReveal } from "./shellV2CockpitNeeds";
import { type OpenSuccessor } from "./handoffDraft";
import { coordinatorProviderRows, coordinatorSwitchChoices, selectCoordinator } from "./coordinatorChoices";
import { useProfiles } from "./profiles";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnswerNoticeDock, BoringDecisionDesk, PhoneOwnerActions, useOwnerActionItems, useDecisionRefresh, useDecisionScope, useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import { useProposalCounts, useProposalStatus } from "./proposalCounts";
import { formatDecideCount, isProjectDecideIncomplete } from "./decideCounts";
import { AgentDrawer, triggerBrainstormRestart } from "./AgentDrawer";
import { FeatureDetailView } from "./FeatureDetailView";
import { UndeliveredOwnerMessages } from "./UndeliveredOwnerMessages";
import { CouncilAskModal, riffBotMessages } from "./CouncilAskModal";
import type { ContextMsg, CouncilAsk } from "./councilAsk";
import { bustRoleForAgent } from "./boringBusts";
import type { RunnerConn } from "./daemonOverlay";
import { normalizeProviderId, providerSwitchOptions, resolveProviderSwitchTarget } from "./DrawerHeader";
import { getLastBrainstormProfile, setLastBrainstormProfile } from "./pinActions";
import { providerSpec } from "./pixel";
import { drawerSpawnWhy, spawnReasonLabel } from "./roleSpawn";
import { setPref, usePref } from "./prefs";
import { setBoringLandedGen, setBoringShownAgent } from "./pinFocus";
import { featureTabId, resolveTabKind } from "./panes";
import { isAndroidUserAgent } from "./remoteSession";
import { usePhoneQuotaWarnings } from "./phoneQuotaStore";
import {
  defaultSurface,
  effectiveSurface,
  getBuddyRequest,
  hostHealthLine,
  restartStateLabel,
  isBugsLane,
  isPhoneShell,
  openBuddy,
  phoneBugsSurface,
  phoneLaneRows,
  pickLiveRestart,
  hostRestartKey,
  subscribeBuddyRequest,
  type BuddyRequest,
  type HostRestartReq,
  type PhoneSurface,
} from "./phoneCockpitLogic";
import { IdeaInbox } from "./IdeaInbox";
import { gridPinsForSquad, type Pin } from "./pins";
import { overlordProfile, skyZonesFor } from "./skyZonesLogic";
import { openStorybook, useStorybookMissing } from "./StorybookView";
import { openPhoneUsage } from "./phoneUsageStore";
import { armPhoneLayerReplace, isPhoneBackPop, navigateFromPhoneLayers, usePhoneBackLayer, withoutPhoneLayers } from "./phoneBack";
import { CrunchToggle } from "./CrunchToggle";
import { PhoneUsageView } from "./PhoneUsageView";
import { canMove, orderViews } from "./projectOrder";
import { knownFolderNames, projectOrder } from "./projectOrderActions";
import {
  decisionCountsByProject,
  groupPhoneViews,
  latestDecisionTsByProject,
  PHONE_PROJECT_SORT_OPTIONS,
  phoneProjectNeedsCount,
  phoneSleepTargetFolder,
  readPhoneProjectSort,
  writePhoneProjectSort,
  type PhoneProjectSort,
} from "./phoneProjectSort";
import { DeskControllerFlip } from "./DeskControllerFlip";
import { refreshTeams, SLEEP_FOLDER_NAME, snapshotTeams, UNASSIGNED, brainstormUsedTokens, type FolderDef, type Member, type TeamDef, type TeamView } from "./teams";
import { getDeviceRole, getLocalReadOnly, useDeviceRole, useLocalReadOnly } from "./userName";
import { cleanTitle } from "./ui";
import { Modal } from "./TeamActions";
import { HandoffModal } from "./HandoffModal";
import { NO_ACTIVE_PROVIDERS, PhoneProviderList } from "./PhoneProviderList";
import { PhoneActionConfirmation } from "./PhoneActionConfirmation";
import { PhoneProposalApprovalContext, type PhoneApprovalActivity } from "./ProposalApplyCard";
import { readOnlyCancelReason } from "./proposalApplyLogic";
import { countToTry, ShellV2PhoneHome, ShellV2PhoneTabs, ShellV2PhoneTry, type ShellV2PhoneTab, type TryBadgeCount } from "./ShellV2PhoneTabs";
import { PhoneTimeline } from "./ShellV2Timeline";
import { fetchReturnDigest } from "./returnDigest";
import { onShellStorage, readShell, SHELL_EVENT, writeShell } from "./shellV2Logic";
import { writeSkin } from "./skin";
import { useSkin } from "./useSkin";
import { PhoneMockChatFrame } from "./PhoneMockChatFrame";

const subscribeShell = (notify: () => void) => {
  const onStorage = (event: StorageEvent) => { onShellStorage(event); notify(); };
  window.addEventListener(SHELL_EVENT, notify);
  window.addEventListener("storage", onStorage);
  window.addEventListener("resize", notify);
  return () => {
    window.removeEventListener(SHELL_EVENT, notify);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("resize", notify);
  };
};

// E1 (docs/PLAN_ANDROID_END_STATE.md): the whole phone UI. The Trinity (Overlord, RiffBot, Bugs; idea-463) plus an opened Buddy, one chat each, no desktop chrome and no way back to it.
// Chats are the existing AgentDrawer in chatOnly mode, so Timeline, composer and needs-you handling are reused, not forked.

type Props = {
  /** Squads the phone can pick between (Unassigned already filtered out). */
  views: TeamView[];
  folders?: FolderDef[];
  /** False while the initial /api/teams registry load has not settled yet. */
  teamsLoaded?: boolean;
  /** True when the initial /api/teams load failed and no project list has settled yet. */
  teamsError?: boolean;
  /** Re-runs the /api/teams load from the Retry button. */
  onRetryTeams?: () => Promise<boolean> | void;
  /** False while the initial runner roster snapshot has not arrived yet. */
  rosterLoaded?: boolean;
  view: TeamView | undefined;
  onSquad: (id: string) => void;
  ownerCanFlip?: boolean;
  runnerConn: RunnerConn;
  /** Bumped by App on each popstate so PhoneCockpit can hold URL sync until it lands the pop. */
  navGen?: number;
  /** Top-right 🐞 Log Bug pill. E3 passes PhoneBugSheet's trigger here. */
  bugSlot?: ReactNode;
  onConference?: (opts?: { replace?: boolean }) => void;
  /** `⋯` drawer slot for "Pair Another Device / Paired Devices". E4b fills it. */
  pairSlot?: ReactNode;
  onSuccessor: OpenSuccessor;
  onHandoffCreated: (id: string) => void;
  onSpinUp: (pin: Pin, profile?: string) => void;
  onSpinUpOverlord: (view: TeamView, profileName?: string) => void;
  overlordBusy?: boolean;
  /** Why the last Overlord start failed, and for which project. */
  overlordError?: { squadId: string; message: string } | null;
  onSettings?: () => void;
};

const SURFACE_LABEL: Record<PhoneSurface, string> = { overlord: "Overlord", riffbot: "RiffBot", bugs: "Bugs", buddy: "Buddy", decide: "Decide" };

const buddyOf = (view: TeamView | undefined, laneId: string | null): Member | null => {
  if (!view || !laneId) return null;
  const l = view.lanes.find((x) => x.lane.id.toLowerCase() === laneId.toLowerCase());
  return l?.brainstorm ?? l?.lead ?? null;
};

// Track the last consumed module-level openBuddy request so project/mode changes and remounts never replay it.
let lastHandledBuddyRequest: BuddyRequest = null;

type RestartState = { phase: "idle" | "confirm" | "busy" | "done"; msg?: string };

/** Restart states a phone Abort can still call back (vs restart abort refuses once it is firing). */
const ABORTABLE = new Set(["queued", "requested", "draining", "ready"]);
const ACTIVE = new Set([...ABORTABLE, "firing"]);
const HOST_RESTART_URL = "/__vibesquad/restart-host";

async function hostRestartCall(method: "GET" | "POST" | "DELETE", body?: unknown, queryId?: string): Promise<{ ok: boolean; error?: string; request?: HostRestartReq }> {
  const url = method === "DELETE" && queryId ? `${HOST_RESTART_URL}?id=${encodeURIComponent(queryId)}` : HOST_RESTART_URL;
  const r = await fetch(url, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as { ok: boolean; error?: string; request?: HostRestartReq };
}

/**
 * Restart Runner (runner only, the existing owner-only route also used by Settings) and Restart Host (server & runner):
 * an owner-only restart request through the coordinated drain (POST /__vibesquad/restart-host), live queued / draining /
 * firing status, and Abort (DELETE) while it can still be called back.
 */
function RestartHost({ hostRestart }: { hostRestart?: HostRestartReq }) {
  const [s, setS] = useState<RestartState>({ phase: "idle" });
  const [h, setH] = useState<RestartState>({ phase: "idle" });
  const [local, setLocal] = useState<{ req: HostRestartReq; hostKey: string } | undefined>(undefined);
  const hostKey = hostRestartKey(hostRestart);
  // Read the key at stamp time (after awaits), not the render-time closure: a status refresh may have advanced the prop meanwhile.
  const hostKeyRef = useRef(hostKey);
  hostKeyRef.current = hostKey;
  const setReq = (r: HostRestartReq) => setLocal({ req: r, hostKey: hostKeyRef.current });
  const live = pickLiveRestart(local, hostRestart);
  const liveState = live && ACTIVE.has(live.state) ? live.state : null;
  useEffect(() => {
    if (!liveState) return;
    let alive = true;
    const t = setInterval(() => {
      hostRestartCall("GET")
        .then((j) => alive && j.ok && setReq(j.request ?? null))
        .catch(() => {});
    }, 5_000);
    return () => { alive = false; clearInterval(t); };
  }, [liveState, hostKey]);
  const run = async () => {
    setS({ phase: "busy" });
    try {
      const r = await fetch("/__vibesquad/restart-runner", { method: "POST" });
      const j = (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as { ok: boolean; error?: string; deferred?: boolean; busy?: string[] };
      setS({ phase: "done", msg: !j.ok ? `Failed: ${j.error ?? "unknown"}` : j.deferred ? `Runner restarts once ${j.busy?.length || "the"} busy agent(s) finish` : "Runner restarted" });
    } catch (e) {
      setS({ phase: "done", msg: `Failed: ${String((e as Error)?.message ?? e)}` });
    }
  };
  const host = async (method: "POST" | "DELETE", id?: string | null) => {
    const reqId = typeof id === "string" ? id : "";
    if (method === "DELETE" && !reqId) {
      setH({ phase: "done", msg: "Failed: that restart already ended" });
      return;
    }
    setH({ phase: "busy" });
    try {
      const j = await hostRestartCall(method, method === "POST" ? { mode: "urgent" } : { id: reqId }, method === "DELETE" ? reqId : undefined);
      if (j.ok) setReq(j.request ?? null);
      setH({ phase: "done", msg: !j.ok ? `Failed: ${j.error ?? "unknown"}` : method === "DELETE" ? "Host restart aborted" : "Host restart requested" });
    } catch (e) {
      setH({ phase: "done", msg: `Failed: ${String((e as Error)?.message ?? e)}` });
    }
  };
  return (
    <div className="phone-restart" data-testid="phone-restart">
      {s.phase === "confirm" ? (
        <>
          <p className="muted small">Nothing is cancelled: restarts now if no agent is busy, else once they finish.</p>
          <button type="button" className="btn small" data-testid="phone-restart-confirm" onClick={() => void run()}>Restart now</button>{" "}
          <button type="button" className="btn ghost small" onClick={() => setS({ phase: "idle" })}>Cancel</button>
        </>
      ) : (
        <button type="button" className="btn ghost" data-testid="phone-restart-btn" disabled={s.phase === "busy"} onClick={() => setS({ phase: "confirm" })}>
          {s.phase === "busy" ? "Restarting…" : "Restart Runner"}
        </button>
      )}
      {s.msg && <div className="muted small" role="status" data-testid="phone-restart-result">{s.msg}</div>}
      {h.phase === "confirm" ? (
        <>
          <p className="muted small" data-testid="phone-restart-host-warn">Drains active leads and restarts both server & runner</p>
          <button type="button" className="btn small" data-testid="phone-restart-host-confirm" onClick={() => void host("POST")}>Confirm</button>{" "}
          <button type="button" className="btn ghost small" data-testid="phone-restart-host-cancel" onClick={() => setH({ phase: "idle" })}>Cancel</button>
        </>
      ) : (
        <button type="button" className="btn ghost" data-testid="phone-restart-host-btn" disabled={h.phase === "busy" || Boolean(liveState)} onClick={() => setH({ phase: "confirm" })}>
          {h.phase === "busy" ? "Working…" : "Restart Host (Server & Runner)"}
        </button>
      )}
      {liveState && (
        <div className="muted small" role="status" data-testid="phone-restart-host-status">
          {restartStateLabel(liveState) ?? liveState}
          {ABORTABLE.has(liveState) && (
            <>
              {" "}
              <button type="button" className="btn ghost small" data-testid="phone-restart-host-abort" disabled={h.phase === "busy"} onClick={() => void host("DELETE", live?.id)}>Abort</button>
            </>
          )}
        </div>
      )}
      {h.msg && <div className="muted small" role="status" data-testid="phone-restart-host-result">{h.msg}</div>}
    </div>
  );
}

const TEAMS_ERROR_TEXT = "Couldn't load your projects. Check the connection, then Retry projects.";

function Empty({ what, hint, error, action, busy, busyLabel = "Starting…", ariaDisabled = false, onAction }: { what: string; hint?: string; error?: string; action: string; busy?: boolean; busyLabel?: string; ariaDisabled?: boolean; onAction?: () => void }) {
  return (
    <div className="phone-empty" data-testid="phone-empty">
      <p>{what}</p>
      {hint && <p className="muted small">{hint}</p>}
      {error && <p className="small" role="alert">{error}</p>}
      {onAction && (
        <button
          type="button"
          className="btn"
          disabled={ariaDisabled ? undefined : busy}
          aria-disabled={ariaDisabled && busy ? "true" : undefined}
          onClick={ariaDisabled && busy ? undefined : onAction}
        >
          {busy ? busyLabel : action}
        </button>
      )}
    </div>
  );
}

type HostStatus = { hostLabel?: string; headless?: boolean; restartRequest?: { id?: string | null; state: string; summary?: string } | null; relay?: { running?: boolean; connected?: boolean } | null };

/** H1: host label / headless / relay / restart window from /api/auth/status; once on mount, then every 30s only while the ⋯ drawer is open. */
function useHostStatus(open: boolean): HostStatus | null {
  const [st, setSt] = useState<HostStatus | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/auth/status")
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => alive && j && setSt(j as HostStatus))
        .catch(() => {});
    load();
    if (!open) return () => { alive = false; };
    const t = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, [open]);
  return st;
}

const NO_FOLDERS: FolderDef[] = [];
const PHONE_TAB_SESSION_KEY = "vs.phone.shellTab";

function readSavedPhoneTab(): ShellV2PhoneTab | null {
  try {
    const value = sessionStorage.getItem(PHONE_TAB_SESSION_KEY);
    return value === "Home" || value === "Chat" || value === "Timeline" || value === "Try" || value === "Needs" ? value : null;
  } catch {
    return null;
  }
}

function writeSavedPhoneTab(tab: ShellV2PhoneTab): void {
  try { sessionStorage.setItem(PHONE_TAB_SESSION_KEY, tab); } catch { /* ignore storage errors */ }
}

function isFeatureFromTimelineHistory(agentId: string | null): boolean {
  if (typeof history === "undefined" || !history.state?.phoneFeatureFromTimeline) return false;
  const route = resolveTabKind(agentId);
  return route?.kind === "feature" && Boolean(route.featureKey?.trim());
}

function initialPhoneLocation(shellV2: boolean): { utility: "Home" | "Timeline" | "Try" | null; decide: boolean } {
  if (!shellV2) return { utility: null, decide: false };
  if (typeof location !== "undefined") {
    const params = new URLSearchParams(location.search);
    if (params.get("agent")?.trim()) return { utility: null, decide: false };
    if (params.get("view") === "decisions" || params.get("focus") === "needs-you") return { utility: null, decide: true };
    if (params.get("focus") === "usage") return { utility: null, decide: false };
  }
  const saved = readSavedPhoneTab();
  if (saved === "Needs") return { utility: null, decide: true };
  if (saved === "Chat") return { utility: null, decide: false };
  if (saved === "Timeline") return { utility: "Timeline", decide: false };
  if (saved === "Try") return { utility: "Try", decide: false };
  return { utility: "Home", decide: false };
}

export function PhoneCockpit({ views, folders = NO_FOLDERS, teamsLoaded = true, teamsError = false, onRetryTeams, rosterLoaded = true, view, onSquad, ownerCanFlip, runnerConn, navGen = 0, bugSlot, onConference, pairSlot, onSuccessor, onHandoffCreated, onSpinUp, onSpinUpOverlord, overlordBusy = false, overlordError, onSettings }: Props) {
  const needsYou = view?.needsYou ?? 0;
  useDecisionRefresh();
  const proposalCount = Object.values(useProposalCounts()).reduce((a, b) => a + b, 0);
  const [hasWaivers, setHasWaivers] = useState(false);
  const ownerActions = useOwnerActionItems().length + proposalCount;
  const teamIds = useMemo(() => views.map((v) => v.team.id), [views]);
  // A failed or incomplete proposal feed keeps Decide reachable so its error and Retry are never hidden (R3 M).
  const proposalStatus = useProposalStatus(teamIds);
  const feedError = proposalStatus === "error" || proposalStatus === "incomplete";
  const classicDecideBadge: number | string | undefined = feedError
    ? formatDecideCount(ownerActions, 0, true)
    : ownerActions > 0 ? ownerActions : undefined;
  const teamName = (id: string) => views.find((v) => v.team.id === id)?.team.name ?? id;
  const [vibe] = usePref("app.vibe");
  const savedShell = useSyncExternalStore(subscribeShell, readShell, () => "v2" as const);
  const shellV2 = vibe === "boring" && savedShell === "v2";
  const [utilityTab, setUtilityTab] = useState<"Home" | "Timeline" | "Try" | null>(() => initialPhoneLocation(shellV2).utility);
  const [earlierWorkOpen, setEarlierWorkOpen] = useState(false);
  const [earlierAgentId, setEarlierAgentId] = useState<string | null>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const utilityTabRef = useRef<"Home" | "Timeline" | "Try" | null>(utilityTab);
  utilityTabRef.current = utilityTab;
  const surfaceRef = useRef<PhoneSurface>("overlord");
  const prevBeforeDecideRef = useRef<{ utility: "Home" | "Timeline" | "Try" | null; surface: Exclude<PhoneSurface, "decide"> }>({ utility: null, surface: "overlord" });
  const [pendingTryItem, setPendingTryItem] = useState<{ projectId: string; key: string } | null>(null);
  const attention = useCockpitAttention(views, shellV2, folders);
  const decideScope = useDecisionScope(views, folders, null);
  const pick = useCallback((s: PhoneSurface) => {
    if (s === "decide" && (utilityTabRef.current !== null || surfaceRef.current !== "decide")) {
      prevBeforeDecideRef.current = {
        utility: utilityTabRef.current,
        surface: surfaceRef.current === "decide" ? "overlord" : surfaceRef.current,
      };
    }
    setUtilityTab(null);
    setPendingTryItem(null);
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    featureFromTimelineRef.current = false;
    setFinishedWorkerNote(null);
    setBoringShownAgent(null);
    setCouncilAsk(null);
    setSurface(s);
    setMenu(false);
    setSquadMenu(false);
    if (shellV2) writeSavedPhoneTab(s === "decide" ? "Needs" : "Chat");
    if (s !== "decide" && typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      let changed = false;
      if (params.get("view") === "decisions") { params.delete("view"); changed = true; }
      if (params.get("focus") === "needs-you") { params.delete("focus"); changed = true; }
      if (changed) {
        const qs = params.toString();
        history.replaceState(history.state, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
      }
    }
  }, [shellV2]);
  const [chatAskReveal, setChatAskReveal] = useState<RailReveal>();
  const chatAskRevealSeq = useRef(0);
  const openDecisionsRef = useRef<readonly DecisionItem[]>([]);
  useEffect(() => {
    const onOpenDecide = (event: Event) => {
      const detail = (event as CustomEvent<{ askId?: string | null }>).detail;
      const askId = typeof detail?.askId === "string" ? detail.askId.trim() : "";
      const go = () => {
        const target = getDecideTarget();
        const isChatOffer = Boolean(target.chatAsk && target.askId === askId);
        const canDecideNow = getDeviceRole() === "owner" && !getLocalReadOnly();
        if (askId && !isChatOffer && canRouteAskToOneChat(askId, openDecisionsRef.current, canDecideNow)) {
          if (target.askId === askId) clearDecideTarget();
          setAttentionAgentId(undefined);
          pick("overlord");
          setChatAskReveal({ id: askId, n: ++chatAskRevealSeq.current });
          return;
        }
        if (typeof history !== "undefined" && typeof location !== "undefined") {
          const params = new URLSearchParams(location.search);
          if (params.has("agent")) {
            params.delete("team");
            params.delete("agent");
            params.set("view", "decisions");
            const qs = params.toString();
            const base = withoutPhoneLayers(history.state);
            history.pushState(base, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
          }
        }
        setAttentionAgentId(undefined);
        pick("decide");
      };
      // Never unmount PhoneTimeline in the same commit as another screen's pushState while a sheet is open.
      if (typeof window !== "undefined" && typeof history !== "undefined" && history.state?.__vsPvPartSheet && activeTabRef.current === "Timeline") {
        window.addEventListener("popstate", () => {
          if (history.state?.__vsPvPartSheet) return;
          go();
        }, { once: true });
        history.back();
        return;
      }
      go();
    };
    window.addEventListener(OPEN_DECIDE_EVENT, onOpenDecide);
    return () => window.removeEventListener(OPEN_DECIDE_EVENT, onOpenDecide);
  }, [pick]);
  const [attentionAgentId, setAttentionAgentId] = useState<string>();
  const attentionAgent = view?.members.find(({ agent }) => agent.id === attentionAgentId)?.agent;
  const [undoHost, setUndoHost] = useState<HTMLDivElement | null>(null);
  const needsPanelRef = useRef<HTMLDivElement>(null);
  const proposalBusyCountRef = useRef(0);
  const [proposalBusy, setProposalBusy] = useState(false);
  const [decisionUndo, setDecisionUndo] = useState<{ text: string; head: string; answer: string; join: string; ask: string; multi: boolean; canUndo: boolean } | null>(null);
  const deviceRole = useDeviceRole();
  const localReadOnly = useLocalReadOnly();
  const isReadOnly = localReadOnly || deviceRole === "read-only";
  const canEditFolders = deviceRole === "owner" && !localReadOnly;
  const [parkedApprovalError, setParkedApprovalError] = useState<{ label: string; error: string } | null>(null);
  const activeApprovalsRef = useRef(new Map<string, PhoneApprovalActivity>());
  const [readOnlyCancelNotice, setReadOnlyCancelNotice] = useState<string | null>(null);
  const activeTabRef = useRef<ShellV2PhoneTab>("Home");
  const onProposalBusyChange = useCallback((active: boolean) => {
    proposalBusyCountRef.current = Math.max(0, proposalBusyCountRef.current + (active ? 1 : -1));
    setProposalBusy(proposalBusyCountRef.current > 0);
  }, []);
  const onProposalSendError = useCallback((label: string, error: string) => {
    if (activeTabRef.current !== "Needs") setParkedApprovalError({ label, error });
  }, []);
  const onNeedsProposalActivityChange = useCallback((activity: PhoneApprovalActivity | null, key: string) => {
    if (activity) {
      activeApprovalsRef.current.set(key, activity);
      return;
    }
    if (getLocalReadOnly() || getDeviceRole() === "read-only") return;
    activeApprovalsRef.current.delete(key);
  }, []);
  const phoneApprovalValue = useMemo(() => (shellV2 ? {
    undoHost,
    renderConfirm: (label: string, onApply: () => void, onCancel: () => void, onSlideActiveChange?: (active: boolean) => void) => (
      <PhoneActionConfirmation title={`Approve ${label}`} label="Confirm approval"
        disabled={localReadOnly || deviceRole === "read-only"} onConfirm={onApply} onCancel={onCancel} cancelRef={null} onSlideActiveChange={onSlideActiveChange} children={null} />
    ),
    onBusyChange: onProposalBusyChange,
    onSendError: onProposalSendError,
  } : null), [shellV2, undoHost, localReadOnly, deviceRole, onProposalBusyChange, onProposalSendError]);
  const needsPhoneApprovalValue = useMemo(() => (phoneApprovalValue ? {
    ...phoneApprovalValue,
    onActivityChange: onNeedsProposalActivityChange,
  } : null), [phoneApprovalValue, onNeedsProposalActivityChange]);
  const [surface, setSurface] = useState<PhoneSurface>(() => {
    if (shellV2) return initialPhoneLocation(true).decide ? "decide" : "overlord";
    return defaultSurface(needsYou);
  });
  surfaceRef.current = surface;
  const prevShellV2 = useRef(shellV2);
  useEffect(() => {
    if (shellV2 && !prevShellV2.current && (surface === "riffbot" || surface === "bugs")) {
      setSurface("overlord");
    }
    prevShellV2.current = shellV2;
  }, [shellV2, surface]);
  const [buddyTarget, setBuddyTarget] = useState<{ teamId: string; laneId: string } | null>(null);
  const currentTeamId = view?.team.id ?? null;
  const buddyLane = buddyTarget && currentTeamId && buddyTarget.teamId.toLowerCase() === currentTeamId.toLowerCase()
    ? buddyTarget.laneId
    : null;
  const setBuddyLane = useCallback((laneId: string | null) => {
    setBuddyTarget(laneId && currentTeamId ? { teamId: currentTeamId, laneId } : null);
  }, [currentTeamId]);
  const [workerAgentId, setWorkerAgentId] = useState<string | null>(() => {
    if (typeof location === "undefined") return null;
    return new URLSearchParams(location.search).get("agent")?.trim() || null;
  });
  const [workerTeamParam, setWorkerTeamParam] = useState<string | null>(() => {
    if (typeof location === "undefined") return null;
    return new URLSearchParams(location.search).get("team")?.trim() || null;
  });
  const [workerFromDecide, setWorkerFromDecide] = useState(false);
  const [finishedWorkerNote, setFinishedWorkerNote] = useState<string | null>(null);
  const workerFromDecideRef = useRef(false);
  workerFromDecideRef.current = workerFromDecide;
  const [initialFeatureFromTimeline] = useState(() => isFeatureFromTimelineHistory(workerAgentId));
  const featureFromTimelineRef = useRef(initialFeatureFromTimeline);
  const [menu, setMenu] = useState(false);
  const quotaWarningCount = usePhoneQuotaWarnings();
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  usePhoneBackLayer(menu, () => {
    setMenu(false);
    moreBtnRef.current?.focus();
  });
  useEffect(() => {
    if (!menu) return;
    const isInside = (target: EventTarget | null) => {
      if (!(target instanceof Node)) return false;
      if (drawerRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return true;
      const el = target instanceof Element ? target : target.parentElement;
      return !!el?.closest(".modal-back, .modal, [role='dialog'], [aria-modal='true']");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      setMenu(false);
      moreBtnRef.current?.focus();
    };
    let down: { x: number; y: number; pointerId: number } | null = null;
    const onPointerDown = (e: PointerEvent) => {
      if (isInside(e.target)) { down = null; return; }
      down = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
    };
    const onPointerCancel = () => { down = null; };
    const onPointerUp = (e: PointerEvent) => {
      if (isInside(e.target)) { down = null; return; }
      const d = down;
      down = null;
      if (d && d.pointerId === e.pointerId && Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 12) return;
      // Close on pointerup so disabled outside controls (which emit no click) still dismiss the drawer,
      // while letting the trailing click pass through once to any enabled control underneath.
      setMenu(false);
    };
    const onOutsideClick = (e: MouseEvent) => {
      if (isInside(e.target)) return;
      setMenu(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointercancel", onPointerCancel, true);
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("click", onOutsideClick, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointercancel", onPointerCancel, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("click", onOutsideClick, true);
    };
  }, [menu]);
  const [councilAsk, setCouncilAsk] = useState<{ agentId: string; teamId: string; messages: ContextMsg[] | null } | null>(null);
  const closeCouncilAsk = useCallback((ask?: CouncilAsk) => {
    setCouncilAsk(null);
    if (ask) {
      pick("riffbot");
      return;
    }
    moreBtnRef.current?.focus();
  }, [pick]);
  const openPhoneCouncil = useCallback((agentId: string, teamId: string) => {
    setMenu(false);
    const entry = { agentId, teamId, messages: null as ContextMsg[] | null };
    setCouncilAsk(entry);
    const show = (messages: ContextMsg[]) => setCouncilAsk((cur) => (cur === entry ? { ...cur, messages } : cur));
    void riffBotMessages(agentId).then(show, () => show([]));
  }, []);
  useEffect(() => {
    if (councilAsk && view?.team.id && councilAsk.teamId !== view.team.id) {
      setCouncilAsk(null);
    }
  }, [councilAsk, view?.team.id]);
  const cockpitRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLElement>(null);
  // idea-2801: the squad menu and ⋯ drawer anchor to the real bottom edge of the bar, whatever its height (safe-area, wrapped bug pill).
  // Also measure the bottom tab bar height so the scrollable project menu never covers it.
  useLayoutEffect(() => {
    const bar = barRef.current;
    const root = cockpitRef.current;
    if (!bar || !root) return;
    const tabs = root.querySelector<HTMLElement>(".shell-v2-phone-tabs, .phone-tabs");
    const sync = () => {
      root.style.setProperty("--phone-bar-bottom", `${bar.offsetTop + bar.offsetHeight}px`);
      const tabsEl = root.querySelector<HTMLElement>(".shell-v2-phone-tabs, .phone-tabs");
      if (tabsEl) root.style.setProperty("--phone-tabs-height", `${tabsEl.offsetHeight}px`);
    };
    sync();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(sync);
    ro.observe(bar, { box: "border-box" }); // sync() reads offsetHeight (border box)
    if (tabs) ro.observe(tabs, { box: "border-box" });
    return () => ro.disconnect();
  }, [shellV2]);
  const [squadMenu, setSquadMenu] = useState(false);
  const [projectSort, setProjectSort] = useState<PhoneProjectSort>(readPhoneProjectSort);
  const [openSquadFolders, setOpenSquadFolders] = useState<Record<string, boolean>>({});
  const [moveTarget, setMoveTarget] = useState<string | null>(null);
  const [folderPending, setFolderPending] = useState(false);
  const [folderError, setFolderError] = useState("");
  const [folderStatus, setFolderStatus] = useState("");
  const folderSaving = useRef(false);
  const moveTargetTeam = moveTarget ? (views.find((v) => v.team.id === moveTarget)?.team ?? null) : null;
  usePhoneBackLayer(squadMenu, () => {
    if (folderSaving.current) return false;
    setSquadMenu(false);
  });
  usePhoneBackLayer(squadMenu && moveTargetTeam !== null, () => {
    if (folderSaving.current) return false;
    setMoveTarget(null);
    setFolderError("");
  });
  useEffect(() => {
    if (!squadMenu) {
      setMoveTarget(null);
      setFolderError("");
      setFolderStatus("");
    }
  }, [squadMenu]);
  const saveFolderOp = async (op: FolderOp, after?: () => void): Promise<boolean> => {
    if (!canEditFolders || folderSaving.current) return false;
    folderSaving.current = true;
    setFolderPending(true);
    setFolderError("");
    setFolderStatus("");
    try {
      // Same save path and revision guard as ShellV2ProjectRail.tsx.
      const { revision } = snapshotTeams();
      if (revision === "unknown") {
        await refreshTeams();
        setFolderError("Project settings were refreshed. Try again.");
        return false;
      }
      const result = await patchTeamsFolder(op, revision);
      if (!result.ok) {
        await refreshTeams();
        setFolderError(result.error || "Could not update project folders.");
        return false;
      }
      after?.();
      return true;
    } finally {
      folderSaving.current = false;
      setFolderPending(false);
    }
  };
  const moveProjectToFolder = async (team: TeamDef, folder: string | null): Promise<boolean> => {
    if (folderSaving.current) return false;
    if ((team.folder ?? null) === folder) {
      setMoveTarget(null);
      setFolderError("");
      return false;
    }
    const ok = await saveFolderOp(
      { op: "setTeamFolder", teamId: team.id, folder },
      () => setLastFolder(team.id, team.folder ?? null),
    );
    if (ok) setMoveTarget(null);
    return ok;
  };
  const sleepProject = async (team: TeamDef) => {
    if (!canEditFolders || folderSaving.current) return;
    let target = phoneSleepTargetFolder(folders);
    if (!target) {
      folderSaving.current = true;
      setFolderPending(true);
      setFolderError("");
      setFolderStatus("");
      try {
        const { revision } = snapshotTeams();
        if (revision === "unknown") {
          await refreshTeams();
          setFolderError("Project settings were refreshed. Try again.");
          return;
        }
        target = SLEEP_FOLDER_NAME;
        for (let n = 2; folders.some((f) => f.name === target); n++) target = `${SLEEP_FOLDER_NAME} ${n}`;
        const created = await patchTeamsFolder({ op: "createFolder", name: target, asleep: true }, revision);
        if (!created.ok) {
          await refreshTeams();
          setFolderError(created.error || "Could not update project folders.");
          return;
        }
        const moveRes = await patchTeamsFolder(
          { op: "setTeamFolder", teamId: team.id, folder: target },
          snapshotTeams().revision,
        );
        if (!moveRes.ok) {
          await refreshTeams();
          setFolderError(moveRes.error || "Could not update project folders.");
          return;
        }
        setLastFolder(team.id, team.folder ?? null);
        setFolderStatus(`${team.name} moved to ${target}`);
        return;
      } finally {
        folderSaving.current = false;
        setFolderPending(false);
      }
    }
    const ok = await moveProjectToFolder(team, target);
    if (ok) setFolderStatus(`${team.name} moved to ${target}`);
  };
  const wakeProject = async (team: TeamDef) => {
    await moveProjectToFolder(team, null);
  };
  const chooseProjectSort = (next: PhoneProjectSort) => {
    setProjectSort(next);
    writePhoneProjectSort(next);
  };
  const profilesState = useProfiles();
  const [preferredProfile, setPreferredProfile] = useState(() => getLastBrainstormProfile(""));
  const [stagedDefault, setStagedDefault] = useState<string | null>(null);
  const [providerPicker, setProviderPicker] = useState<{ agentId: string; provider: string } | null>(null);
  const [switchError, setSwitchError] = useState("");
  const [switching, setSwitching] = useState(false);
  const switchInFlight = useRef(false);
  const host = useHostStatus(menu);

  const providerChoices = coordinatorSwitchChoices(profilesState, "brainstorm", "", preferredProfile);
  const stagedDefaultChoice = providerChoices.find(choice => choice.profile.provider === stagedDefault);
  const defaultProv = selectCoordinator(providerChoices, preferredProfile)?.profile.provider;
  const chooseDefaultProfile = (name: string) => {
    setPreferredProfile(name);
    setStagedDefault(null);
    setLastBrainstormProfile(name);
  };
  const brainstormProfile = (lane: string) =>
    selectCoordinator(coordinatorSwitchChoices(profilesState, "brainstorm", lane), undefined, defaultProv)?.name;

  const workerAgentIdRef = useRef<string | null>(workerAgentId);
  workerAgentIdRef.current = workerAgentId;
  const workerTeamParamRef = useRef<string | null>(workerTeamParam);
  workerTeamParamRef.current = workerTeamParam;
  const pendingPopFocusRef = useRef<"worker" | "decide" | "chat" | null>(null);
  const [popFocusSeq, setPopFocusSeq] = useState(0);
  const [retryingTeams, setRetryingTeams] = useState(false);
  const [retrySettledSeq, setRetrySettledSeq] = useState(0);
  const retryInFlight = useRef(false);
  const retryFocusPendingRef = useRef(false);
  const retrySucceededRef = useRef(false);
  const handleRetryTeams = () => {
    if (!onRetryTeams || retryInFlight.current) return;
    retryInFlight.current = true;
    retrySucceededRef.current = false;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    retryFocusPendingRef.current = Boolean(active?.matches?.('[data-testid="phone-teams-retry"], .phone-empty .btn'));
    setRetryingTeams(true);
    Promise.resolve(onRetryTeams()).then(
      (ok) => {
        if (ok === true) retrySucceededRef.current = true;
        else retryFocusPendingRef.current = false;
      },
      () => { retryFocusPendingRef.current = false; },
    ).finally(() => {
      retryInFlight.current = false;
      setRetryingTeams(false);
      setRetrySettledSeq((n) => n + 1);
    });
  };
  const navGen0 = useRef(navGen);
  const [landedGen, setLandedGen] = useState(navGen);

  // Mirror the opened worker chat to App's URL sync so ?team=&agent= stays intact and Back works.
  useEffect(() => {
    if (!shellV2) return;
    setBoringShownAgent(workerAgentId);
  }, [shellV2, workerAgentId]);
  useEffect(() => {
    if (!shellV2 || !navGen || navGen === navGen0.current) return;
    setLandedGen(navGen);
  }, [shellV2, navGen]);
  useEffect(() => {
    setBoringLandedGen(shellV2 ? landedGen : undefined);
  }, [shellV2, landedGen]);
  useEffect(() => () => {
    setBoringShownAgent(undefined);
    setBoringLandedGen(undefined);
  }, []);

  // Keep phone worker chat and surface in sync with browser Back/Forward.
  useEffect(() => {
    if (!shellV2) return;
    const onPop = (e: PopStateEvent) => {
      if (isPhoneBackPop(e)) return;
      const params = new URLSearchParams(location.search);
      const nextAgent = params.get("agent")?.trim() || null;
      const nextTeam = params.get("team")?.trim() || null;
      const urlDecide = params.get("view") === "decisions" || params.get("focus") === "needs-you";
      setFinishedWorkerNote(null);
      if (nextAgent) {
        const changed = nextAgent !== workerAgentIdRef.current || nextTeam !== workerTeamParamRef.current;
        setUtilityTab(null);
        setWorkerAgentId(nextAgent);
        setWorkerTeamParam(nextTeam);
        setWorkerFromDecide(Boolean(history.state?.phoneWorkerFromDecide));
        featureFromTimelineRef.current = isFeatureFromTimelineHistory(nextAgent);
        setSurface((cur) => (cur === "decide" ? "overlord" : cur));
        if (changed) {
          pendingPopFocusRef.current = "worker";
          setPopFocusSeq((n) => n + 1);
        }
      } else if (workerAgentIdRef.current) {
        const toDecide = workerFromDecideRef.current || urlDecide;
        const toTimeline = !toDecide && featureFromTimelineRef.current;
        setWorkerAgentId(null);
        setWorkerTeamParam(null);
        setBoringShownAgent(null);
        setWorkerFromDecide(false);
        featureFromTimelineRef.current = false;
        if (toTimeline) {
          setUtilityTab("Timeline");
          writeSavedPhoneTab("Timeline");
        } else {
          setUtilityTab(null);
          if (toDecide) {
            setSurface("decide");
            writeSavedPhoneTab("Needs");
          } else {
            setSurface((cur) => (cur === "decide" ? "overlord" : cur));
            writeSavedPhoneTab("Chat");
          }
        }
        pendingPopFocusRef.current = toDecide ? "decide" : "chat";
        setPopFocusSeq((n) => n + 1);
      } else if (urlDecide) {
        if (utilityTabRef.current !== null || surfaceRef.current !== "decide") {
          prevBeforeDecideRef.current = {
            utility: utilityTabRef.current,
            surface: surfaceRef.current === "decide" ? "overlord" : surfaceRef.current,
          };
          setUtilityTab(null);
          setSurface("decide");
          writeSavedPhoneTab("Needs");
          pendingPopFocusRef.current = "decide";
          setPopFocusSeq((n) => n + 1);
        }
      } else if (utilityTabRef.current === null && surfaceRef.current === "decide") {
        const prev = prevBeforeDecideRef.current;
        if (prev.utility) {
          setUtilityTab(prev.utility);
          setSurface(prev.surface);
          writeSavedPhoneTab(prev.utility);
        } else {
          setSurface(prev.surface);
          writeSavedPhoneTab("Chat");
        }
        pendingPopFocusRef.current = "chat";
        setPopFocusSeq((n) => n + 1);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [shellV2]);

  // Move focus to a labelled non-editable target after browser Back/Forward without stealing composer focus.
  useEffect(() => {
    if (!popFocusSeq) return;
    const target = pendingPopFocusRef.current;
    pendingPopFocusRef.current = null;
    if (!target || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && active.matches("input, textarea, select, [contenteditable='true']")) return;
    const pickVisible = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el || !el.isConnected || el.closest("[hidden]")) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? el : null;
    };
    const el = target === "worker"
      ? pickVisible('[data-testid="phone-back-decide"]')
      : target === "decide"
        ? (pickVisible(".boring-one-decide-title") ?? pickVisible('[data-testid="boring-decision-desk"]'))
        : (pickVisible('[data-testid="phone-back-overlord"]') ?? pickVisible('.phone-tabs [role="tab"][aria-selected="true"]') ?? pickVisible('.shell-v2-phone-tabs [role="tab"][aria-selected="true"]'));
    el?.focus({ preventScroll: true });
  }, [popFocusSeq]);

  const stationRoute = shellV2 ? resolveTabKind(workerAgentId) : null;
  const stationId = stationRoute?.kind === "station" ? (stationRoute.stationId?.toLowerCase() ?? null) : null;
  const featureKey = stationRoute?.kind === "feature" ? (stationRoute.featureKey?.trim() || null) : null;
  const stationTarget: "Try" | "Home" | "Decide" | null =
    stationId === "try" ? "Try" : (stationId === "projects" || stationId === "home") ? "Home" : stationId === "decide" ? "Decide" : null;
  const requestedTeamView = useMemo(() => {
    if (!workerTeamParam) return null;
    return views.find((v) => v.team.id.toLowerCase() === workerTeamParam.toLowerCase()) ?? null;
  }, [workerTeamParam, views]);
  const requestedTeamKnown = !workerTeamParam || Boolean(requestedTeamView);
  const waitingForTeams = Boolean(shellV2 && workerAgentId && !teamsLoaded);
  const waitingForRoster = Boolean(shellV2 && workerAgentId && teamsLoaded && requestedTeamKnown && !rosterLoaded && runnerConn !== "down" && !stationTarget && !featureKey);

  // Resolve the opened worker (from Waiting in chat or ?agent= deep link) across all loaded squads.
  const workerMatch = useMemo(() => {
    if (!shellV2 || !workerAgentId || stationId || featureKey || !teamsLoaded) return null;
    if (workerTeamParam && !requestedTeamKnown) return null;
    for (const v of views) {
      const member = v.members.find((m) => m.agent.id === workerAgentId);
      if (member) return { view: v, member };
    }
    return null;
  }, [shellV2, workerAgentId, stationId, teamsLoaded, workerTeamParam, requestedTeamKnown, views]);

  // idea-3612: agent=station:<name> is never a worker. Open the phone's own screen (Try, Projects, Decide) when it has one;
  // otherwise open that project's Overlord chat (or Start Overlord) with no finished-worker note.
  const stationFallbackTargetView = requestedTeamView ?? view ?? null;
  const stationFallback = shellV2 && stationId && teamsLoaded && requestedTeamKnown && !waitingForRoster && (stationTarget || stationFallbackTargetView)
    ? { target: stationTarget, view: stationFallbackTargetView }
    : null;

  useEffect(() => {
    if (!stationFallback) return;
    const targetId = stationFallback.view?.team.id ?? null;
    if (targetId && view?.team.id.toLowerCase() !== targetId.toLowerCase()) {
      onSquad(targetId);
      return;
    }
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      params.delete("agent");
      if (stationFallback.target === "Decide") params.set("view", "decisions");
      else params.delete("view");
      if (targetId) params.set("team", targetId);
      const qs = params.toString();
      history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
    setBoringShownAgent(null);
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    featureFromTimelineRef.current = false;
    setFinishedWorkerNote(null);
    if (stationFallback.target === "Try" || stationFallback.target === "Home") {
      setUtilityTab(stationFallback.target);
      writeSavedPhoneTab(stationFallback.target);
    } else if (stationFallback.target === "Decide") {
      setUtilityTab(null);
      setSurface("decide");
      writeSavedPhoneTab("Needs");
    } else {
      setUtilityTab(null);
      setSurface("overlord");
      writeSavedPhoneTab("Chat");
    }
  }, [stationFallback, view?.team.id, onSquad]);

  // idea-3612: once teams and roster have loaded, a gone worker in a known project opens that project's Overlord chat (or Start Overlord).
  const workerFallbackView = shellV2 && workerAgentId && !stationId && !featureKey && teamsLoaded && rosterLoaded && !workerMatch && !workerFromDecide
    ? requestedTeamView
    : null;

  useEffect(() => {
    if (!workerFallbackView) return;
    const targetId = workerFallbackView.team.id;
    if (view?.team.id.toLowerCase() !== targetId.toLowerCase()) {
      onSquad(targetId);
      return;
    }
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      params.delete("agent");
      params.delete("view");
      params.set("team", targetId);
      const qs = params.toString();
      history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
    setBoringShownAgent(null);
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    featureFromTimelineRef.current = false;
    setUtilityTab(null);
    setSurface("overlord");
    setFinishedWorkerNote(targetId);
  }, [workerFallbackView, view?.team.id, onSquad]);

  // When a deep-linked worker or feature belongs to a different squad, align the selected squad pill.
  useEffect(() => {
    if (workerMatch && view?.team.id !== workerMatch.view.team.id) {
      onSquad(workerMatch.view.team.id);
    } else if (featureKey && requestedTeamView && view?.team.id !== requestedTeamView.team.id) {
      onSquad(requestedTeamView.team.id);
    }
  }, [workerMatch, featureKey, requestedTeamView, view?.team.id, onSquad]);

  const openWorker = (agentId: string, teamId: string, fromDecide = false, fromTimeline = false) => {
    const go = () => {
      setUtilityTab(null);
      setMenu(false);
      setSquadMenu(false);
      setFinishedWorkerNote(null);
      setWorkerFromDecide(fromDecide);
      featureFromTimelineRef.current = fromTimeline;
      setWorkerAgentId(agentId);
      setWorkerTeamParam(teamId);
      setBoringShownAgent(agentId);
      if (typeof history !== "undefined" && typeof location !== "undefined") {
        const params = new URLSearchParams(location.search);
        params.set("team", teamId);
        params.set("agent", agentId);
        params.delete("view");
        const next = `${location.pathname}?${params.toString()}${location.hash}`;
        const base = withoutPhoneLayers(history.state) ?? {};
        delete base.phoneWorkerFromDecide;
        delete base.phoneFeatureFromTimeline;
        history.pushState({
          ...base,
          phoneWorkerPushed: true,
          ...(fromDecide ? { phoneWorkerFromDecide: true } : {}),
          ...(fromTimeline ? { phoneFeatureFromTimeline: true } : {}),
        }, "", next);
      }
      if (view?.team.id !== teamId) onSquad(teamId);
      setSurface((cur) => (cur === "decide" ? "overlord" : cur));
    };
    // Never unmount PhoneTimeline in the same commit as another screen's pushState while a sheet is open.
    if (typeof window !== "undefined" && typeof history !== "undefined" && history.state?.__vsPvPartSheet && activeTabRef.current === "Timeline") {
      window.addEventListener("popstate", () => {
        if (history.state?.__vsPvPartSheet) return;
        go();
      }, { once: true });
      history.back();
      return;
    }
    go();
  };

  const closingWorker = useRef(false);
  const closeWorker = () => {
    // Opened from here: step back off its own entry, or the next Back would be dead. onPop closes the chat. A cold link has no entry behind it.
    if (closingWorker.current) return;
    if (shellV2 && history.state?.phoneWorkerPushed) {
      closingWorker.current = true;
      window.addEventListener("popstate", () => { closingWorker.current = false; }, { once: true });
      history.back();
      return;
    }
    const backToDecide = workerFromDecide;
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    featureFromTimelineRef.current = false;
    setBoringShownAgent(null);
    setUtilityTab(null);
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      params.delete("agent");
      if (backToDecide) params.set("view", "decisions");
      const qs = params.toString();
      history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
    setSurface(backToDecide ? "decide" : "overlord");
  };

  const projectOneChat = view?.team.controller === "one-chat";
  const coldOneChatLandedRef = useRef(false);
  useEffect(() => {
    setEarlierWorkOpen(false);
    setEarlierAgentId(null);
    setInboxOpen(false);
  }, [view?.team.id, projectOneChat]);
  useEffect(() => {
    if (!projectOneChat) return;
    setBuddyTarget(null);
    if (surface === "buddy" || surface === "riffbot" || surface === "bugs") {
      setSurface("overlord");
    }
  }, [projectOneChat, surface]);
  useEffect(() => {
    if (!shellV2 || !projectOneChat || utilityTab !== "Home" || coldOneChatLandedRef.current || readSavedPhoneTab() !== null) return;
    if (typeof location === "undefined") return;
    const params = new URLSearchParams(location.search);
    if (!params.get("team")?.trim() || params.get("view") === "decisions" || params.get("focus") === "needs-you") return;
    coldOneChatLandedRef.current = true;
    pick("overlord");
  }, [shellV2, projectOneChat, utilityTab, pick]);

  // Clear stale selected Buddy state whenever the active project changes; runs before the openBuddy effect so a current request for the new project is preserved.
  const prevTeamIdRef = useRef<string | null>(currentTeamId);
  useEffect(() => {
    const prev = prevTeamIdRef.current;
    prevTeamIdRef.current = currentTeamId;
    if (!prev || (currentTeamId && prev.toLowerCase() === currentTeamId.toLowerCase())) return;
    setBuddyTarget((cur) => (cur && currentTeamId && cur.teamId.toLowerCase() === currentTeamId.toLowerCase() ? cur : null));
    setSurface((cur) => (cur === "buddy" ? "overlord" : cur));
  }, [currentTeamId]);

  // E2's contract: openBuddy(laneId) (phoneCockpitLogic.ts) lands here.
  const req = useSyncExternalStore(subscribeBuddyRequest, getBuddyRequest);
  const bugs = phoneBugsSurface(view);
  useEffect(() => {
    if (!req) {
      lastHandledBuddyRequest = null;
      return;
    }
    if (!currentTeamId) return;
    if (req === lastHandledBuddyRequest) return;
    lastHandledBuddyRequest = req;
    setUtilityTab(null);
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    featureFromTimelineRef.current = false;
    setFinishedWorkerNote(null);
    if (projectOneChat) {
      setBuddyLane(null);
      setSurface("overlord");
    } else if (isBugsLane(bugs, req.laneId)) {
      // idea-463: the Bugs lane is a Trinity tab; never open it as a duplicate @<lane> Buddy tab.
      setSurface("bugs");
    } else {
      setBuddyLane(req.laneId);
      setSurface("buddy");
    }
    setMenu(false);
    // Only a new request re-routes; `bugs` and `projectOneChat` are read for that request only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req, currentTeamId]);

  // Leave a waiver-only tab when the last grant goes away. Other action
  // receipts still need their selected tab after approval.
  const hadWaivers = useRef(false);
  useEffect(() => {
    if (hadWaivers.current && !hasWaivers && !ownerActions && !feedError && surface === "decide") {
      setSurface(shellV2 ? "overlord" : defaultSurface(needsYou));
    }
    hadWaivers.current = hasWaivers;
  }, [hasWaivers, ownerActions, feedError, surface, needsYou, shellV2]);

  const shown = effectiveSurface(surface, buddyLane);
  const zones = skyZonesFor(view);
  // Direction is not a tab: it is a sub-view reached from the Needs you sheet, so the tab strip highlights Needs you.
  const activeTab = (shellV2 && utilityTab) || (workerAgentId && shellV2 ? "Chat" : shown === "decide" ? "Needs" : "Chat");
  activeTabRef.current = activeTab;
  const phoneTabHighlight: ShellV2PhoneTab =
    shellV2 && featureKey && featureFromTimelineRef.current ? "Timeline" : activeTab;
  const [tryCount, setTryCount] = useState<TryBadgeCount>(null);
  useEffect(() => {
    if (!shellV2 || activeTab === "Home" || activeTab === "Try" || tryCount !== null) return;
    const controller = new AbortController();
    fetchReturnDigest({ portfolio: true, signal: controller.signal }).then(digest => {
      if (controller.signal.aborted) return;
      const count = countToTry(digest);
      if (count !== null) setTryCount(count);
    }).catch(() => {});
    return () => controller.abort();
  }, [shellV2, activeTab, tryCount]);
  const tabKey = phoneTabHighlight.toLowerCase();
  const needsHidden = activeTab !== "Needs";
  const keepNeedsMounted = shellV2 && (!needsHidden || proposalBusy || Boolean(decisionUndo));
  useEffect(() => {
    if (!needsHidden) {
      setParkedApprovalError(null);
      return;
    }
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (typeof HTMLElement !== "undefined" && active instanceof HTMLElement && needsPanelRef.current?.contains(active)) {
      active.blur();
    }
  }, [needsHidden]);
  useEffect(() => {
    if (!keepNeedsMounted) {
      setDecisionUndo(null);
      return;
    }
    const root = needsPanelRef.current;
    if (!root) return;
    const sync = () => {
      const undoEl = root.querySelector('[data-testid="boring-decision-undo-msg"]');
      const sendEl = undoEl ? null : root.querySelector('[data-testid="boring-decision-sending-msg"]');
      const next = undoEl
        ? {
            text: undoEl.textContent?.trim() || "Sending answer…",
            head: undoEl.getAttribute("data-undo-head") ?? "",
            answer: undoEl.getAttribute("data-undo-answer") ?? "",
            join: undoEl.getAttribute("data-undo-join") ?? "",
            ask: undoEl.getAttribute("data-undo-ask") ?? "",
            multi: undoEl.getAttribute("data-undo-multi") === "1",
            canUndo: true,
          }
        : sendEl
          ? { text: sendEl.textContent?.trim() || "Sending…", head: "", answer: "", join: "", ask: "", multi: false, canUndo: false }
          : null;
      setDecisionUndo(prev => (
        prev?.text === next?.text && prev?.head === next?.head && prev?.canUndo === next?.canUndo ? prev : next
      ));
    };
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(root, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, [keepNeedsMounted]);
  // Move focus to a labelled target if Retry succeeded and removed the focused Retry button.
  useEffect(() => {
    if (!retryFocusPendingRef.current || retryInFlight.current || typeof document === "undefined") return;
    const active = document.activeElement;
    if (!teamsLoaded || teamsError) {
      // If the retry explicitly succeeded, keep waiting until updated props arrive (unless focus moved elsewhere).
      if (!retrySucceededRef.current) {
        retryFocusPendingRef.current = false;
      } else if (active && active !== document.body && active.isConnected && !active.matches('[data-testid="phone-teams-retry"], .phone-empty .btn')) {
        retryFocusPendingRef.current = false;
        retrySucceededRef.current = false;
      }
      return;
    }
    retryFocusPendingRef.current = false;
    retrySucceededRef.current = false;
    if (active && active !== document.body && active.isConnected) return;
    const pickVisible = (sel: string) => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el || !el.isConnected || el.closest("[hidden]") || el.hasAttribute("disabled")) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? el : null;
    };
    const target = workerAgentId
      ? pickVisible('[data-testid="phone-back-decide"]')
      : activeTab === "Needs"
        ? (pickVisible(".boring-one-decide-title") ?? pickVisible('[role="tab"][aria-selected="true"]') ?? pickVisible('[data-testid="phone-squad-pill"]'))
        : (pickVisible('[data-testid="phone-squad-pill"]') ?? pickVisible('[role="tab"][aria-selected="true"]'));
    target?.focus({ preventScroll: true });
  }, [retrySettledSeq, teamsLoaded, teamsError, workerAgentId, activeTab]);
  useEffect(() => {
    if (attention.canDecide) {
      activeApprovalsRef.current.clear();
      setReadOnlyCancelNotice(null);
      return;
    }
    if (isReadOnly && activeApprovalsRef.current.size > 0) {
      const cancelled = [...activeApprovalsRef.current.values()];
      activeApprovalsRef.current.clear();
      const first = cancelled[0];
      const reason = readOnlyCancelReason(first.state, { plainWords: true });
      setReadOnlyCancelNotice(
        cancelled.length === 1 && first.label && first.label !== "this proposal"
          ? `${first.label}: ${reason}`
          : reason,
      );
    }
  }, [attention.canDecide, isReadOnly]);
  const needsTabActive = shellV2 && attention.canDecide && activeTab === "Needs";
  const schedulerFeed = useSchedulerStatus(needsTabActive || (shellV2 && activeTab === "Home"));
  const phoneBlockedViews = needsTabActive
    ? views.filter(v => decideScope.visibleIds.has(v.team.id.toLowerCase()))
    : [];
  const phoneBlockedWork = phoneBlockedViews.flatMap(v => blockedWorkNeeds(v.team.id, schedulerFeed.status, v));
  const phoneBlockedUnknown = needsTabActive && phoneBlockedViews.length > 0 && (!schedulerFeed.status || schedulerFeed.error);
  const phoneHeldWork = needsTabActive
    ? views.flatMap(v => heldWorkNeeds(v.team.id, schedulerFeed.status, v))
    : [];
  const phoneHeldUnknown = needsTabActive && views.length > 0 && (!schedulerFeed.status || schedulerFeed.error);
  const [doneLogRev, setDoneLogRev] = useState(0);
  const awakeViews = useMemo(() => filterAwakeViews(views, folders), [views, folders]);
  const allOpenDecisions = useOpenDecisions();
  openDecisionsRef.current = allOpenDecisions;
  const orderedTeams = useMemo(() => views.map((v) => v.team), [views]);
  const knownFolders = useMemo(() => knownFolderNames(folders), [folders]);
  const decisionLatestTs = useMemo(() => latestDecisionTsByProject(allOpenDecisions), [allOpenDecisions]);
  const decisionCounts = useMemo(() => decisionCountsByProject(allOpenDecisions), [allOpenDecisions]);
  const groupedSquadViews = useMemo(
    () => groupPhoneViews(views, folders, projectSort, attention.counts, decisionLatestTs, decisionCounts),
    [views, folders, projectSort, attention.counts, decisionLatestTs, decisionCounts],
  );
  const phoneAllAttentionRows = useMemo(
    () => (needsTabActive ? needsYouRows(views, attention.now) : []),
    [needsTabActive, views, attention.now],
  );
  const phoneWaitingInChat = useMemo(() => {
    if (!needsTabActive) return [];
    const askersByProject = new Map<string, Set<string>>();
    for (const d of allOpenDecisions) {
      const asker = d.asker?.id ?? d.askerId;
      if (!asker) continue;
      const project = d.squad.toLowerCase();
      const askers = askersByProject.get(project) ?? new Set<string>();
      askers.add(asker);
      askersByProject.set(project, askers);
    }
    return phoneAllAttentionRows.filter(({ item, teamId, chatDecisionId }) =>
      isCountedAttention(item) && !chatDecisionId && item.kind !== "error"
      && (item.kind !== "label" || !askersByProject.get(teamId.toLowerCase())?.has(item.agent.id)));
  }, [needsTabActive, allOpenDecisions, phoneAllAttentionRows]);
  const phoneStoppedAgents = useMemo(
    () => phoneAllAttentionRows.filter(({ item }) => item.kind === "error"),
    [phoneAllAttentionRows],
  );
  // idea-3109 r12 H1: same Lead default as desktop (Opus -> Sol -> Neon); the Buddy provider preference never steers the Overlord.
  const canStartOverlord = !!view && !!overlordProfile(view, profilesState);
  const teamsLoadError = Boolean(!teamsLoaded && teamsError);
  const restartState = host?.restartRequest?.state ?? null;
  const health = hostHealthLine(runnerConn, host?.hostLabel, restartState);
  const dotHealth = teamsLoaded
    ? health
    : teamsLoadError
      ? { text: health.tone === "ok" ? `${host?.hostLabel || "Home PC"} · Can't reach projects` : health.text, tone: "bad" as const }
      : { text: health.tone === "ok" ? `${host?.hostLabel || "Home PC"} · Loading teams…` : health.text, tone: health.tone === "ok" ? "warn" as const : health.tone };
  const buddy = buddyOf(view, buddyLane);
  const laneRows = phoneLaneRows(view);
  const sbMissing = useStorybookMissing(view?.team.id ?? null);
  const activeMember = workerAgentId && shellV2
    ? workerMatch?.member
    : shown === "overlord" ? zones.overlord.member : shown === "riffbot" ? zones.riffbot.member : shown === "bugs" ? bugs.member : shown === "buddy" ? buddy : undefined;
  const activeProv = activeMember ? providerSpec(activeMember.agent.provider) : null;
  const phoneWhy = activeMember ? drawerSpawnWhy((activeMember.agent.labels ?? {}) as Record<string, string>, activeMember.agent.model, false) : "";
  const activeRole = activeMember?.kind;
  const activeLabels = activeMember?.agent.labels as Record<string, string> | undefined;
  const laneId = activeMember?.laneId || activeLabels?.lane || "";
  const activeProvider = activeMember?.agent.provider ?? "";
  const switchOptions = activeRole === "lead" || activeRole === "brainstorm"
    ? providerSwitchOptions(profilesState, activeLabels?.profile, activeRole, laneId)
    : [];
  const switchRows = activeRole === "lead" || activeRole === "brainstorm"
    ? coordinatorProviderRows(profilesState, activeRole, laneId, activeLabels?.profile)
    : [];
  const picker = providerPicker?.agentId === activeMember?.agent.id ? providerPicker : null;
  const currentProvider = normalizeProviderId(activeProvider);
  const hasDestination = switchOptions.some(option => option.provider !== currentProvider);
  const stagedTarget = picker?.provider ? resolveProviderSwitchTarget(switchOptions, activeProvider, picker.provider) : null;

  const onSwitchActiveProvider = async () => {
    if (activeMember?.kind !== "brainstorm" || !stagedTarget?.profile || switchInFlight.current) return;
    const nextProfile = stagedTarget.profile;
    switchInFlight.current = true;
    setSwitching(true);
    setSwitchError("");
    try {
      await triggerBrainstormRestart({
        agent: activeMember.agent,
        teamId: view?.team.id ?? activeLabels?.team ?? "",
        laneId,
        reason: "provider-switch",
        usedTokens: brainstormUsedTokens(activeMember.agent),
        profileName: nextProfile,
      });
      chooseDefaultProfile(nextProfile);
      setProviderPicker(null);
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : String(error));
    } finally {
      switchInFlight.current = false;
      setSwitching(false);
    }
  };

  const pickShellTab = (next: ShellV2PhoneTab) => {
    setAttentionAgentId(undefined);
    if (next === "Needs") pick("decide");
    else if (next === "Chat") pick(shown === "decide" ? "overlord" : shown);
    else {
      setWorkerAgentId(null);
      setWorkerFromDecide(false);
      featureFromTimelineRef.current = false;
      setFinishedWorkerNote(null);
      setBoringShownAgent(null);
      setPendingTryItem(null);
      setUtilityTab(next);
      writeSavedPhoneTab(next);
      setMenu(false);
      setSquadMenu(false);
    }
  };

  const skinOn = useSkin();
  const mockPhoneChat = shellV2 && skinOn;
  const [phoneTrafficSlot, setPhoneTrafficSlot] = useState<HTMLElement | null>(null);
  const phonePrompts = mockPhoneChat ? (
    <div className="shell-v2-right-prompts" role="group" aria-label="Chat prompts">
      <span className="shell-v2-right-traffic-slot" ref={setPhoneTrafficSlot} />
    </div>
  ) : undefined;
  // In the new look, keep the last chat surface mounted while browsing Needs you / Try / Projects
  // so timeline DOM, scroll position, and draft survive tab switches without re-fetching.
  const lastChatSurfaceRef = useRef<Exclude<PhoneSurface, "decide">>("overlord");
  if (shown !== "decide") lastChatSurfaceRef.current = shown;
  const chatShown = mockPhoneChat && shown === "decide" ? effectiveSurface(lastChatSurfaceRef.current, buddyLane) : shown;
  let body: ReactNode;
  let bodyAgentId: string | undefined;
  const backFromFeature = () => {
    if (closingWorker.current) return;
    if (shellV2 && history.state?.phoneWorkerPushed && history.state?.phoneFeatureFromTimeline) {
      closingWorker.current = true;
      window.addEventListener("popstate", () => { closingWorker.current = false; }, { once: true });
      history.back();
      return;
    }
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    setBoringShownAgent(null);
    featureFromTimelineRef.current = false;
    setUtilityTab("Timeline");
    writeSavedPhoneTab("Timeline");
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      params.delete("agent");
      params.delete("view");
      const qs = params.toString();
      history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
  };

  const openTryFromFeature = () => {
    setWorkerAgentId(null);
    setWorkerTeamParam(null);
    setWorkerFromDecide(false);
    setBoringShownAgent(null);
    featureFromTimelineRef.current = false;
    setUtilityTab("Try");
    writeSavedPhoneTab("Try");
    if (typeof history !== "undefined" && typeof location !== "undefined") {
      const params = new URLSearchParams(location.search);
      params.delete("agent");
      params.delete("view");
      const qs = params.toString();
      history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
    }
  };

  if (teamsLoadError && (activeTab === "Chat" || (shellV2 && workerAgentId))) {
    body = <Empty what={TEAMS_ERROR_TEXT} action="Retry projects" busy={retryingTeams} busyLabel="Retrying…" ariaDisabled onAction={onRetryTeams ? handleRetryTeams : undefined} />;
  } else if (shellV2 && workerAgentId && featureKey) {
    const featureView = requestedTeamView ?? view ?? null;
    body = waitingForTeams ? (
      <Empty what="Loading…" action="" />
    ) : workerTeamParam && !requestedTeamKnown ? (
      <Empty what="Project not found." action="" />
    ) : featureView ? (
      <FeatureDetailView
        project={featureView.team.id}
        projectName={featureView.team.name || featureView.team.id}
        featureKey={featureKey}
        onBack={backFromFeature}
        onOpenTry={openTryFromFeature}
        onOpenAgent={(id) => openWorker(id, featureView.team.id)}
      />
    ) : (
      <Empty what="Pick a project to view this feature." action="" />
    );
  } else if (shellV2 && workerAgentId) {
    const m = waitingForTeams ? null : workerMatch?.member;
    bodyAgentId = m?.agent.id;
    body = m ? (
      <AgentDrawer key={m.agent.id} agent={m.agent} chatOnly phoneChat pinDecisions compactOverlordChat={mockPhoneChat} compactTarget={mockPhoneChat ? (cleanTitle(m.agent.title) || "Worker") : undefined} composerPrompts={phonePrompts} onClose={closeWorker} onSuccessor={(profile, draft) => onSuccessor(m.agent.id, profile, draft)} />
    ) : waitingForTeams || waitingForRoster || workerFallbackView || stationFallback ? (
      <Empty what="Loading…" action="" />
    ) : (
      <Empty
        what="That worker isn't running anymore."
        hint={workerFromDecide ? "Tap Back to Decide to pick another." : "Tap Back to pick another."}
        action=""
      />
    );
  } else if (chatShown === "overlord") {
    const m = zones.overlord.member;
    const lane = zones.hub?.lane.id;
    bodyAgentId = m?.agent.id;
    body = <>
      {deviceRole === "owner" && !localReadOnly && view && lane && <UndeliveredOwnerMessages key={`${view.team.id}/${lane}`} team={view.team.id} lane={lane} targetId={m?.agent.id} />}
      {m ? (
        <AgentDrawer key={m.agent.id} agent={m.agent} chatOnly phoneChat pinDecisions compactOverlordChat={mockPhoneChat} composerPrompts={phonePrompts} onClose={() => {}} onSuccessor={(profile, draft) => onSuccessor(m.agent.id, profile, draft)} />
      ) : (
        <Empty what={view ? `${view.team.name || view.team.id} has no Overlord running.` : "No Overlord is running."}
          error={view && !overlordBusy && overlordError?.squadId === view.team.id ? `Could not start the Overlord: ${overlordError.message}` : undefined}
          hint={view && !canStartOverlord ? "No AI provider is ready to run one. Check Settings." : undefined}
          action="Start Overlord" busy={overlordBusy} onAction={view && canStartOverlord ? () => onSpinUpOverlord(view) : undefined} />
      )}
    </>;
  } else if (chatShown === "riffbot") {
    const m = zones.riffbot.member;
    bodyAgentId = m?.agent.id;
    body = m ? (
      <AgentDrawer key={m.agent.id} agent={m.agent} chatOnly phoneChat compactOverlordChat={mockPhoneChat} compactTarget={mockPhoneChat ? "RiffBot" : undefined} composerPrompts={phonePrompts} onClose={() => {}} onSuccessor={(profile, draft) => onSuccessor(m.agent.id, profile, draft)} />
    ) : (
      <Empty what="RiffBot isn't running yet." action="Start RiffBot" onAction={zones.hub && defaultProv ? () => onSpinUp(zones.hub!, brainstormProfile(zones.hub!.lane.id)) : undefined} />
    );
  } else if (chatShown === "bugs") {
    const m = bugs.member;
    bodyAgentId = m?.agent.id;
    body = m ? (
      <AgentDrawer key={m.agent.id} agent={m.agent} chatOnly phoneChat compactOverlordChat={mockPhoneChat} compactTarget={mockPhoneChat ? "Bugs" : undefined} composerPrompts={phonePrompts} onClose={() => {}} onSuccessor={(profile, draft) => onSuccessor(m.agent.id, profile, draft)} />
    ) : bugs.pin ? (
      <Empty what="Bugs isn't running yet." action="Start Bugs" onAction={defaultProv ? () => onSpinUp(bugs.pin!, brainstormProfile(bugs.pin!.lane.id)) : undefined} />
    ) : (
      <Empty what="No Bugs lane in this Squad yet." action="" />
    );
  } else if (chatShown === "decide") {
    body = null;  // mounted below in a stable host so the proposal feed and badge survive tab switches
  } else {
    bodyAgentId = buddy?.agent.id;
    body = buddy ? (
      <AgentDrawer key={buddy.agent.id} agent={buddy.agent} chatOnly phoneChat compactOverlordChat={mockPhoneChat} compactTarget={mockPhoneChat ? (cleanTitle(buddy.agent.title) || `@${buddyLane}`) : undefined} composerPrompts={phonePrompts} onClose={() => {}} onSuccessor={(profile, draft) => onSuccessor(buddy.agent.id, profile, draft)} />
    ) : (
      <Empty what={`@${buddyLane} Buddy isn't running.`} action="" />
    );
  }

  const isChatVisible = shellV2 ? activeTab === "Chat" : shown !== "decide";
  // Keep in-app toasts strictly above the active Chat composer on phones; other tabs fall back to clearing the tab bar.
  useLayoutEffect(() => {
    const root = cockpitRef.current;
    const docEl = document.documentElement;
    const clear = () => docEl.style.removeProperty("--phone-toast-bottom");
    if (!root || !isChatVisible) {
      clear();
      return;
    }
    let observedComposer: HTMLElement | null = null;
    const phoneBody = root.querySelector<HTMLElement>(".phone-body");
    const sync = () => {
      const composer = root.querySelector<HTMLElement>(
        shellV2 ? ".shell-v2-phone-chat-content .composer" : ".phone-body > .drawer > .composer, .composer",
      );
      if (composer !== observedComposer) {
        if (observedComposer && ro) ro.unobserve(observedComposer);
        observedComposer = composer;
        if (composer && ro) ro.observe(composer, { box: "border-box" });
      }
      if (!composer) {
        clear();
        return;
      }
      const rect = composer.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) {
        clear();
        return;
      }
      const appRoot = document.getElementById("root");
      const bottomEdge = appRoot?.dataset.vvOpen === "true" ? appRoot.getBoundingClientRect().bottom : window.innerHeight;
      const bottom = Math.max(64, Math.ceil(bottomEdge - rect.top + 8));
      docEl.style.setProperty("--phone-toast-bottom", `${bottom}px`);
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    if (ro && phoneBody) ro.observe(phoneBody, { box: "border-box" });
    sync();
    window.addEventListener("resize", sync);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", sync);
    vv?.addEventListener("scroll", sync);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", sync);
      vv?.removeEventListener("resize", sync);
      vv?.removeEventListener("scroll", sync);
      clear();
    };
  }, [shellV2, isChatVisible, bodyAgentId]);

  const tab = (s: PhoneSurface, label: string, badge?: number | string) => {
    const showBadge = typeof badge === "string" ? badge.length > 0 : !!badge;
    const isUnknown = badge === "—";
    return (
      <button
        key={s}
        type="button"
        role="tab"
        aria-selected={shown === s}
        className={`phone-tab ${shown === s ? "on" : ""}`}
        data-testid={`phone-tab-${s}`}
        onClick={() => pick(s)}
      >
        <span className="phone-tab-label">{label}</span>
        {showBadge && <span className="phone-badge" data-testid="phone-needs-you" data-unknown={isUnknown || undefined}>{badge}</span>}
      </button>
    );
  };

  return (
    <div className="phone-cockpit" ref={cockpitRef} tabIndex={-1} data-testid="phone-cockpit" data-surface={shown} data-agent-id={bodyAgentId || undefined} data-vibe={vibe} data-android={isAndroidUserAgent() ? "true" : undefined}>
      <PhoneUsageView />
      {attention.observers}
      <header className="phone-bar" ref={barRef}>
        <button
          type="button"
          className={`phone-squad-pill${teamsLoadError ? " is-error" : ""}`}
          data-testid="phone-squad-pill"
          aria-haspopup="listbox"
          aria-expanded={squadMenu}
          disabled={!teamsLoaded || views.length < 2}
          onClick={() => setSquadMenu((v) => !v)}
        >
          {!teamsLoaded ? (teamsLoadError ? "Can't reach projects" : "Loading teams…") : `${view?.team.name ?? "No Squad"}${views.length > 1 ? " ▾" : ""}`}
        </button>
        <span className={`phone-health ${dotHealth.tone}`} data-testid="phone-health-dot" title={dotHealth.text} role="img" aria-label={dotHealth.text} />
        {teamsLoaded && health.tone !== "ok" && <span className={`phone-health-word ${health.tone}`} data-testid="phone-health-word">{health.text.split(" · ").pop()}</span>}
        <span className="phone-bar-spacer" />
        {bugSlot && <span className="phone-bug-slot" data-testid="phone-bug-slot">{bugSlot}</span>}
        {onSettings && <button type="button" className="phone-more phone-settings-btn" data-testid="phone-settings-btn" onClick={() => {
          setMenu(false);
          setSquadMenu(false);
          onSettings();
        }}>Settings</button>}
        <button
          ref={moreBtnRef}
          type="button"
          className={`phone-more${menu ? " is-open" : ""}${quotaWarningCount > 0 ? " has-quota-warn" : ""}`}
          data-testid="phone-more"
          aria-label={quotaWarningCount > 0 ? `More (${quotaWarningCount} usage warning${quotaWarningCount === 1 ? "" : "s"})` : "More"}
          aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >
          ⋯
          {quotaWarningCount > 0 && (
            <span className="phone-more-warn-badge" data-testid="phone-more-warn-badge" aria-hidden="true">
              ⚠{quotaWarningCount}
            </span>
          )}
        </button>
      </header>
      {squadMenu && (() => {
        const asleepFolderNames = new Set(folders.filter((f) => f.asleep).map((f) => f.name));
        const renderSquadRow = (v: TeamView, isAsleep = false) => {
          const badgeCount = phoneProjectNeedsCount(v, attention.counts, isAsleep ? decisionCounts : undefined);
          const moveUpDisabled = !canMove(orderedTeams, v.team.id, "up", knownFolders);
          const moveDownDisabled = !canMove(orderedTeams, v.team.id, "down", knownFolders);
          return (
            <div key={v.team.id} className="phone-squad-item" data-team-id={v.team.id}>
              <div className="phone-squad-row" data-team-id={v.team.id} data-testid={`phone-squad-row-${v.team.id}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={v.team.id === view?.team.id}
                  className={`phone-squad-opt ${v.team.id === view?.team.id ? "on" : ""}`}
                  onClick={() => {
                    const switching = v.team.id !== view?.team.id;
                    if (!switching) {
                      setSquadMenu(false);
                      return;
                    }
                    navigateFromPhoneLayers((replace) => {
                      setFinishedWorkerNote(null);
                      const targetOverlordId = v.team.controller === "one-chat"
                        ? (skyZonesFor(v).overlord.member?.agent.id ?? null)
                        : null;
                      if (v.team.controller === "one-chat") {
                        setBuddyLane(null);
                        pick("overlord");
                        setBoringShownAgent(targetOverlordId);
                      } else if (workerAgentId) {
                        setBuddyLane(null);
                        pick(shown === "buddy" ? "overlord" : shown); // an open worker chat would pull the pill back to its own squad
                      } else {
                        setBuddyLane(null);
                        setSurface((cur) => (cur === "buddy" ? "overlord" : cur));
                        setBoringShownAgent(null);
                      }
                      if (replace || v.team.controller === "one-chat") {
                        const params = new URLSearchParams(location.search);
                        if (v.team.controller === "one-chat") {
                          params.delete("focus");
                          params.delete("view");
                          params.delete("slot");
                          params.delete("lane");
                          params.delete("tab");
                        }
                        params.set("team", v.team.id);
                        if (targetOverlordId) params.set("agent", targetOverlordId);
                        else if (v.team.controller === "one-chat" || workerAgentId) params.delete("agent");
                        const qs = params.toString();
                        const nextUrl = `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`;
                        const nextState = replace ? withoutPhoneLayers(history.state) : history.state;
                        if (replace && nextState && workerAgentId) {
                          delete nextState.phoneWorkerPushed;
                          delete nextState.phoneWorkerFromDecide;
                          delete nextState.phoneFeatureFromTimeline;
                        }
                        history.replaceState(nextState && Object.keys(nextState).length > 0 ? nextState : null, "", nextUrl);
                        if (replace) armPhoneLayerReplace();
                      }
                      onSquad(v.team.id);
                      setSquadMenu(false);
                    });
                  }}
                >
                  <span className="phone-squad-opt-name">{v.team.name}</span>
                  {attention.total === null ? (
                    <span className="phone-badge" data-unknown="true" aria-label="count unknown">—</span>
                  ) : isProjectDecideIncomplete(Boolean(attention.incomplete), attention.incompleteProjects, v.team.id) ? (
                    <span className="phone-badge" data-unknown={badgeCount === 0 || undefined} aria-label={badgeCount > 0 ? `${badgeCount}+ need you` : "count unavailable"}>{formatDecideCount(badgeCount, 0, true)}</span>
                  ) : badgeCount > 0 && (
                    <span className="phone-badge">{badgeCount}</span>
                  )}
                </button>
                {projectSort === "order" && (
                  <>
                    <button
                      type="button"
                      className="phone-squad-move"
                      data-testid={`phone-squad-move-up-${v.team.id}`}
                      aria-label={`Move ${v.team.name} up`}
                      title="Move up"
                      disabled={moveUpDisabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        void projectOrder.move(v.team.id, "up", knownFolders);
                      }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="phone-squad-move"
                      data-testid={`phone-squad-move-down-${v.team.id}`}
                      aria-label={`Move ${v.team.name} down`}
                      title="Move down"
                      disabled={moveDownDisabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        void projectOrder.move(v.team.id, "down", knownFolders);
                      }}
                    >
                      ↓
                    </button>
                  </>
                )}
              </div>
              {canEditFolders && (
                <div className="phone-squad-actions" role="group" aria-label={`Actions for ${v.team.name}`}>
                  <button
                    type="button"
                    className="phone-squad-action-btn"
                    data-testid={`phone-squad-move-folder-${v.team.id}`}
                    aria-label={`Move ${v.team.name} to folder…`}
                    title="Move to folder…"
                    disabled={folderPending}
                    onClick={() => {
                      setFolderError("");
                      setMoveTarget(v.team.id);
                    }}
                  >
                    Move…
                  </button>
                  <button
                    type="button"
                    className="phone-squad-action-btn"
                    data-testid={`phone-squad-sleep-toggle-${v.team.id}`}
                    data-action={isAsleep ? "wake" : "sleep"}
                    disabled={folderPending}
                    onClick={() => void (isAsleep ? wakeProject(v.team) : sleepProject(v.team))}
                  >
                    {isAsleep ? "Wake" : "Sleep"}
                  </button>
                </div>
              )}
            </div>
          );
        };
        if (moveTargetTeam) {
          const currentKnown = folders.some((f) => f.name === moveTargetTeam.folder) ? moveTargetTeam.folder : null;
          return (
            <div className="phone-squad-menu" data-testid="phone-squad-menu">
              <div className="phone-squad-picker" data-testid="phone-squad-move-picker" role="region" aria-label={`Move ${moveTargetTeam.name} to folder`}>
                <div className="phone-squad-picker-head">
                  <button
                    type="button"
                    className="phone-squad-picker-back"
                    data-testid="phone-squad-move-cancel"
                    disabled={folderPending}
                    onClick={() => {
                      if (folderSaving.current) return;
                      setMoveTarget(null);
                      setFolderError("");
                    }}
                  >
                    ← Back
                  </button>
                  <div className="phone-squad-picker-title">
                    <span className="phone-squad-picker-label">Move to folder</span>
                    <span className="phone-squad-picker-project">{moveTargetTeam.name}</span>
                  </div>
                </div>
                {folderError && <p className="phone-squad-folder-error" role="alert" data-testid="phone-squad-folder-error">{folderError}</p>}
                <div className="phone-squad-picker-list" role="listbox" aria-label="Destination folder" data-testid="phone-squad-move-options">
                  <button
                    type="button"
                    role="option"
                    aria-selected={!currentKnown}
                    className={`phone-squad-picker-opt ${!currentKnown ? "on" : ""}`}
                    data-testid="phone-squad-move-dest-top-level"
                    disabled={folderPending}
                    onClick={() => void moveProjectToFolder(moveTargetTeam, null)}
                  >
                    <span className="phone-squad-picker-opt-name">Top level</span>
                    {!currentKnown && <span className="phone-squad-picker-current">Current</span>}
                  </button>
                  {folders.map((folder) => {
                    const slug = folderSlug(folder.name);
                    const isCurrent = currentKnown === folder.name;
                    return (
                      <button
                        key={folder.name}
                        type="button"
                        role="option"
                        aria-selected={isCurrent}
                        className={`phone-squad-picker-opt ${isCurrent ? "on" : ""}`}
                        data-testid={`phone-squad-move-dest-${slug}`}
                        data-folder-name={folder.name}
                        data-asleep={folder.asleep || undefined}
                        disabled={folderPending}
                        onClick={() => void moveProjectToFolder(moveTargetTeam, folder.name)}
                      >
                        <span className="phone-squad-picker-opt-name">{folder.name}</span>
                        <span className="phone-squad-picker-opt-meta">
                          {folder.asleep && <span className="phone-squad-folder-tag" data-state="asleep">Asleep</span>}
                          {isCurrent && <span className="phone-squad-picker-current">Current</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          );
        }
        return (
          <div className="phone-squad-menu" data-testid="phone-squad-menu">
            <div className="phone-squad-sort" role="group" aria-label="Sort projects" data-testid="phone-squad-sort">
              {PHONE_PROJECT_SORT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="phone-squad-sort-btn"
                  data-testid={`phone-squad-sort-${opt.value}`}
                  aria-pressed={projectSort === opt.value}
                  onClick={() => chooseProjectSort(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {folderError && <p className="phone-squad-folder-error" role="alert" data-testid="phone-squad-folder-error">{folderError}</p>}
            {folderStatus && <p className="phone-squad-folder-status" role="status" data-testid="phone-squad-folder-status">{folderStatus}</p>}
            <div className="phone-squad-list" role="listbox" aria-label="Projects" data-testid="phone-squad-list">
              {groupedSquadViews.activeViews.length > 0 && (
                <div className="phone-squad-active-group" data-testid="phone-squad-group-active">
                  {groupedSquadViews.activeViews.map((v) => renderSquadRow(v, !!v.team.folder && asleepFolderNames.has(v.team.folder)))}
                </div>
              )}
              {groupedSquadViews.folderGroups.map((group) => {
                const slug = folderSlug(group.folder.name);
                const isOpen = openSquadFolders[group.folder.name] ?? !group.folder.asleep;
                return (
                  <section
                    key={group.folder.name}
                    className="phone-squad-folder"
                    data-asleep={group.folder.asleep || undefined}
                    data-folder-name={group.folder.name}
                    data-testid={`phone-squad-folder-${slug}`}
                    aria-label={group.folder.name}
                  >
                    <button
                      type="button"
                      className="phone-squad-folder-toggle"
                      data-testid={`phone-squad-folder-toggle-${slug}`}
                      aria-expanded={isOpen}
                      onClick={() => setOpenSquadFolders((cur) => ({ ...cur, [group.folder.name]: !isOpen }))}
                    >
                      <span className="phone-squad-folder-caret" aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                      <span className="phone-squad-folder-name">{group.folder.name}</span>
                      <span className="phone-squad-folder-count" data-testid={`phone-squad-folder-count-${slug}`}>{group.count}</span>
                      {group.folder.asleep && <span className="phone-squad-folder-tag" data-state="asleep">Asleep</span>}
                      {group.needsYou > 0 && <span className="phone-badge" data-testid={`phone-squad-folder-needs-${slug}`}>{group.needsYou}</span>}
                    </button>
                    {isOpen && (
                      <div className="phone-squad-folder-items" data-testid={`phone-squad-folder-items-${slug}`}>
                        {group.views.length > 0 ? group.views.map((v) => renderSquadRow(v, group.folder.asleep)) : (
                          <p className="phone-squad-folder-empty">No projects</p>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          </div>
        );
      })()}
      {menu && (
        <aside ref={drawerRef} className="phone-drawer" data-testid="phone-drawer" aria-label="Host">
          <div className={`phone-health-line ${health.tone}`} data-testid="phone-health-line">
            <span className={`phone-health ${health.tone}`} /> {health.text}
            {host?.headless && <span className="phone-host-badge" data-testid="phone-host-headless">headless</span>}
          </div>
          {host && (
            <div className="phone-host-block muted small" data-testid="phone-host-block">
              <span data-testid="phone-host-runner">Runner: {runnerConn === "up" ? "online" : runnerConn === "down" ? "offline" : "reconnecting"}</span>
              {host.relay && <span data-testid="phone-host-relay">Relay: {host.relay.connected ? "connected" : host.relay.running ? "connecting…" : "off"}</span>}
              {restartStateLabel(restartState) && <span data-testid="phone-host-restart">{restartStateLabel(restartState)}</span>}
            </div>
          )}
          {view && !sbMissing && (
            <button
              type="button"
              className="btn ghost phone-storybook-btn"
              data-testid="phone-storybook-btn"
              onClick={() => {
                navigateFromPhoneLayers((replace) => {
                  setMenu(false);
                  openStorybook(view.team.id, view.team.name, { replace });
                });
              }}
            >
              <span className="phone-storybook-label">Open Storybook · </span>
              <span className="phone-storybook-name">{view.team.name}</span>
            </button>
          )}
          {ownerCanFlip && vibe === "boring" && view && view.team.id !== UNASSIGNED.id && (
            <DeskControllerFlip
              key={`controller:${view.team.id}`}
              team={view.team}
              phone
              showLegacyRevert
              onFlipped={(next) => {
                if (next === "one-chat") {
                  const targetOverlordId = zones.overlord.member?.agent.id ?? null;
                  const targetTeamId = view.team.id;
                  navigateFromPhoneLayers((replace) => {
                    setBuddyLane(null);
                    pick("overlord");
                    setBoringShownAgent(targetOverlordId);
                    if (typeof history !== "undefined" && typeof location !== "undefined") {
                      const params = new URLSearchParams(location.search);
                      params.delete("focus");
                      params.delete("view");
                      params.delete("slot");
                      params.delete("lane");
                      params.delete("tab");
                      params.set("team", targetTeamId);
                      if (targetOverlordId) params.set("agent", targetOverlordId);
                      else params.delete("agent");
                      const qs = params.toString();
                      const nextUrl = `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`;
                      const nextState = withoutPhoneLayers(history.state);
                      history.replaceState(nextState && Object.keys(nextState).length > 0 ? nextState : null, "", nextUrl);
                      if (replace) armPhoneLayerReplace();
                    }
                  });
                }
              }}
            />
          )}
          {projectOneChat && view && (
            <>
              <button
                type="button"
                className="btn ghost phone-usage-btn"
                data-testid="phone-earlier-work-btn"
                onClick={() => { setMenu(false); setEarlierWorkOpen(true); }}
              >
                Earlier work
              </button>
              <button
                type="button"
                className="btn ghost phone-usage-btn"
                data-testid="phone-inbox-btn"
                onClick={() => { setMenu(false); setInboxOpen(true); }}
              >
                Inbox
              </button>
            </>
          )}
          {view && <CrunchToggle key={view.team.id} teamId={view.team.id} variant="phone" />}
          <button
            type="button"
            className={`btn ghost phone-usage-btn${quotaWarningCount > 0 ? " has-quota-warn" : ""}`}
            data-testid="phone-usage-btn"
            onClick={() => {
              navigateFromPhoneLayers((replace) => {
                setMenu(false);
                openPhoneUsage({ replace });
              });
            }}
          >
            <span>Usage · quota &amp; stats</span>
            {quotaWarningCount > 0 && (
              <span className="phone-usage-warn-badge" data-testid="phone-usage-warn-badge">
                ⚠ {quotaWarningCount}
              </span>
            )}
          </button>
          {onConference && <button type="button" className="btn ghost phone-usage-btn" onClick={() => navigateFromPhoneLayers((replace) => { setMenu(false); onConference({ replace }); })}>Conference</button>}
          {shellV2 && !projectOneChat && <button type="button" className="btn ghost phone-usage-btn" data-testid="phone-open-riffbot-btn" onClick={() => pick("riffbot")}>RiffBot</button>}
          {shellV2 && !projectOneChat && zones.riffbot.member && bustRoleForAgent(zones.riffbot.member.agent) === "riffbot" && <button type="button" className="btn ghost phone-usage-btn" data-testid="phone-ask-second-model-btn" onClick={() => openPhoneCouncil(zones.riffbot.member!.agent.id, view?.team.id ?? "")}>Ask a second model</button>}
          {vibe === "boring" && <button type="button" className="btn ghost phone-usage-btn" data-testid="phone-shell-toggle" title="Switch appearance only (does not change project chat settings)." onClick={() => {
            const next = shellV2 ? "classic" : "v2";
            writeSkin(next === "v2");
            writeShell(next);
            setUtilityTab(null);
            setMenu(false);
          }}>{shellV2 ? "Old look" : "Try Shell v2"}</button>}
          <div className="phone-provider-list" data-testid="phone-provider-toggle" role="group" aria-label="Default provider">
            <span className="phone-lanes-head">DEFAULT PROVIDER</span>
            {providerChoices.length === 0 && <p className="muted small">{NO_ACTIVE_PROVIDERS}</p>}
            <PhoneProviderList
              rows={coordinatorProviderRows(profilesState, "brainstorm", "", preferredProfile)}
              current={defaultProv}
              staged={stagedDefaultChoice?.profile.provider}
              onPick={provider => setStagedDefault(provider === stagedDefault ? null : provider)}
            />
            {stagedDefaultChoice && (
              <button type="button" className="btn hot" onClick={() => chooseDefaultProfile(stagedDefaultChoice.name)}>
                Apply default
              </button>
            )}
          </div>
          {!projectOneChat && (
            <div className="phone-lanes" data-testid="phone-lanes">
              <div className="phone-lanes-head">TEAMS</div>
              {laneRows.length === 0 && <p className="muted small">No teams pinned yet.</p>}
              {laneRows.map((r) => (
                <button
                  key={r.laneId}
                  type="button"
                  className={`phone-lane-row ${r.state}`}
                  data-testid={`phone-lane-${r.laneId}`}
                  data-state={r.state}
                  onClick={() => {
                    const profile = brainstormProfile(r.laneId);
                    if (r.state === "none" && profile) onSpinUp(r.pin, profile);
                    openBuddy(r.laneId);
                    setMenu(false);
                  }}
                >
                  <span className="phone-lane-name">{r.name}</span>
                  <span className="phone-lane-state">{r.state !== "none" && runnerConn !== "up" ? "status unknown" : r.state === "live" ? "live" : r.state === "idle" ? "idle" : "tap to start"}</span>
                </button>
              ))}
            </div>
          )}
          <RestartHost hostRestart={host?.restartRequest ?? null} />
          <div className="phone-pair-slot" data-testid="phone-pair-slot">{pairSlot}</div>
        </aside>
      )}
      <div className="phone-body">
        {teamsLoadError && activeTab !== "Chat" && (
          <div className="phone-teams-error" role="alert" data-testid="phone-teams-error">
            <span>{TEAMS_ERROR_TEXT}</span>
            {onRetryTeams && (
              <button
                type="button"
                className="btn"
                data-testid="phone-teams-retry"
                aria-disabled={retryingTeams ? "true" : undefined}
                onClick={handleRetryTeams}
              >
                {retryingTeams ? "Retrying…" : "Retry projects"}
              </button>
            )}
          </div>
        )}
        {shellV2 && activeTab === "Chat" && workerAgentId && !featureKey && (
          <div className="phone-buddy-head" data-testid="phone-worker-head">
            <button type="button" className="phone-back-pill" data-testid="phone-back-decide" onClick={closeWorker}>
              {workerFromDecide ? "← Back to Decide" : "← Back"}
            </button>
            <span className="phone-buddy-name">
              {waitingForTeams || waitingForRoster || workerFallbackView || stationFallback ? "" : workerMatch ? cleanTitle(workerMatch.member.agent.title) : "Worker not found"}
            </span>
          </div>
        )}
        {activeTab === "Chat" && !workerAgentId && (shown === "buddy" || (shellV2 && (shown === "bugs" || shown === "riffbot"))) && (
          <div className="phone-buddy-head" data-testid={shown === "buddy" ? undefined : "phone-thread-head"}>
            <button type="button" className="phone-back-pill" data-testid="phone-back-overlord" onClick={() => pick("overlord")}>
              ← Back to Overlord
            </button>
            <span className="phone-buddy-name">
              {shown === "buddy"
                ? `@${buddyLane}${buddy ? ` · ${cleanTitle(buddy.agent.title)}` : ""}`
                : `${SURFACE_LABEL[shown]}${activeMember ? ` · ${cleanTitle(activeMember.agent.title)}` : ""}`}
            </span>
          </div>
        )}
        {activeTab === "Chat" && activeMember && activeProv && (
          <div className="phone-provider-bar" data-testid="phone-provider-bar">
            {/* R2 (UX m4b): same as the drawer chip: the provider · model part ellipsizes first, the reason never shrinks. */}
            <span className="phone-active-provider" data-testid="phone-active-provider">
              <span className="pap-main">{activeProv.symbol} {activeProv.name}{activeMember.agent.model ? ` · ${activeMember.agent.model}` : ""}</span>
              {phoneWhy && (
                <span className="pap-why" data-testid="phone-active-why" data-reason={phoneWhy}>
                  {" · "}
                  {spawnReasonLabel(phoneWhy)}
                </span>
              )}
            </span>
            {switchRows.length > 0 && (
              <button
                type="button"
                className="btn ghost small phone-switch-provider-btn"
                data-testid="phone-switch-provider-btn"
                disabled={switching}
                onClick={() => {
                  setSwitchError("");
                  setProviderPicker({ agentId: activeMember.agent.id, provider: "" });
                }}
              >
                {hasDestination ? "Switch provider" : "View providers"}
              </button>
            )}
            {(activeRole === "lead" || activeRole === "brainstorm") && switchOptions.length === 0 && (
              <span className="phone-provider-empty muted small">{NO_ACTIVE_PROVIDERS}</span>
            )}
          </div>
        )}
        {picker && activeMember?.kind === "lead" && view && (
          <HandoffModal
            view={view}
            lead={activeMember}
            pickProvider
            onClose={() => setProviderPicker(null)}
            onCreated={(id, provider) => {
              const buddyDefault = providerChoices.find(choice => choice.profile.provider === provider);
              if (buddyDefault) chooseDefaultProfile(buddyDefault.name);
              onHandoffCreated(id);
            }}
          />
        )}
        {picker && activeMember?.kind === "brainstorm" && (
          <Modal
            title="Switch provider"
            className="phone-provider-dialog"
            onClose={() => { if (!switchInFlight.current) setProviderPicker(null); }}
            onBack={() => { if (switchInFlight.current) return false; setProviderPicker(null); }}
            footer={hasDestination && (
              <button type="button" className="btn hot" data-testid="phone-apply-provider" disabled={switching || !stagedTarget?.profile} onClick={() => void onSwitchActiveProvider()}>
                {switching ? "Restarting…" : "Restart"}
              </button>
            )}
          >
            {!hasDestination && <p className="muted small">{switchOptions.length ? "No other active providers" : NO_ACTIVE_PROVIDERS}</p>}
            <PhoneProviderList
              rows={switchRows}
              current={currentProvider}
              staged={stagedTarget?.provider}
              busy={switching}
              onPick={provider => setProviderPicker({ ...picker, provider })}
            />
            {switchError && <p role="alert" className="stat-alert small">{switchError}</p>}
          </Modal>
        )}
        {shellV2 && activeTab === "Chat" && !workerAgentId && shown === "overlord" && finishedWorkerNote && view?.team.id.toLowerCase() === finishedWorkerNote.toLowerCase() && (
          <div className="phone-worker-finished-note" role="status" data-testid="phone-worker-finished-note">
            <span>{zones.overlord.member ? "That worker has finished. Showing Overlord." : "That worker has finished."}</span>
            <button type="button" className="phone-worker-finished-dismiss" aria-label="Dismiss" onClick={() => setFinishedWorkerNote(null)}>×</button>
          </div>
        )}
        <div className="phone-chat" id={shellV2 ? "shell-v2-phone-panel" : undefined} role={shellV2 ? "tabpanel" : undefined}
          aria-labelledby={shellV2 ? `shell-v2-phone-tab-${tabKey}` : undefined}>
          <PhoneProposalApprovalContext.Provider value={phoneApprovalValue}>
            {shellV2 ? (keepNeedsMounted && (
              <div
                key="decide"
                ref={needsPanelRef}
                className="shell-v2-phone-needs-panel"
                hidden={needsHidden}
                aria-hidden={needsHidden || undefined}
                inert={needsHidden || undefined}
              >
                {!attention.canDecide ? (
                  <>
                    {readOnlyCancelNotice && (
                      <div className="phone-worker-finished-note" role="status" data-testid="phone-readonly-cancel-notice">
                        <span>{readOnlyCancelNotice}</span>
                        <button type="button" className="phone-worker-finished-dismiss" aria-label="Dismiss" onClick={() => setReadOnlyCancelNotice(null)}>×</button>
                      </div>
                    )}
                    <p className="shell-v2-station-empty">Needs you is available to the owner with editing enabled.</p>
                  </>
                ) : (
                  <PhoneProposalApprovalContext.Provider value={needsPhoneApprovalValue}>
                    <BoringDecisionDesk views={views} folders={folders} scope={decideScope} now={attention.now} projectsError={teamsLoadError} slideConfirm={vibe === "boring"} parked={needsHidden} onParkedSendSettled={() => setDecisionUndo(null)}
                      doneSlot={<BoringInbox views={awakeViews} rows={phoneAllAttentionRows} now={attention.now} onOpen={(row) => openWorker(row.item.id, row.teamId, true)} refreshKey={doneLogRev} showEveryRow doneOnly />}
                      onLogChanged={() => setDoneLogRev((n) => n + 1)}
                      waitingInChat={phoneWaitingInChat}
                      stoppedAgents={phoneStoppedAgents}
                      heldWork={phoneHeldWork}
                      heldWorkUnknown={phoneHeldUnknown}
                      renderHeldResume={attention.canDecide ? (need) => (
                        <CardResumeControl
                          status={schedulerFeed.status}
                          projectId={need.projectId ?? ""}
                          projectName={need.projectName}
                          laneId={need.laneId}
                          laneName={need.laneName}
                          workId={need.workId ?? ""}
                          onDone={schedulerFeed.refresh}
                        />
                      ) : undefined}
                      blockedWork={phoneBlockedWork}
                      blockedWorkUnknown={phoneBlockedUnknown}
                      onOpenLane={(_laneId, projectId) => { if (projectId) onSquad(projectId); pick("overlord"); }}
                      onOpenNeedsRow={(row) => openWorker(row.item.id, row.teamId, true)} />
                  </PhoneProposalApprovalContext.Provider>
                )}
              </div>
            )) : (
              <div key="decide" style={{ display: activeTab === "Needs" ? "flex" : "none", flexDirection: "column" }}>
                <PhoneOwnerActions slideConfirm={vibe === "boring"} showAllDecisions={false}
                  views={views} onWaiverAvailability={setHasWaivers}
                  teamIds={teamIds} nameOf={teamName} />
              </div>
            )}
            {shellV2 && (
              <div className="shell-v2-phone-chat-content" hidden={activeTab !== "Chat"}>
                <OneChatAsks projectId={view?.team.id ?? null} chatReady={false} reveal={chatAskReveal} slideConfirm={vibe === "boring"} showDecideLink={false} onDecide={() => pick("decide")} />
                {mockPhoneChat && bodyAgentId ? (
                  <PhoneMockChatFrame active={activeTab === "Chat"} chatKey={bodyAgentId} trafficSlot={phoneTrafficSlot}>
                    {body}
                  </PhoneMockChatFrame>
                ) : body}
              </div>
            )}
            {!shellV2 && shown !== "decide" && <>
              <OneChatAsks projectId={view?.team.id ?? null} chatReady={false} reveal={chatAskReveal} slideConfirm={vibe === "boring"} showDecideLink={false} onDecide={() => pick("decide")} />
              {body}
            </>}
          </PhoneProposalApprovalContext.Provider>
          {shellV2 && activeTab === "Timeline" && (
            <div className="shell-v2-phone-timeline-content" data-testid="phone-timeline-panel">
              <PhoneTimeline
                project={view?.team.id}
                projectName={view?.team.name || view?.team.id || ""}
                onOpenAgent={view?.team.id ? (id) => openWorker(id, view.team.id) : undefined}
                onOpenFeature={view?.team.id ? (key) => openWorker(featureTabId(key), view.team.id, false, true) : undefined}
                onAskOverlord={() => pick("overlord")}
              />
            </div>
          )}
          {shellV2 && activeTab === "Try" && (
            <ShellV2PhoneTry
              key={view?.team.id}
              project={view?.team.id}
              projectView={view}
              initialItemKey={pendingTryItem && view?.team.id && pendingTryItem.projectId.toLowerCase() === view.team.id.toLowerCase() ? pendingTryItem.key : null}
              initialItemProject={pendingTryItem?.projectId ?? null}
              onTryCountChange={setTryCount}
              onConsumeInitialItem={(consumedProject, consumedKey) => {
                setPendingTryItem(cur => (
                  cur && cur.projectId.toLowerCase() === consumedProject.toLowerCase() && cur.key === consumedKey
                    ? null
                    : cur
                ));
              }}
            />
          )}
          {shellV2 && activeTab === "Home" && (
            <ShellV2PhoneHome
              views={orderViews(views)}
              current={view?.team.id}
              counts={attention.counts}
              needsTotal={attention.total}
              needsUnreadable={attention.unreadable}
              unreadableByProject={attention.unreadableByProject}
              needsIncomplete={attention.incomplete}
              incompleteProjects={attention.incompleteProjects}
              needsLoading={attention.loading}
              decisions={allOpenDecisions}
              schedulerFresh={Boolean(schedulerFeed.status && !schedulerFeed.error)}
              teamsLoaded={teamsLoaded}
              teamsError={teamsLoadError}
              onRetryTeams={onRetryTeams ? handleRetryTeams : undefined}
              onTryCountChange={setTryCount}
              now={attention.now}
              onOpenProject={id => { onSquad(id); pick("overlord"); }}
              onOpenNeeds={projectId => { if (projectId) onSquad(projectId); pick("decide"); }}
              onOpenTryItem={(projectId, itemKey) => {
                onSquad(projectId);
                setPendingTryItem({ projectId, key: itemKey });
                setWorkerAgentId(null);
                setWorkerFromDecide(false);
                featureFromTimelineRef.current = false;
                setFinishedWorkerNote(null);
                setBoringShownAgent(null);
                setUtilityTab("Try");
                writeSavedPhoneTab("Try");
                setMenu(false);
                setSquadMenu(false);
              }}
              onOpenTryTab={() => {
                setPendingTryItem(null);
                setWorkerAgentId(null);
                setWorkerFromDecide(false);
                featureFromTimelineRef.current = false;
                setFinishedWorkerNote(null);
                setBoringShownAgent(null);
                setUtilityTab("Try");
                writeSavedPhoneTab("Try");
                setMenu(false);
                setSquadMenu(false);
              }}
            />
          )}
        </div>
      </div>
      {/* idea-3424: answer notices (sent after Decide closed, no longer open), in flow above the bottom tabs */}
      <AnswerNoticeDock />
      {shellV2 && undoHost && needsHidden && decisionUndo && createPortal(
        <div
          className="shell-v2-phone-undo"
          data-kind="decision"
          data-testid="phone-parked-decision-undo"
          style={{ "--shell-v2-undo-duration": "5000ms" } as CSSProperties}
        >
          <p role="status" data-testid="phone-parked-decision-undo-msg" className={decisionUndo.head ? "shell-v2-phone-undo-parts" : undefined}>
            {decisionUndo.head ? (
              <>
                <span className="shell-v2-phone-undo-head">{decisionUndo.head}</span>
                {(decisionUndo.answer || decisionUndo.ask) && (
                  <span className="shell-v2-phone-undo-sub">
                    {decisionUndo.answer && <span className="shell-v2-phone-undo-ans">{decisionUndo.answer}</span>}
                    {!decisionUndo.multi && decisionUndo.join && <span className="shell-v2-phone-undo-fix">{decisionUndo.join}</span>}
                    {decisionUndo.ask && <span className="shell-v2-phone-undo-ask">{decisionUndo.ask}</span>}
                  </span>
                )}
              </>
            ) : decisionUndo.text}
          </p>
          {decisionUndo.canUndo && (
            <button
              type="button"
              className="btn warn proposal-apply-undo"
              data-testid="phone-parked-decision-undo-btn"
              onClick={() => needsPanelRef.current?.querySelector<HTMLButtonElement>('[data-testid="boring-decision-undo-btn"]')?.click()}
            >
              Undo
            </button>
          )}
        </div>,
        undoHost,
      )}
      {shellV2 && undoHost && needsHidden && readOnlyCancelNotice && createPortal(
        <div className="shell-v2-phone-undo" role="status" data-testid="phone-parked-readonly-cancel-notice">
          <p>{readOnlyCancelNotice}</p>
          <button type="button" className="btn ghost" onClick={() => setReadOnlyCancelNotice(null)}>Dismiss</button>
        </div>,
        undoHost,
      )}
      {shellV2 && undoHost && needsHidden && parkedApprovalError && createPortal(
        <div className="shell-v2-phone-undo" data-tone="error" role="alert" data-testid="phone-parked-approval-error">
          <p>Could not approve {parkedApprovalError.label}: {parkedApprovalError.error}</p>
          <button type="button" className="btn ghost" onClick={() => setParkedApprovalError(null)}>Dismiss</button>
        </div>,
        undoHost,
      )}
      {shellV2 ? <>
        <div ref={setUndoHost} className="shell-v2-phone-undo-host" />
        <ShellV2PhoneTabs active={phoneTabHighlight} onPick={pickShellTab} needsCount={attention.total} needsUnreadable={attention.unreadable} needsIncomplete={attention.incomplete} tryCount={tryCount} />
      </> : <nav className="phone-tabs" role="tablist" aria-label="Cockpit surfaces">
        {tab("overlord", SURFACE_LABEL.overlord, needsYou)}
        {!projectOneChat && tab("riffbot", SURFACE_LABEL.riffbot)}
        {!projectOneChat && tab("bugs", SURFACE_LABEL.bugs, bugs.needsYou)}
        {(ownerActions > 0 || hasWaivers || feedError || shown === "decide") && tab("decide", SURFACE_LABEL.decide, classicDecideBadge)}
        {!projectOneChat && buddyLane && tab("buddy", `@${buddyLane}`)}
      </nav>}
      {projectOneChat && view && earlierWorkOpen && (() => {
        const { pinned, done } = gridPinsForSquad(view);
        const rows = [
          ...pinned.filter(p => p.lane.id !== view.team.id).map(pin => ({ pin, done: false })),
          ...done.filter(p => p.lane.id !== view.team.id).map(pin => ({ pin, done: true })),
        ];
        const selectedMember = earlierAgentId ? view.members.find(m => m.agent.id === earlierAgentId) : undefined;
        return (
          <Modal
            className={selectedMember ? "phone-earlier-modal" : undefined}
            title={selectedMember ? (cleanTitle(selectedMember.agent.title) || "Earlier work") : "Earlier work"}
            onClose={() => { setEarlierAgentId(null); setEarlierWorkOpen(false); }}
            onBack={selectedMember ? () => { setEarlierAgentId(null); return false; } : undefined}
          >
            {selectedMember ? (
              <div className="phone-earlier-transcript" data-testid="phone-earlier-transcript">
                <button type="button" className="phone-back-pill" data-testid="phone-earlier-back" onClick={() => setEarlierAgentId(null)}>
                  ← Earlier work
                </button>
                <AgentDrawer key={selectedMember.agent.id} agent={selectedMember.agent} chatOnly phoneChat pinDecisions onClose={() => setEarlierAgentId(null)} />
              </div>
            ) : (
              <div className="phone-earlier-list" data-testid="phone-earlier-work-sheet">
                {rows.length === 0 ? (
                  <p className="muted small">No earlier work recorded for this project yet.</p>
                ) : rows.map(({ pin, done: isDone }) => {
                  const targetAgentId = pin.brainstorm?.agent.id ?? pin.lead?.agent.id ?? pin.workers[0]?.agent.id ?? null;
                  const classicOverride = pin.lane.controller === "classic";
                  const status = isDone ? "Done" : pin.brainstorm?.agent.status === "running" || pin.lead?.agent.status === "running" ? "Active" : targetAgentId ? "Idle" : "No transcript";
                  return (
                    <button
                      key={pin.lane.id}
                      type="button"
                      className="phone-earlier-row"
                      data-testid={`phone-earlier-lane-${pin.lane.id}`}
                      disabled={!targetAgentId}
                      onClick={() => { if (targetAgentId) setEarlierAgentId(targetAgentId); }}
                    >
                      <span>{pin.lane.name || pin.lane.id}</span>
                      <span className="phone-earlier-meta">
                        <span>{status}</span>
                        {classicOverride && <span className="desk-override-badge">Classic override</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </Modal>
        );
      })()}
      {projectOneChat && view && inboxOpen && (
        <Modal
          title="Inbox"
          onClose={() => setInboxOpen(false)}
        >
          <div data-testid="phone-inbox-sheet">
            <IdeaInbox team={view.team} view={view} />
          </div>
        </Modal>
      )}
      {councilAsk && createPortal(
        <CouncilAskModal
          agentId={councilAsk.agentId}
          laneLabel="RiffBot"
          messages={councilAsk.messages}
          onClose={closeCouncilAsk}
        />,
        document.body,
      )}
    </div>
  );
}

/** True on the Android APK or a phone-width viewport; App mounts only <PhoneCockpit /> then. */
export function usePhoneShell(): boolean {
  return useSyncExternalStore(
    (l) => {
      window.addEventListener("resize", l);
      return () => window.removeEventListener("resize", l);
    },
    () => isPhoneShell(isAndroidUserAgent(), window.innerWidth),
  );
}
