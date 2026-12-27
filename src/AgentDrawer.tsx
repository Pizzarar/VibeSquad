import { stageHandoffDraft, type HandoffDraft } from "./handoffDraft";
import { useProfiles } from "./profiles";
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { MockChatContext } from "./mockChat";
import { expandFolderMentions } from "./projectContext";
import { appendContext, useCtxSources } from "./contextSources";
import type { PaseoAgent } from "./agentTypes";
import type { ActiveTurnBehavior } from "./agentTypes";
import { ContextAnswerForm } from "./ContextAnswerForm";
import { findPinForAgent } from "./PinIdeas";
import { isHubPin } from "./pins";
import { ChatDecisionContext, DecisionCard, DecisionStickyStack, useChatDecisions, usePinnedDecision, type ChatDecisionState } from "./DecisionCard";
import { canDismissPinnedAnswer, chatAskDismissKey, scopedChatAskId } from "./decisionLogic";
import { decisionApplyProposal } from "./proposalChatLogic";
import { dismissDecision, isDecisionDismissed } from "./pinActions";
import { getDeviceRole, getLocalReadOnly } from "./userName";
import { getPaseoState, prepareMessage, removeLocalAgent, sendMessage, updateAgent, upsertLocalAgent } from "./paseo";
import { getPending } from "./pendingSend";
import { runnerSpawn } from "./runnerBridge";
import { vsListDirectory } from "./vsFiles";
import { DEMO, isDemoFailSend } from "./demoFlag";
import { getDraft, setDraft as setDraftByKey, useDraft } from "./drafts";
import { isRemote } from "./remoteSession";
import { createSendLock, guardedSend, restoredDraft } from "./sendGuard";
import { addImages, blobsToPaseoImages, getImages, rememberSent, removeImage, useImageDraft, type DraftImageView } from "./imageDrafts";
import { enqueueQueued, requeueQueued, restoreText, takeQueued, useQueued } from "./composerQueue";
import { consumeQueuedMovedToDraft, flushQueued, subscribeQueuedMovedToDraft } from "./composerQueueWire";
import {
  attentionOf,
  brainstormUsedTokens,
  budgetFor,
  classifyAgent,
  getBrainstormThresholds,
  isBrainstormAgent,
  isTopicBrainstorm,
  kindOf,
  teamForAgent,
  usedTokens,
  useTeams,
} from "./teams";
import { titleFor } from "./teams";
import { parkIdeasInInbox } from "./IdeaInbox";
import { providerSpec, TokenMeter } from "./pixel";
import { openAgentInTab, paneOfAgent } from "./panes";
import { setLastBrainstormProfile } from "./pinActions";
import { useHandoffTimeline, Timeline, TimelineErrorBoundary, stripBootPreamble } from "./Timeline";
import { PermissionCard } from "./PermissionCard";
import { Composer, FALLBACK_COMMANDS, formatBtwPrompt, shouldQueueOnSend } from "./Composer";
import { CouncilAskModal, CouncilVerbHost, draftCouncilVerb } from "./CouncilAskModal";
import { contextMessages, useCouncilAsks } from "./councilAsk";
import { bustRoleForAgent } from "./boringBusts";
import { composeMessage, setAgentCwd, stageFiles, useAttachments } from "./attachments";
import { dismissOneChatSwap, moveComposer, oneChatSwapFor, retryOneChatSwap, swapBlockedReason, swapRetryAction, unfinishedSwapReason, useOneChatSwap } from "./oneChatSwap";
import { handoffMountKey, handoffPredecessorIdOf, isLeadAgentRole, isSameLeadLane, leadPredecessorLinkOf, providerSwitchLabels, type HandoffAgentLike } from "./oneChatHandoff";
import { BoringAgentHeader, readableLeadTitle } from "./BoringAgentHeader";
import { ChatPromiseStatus } from "./ChatPromiseStatus";
import { laneDisplayName } from "./boringLocation";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip, setOneChatRecipient } from "./oneChatPrefill";
import { addOneChatReceipt } from "./oneChatReceipts";
import { parseOneChatVerb, runOneChatVerb } from "./oneChatVerbs";
import { useAgentConfig } from "./useAgentConfig";
import { useVibe } from "./AngelBezel";
import { DrawerHeader, normalizeProviderId, providerSwitchConfig, type ProviderSwitchTarget } from "./DrawerHeader";
import { useWorkingMembers } from "./WorkingBar";
import { BoringWorkingNow, boringChatVars } from "./BoringWorkingNow";
import { RightDock } from "./RightDock";
import { BoringContextPanel, useContextPanel } from "./BoringContextPanel";
import { usePhoneBackLayer } from "./phoneBack";
import { commitPendingBuildRequests } from "./wireframeStationLogic";

export { localImageSrc } from "./Timeline";
export type { Entry } from "./Timeline";

const PLAN_HANDOFF_RE = /\b(handed off|plan handoff|sent to lead|PLAN_[A-Z0-9_]+\.md)\b/i;

async function postVsLog(payload: {
  team?: string;
  lane?: string;
  type: string;
  text: string;
  agent?: string;
  refs?: string[];
}) {
  try {
    await fetch("/__vibesquad/vs-log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("vs-log post failed", err);
  }
}

export async function triggerBrainstormRestart(opts: {
  agent: PaseoAgent;
  teamId: string;
  laneId: string;
  reason: string;
  usedTokens: number;
  pendingPrompt?: string;
  summaryUpdate?: string;
  profileName?: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string | null;
  deferOpenTab?: boolean;
}): Promise<{ newAgentId: string | null; title?: string; retired?: boolean; pendingPrompt?: string; pane?: ReturnType<typeof paneOfAgent>; agent?: PaseoAgent }> {
  const { agent, teamId, laneId, reason, usedTokens: ut, pendingPrompt, summaryUpdate, profileName, model, modeId, thinkingOptionId, deferOpenTab } = opts;
  const pane = paneOfAgent(agent.id);
  const res = await fetch("/__vibesquad/brainstorm-restart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agentId: agent.id,
      teamId,
      laneId,
      reason,
      usedTokens: ut,
      // profileName / model / modeId / thinkingOptionId are whitelisted body keys: safe across the remote relay.
      ...(profileName ? { profileName } : {}),
      ...(model ? { model } : {}),
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      // Prompt and brief text never cross the remote relay (REMOTE_FORBIDDEN_BODY_KEYS).
      ...(pendingPrompt && !isRemote() ? { pendingPrompt } : {}),
      ...(summaryUpdate && !isRemote() ? { summaryUpdate } : {}),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if ((!res.ok || body.ok === false) && !DEMO) {
    throw new Error(body.error ?? `brainstorm-restart failed (${res.status})`);
  }
  if (body.retired) {
    removeLocalAgent(agent.id);
    return { newAgentId: null, retired: true, pendingPrompt: body.pendingPrompt ?? pendingPrompt };
  }
  const newAgentId: string = body.newAgentId || `demo-bs-${Date.now().toString(36)}`;
  const title: string = body.title || titleFor("brainstorm", laneId, { laneId });
  const createdAgent: PaseoAgent =
    body.agent ??
    ({
      ...agent,
      id: newAgentId,
      title,
      status: "idle",
      updatedAt: new Date().toISOString(),
      lastUsage: { contextWindowUsedTokens: 0, inputTokens: 0 },
      labels: {
        ...((agent.labels ?? {}) as Record<string, string>),
        team: teamId,
        lane: laneId,
        role: "brainstorm",
        "vs.restarted-from": agent.id,
        "vs.restart-tokens": String(ut),
        "vs.restart-reason": reason,
        "vs.mock-tokens": "",
      },
    } as unknown as PaseoAgent);
  upsertLocalAgent(createdAgent, deferOpenTab ? undefined : agent.id);
  if (!deferOpenTab) openAgentInTab(newAgentId, pane, agent.id);
  // Remotely the server never saw pendingPrompt, so hand it to the fresh Buddy over the relay instead.
  if (pendingPrompt && isRemote() && body.newAgentId) {
    await sendMessage(newAgentId, pendingPrompt).catch(() => undefined);
  }
  return { newAgentId, title, pane, agent: createdAgent };
}

/** `chatOnly` (sky-gods zones): messages + composer only. The right dock (Changes/Files/Terminal) is never rendered, never read from or written to the shared `vs.right-dock.open` key, and `vs:open-right-dock` is ignored. */
type DrawerProps = { agent: PaseoAgent; onClose: () => void; onSuccessor?: (profileName?: string, draft?: HandoffDraft) => void; active?: boolean; chatOnly?: boolean; phoneChat?: boolean; pinDecisions?: boolean; noContextPanel?: boolean; compactOverlordChat?: boolean; compactTarget?: string; composerPrompts?: ReactNode; decisionFocus?: { id: string }; /** The host lists this chat's open decisions elsewhere (the cockpit rail's Needs you): no Decisions block in the chat. */ decisionsInRail?: boolean; onChatDecisions?: (agentId: string, decisions: ChatDecisionState[]) => void; openCouncil?: boolean; onCouncilOpened?: () => void };

/** Provider switches staged but not yet sent, per agent id (survives AgentDrawer unmount/remount). */
export const stagedSwitchByAgent = new Map<string, ProviderSwitchTarget>();

type PendingSwitchSend = {
  target: ProviderSwitchTarget;
  newAgentId: string;
  pane: ReturnType<typeof paneOfAgent>;
  text: string;
  send: () => Promise<void>;
  retireOldAgent?: PaseoAgent;
};
/** Tracks an already-spawned provider-switch successor whose owner message failed to send, so retrying reuses it and keeps the same clientMsgId. */
export const pendingSwitchSendByAgent = new Map<string, PendingSwitchSend>();

function formatSwitchLabel(agent: Pick<HandoffAgentLike, "provider" | "model">): string {
  const prov = providerSpec(agent.provider ?? "");
  return `${prov.symbol} ${prov.name}${agent.model ? ` (${agent.model})` : ""}`;
}

function isSameHandoffChat(from: PaseoAgent, to: PaseoAgent): boolean {
  return isLeadAgentRole((from.labels as Record<string, string> | undefined)?.role) && isSameLeadLane(from, to);
}

function restoreTextToKey(targetId: string, text: string) {
  if (!text) return;
  const key = `${targetId}:draft`;
  setDraftByKey(key, restoredDraft(text, getDraft(key)));
}

function moveStillHeldImages(fromId: string, toId: string, sentImages: DraftImageView[]) {
  if (!sentImages.length || fromId === toId) return;
  const fromKey = `${fromId}:images`;
  const sentIds = new Set(sentImages.map((i) => i.id));
  const toMove = getImages(fromKey).filter((i) => sentIds.has(i.id));
  if (!toMove.length) return;
  addImages(`${toId}:images`, toMove.map((i) => new File([i.blob], i.name, { type: i.mimeType })));
  for (const i of toMove) removeImage(fromKey, i.id);
}

export const AgentDrawer = memo(function AgentDrawer({ agent, onClose, onSuccessor, active = true, chatOnly = false, phoneChat = false, pinDecisions = false, noContextPanel = false, compactOverlordChat, compactTarget, composerPrompts, decisionFocus, decisionsInRail = false, onChatDecisions, openCouncil = false, onCouncilOpened }: DrawerProps) {
  useTeams();
  const labels = (agent.labels ?? {}) as Record<string, string>;
  const prov = providerSpec(agent.provider);
  const restartedFrom = labels["vs.restarted-from"] || "";
  const restartReason = labels["vs.restart-reason"] || "";
  const handoffFrom = handoffPredecessorIdOf(agent);
  const predLink = leadPredecessorLinkOf(agent);
  const roleLower = (labels.role ?? "").trim().toLowerCase();
  const handoffChain = Boolean(isLeadAgentRole(roleLower) && predLink);
  const predecessorId = predLink?.id;
  const switchLabel = formatSwitchLabel(agent);
  const laneLabel = labels.lane || labels.lead || "";
  const autoPageForOwner = Boolean(isBrainstormAgent(agent) || bustRoleForAgent(agent) === "overlord" || compactOverlordChat);
  const handoffOpts = useMemo(
    () =>
      handoffChain
        ? {
            handoffChain: true,
            autoPageForOwner,
            switchLabelOf: formatSwitchLabel,
            currentAgent: {
              id: agent.id,
              provider: agent.provider,
              model: agent.model,
              title: agent.title ?? undefined,
              createdAt: agent.createdAt,
              labels: {
                team: labels.team,
                lane: laneLabel,
                role: labels.role,
                ...(handoffFrom ? { "vs.handoff-from": handoffFrom } : {}),
                ...(restartedFrom ? { "vs.restarted-from": restartedFrom } : {}),
                ...(restartReason ? { "vs.restart-reason": restartReason } : {}),
              },
            },
          }
        : autoPageForOwner
          ? { autoPageForOwner: true }
          : undefined,
    [handoffChain, autoPageForOwner, agent.id, agent.provider, agent.model, agent.title, agent.createdAt, labels.team, laneLabel, labels.role, handoffFrom, restartedFrom, restartReason],
  );
  const conversationKey = handoffChain ? handoffMountKey(handoffOpts?.currentAgent) : agent.id;
  const { entries, error, hasMore, loadingMore, loadMore, loaded, fillGap, fillingGap, gapError } = useHandoffTimeline(agent.id, agent.status, active, predecessorId, switchLabel, handoffOpts);
  const hubPin = pinDecisions && labels.role === "lead" ? findPinForAgent(agent.id) : null;
  const stickyDecisions = pinDecisions && ((Boolean(compactOverlordChat) && !phoneChat) ||
    Boolean(hubPin && isHubPin(hubPin) && hubPin.lead?.agent.id === agent.id));
  const pinnedDecision = usePinnedDecision(agent.id, entries, pinDecisions && !stickyDecisions);
  const chatDecisions = useChatDecisions(agent.id, entries, true);
  const decisionStates = useMemo(() => new Map(chatDecisions.map(offer => [chatAskDismissKey(offer.id, offer.sourceRef), offer.answered])), [chatDecisions]);
  const showStickyDecisions = stickyDecisions && !decisionsInRail;
  const stickyOffers = useMemo(
    () => (showStickyDecisions ? chatDecisions.filter(offer => !offer.answered && !(phoneChat && offer.kind !== "answer" && decisionApplyProposal(offer))) : []),
    [showStickyDecisions, chatDecisions, phoneChat],
  );
  const stickyOfferKeys = useMemo(
    () => new Set(stickyOffers.map(offer => chatAskDismissKey(offer.id, offer.sourceRef))),
    [stickyOffers],
  );
  const showPinnedDecision = Boolean(pinnedDecision && !(phoneChat && pinnedDecision.kind !== "answer" && decisionApplyProposal(pinnedDecision)));
  useEffect(() => onChatDecisions?.(agent.id, chatDecisions), [agent.id, chatDecisions, onChatDecisions]);
  // Staged switches survive a drawer remount (Boring tab changes, re-keying) for the same agent: kept per agent id outside React state.
  const { providers } = useProfiles();
  const [pendingSwitch, setStagedSwitchState] = useState<ProviderSwitchTarget | null>(() => stagedSwitchByAgent.get(agent.id) ?? null);
  const stagedSwitch = providers.some(p => p.id === pendingSwitch?.provider && p.status === "active" && !p.disabled)
    ? pendingSwitch
    : null;
  const setStagedSwitch = (t: ProviderSwitchTarget | null) => {
    if (t) stagedSwitchByAgent.set(agent.id, t);
    else {
      stagedSwitchByAgent.delete(agent.id);
      const failed = oneChatSwapFor(agent); // cancelling the switch also drops its failed attempt and Retry
      if (failed?.fromDraft) dismissOneChatSwap(failed.key);
    }
    setStagedSwitchState(t);
  };
  const [draft, setDraft, clearDraft] = useDraft(`${agent.id}:draft`);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryText, setSummaryText] = useState<string>("");
  const [summaryPath, setSummaryPath] = useState<string>("");
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summarySaving, setSummarySaving] = useState(false);
  const [inboxParking, setInboxParking] = useState(false);
  const [inboxToast, setInboxToast] = useState("");
  const feedbackKey = `vs.restart-feedback.${agent.id}`;
  const [feedbackDismissed, setFeedbackDismissed] = useState(() => localStorage.getItem(feedbackKey) === "1");
  const [lastSteered, setLastSteered] = useState<string | null>(null);
  const queuedItems = useQueued(agent.id);
  const [permInputs, setPermInputs] = useState<Record<string, string>>({});
  // Conference B2: only the Squad's RiffBot (hub lane brainstorm) can ask a guest model; the server re-checks.
  const isRiffBot = bustRoleForAgent(agent) === "riffbot";
  const [councilOpen, setCouncilOpen] = useState(false);
  useEffect(() => {
    if (!isRiffBot || !openCouncil || !loaded) return;
    setCouncilOpen(true);
    onCouncilOpened?.();
  }, [isRiffBot, openCouncil, loaded, onCouncilOpened]);
  const guestAsks = useCouncilAsks(agent.id, isRiffBot);
  const [dockOpen, setDockOpen] = useState(() => !chatOnly && localStorage.getItem("vs.right-dock.open") === "true");

  const imgs = useImageDraft(`${agent.id}:images`);
  const atts = useAttachments(`${agent.id}:files`);
  const ctxSrc = useCtxSources(agent.id);
  const [paneDrop, setPaneDrop] = useState(false);
  setAgentCwd(agent.id, agent.cwd);

  const vibe = useVibe();
  const boringChat = vibe === "boring" && !chatOnly;
  const [ctxPanelOpen, toggleCtxPanel] = useContextPanel();
  // One Chat's Tools panel: open state lives here only, so chatOnly still leaves the shared dock/panel state alone.
  const [toolsOpen, setToolsOpen] = useState(false);
  const drawerRef = useRef<HTMLElement>(null);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const toolsId = useId();
  const toolsDocked = useContext(MockChatContext) !== null; // new look: under the conversation, not over it
  const closeTools = () => {
    setToolsOpen(false);
    toolsButton.current?.focus();
  };
  usePhoneBackLayer(Boolean(compactOverlordChat && toolsOpen), closeTools);
  useEffect(() => {
    if (!compactOverlordChat || !toolsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      const aside = drawerRef.current;
      if (!aside) return;
      // Focus inside the drawer is handled by <aside>'s onKeyDown (leaving inputs/dialogs inside Tools alone).
      if (e.target instanceof Node && aside.contains(e.target)) return;
      const isVisible = (el: HTMLElement) => {
        if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return false;
        if (el.getClientRects().length === 0) return false;
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
      };
      const panel = aside.querySelector<HTMLElement>(".chat-tools-panel");
      if (!panel || !isVisible(panel)) return;
      if (document.querySelector("dialog[open], [role='dialog'], .modal-back")) return;
      if ([...document.querySelectorAll<HTMLElement>('[role="menu"]')].some(isVisible)) return;
      if (e.target instanceof Element && e.target.closest(".shell-v2-cockpit-menu[open], [data-owns-escape]")) return;
      e.preventDefault();
      e.stopPropagation();
      closeTools();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [compactOverlordChat, toolsOpen]);
  const isBs = isBrainstormAgent(agent);
  const isTopicBs = isTopicBrainstorm(agent);
  const { team, laneId: resolvedLaneId } = teamForAgent(agent);
  const { restartTokens } = getBrainstormThresholds(team);
  const bsUsedTokens = isBs ? brainstormUsedTokens(agent) : 0;
  const used = usedTokens(agent);
  const budget = budgetFor(agent);
  const agentType = classifyAgent(agent);
  const teamId = labels.team || team.id || "vibesquad";
  const laneId = (labels.lane || labels.lead || resolvedLaneId || team.lanes?.[0]?.id || "vibesquad").toLowerCase();
  const att = attentionOf(agent);

  const runningSubs = entries.filter(
    (e) => e.item?.type === "tool_call" && e.item?.detail?.type === "sub_agent" && e.item?.status === "running",
  ).length;

  const working = useWorkingMembers(agent.id, isBs, team.id, laneId);
  // A sub_agent call that names a running child agent (detail.subAgentId / agentId) is already a chip: count it once.
  // Calls carrying no id can't be matched to a child agent, so they stay counted.
  const workingIds = new Set(working.map((m) => m.agent.id));
  const extraSubs = entries.filter((e) => {
    const d = e.item?.detail;
    return e.item?.type === "tool_call" && d?.type === "sub_agent" && e.item?.status === "running" && !workingIds.has(d.subAgentId ?? d.agentId);
  }).length;

  const lastAssistantMsg = (() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const it = entries[i]?.item;
      if (it?.type === "assistant_message" && typeof it.text === "string" && it.text.trim()) {
        return it.text;
      }
    }
    return "";
  })();
  const planHandedOff = isBs && PLAN_HANDOFF_RE.test(lastAssistantMsg);

  const usedK = Math.round(bsUsedTokens / 1000);
  const restartK = Math.round(restartTokens / 1000);
  const bsPct = Math.min(100, Math.max(0, (bsUsedTokens / Math.max(1, restartTokens)) * 100));
  const bsTone = bsUsedTokens >= restartTokens ? "red" : "ok";

  useEffect(() => {
    setFeedbackDismissed(localStorage.getItem(feedbackKey) === "1");
  }, [feedbackKey]);

  // A staged (not-yet-committed) provider switch is specific to one agent: drop it when the drawer changes agent.
  useEffect(() => {
    setStagedSwitchState(stagedSwitchByAgent.get(agent.id) ?? null);
  }, [agent.id]);

  useEffect(() => {
    if (agent.status !== "running") setLastSteered(null);
  }, [agent.status]);

  useEffect(() => {
    if (!chatOnly) localStorage.setItem("vs.right-dock.open", String(dockOpen));
  }, [dockOpen, chatOnly]);

  useEffect(() => {
    if (chatOnly) return;
    const onOpenDock = () => setDockOpen(true);
    window.addEventListener("vs:open-right-dock", onOpenDock);
    return () => window.removeEventListener("vs:open-right-dock", onOpenDock);
  }, [chatOnly]);

  const loadSummary = useCallback(async () => {
    const opGen = agentGenRef.current;
    setSummaryLoading(true);
    try {
      const res = await fetch(`/__vibesquad/brainstorm-summary?lane=${encodeURIComponent(laneId)}`);
      const body = await res.json().catch(() => ({}));
      if (agentGenRef.current === opGen && body.ok) {
        setSummaryText(String(body.content ?? ""));
        setSummaryPath(String(body.path ?? `docs/brainstorm/${laneId}.md`));
      }
    } catch (err) {
      console.warn("Failed to load brainstorm summary", err);
    } finally {
      if (agentGenRef.current === opGen) setSummaryLoading(false);
    }
  }, [laneId]);

  const toggleSummary = () => {
    const next = !summaryOpen;
    setSummaryOpen(next);
    if (next) void loadSummary();
  };

  const saveSummary = async () => {
    const opGen = agentGenRef.current;
    setSummarySaving(true);
    try {
      const res = await fetch("/__vibesquad/brainstorm-summary", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ laneId, content: summaryText }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `Save failed (${res.status})`);
    } catch (err) {
      if (agentGenRef.current === opGen) alert(`Summary save failed: ${err}`);
    } finally {
      if (agentGenRef.current === opGen) setSummarySaving(false);
    }
  };

  const doRestart = useCallback(
    async (reason: string, pendingPrompt?: string, profileName?: string, model?: string, modeId?: string, thinkingOptionId?: string | null) => {
      if (restarting) return undefined;
      const opGen = agentGenRef.current;
      setRestarting(true);
      try {
        const r = await triggerBrainstormRestart({
          agent,
          teamId,
          laneId,
          reason,
          usedTokens: bsUsedTokens,
          pendingPrompt,
          profileName,
          model,
          modeId,
          thinkingOptionId,
        });
        if (pendingPrompt !== undefined && !r.retired) clearDraft();
        return r;
      } catch (err) {
        if (agentGenRef.current === opGen) alert(`Brainstorm restart failed: ${err}`);
        return undefined;
      } finally {
        if (agentGenRef.current === opGen) setRestarting(false);
      }
    },
    [agent, bsUsedTokens, clearDraft, laneId, restarting, teamId],
  );

  // One Chat runs a Lead switch in place (no dialog): only from idle, and nothing is sent until it settles.
  const inPlaceSwap = !!compactOverlordChat && !!onSuccessor && !isBs && kindOf(agent) === "lead";
  const swap = useOneChatSwap(inPlaceSwap ? agent : null);
  const swapping = swap?.phase === "switching";
  const swapBlocked = inPlaceSwap ? unfinishedSwapReason(swap) ?? swapBlockedReason(agent, queuedItems.length, busy) : null;
  const stagedSwapBlocked = inPlaceSwap && stagedSwitch
    ? swapBlocked ?? (imgs.images.length ? "Images can't go with a switch. Remove them, or cancel the switch." : null)
    : null;

  // B16: Normal mode owns one shared config instance for the header and the composer bar. `active` is gated so Psycho (whose
  // DrawerHeader has its own hook) never gets a second Shift+Tab listener from here.
  const boringCfg = useAgentConfig({ agent, active: active && (boringChat || phoneChat), isBs, onSuccessor, doRestart, stagedSwitch, onStageSwitch: setStagedSwitch, enabled: boringChat || compactOverlordChat || phoneChat, switchBlocked: swapBlocked, demoHandoff: inPlaceSwap });

  const sendLock = useRef(createSendLock());
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [sendError, setSendError] = useState<string | null>(null);
  const [lateSendNotice, setLateSendNotice] = useState<string | null>(null);
  const lastBehavior = useRef<ActiveTurnBehavior | null>(null);
  const prevComposerAgentRef = useRef(agent.id);
  const prevAgentRef = useRef(agent);
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const agentGenRef = useRef(0);
  const restoreTargetFor = (sendTarget: PaseoAgent): { id: string; isSuccessor: boolean } => {
    const cur = agentRef.current;
    if (mountedRef.current && cur.id !== sendTarget.id && isSameHandoffChat(sendTarget, cur)) {
      return { id: cur.id, isSuccessor: true };
    }
    return { id: sendTarget.id, isSuccessor: false };
  };
  // On a live server-initiated lead handoff (same mounted drawer, new agent.id):
  // carry over unsent draft & attachments before paint (UI-initiated swaps own moving theirs),
  // move any queued messages into the new draft so they are never stranded/pruned or auto-sent,
  // and reset transient per-agent UI/send state so stale state or late replies never leak.
  useLayoutEffect(() => {
    const prevAgent = prevAgentRef.current;
    const prevId = prevComposerAgentRef.current;
    if (prevId === agent.id) {
      prevAgentRef.current = agent;
      if (consumeQueuedMovedToDraft(agent.id)) {
        setLateSendNotice("Your queued message wasn't sent before the handoff. It's in your draft.");
      }
      return;
    }
    prevComposerAgentRef.current = agent.id;
    prevAgentRef.current = agent;
    agentGenRef.current += 1;
    const sameHandoff = isSameHandoffChat(prevAgent, agent);
    if (sameHandoff && !oneChatSwapFor(agent)) moveComposer(prevId, agent.id);
    let movedQueued = sameHandoff ? consumeQueuedMovedToDraft(agent.id) : false;
    if (sameHandoff) {
      const queued = takeQueued(prevId);
      if (queued.length) {
        restoreTextToKey(agent.id, restoreText(queued));
        const qImages = queued.flatMap((q) => q.images ?? []);
        if (qImages.length) {
          addImages(`${agent.id}:images`, qImages.map((im) => new File([im.blob], im.name, { type: im.mimeType })));
        }
        movedQueued = true;
      }
    }
    sendLock.current = createSendLock();
    lastBehavior.current = null;
    setBusy(false);
    setRestarting(false);
    setSummaryOpen(false);
    setSummaryText("");
    setSummaryPath("");
    setSummaryLoading(false);
    setSummarySaving(false);
    setLastSteered(null);
    setSendError(null);
    if (movedQueued) {
      setLateSendNotice("Your queued message wasn't sent before the handoff. It's in your draft.");
    } else if (!sameHandoff) {
      setLateSendNotice(null);
    }
  }, [agent.id]);

  // Also show the notice when the drawer is already open on the successor when rescueHandedOffQueues runs.
  useEffect(() => {
    const check = () => {
      if (consumeQueuedMovedToDraft(agent.id)) {
        setLateSendNotice("Your queued message wasn't sent before the handoff. It's in your draft.");
      }
    };
    check();
    return subscribeQueuedMovedToDraft(check);
  }, [agent.id]);

  /** One Chat only (idea-3240): a verb, an armed chip or a one-send recipient takes this send. False = send to the chat's own agent. */
  // Sync decision (L2): the lock is taken before any await, so a second Enter cannot slip in.
  const sendElsewhereWanted = (): boolean => {
    const { chip, recipient } = getOneChatArmed();
    if (!parseOneChatVerb(draft) && !chip && (!recipient || recipient === agent.id)) {
      if (recipient) setOneChatRecipient(null);
      return false;
    }
    return true;
  };
  const sendElsewhere = async (behavior: ActiveTurnBehavior): Promise<boolean> => {
    const opGen = agentGenRef.current;
    const sendTarget = agent;
    const sendTargetId = agent.id;
    const verb = parseOneChatVerb(draft);
    const { chip, recipient } = getOneChatArmed();
    const typed = draft;
    const note = (text: string, tone?: "ok" | "err") => addOneChatReceipt(sendTargetId, text, tone);
    const preview = () => { const t = typed.trim(); return t.length > 140 ? `${t.slice(0, 139)}…` : t || "(files)"; };
    setSendError(null);
    lastBehavior.current = behavior;
    if ((verb || chip) && (!typed.trim() || imgs.images.length || atts.items.length || ctxSrc.items.length)) {
      const what = verb ? `/${verb.verb}` : "This reply";
      setSendError(typed.trim() ? `${what} takes text only. Remove the attachments first.` : `${what} needs text.`);
      return true;
    }
    const sentFiles = atts.items;
    const sentCtx = ctxSrc.items;
    const sentImages = imgs.images;
    await guardedSend({
      lock: sendLock.current,
      clear: () => {
        if (agentGenRef.current === opGen) {
          setBusy(true);
          setLateSendNotice(null);
        }
        clearDraft();
        // Accepted: a verb spends the one-send recipient even if its text is restored on failure.
        setOneChatRecipient(null); // a one-send recipient is spent by any send, a verb included
        if (verb) return; // an armed chip waits for the reply it was set for
        setOneChatChip(null);
      },
      restore: () => {
        if (agentGenRef.current === opGen && mountedRef.current) {
          setDraft(restoredDraft(typed, draftRef.current));
          const now = getOneChatArmed();
          if (verb || now.chip || now.recipient) return; // something newer was armed meanwhile
          if (chip) setOneChatChip(chip);
          else setOneChatRecipient(recipient);
          return;
        }
        const target = restoreTargetFor(sendTarget);
        restoreTextToKey(target.id, typed);
        if (target.isSuccessor) {
          moveStillHeldImages(sendTargetId, target.id, sentImages);
          const now = getOneChatArmed();
          if (!verb && !now.chip && !now.recipient) {
            if (chip) setOneChatChip(chip);
            else setOneChatRecipient(recipient);
          }
        }
      },
      onError: (e) => {
        if (agentGenRef.current === opGen && mountedRef.current) {
          const why = e instanceof Error ? e.message : String(e);
          setSendError(verb ? why : `Send failed: ${why}`);
          return;
        }
        if (restoreTargetFor(sendTarget).isSuccessor) {
          setLateSendNotice("Your previous message wasn't delivered. It's in your draft.");
        }
      },
      run: async () => {
        if (verb) {
          const kept = await runOneChatVerb(verb, {
            teamId, laneId, cwd: agent.cwd ?? "", note,
            replaceLead: (prompt) => {
              if (!onSuccessor || isBs || kindOf(agent) !== "lead") throw new Error("This chat has no lead to replace.");
              if (swapBlocked) throw new Error(swapBlocked);
              onSuccessor(undefined, stageHandoffDraft(prompt, typed, () => getDraft(`${sendTargetId}:draft`), clearDraft));
            },
          });
          return kept === "keep" ? undefined : true;
        }
        if (chip) {
          // The chip payload has no behavior field: Ctrl+Enter on a chip is a plain reply, `behavior` does not apply.
          const receipt = await chip.payload.send(typed);
          note(receipt || `${chip.label} · sent: ${preview()}`);
          return true;
        }
        const to = getPaseoState().agents.get(recipient!);
        if (!to || to.archivedAt || to.status === "closed") throw new Error("That agent is no longer running. Press ✕ to message this chat instead.");
        const composed = await composeMessage(formatBtwPrompt(typed.trim() ? typed : sentImages.length ? "(image)" : ""), sentFiles);
        const expanded = await expandFolderMentions(composed, to.provider, async (dir) => {
          const res = await vsListDirectory(agent.cwd ?? "", dir);
          return res.entries.map((e) => ({ path: e.path, kind: e.kind }));
        });
        const text = appendContext(expanded, sentCtx);
        await sendMessage(to.id, text, sentImages.length ? await blobsToPaseoImages(sentImages) : undefined, { activeTurnBehavior: behavior });
        if (sentImages.length) rememberSent(to.id, text, sentImages);
        if (agentGenRef.current === opGen) {
          imgs.clear();
          atts.clear();
          ctxSrc.clear();
        }
        note(`Sent to ${readableLeadTitle(to) ?? to.title ?? "agent"}: ${preview()}`);
        return true;
      },
    });
    if (agentGenRef.current === opGen) setBusy(false);
    return true;
  };

  const sendWithBehavior = async (behavior: ActiveTurnBehavior, overrideText?: string, forceImmediate = false) => {
    if (!draft.trim() && !imgs.images.length && !atts.items.length && !ctxSrc.items.length && overrideText === undefined) return;
    if (sendLock.current.held) return;
    if (stagedSwapBlocked || (inPlaceSwap && oneChatSwapFor(agent)?.phase === "switching")) return;
    // Before the queue branch: a verb typed while the agent runs is handled now, not queued.
    if (compactOverlordChat && overrideText === undefined && oneChatFoldOn("f0") && sendElsewhereWanted() && await sendElsewhere(behavior)) return;
    const opGen = agentGenRef.current;
    const sentFiles = atts.items;
    const sentCtx = ctxSrc.items;
    const sentImages = imgs.images;
    const base = overrideText !== undefined ? overrideText : draft.trim() ? draft : imgs.images.length ? "(image)" : "";
    const formattedBase = formatBtwPrompt(base);
    const typed = draft;
    const sendTarget = agent;
    const sendTargetId = agent.id;
    const pinnedAnswer = pinnedDecision;
    const pinnedProjectScope = findPinForAgent(sendTargetId)?.squad.id ?? labels.team ?? "";
    const pinnedCanonicalId = pinnedAnswer ? scopedChatAskId(pinnedAnswer.id, pinnedProjectScope) : "";
    const pinnedDismissKey = pinnedAnswer ? chatAskDismissKey(pinnedCanonicalId, pinnedAnswer.sourceRef) : "";
    const dismissPinnedAfterSend =
      !stickyDecisions &&
      canDismissPinnedAnswer(pinnedAnswer, {
        agentId: sendTargetId,
        predecessorId,
        typedText: typed,
        slashCommands: FALLBACK_COMMANDS,
        overrideText,
        alreadyDismissed: pinnedAnswer ? isDecisionDismissed(pinnedCanonicalId, [], { sourceRef: pinnedAnswer.sourceRef }) : false,
        canAnswer: getDeviceRole() === "owner" && !getLocalReadOnly(),
      });
    setSendError(null);
    lastBehavior.current = behavior;

    if (behavior === "steer" && shouldQueueOnSend(agent.status, forceImmediate) && !stagedSwitch && overrideText === undefined) {
      // Attachments queue like text: snapshot the composed text + image blobs now, the idle flush sends both.
      try {
        const composed = await composeMessage(formattedBase, sentFiles);
        const expanded = await expandFolderMentions(composed, agent.provider, async (dir) => {
          const res = await vsListDirectory(agent.cwd ?? "", dir);
          return res.entries.map((e) => ({ path: e.path, kind: e.kind }));
        });
        const queuedText = appendContext(expanded, sentCtx);
        const queuedImages = imgs.images.map((im) => ({ name: im.name, mimeType: im.mimeType, blob: im.blob }));
        enqueueQueued(sendTargetId, {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text: queuedText,
          createdAt: Date.now(),
          ...(queuedImages.length ? { images: queuedImages } : {}),
        });
        commitPendingBuildRequests(sendTargetId, queuedText);
        if (agentGenRef.current === opGen) {
          clearDraft();
          imgs.clear();
          atts.clear();
          ctxSrc.clear();
        }
      } catch (e) {
        if (agentGenRef.current === opGen) setSendError(`Queue failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return;
    }

    const switching = stagedSwitch && normalizeProviderId(stagedSwitch.provider) !== normalizeProviderId(agent.provider);
    const openHandoff = switching && !isBs && kindOf(agent) === "lead" ? onSuccessor : undefined;
    const phoneBubbleOwner = Boolean(phoneChat && compactOverlordChat && (!DEMO || isDemoFailSend()));
    const existingPendingIds = phoneBubbleOwner ? new Set(getPending().map((p) => p.id)) : null;
    let pendingBubble = false;
    const hasFailedBubble = () => Boolean(
      pendingBubble && existingPendingIds && getPending().some(
        (p) => p.agentId === sendTargetId && p.state === "failed" && !existingPendingIds.has(p.id),
      ),
    );
    await guardedSend({
      lock: sendLock.current,
      clear: () => {
        if (agentGenRef.current === opGen) {
          setBusy(true);
          setLateSendNotice(null);
        }
        if (!openHandoff) clearDraft();
      },
      restore: () => {
        if (openHandoff) return;
        // On phone chat, a failed send stays in its inline Retry bubble (bound to the original clientMsgId).
        // Do not restore the draft or keep attachments ready to send, so Retry + Send cannot double-send.
        if (hasFailedBubble()) {
          if (agentGenRef.current === opGen && mountedRef.current) {
            imgs.clear();
            atts.clear();
            ctxSrc.clear();
          }
          return;
        }
        if (agentGenRef.current === opGen && mountedRef.current) {
          setDraft(restoredDraft(typed, draftRef.current));
          return;
        }
        const target = restoreTargetFor(sendTarget);
        restoreTextToKey(target.id, typed);
        if (target.isSuccessor) moveStillHeldImages(sendTargetId, target.id, sentImages);
      },
      onError: (e) => {
        if (agentGenRef.current === opGen && mountedRef.current) {
          // On the new-look phone chat, sendMessage already shows the failed bubble inline with Retry & Dismiss.
          if (hasFailedBubble()) return;
          setSendError(`Send failed: ${e instanceof Error ? e.message : String(e)}`);
          return;
        }
        if (restoreTargetFor(sendTarget).isSuccessor) {
          setLateSendNotice("Your previous message wasn't delivered. It's in your draft.");
        }
      },
      run: async () => {
        // Small text files are inlined; large/binary files were rejected at drop time (no upload route).
        const composed = await composeMessage(formattedBase, sentFiles);
        // Providers that ignore `@dir/` (Gemini) get a time-boxed "Folder: …" listing line appended.
        const expanded = await expandFolderMentions(composed, agent.provider, async (dir) => {
          const res = await vsListDirectory(agent.cwd ?? "", dir);
          return res.entries.map((e) => ({ path: e.path, kind: e.kind }));
        });
        // @git / @terminal / @chat pills expand into fenced blocks for every provider.
        const text = appendContext(expanded, sentCtx);

        // Seamless provider switch: the user staged a new provider in the top bar, so hand the message to it now.
        if (switching) {
          const switchTarget = stagedSwitch;
          if (openHandoff) {
            const message = !typed.trim() && imgs.images.length && text === "(image)" ? "" : text;
            const snapshot = stageHandoffDraft(
              message, overrideText === undefined ? typed : undefined,
              () => getDraft(`${agent.id}:draft`),
              clearDraft,
            );
            openHandoff(switchTarget.profile, {
              text: snapshot.text,
              onSpawned() {
                snapshot.onSpawned();
                if (inPlaceSwap) { // inlined into the message above, so the new lead's composer must not get them again
                  sentFiles.forEach(f => atts.remove(f.id));
                  sentCtx.forEach(c => ctxSrc.remove(c.id));
                }
                if (stagedSwitchByAgent.get(agent.id) === switchTarget) setStagedSwitch(null);
              },
              ...(switchTarget.model ? { model: switchTarget.model } : {}),
              ...(switchTarget.thinkingOptionId !== undefined ? { thinkingOptionId: switchTarget.thinkingOptionId } : {}),
              ...(switchTarget.modeId ? { modeId: switchTarget.modeId } : {}),
              ...(switchTarget.model && switchTarget.modelPicked ? { ownerPick: true } : {}),
            });
            return true;
          }
          const turnsText = entries
            .slice(-12)
            .map((e) => {
              const it = e.item;
              if (it?.type === "user_message" && typeof it.text === "string") return `User: ${stripBootPreamble(it.text)}`;
              if (it?.type === "assistant_message" && typeof it.text === "string") return `Assistant: ${it.text}`;
              return null;
            })
            .filter((line): line is string => typeof line === "string")
            .join("\n");
          const recap = turnsText ? `Recent conversation before provider switch:\n\n${turnsText}` : "";
          const nextLabels = {
            ...labels,
            ...(switchTarget.profile ? { profile: switchTarget.profile } : {}),
          };
          // A Lead's live labels.profile must stay intact: the successor is spawned, this agent isn't flipped in place.
          if (kindOf(agent) !== "lead") await updateAgent(agent.id, { labels: nextLabels });
          const payload = imgs.images.length ? await blobsToPaseoImages(imgs.images) : undefined;
          const existingPending = pendingSwitchSendByAgent.get(agent.id);
          if (existingPending) {
            const send = existingPending.text === text
              ? existingPending.send
              : prepareMessage(existingPending.newAgentId, text, payload, { activeTurnBehavior: behavior });
            const nextPending: PendingSwitchSend = { ...existingPending, text, send };
            pendingSwitchSendByAgent.set(agent.id, nextPending);
            pendingBubble = true;
            await send();
            if (nextPending.retireOldAgent) upsertLocalAgent(nextPending.retireOldAgent, agent.id);
            pendingSwitchSendByAgent.delete(agent.id);
            setStagedSwitch(null);
            openAgentInTab(nextPending.newAgentId, nextPending.pane, agent.id);
          } else if (isBs) {
            if (switchTarget.profile) setLastBrainstormProfile(switchTarget.profile);
            const r = await triggerBrainstormRestart({
              agent,
              teamId,
              laneId,
              reason: "provider-switch",
              usedTokens: bsUsedTokens,
              pendingPrompt: recap || undefined,
              profileName: switchTarget.profile,
              model: switchTarget.model,
              modeId: switchTarget.modeId,
              thinkingOptionId: switchTarget.thinkingOptionId,
              deferOpenTab: true,
            });
            if (r.newAgentId && !r.retired) {
              const send = prepareMessage(r.newAgentId, text, payload, { activeTurnBehavior: behavior });
              const pending: PendingSwitchSend = {
                target: switchTarget,
                newAgentId: r.newAgentId,
                pane: r.pane ?? paneOfAgent(agent.id),
                text,
                send,
                ...(r.agent ? { retireOldAgent: r.agent } : {}),
              };
              pendingSwitchSendByAgent.set(agent.id, pending);
              pendingBubble = true;
              await send();
              if (pending.retireOldAgent) upsertLocalAgent(pending.retireOldAgent, agent.id);
              pendingSwitchSendByAgent.delete(agent.id);
              setStagedSwitch(null);
              openAgentInTab(pending.newAgentId, pending.pane, agent.id);
            } else {
              setStagedSwitch(null);
            }
          } else if (recap) {
            // Never copy the previous lead's vs.handoff-from onto a provider-switch successor:
            // its actual immediate predecessor is vs.restarted-from (this agent).
            const spawned = await runnerSpawn({
              config: {
                ...providerSwitchConfig(switchTarget),
                cwd: agent.cwd,
                title: agent.title ?? agent.id,
              },
              initialPrompt: recap,
              serverPing: true,
              labels: providerSwitchLabels(nextLabels, agent.id, { modelDerived: Boolean(switchTarget.model && !switchTarget.modelPicked) }),
              // Keep the staged model/mode/thinking against the plugin's profile enforcement.
              env: {
                VS_PROFILE_OVERRIDE: "1",
                ...(switchTarget.model && !switchTarget.modelPicked ? { VS_PROFILE_DERIVED: "model" } : {}),
              },
            });
            const newId = spawned.id;
            if (spawned) upsertLocalAgent(spawned);
            if (newId) {
              const send = prepareMessage(newId, text, payload, { activeTurnBehavior: behavior });
              const pending: PendingSwitchSend = {
                target: switchTarget,
                newAgentId: newId,
                pane: paneOfAgent(agent.id),
                text,
                send,
              };
              pendingSwitchSendByAgent.set(agent.id, pending);
              pendingBubble = true;
              await send();
              pendingSwitchSendByAgent.delete(agent.id);
              setStagedSwitch(null);
              openAgentInTab(pending.newAgentId, pending.pane, agent.id);
            } else {
              setStagedSwitch(null);
            }
          } else {
            const spawned = await runnerSpawn({
              config: {
                ...providerSwitchConfig(switchTarget),
                cwd: agent.cwd,
                title: agent.title ?? agent.id,
              },
              initialPrompt: text,
              owner: true,
              labels: providerSwitchLabels(nextLabels, agent.id, { modelDerived: Boolean(switchTarget.model && !switchTarget.modelPicked) }),
              env: {
                VS_PROFILE_OVERRIDE: "1",
                ...(switchTarget.model && !switchTarget.modelPicked ? { VS_PROFILE_DERIVED: "model" } : {}),
              },
            });
            const newId = spawned.id;
            if (spawned) upsertLocalAgent(spawned);
            setStagedSwitch(null);
            if (newId) openAgentInTab(newId, paneOfAgent(agent.id), agent.id);
          }
          if (agentGenRef.current === opGen) {
            imgs.clear();
            atts.clear();
            ctxSrc.clear();
          }
          return true;
        }

        if (imgs.images.length) {
          const payload = await blobsToPaseoImages(imgs.images);
          pendingBubble = true;
          await sendMessage(sendTargetId, text, payload, { activeTurnBehavior: behavior });
          rememberSent(sendTargetId, text, imgs.images);
          if (agentGenRef.current === opGen) imgs.clear();
        } else {
          pendingBubble = true;
          await sendMessage(sendTargetId, text, undefined, { activeTurnBehavior: behavior });
        }
        commitPendingBuildRequests(sendTargetId, text);
        if (dismissPinnedAfterSend && pinnedAnswer && !isDecisionDismissed(pinnedCanonicalId, [], { sourceRef: pinnedAnswer.sourceRef })) {
          dismissDecision(pinnedDismissKey);
        }
        if (agentGenRef.current === opGen) {
          atts.clear();
          ctxSrc.clear();
          if (agent.status === "running" && behavior === "steer") setLastSteered(base || "(files)");
        }
        return true;
      },
    });
    if (agentGenRef.current === opGen) setBusy(false);
  };

  const send = () => sendWithBehavior("steer");
  const sendInterrupt = () => sendWithBehavior("interrupt");

  /** Before the new lead exists, a staged switch retries with what the composer holds now, not the first attempt's text. */
  const retrySwap = () => {
    if (!swap) return;
    if (swapRetryAction(swap, stagedSwitch) === "replay") { retryOneChatSwap(swap.key); return; }
    void sendWithBehavior("steer", composerEmpty ? "" : undefined);
  };
  const composerEmpty = !draft.trim() && !atts.items.length && !ctxSrc.items.length;
  // The failed attempt's message is gone (deleted, or its staged switch is): nothing left to retry.
  const canRetrySwap = !!swap && (!!swap.successorId || !swap.fromDraft || (!!stagedSwitch && !composerEmpty));
  const swapRetryBlocked = swap?.successorId ? null : swap && swapRetryAction(swap, stagedSwitch) === "staged-send" ? stagedSwapBlocked ?? swapBlocked : swapBlocked;

  const sendQueuedNow = async () => {
    if (swapping) return;
    const opGen = agentGenRef.current;
    const sendTarget = agent;
    const sendTargetId = agent.id;
    const items = takeQueued(sendTargetId);
    if (!items.length) return;
    const combinedText = restoreText(items);
    try {
      await flushQueued(sendTargetId, combinedText, items.flatMap((q) => q.images ?? []));
      if (agentGenRef.current === opGen) setLastSteered(combinedText);
    } catch (e) {
      if (agentGenRef.current === opGen && mountedRef.current) {
        requeueQueued(sendTargetId, items);
        setSendError(`Send failed: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const target = restoreTargetFor(sendTarget);
      if (target.isSuccessor) {
        restoreTextToKey(target.id, combinedText);
        const qImages = items.flatMap((q) => q.images ?? []);
        if (qImages.length) {
          addImages(`${target.id}:images`, qImages.map((im) => new File([im.blob], im.name, { type: im.mimeType })));
        }
        setLateSendNotice("Your queued message wasn't delivered. It's in your draft.");
      } else {
        requeueQueued(sendTargetId, items);
      }
    }
  };

  // Cancel restores every queued item (text joined, all images), not just the first.
  const cancelQueued = () => {
    const items = takeQueued(agent.id);
    if (!items.length) return;
    const restored = restoreText(items);
    if (!draft.trim()) setDraft(restored);
    else setDraft(`${restored}

${draft}`);
    const images = items.flatMap((q) => q.images ?? []);
    if (images.length) imgs.add(images.map((im) => new File([im.blob], im.name, { type: im.mimeType })));
  };

  const onFeedback = async (verdict: "good" | "lost") => {
    localStorage.setItem(feedbackKey, "1");
    setFeedbackDismissed(true);
    await postVsLog({
      team: teamId,
      lane: laneId,
      type: "metric",
      agent: agent.id,
      text: `restart-feedback: ${verdict} (from ${restartedFrom} -> ${agent.id})`,
      refs: [restartedFrom, agent.id].filter(Boolean),
    });
  };

  const parkToInbox = useCallback(
    async (rawText: string, fromComposer = false) => {
      const cleaned = rawText.trim();
      if (!cleaned || inboxParking) return;
      setInboxParking(true);
      try {
        const res = await parkIdeasInInbox({
          text: cleaned,
          splitDump: true,
          defaultLaneId: laneId,
          teamId,
          source: "brainstorm-dump",
        });
        setInboxToast(res.summary);
        if (fromComposer) clearDraft();
        setTimeout(() => setInboxToast(""), 4500);
      } catch (err) {
        alert(`Park in Inbox failed: ${err}`);
      } finally {
        setInboxParking(false);
      }
    },
    [clearDraft, inboxParking, laneId, teamId],
  );

  // Bor19 (n5/n6): the Working-now strip + permission cards share the chat column with the timeline (so they sit
  // beside, not above, the context panel). Extract them once; boring mode wraps them with the timeline in a column.
  const timelineEl = (
    <TimelineErrorBoundary fallbackLabel="timeline">
      <Timeline
        agentId={agent.id}
        conversationKey={conversationKey}
        backstageEnabled={isBs || bustRoleForAgent(agent) === "overlord" || (Boolean(compactOverlordChat) && bustRoleForAgent(agent) !== "worker")}
        compactOverlordChat={compactOverlordChat}
        phoneChat={phoneChat}
        assistantSpeaker={compactTarget}
        agentStatus={agent.status}
        queuedAhead={(agent as { queued?: { ahead: number } }).queued?.ahead}
        agentTitle={agent.title}
        entries={entries}
        error={error}
        hasMore={hasMore}
        loadingMore={loadingMore}
        loaded={loaded}
        loadMore={loadMore}
        onFillGap={fillGap}
        fillingGap={fillingGap}
        gapError={gapError}
        onParkText={(txt) => void parkToInbox(txt, false)}
        guestAsks={guestAsks}
      />
    </TimelineErrorBoundary>
  );
  const permCards = agent.pendingPermissions?.map((p) => (
    <PermissionCard
      key={p.id}
      p={p}
      agentId={agent.id}
      agentName={agent.title ?? agent.id.slice(0, 8)}
      permInputs={permInputs}
      setPermInputs={setPermInputs}
    />
  ));

  const promiseStatus = vibe === "boring" && (isRiffBot || bustRoleForAgent(agent) === "overlord") ? (
    <ChatPromiseStatus active={active} teamId={resolvedLaneId ? team.id : labels.team} projectName={team.name}
      laneId={resolvedLaneId} laneName={laneDisplayName(team, resolvedLaneId)} />
  ) : null;
  const contextAnswerForm = active && <ContextAnswerForm key={agent.id} agentId={agent.id} />;

  return (
    <ChatDecisionContext.Provider value={{ hasHeader: !chatOnly || stickyDecisions, sticky: showStickyDecisions, decisionStates, stickyOfferKeys, pinnedAnswerId: showPinnedDecision && pinnedDecision?.kind === "answer" ? pinnedDecision.id : undefined }}>
    <aside
      ref={drawerRef}
      className={boringChat ? "drawer boring-drawer" : "drawer"}
      style={boringChat ? (boringChatVars(agent) as CSSProperties) : undefined}
      tabIndex={compactOverlordChat && toolsOpen && toolsDocked ? -1 : undefined /* a click on a message keeps focus in the chat, so Esc still closes Tools */}
      data-owns-escape={compactOverlordChat && toolsOpen ? "" : undefined /* the station strip leaves Esc to the open Tools panel */}
      onKeyDown={compactOverlordChat && toolsOpen ? (e) => {
        if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing) return;
        // Inside the panel a field (the terminal, the file editor, a rename box) and an open dialog keep their own Esc.
        if ((e.target as HTMLElement).closest(".chat-tools-panel :is(input, textarea, select, [contenteditable])")) return;
        if (e.currentTarget.querySelector(".chat-tools-panel .modal-back")) return;
        e.preventDefault();
        e.stopPropagation();
        closeTools();
      } : undefined}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
          e.preventDefault();
          setPaneDrop(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaneDrop(false);
      }}
      onDrop={(e) => {
        setPaneDrop(false);
        if (e.defaultPrevented) return; // the composer already took it
        e.preventDefault();
        void stageFiles(Array.from(e.dataTransfer?.files ?? []), imgs, atts).then((note) => atts.setNotice(note));
      }}
    >
      {paneDrop && (
        <div className="drop-overlay" data-testid="drop-overlay">
          Drop to attach
        </div>
      )}
      {vibe === "boring" && !chatOnly ? (
        <BoringAgentHeader
          promiseStatus={promiseStatus}
          agent={agent}
          agentType={agentType}
          used={used}
          budget={budget}
          isBs={isBs}
          bsPct={bsPct}
          bsUsedTokens={bsUsedTokens}
          restarting={restarting}
          planHandedOff={planHandedOff}
          doRestart={doRestart}
          onSuccessor={onSuccessor}
          toggleSummary={toggleSummary}
          summaryOpen={summaryOpen}
          inboxToast={inboxToast}
          summaryText={summaryText}
          setSummaryText={setSummaryText}
          summaryPath={summaryPath}
          summaryLoading={summaryLoading}
          summarySaving={summarySaving}
          saveSummary={saveSummary}
          laneId={laneId}
          att={att}
          dockOpen={ctxPanelOpen}
          onToggleDock={toggleCtxPanel}
          onClose={onClose}
          entries={entries}
          active={active}
          stagedSwitch={stagedSwitch}
          onStageSwitch={setStagedSwitch}
          cfg={boringCfg}
          restartedFrom={restartedFrom}
          feedbackDismissed={feedbackDismissed}
          onFeedback={onFeedback}
        />
      ) : (
      <DrawerHeader
        promiseStatus={promiseStatus}
        agent={agent}
        agentType={agentType}
        prov={prov}
        used={used}
        budget={budget}
        team={team}
        runningSubs={runningSubs}
        working={working}
        extraSubs={extraSubs}
        laneId={laneId}
        entries={entries}
        active={active}
        onClose={onClose}
        onSuccessor={onSuccessor}
        stagedSwitch={stagedSwitch}
        onStageSwitch={setStagedSwitch}
        isBs={isBs}
        isTopicBs={isTopicBs}
        bsUsedTokens={bsUsedTokens}
        restartTokens={restartTokens}
        bsTone={bsTone}
        bsPct={bsPct}
        usedK={usedK}
        restartK={restartK}
        restarting={restarting}
        planHandedOff={planHandedOff}
        doRestart={doRestart}
        summaryOpen={summaryOpen}
        toggleSummary={toggleSummary}
        summaryText={summaryText}
        setSummaryText={setSummaryText}
        summaryPath={summaryPath}
        summaryLoading={summaryLoading}
        summarySaving={summarySaving}
        saveSummary={saveSummary}
        inboxToast={inboxToast}
        restartedFrom={restartedFrom}
        feedbackDismissed={feedbackDismissed}
        onFeedback={onFeedback}
        att={att}
        dockOpen={dockOpen}
        onToggleDock={() => !chatOnly && setDockOpen((v) => !v)}
        chatOnly={chatOnly}
      />
      )}

      {!boringChat && permCards}

      {showStickyDecisions && <DecisionStickyStack agentId={agent.id} offers={stickyOffers} focus={decisionFocus} />}
      {showPinnedDecision && pinnedDecision && <DecisionCard agentId={agent.id} offer={pinnedDecision} variant="pin" />}
      {boringChat && <BoringWorkingNow agent={agent} members={working} subs={extraSubs} attention={att} />}
      <div className="drawer-shell">
        {boringChat ? (
          <div className="boring-convo-col">
            {permCards?.length ? <div className="boring-perm-stack">{permCards}</div> : null}
            <PermStackScrollCue count={permCards?.length ?? 0} />
            {timelineEl}
            {contextAnswerForm}
          </div>
        ) : (
          timelineEl
        )}
        {vibe === "boring" && !chatOnly && !noContextPanel && (
          <TimelineErrorBoundary fallbackLabel="context panel">
            <BoringContextPanel key={agent.id} agent={agent} entries={entries} teamId={teamId} laneId={laneId} />
          </TimelineErrorBoundary>
        )}
        {compactOverlordChat && toolsOpen && (
          <TimelineErrorBoundary fallbackLabel="tools panel">
            <BoringContextPanel agent={agent} entries={entries} teamId={teamId} laneId={laneId} overlay={{ id: toolsId, onClose: closeTools, docked: toolsDocked }} />
          </TimelineErrorBoundary>
        )}
        {vibe !== "boring" && dockOpen && !chatOnly && (
          <TimelineErrorBoundary fallbackLabel="dock">
            <RightDock key={agent.id} agent={agent} />
          </TimelineErrorBoundary>
        )}
      </div>

      {!isBs && inboxToast && (
        <div className="brainstorm-inbox-toast" role="status" data-testid="brainstorm-inbox-toast">
          <span>📥 {inboxToast}</span>
        </div>
      )}

      {sendError && (
        <div className="send-error" role="alert" data-testid="send-error">
          {sendError}
          <button className="btn small" data-testid="send-retry" style={{ marginLeft: 8 }} onClick={() => lastBehavior.current && void sendWithBehavior(lastBehavior.current)}>
            Retry
          </button>
        </div>
      )}

      {lateSendNotice && (
        <div className="late-send-notice" role="status" data-testid="late-send-notice">
          <span>{lateSendNotice}</span>
          <button
            type="button"
            className="btn ghost small"
            data-testid="late-send-notice-dismiss"
            aria-label="Dismiss notice"
            onClick={() => setLateSendNotice(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {swap?.phase === "failed" && (
        <div className="send-error" role="alert" data-testid="one-chat-swap-error">
          Switch failed: {swap.error}
          {canRetrySwap && <button className="btn small" data-testid="one-chat-swap-retry" style={{ marginLeft: 8 }} disabled={!!swapRetryBlocked} title={swapRetryBlocked ?? undefined} onClick={retrySwap}>
            Retry
          </button>}
          {!swap.successorId && <button className="btn ghost small" style={{ marginLeft: 4 }} onClick={() => dismissOneChatSwap(swap.key)}>Dismiss</button>}
        </div>
      )}

      {!boringChat && contextAnswerForm}
      <Composer
        agent={agent}
        draft={draft}
        setDraft={setDraft}
        busy={busy}
        isBs={isBs}
        inboxParking={inboxParking}
        lastSteered={lastSteered}
        imgs={imgs}
        atts={atts}
        onSend={send}
        onInterrupt={sendInterrupt}
        onParkToInbox={parkToInbox}
        queuedItems={queuedItems}
        onSendQueuedNow={() => void sendQueuedNow()}
        onCancelQueued={cancelQueued}
        boringConfig={boringChat || compactOverlordChat || phoneChat ? boringCfg : undefined}
        compactOverlordChat={compactOverlordChat}
        compactTarget={compactTarget}
        switching={swapping}
        switchBlocked={swapBlocked}
        sendBlocked={stagedSwapBlocked}
        phoneChat={phoneChat}
        prompts={compactOverlordChat ? (
          <>
            {composerPrompts}
            <div className="shell-v2-chat-status">
              {used > 0 && budget > 0 && (
                <div className="shell-v2-chat-context" role="group" aria-label={`Context used: ${used.toLocaleString()} of ${budget.toLocaleString()} tokens`} data-testid="one-chat-context">
                  <span aria-hidden="true">Context</span>
                  <TokenMeter used={used} budget={budget} />
                </div>
              )}
              <button ref={toolsButton} type="button" className="btn small" data-testid="one-chat-tools-btn" aria-expanded={toolsOpen} aria-controls={toolsOpen ? toolsId : undefined}
                title="Workers, Changes, Plan, Feed, Files and Terminal for this chat's agent" onClick={() => (toolsOpen ? closeTools() : setToolsOpen(true))}>Tools</button>
            </div>
          </>
        ) : composerPrompts}
        onAskSecondModel={isRiffBot ? () => void draftCouncilVerb(teamId).then((drafted) => { if (!drafted) setCouncilOpen(true); }) : undefined}
      />
      {compactOverlordChat && <CouncilVerbHost />}
      {isRiffBot && councilOpen && <CouncilAskModal agentId={agent.id} laneLabel="RiffBot" messages={contextMessages(entries, stripBootPreamble)} onClose={() => setCouncilOpen(false)} />}
    </aside>
    </ChatDecisionContext.Provider>
  );
});

/** Shows a bottom fade and scroll button while .boring-perm-stack has cards clipped below the fold. */
function PermStackScrollCue({ count }: { count: number }) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);

  useEffect(() => {
    const stack = count > 0 ? (anchorRef.current?.previousElementSibling as HTMLElement | null) : null;
    if (!stack || !stack.classList.contains("boring-perm-stack")) {
      setMore(false);
      return;
    }
    const update = () => setMore(stack.scrollHeight - stack.clientHeight - stack.scrollTop > 4);
    update();
    const raf = requestAnimationFrame(update);
    stack.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    ro?.observe(stack);
    const mo = typeof MutationObserver === "function" ? new MutationObserver(update) : null;
    mo?.observe(stack, { childList: true, subtree: true });
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(raf);
      stack.removeEventListener("scroll", update);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [count]);

  const scrollDown = () => {
    const stack = anchorRef.current?.previousElementSibling as HTMLElement | null;
    if (!stack) return;
    stack.scrollBy({ top: Math.max(120, Math.round(stack.clientHeight * 0.8)), behavior: "smooth" });
  };

  return (
    <div ref={anchorRef} className="boring-perm-stack-cue" data-testid="boring-perm-stack-cue" hidden={!more}>
      {more && (
        <button type="button" onClick={scrollDown} aria-label="Scroll to more pending questions below">
          More below ↓
        </button>
      )}
    </div>
  );
}
