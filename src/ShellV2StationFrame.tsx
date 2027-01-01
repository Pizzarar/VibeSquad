import { createContext, type ReactNode, type Ref, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { UnknownNote, useRunnerLink, useStationSchedulerFresh } from "./WorkingSignal";
import { DEMO } from "./demoFlag";
import { getDraft } from "./drafts";
import { foldTarget, useFoldReady } from "./oneChatFoldReady";
import { oneChatFoldOn, setOneChatRecipient } from "./oneChatPrefill";
import { openOneChat } from "./openOneChat";
import { oneChatOnScreen } from "./paletteOneChat";
import { isLive, pinsForSquad } from "./pins";
import { getPaseoState, sendMessage } from "./paseo";
import { focusOneChat, prefillOverlordChat } from "./prefillOverlordChat";
import { useSkin } from "./useSkin";
import { MascotBadge } from "./ShellV2Weird";
import { mascotRoleFor } from "./shellV2WeirdAssets";
import { skyZonesFor } from "./skyZonesLogic";
import type { StationTab } from "./stations/catalog";
import { StationConceptCard } from "./stations/StationConceptCard";
import { useStationProject } from "./stations/project";
import type { StationDescriptor } from "./stations/types";
import { getDeviceRole, getLocalReadOnly, useLocalReadOnly } from "./userName";

const pending = new Set<string>();

type StationFrameApi = {
  subbarSlot: HTMLDivElement | null;
  setTitle: (id: symbol, text: string | null) => void;
  registerSubbar: (ownActions: boolean) => () => void;
};

const StationFrameContext = createContext<StationFrameApi | null>(null);

/** True when rendered inside ShellV2StationFrame with the shared final-mock window chrome active. */
export function useStationMockFrame(): boolean {
  return useContext(StationFrameContext) !== null;
}

/** Override the shared final-mock window title bar text while mounted (restores default on unmount or null). */
export function useStationFrameTitle(title: string | null | undefined): void {
  const frame = useContext(StationFrameContext);
  const idRef = useRef<symbol | null>(null);
  if (idRef.current === null) idRef.current = Symbol("station-title");
  useLayoutEffect(() => {
    if (!frame) return;
    const id = idRef.current!;
    frame.setTitle(id, title ?? null);
    return () => { frame.setTitle(id, null); };
  }, [frame, title]);
}

/** Portal a station's single toolbar row into the shared 34px .shell-v2-station-subbar under final-mock.
 *  Pass ownActions when the toolbar already renders its own Pin a hit / Ask Overlord controls (e.g. Conference).
 *  When rendered outside the shared mock frame (skin off, standalone route, or unit test), renders children inline. */
export function StationSubbar({ children, ownActions = false }: { children: ReactNode; ownActions?: boolean }) {
  const frame = useContext(StationFrameContext);
  useLayoutEffect(() => {
    if (!frame) return;
    return frame.registerSubbar(ownActions);
  }, [frame, ownActions]);
  if (!frame) return <>{children}</>;
  if (!frame.subbarSlot) return null;
  return createPortal(children, frame.subbarSlot);
}
const LANE_ASK = "Review this part of the station and build the fix on your lean; ask the owner only at a hard gate (money, public/outward, irreversible).";
function useStationFrameState() {
  const [titleOverrides, setTitleOverrides] = useState<{ id: symbol; text: string }[]>([]);
  const [subbarSlot, setSubbarSlot] = useState<HTMLDivElement | null>(null);
  const [subbarCount, setSubbarCount] = useState(0);
  const [ownActionsCount, setOwnActionsCount] = useState(0);
  const setTitle = useCallback((id: symbol, text: string | null) => {
    setTitleOverrides(prev => {
      if (text == null) {
        return prev.some(item => item.id === id) ? prev.filter(item => item.id !== id) : prev;
      }
      if (prev.length > 0 && prev[prev.length - 1].id === id && prev[prev.length - 1].text === text) {
        return prev;
      }
      return [...prev.filter(item => item.id !== id), { id, text }];
    });
  }, []);
  const registerSubbar = useCallback((ownActions: boolean) => {
    setSubbarCount(n => n + 1);
    if (ownActions) setOwnActionsCount(n => n + 1);
    return () => {
      setSubbarCount(n => Math.max(0, n - 1));
      if (ownActions) setOwnActionsCount(n => Math.max(0, n - 1));
    };
  }, []);
  const frameApi = useMemo<StationFrameApi>(() => ({ subbarSlot, setTitle, registerSubbar }), [subbarSlot, setTitle, registerSubbar]);
  return { titleOverrides, setSubbarSlot, subbarCount, ownActionsCount, frameApi };
}

/** Shared final-mock window chrome (.mock-win + .mock-ramp + optional 34px .shell-v2-station-subbar)
 *  for top-level views outside ShellV2StationFrame (such as Home). Children use useStationMockFrame,
 *  useStationFrameTitle, and StationSubbar just like stations. */
export function MockWindowFrame({ title, testId, className, heading, headingTestId, headingTabIndex, headingRef, actions, children }: {
  title: string;
  testId?: string;
  className?: string;
  heading?: boolean;
  headingTestId?: string;
  headingTabIndex?: number;
  headingRef?: Ref<HTMLHeadingElement>;
  /** Page controls drawn inside the title bar (Chat), so the page needs no second row for them. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { titleOverrides, setSubbarSlot, subbarCount, frameApi } = useStationFrameState();
  const hasSubbar = subbarCount > 0;
  const activeRampTitle = (titleOverrides.length > 0 ? titleOverrides[titleOverrides.length - 1].text : null) ?? title;
  return (
    <section
      className={className ? `shell-v2-station-panel mock-win ${className}` : "shell-v2-station-panel mock-win"}
      data-testid={testId}
    >
      <header className="shell-v2-station-header mock-ramp" data-testid="shell-v2-station-ramp">
        {heading
          ? <h1 ref={headingRef} tabIndex={headingTabIndex} data-testid={headingTestId} className="mock-px shell-v2-station-ramp-title">{activeRampTitle}</h1>
          : <span className="mock-px shell-v2-station-ramp-title">{activeRampTitle}</span>}
        {actions}
        <span className="mock-win-btns" aria-hidden="true">
          <span className="mock-win-btn-min" />
          <span className="mock-win-btn-max" />
          <span className="mock-win-btn-close" />
        </span>
      </header>
      <div className="shell-v2-station-subbar" data-testid="shell-v2-station-subbar" data-merged={hasSubbar || undefined} hidden={!hasSubbar || undefined}>
        <div ref={setSubbarSlot} className="shell-v2-station-subbar-slot" hidden={!hasSubbar || undefined} />
      </div>
      <div className="shell-v2-station-body">
        <StationFrameContext.Provider value={frameApi}>
          {children}
        </StationFrameContext.Provider>
      </div>
    </section>
  );
}

export function ShellV2StationFrame({ tab, station, project, projectName, screenId, artifactId, owner, hideTitle, hidden, notice }: {
  tab: StationTab;
  station?: StationDescriptor;
  project: string;
  projectName: string;
  screenId?: string;
  artifactId?: string;
  owner: boolean;
  /** Cockpit: the strip already names the station, so the panel header drops its own title. */
  hideTitle?: boolean;
  /** Keep the station mounted (preserving unsaved state such as Wireframe drafts) while Decide is shown. */
  hidden?: boolean;
  /** Optional plain status notice shown above the station body (e.g. missing route fallback). */
  notice?: ReactNode;
}) {
  const view = useStationProject(project);
  const skinOn = useSkin();
  const ownMockFrame = skinOn && tab.id === "timeline";
  const [pin, setPin] = useState(false);
  const [tag, setTag] = useState("");
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
  const { titleOverrides, setSubbarSlot, subbarCount, ownActionsCount, frameApi } = useStationFrameState();
  const readOnly = useLocalReadOnly();
  const link = useRunnerLink();
  const schedulerFresh = useStationSchedulerFresh();
  const inChat = useFoldReady("f15", menu);
  const zones = skyZonesFor(view);
  const overlord = zones.overlord.member;
  const pins = view ? pinsForSquad(view).pinned : [];
  const lanes = pins.flatMap(({ lane, lead, brainstorm }) => {
    const agent = isLive(lead) ? lead.agent : isLive(brainstorm) ? brainstorm.agent : null;
    return agent ? [{ id: lane.id, label: lane.name, agent }] : [];
  });
  const Body = station?.Body;
  const label = station?.label ?? tab.label;
  const forLine = station?.forLine ?? tab.forLine;
  const lookingAt = tag || (screenId ? `Screen ${screenId}` : artifactId ? `Mock ${artifactId}` : label);
  const displayOnly = Boolean(station?.readOnly);
  const canSend = !displayOnly && owner && !readOnly && !DEMO;
  const unavailable = sending || !canSend;
  // New look: Send to stays pressable and its menu says why nothing can be sent.
  const cannotSend = displayOnly || canSend ? null
    : DEMO ? "This is a demo, so nothing can be sent."
      : readOnly ? "This window is view only, so it cannot send messages."
        : "Only the owner's device can send messages.";
  const member = tab.role === "overlord" ? overlord : tab.role === "riffbot" ? zones.riffbot.member
    : lanes.find(lane => lane.id === tab.id)?.agent;
  const mascot = mascotRoleFor(tab.role);
  // A lead station stands for every lane lead: "+N" counts the other live lanes, and only while the link confirms them.
  const moreLanes = tab.role === "lead" && link === "up" ? Math.max(0, lanes.length - 1) : 0;
  const agentName = member && ("agent" in member ? member.agent.title : member.title);

  // The One Chat box shows about six lines: the ask goes first, and "Looking at" only when it says more than "Station".
  // "Looking at" stays above "Project", so a draft without it is never part of a pinned one (the copy check in toLane).
  const spot = `${lookingAt === label ? "" : `Looking at: ${lookingAt}\n`}Project: ${projectName}\nStation: ${label}`;
  const laneMessage = `${LANE_ASK}\n${spot}`;

  /** One Chat fold F15 (docs/PLAN_DESK_ONECHAT_FOLD.md, flag vs.onechat.fold.f15): the lane gets the next One Chat send and the
   *  station context waits in the draft. Flag off, or no One Chat composer: the old direct send. */
  async function toLane(agentId: string, lane: string) {
    if (oneChatFoldOn("f0") && oneChatFoldOn("f15") && oneChatOnScreen()) await openOneChat();
    const chatId = foldTarget("f15");
    if (!chatId) {
      // The menu said nothing would be sent, so a chat that closed since then never turns the click into a send.
      if (inChat) { setResult({ text: skinOn ? "The chat just closed. Nothing was sent. Pick again." : "One Chat just closed. Nothing was sent. Pick the lane again.", error: true }); return; }
      return send(agentId, laneMessage, `Sent to ${lane}.`);
    }
    const target = getPaseoState().agents.get(agentId);
    if (!target || target.archivedAt || target.status === "closed") {
      setResult({ text: "This agent is no longer available.", error: true });
      return;
    }
    setOneChatRecipient(agentId);
    // Picking another lane for the same spot moves the draft; it does not add a second copy.
    if (getDraft(`${chatId}:draft`).includes(laneMessage)) focusOneChat(chatId);
    else prefillOverlordChat(chatId, laneMessage);
    setResult({ text: `Added to the One Chat draft for ${lane}. Nothing was sent. Press Send in One Chat to send.` });
  }

  async function send(agentId: string, message: string, success: string) {
    const key = JSON.stringify([agentId, message]);
    if (!canSend || getDeviceRole() !== "owner" || getLocalReadOnly() || pending.has(key)) return;
    const target = getPaseoState().agents.get(agentId);
    if (!target || target.archivedAt || target.status === "closed") {
      setResult({ text: "This agent is no longer available.", error: true });
      return;
    }
    pending.add(key);
    setSending(true);
    setResult(undefined);
    try {
      await sendMessage(agentId, message);
      setResult({ text: success });
    } catch (error) {
      setResult({ text: error instanceof Error ? error.message : "Could not send. Try again.", error: true });
    } finally {
      pending.delete(key);
      setSending(false);
    }
  }

  const mockTitle = projectName ? `${label}: ${projectName}` : label;
  const mockFrame = skinOn && !ownMockFrame;
  const hasSubbar = mockFrame && subbarCount > 0;
  const hasOwnActions = mockFrame && ownActionsCount > 0;
  const activeRampTitle = (mockFrame && titleOverrides.length > 0 ? titleOverrides[titleOverrides.length - 1].text : null) ?? mockTitle;

  return (
    <section
      className={mockFrame ? "shell-v2-station-panel mock-win" : "shell-v2-station-panel"}
      data-testid="shell-v2-station-panel"
      data-looking-at={lookingAt}
      data-mock-own-frame={ownMockFrame || undefined}
      hidden={hidden || undefined}
      aria-labelledby={`station-tab-${tab.id}`}
    >
      {!ownMockFrame && (mockFrame ? <>
        <header className="shell-v2-station-header mock-ramp" data-testid="shell-v2-station-ramp">
          <span className="mock-px shell-v2-station-ramp-title">{activeRampTitle}</span>
          <span className="mock-win-btns" aria-hidden="true">
            <span className="mock-win-btn-min" />
            <span className="mock-win-btn-max" />
            <span className="mock-win-btn-close" />
          </span>
        </header>
        <div className="shell-v2-station-subbar" data-testid="shell-v2-station-subbar" data-merged={hasSubbar || undefined}>
          <div ref={setSubbarSlot} className="shell-v2-station-subbar-slot" hidden={!hasSubbar || undefined} />
          {!displayOnly && !hasOwnActions && <div className="shell-v2-station-actions" data-merged={hasSubbar || undefined}>
            <button type="button" className="mock-t" aria-pressed={pin} onClick={() => { setPin(!pin); setMenu(false); }}>
              {pin ? "Click what’s wrong" : "Pin a hit"}
            </button>
            <button type="button" className="mock-t" title="Add this to the right-side chat draft. Nothing is sent."
              onClick={() => {
                setMenu(false);
                const id = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId ?? overlord?.agent.id;
                if (!id) { setResult({ text: "No chat is open to add this to.", error: true }); return; }
                setOneChatRecipient(null);
                prefillOverlordChat(id, `${spot}\n`);
                setResult({ text: "Added to the Overlord chat draft. Nothing was sent." });
              }}>Ask Overlord</button>
            <button type="button" className="mock-t" aria-expanded={menu} title={cannotSend ?? undefined} onClick={() => { setMenu(!menu); setPin(false); }}>
              Send to ▾
            </button>
          </div>}
          {!hasSubbar && <div className="shell-v2-station-subbar-meta">
            {agentName && <span className="shell-v2-station-agent" title={`Agent: ${agentName}`}>{agentName}</span>}
            {(!Body || (link === "up" && schedulerFresh)) ? <span className="shell-v2-station-badge">{Body ? "Live" : "Concept"}</span>
              : <UnknownNote className="shell-v2-station-unknown" testId="shell-v2-station-unknown" />}
          </div>}
        </div>
      </> : <header className="shell-v2-station-header">
        {mascot && <MascotBadge role={mascot} more={moreLanes} moreLabel={`${moreLanes} more live ${moreLanes === 1 ? "lane" : "lanes"}`} />}
        {!hideTitle && <strong>{label}</strong>}
        {agentName && <span className="shell-v2-station-agent" title={`Agent: ${agentName}`}>{agentName}</span>}
        {(!Body || (link === "up" && schedulerFresh)) ? <span className="shell-v2-station-badge">{Body ? "Live" : "Concept"}</span>
          : <UnknownNote className="shell-v2-station-unknown" testId="shell-v2-station-unknown" />}
        <span className="shell-v2-station-badge">{projectName}</span>
        {!displayOnly && <div className="shell-v2-station-actions">
          <button type="button" aria-pressed={pin} onClick={() => { setPin(!pin); setMenu(false); }}>
            {pin ? "Click what’s wrong" : "Pin a hit"}
          </button>
          <button type="button" title="Add this to the right-side chat draft. Nothing is sent."
            onClick={() => {
              setMenu(false);
              // The One Chat is the only chat: its current recipient (the Overlord, or the lead it falls back to) takes the draft.
              const id = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId ?? overlord?.agent.id;
              if (!id) { setResult({ text: "No chat is open to add this to.", error: true }); return; }
              setOneChatRecipient(null); // a lane picked in the menu does not take this one
              prefillOverlordChat(id, `${spot}\n`);
              setResult({ text: "Added to the Overlord chat draft. Nothing was sent." });
            }}>Ask Overlord</button>
          <button type="button" aria-expanded={menu} disabled={!canSend} onClick={() => { setMenu(!menu); setPin(false); }}>
            Send to lane ▾
          </button>
        </div>}
      </header>)}
      {!ownMockFrame && menu && <div className="shell-v2-station-menu" aria-label={skinOn ? "Send to" : "Send to lane"}>
        {skinOn && cannotSend && <span role="status">{cannotSend}</span>}
        {!(skinOn && cannotSend) && <>
        {lanes.length === 0 && <span>No agent chat is open in this project.</span>}
        {inChat && lanes.length > 0 && <span>Adds this to the One Chat draft. Nothing is sent until you press Send in One Chat. For:</span>}
        {lanes.map(({ id, label: lane, agent }) =>
          <button key={id} type="button" disabled={unavailable} onClick={() => {
            setMenu(false);
            void toLane(agent.id, lane);
          }}>{lane}</button>)}
        </>}
      </div>}
      {!ownMockFrame && !displayOnly && pin && <div className="shell-v2-station-for">Click what looks wrong, then Ask Overlord.</div>}
      {!ownMockFrame && !mockFrame && Body && forLine && <p className="shell-v2-station-for">{forLine}</p>}
      {notice}
      <div className="shell-v2-station-body" data-pinning={pin || undefined} onClickCapture={event => {
        if (!pin || !(event.target instanceof Element)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = event.target.closest("[data-tag], [aria-label], button, a, [title]") ?? event.target;
        setTag((target.getAttribute("data-tag") || target.getAttribute("aria-label")
          || target.getAttribute("title") || target.textContent || label).trim().slice(0, 120) || label);
        setPin(false);
      }}>
        <StationFrameContext.Provider value={mockFrame ? frameApi : null}>
          {!Body ? <StationConceptCard description={station?.forLine ?? tab.forLine} />
            : project || tab.id === "usage" || tab.id === "gallery"
              ? <Body project={project} screenId={screenId} artifactId={artifactId} />
              : <p className="shell-v2-station-empty">Choose a project to open this station.</p>}
        </StationFrameContext.Provider>
      </div>
      {result && <p className="shell-v2-station-result" role={result.error ? "alert" : "status"}>{result.text}</p>}
    </section>
  );
}
