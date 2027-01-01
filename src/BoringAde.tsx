import { type OpenSuccessor } from "./handoffDraft";
import { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { reportStationSchedulerFresh, useRunnerLink } from "./WorkingSignal";
import { BoringLeaveSheet } from "./BoringLeaveSheet";
import { OPEN_USAGE_EVENT, takeColdUsageFocus } from "./usageHelpers";
import { useNowTick } from "./useNowTick";
import { AgentDrawer } from "./AgentDrawer";
import * as ContextPanels from "./BoringContextPanel";
import { BoringContextPanel } from "./BoringContextPanel";
import { TimelineErrorBoundary } from "./Timeline";
import { countedItems, attentionItems, glyphStatusOf, isInNeedsYou, isCountedAttention } from "./attentionItems";
import { BoringInbox, needsYouReason, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import { laneCtxItems, openContextMenu, openOverlay, parseUrlState, type UrlSlot, type UrlTab } from "./CommandPalette";
import { RemoveTeamDialog } from "./PinRemove";
import { captureFocusReturn, restoreFocusReturn } from "./ctxMenuLogic";
import { demoLog, type FeedEntry } from "./demo";
import { DEMO } from "./demoFlag";
import { IdeaInbox, refreshInboxCards, useFocusedInboxCard, useInboxCards } from "./IdeaInbox";
import { clearRightPane, closeTab, collapseSplit, featureTabId, getPanes, openAgent, openAgentInTab, resolveTabKind, setActivePane, toggleSplit, usePanes } from "./panes";
import { sendMessage, usePaseo } from "./paseo";
import { createQuickBugsPin } from "./pinActions";
import { setBoringLandedGen, setBoringScreenKeys, setBoringShownAgent, spinUpPin } from "./pinFocus";
import { beginOverviewBack, cancelOverviewReopen, clearOverviewHistoryFlag, deferOverviewReopen, overviewBackInFlight } from "./overviewHistory";
import { boringDeepLinkPending, boringUrlAgent } from "./pinFocusLogic";
import { boringLaneLabel, laneCode, laneDisplayName, laneTopicLabel } from "./boringLocation";
import { isHubPin, isLive, liveBuddyId, perfectionPin, pinsForSquad, quickBugsChipState, type Pin } from "./pins";
import { formatTimestamp, setPref } from "./prefs";
import { runCheckin } from "./railCheckin";
import { skyZonesFor } from "./skyZonesLogic";
import { countsAsNeedsYou, hasServerTeamsSnapshot, isExampleTeams, isHubLane, saveTeamDirection, UNASSIGNED, useTeams, type FolderDef, type Member, type TeamDirection, type TeamView } from "./teams";
import { DeskControllerFlip } from "./DeskControllerFlip";
import { BoringDirectionMenu, directionHoldLabel } from "./BoringDirectionMenu";
import { UtilityIcon } from "./utilityIcons";
import { filterAwakeViews, isViewAsleep, patchTeamsFolder, setLastFolder, type FolderOp } from "./boringFolders";
import { TeamFeed } from "./TeamFeed";
import type { PinHandler } from "./PinGrid";
import { bustUrl, type BustRole } from "./boringBusts";
import { BoringEmptyJumps, BoringPanePicker, buildPickerData, buildQuickJumps, type CardTarget, type OtherProject, type PickerHandlers, type StripItem } from "./BoringPanePicker";
import { useTheme } from "./useBotFace";
import { StatusDot } from "./ui";
import { ProjectTabs } from "./ProjectTabs";
import { useStorybookPresent } from "./StorybookView";
import { CrunchToggle } from "./CrunchToggle";
import { effectiveCrunch, laneCrunchDiffers } from "./crunchMode";
import { BoringReturnView } from "./BoringReturnView";
import { useDeviceRole, useLocalReadOnly, useUserName } from "./userName";
import { UsageDashboard } from "./UsageDashboard";
import { BoringStationBar } from "./BoringStationBar";
import { openShellStation, useBackedOutTab } from "./ShellV2StationStrip";
import { MockWindowFrame, StationSubbar } from "./ShellV2StationFrame";
import { BoringShellV2, CardResumeControl, usePlainAttribute, useSchedulerStatus, useShellMode } from "./BoringShellV2";
import { decideBadgeCount, usePublishedAttention } from "./shellV2AttentionCounts";
import { trackMode, hasRecordedSpend, resolveSelectedWork, SHELL_SELECT_CARD_EVENT, spendSummary } from "./shellV2Logic";
import { writeSkin } from "./skin";
import { useSkin } from "./useSkin";
import { blockedWorkNeeds, heldWorkNeeds } from "./ShellV2BuildTimelineStrip";
import { ContextChip } from "./ContextChip";
import { ThinkingSpacePill } from "./ThinkingSpacePill";
import { applyFromConversation } from "./ApplyToPromiseSheet";
import { focusOneChat, oneChatFocusPending } from "./prefillOverlordChat";
import { BoringHome } from "./BoringHome";
import * as DecisionDesk from "./BoringDecisionDesk";
import { applyAllPreset } from "./decisionFilter";
import { BoringDecisionDesk, DECISION_DESK_DEFAULT_LANDING, useDecisionKnown, useDecisionRefresh, useDecisionRefreshError, useDecisionScope, useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import { OPEN_DECIDE_EVENT, SHOW_DECIDE_EVENT, consumePendingDecideOpen, getDecideTarget, requestDecideHeadingFocus, useRememberedChatAsks } from "./decideLink";
import { computeDecideCounts } from "./decideCounts";
import { buildLocalChatOffersByProject, useChatAsksAuthoritative, useChatAsksOk, useChatAsksUnreadable, useOpenChatAsks } from "./chatAskStore";
import { useClosedMirrorRefs, useTeamLogs } from "./closedMirrors";
import { dismissedVersion, subscribeDismissed } from "./pinActions";
import { buildIncompleteProjectSet, useProposalCounts, useProposalLoadingActive, useProposalStatus, useProposalUnreadyKey } from "./proposalCounts";
import { usePendingProposalsPoll } from "./BoringProposalsWaiting";

export { VIBE_PICKED_KEY, VibePickerCards, FirstLaunchVibePicker, shouldShowFirstLaunchVibePicker } from "./FirstRunModal";

// Boring Mode B2 (docs/PLAN_BORING_MODE.md): the whole app as a corporate ADE. Sidebar of Projects > Conversations on the left,
// one centered chat (the existing AgentDrawer) or a plain dashboard on the right. Replaces the sky/tower entirely when app.vibe = "boring".
// Thanks to Antigravity by Google DeepMind for the layout inspiration.

type Role = "brainstorm" | "lead";
type Mode = "chat" | "project" | "usage" | "decisions" | "return" | "home";
type OverviewTab = "overview" | "inbox" | "feed";

function DirectionChipText({ items, first }: { items: string[]; first: string }) {
  const textRef = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState(0);
  const variants = items.map((_, i) => {
    const remaining = items.length - i - 1;
    return items.slice(0, i + 1).join(" · ") + (remaining ? ` +${remaining}` : "");
  });
  if (first !== items[0]) variants.unshift(first + (items.length > 1 ? ` +${items.length - 1}` : ""));
  const variantKey = JSON.stringify(variants);

  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text) return;
    const candidates = [...text.querySelectorAll(":scope > span > span")];
    const fit = () => {
      const width = text.getBoundingClientRect().width;
      setShown(Math.max(0, candidates.map(candidate => candidate.getBoundingClientRect().width <= width).lastIndexOf(true)));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(text);
    candidates.forEach(candidate => observer.observe(candidate));
    return () => observer.disconnect();
  }, [variantKey]);

  return (
    <span className="boring-direction-chip-text" ref={textRef} aria-hidden="true" data-full-text={variants.at(-1)}>
      {variants.map((variant, index) => (
        <span key={variant} hidden={index !== shown}><span>{variant}</span></span>
      ))}
    </span>
  );
}

function DirectionChip({ project, direction, onOpenOverview }: {
  project: string;
  direction?: TeamDirection | null;
  onOpenOverview?: () => void;
}) {
  const { hold, priority, polishStopped, releaseFreeze, autonomy } = direction ?? {};
  const items = [
    hold && "Held",
    releaseFreeze && (releaseFreeze.release ? `Frozen ${releaseFreeze.release}` : "Frozen"),
    polishStopped && "Polish stopped",
    priority === "push" && "Priority push",
    priority === "park" && "Priority park",
    autonomy === "health" && "Autonomy: Health",
    autonomy === "leave" && "Autonomy: Leave",
  ].filter((item): item is string => typeof item === "string");
  if (!items.length) return null;

  const label = `${project} direction: ${items.join(" · ")}`;
  const title = hold ? `${label} (${directionHoldLabel(hold)})` : label;
  const first = !hold && releaseFreeze ? "Frozen" : items[0];
  const text = <DirectionChipText items={items} first={first} />;

  return onOpenOverview ? (
    <button type="button" className="boring-direction-chip" data-testid="boring-direction-chip"
      onClick={onOpenOverview} title={title} aria-label={`${title}. Open project Overview`}>
      {text}
      <span aria-hidden="true">›</span>
    </button>
  ) : (
    <span className="boring-direction-summary" data-testid="boring-direction-chip" role="group" aria-label={title} title={title}>{text}</span>
  );
}

// U1 (idea-997/895): URL keys for the screens that have no agent. ?slot= names an empty Desk/Trinity card; ?tab= the Overview sub-tab.
const SLOT_LANE: Record<UrlSlot, "_overlord" | "_riffbot" | "_bugs"> = { overlord: "_overlord", riffbot: "_riffbot", bugs: "_bugs" };
const LANE_SLOT: Record<string, UrlSlot> = { _overlord: "overlord", _riffbot: "riffbot", _bugs: "bugs" };
const TAB_FROM_URL: Record<UrlTab, OverviewTab> = { inbox: "inbox", standup: "feed" };
const TAB_TO_URL: Record<OverviewTab, UrlTab | null> = { overview: null, inbox: "inbox", feed: "standup" };

/** Relative age ("5m", "2h", "1d") of the newest agent update on a pin; "" when none has one. */
export function boringConversationAge(pin: Pick<Pin, "brainstorm" | "lead" | "workers">, now = Date.now()): string {
  const stamps = [pin.brainstorm?.agent.updatedAt, pin.lead?.agent.updatedAt, ...pin.workers.map((w) => w.agent.updatedAt)].filter((s): s is string => Boolean(s));
  if (!stamps.length) return "";
  const latest = stamps.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  return formatTimestamp(latest, "relative", now);
}

/**
 * Which agent the chat shows for a pin role. Normally the pin's own member; but right after a Buddy restart / provider switch the
 * drawer opens the successor (activeAgentId) before the pin re-resolves, and ignoring it snapped the chat back to the retired agent.
 */
export function resolvePinChatAgentId(
  pin: Pick<Pin, "brainstorm" | "lead"> & { lane?: { id?: string } },
  role: Role,
  activeAgentId: string | null | undefined,
  agents: ReadonlyMap<string, { id: string; labels?: Record<string, string> | null }>,
): string | null {
  const member = role === "lead" ? pin.lead : pin.brainstorm;
  const rawBase = member?.agent.id ?? null;
  const base = isLive(member) ? rawBase : null; // a closed Buddy is "no session": show the Start card, not its drawer
  if (!activeAgentId || activeAgentId === rawBase) return base;
  const next = agents.get(activeAgentId);
  if (!next) return base;
  const labels = (next.labels ?? {}) as Record<string, string>;
  const laneOk = !pin.lane?.id || (labels.lane ?? "").toLowerCase() === String(pin.lane.id).toLowerCase();
  const roleOk = (labels.role ?? role) === role || (role === "brainstorm" && labels.role === "brainstorm");
  const successor = labels["vs.restarted-from"] === rawBase || (rawBase !== null && !agents.has(rawBase));
  return laneOk && roleOk && successor ? next.id : base;
}

/** Where an agent belongs in the project: Desk, Bugs, or a feature lane with its role. */
export function boringSelectionForAgent(view: TeamView | undefined, agentId: string | null | undefined): { laneId: string; role: Role | "worker"; label?: string } | null {
  if (!view || !agentId) return null;
  const zones = skyZonesFor(view);
  if (zones.overlord.member?.agent.id === agentId || zones.overlord.agentId === agentId) return { laneId: "_overlord", role: "lead" };
  if (zones.riffbot.member?.agent.id === agentId || zones.riffbot.agentId === agentId) return { laneId: "_riffbot", role: "brainstorm" };
  if ((zones.hub?.workers ?? []).some((w) => w.agent.id === agentId)) return { laneId: "_desk", role: "worker" };
  const bugsPin = quickBugsChipState(view).pin;
  const roleIn = (pin: Pin): Role | "worker" | null =>
    pin.brainstorm?.agent.id === agentId ? "brainstorm" : pin.lead?.agent.id === agentId ? "lead" : (pin.workers ?? []).some((w) => w.agent.id === agentId) ? "worker" : null;
  if (bugsPin) {
    const r = roleIn(bugsPin);
    if (r) return { laneId: "_bugs", role: r };
  }
  for (const pin of pinsForSquad(view).pinned) {
    if (isHubPin(pin)) continue;
    const r = roleIn(pin);
    // A lane named after the project (id === team id) is the Desk's own: its members show as Desk rows, not a second "VibeSquad" lane.
    if (r) return pin.lane.id === view.team.id ? { laneId: "_desk", role: "worker", ...(r === "brainstorm" ? { label: "Brainstorm" } : r === "lead" ? { label: "Lead" } : {}) } : { laneId: pin.lane.id, role: r };
  }
  return null;
}

/** Where an agent deep link or Ctrl+J lands: always the chat; the lane/role only when the agent belongs to a pinned lane. */
export function boringAgentLanding(views: TeamView[], agentId: string | null | undefined, known: (id: string) => boolean = () => true): { view: TeamView | null; sel: ReturnType<typeof boringSelectionForAgent>; mode: "chat" } | null {
  if (!agentId) return null;
  for (const v of views) {
    const sel = boringSelectionForAgent(v, agentId);
    if (sel) return { view: v, sel, mode: "chat" };
  }
  return known(agentId) ? { view: null, sel: null, mode: "chat" } : null;
}

/** B1: what a URL (after Back/Forward) should show in Normal mode — an agent's chat, or a project's Overview. null = no URL routing to apply. */
export function boringLandingFromUrl(
  views: TeamView[],
  search: string,
  known: (id: string) => boolean = () => true,
): { mode: "chat"; teamId: string | null; view: TeamView | null; sel: ReturnType<typeof boringSelectionForAgent>; agentId: string } | { mode: "slot"; teamId: string; slot: UrlSlot; role?: "lead" } | { mode: "lane"; teamId: string; laneId: string; role: Role } | { mode: "project"; teamId: string | null; tab: UrlTab | null } | { mode: "decisions"; teamId: null; decisionProject?: string } | { mode: "return"; teamId: null } | { mode: "home"; teamId: null } | null {
  const { team, agent, slot, lane, role, tab, view, decisionProject } = parseUrlState(search);
  if (view === "return" || view === "home") return { mode: view, teamId: null };
  if (view === "decisions") return { mode: "decisions", teamId: null, ...(decisionProject ? { decisionProject } : {}) };
  if (agent) {
    const land = boringAgentLanding(views, agent, known);
    if (!land) return null;
    return { mode: "chat", teamId: land.view?.team.id ?? team, view: land.view, sel: land.sel, agentId: agent };
  }
  // U1: an empty Desk slot (?slot=) or an Overview sub-tab (?tab=). Unknown values parse to null: the plain Overview.
  // U2 (UX R33 r2 m3): a team that is not a known view (?team=gone) shows the fallback project's plain Overview: its slot/tab belong to
  // the gone team, never to the fallback (teamId null = stay on the view App falls back to).
  if (team && !views.some((v) => v.team.id === team)) return { mode: "project", teamId: null, tab: null };
  if (team && slot) return { mode: "slot", teamId: team, slot, ...(boringBugsLeadCard(views.find((x) => x.team.id === team), slot, role) ? { role: "lead" as const } : {}) };
  // P3 (idea-1000): a feature lane's empty card. A lane this project no longer has (removed, hidden, done) is its plain Overview.
  if (team && lane) {
    const v = views.find((x) => x.team.id === team);
    return v && boringLaneKnown(v, lane) ? { mode: "lane", teamId: team, laneId: lane, role: role === "lead" ? "lead" : "brainstorm" } : { mode: "project", teamId: team, tab: null };
  }
  if (team) return { mode: "project", teamId: team, tab: tab ?? null };
  return null;
}

/** Resolve a lane the same way Open lane does, including a done or hidden pin explicitly selected as the destination. */
function boringPinForLane(view: TeamView | null | undefined, laneId: string | null | undefined): Pin | null {
  if (!view || !laneId) return null;
  const idLower = laneId.toLowerCase();
  const allPins = pinsForSquad(view, { includeHidden: true });
  return [...allPins.pinned, ...allPins.done].find(p => p.lane.id.toLowerCase() === idLower && !isHubPin(p)) ?? null;
}

/** P3 (idea-1000): is `laneId` one of `view`'s feature lanes (the ones `?lane=` can name)? Same filter as the project
 * conversations: pinned, not the hub, not the Desk's own lane (id = team id), not the Bugs lane (that one is `?slot=bugs`). */
export function boringLaneKnown(view: TeamView, laneId: string): boolean {
  const bugsLane = quickBugsChipState(view).pin?.lane.id;
  const pin = boringPinForLane(view, laneId);
  return Boolean(pin && pin.lane.id !== view.team.id && pin.lane.id !== bugsLane);
}

/** P3 R43 m2: `?slot=bugs&role=lead` names the Bugs Lead card only when the project has a Bugs lane. With none, the card is the "start
 * the Bugs lane" Brainstorm card and the URL drops role=lead, so the selection must land on Brainstorm too (URL = breadcrumb = reload). */
export function boringBugsLeadCard(view: TeamView | null | undefined, slot: UrlSlot | null | undefined, role: string | null | undefined): boolean {
  return slot === "bugs" && role === "lead" && !!view && !!quickBugsChipState(view).pin;
}

export { boringLaneLabel };

/** Ctrl+J (App) asks the Normal-mode shell to open an agent like a Needs-you click; preventDefault()ed = handled. */
export const BORING_OPEN_AGENT_EVENT = "vs:boring-open-agent";

const URGENCY: Record<string, number> = { permission: 0, "needs-you": 1, error: 2 };
const urgencyOf = (m: { attention?: { tone?: string } | null } | null | undefined) => (m?.attention?.tone != null && m.attention.tone in URGENCY ? URGENCY[m.attention.tone] : null);
/** A worker is shown live while it runs or needs you; everything else collapses into "N idle". */
export const boringWorkerIsLive = (w: { agent: { status?: string }; attention?: { tone?: string } | null }) => w.agent.status === "running" || urgencyOf(w) !== null;

/** The member a lane click opens: the most urgent one (permission › needs-you › error), else Brainstorm. */
export function boringLaneTarget(pin: Pick<Pin, "brainstorm" | "lead" | "workers">): { role: Role | "worker"; agentId: string | null } {
  const cands: { role: Role | "worker"; m: NonNullable<Pin["brainstorm"]>; rank: number }[] = [];
  const add = (role: Role | "worker", m: Pin["brainstorm"] | undefined) => { if (m) { const u = urgencyOf(m); cands.push({ role, m, rank: u ?? 99 }); } };
  add("brainstorm", pin.brainstorm);
  add("lead", pin.lead);
  for (const w of pin.workers ?? []) add("worker", w);
  const best = cands.filter((c) => c.rank < 99).sort((a, b) => a.rank - b.rank)[0];
  if (best) return { role: best.role, agentId: best.m.agent.id };
  // idea-494: an idle (not closed) Lead is the lane's Lead; prefer it over an absent / closed Brainstorm instead of the empty Start card.
  if (!isLive(pin.brainstorm) && isLive(pin.lead)) return { role: "lead", agentId: pin.lead.agent.id };
  return { role: "brainstorm", agentId: pin.brainstorm?.agent.id ?? null };
}

export type Crumb = { key: "project" | "lane" | "agent"; label: string };
/** Project › Lane › Agent, derived from what is actually selected (S8: no generic fallback title). */
/** U1 r2 (UX R33 m1): the Overview page names the sub-tab on screen (its pill label, without the count). */
const TAB_CRUMB: Record<OverviewTab, string> = { overview: "Overview", inbox: "Idea Inbox", feed: "Standup Feed" };
export function boringBreadcrumb(o: { project: string; mode: Mode; laneLabel: string | null; agentLabel: string | null; tab?: OverviewTab }): Crumb[] {
  if (o.mode === "home") return [{ key: "project", label: "Home" }];
  if (o.mode === "return") return [{ key: "project", label: "Return" }];
  if (o.mode === "decisions") return [{ key: "project", label: "Decision Desk" }];
  const out: Crumb[] = [{ key: "project", label: o.project || "No project" }];
  if (o.mode === "usage") out.push({ key: "lane", label: "Usage & workflows" });
  else if (o.mode === "project") out.push({ key: "lane", label: TAB_CRUMB[o.tab ?? "overview"] });
  else {
    if (o.laneLabel) out.push({ key: "lane", label: o.laneLabel });
    if (o.agentLabel) out.push({ key: "agent", label: o.agentLabel });
  }
  return out;
}

export function boringActiveRole(pin: Pick<Pin, "brainstorm" | "lead">, activeAgentId: string | null | undefined): Role {
  return activeAgentId && pin.lead?.agent.id === activeAgentId ? "lead" : "brainstorm";
}

export type ActiveSelection = { teamId: string | null; mode: Mode; laneId: string | null; role: Role | "worker" | null; workerId: string | null; agentLabel: string | null; rowKey: string | null };
/**
 * R2.1: the ONE derivation of "what is selected", used by the station breadcrumb and agent openers.
 * In chat it follows the agent actually on screen (resolved across every project, so Ctrl+J / Needs-you jumps land right);
 * the lane/role state is only the fallback while no agent is shown (Start card). rowKey = `${teamId}|project|desk:lead|desk:brainstorm|lane:<id>|worker:<id>`.
 */
export function boringActiveSelection(o: { mode: Mode; views: TeamView[]; teamId: string | null; agentId: string | null; laneId: string | null; role: Role; workerId: string | null }): ActiveSelection {
  const base = { teamId: o.teamId, mode: o.mode, laneId: null, role: null, workerId: null, agentLabel: null, rowKey: null } as ActiveSelection;
  if (o.mode === "usage" || o.mode === "decisions" || o.mode === "return" || o.mode === "home") return base;
  if (o.mode === "project") return { ...base, rowKey: o.teamId ? `${o.teamId}|project` : null };
  let teamId = o.teamId;
  let laneId = o.laneId;
  let roleLabel: string | undefined;
  let role: Role | "worker" | null = o.workerId && o.agentId === o.workerId ? "worker" : laneId ? o.role : null;
  if (o.agentId) {
    const ordered = [...o.views.filter((v) => v.team.id === o.teamId), ...o.views.filter((v) => v.team.id !== o.teamId)];
    for (const v of ordered) {
      const sel = boringSelectionForAgent(v, o.agentId);
      if (sel) { teamId = v.team.id; laneId = sel.laneId; role = sel.role; roleLabel = sel.label; break; }
    }
  }
  const workerId = role === "worker" ? o.agentId : null;
  const agentLabel = !laneId ? null : role === "worker" ? roleLabel || "Worker" : laneId === "_overlord" ? "Overlord" : laneId === "_riffbot" ? "RiffBot" : role === "lead" ? "Lead" : "Brainstorm";
  // idea-494: a Lead on screen owns its own tree row (`lane:<id>:lead`); without an agent (empty card) the lane row stays selected, so exactly one row is on.
  const leadOnScreen = Boolean(o.agentId) && role === "lead" && laneId !== "_desk";
  const rowKey = !teamId || !laneId ? null : workerId ? `${teamId}|worker:${workerId}` : laneId === "_overlord" ? `${teamId}|desk:lead` : laneId === "_riffbot" ? `${teamId}|desk:brainstorm` : leadOnScreen ? `${teamId}|lane:${laneId}:lead` : `${teamId}|lane:${laneId}`;
  return { teamId, mode: "chat", laneId, role, workerId, agentLabel, rowKey };
}

/** R3.1: folded-away workers as "N running · M idle" (zero parts omitted); null when nothing is folded. */
export function boringWorkerFold(rest: { agent: { status?: string; archivedAt?: string | null; updatedAt?: string | null } }[], now = Date.now()): string | null {
  if (rest.length === 0) return null;
  const live = rest.filter((w) => boringWorkerIsLive(w as never));
  const quiet = live.filter((w) => glyphStatusOf(w.agent as never, now) === "quiet").length;
  const running = live.length - quiet;
  return [running > 0 && `${running} running`, quiet > 0 && `${quiet} quiet`, rest.length - live.length > 0 && `${rest.length - live.length} idle`].filter(Boolean).join(" · ");
}
/** R3.1: open the right panel on its Workers tab. A not-yet-mounted panel reads the localStorage prefs; a mounted one hears the event. */
export function openWorkersTab() {
  try { localStorage.setItem("vs.context-panel.tab", "Workers"); localStorage.setItem("vs.context-panel.open", "1"); } catch {}
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("vs:open-context-tab", { detail: { tab: "Workers" } }));
}

/** Sidebar worker row classes: selected, plus a red tint for active errors or amber for other attention. */
const workerRowCls = (on: boolean, worker: Member, peers: readonly Member[]) => {
  const [item] = attentionItems([worker], undefined, peers);
  return ["boring-worker-row", on && "on", item?.kind === "error" ? "needs-err" : item && isCountedAttention(item) && "needs-attn"].filter(Boolean).join(" ");
};

export function boringSidebarModel(view: TeamView | undefined, now = Date.now(), asleep = false) {
  const zones = skyZonesFor(view);
  const bugs = quickBugsChipState(view);
  const pending = asleep ? [] : countedItems(attentionItems(view?.members ?? [], now));
  const laneByAgent = new Map(view?.members.map(member => [member.agent.id, member.laneId]));
  const laneCounts = new Map<string | null | undefined, number>();
  const errorAgents = new Set<string>();
  const errorLanes = new Set<string | null | undefined>();
  for (const item of pending) {
    const lane = laneByAgent.get(item.id);
    laneCounts.set(lane, (laneCounts.get(lane) ?? 0) + 1);
    if (item.kind === "error") {
      errorAgents.add(item.id);
      errorLanes.add(lane);
    }
  }
  const pinNeeds = (pin: Pin | null | undefined) => pin ? laneCounts.get(pin.lane.id) ?? 0 : 0;
  const pinErr = (pin: Pin | null | undefined) => !!pin && errorLanes.has(pin.lane.id);
  const zoneRow = (label: string, short: string, z: typeof zones.overlord) => ({
    label,
    short,
    agentId: z.agentId,
    status: z.member?.agent.status ?? "none",
    err: z.agentId !== null && errorAgents.has(z.agentId),
    needsYou: pending.some(item => item.id === z.agentId) ? 1 : 0,
    age: formatTimestamp(z.member?.agent.updatedAt, "relative", now),
    updatedAt: z.member?.agent.updatedAt ?? null,
  });
  // A feature lane whose id is the project id duplicates the hub: fold its members into the Desk instead of a second row.
  const deskPins = (view ? pinsForSquad(view).pinned : []).filter((p) => !isHubPin(p) && p.lane.id === view?.team.id);
  const pinMembers = (pin: Pin | null | undefined): Member[] =>
    pin ? view?.lanes?.find(lane => lane.lane.id === pin.lane.id)?.members
      ?? [pin.brainstorm, pin.lead, ...(pin.workers ?? []), ...(pin.topicBrainstorms ?? [])].filter((member): member is Member => !!member)
      : [];
  const deskWorkers: Pin["workers"] = [];
  for (const m of [...pinMembers(zones.hub), ...deskPins.flatMap(pinMembers)]) {
    if (m && !deskWorkers.some((x) => x.agent.id === m.agent.id) && m.agent.id !== zones.overlord.member?.agent.id && m.agent.id !== zones.riffbot.member?.agent.id) deskWorkers.push(m);
  }
  const core = {
    deskWorkers,
    overlord: zoneRow("Lead · Overlord", "★ Overlord", zones.overlord),
    riffbot: zoneRow("Brainstorm · RiffBot", "RiffBot", zones.riffbot),
    bugs: {
      label: "Bugs",
      short: "Bugs",
      pin: bugs.pin,
      err: pinErr(bugs.pin),
      agentId: bugs.pin ? liveBuddyId(bugs.pin) ?? (isLive(bugs.pin.lead) ? bugs.pin.lead.agent.id : null) : null,
      leadRunning: bugs.leadRunning,
      needsYou: pinNeeds(bugs.pin),
      age: bugs.pin ? boringConversationAge(bugs.pin, now) : "",
    },
  };
  // 2.1: the hub lane (RiffBot/Overlord plus anything else parked in it) and every lane worker count, so these totals match the project badge.
  const hubNeedsYou = pinNeeds(zones.hub) + deskPins.reduce((n, p) => n + pinNeeds(p), 0);
  const lanePins = view ? pinsForSquad(view) : null;
  const notDeskRow = (p: Pin) => !isHubPin(p) && p.lane.id !== view?.team.id && p.lane.id !== bugs.pin?.lane.id; // the Bugs lane has its own desk row: never count it twice
  const toConversation = (pin: Pin) => ({
    laneId: pin.lane.id,
    name: laneDisplayName(view!.team, pin.lane.id, [pin.lane]),
    code: laneCode({ lanes: [...(view!.team.lanes ?? []), ...(pin.lane.dynamic ? [] : [pin.lane])] }, pin.lane.id),
    topicLabel: laneTopicLabel(laneDisplayName(view!.team, pin.lane.id, [pin.lane]), pin.lane.topic),
    pin,
    brainstormId: pin.brainstorm?.agent.id ?? null,
    brainstormStatus: pin.brainstorm?.agent.status ?? "none",
    leadId: pin.lead?.agent.id ?? null,
    leadStatus: pin.lead?.agent.status ?? "none",
    needsYou: pinNeeds(pin),
    err: pinErr(pin),
    workerNeedsYou: countedItems(attentionItems(pin.workers ?? [], undefined, view?.members ?? [])).length,
    running: pin.running,
    age: boringConversationAge(pin, now),
  });
  const conversations = (lanePins?.pinned ?? []).filter(notDeskRow).map(toConversation);
  // idea-3140: completed lanes (state "done") for the overview's closed Done fold. null = no project data yet (never read as 0).
  const doneConversations = lanePins ? lanePins.done.filter(notDeskRow).map(toConversation) : null;
  const totalNeedsYou = pending.length;
  const deskErr = pinErr(zones.hub) || deskPins.some(pinErr) || core.overlord.err || core.riffbot.err;
  const projectErr = errorAgents.size > 0;
  // R8-6: Overlord and RiffBot render their own badges on always-visible rows, so the Desk header counts only the remaining Desk workers (header + rows == hubNeedsYou).
  const deskWorkersNeedsYou = deskWorkers.filter(worker => isInNeedsYou(worker, now, view?.members ?? [])).length;
  const deskWorkersErr = deskWorkers.some(worker => errorAgents.has(worker.agent.id));
  return { core, conversations, doneConversations, hubNeedsYou, totalNeedsYou, deskErr, projectErr, deskWorkersNeedsYou, deskWorkersErr };
}

/**
 * "Start Brainstorm" must really spawn. `onOpenPin` is `focusPin`, which never auto-spawns a dormant pin (it only shows the
 * Spin Up picker, which Boring Mode has no room for), so the CTA was a silent no-op (idea-246). Returns an error message, or null on success.
 */
export async function boringStartBrainstorm(pin: Pin, spinUp: (pin: Pin) => Promise<unknown> = spinUpPin): Promise<string | null> {
  try {
    await spinUp(pin);
    return null;
  } catch (e) {
    return (e as { message?: string } | null)?.message || String(e);
  }
}

/** Bugs with no lane yet: create the Squad's Bugs team, then spawn its Brainstorm. Returns an error message or null. */
export async function boringStartBugs(squadId: string, deps: { create?: (squadId: string) => Promise<Pin>; spinUp?: (pin: Pin) => Promise<unknown> } = {}): Promise<string | null> {
  try {
    const pin = await (deps.create ?? createQuickBugsPin)(squadId);
    return await boringStartBrainstorm(pin, deps.spinUp);
  } catch (e) {
    return (e as { message?: string } | null)?.message || String(e);
  }
}

const startInFlight = new Set<string>();

/** D1 (UX_REVIEW 1.5): one glyph vocabulary from status + attention tone: run, attn, err, stalled, idle, done. */
export type BoringStateGlyph = "run" | "attn" | "err" | "stalled" | "quiet" | "idle" | "done";
export function boringStateGlyph(status: string | null | undefined, tone?: string | null): BoringStateGlyph {
  if (tone === "error" || status === "error") return "err";
  if (tone === "permission" || tone === "needs-you") return "attn";
  if (status === "stalled") return "stalled";
  if (status === "quiet") return "quiet";
  if (status === "running") return "run";
  if (tone === "finished") return "done";
  return "idle";
}
const glyphCls = (status: string | null | undefined, tone?: string | null) => `st-${boringStateGlyph(status, tone)}`;


export type LaneTableRow = {
  key: string;
  kind: "lane" | "desk";
  laneId: string;
  label: string;
  topicLabel?: string;
  code: string;
  brainstorm: string;
  lead: string;
  workers: string;
  needsYou: number;
  running: number;
  lastEvent: string;
  age: string;
  sortAge: number;
};
const zones0 = (model: ReturnType<typeof boringSidebarModel>, k: "overlord" | "riffbot") => (model.core[k].updatedAt ? ({ agent: { updatedAt: model.core[k].updatedAt } } as unknown as Pin["lead"]) : null);
const timeOf = (iso?: string | null) => { const t = Date.parse(iso ?? ""); return Number.isNaN(t) ? 0 : t; };
/** S9: one dense row per lane, urgency-sorted (needs you › running › most recent). The Project desk rows follow the lanes. */
function workerSummary(ws: { agent: { status?: string }; attention?: { tone?: string } | null }[]) {
  const live = ws.filter(boringWorkerIsLive).length;
  return ws.length === 0 ? "—" : `${live} live${ws.length > live ? ` · ${ws.length - live} idle` : ""}`;
}

type BoringConversation = ReturnType<typeof boringSidebarModel>["conversations"][number];

/** One Lanes-strip row per conversation (live lanes, and the overview's Done fold). */
function boringConversationRows(convs: BoringConversation[], feed: { lane: string; text: string; ts: string; type?: string }[]): LaneTableRow[] {
  const lastFor = (c: { laneId: string; code: string }) => {
    const ids = new Set([c.laneId.toLowerCase(), c.code.replace(/^@/, "").toLowerCase()]);
    // R4: internal telemetry (log type "metric": hook-timing, mcp-alias, brief-orphan-conflict) is not what the lane did.
    const hit = feed.filter((e) => e.type !== "metric" && ids.has(String(e.lane ?? "").replace(/^@/, "").toLowerCase())).sort((a, b) => b.ts.localeCompare(a.ts))[0];
    return hit ? hit.text : "";
  };
  return convs.map((c): LaneTableRow => {
    return {
      key: c.laneId, kind: "lane", laneId: c.laneId, label: c.name, topicLabel: c.topicLabel, code: c.code,
      brainstorm: c.brainstormStatus, lead: c.leadStatus,
      workers: workerSummary(c.pin.workers ?? []),
      needsYou: c.needsYou, running: c.running, lastEvent: lastFor(c), age: c.age,
      sortAge: Math.max(timeOf(c.pin.brainstorm?.agent.updatedAt), timeOf(c.pin.lead?.agent.updatedAt), ...(c.pin.workers ?? []).map((w) => timeOf(w.agent.updatedAt))),
    };
  });
}

/** idea-3140: the overview's Done fold rows (completed lanes), newest first; null while the project's lane data is unknown. */
export function boringDoneLaneRows(
  model: ReturnType<typeof boringSidebarModel>,
  feed: { lane: string; text: string; ts: string; type?: string }[] = [],
): LaneTableRow[] | null {
  return model.doneConversations ? boringConversationRows(model.doneConversations, feed).sort((a, b) => b.sortAge - a.sortAge) : null;
}

export function boringLaneTableRows(
  model: ReturnType<typeof boringSidebarModel>,
  feed: { lane: string; text: string; ts: string; type?: string }[] = [],
): LaneTableRow[] {
  const lanes = boringConversationRows(model.conversations, feed);
  lanes.sort((a, b) => b.needsYou - a.needsYou || b.running - a.running || b.sortAge - a.sortAge);
  const { overlord, riffbot, bugs } = model.core;
  // R2.6: the hub is ONE Desk row (Lead = Overlord, Brainstorm = RiffBot), then Bugs.
  const deskRow: LaneTableRow = {
    key: "_desk", kind: "desk", laneId: "_desk", label: "Desk", code: "", brainstorm: riffbot.status, lead: overlord.status,
    workers: workerSummary(model.core.deskWorkers), needsYou: model.hubNeedsYou, running: [overlord.status, riffbot.status].filter((x) => x === "running").length + model.core.deskWorkers.filter((w) => w.agent.status === "running").length,
    lastEvent: "", age: boringConversationAge({ brainstorm: zones0(model, "riffbot"), lead: zones0(model, "overlord"), workers: model.core.deskWorkers }) || overlord.age || riffbot.age, sortAge: 0,
  };
  const bugsRow: LaneTableRow = {
    key: "_bugs", kind: "desk", laneId: "_bugs", label: bugs.label, code: "", brainstorm: "—", lead: bugs.leadRunning ? "running" : "none",
    workers: workerSummary(bugs.pin?.workers ?? []), needsYou: bugs.needsYou, running: bugs.leadRunning ? 1 : 0, lastEvent: "", age: bugs.age || "—", sortAge: 0,
  };
  return [deskRow, bugsRow, ...lanes];
}

type Props = {
  views: TeamView[];
  /** B11b: project folders from GET /api/teams. */
  folders?: FolderDef[];
  ownerCanEdit?: boolean;
  ownerCanFlip?: boolean;
  ownerCanLeave?: boolean;
  view: TeamView | undefined;
  onSelectSquad: (id: string) => void;
  onOpenPin: PinHandler;
  onSpinUpPin: (pin: Pin, profile?: string, into?: "right") => void;
  /** Resolves to the new Overlord id (or undefined on a failed spawn) so the split's right card can open it in the right pane. */
  onSpinUpOverlord: (view: TeamView) => void | Promise<string | undefined>;
  overlordBusy?: boolean;
  /** Message of the last failed Overlord start, shown with Retry in the shell v2 fallback chat. */
  overlordError?: { squadId: string; message: string } | null;
  onAddBuddy: () => void;
  onNewSquad: () => void;
  onSettings: () => void;
  onSuccessor: OpenSuccessor;
  /** App's banners, modals and overlays, so they stay mounted in Boring Mode. */
  children?: ReactNode;
  onConference?: () => void;
  /** Top-level health/update banners, rendered above the topbar. */
  banners?: ReactNode;
  /** App's URL routing generation: bumps on popstate so BoringAde re-derives mode + selection from the URL (B1). */
  navGen?: number;
  /** Requested ?team= that no longer exists, shown as a plain notice with a Dismiss button. */
  missingProject?: string | null;
  onDismissMissingProject?: () => void;
};


export function BoringApp({ views, folders = [], ownerCanEdit = false, ownerCanFlip = false, ownerCanLeave = false, view, onSelectSquad, onOpenPin, onSpinUpPin, onSpinUpOverlord, overlordBusy = false, overlordError = null, onAddBuddy, onNewSquad, onSettings, onSuccessor, children, onConference, banners, navGen = 0, missingProject = null, onDismissMissingProject }: Props) {
  // U1: a reload / shared link restores the screen its URL names: an empty Desk slot card (?slot=) or an Overview sub-tab (?tab=).
  const [url0] = useState(() => (typeof location === "undefined" ? null : parseUrlState(location.search)));
  // U1 r2 (Review-Gemini Major 1/2): the URL's ?slot= / ?tab= name a screen of the URL's team only. Mounting on another view (a cold
  // ?team=gone fallback, a Ctrl+K switch out of Storybook while the URL still names the old project) adopts nothing; a view that resolves
  // after mount (registry / roster arrive late) adopts them when it becomes the URL's team (pendingUrl0 below).
  const urlKeys0 = url0 && url0.team && url0.team === (view?.team.id ?? null) ? url0 : null;
  // P3 (idea-1000): ?lane= names a feature lane's empty card (+ ?role=lead: its Lead card); a lane the view doesn't have is its Overview.
  const [urlLane0] = useState(() => (urlKeys0?.lane && view && boringLaneKnown(view, urlKeys0.lane) ? urlKeys0.lane : null));
  const owner = useDeviceRole() === "owner";
  const readOnly = useLocalReadOnly();
  const runnerUp = useRunnerLink() === "up";
  const [, setRoleLookTick] = useState(0);
  useEffect(() => {
    const onChange = () => setRoleLookTick((n) => n + 1);
    window.addEventListener("vs:role-looks-changed", onChange);
    return () => window.removeEventListener("vs:role-looks-changed", onChange);
  }, []);
  const [shell, setShell, workspaceFits] = useShellMode();
  const shellV2 = shell === "v2";
  const mainRef = useRef<HTMLElement>(null);
  const focusClassic = useRef(false);
  const [shellCardId, setShellCardId] = useState<string | null>();
  const [shellCardTitle, setShellCardTitle] = useState<{ workId: string; title: string } | null>(null);
  const [projectOverview, setProjectOverview] = useState(false);
  const explicitOverviewRef = useRef(false);
  const [overviewRequest, setOverviewRequest] = useState(0);
  const overviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const restoreFocusAfterOverviewCloseRef = useRef(false);
  const navFocusInitRef = useRef(navGen);
  // Keep reload consistent with initial projectOverview=false by clearing any persisted vsOverview flag on load (idea-3560).
  // Preserve it on overview sub-tab URLs (?tab=inbox|standup) so newLookTab keeps overview tabs across reload/Back (idea-3839).
  useEffect(() => { if (!url0?.tab) clearOverviewHistoryFlag(); }, []);
  const exitOverviewInPlace = (pushesRoute = false) => {
    setProjectOverview(false);
    if (overviewBackInFlight()) cancelOverviewReopen();
    else if (!pushesRoute) clearOverviewHistoryFlag();
  };
  const exitOverviewForStation = (pushesRoute = false) => {
    const onOverviewTab = overviewTab === "overview";
    setOverviewTab("overview");
    setProjectOverview(false);
    if (overviewBackInFlight()) {
      cancelOverviewReopen();
      return;
    }
    if (pushesRoute) return; // keep vsOverview on the previous entry so Back returns to Overview / Idea Inbox instead of a duplicate
    if (onOverviewTab && typeof history !== "undefined" && history.state?.vsOverview) {
      beginOverviewBack();
      return;
    }
    clearOverviewHistoryFlag();
  };
  const requestProjectOverview = () => {
    explicitOverviewRef.current = true;
    // Push an overview-only entry so browser Back closes Project overview without copying other pages' state flags (idea-3560).
    if (overviewBackInFlight()) {
      deferOverviewReopen();
    } else if (typeof history !== "undefined" && typeof location !== "undefined" && !history.state?.vsOverview) {
      history.pushState({ vsOverview: true }, "", location.href);
    }
    setProjectOverview(true);
    setOverviewRequest(n => n + 1);
  };
  const closeProjectOverview = () => {
    restoreFocusAfterOverviewCloseRef.current = true;
    setOverviewTab("overview");
    setProjectOverview(false);
    if (overviewBackInFlight()) cancelOverviewReopen();
    else beginOverviewBack();
  };

  usePlainAttribute();
  const skinOn = useSkin();
  const [wakeError, setWakeError] = useState<{ teamId: string; text: string } | null>(null);
  const [waking, setWaking] = useState(false);
  const wakingRef = useRef(false);
  const mockSingleBar = shellV2 && skinOn;
  // "Back to Classic" and "Use the old look" both remove the button that was pressed, so focus goes to the page instead.
  useLayoutEffect(() => {
    if (!mockSingleBar && focusClassic.current) {
      focusClassic.current = false;
      mainRef.current?.focus({ preventScroll: true });
    }
  }, [shellV2, mockSingleBar]);
  // Home in the new look reads this feed too; the new look always runs in the v2 shell (useShellMode), so it is on there.
  const schedulerFeed = useSchedulerStatus(shellV2 && owner);
  useEffect(() => { reportStationSchedulerFresh(!!schedulerFeed.status && !schedulerFeed.error); }, [schedulerFeed.status, schedulerFeed.error]);
  const ownerName = useUserName();
  const [decisionProject, setDecisionProject] = useState<string | null>(url0?.decisionProject ?? null);
  const [askedMode, setMode] = useState<Mode>(() => {
    if (takeColdUsageFocus()) return "usage";
    if (owner && (url0?.view === "home" || (url0 && !url0.view && !url0.team && !url0.agent))) return "home";
    if (owner && url0?.view === "return") return "return";
    return urlKeys0?.slot || urlLane0 ? "chat" : "project";
  });
  // Home and "While you were away" are the owner's. In the new look a view-only visitor asking for them gets the first project's Timeline.
  const mode: Mode = mockSingleBar && !owner && (askedMode === "home" || askedMode === "return") ? "project" : askedMode;
  const coldUsage = useRef(mode === "usage"); // cold ?focus=usage: the first agent-landing must not override it
  const theme = useTheme(); // B13e: light theme shows the -light busts
  useEffect(() => {
    const open = () => setMode("usage");
    window.addEventListener(OPEN_USAGE_EVENT, open);
    return () => window.removeEventListener(OPEN_USAGE_EVENT, open);
  }, []);
  const [selectedLaneId, setSelectedLaneId] = useState<string | null>(() => (urlKeys0?.slot ? SLOT_LANE[urlKeys0.slot] : urlLane0));
  const [selectedRole, setSelectedRole] = useState<Role>(() => ((urlLane0 && urlKeys0?.role === "lead") || boringBugsLeadCard(view, urlKeys0?.slot, urlKeys0?.role) ? "lead" : "brainstorm"));
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(null);
  useDecisionRefresh();
  const allViews = views.length > 0 ? views : view ? [view] : [];
  useEffect(() => {
    if (mode === "project" && (url0?.view === "decisions" || (DECISION_DESK_DEFAULT_LANDING && !url0?.team && !url0?.agent))) setMode("decisions");
  }, []);
  const [removingPin, setRemovingPin] = useState<{ pin: Pin; name: string; returnTo: unknown } | null>(null);
  const [shellDialog, setShellDialog] = useState<"leave" | "return" | null>(null);
  const shellDialogFocus = useRef<unknown>(null);
  const returnDialog = useRef<HTMLDialogElement>(null);
  const openShellDialog = (kind: "leave" | "return", trigger: HTMLElement) => {
    shellDialogFocus.current = captureFocusReturn(trigger);
    setShellDialog(kind);
  };
  const closeShellDialog = () => {
    returnDialog.current?.close();
    setShellDialog(null);
    restoreFocusReturn(shellDialogFocus.current);
    shellDialogFocus.current = null;
  };
  useEffect(() => {
    if (shellDialog !== "return" || !owner) return;
    const dialog = returnDialog.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, [shellDialog, owner]);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // U1 (idea-895): the sub-tab is tagged with its project, so the commit that switches project already shows (and publishes) the new
  // one's Overview tab: no stray ?team=<new>&tab=<old> entry. Open-in-Inbox and a pop set the tab for their project.
  const [tabFor, setTabFor] = useState<{ team: string | null; tab: OverviewTab }>(() => ({ team: view?.team.id ?? null, tab: (urlKeys0?.tab && TAB_FROM_URL[urlKeys0.tab]) || "overview" }));
  // U1 r2 (Gemini Major 2): the URL's keys while its team's view has not resolved yet. Dropped by the first user input or pop (from
  // then on the screen follows the user / the popped URL, never a stale cold-load key).
  const pendingUrl0 = useRef(url0?.team && !urlKeys0 && (url0.slot || url0.lane || url0.tab) ? url0 : null);
  useEffect(() => {
    if (!pendingUrl0.current || typeof window === "undefined") return;
    const drop = () => { pendingUrl0.current = null; off(); };
    const off = () => { window.removeEventListener("pointerdown", drop, true); window.removeEventListener("keydown", drop, true); };
    window.addEventListener("pointerdown", drop, true);
    window.addEventListener("keydown", drop, true);
    return off;
  }, []);
  const overviewTab: OverviewTab = tabFor.team === (view?.team.id ?? null) ? tabFor.tab : "overview";
  const setOverviewTab = (tab: OverviewTab, team: string | null = view?.team.id ?? null) => setTabFor({ team, tab });
  const [rightCard, setRightCard] = useState<CardTarget | null>(null); // B17: the split's right-pane card target (pane-local)
  const pendingRightCard = useRef<{ teamId: string; card: CardTarget } | null>(null); // B18c: cross-project dormant pill -> right card after project switch
  const [startState, setStartState] = useState<{ laneKey: string; busy: boolean; error: string | null } | null>(null);
  const inboxCount = useInboxCards().length;
  const storybookPresent = useStorybookPresent(view?.team.id ?? null);
  // R13-1: a ref popover's "Open in Inbox" (Normal) flips to the overview's Idea Inbox tab; the list flashes the card.
  const focusedInboxCard = useFocusedInboxCard();
  useEffect(() => {
    if (focusedInboxCard) {
      setMode("project");
      if (mockSingleBar) {
        setProjectOverview(false);
        openAgent("station:inbox");
      } else setOverviewTab("inbox");
    }
  }, [focusedInboxCard]);
  const [projectLogs, setProjectLogs] = useState<Record<string, FeedEntry[]>>({});
  const feedRows = projectLogs[view?.team.id ?? ""] ?? [];
  const feedCount = projectLogs[view?.team.id ?? ""]?.length ?? (globalThis as { __feedCount?: number }).__feedCount ?? 0;
  useEffect(() => {
    if (mode === "chat" || mode === "project") void refreshInboxCards?.();
  }, [mode, view?.team.id]);
  const { agents, rosterLoaded } = usePaseo();
  const panes = usePanes();
  const activeAgentId = panes.activePane === "left" ? panes.leftActiveId : panes.rightActiveId;
  /** Shift+click on any agent opener (Decide and project pages) opens it in the right pane; the click event is read, so no row markup changes. */
  const shiftHeld = () => {
    const e = typeof window === "undefined" ? undefined : (window.event as MouseEvent | undefined);
    return !!e && e.type === "click" && e.shiftKey;
  };
  // Normal mode shows no tab strip, so per-pane tab history is invisible: with split on, a plain click lands in the ACTIVE pane
  // (or just focuses the other pane when that agent is already its visible one), never in a pane that merely remembers the agent.
  const openHere = (id: string) => {
    if (shiftHeld()) return openAgentInTab(id, "right");
    // Live state, not the render closure: the workers fold calls collapseSplit() right before this, so `panes` is stale there.
    const live = getPanes();
    if (!live.split) return openAgent(id);
    const otherSide = live.activePane === "left" ? "right" : "left";
    const otherVisible = otherSide === "left" ? live.leftActiveId : live.rightActiveId;
    if (id === otherVisible) return setActivePane(otherSide);
    return openAgentInTab(id, live.activePane);
  };
  // S8: the active agent owns the breadcrumb selection. Keyed on the agent only, so switching project never snaps back.
  // R5-1: also when it becomes landable: a deep-linked agent can reach the roster after the first render.
  const coldHome = useRef(mode === "home" ? activeAgentId : null);
  const activeLandable = !!boringAgentLanding(allViews, activeAgentId, (id) => agents.has(id));
  // The tab this effect last landed: until it runs for the current one the mode lags, so the URL keeps that tab (R5-4).
  const [landedFor, setLandedFor] = useState<string | null>(null);
  useEffect(() => {
    const land = boringAgentLanding(allViews, activeAgentId, (id) => agents.has(id));
    if (!land || !activeAgentId) return;
    setLandedFor(activeAgentId);
    if (coldHome.current === activeAgentId) {
      coldHome.current = null;
      return;
    }
    coldHome.current = null;
    if (land.sel && land.view) {
      if (land.view.team.id !== view?.team.id) onSelectSquad(land.view.team.id);
      if (mockSingleBar && land.sel.laneId === "_overlord") {
        const skipForUsage = coldUsage.current && url0?.agent !== activeAgentId;
        coldUsage.current = false;
        if (!skipForUsage) { setProjectOverview(false); setMode("project"); focusOneChat(activeAgentId); }
        return;
      }
      setSelectedLaneId(land.sel.laneId);
      if (land.sel.role === "worker") setSelectedWorkerId(activeAgentId);
      else { setSelectedRole(land.sel.role); setSelectedWorkerId(null); }
    }
    if (coldUsage.current) coldUsage.current = false;
    else setMode(land.mode);
  }, [activeAgentId, activeLandable]);
  const activeTeamId = view?.team.id ?? "";
  // ONE `now` for the project badges and the Needs-you list (R3 L1): both must cross the 600s stall boundary together.
  const now = useNowTick();
  const activeAsleep = view ? isViewAsleep(view, folders) : false;
  useEffect(() => {
    if (!activeAsleep && wakeError && wakeError.teamId === activeTeamId) setWakeError(null);
  }, [activeAsleep, activeTeamId, wakeError]);
  const model = boringSidebarModel(view, now, activeAsleep);
  const laneRows = boringLaneTableRows(model, feedRows);
  const doneLaneRows = boringDoneLaneRows(model, feedRows);
  // idea-3140: the overview's Done fold (completed lanes) starts closed on every project.
  const [doneFoldOpen, setDoneFoldOpen] = useState(false);
  useEffect(() => setDoneFoldOpen(false), [view?.team.id]);
  const { core, conversations } = model;
  const zones = skyZonesFor(view);
  const hubPin = zones.hub;
  const rightCardName = (t: CardTarget) => (t.key === "_bugs" ? "Bugs" : t.key === "_overlord" ? "Overlord" : t.key === "_riffbot" ? "RiffBot" : (conversations.find((x) => x.laneId === t.key) ?? model.doneConversations?.find((x) => x.laneId === t.key))?.name ?? "Lane");

  const currentConv = conversations.find((c) => c.laneId === selectedLaneId) ?? null;
  const currentPin: Pin | null = selectedLaneId === "_bugs" ? core.bugs.pin : currentConv?.pin ?? boringPinForLane(view, selectedLaneId);
  const inLane = Boolean(currentPin);
  // idea-468: Desk selections (_overlord/_riffbot/_desk) have no lane pin of their own; their workers live on the hub pin.
  const panelPin: Pin | null = currentPin ?? (selectedLaneId === "_overlord" || selectedLaneId === "_riffbot" || selectedLaneId === "_desk" ? hubPin : null);
  const leadStatus = currentPin?.lead?.agent.status ?? "none";

  /** Open a lane member from any project: switches project first, then the lane, then the member. */
  const openTarget = (v: TeamView, pin: Pin, laneId: string, target: { role: Role | "worker"; agentId: string | null }) => {
    if (v.team.id !== view?.team.id) onSelectSquad(v.team.id);
    if (target.role === "worker" && target.agentId) {
      setSelectedLaneId(laneId);
      setSelectedWorkerId(target.agentId);
      setMode("chat");
      openHere(target.agentId);
      return;
    }
    pickRole(pin, laneId, target.role === "worker" ? "brainstorm" : target.role);
  };
  const openLane = (v: TeamView, c: { pin: Pin; laneId: string }) => openTarget(v, c.pin, c.laneId, boringLaneTarget(c.pin));
  const pickRoleIn = (v: TeamView, pin: Pin, laneId: string, role: Role) => {
    if (v.team.id !== view?.team.id) onSelectSquad(v.team.id);
    pickRole(pin, laneId, role);
  };
  const pickRole = (pin: Pin, laneId: string, role: Role) => {
    const m = role === "lead" ? pin.lead : pin.brainstorm;
    // Lead and Brainstorm both open through openHere: openPinMember would fold an open split (and Shift+click could never target the right pane).
    if (isLive(m)) {
      setSelectedLaneId(laneId);
      setSelectedRole(role);
      setSelectedWorkerId(null);
      setMode("chat");
      openHere(m.agent.id);
    } else {
      // idea-1096 / idea-1104: an empty role enters its own empty card in place (like enterSlotLane),
      // never through onOpenPin/focusPin (which opens a sibling Brainstorm and folds any open split).
      enterSlotLane(laneId);
      setSelectedRole(role);
    }
  };
  const pendingChatFocusRef = useRef<string | null>(null);
  const openAgentIn = (v: TeamView, agentId: string) => {
    if (v.team.id !== view?.team.id) onSelectSquad(v.team.id);
    const sel = boringSelectionForAgent(v, agentId);
    if (mockSingleBar && sel?.laneId === "_overlord") {
      setProjectOverview(false);
      setMode("project");
      focusOneChat(agentId);
      return;
    }
    setSelectedLaneId(sel?.laneId ?? null);
    if (sel && sel.role !== "worker") setSelectedRole(sel.role);
    setSelectedWorkerId(sel?.role === "worker" ? agentId : null);
    pendingChatFocusRef.current = agentId;
    setMode("chat");
    openHere(agentId);
  };
  const openNeedsYou = (row: NeedsYouRow) => openAgentIn(row.view, row.item.id);
  const isHubLaneIdFor = (v: TeamView, laneId: string) => {
    const idLower = laneId.toLowerCase();
    const laneDef = v.team.lanes?.find(l => l.id.toLowerCase() === idLower)
      ?? v.lanes?.find(l => l.lane.id.toLowerCase() === idLower)?.lane;
    if (laneDef) return isHubLane(v.team, laneDef);
    return idLower === "_desk" || idLower === "desk" || idLower === v.team.id.toLowerCase();
  };
  const openHomeLane = (v: TeamView, laneId: string, m: ReturnType<typeof boringSidebarModel>) => {
    const idLower = laneId.toLowerCase();
    if (isHubLaneIdFor(v, laneId)) {
      const first = needsYouRows([v], now).find(row => row.lane === "Desk" && isCountedAttention(row.item));
      if (first) return openNeedsYou(first);
      const runningWorker = m.core.deskWorkers.find(worker => worker.agent.status === "running");
      if (runningWorker) return openAgentIn(v, runningWorker.agent.id);
      const { overlord, riffbot } = m.core;
      if (overlord.err || (overlord.agentId && !riffbot.err && riffbot.status !== "running"))
        return pickCore("_overlord", overlord.agentId, v.team.id);
      return pickCore("_riffbot", riffbot.agentId, v.team.id);
    }
    if (idLower === "_overlord" || idLower === "overlord") {
      return pickCore("_overlord", m.core.overlord.agentId, v.team.id);
    }
    const bugsId = m.core.bugs.pin?.lane.id.toLowerCase();
    if (idLower === "_bugs" || (bugsId && idLower === bugsId)) {
      if (v.team.id !== activeTeamId) onSelectSquad(v.team.id);
      return pickBugs(m.core.bugs, v.team.id);
    }
    const lane = m.conversations.find(c => c.laneId.toLowerCase() === idLower);
    if (lane) return openLane(v, lane);
    const pin = boringPinForLane(v, laneId);
    if (pin) return openLane(v, { pin, laneId: pin.lane.id });
    if (idLower === "_riffbot" || idLower === "riffbot" || idLower === "brainstorm") {
      return pickCore("_riffbot", m.core.riffbot.agentId, v.team.id);
    }
    const known = v.lanes?.find(l => l.lane.id.toLowerCase() === idLower && l.lane.state !== "removed");
    if (known) pickRoleIn(v, { brainstorm: null, lead: null } as unknown as Pin, known.lane.id, "brainstorm");
  };
  // idea-1075 r3: the ONE way a slot lane becomes the screen (project page pick, Back/Forward landing, cold-load ?slot=). It clears B17's
  // pane-local right card, so ?slot= (urlSlot) and the rendered card can never name different screens.
  const enterSlotLane = (laneId: string) => {
    setRightCard(null);
    setSelectedLaneId(laneId);
    setSelectedWorkerId(null);
    setMode("chat");
  };
  const navGen0 = useRef(navGen); // B1: a remount starts with the current navGen; only a pop after mount re-lands
  // U2 (idea-983): the pop whose landing this render shows (set with the landing's own state, so it commits in the same render).
  const [landedGen, setLandedGen] = useState(navGen);
  // B1: Back/Forward re-derive mode + selection from the URL, even when the active agent is unchanged (App's openAgent no-ops).
  // U2: location.search is read here, at effect time, so pops that arrive before this runs coalesce to the latest entry.
  useEffect(() => {
    if (!navGen || navGen === navGen0.current || typeof location === "undefined") return;
    setLandedGen(navGen);
    pendingUrl0.current = null; // U1 r2: a pop names its own screen
    const rawUrl = parseUrlState(location.search);
    const wantOverview = typeof history !== "undefined" && Boolean(history.state?.vsOverview);
    if (rawUrl.agent && resolveTabKind(rawUrl.agent) && !rawUrl.view) {
      if (rawUrl.team && rawUrl.team !== view?.team.id) {
        onSelectSquad(rawUrl.team);
        setShellCardId(undefined);
      }
      setOverviewTab("overview", rawUrl.team ?? view?.team.id ?? null);
      setProjectOverview(wantOverview);
      setMode("project");
      return;
    }
    const land = boringLandingFromUrl(allViews, location.search, (id) => agents.has(id));
    if (!land) return;
    if (land.teamId && land.teamId !== view?.team.id) {
      onSelectSquad(land.teamId);
      setShellCardId(undefined);
    }
    setProjectOverview(land.mode === "project" ? wantOverview : false);
    if (land.mode === "chat") {
      if (mockSingleBar && land.sel?.laneId === "_overlord") {
        setProjectOverview(false);
        setMode("project");
        focusOneChat(land.agentId ?? undefined);
        return;
      }
      if (land.sel) {
        setSelectedLaneId(land.sel.laneId);
        if (land.sel.role === "worker") setSelectedWorkerId(land.agentId);
        else { setSelectedRole(land.sel.role); setSelectedWorkerId(null); }
      } else {
        // A known-but-unpinned agent has no lane entry: clear the stale lane/worker so the chat target falls back to the URL agent.
        setSelectedLaneId(null);
        setSelectedWorkerId(null);
      }
      setMode("chat");
    } else if (land.mode === "return" || land.mode === "home") {
      setMode(owner ? land.mode : "project");
    } else if (land.mode === "decisions") {
      setDecisionProject(land.decisionProject ?? null);
      setMode("decisions");
      if (!getDecideTarget().askId) requestDecideHeadingFocus();
    } else if (land.mode === "slot" || land.mode === "lane") {
      enterSlotLane(land.mode === "slot" ? SLOT_LANE[land.slot] : land.laneId); // P3: a lane's empty card enters like a Desk slot (idea-1075)
      setSelectedRole(land.role === "lead" ? "lead" : "brainstorm");
    } else {
      setOverviewTab((land.tab && TAB_FROM_URL[land.tab]) || "overview", land.teamId ?? view?.team.id ?? null); // Back to ?team= alone = the Overview tab
      setMode("project");
    }
  }, [navGen]);
  // R4-6: Ctrl+J opens the top Needs-you agent through this same path (so ?agent= and reload keep your place).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<{ agentId?: string }>).detail?.agentId;
      const v = id ? allViews.find((x) => boringSelectionForAgent(x, id)) : undefined;
      if (!id || !v) return;
      e.preventDefault();
      openAgentIn(v, id);
    };
    window.addEventListener(BORING_OPEN_AGENT_EVENT, onOpen);
    return () => window.removeEventListener(BORING_OPEN_AGENT_EVENT, onOpen);
  });
  const openRightSlotCard = (key: "_overlord" | "_riffbot" | "_bugs") => {
    clearRightPane();
    setActivePane("right");
    setRightCard({ key, pill: "open" });
    setSelectedLaneId((cur) => (cur && (LANE_SLOT[cur] || !agent) ? null : cur));
    setMode("chat");
  };
  const pickCore = (laneId: "_overlord" | "_riffbot", agentId: string | null, teamId?: string) => {
    if (mockSingleBar && laneId === "_overlord" && agentId) {
      if (teamId && teamId !== view?.team.id) onSelectSquad(teamId);
      setProjectOverview(false);
      setMode("project");
      focusOneChat(agentId);
      return;
    }
    if (!agentId && (!teamId || teamId === view?.team.id) && panes.split && shiftHeld()) return openRightSlotCard(laneId);
    if (teamId && teamId !== view?.team.id) onSelectSquad(teamId);
    enterSlotLane(laneId);
    if (agentId) openHere(agentId);
  };
  const pickBugs = (b: { pin: Pin | null; agentId: string | null } = core.bugs, teamId?: string) => {
    if (!(b.pin && b.agentId) && (!teamId || teamId === view?.team.id) && panes.split && shiftHeld()) return openRightSlotCard("_bugs");
    enterSlotLane("_bugs");
    setSelectedRole("brainstorm");
    // Selecting only shows the lane (live Buddy) or its empty card; spawning is the card's "Start Brainstorm" (never focusPin).
    if (b.pin && b.agentId) openHere(b.agentId);
  };

  // Resolve the chat target.
  let agentId: string | null = null;
  let emptyKind: "overlord" | "riffbot" | "brainstorm" | "lead" = "riffbot";
  if (selectedLaneId === "_overlord") {
    agentId = zones.overlord.member?.agent.id ?? null;
    emptyKind = "overlord";
  } else if (selectedLaneId === "_riffbot") {
    agentId = zones.riffbot.member?.agent.id ?? null;
  } else if (selectedLaneId === "_desk") {
    agentId = selectedWorkerId && agents.get(selectedWorkerId) ? selectedWorkerId : null; // a hub worker opened from the Desk
  } else if (selectedLaneId === "_bugs" && !currentPin) {
    emptyKind = "brainstorm"; // no Bugs lane yet: the card's CTA creates it, never the RiffBot / stale-active-agent fallback
  } else if (currentPin) {
    emptyKind = selectedRole;
    agentId = selectedWorkerId && agents.get(selectedWorkerId) ? selectedWorkerId : resolvePinChatAgentId(currentPin, selectedRole, activeAgentId, agents);
  } else {
    agentId = (activeAgentId && agents.get(activeAgentId) ? activeAgentId : null) ?? (panes.split && panes.leftActiveId && agents.has(panes.leftActiveId) ? panes.leftActiveId : null) ?? zones.riffbot.member?.agent.id ?? zones.overlord.member?.agent.id ?? null;
  }
  const agent = agentId ? agents.get(agentId) : undefined;
  useEffect(() => {
    if (mode !== "chat" || !agent || pendingChatFocusRef.current !== agent.id) return;
    pendingChatFocusRef.current = null;
    if (typeof requestAnimationFrame !== "function" || typeof document === "undefined") return;
    const raf = requestAnimationFrame(() => {
      if (document.activeElement?.closest("#shell-v2-overlord-chat")) return;
      const col = document.querySelector<HTMLElement>('[data-testid="boring-chat-column"]');
      if (!col) return;
      const target =
        col.querySelector<HTMLElement>("textarea:not([disabled]), [contenteditable='true']")
        ?? col.querySelector<HTMLElement>("button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])");
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [mode, agent?.id]);
  // R5-4: App's URL sync names the agent on screen: every way back to Overview or usage (project row, breadcrumb, drawer
  // close) drops ?agent=, and a lane's resolved Buddy/Lead or the hub fallback is named even when it is not the pane's tab.
  const backedOutTab = useBackedOutTab();
  const isBackedOut = !!backedOutTab && activeAgentId === backedOutTab;
  const stationAgent = shellV2 && resolveTabKind(activeAgentId) && !isBackedOut ? activeAgentId : null;
  const urlAgent = isBackedOut ? null : (stationAgent ?? boringUrlAgent({
    rosterLoaded: !!rosterLoaded,
    landingPending: activeLandable && landedFor !== activeAgentId,
    activeAgentId,
    shownAgentId: mode === "chat" && agent ? agent.id : null,
  }));
  useEffect(() => setBoringShownAgent(urlAgent), [urlAgent]);
  useEffect(() => () => setBoringShownAgent(undefined), []);
  // U1: the agent-less screen keys (App writes ?slot= / ?tab=; serializeUrlState drops them whenever an agent is named).
  const urlSlot = mode === "chat" && !agent && selectedLaneId ? LANE_SLOT[selectedLaneId] ?? null : null;
  // P3 (idea-1000): a feature lane's empty card (?lane=) and whose card it is (?role=lead, also for the Bugs slot). Derived from the main
  // selection only: the split's right-pane card (rightCard) is transient pane state and never gets a key (agreed with @bor, Bor3).
  const urlLane = mode === "chat" && !agent && !urlSlot ? (currentConv?.laneId ?? currentPin?.lane.id ?? null) : null;
  const urlRole = (urlLane || urlSlot === "bugs") && currentPin && selectedRole === "lead" ? "lead" : null;
  const urlTab = mode === "project" ? TAB_TO_URL[overviewTab] : null;
  const returnView = mode === "return" && owner;
  const homeView = mode === "home" && owner;
  const shownDecisionProject = mode === "decisions" ? decisionProject : null;
  const screenTeam = view?.team.id ?? null;
  // U1: a project switch resets the sub-tab for good (returning by its row shows the Overview tab); `overviewTab` already reads
  // "overview" for the new project in the switching commit, so this only drops the stale state. A pop sets the new project's tab first.
  // Functional: a cross-project pop sets the new project's tab in the navGen effect of this same commit, which must win.
  // U1 r2 (Gemini Major 2): ...unless this is the URL's team resolving after mount: adopt its ?slot= / ?tab= instead (once).
  useEffect(() => {
    const p = pendingUrl0.current;
    if (p && p.team === screenTeam) {
      pendingUrl0.current = null;
      const lane = p.slot ? SLOT_LANE[p.slot] : p.lane && view && boringLaneKnown(view, p.lane) ? p.lane : null; // P3: ?lane=
      if (lane) {
        enterSlotLane(lane); // idea-1075: the one slot/lane entry
        setSelectedRole((p.slot ? boringBugsLeadCard(view, p.slot, p.role) : p.role === "lead") ? "lead" : "brainstorm"); // R43 m2
      }
      setTabFor({ team: screenTeam, tab: (p.tab && TAB_FROM_URL[p.tab]) || "overview" });
      return;
    }
    setTabFor((cur) => (cur.team === screenTeam ? cur : { team: screenTeam, tab: "overview" }));
  }, [screenTeam]);
  useEffect(() => setBoringScreenKeys({ team: screenTeam, slot: urlSlot, lane: urlLane, role: urlRole, tab: urlTab, returnView, homeView, decisionProject: shownDecisionProject }), [screenTeam, urlSlot, urlLane, urlRole, urlTab, returnView, homeView, shownDecisionProject]);
  useEffect(() => () => setBoringScreenKeys(undefined), []);
  // U2: declared after the shown-agent / screen-key publishers, so App's URL sync reads that landing's values when this one flips.
  useEffect(() => setBoringLandedGen(landedGen), [landedGen]);
  useEffect(() => () => setBoringLandedGen(undefined), []);
  const topRole = currentPin ? selectedRole : boringActiveRole(currentPin ?? { brainstorm: null, lead: null }, agentId);
  const onWorker = Boolean(selectedWorkerId && agentId === selectedWorkerId);

  const selRaw = boringActiveSelection({ mode, views: allViews, teamId: activeTeamId, agentId: agent?.id ?? null, laneId: selectedLaneId, role: selectedRole, workerId: selectedWorkerId });
  // An empty active pane names nobody: no row is selected and the breadcrumb says so, instead of echoing the other pane's agent.
  // idea-1075: a dormant Desk/Bugs slot picked from the project page while split has no agent to show in either pane. The URL already names it
  // (?slot=, urlSlot), so the screen must be its empty card too, not the split panes (the split keeps its panes and returns when an agent
  // opens). B17's pane-local right card is the exception: while the right pane is active and showing one, that card is the screen. A project page
  // pick (pickBugs/pickCore/pickRole) clears it, so the two never both claim the screen. idea-1099: a feature lane's empty card (?lane=, urlLane)
  // is the same kind of screen, so it exits the split too (Back/Forward or a cold load onto ?lane= while split is open).
  const rightCardShown = !!rightCard && panes.activePane === "right";
  const dormantSlot = Boolean(urlSlot || urlLane) && !rightCardShown;
  const splitEmptyActive = mode === "chat" && panes.split && !activeAgentId && !dormantSlot;
  useEffect(() => { if (rightCard && (!panes.split || panes.rightActiveId)) setRightCard(null); }, [rightCard, panes.split, panes.rightActiveId]);
  useEffect(() => { setRightCard(null); }, [view?.team.id]);
  useEffect(() => {
    const p = pendingRightCard.current;
    if (p && p.teamId === view?.team.id) { pendingRightCard.current = null; setRightCard(p.card); }
  }, [view?.team.id]);
  const sel = splitEmptyActive ? { ...selRaw, teamId: activeTeamId, rowKey: null, laneId: null, role: null, workerId: null, agentLabel: null } : selRaw;
  const selView = allViews.find((v) => v.team.id === sel.teamId) ?? view;
  const shellProject = mode === "home" || !selView ? null : { id: selView.team.id, name: selView.team.name || selView.team.id };
  const awakeViews = filterAwakeViews(allViews, folders);
  // Same decision the Promise track makes (an authorized Promise slot counts as scheduled work), so row and Selected card agree.
  const hasScheduledWork = trackMode(schedulerFeed.status, shellProject?.id ?? null, []).hasScheduledWork;
  const liveTrack = shellV2 && owner && !hasScheduledWork;
  const logScope = [...new Set([
    ...(view && (mode === "chat" || mode === "project") ? [view.team.id] : []),
    ...(liveTrack ? shellProject ? [shellProject.id] : awakeViews.map(({ team }) => team.id) : []),
  ])].filter(id => id !== UNASSIGNED.id).join("|");
  useEffect(() => {
    if (!logScope) return;
    let active = true;
    let revision = 0;
    const load = () => {
      const at = ++revision;
      for (const id of logScope.split("|")) {
        // The demo cast and its log belong to VibeSquad.
        const store = (rows: unknown) => {
          if (active && at === revision && Array.isArray(rows)) {
            setProjectLogs(previous => ({ ...previous, [id]: rows }));
          }
        };
        if (DEMO) {
          if (id === "vibesquad") store(demoLog());
        } else if (typeof fetch === "function") {
          void fetch(`/__vibesquad/log?team=${encodeURIComponent(id)}`)
            .then(response => response.ok === false ? undefined : response.json())
            .then(store).catch(() => {});
        }
      }
    };
    load();
    if (liveTrack && !DEMO) window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [logScope, liveTrack]);
  const selModel = selView === view ? model : boringSidebarModel(selView, now);
  const selectedLanePin = selView === view ? currentPin : boringPinForLane(selView, sel.laneId);
  const laneLabel =
    sel.laneId === "_overlord" || sel.laneId === "_riffbot" || sel.laneId === "_desk" ? "Desk" : sel.laneId === "_bugs" ? "Bugs" : selModel.conversations.find((c) => c.laneId === sel.laneId)?.name
      ?? (selView && sel.laneId && selectedLanePin ? laneDisplayName(selView.team, selectedLanePin.lane.id, [selectedLanePin.lane]) : null);
  // R7-1: a deep link waiting on the roster shows a bare breadcrumb + "Opening agent…", never the default project's Overview.
  // Non-agent tabs (stations, features, wireframes) do not wait on the roster.
  const opening = !homeView && !resolveTabKind(activeAgentId) && boringDeepLinkPending({ rosterLoaded: !!rosterLoaded, activeAgentId });
  const oneChatOverlord = selView?.team.controller === "one-chat" && mode === "chat" && sel.laneId === "_overlord";
  const crumbs = opening ? [{ key: "project" as const, label: "Opening…" }] : boringBreadcrumb({ project: selView?.team.name ?? "", mode, laneLabel: splitEmptyActive ? (rightCard && panes.activePane === "right" ? rightCardName(rightCard) : "Split · pick an agent") : oneChatOverlord ? null : sel.laneId ? laneLabel : null, agentLabel: sel.agentLabel, tab: overviewTab });
  const [tryRequest, setTryRequest] = useState(false);
  useLayoutEffect(() => {
    if (!tryRequest || (opening && mode === "home")) return;
    setTryRequest(false);
    if (mode !== "home") return;
    const heading = document.getElementById("home-try");
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus();
    heading.scrollIntoView({ block: "nearest" });
  }, [tryRequest, mode, opening]);

  // One stable key per start: the Bugs lane may be created mid-flight (pin goes null -> set), which must not drop busy/error.
  const startKeyFor = (pin: Pin | null, laneId: string | null = selectedLaneId) => (laneId === "_bugs" ? "_bugs" : pin ? `${pin.squad?.id}/${pin.lane.id}` : null);
  const runStart = (laneKey: string, start: () => Promise<string | null>) => {
    const flightKey = `${view?.team.id}|${laneKey}`;
    if (startInFlight.has(flightKey)) return; // synchronous double-click guard (state alone lags a render)
    startInFlight.add(flightKey);
    setStartState({ laneKey, busy: true, error: null });
    void start()
      .then((error) => setStartState({ laneKey, busy: false, error }))
      .finally(() => startInFlight.delete(flightKey));
  };
  // B17: the split's right-pane empty card has its OWN target (never selectedLaneId / emptyKind) and starts into the right pane.
  type CardCtx = { laneId: string | null; kind: typeof emptyKind; pin: Pin | null; right?: boolean };
  const mainCtx: CardCtx = { laneId: selectedLaneId, kind: emptyKind, pin: currentPin };
  const rightSpin = (p: Pin) => spinUpPin(p, undefined, undefined, "right");
  const startBrainstorm = (pin: Pin, c: CardCtx = mainCtx) => runStart(startKeyFor(pin, c.laneId) ?? "", () => boringStartBrainstorm(pin, c.right ? rightSpin : undefined));
  const startBugs = (c: CardCtx = mainCtx) => view && runStart("_bugs", () => boringStartBugs(view.team.id, c.right ? { spinUp: rightSpin } : {}));
  const emptySpec = (c: CardCtx = mainCtx) => {
    const { pin: cPin, kind: cKind } = c;
    const needsBugsLane = c.laneId === "_bugs" && !cPin;
    const startKey = startKeyFor(cPin, c.laneId);
    const startFor = startKey && startState?.laneKey === startKey ? startState : null;
    const spec = {
      overlord: { text: "No Overlord is running for this project yet.", cta: "Start Overlord", run: () => view && (c.right ? void Promise.resolve(onSpinUpOverlord(view)).then((id) => id && getPanes().split && openAgentInTab(id, "right")).catch(() => {}) : onSpinUpOverlord(view)), disabled: overlordBusy },
      riffbot: { text: "RiffBot is sleeping.", cta: "Start RiffBot", run: () => hubPin && (c.right ? onSpinUpPin(hubPin, undefined, "right") : onSpinUpPin(hubPin)), disabled: !hubPin },
      brainstorm: { text: "No Brainstorm session is running for this conversation yet.", cta: startFor?.busy ? "Starting Brainstorm…" : "Start Brainstorm", run: () => (cPin ? startBrainstorm(cPin, c) : startBugs(c)), disabled: (!cPin && !needsBugsLane) || Boolean(startFor?.busy) },
      lead: { text: "No Lead is running yet — ask Brainstorm to hand off a plan.", cta: "Switch to Brainstorm", run: () => (c.right ? switchRightToBrainstorm(c) : setSelectedRole("brainstorm")), disabled: false },
    }[cKind];
    return spec;
  };
  /** idea-468 m1: what the agent-less panel's Changes/Files/Terminal tabs offer: open an existing (idle) Lead, else the empty card's own start action. */
  const noAgentAction = (): { need: string; label: string; disabled?: boolean; run: () => void } => {
    if (currentPin?.lead && selectedLaneId) return { need: "the Lead open", label: "Open the Lead", run: () => pickRole(currentPin, selectedLaneId, "lead") };
    const spec = emptySpec();
    const desk = emptyKind === "overlord" || emptyKind === "riffbot";
    return { need: desk ? "a running Overlord or RiffBot" : "a running Lead or Brainstorm", label: spec.cta, disabled: spec.disabled, run: () => void spec.run() };
  };
  // B17: open handlers for the split picker + the empty card's quick-jumps (data builders live in BoringPanePicker.tsx).
  const pickerHandlers: PickerHandlers = {
    glyphCls,
    openAgent: (id) => view && openAgentIn(view, id),
    openCore: (laneId, id) => pickCore(laneId, id),
    openBugs: () => pickBugs(),
    openRole: (laneId, role) => { const c = conversations.find((x) => x.laneId === laneId); if (c && view) pickRoleIn(view, c.pin, laneId, role); },
  };
  /** B17: the picker strip = the same Needs-you rows (needsYouRows) + every other running member (Desk workers, Buddies, Leads), so the counts agree. */
  const pickerStrip = (): StripItem[] => {
    if (!view) return [];
    const rows = needsYouRows([view], now).filter((r) => isCountedAttention(r.item));
    const seen = new Set(rows.map((r) => r.item.id));
    // Hub members are Overlord / RiffBot and the Bugs lane says Bugs: never "Lead · Desk" / "Buddy · Desk".
    const laneName = (id: string | null | undefined) => (id && id === hubPin?.lane.id ? null : id && id === core.bugs.pin?.lane.id ? "Bugs" : conversations.find((c) => c.laneId === id)?.name ?? null);
    const memberTitle = (m: (typeof view.members)[number]) => {
      if (m.kind !== "lead" && m.kind !== "brainstorm") return m.agent.title ?? m.agent.id.slice(0, 8);
      const hub = Boolean(m.laneId) && m.laneId === hubPin?.lane.id;
      if (hub) return m.kind === "lead" ? "Overlord" : "RiffBot";
      const n = laneName(m.laneId);
      return n === "Bugs" ? (m.kind === "lead" ? "Bugs · Lead" : "Bugs") : n ? `${m.kind === "lead" ? "Lead" : "Buddy"} · ${n}` : (m.agent.title ?? (m.kind === "lead" ? "Lead" : "Buddy"));
    };
    const running = runnerUp ? view.members.filter((m) => m.agent.status === "running" && !seen.has(m.agent.id) && !m.agent.archivedAt).map((m): StripItem => ({ id: m.agent.id, needs: false, sub: "Working", title: memberTitle(m) })) : [];
    return [...rows.map((r): StripItem => ({ id: r.item.id, needs: true, err: r.item.kind === "error", title: r.who, sub: r.who.includes(r.lane) ? needsYouReason(r.item) : `${r.lane} · ${needsYouReason(r.item)}` })), ...running];
  };
  // B18c: every other awake project's lanes for the picker's "Other projects (N)" disclosure. Live -> right pane (split stays);
  // dormant -> switch project + show that lane/role's empty card in the right pane (split stays, left pane untouched).
  const openOtherDormant = (tid: string, card: CardTarget) => {
    pendingRightCard.current = { teamId: tid, card };
    setSelectedLaneId(null);
    setSelectedWorkerId(null);
    setActivePane("right");
    onSelectSquad(tid);
  };
  const pickerOpen = mode === "chat" && panes.split && !(panes.rightActiveId && agents.has(panes.rightActiveId)) && !dormantSlot;
  const otherOps = useRef<{ openOtherDormant: typeof openOtherDormant } | null>(null);
  otherOps.current = { openOtherDormant };
  const otherProjects = useMemo((): OtherProject[] => {
    if (!pickerOpen) return [];
    const ops = () => otherOps.current!;
    return filterAwakeViews(allViews, folders).filter((v) => v.team.id !== view?.team.id).map((v) => {
      const m = boringSidebarModel(v, now);
      const tid = v.team.id;
      const h: PickerHandlers = {
        glyphCls,
        openAgent: (id) => openAgentInTab(id, "right"),
        openCore: (laneId, id) => (id ? openAgentInTab(id, "right") : ops().openOtherDormant(tid, { key: laneId, pill: "open" })),
        openBugs: () => (m.core.bugs.agentId ? openAgentInTab(m.core.bugs.agentId, "right") : ops().openOtherDormant(tid, { key: "_bugs", pill: "open" })),
        openRole: (laneId, role) => {
          const c = m.conversations.find((x) => x.laneId === laneId);
          const mem = c && (role === "lead" ? c.pin.lead : c.pin.brainstorm);
          if (mem) openAgentInTab(mem.agent.id, "right");
          else if (c) ops().openOtherDormant(tid, { key: laneId, pill: role });
        },
      };
      // B18c (UX R41 L2): hide dormant Trinity rows so live/feature lanes are not buried.
      const lanes = buildPickerData(m, h, [], runnerUp).lanes.filter((l) => (l.key !== "_overlord" && l.key !== "_riffbot" && l.key !== "_bugs") || l.needs || l.pills.some((p) => p.live));
      return { id: tid, name: v.team.name, needsYou: m.totalNeedsYou, lanes };
    });
  }, [pickerOpen, views, view, folders, now, runnerUp]);
  // Every open action on the right card lands in the right pane (live -> openAgentInTab("right"); dormant -> update rightCard, never fold split or clobber selectedLaneId).
  const rightHandlers: PickerHandlers = {
    glyphCls,
    openAgent: (id) => { setActivePane("right"); pickerHandlers.openAgent(id); },
    openCore: (laneId, id) => (id ? openAgentInTab(id, "right") : setRightCard({ key: laneId, pill: "open" })),
    openBugs: () => (core.bugs.pin && core.bugs.agentId ? openAgentInTab(core.bugs.agentId, "right") : setRightCard({ key: "_bugs", pill: "open" })),
    openRole: (laneId, role) => {
      const c = conversations.find((x) => x.laneId === laneId);
      const m = c && (role === "lead" ? c.pin.lead : c.pin.brainstorm);
      if (m) openAgentInTab(m.agent.id, "right");
      else setRightCard({ key: laneId, pill: role });
    },
  };
  /** Right-pane card target -> its own ctx (pane-local: clicking the left pane never rewrites it). */
  const rightCtx = (t: CardTarget): CardCtx => {
    if (t.key === "_overlord") return { laneId: t.key, kind: "overlord", pin: null, right: true };
    if (t.key === "_riffbot") return { laneId: t.key, kind: "riffbot", pin: null, right: true };
    if (t.key === "_bugs") return { laneId: t.key, kind: "brainstorm", pin: core.bugs.pin, right: true };
    return { laneId: t.key, kind: t.pill === "lead" ? "lead" : "brainstorm", pin: conversations.find((x) => x.laneId === t.key)?.pin ?? null, right: true };
  };
  const switchRightToBrainstorm = (c: CardCtx) => {
    const id = c.pin?.brainstorm && isLive(c.pin.brainstorm) ? c.pin.brainstorm.agent.id : null;
    if (id) openAgentInTab(id, "right");
    else setRightCard(c.laneId ? { key: c.laneId, pill: "brainstorm" } : null);
  };
  const emptyCard = (target?: CardTarget) => {
    const c = target ? rightCtx(target) : mainCtx;
    const startKey = startKeyFor(c.pin, c.laneId);
    const startFor = startKey && startState?.laneKey === startKey ? startState : null;
    const spec = emptySpec(c);
    return (
      <div className="boring-empty-card" data-testid="boring-empty-card">
        {target && <h3 className="boring-empty-lane" data-testid="boring-empty-lane">{rightCardName(target)}</h3>}
        <p>{spec.text}</p>
        <button type="button" className="boring-primary-cta" data-testid="boring-empty-cta" disabled={spec.disabled} onClick={() => void spec.run()}>
          {spec.cta}
        </button>
        {c.kind === "brainstorm" && startFor?.error && (
          <p className="boring-empty-error" role="alert" data-testid="boring-start-error">Could not start Brainstorm: {startFor.error}</p>
        )}
        <BoringEmptyJumps {...buildQuickJumps(model, c.laneId, c.right ? rightHandlers : pickerHandlers, runnerUp)} runnerUp={runnerUp} />
      </div>
    );
  };

  // idea-257: optional 2-pane split. The right pane is panes.rightActiveId; the left falls back to the resolved agent while the left pane is active and has no tab.
  const leftPaneAgent = (panes.leftActiveId ? agents.get(panes.leftActiveId) : undefined) ?? (panes.activePane === "left" ? agent : undefined);
  const rightPaneAgent = panes.rightActiveId ? agents.get(panes.rightActiveId) : undefined;
  const paneCls = (isLeft: boolean) => `boring-pane${panes.activePane === (isLeft ? "left" : "right") ? " boring-pane-active" : ""}`;
  const closePane = (side: "left" | "right") => {
    const id = side === "left" ? panes.leftActiveId : panes.rightActiveId;
    if (id) closeTab(id);
    else if (side === "right") toggleSplit();
    // The other pane keeps the chat; only when nothing else is open does Close go back to Overview.
    if (!(side === "left" ? rightPaneAgent : leftPaneAgent)) setMode("project");
  };
  /** N5: closing the split from the picker (Esc / Close split) returns focus to the header Split button (the picker that held it unmounts). */
  const closeSplitToButton = () => { toggleSplit(); if (typeof document !== "undefined") setTimeout(() => document.querySelector<HTMLElement>('[data-testid="boring-split-toggle"]')?.focus(), 0); };
  const splitPanes = (
    <div className="boring-chat-split" data-testid="boring-chat-split">
      <div className={paneCls(true)} data-testid="boring-pane-left" onMouseDownCapture={() => setActivePane("left")} onFocusCapture={() => setActivePane("left")}>
        {leftPaneAgent ? <AgentDrawer key={leftPaneAgent.id} agent={leftPaneAgent} onClose={() => closePane("left")} onSuccessor={(_, draft) => onSuccessor(leftPaneAgent.id, undefined, draft)} active pinDecisions noContextPanel /> : emptyCard()}
      </div>
      <div className={paneCls(false)} data-testid="boring-pane-right" onMouseDownCapture={() => setActivePane("right")} onFocusCapture={() => setActivePane("right")}>
        {rightPaneAgent ? (
          <AgentDrawer key={rightPaneAgent.id} agent={rightPaneAgent} onClose={() => closePane("right")} onSuccessor={(_, draft) => onSuccessor(rightPaneAgent.id, undefined, draft)} active pinDecisions noContextPanel />
        ) : (
          <div className="boring-split-empty" data-testid="boring-split-empty">
            <BoringPanePicker key={view?.team.id} getData={() => buildPickerData(model, pickerHandlers, pickerStrip(), runnerUp)} runnerUp={runnerUp} renderEmpty={(t) => emptyCard(t)} emptyTarget={rightCard} onEmptyTarget={setRightCard} otherProjects={otherProjects} onClose={closeSplitToButton} focusOnMount={panes.activePane === "right"}>
              <button type="button" className="boring-switch-pill" data-testid="boring-split-close" onClick={closeSplitToButton}>Close split</button>
            </BoringPanePicker>
            <p className="boring-split-hint">Shift+click an agent in Decide or on a project page to open it on the right.</p>
          </div>
        )}
      </div>
    </div>
  );

  // R2.5: a container shows its count only while collapsed, tinted by its worst state inside (red error, else amber).
  const badge = (n: number, err = false) => (n > 0 ? <span className={`badge boring-badge${err ? " err" : ""}`}>{n}</span> : null);
  const memberAgent = (id: string | null) => (id ? agents.get(id) : undefined);
  /** Open a project's single conversation directly (One Chat project surface). */
  const openProjectSingleChat = (targetView: TeamView, switchingProject = false) => {
    if (switchingProject) { onSelectSquad(targetView.team.id); setShellCardId(undefined); }
    explicitOverviewRef.current = false;
    setOverviewTab("overview", targetView.team.id);
    exitOverviewInPlace(switchingProject);
    const targetOverlordId = skyZonesFor(targetView).overlord.member?.agent.id ?? null;
    if (shellV2) {
      setMode("project");
      if (targetOverlordId) focusOneChat(targetOverlordId);
      return;
    }
    pickCore("_overlord", targetOverlordId, targetView.team.id);
  };
  /** Open read-only Earlier work (or Inbox) on a One Chat project, even when no direction is set. */
  const openEarlierWork = (tab: "overview" | "inbox" = "overview") => {
    explicitOverviewRef.current = true;
    setOverviewTab(tab);
    setMode("project");
    if (shellV2) requestProjectOverview();
  };
  /** Open the project overview, or the single project conversation when One Chat is enabled on the project. */
  const openProject = (id: string) => {
    const switchingProject = id !== activeTeamId;
    const targetView = allViews.find((v) => v.team.id === id);
    if (targetView?.team.controller === "one-chat") {
      openProjectSingleChat(targetView, switchingProject);
      return;
    }
    explicitOverviewRef.current = false;
    if (switchingProject) { onSelectSquad(id); setShellCardId(undefined); }
    exitOverviewInPlace(switchingProject);
    // Multiple projects can stay expanded: keep the one we leave open.
    setMode("project");
  };
  const openProjectOverview = (id: string) => { setOverviewTab("overview", id); openProject(id); };
  const projectOneChat = view?.team.controller === "one-chat";
  useEffect(() => {
    if (mode !== "project") explicitOverviewRef.current = false;
  }, [mode]);
  useEffect(() => {
    if (shellV2 || opening || mode !== "project" || !view || !projectOneChat || overviewTab !== "overview" || projectOverview || explicitOverviewRef.current) return;
    openProjectSingleChat(view, false);
  }, [shellV2, opening, mode, view?.team.id, projectOneChat, overviewTab, projectOverview]);
  const isOn = (v: TeamView, key: string) => sel.rowKey === `${v.team.id}|${key}`;
  const workerRow = (v: TeamView, pin: Pin, laneId: string, w: Pin["workers"][number], testPrefix = "boring-worker") => (
    <button key={w.agent.id} type="button" className={workerRowCls(isOn(v, "worker:" + w.agent.id), w, v.members)} data-testid={`${testPrefix}-${w.agent.id}`} aria-current={isOn(v, "worker:" + w.agent.id) ? "true" : undefined} onClick={() => openTarget(v, pin, laneId, { role: "worker", agentId: w.agent.id })}>
      <span className={`boring-dot ${w.agent.status} ${glyphCls(glyphStatusOf(w.agent, now), w.attention?.tone)}`} />
      <span className="boring-row-label" title={w.agent.title ?? w.agent.id.slice(0, 8)}>{w.agent.title ?? w.agent.id.slice(0, 8)}</span>
      <span className="boring-conv-age">{formatTimestamp(w.agent.updatedAt, "relative")}</span>
    </button>
  );
  /** R3.1: show on-screen and Needs-you workers, then fold the remaining workers into the Workers tab. */
  const workerList = (v: TeamView, pin: Pin, laneId: string, workers: Pin["workers"], listId: string, foldId: string, onScreen: boolean, open: () => void, testPrefix?: string) => {
    // A worker open in either split pane counts as on screen (R3.1), not only the selected one.
    const inPane = (id: string) => mode === "chat" && panes.split && (id === panes.leftActiveId || id === panes.rightActiveId);
    // R3.1: every worker Needs-you counts (permission, pick, error, stalled) gets its own row, so own rows == the lane badge.
    const shown = workers.filter((w) => isOn(v, "worker:" + w.agent.id) || inPane(w.agent.id) || isInNeedsYou(w, now, v.members));
    const rest = workers.filter((w) => !shown.includes(w));
    const fold = boringWorkerFold(rest, now);
    return (
      <div className="boring-worker-list" data-testid={listId}>
        {shown.map((w) => workerRow(v, pin, laneId, w, testPrefix))}
        {fold && (
          <button type="button" className="boring-idle-toggle boring-worker-idle boring-worker-fold" data-testid={foldId} title={panes.split ? "Leave split and open the Workers tab" : "Open the Workers tab"} onClick={() => {
            // Split panes mount no context panel: fold the split down to the ACTIVE pane's agent (activeAgentId is unchanged, so the
            // S8 landing effect does not overwrite the lane), then route exactly as in the non-split path.
            if (panes.split) collapseSplit("active");
            if (!onScreen) open();
            openWorkersTab();
          }}>
            <span className="boring-idle-chev" aria-hidden="true">▸</span>{fold}
          </button>
        )}
      </div>
    );
  };
  const crunchMark = (v: TeamView, laneId: string, testKey: string, fallbackLane?: { crunch?: boolean } | null, compact = false) => {
    if (!laneCrunchDiffers(v.team, laneId, fallbackLane)) return null;
    const effOn = effectiveCrunch(v.team, laneId, fallbackLane);
    const full = effOn ? "Crunch on" : "Crunch off";
    return (
      <span
        className={(effOn ? "boring-lane-crunch on" : "boring-lane-crunch off") + (compact ? " mini" : "")}
        data-testid={`boring-lane-crunch-${testKey}`}
        aria-label={full}
        title={effOn ? "Crunch on for this lane (Squad off)" : "Crunch off for this lane (Squad on)"}
      >
        {compact ? (
          <>
            {/* Polish idea-1352: bolt glyph (hollow + strike when off); the word can hide in narrow project cards. */}
            <svg className="boring-lane-crunch-glyph" viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" focusable="false">
              <path d="M6 .5 2 5.6h2.4L3.8 9.5 8 4.2H5.6z" fill={effOn ? "currentColor" : "none"} stroke="currentColor" strokeWidth="0.9" strokeLinejoin="round" />
              {!effOn && <path d="M1 9 9 1" stroke="currentColor" strokeWidth="1" strokeLinecap="round" />}
            </svg>
            <span className="boring-lane-crunch-word" aria-hidden="true">{effOn ? "On" : "Off"}</span>
          </>
        ) : full}
      </span>
    );
  };
  /** A project-header station exposes its state and opens its conversation. */
  const deskTile = (v: TeamView, testid: string, key: string, role: BustRole, label: string, short: string, status: string, needsYou: number, err: boolean, age: string, onClick: () => void, mark?: ReactNode) => {
    const state = err ? "err" : needsYou > 0 ? "attn" : status === "running" ? "run" : "idle";
    // m1: keep the tile caption short so the age survives the 3-col grid at 1920 ("idle 12m", not "idle · 12m ago").
    const shortAge = age === "just now" ? "now" : age.replace(/ ago$/, "");
    // Keep the running caption compact on narrow project cards.
    const caption = err ? "error" : needsYou > 0 ? "needs you" : status === "running" ? "working" : status === "none" ? "no agent" : `idle${age ? ` ${shortAge}` : ""}`;
    return (
      <button key={testid} type="button" className={`boring-mate ${state}${isOn(v, key) ? " on" : ""}`} data-testid={testid} onClick={onClick} title={label} aria-current={isOn(v, key) ? "true" : undefined} aria-label={`${short} ${caption}${needsYou > 0 ? ` (${needsYou})` : ""}`}>
        <span className="boring-mate-av" aria-hidden="true"><img className="boring-bust-img" src={bustUrl(role, theme)} alt="" width={48} height={48} /></span>
        <span className="boring-row-label boring-mate-name">{short}</span>
        <span className="boring-mate-cap">{caption}</span>
        {mark}
        {badge(needsYou, err)}
      </button>
    );
  };
  /** B13c: Overlord + RiffBot + Bugs as a 3-tile mascot grid in the always-visible Desk card, separate from the feature lanes. */
  const folderOp = async (op: FolderOp) => {
    if (wakingRef.current) return false;
    const teamId = view?.team.id ?? "";
    const teamName = view?.team.name ?? "the project";
    wakingRef.current = true;
    setWaking(true);
    if (skinOn) setWakeError(null);
    try {
      const r = await patchTeamsFolder(op);
      if (skinOn) setWakeError(r.ok ? null : { teamId, text: `Could not wake ${teamName}: ${r.error ?? "unknown error"}` });
      else if (!r.ok) window.alert(`Folder change failed: ${r.error ?? "unknown error"}`);
      return r.ok;
    } finally {
      wakingRef.current = false;
      setWaking(false);
    }
  };
  const bugsPin = core.bugs.pin;
  const openBugsMenu = view && bugsPin ? (event: MouseEvent<HTMLElement>) =>
    openContextMenu(event, laneCtxItems(view, bugsPin, { displayName: core.bugs.label })) : undefined;
  const decisionScope = useDecisionScope(allViews, folders, shownDecisionProject);
  const decisionRefreshError = useDecisionRefreshError();
  const attentionRows = needsYouRows(awakeViews, now);
  const withoutDecisionAskers = (decisions: DecisionItem[]) => {
    const askersByProject = new Map<string, Set<string>>();
    for (const decision of decisions) {
      const asker = decision.asker?.id ?? decision.askerId;
      if (!asker) continue;
      const project = decision.squad.toLowerCase();
      const askers = askersByProject.get(project) ?? new Set<string>();
      askers.add(asker);
      askersByProject.set(project, askers);
    }
    // A visible decision already represents its asker's Needs-you label.
    return attentionRows.filter(({ item, teamId }) =>
      item.kind !== "label" || !askersByProject.get(teamId.toLowerCase())?.has(item.agent.id));
  };
  const portfolioAttention = withoutDecisionAskers(decisionScope.portfolioItems);
  const pendingAttention = portfolioAttention.filter(({ item }) => isCountedAttention(item));
  const decisionsKnown = useDecisionKnown();
  const allOpenDecisions = useOpenDecisions();
  const serverChatAsks = useOpenChatAsks();
  const chatAsksAuthoritative = useChatAsksAuthoritative();
  const chatAsksOk = useChatAsksOk();
  const chatAsksUnreadable = useChatAsksUnreadable();
  const rememberedChatAsks = useRememberedChatAsks();
  const dismissedRev = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  useTeams();
  const teamsAuthoritative = hasServerTeamsSnapshot() && !isExampleTeams();
  const allTeamIdsKey = allViews.map((v) => v.team.id).join("|");
  const allTeamIds = useMemo(() => (allTeamIdsKey ? allTeamIdsKey.split("|") : []), [allTeamIdsKey]);
  usePendingProposalsPoll(allTeamIds, !shellV2 && owner && !readOnly && teamsAuthoritative);
  const logsByTeam = useTeamLogs(allTeamIds, { enabled: !shellV2 && allTeamIds.length > 0, demoFallback: DEMO ? demoLog : undefined });
  const closedMirrorRefsByProject = useClosedMirrorRefs(decisionsKnown, allOpenDecisions, logsByTeam);
  const publishedAttention = usePublishedAttention();
  const proposalCounts = useProposalCounts();
  const proposalStatus = useProposalStatus(allTeamIds);
  const proposalLoadingActive = useProposalLoadingActive(allTeamIds);
  const proposalUnreadyKey = useProposalUnreadyKey(allTeamIds);
  const localChatOffersByProject = useMemo(
    () => buildLocalChatOffersByProject(serverChatAsks, rememberedChatAsks, allViews, closedMirrorRefsByProject),
    [serverChatAsks, rememberedChatAsks, allViews, closedMirrorRefsByProject, dismissedRev],
  );
  const localDecideCounts = computeDecideCounts({
    decisions: allOpenDecisions,
    views: allViews,
    folders,
    chatOffersByProject: localChatOffersByProject,
    proposalCounts,
    decisionsKnown: decisionsKnown && (!chatAsksAuthoritative || chatAsksOk),
    unreadableCount: chatAsksAuthoritative ? chatAsksUnreadable : 0,
  });
  const localProposalLoading = allTeamIds.length > 0 && proposalStatus === "loading" && proposalLoadingActive;
  const localProposalUnknown = allTeamIds.length > 0 && proposalStatus === "loading" && !proposalLoadingActive;
  const localProposalIncomplete = proposalStatus === "error"
    || proposalStatus === "incomplete"
    || localProposalLoading
    || localProposalUnknown;
  const localIncompleteProjects = useMemo(
    () => buildIncompleteProjectSet(proposalStatus, allTeamIds, proposalUnreadyKey),
    [proposalStatus, allTeamIds, proposalUnreadyKey],
  );
  const decideCount = shellV2 ? decideBadgeCount(publishedAttention, shellProject?.id ?? null, localDecideCounts.total) : localDecideCounts.total;
  const decideUnreadable = shellV2 && publishedAttention ? (publishedAttention.unreadable ?? 0) : localDecideCounts.unreadableCount;
  const decideIncomplete = shellV2 && publishedAttention ? Boolean(publishedAttention.incomplete) : localProposalIncomplete;
  const decideIncompleteProjects = shellV2 && publishedAttention ? publishedAttention.incompleteProjects : localIncompleteProjects;
  const decideCountsByProject = publishedAttention?.counts ?? localDecideCounts.byProject;
  // B13b: the living sky reacts to Squad state; an asleep project is always idle.
  // Shell v2 (U3): a frame over the same state. Flipping it only changes what is drawn around the workspace.
  const shellLaneId = mode === "chat" && sel.laneId && !sel.laneId.startsWith("_") ? sel.laneId : null;
  const controllerTeam = selView?.team.id !== UNASSIGNED.id ? selView?.team : undefined;
  const projectFlip = ownerCanFlip && controllerTeam
    ? <DeskControllerFlip key={`controller:${controllerTeam.id}`} team={controllerTeam} showLegacyRevert={!shellV2} onFlipped={next => {
        if (next === "one-chat") {
          const targetView = allViews.find(v => v.team.id === controllerTeam.id) ?? selView;
          if (targetView) openProjectSingleChat(targetView, targetView.team.id !== activeTeamId);
        }
      }} />
    : null;
  const shellLaneName = (projectId: string, laneId: string) => {
    if (laneId === "_desk") return "Desk";
    if (laneId === "_bugs") return "Bugs";
    const v = allViews.find(item => item.team.id.toLowerCase() === projectId.toLowerCase());
    const lane = v?.team.lanes?.find(item => item.id === laneId);
    return lane?.name || laneId;
  };
  // Keep the cockpit shell mounted when Project overview opens (idea-3567), so the right rail and open station only hide instead of unmounting.
  const inCockpitProject = shellV2 && !!shellProject && !opening && mode === "project" && shellProject.id !== UNASSIGNED.id;
  const overviewOpen = inCockpitProject && (projectOverview || overviewTab !== "overview");
  const cockpit = inCockpitProject;
  // A card picked on the Timeline board is the selected card (the removed Promise track column used to set it, idea-3140).
  // An explicit empty string or null clears the selection so Hold card never stays aimed at a previously picked card.
  useEffect(() => {
    const onCard = (e: Event) => {
      const detail = (e as CustomEvent<{ workId?: unknown; title?: unknown }>).detail;
      if (!detail || !("workId" in detail)) return;
      const workId = detail.workId;
      const title = typeof detail.title === "string" && detail.title.trim() ? detail.title.trim() : null;
      if (typeof workId === "string" && workId.trim()) {
        setShellCardId(workId);
        setShellCardTitle(title ? { workId, title } : null);
      } else if (typeof workId === "string" || workId === null) {
        setShellCardId(null);
        setShellCardTitle(null);
      }
    };
    window.addEventListener(SHELL_SELECT_CARD_EVENT, onCard);
    return () => window.removeEventListener(SHELL_SELECT_CARD_EVENT, onCard);
  }, []);
  const selectedWork = resolveSelectedWork(schedulerFeed.status, shellProject?.id ?? null, shellCardId, cockpit);
  const selectedCard = selectedWork?.workId ?? null;
  useEffect(() => {
    if (cockpit && selectedWork && shellCardId !== selectedWork.workId) {
      setShellCardId(current => current === shellCardId ? selectedWork.workId : current);
    }
  }, [cockpit, selectedWork, shellCardId]);
  const shellProjectLabel = (projectId: string) =>
    allViews.find(item => item.team.id.toLowerCase() === projectId.toLowerCase())?.team.name || projectId;
  const openShellLane = (projectId: string, laneId: string) => {
    const projectView = allViews.find(item => item.team.id.toLowerCase() === projectId.toLowerCase());
    if (!projectView) return;
    if (projectView.team.controller === "one-chat") {
      openProjectSingleChat(projectView, projectView.team.id !== activeTeamId);
      return;
    }
    openHomeLane(projectView, laneId, boringSidebarModel(projectView, now));
  };

  const workspace = shellV2 && workspaceFits && !opening && mode !== "usage" && !returnView;
  const inboxRows = shownDecisionProject ? withoutDecisionAskers(decisionScope.visibleItems) : portfolioAttention;
  const decideAttentionRows = needsYouRows(allViews, now);
  const decideAskersByProject = new Map<string, Set<string>>();
  for (const decision of allOpenDecisions) {
    const asker = decision.asker?.id ?? decision.askerId;
    if (!asker) continue;
    const project = decision.squad.toLowerCase();
    const askers = decideAskersByProject.get(project) ?? new Set<string>();
    askers.add(asker);
    decideAskersByProject.set(project, askers);
  }
  const decidePortfolioAttention = decideAttentionRows.filter(({ item, teamId }) =>
    item.kind !== "label" || !decideAskersByProject.get(teamId.toLowerCase())?.has(item.agent.id));
  const waitingInChat = decidePortfolioAttention.filter(({ item, chatDecisionId }) => isCountedAttention(item) && !chatDecisionId && item.kind !== "error");
  const stoppedAgents = decideAttentionRows.filter(({ item }) => item.kind === "error");
  const openOneDecide = (projectId: string | null = null, focusHeading = true) => {
    setDecisionProject(projectId);
    exitOverviewInPlace(true);
    setMode("decisions");
    if (shellV2 && owner) schedulerFeed.refresh();
    if (focusHeading) requestDecideHeadingFocus();
    window.dispatchEvent?.(new Event(SHOW_DECIDE_EVENT));
  };
  useEffect(() => {
    const onOpenDecide = () => {
      consumePendingDecideOpen();
      openOneDecide(null, false);
    };
    if (consumePendingDecideOpen()) openOneDecide(null, false);
    window.addEventListener(OPEN_DECIDE_EVENT, onOpenDecide);
    return () => window.removeEventListener(OPEN_DECIDE_EVENT, onOpenDecide);
  }, []);
  const blockedViews = shellV2 && owner
    ? allViews.filter(v => decisionScope.visibleIds.has(v.team.id.toLowerCase()))
    : [];
  const blockedWork = blockedViews.flatMap(v => blockedWorkNeeds(v.team.id, schedulerFeed.status, v));
  const blockedWorkUnknown = shellV2 && owner && blockedViews.length > 0 && (!schedulerFeed.status || schedulerFeed.error);
  const heldWork = shellV2 && owner
    ? allViews.flatMap(v => heldWorkNeeds(v.team.id, schedulerFeed.status, v))
    : [];
  const heldWorkUnknown = shellV2 && owner && allViews.length > 0 && (!schedulerFeed.status || schedulerFeed.error);
  const [doneLogRev, setDoneLogRev] = useState(0);
  const decideHeadingRef = useRef<HTMLHeadingElement>(null);
  const [decideRampTitle, setDecideRampTitle] = useState<string | null>(null);
  const decideMockFrame = useMemo(
    () => ({ Subbar: StationSubbar, onTitle: setDecideRampTitle, headingRef: decideHeadingRef }),
    [],
  );
  const decisionDeskInner = (
      <BoringDecisionDesk views={allViews} folders={folders} scope={decisionScope} key={decisionProject ?? ""}
        mockFrame={mockSingleBar ? decideMockFrame : undefined}
        doneSlot={<BoringInbox views={awakeViews} rows={inboxRows} now={now} onOpen={openNeedsYou} refreshKey={doneLogRev} showEveryRow doneOnly />}
        onLogChanged={() => setDoneLogRev((n) => n + 1)}
        waitingInChat={waitingInChat}
        stoppedAgents={stoppedAgents}
        heldWork={heldWork}
        heldWorkUnknown={heldWorkUnknown}
        renderHeldResume={shellV2 && owner && ownerCanEdit ? (need) => (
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
        blockedWork={blockedWork}
        blockedWorkUnknown={blockedWorkUnknown}
        onOpenLane={(laneId, projectId) => {
          const targetProject = projectId ?? blockedViews[0]?.team.id;
          if (targetProject) openShellLane(targetProject, laneId);
        }}
        onOpenFeature={(featureKey, projectId) => {
          openProjectOverview(projectId);
          openAgent(featureTabId(featureKey));
        }}
        onOpenNeedsRow={openNeedsYou}
        inWorkspace={workspace} now={now} onOpenAgent={openAgentIn} onOpenProject={id => { onSelectSquad(id); setMode("project"); }} />
  );
  const decisionDesk = (
    <div className="boring-dashboard-wrap boring-decision-wrap" data-testid="boring-decisions-view">
      {mockSingleBar ? (
        <MockWindowFrame
          title={decideRampTitle ?? "Decide"}
          testId="decide-mock-win"
          className="bdd-mock-frame"
          heading
          headingTestId="one-decide-count"
          headingTabIndex={-1}
          headingRef={decideHeadingRef}
        >
          {decisionDeskInner}
        </MockWindowFrame>
      ) : decisionDeskInner}
    </div>
  );
  const wrapWorkspace = (content: ReactNode) => (
    <DecisionDesk.DecisionDeskWorkspace active={workspace} deskPage={mode === "decisions"}
      attention={!opening && mode === "decisions" ? decisionDesk : null}
      centerTitle={homeView ? "Home" : mode === "project" ? "Project" : "Chat"}>
      {content}
    </DecisionDesk.DecisionDeskWorkspace>
  );
  const asleepBar = view && activeAsleep && !homeView && (
    <div className="boring-asleep-bar" data-testid="boring-asleep-bar" role="status">
      <span>Asleep · Automated wake-ups paused</span>
      <button type="button" className="boring-asleep-wake" data-testid="boring-asleep-wake-btn" disabled={waking} title={`Move ${view.team.name} out of ${view.team.folder ?? "its folder"} to Active (other projects in ${view.team.folder ?? "it"} stay asleep)`} onClick={() => { const prev = view.team.folder; void folderOp({ op: "setTeamFolder", teamId: view.team.id, folder: null }).then((ok) => { if (ok) setLastFolder(view.team.id, prev ?? null); }); }}>Wake project</button>
      {wakeError?.teamId === view.team.id && <span role="alert">{wakeError.text}</span>}
    </div>
  );
  // App provides its health banners as siblings in a fragment.
  const bannerItems = Children.toArray(isValidElement<{ children: ReactNode }>(banners) && banners.type === Fragment
    ? banners.props.children : banners);
  const missingProjectNotice = missingProject && view ? (
    <div className="shell-v2-missing-notice" role="status" data-testid="project-missing-notice">
      <span>{`Couldn't find the project "${missingProject}". Showing ${view.team.name || view.team.id} instead.`}</span>
      {onDismissMissingProject && <button type="button" className="mock-t" onClick={onDismissMissingProject}>Dismiss</button>}
    </div>
  ) : null;
  const exposure = bannerItems.find(banner => isValidElement<{ className?: string }>(banner)
    && banner.props.className === "exposed-network-banner");
  const squadState: "idle" | "busy" = view && !activeAsleep && (view.running ?? 0) > 0 ? "busy" : "idle";
  // data-rail-wide: Shell v2 lane/worker pages put the rail beside the page from 1091px (22% wide); Classic and phone keep the stacked rail.
  const laneRowView = (view: TeamView, lane: BoringConversation, row: LaneTableRow) => {
    const { laneId, pin } = lane;
    const open = () => openLane(view, lane);
    const apply = () => applyFromConversation(view.team.id, laneId, lane.name, liveBuddyId(pin) ?? pin.lead?.agent.id);
    const canApply = ownerCanEdit && view.team.id !== UNASSIGNED.id;
    const openLaneMenu = (event: MouseEvent<HTMLElement>) => {
      openContextMenu(event, [
        ...laneCtxItems(view, pin, {
          displayName: lane.name,
          onRemove: () => setRemovingPin({
            pin,
            name: lane.name,
            returnTo: captureFocusReturn(typeof document === "undefined" ? null : document.activeElement),
          }),
        }),
        ...(canApply ? [{ label: "Apply to Promise", run: apply }] : []),
      ]);
    };
    return (
      <article key={laneId} className={`boring-project-lane${lane.needsYou ? " attn" : ""}`} data-testid={`boring-lane-row-${laneId}`}>
        <div className="boring-project-lane-head" onContextMenu={openLaneMenu}>
          <button type="button" className="boring-lane-cell" onClick={open}>
            <span className={`boring-dot ${glyphCls(lane.running ? "running" : "idle", lane.err ? "error" : lane.needsYou ? "needs-you" : null)}`} />
            <span className="boring-lane-name" title={lane.topicLabel}>{lane.name}</span>
            {lane.code && <code className="boring-lane-code">{lane.code}</code>}
            {crunchMark(view, laneId, `ov-${laneId}`, pin.lane, true)}
            {lane.needsYou > 0 && <span className="badge boring-badge">Needs you · {lane.needsYou}</span>}
          </button>
          <button type="button" className="boring-row-menu-btn" aria-haspopup="menu"
            aria-label={`${lane.name} project lane actions`}
            data-testid={`boring-lane-menu-${laneId}`} onClick={openLaneMenu}>
            ⋯
          </button>
        </div>
        <div className="boring-project-lane-roles">
          {(["lead", "brainstorm"] as const).map(role => {
            const member = pin[role];
            const status = isLive(member) ? member.agent.status : "none";
            const tone = member?.attention?.tone;
            return (
              <button key={role} type="button" className="boring-lane-cell" data-testid={`boring-project-${role}-${laneId}`}
                onClick={() => pickRoleIn(view, pin, laneId, role)}>
                <span className={`boring-dot ${glyphCls(status, tone)}`} />
                <span>{role === "lead" ? "Lead" : "Brainstorm"}</span>
                <span className="boring-lane-stat">{status === "none" ? "No agent" : status}</span>
              </button>
            );
          })}
        </div>
        {pin.workers.length > 0 && workerList(view, pin, laneId, pin.workers,
          `boring-project-workers-${laneId}`, `boring-project-workers-fold-${laneId}`, false, open, "boring-project-worker")}
        {row.lastEvent && <p className="boring-lane-event">{row.lastEvent}</p>}
      </article>
    );
  };
  // Chat's switches: a row of its own in Classic and Shell v2; inside the chat window's title bar in the new look.
  const topbarItems = (
    <>
      <div className="boring-topbar-lead">
        {!mockSingleBar && view && mode !== "decisions" && mode !== "usage" && mode !== "return" && mode !== "home" && <ProjectTabs projectId={view.team.id} name={view.team.name} active="code" storybookPresent={storybookPresent} />}
        {view && (mode === "chat" || mode === "project") && (
          <DirectionChip project={view.team.name} direction={view.team.direction} onOpenOverview={mode === "chat" ? () => openEarlierWork("overview") : undefined} />
        )}
        {!shellV2 && view && mode === "chat" && projectOneChat && (
          <>
            {sel.laneId && sel.laneId !== "_overlord" && (
              <button type="button" className="boring-switch-pill" data-testid="boring-back-to-chat-btn"
                onClick={() => openProjectSingleChat(view, false)}>
                Back to chat
              </button>
            )}
            <button type="button" className="boring-switch-pill" data-testid="boring-earlier-work-btn"
              onClick={() => openEarlierWork("overview")}>
              Earlier work
            </button>
            <button type="button" className="boring-switch-pill" data-testid="boring-inbox-btn"
              onClick={() => openEarlierWork("inbox")}>
              {inboxCount > 0 ? `Inbox (${inboxCount})` : "Inbox"}
            </button>
          </>
        )}
      </div>
      {mode === "chat" && inLane && !projectOneChat && (
        <div className="boring-topbar-switcher">
          <button type="button" className={`boring-switch-pill ${!onWorker && topRole === "brainstorm" ? "on" : ""}`} data-testid="boring-top-brainstorm" onClick={() => currentPin && selectedLaneId && pickRole(currentPin, selectedLaneId, "brainstorm")}>
            <span className={`boring-dot ${currentPin?.brainstorm?.agent.status ?? "none"} ${glyphCls(currentPin?.brainstorm?.agent.status, currentPin?.brainstorm?.attention?.tone)}`} />
            <span className="boring-tab-label">Brainstorm</span>
          </button>
          <button type="button" className={`boring-switch-pill ${!onWorker && topRole === "lead" ? "on" : ""}`} data-testid="boring-top-lead" onClick={() => currentPin && selectedLaneId && pickRole(currentPin, selectedLaneId, "lead")}>
            <span className={`boring-dot ${leadStatus} ${glyphCls(leadStatus, currentPin?.lead?.attention?.tone)}`} />
            <span className="boring-tab-label">Lead<span className="boring-topbar-lead-status"> · {leadStatus}</span></span>
          </button>
          <button type="button" className="boring-checkin-btn" data-testid="boring-checkin-btn" disabled={!currentPin?.lead} onClick={() => currentPin && void runCheckin(currentPin, { open: openAgent, send: sendMessage })}>
            Check in
          </button>
        </div>
      )}
      <div className="boring-topbar-actions">
        {!shellV2 && mode === "chat" && projectFlip}
        {!mockSingleBar && (
          <>
            <button type="button" className="boring-switch-pill" data-testid="boring-global-search-btn" title="Search all chats" aria-label="Search chats" onClick={() => openOverlay("search")}>
              <UtilityIcon kind="search-chats" className="boring-action-icon" /><span className="boring-action-label">Search chats</span>
            </button>
            <button type="button" className="boring-switch-pill" data-testid="boring-shortcuts-btn" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick={() => openOverlay("shortcuts")}>
              <span className="boring-action-label">Shortcuts</span> <kbd className="boring-kbd">?</kbd>
            </button>
          </>
        )}
        {mode === "chat" && (agent || panes.split) && (
          dormantSlot && panes.split ? (
            <button type="button" className="boring-switch-pill" data-testid="boring-split-toggle" aria-pressed={false} title="Return to your parked split panes" onClick={() => {
              const backId = (panes.activePane === "left" ? panes.leftActiveId : panes.rightActiveId) ?? panes.leftActiveId ?? panes.rightActiveId;
              if (backId) { const v = allViews.find((x) => boringSelectionForAgent(x, backId)); if (v) return openAgentIn(v, backId); }
              setSelectedLaneId(null);
            }}>
              <span className="boring-split-text"><UtilityIcon kind="split" /><span className="boring-split-space">{" "}</span><span className="boring-action-label">Back to split</span></span>
            </button>
          ) : (
            <button type="button" className={`boring-switch-pill ${panes.split ? "on" : ""}`} data-testid="boring-split-toggle" aria-label={panes.split ? "Unsplit" : "Split"} aria-pressed={panes.split} title="Split the chat into two panes (Shift+click an agent to open it on the right)" onClick={() => { if (!panes.split && !panes.leftActiveId && agent) openAgent(agent.id); if (panes.split) collapseSplit("active"); else toggleSplit(); }}>
              <span className="boring-split-text"><UtilityIcon kind="split" /><span className="boring-split-space">{" "}</span><span className="boring-action-label">{panes.split ? "Unsplit" : "Split"}</span></span>
            </button>
          )
        )}
        {mode === "chat" && agent && (
          <button type="button" className={`boring-switch-pill ${detailsOpen ? "on" : ""}`} data-testid="boring-details-toggle" aria-label="Details" title="Details" aria-expanded={detailsOpen} onClick={() => setDetailsOpen((v) => !v)}>
            <span aria-hidden="true">{detailsOpen ? "▾" : "⋯"}</span><span className="boring-action-label">Details</span>
          </button>
        )}
        {/* Last, so it stays put when Split/Details appear with an open agent (UX R26 n1). */}
        {!mockSingleBar && view && <CrunchToggle key={view.team.id} teamId={view.team.id} variant="boring" showSquad={mode === "decisions" || mode === "usage"} />}
      </div>
    </>
  );
  const topbar = <header className="boring-topbar" data-testid="boring-topbar" data-home={homeView || undefined}>{topbarItems}</header>;
  const chatControls = <div className="shell-v2-chat-controls" data-testid="boring-topbar">{topbarItems}</div>;
  const mockPage = (title: string, className: string, content: ReactNode, actions?: ReactNode) => mockSingleBar
    ? <MockWindowFrame title={title} className={`page-mock-frame ${className}`} actions={actions}>{content}</MockWindowFrame>
    : content;
  // Move keyboard focus into the Project overview heading when it opens so focus never drops to <body> (idea-3560).
  useEffect(() => {
    if (!overviewRequest || !overviewOpen || typeof requestAnimationFrame !== "function") return;
    const raf = requestAnimationFrame(() => {
      const heading = overviewHeadingRef.current;
      if (heading?.isConnected) heading.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [overviewRequest, overviewOpen]);
  const restoreLostFocus = (preferOverview: boolean) => {
    if (typeof requestAnimationFrame !== "function" || typeof document === "undefined") return;
    const raf = requestAnimationFrame(() => {
      if (oneChatFocusPending()) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement && active.isConnected) return;
      if (preferOverview && overviewHeadingRef.current?.isConnected) {
        overviewHeadingRef.current.focus({ preventScroll: true });
        return;
      }
      const activeTab = [...document.querySelectorAll<HTMLButtonElement>('button[id^="station-tab-"][aria-pressed="true"]')]
        .find(el => el.getClientRects().length > 0);
      if (activeTab) {
        activeTab.focus({ preventScroll: true });
        return;
      }
      const navSummary = document.querySelector<HTMLElement>(".shell-v2-cockpit-menu > summary");
      if (navSummary && navSummary.getClientRects().length > 0) {
        navSummary.focus({ preventScroll: true });
        return;
      }
      mainRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  };
  // Restore keyboard focus when Back to Cockpit unmounts the overview and its close button (idea-3672).
  useEffect(() => {
    if (overviewOpen || !restoreFocusAfterOverviewCloseRef.current) return;
    restoreFocusAfterOverviewCloseRef.current = false;
    return restoreLostFocus(false);
  }, [overviewOpen]);
  // Restore keyboard focus if Back/Forward unmounts the focused element (idea-3672).
  useEffect(() => {
    if (!landedGen || landedGen === navFocusInitRef.current) return;
    navFocusInitRef.current = landedGen;
    if (mode === "decisions" || (mode === "chat" && pendingChatFocusRef.current)) return;
    return restoreLostFocus(overviewOpen);
  }, [landedGen, mode, overviewOpen]);
  const showProjectView = !opening && (overviewOpen || (!cockpit && (mode === "project" || ((mode === "return" || mode === "home") && !owner))));
  const overviewBody = showProjectView ? (
    <>
      <StationSubbar ownActions>
      <div className="boring-overview-bar">
        <div className="boring-overview-tabs" data-testid="boring-overview-tabs">
          <button type="button" className={`boring-switch-pill ${overviewTab === "overview" ? "on" : ""}`} data-testid="boring-tab-overview" onClick={() => setOverviewTab("overview")}>Overview</button>
          <button type="button" className={`boring-switch-pill ${overviewTab === "inbox" ? "on" : ""}`} data-testid="boring-tab-inbox" onClick={() => setOverviewTab("inbox")}>{`Idea Inbox (${inboxCount})`}</button>
          <button type="button" className={`boring-switch-pill ${overviewTab === "feed" ? "on" : ""}`} data-testid="boring-tab-feed" onClick={() => setOverviewTab("feed")}>{`Standup Feed (${feedCount})`}</button>
        </div>
        <div className="boring-overview-actions">
          {projectOneChat && view && (
            <button type="button" className="boring-switch-pill" data-testid="boring-back-to-chat-btn"
              onClick={() => openProjectSingleChat(view, false)}>
              Back to chat
            </button>
          )}
          {ownerCanFlip && view && view.team.id !== UNASSIGNED.id &&
            <DeskControllerFlip key={`controller:${view.team.id}`} team={view.team} showLegacyRevert={!shellV2} onFlipped={next => {
              if (next === "one-chat") {
                const targetView = allViews.find(v => v.team.id === view.team.id) ?? view;
                openProjectSingleChat(targetView, targetView.team.id !== activeTeamId);
              }
            }} />}
          {view && view.team.id !== UNASSIGNED.id && (
            <BoringDirectionMenu key={`direction:${view.team.id}`} squadId={view.team.id} direction={view.team.direction}
              ownerCanEdit={ownerCanEdit} onChange={next => saveTeamDirection(view.team.id, next)} team={view.team} />
          )}
          {!projectOneChat && <button type="button" className="boring-lane-add boring-overview-add" data-testid="boring-overview-new-lane-btn" onClick={onAddBuddy}>+ New lane</button>}
        </div>
      </div>
      </StationSubbar>
      {view && overviewTab === "overview" && (
        <>
          <section className="boring-project-desk" aria-labelledby="boring-project-desk-heading" data-testid="boring-project-trinity">
            <div className="boring-project-heading">
              <h2 id="boring-project-desk-heading">Desk</h2>
              <ContextChip key={view.team.id} teamId={view.team.id} />
            </div>
            <div className="boring-project-thinking" data-testid="boring-trinity-inert"><ThinkingSpacePill /></div>
            <div className="boring-project-trinity-grid">
              {(["overlord", "riffbot"] as const).map(role => {
                const card = core[role];
                const slot = role === "overlord" ? "_overlord" : "_riffbot";
                return (
                  <div className="boring-project-station" key={role}>
                    {deskTile(view, `boring-project-core-${role}`, role === "overlord" ? "desk:lead" : "desk:brainstorm",
                      role, card.label, card.short, card.status, card.needsYou, card.err, card.age,
                      () => pickCore(slot, card.agentId))}
                    {card.agentId && card.status !== "none" && ownerCanEdit && view.team.id !== UNASSIGNED.id && (
                      <button type="button" className="boring-project-apply" aria-haspopup="menu" aria-label={`${card.short} actions`}
                        onClick={event => openContextMenu(event, [{
                          label: "Apply to Promise",
                          run: () => applyFromConversation(view.team.id, hubPin?.lane.id ?? view.team.id, card.short, card.agentId,
                            [{ id: hubPin?.lane.id ?? view.team.id, name: "Desk" }, ...conversations.map(lane => ({ id: lane.laneId, name: lane.name }))]),
                        }])}>
                        ⋯
                      </button>
                    )}
                  </div>
                );
              })}
              <div className="boring-project-station" onContextMenu={openBugsMenu}>
                {deskTile(view, "boring-project-core-bugs", "lane:_bugs", "bugs", "Bugs", "Bugs",
                  core.bugs.leadRunning || core.bugs.pin?.running ? "running" : core.bugs.pin?.brainstorm?.agent.status ?? "none",
                  core.bugs.needsYou, core.bugs.err, core.bugs.age, () => pickBugs(),
                  core.bugs.pin && crunchMark(view, core.bugs.pin.lane.id, "_bugs", core.bugs.pin.lane, true))}
                {core.bugs.pin && core.bugs.pin.lead && (
                  <button type="button" className="boring-lane-cell" data-testid="boring-project-lead-_bugs"
                    onClick={() => pickRoleIn(view, core.bugs.pin!, "_bugs", "lead")}>Lead</button>
                )}
                {openBugsMenu && <button type="button" className="boring-row-menu-btn" aria-haspopup="menu"
                  aria-label="Bugs project lane actions" data-testid="boring-lane-menu-_bugs" onClick={openBugsMenu}>⋯</button>}
              </div>
            </div>
            {core.bugs.pin && core.bugs.pin.workers.length > 0 && workerList(view, core.bugs.pin, "_bugs", core.bugs.pin.workers,
              "boring-project-workers-_bugs", "boring-project-workers-fold-_bugs", false, () => pickBugs(), "boring-project-worker")}
            {hubPin && core.deskWorkers.length > 0 && (
              <div role="group" aria-label="Desk workers">
                {model.deskWorkersNeedsYou > 0 && (
                  <div className="boring-project-desk-attention" data-testid="boring-project-desk-attention">
                    Needs you {badge(model.deskWorkersNeedsYou, model.deskWorkersErr)}
                  </div>
                )}
                {workerList(view, hubPin, "_desk", core.deskWorkers,
                  "boring-project-desk-workers", "boring-project-desk-workers-fold", false,
                  () => pickCore("_overlord", core.overlord.agentId), "boring-project-worker")}
              </div>
            )}
          </section>
          {projectOneChat ? (
            <section className="boring-project-lane-strip" aria-labelledby="boring-earlier-work-heading" data-testid="boring-earlier-work">
              <h2 id="boring-earlier-work-heading">Earlier work</h2>
              {conversations.length === 0 && (!model.doneConversations || model.doneConversations.length === 0) ? (
                <p className="muted">No earlier work recorded for this project yet.</p>
              ) : (
                <div className="boring-earlier-work-list" data-testid="boring-earlier-work-list">
                  {[
                    ...conversations.map(lane => ({ lane, done: false })),
                    ...(model.doneConversations ?? []).map(lane => ({ lane, done: true })),
                  ].map(({ lane, done }) => {
                    const hasTranscript = Boolean(lane.brainstormId || lane.leadId || (lane.pin.workers?.length ?? 0) > 0);
                    const hasClassicOverride = lane.pin.lane.controller === "classic";
                    const statusText = done ? "Done" : lane.running ? "Active" : hasTranscript ? "Idle" : "No transcript";
                    return (
                      <button
                        key={lane.laneId}
                        type="button"
                        className="boring-earlier-work-row"
                        data-testid={`boring-earlier-lane-${lane.laneId}`}
                        disabled={!hasTranscript}
                        onClick={() => openLane(view, lane)}
                      >
                        <span className={`boring-dot ${glyphCls(lane.running ? "running" : "idle", lane.err ? "error" : lane.needsYou ? "needs-you" : null)}`} aria-hidden="true" />
                        <span className="boring-lane-name">{lane.name}</span>
                        {lane.code && <code className="boring-lane-code">{lane.code}</code>}
                        {hasClassicOverride && (
                          <span className="desk-override-badge" data-testid={`boring-earlier-override-${lane.laneId}`}>
                            Classic override
                          </span>
                        )}
                        <span className="boring-earlier-work-meta">
                          <span>{statusText}</span>
                          {lane.age && <span>{lane.age}</span>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          ) : (
            <section className="boring-project-lane-strip" aria-labelledby="boring-project-lanes-heading" data-testid="boring-lane-strip">
              <h2 id="boring-project-lanes-heading">Lanes</h2>
              {conversations.length === 0 && <p>No lanes yet</p>}
              {laneRows.flatMap(row => {
                const lane = conversations.find(item => item.laneId === row.laneId);
                return lane ? [laneRowView(view, lane, row)] : [];
              })}
              {doneLaneRows && doneLaneRows.length > 0 && (
                <div className="boring-done-lanes" data-testid="boring-done-lanes">
                  <button type="button" className="boring-idle-toggle boring-done-lanes-toggle" data-testid="boring-done-lanes-toggle"
                    aria-expanded={doneFoldOpen} aria-controls="boring-done-lanes-list" onClick={() => setDoneFoldOpen(o => !o)}>
                    <span className="boring-idle-chev" aria-hidden="true">{doneFoldOpen ? "▾" : "▸"}</span>Done ({doneLaneRows.length})
                  </button>
                  {doneFoldOpen && (
                    <div id="boring-done-lanes-list" className="boring-done-lanes-list" data-testid="boring-done-lanes-list">
                      {doneLaneRows.flatMap(row => {
                        const lane = model.doneConversations?.find(item => item.laneId === row.laneId);
                        return lane ? [laneRowView(view, lane, row)] : [];
                      })}
                    </div>
                  )}
                </div>
              )}
            </section>
          )}
        </>
      )}
      {overviewTab === "inbox" && view && <IdeaInbox team={view.team} view={view} onOpenLane={onOpenPin} />}
      {overviewTab === "feed" && view && <TeamFeed team={view.team} />}
    </>
  ) : null;
  const projectView = showProjectView ? (
    <div className="boring-dashboard-wrap" data-testid="boring-project-view">
      {overviewOpen && !mockSingleBar && (
        <div className="boring-project-heading">
          <h2 ref={overviewHeadingRef} tabIndex={-1} data-testid="boring-overview-title">Project overview</h2>
          <button type="button" className="boring-overview-back-cockpit" data-testid="boring-overview-back-cockpit"
            onClick={closeProjectOverview}>
            Back to Cockpit
          </button>
        </div>
      )}
      {mockSingleBar ? (
        <MockWindowFrame
          title={view ? `Project: ${view.team.name}` : "Project"}
          className="page-mock-frame project-mock-frame"
          heading={overviewOpen}
          headingTestId={overviewOpen ? "boring-overview-title" : undefined}
          headingTabIndex={overviewOpen ? -1 : undefined}
          headingRef={overviewOpen ? overviewHeadingRef : undefined}
          actions={overviewOpen ? (
            <button type="button" className="mock-t boring-overview-back-cockpit" data-testid="boring-overview-back-cockpit"
              onClick={closeProjectOverview}>
              Back to Cockpit
            </button>
          ) : undefined}
        >
          {overviewBody}
        </MockWindowFrame>
      ) : overviewBody}
    </div>
  ) : null;
  return (
    <div className="boring-app" data-testid="boring-app" data-squad-state={squadState} data-shell={shellV2 ? "v2" : undefined} data-rail-wide={shellV2 ? "1091" : undefined} data-cockpit={cockpit || undefined}>
      {removingPin && <RemoveTeamDialog pin={removingPin.pin} displayName={removingPin.name} noun="lane" returnTo={removingPin.returnTo} onClose={() => setRemovingPin(null)} />}
      {!cockpit && !mockSingleBar && <BoringStationBar selection={sel} crumbs={crumbs}
        projectCrumb={!opening && !!selView && (mode === "project" || mode === "chat" || mode === "usage")}
        projects={allViews.map(({ team }) => ({ id: team.id, name: team.name || team.id }))}
        attentionCount={decideCount} attentionUnreadable={decideUnreadable} attentionIncomplete={decideIncomplete} attentionError={pendingAttention.some(({ item }) => item.kind === "error")} decisionRefreshError={decisionRefreshError}
        onHome={owner ? () => setMode("home") : undefined}
        onTry={owner ? () => { setMode("home"); setTryRequest(true); } : undefined}
        onDecide={() => openOneDecide()}
        onConference={shellV2 ? () => openShellStation("conference") : onConference} onSearch={() => openOverlay("palette")}
        onLeave={ownerCanLeave ? trigger => openShellDialog("leave", trigger) : undefined}
        onReturn={owner ? trigger => openShellDialog("return", trigger) : undefined}
        onUsage={() => setMode("usage")} onSettings={onSettings}
        onProject={openProjectOverview}
        onLane={() => {
          if (currentConv && view) openLane(view, currentConv);
          else if (selectedLaneId === "_bugs") pickBugs();
        }}
        spend={shellV2 ? (owner ? (hasRecordedSpend(schedulerFeed.status, shellProject?.id ?? null) ? spendSummary(schedulerFeed.status, shellProject?.id ?? null) : undefined) : null) : undefined}
        onShellV2={shellV2 ? undefined : () => setShell("v2")} />}
      {shellV2 && <BoringShellV2 openAttention={openNeedsYou} onStartOverlord={ownerCanEdit ? onSpinUpOverlord : undefined} overlordBusy={overlordBusy} overlordError={overlordError} onDecide={() => openOneDecide()} project={shellProject} projectOneChat={selView?.team.controller === "one-chat"} projectViews={allViews} projectFolders={folders} laneId={shellLaneId} laneName={shellLaneId && shellProject ? shellLaneName(shellProject.id, shellLaneId) : null}
        onProject={openProjectOverview} onNewProject={ownerCanEdit ? onNewSquad : undefined} onSettings={onSettings} onSuccessor={onSuccessor}
        onHome={owner ? () => setMode("home") : undefined}
        onNeedsProject={mockSingleBar && mode === "home" && view ? () => openProjectOverview(view.team.id) : undefined}
        onStationOpen={mockSingleBar ? () => { if (mode === "home" || mode === "decisions" || mode === "return") setMode("project"); } : undefined}
        onSearch={() => openOverlay("palette")}
        onSearchChats={() => openOverlay("search")}
        onShortcuts={() => openOverlay("shortcuts")}
        crunchTeamId={view?.team.id ?? null}
        onLeave={ownerCanLeave ? trigger => openShellDialog("leave", trigger) : undefined}
        onReturn={owner ? trigger => openShellDialog("return", trigger) : undefined}
        exposure={cockpit || mockSingleBar ? exposure : undefined}
        notices={mockSingleBar ? <>{bannerItems.filter(banner => banner !== exposure)}{asleepBar}</> : undefined}
        laneLabel={shellLaneName}
        projectLabel={shellProjectLabel} owner={owner} controllerFlip={projectFlip} feed={schedulerFeed} workspace={workspace}
        selected={selectedCard} work={selectedWork}
        selectedTitle={!selectedWork ? null : (shellCardTitle?.workId === selectedWork.workId ? shellCardTitle.title : null)}
        decideMode={mode === "decisions"}
        setSelected={setShellCardId}
        cockpit={cockpit ? {
          mainRef, banners: <>{missingProjectNotice}{!mockSingleBar && bannerItems.filter(banner => banner !== exposure)}{!mockSingleBar && asleepBar}</>,
          exposure,
          overview: overviewOpen ? projectView : undefined,
          lanes: selView?.team.lanes?.map(lane => ({ id: lane.id, name: lane.name || lane.id })) ?? [],
          onOverview: requestProjectOverview,
          onInbox: () => openEarlierWork("inbox"),
          onExitOverview: exitOverviewForStation,
          navigation: <div onClick={event => {
              if ((event.target as HTMLElement).closest("button") && !event.defaultPrevented) {
                const details = event.currentTarget.closest("details");
                if (!details) return;
                if (details.contains(document.activeElement)) details.querySelector("summary")?.focus();
                details.open = false;
              }
            }}>
              {owner && <button type="button" onClick={() => setMode("home")}>Home</button>}
              <button type="button" onClick={() => openOverlay("palette")}>Search</button>
              <button type="button" className="shell-v2-cockpit-menu-settings" onClick={onSettings}>Settings</button>
              <button type="button" onClick={() => openOverlay("search")}>Search chats</button>
              {ownerCanLeave && <button type="button" onClick={event => openShellDialog("leave", event.currentTarget.closest("details")?.querySelector("summary") ?? event.currentTarget)}>Before you leave</button>}
              {owner && <button type="button" onClick={event => openShellDialog("return", event.currentTarget.closest("details")?.querySelector("summary") ?? event.currentTarget)}>While you were away</button>}
              <button type="button" onClick={() => projectOneChat ? openEarlierWork("overview") : requestProjectOverview()}>{projectOneChat ? "Earlier work" : "Project overview"}</button>
              {projectOneChat && <button type="button" data-testid="shell-v2-menu-inbox" onClick={() => openEarlierWork("inbox")}>Inbox</button>}
              {allViews.filter(({ team }) => team.id !== shellProject.id).map(({ team }) =>
                <button key={team.id} type="button" onClick={() => { setOverviewTab("overview", team.id); openProject(team.id); }}>{team.name || team.id}</button>)}
            </div>,
        } : undefined}
        overview={overviewOpen}
        overviewRequest={overviewRequest}
        navGen={navGen}
        onClassic={() => {
          setShellCardId(undefined);
          focusClassic.current = true;
          setShell("classic");
        }}
        onOldLook={() => {
          focusClassic.current = true;
          writeSkin(false);
        }} onOpenLane={openShellLane} />}
      {ownerCanLeave && shellDialog === "leave" && <BoringLeaveSheet onClose={closeShellDialog} />}
      {owner && shellDialog === "return" && (
        <dialog ref={returnDialog} className="boring-return-overlay" role="dialog" aria-modal="true"
          aria-labelledby="return-title" data-testid="boring-return-overlay"
          onCancel={event => { event.preventDefault(); closeShellDialog(); }}
          onClick={event => { if (event.target === event.currentTarget) closeShellDialog(); }}>
          <div className="boring-return-panel">
            <BoringReturnView key={ownerName} owner={ownerName} onClose={closeShellDialog}
              projectIds={allViews.map(item => item.team.id)}
              onOpenDecide={() => { closeShellDialog(); openOneDecide(); }}
              onOpenProject={id => { closeShellDialog(); openProject(id); }} />
          </div>
        </dialog>
      )}
      {!cockpit && <main ref={mainRef} tabIndex={-1} className="boring-main" data-testid="boring-main">
        <div className="boring-sky" data-testid="boring-sky" aria-hidden="true">
          <i className="boring-sky-dusk" />
          <i className="boring-sky-glow" />
          <i className="boring-sky-grain" />
        </div>
        {!mockSingleBar && banners}
        {!mockSingleBar && topbar}
        {!mockSingleBar && asleepBar}
        {opening && (
          <div className="boring-opening" data-testid="boring-opening" role="status">{skinOn ? "Opening…" : "Opening agent…"}</div>
        )}
        {wrapWorkspace(<>
        {!opening && homeView && (() => {
          const homeEl = (
            <BoringHome schedulerFeed={schedulerFeed} inWorkspace={workspace} decisions={decisionScope.portfolioItems} decideCount={decideCount} decideUnreadable={decideUnreadable} decideIncomplete={decideIncomplete} incompleteProjects={decideIncompleteProjects} decideCountsByProject={decideCountsByProject} attention={pendingAttention} onOpenAttentionRow={openNeedsYou} key={ownerName} owner={ownerName} views={allViews} folders={folders} now={now}
              onNewProject={ownerCanEdit ? onNewSquad : undefined} projectModel={boringSidebarModel} onOpenLane={openHomeLane}
              onOpenAttention={() => openOneDecide()}
              onOpenMain={v => pickCore("_riffbot", boringSidebarModel(v, now).core.riffbot.agentId, v.team.id)}
              renderDirection={team => <DirectionChip project={team.name} direction={team.direction} />}
              onOpenDecide={() => openOneDecide()}
              onOpenProject={openProjectOverview} />
          );
          return (
            <div className="boring-dashboard-wrap">
              {mockSingleBar ? (
                <MockWindowFrame title="Home: all projects" testId="boring-home-view" className="home-mock-frame" heading>
                  {homeEl}
                </MockWindowFrame>
              ) : homeEl}
            </div>
          );
        })()}
        {!opening && returnView && (
          <div className="boring-dashboard-wrap">
            {mockPage("While you were away", "return-mock-frame", <BoringReturnView key={ownerName} owner={ownerName} titleId="return-mode-title" projectIds={allViews.map(item => item.team.id)}
              onOpenDecide={(id) => openOneDecide(id)} onOpenProject={openProject} />)}
          </div>
        )}
        {!opening && mode === "usage" && (
          <div className="boring-dashboard-wrap boring-usage-wrap" data-testid="boring-usage-view">
            {mockPage("Usage", "usage-mock-frame", <UsageDashboard project={shellProject?.id ?? ""} perfection={{ pin: perfectionPin(views), onOpen: (p) => { setMode("chat"); setSelectedLaneId(p.lane.id); return onOpenPin(p); } }} />)}
          </div>
        )}
        {!opening && (mode === "project" || ((mode === "return" || mode === "home") && !owner)) && projectView}
        {!opening && mode === "chat" && (
          <div className={`boring-chat-column${detailsOpen ? " boring-details-open" : ""}`} data-testid="boring-chat-column">
            {mockPage(`Chat: ${laneLabel ?? view?.team.name ?? "agent"}`, "chat-mock-frame", panes.split && !dormantSlot ? splitPanes : agent ? <AgentDrawer key={agent.id} agent={agent} onClose={() => setMode("project")} onSuccessor={(profileName, draft) => onSuccessor(agent.id, profileName, draft)} active pinDecisions /> : panelPin ? (
              // idea-468: a lane (or the Desk) with only workers has no agent to host the drawer, but its Workers fold must still open the panel.
              // The panel matches workers/feed by the REAL lane id (Bugs and the hub use sentinel selection ids), hence panelPin.lane.id.
              <div data-testid="boring-lane-no-agent" style={{ flex: "1 1 0", minHeight: 0, display: "flex", flexDirection: "column" }}><div className="boring-agent-header" data-testid="boring-lane-no-agent-head"><span><strong>{laneLabel ?? "Lane"}</strong><span className="muted"> · {emptyKind === "overlord" || emptyKind === "riffbot" ? (runnerUp ? "no Overlord or RiffBot running" : "status unknown") : currentPin && isLive(currentPin.lead) ? `Lead ${!runnerUp ? "status unknown" : leadStatus === "running" ? "working" : "idle"} · no Brainstorm` : currentPin && isLive(currentPin.brainstorm) ? (runnerUp ? "Brainstorm ready · no Lead" : "Brainstorm · no Lead") : runnerUp ? "no Lead or Brainstorm running" : "status unknown"}</span></span></div><div className="drawer-shell"><div style={{ flex: "1 1 0", minWidth: 0, display: "flex" }}>{emptyCard()}</div><TimelineErrorBoundary fallbackLabel="context panel"><BoringContextPanel key={panelPin.lane.id} entries={[]} teamId={activeTeamId} laneId={panelPin.lane.id} noAgentAction={noAgentAction()} /></TimelineErrorBoundary></div></div>
            ) : emptyCard(), chatControls)}
          </div>
        )}
        </>)}
        {/* idea-3424: answer notices with no answer surface mounted, in flow at the bottom of the centre column (classic and v2) */}
        <DecisionDesk.AnswerNoticeDock />
      </main>}
      {children}
    </div>
  );
}
