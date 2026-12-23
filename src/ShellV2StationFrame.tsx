import { useState, useSyncExternalStore } from "react";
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
import { readSkin, SKIN_EVENT } from "./shellV2Logic";
import { MascotBadge } from "./ShellV2Weird";
import { mascotRoleFor } from "./shellV2WeirdAssets";
import { skyZonesFor } from "./skyZonesLogic";
import type { StationTab } from "./stations/catalog";
import { StationConceptCard } from "./stations/StationConceptCard";
import { useStationProject } from "./stations/project";
import type { StationDescriptor } from "./stations/types";
import { getDeviceRole, getLocalReadOnly, useLocalReadOnly } from "./userName";

const pending = new Set<string>();
const LANE_ASK = "Review this part of the station and draft a Promise for owner approval before building.";
const subscribeSkin = (notify: () => void) => {
  window.addEventListener(SKIN_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(SKIN_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
};

export function ShellV2StationFrame({ tab, station, project, projectName, screenId, artifactId, owner, hideTitle, hidden }: {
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
}) {
  const view = useStationProject(project);
  const skinOn = useSyncExternalStore(subscribeSkin, readSkin, () => false);
  const ownMockFrame = skinOn && tab.id === "timeline";
  const [pin, setPin] = useState(false);
  const [tag, setTag] = useState("");
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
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
      if (inChat) { setResult({ text: "One Chat just closed. Nothing was sent. Pick the lane again.", error: true }); return; }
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
          <span className="mock-px shell-v2-station-ramp-title">{mockTitle}</span>
          <span className="mock-win-btns" aria-hidden="true">
            <span className="mock-win-btn-min" />
            <span className="mock-win-btn-max" />
            <span className="mock-win-btn-close" />
          </span>
        </header>
        <div className="shell-v2-station-subbar" data-testid="shell-v2-station-subbar">
          {!displayOnly && <div className="shell-v2-station-actions">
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
            <button type="button" className="mock-t" aria-expanded={menu} disabled={!canSend} onClick={() => { setMenu(!menu); setPin(false); }}>
              Send to lane ▾
            </button>
          </div>}
          <div className="shell-v2-station-subbar-meta">
            {agentName && <span className="shell-v2-station-agent">{agentName}</span>}
            {(!Body || (link === "up" && schedulerFresh)) ? <span className="shell-v2-station-badge">{Body ? "Live" : "Concept"}</span>
              : <UnknownNote className="shell-v2-station-unknown" testId="shell-v2-station-unknown" />}
          </div>
        </div>
      </> : <header className="shell-v2-station-header">
        {mascot && <MascotBadge role={mascot} more={moreLanes} moreLabel={`${moreLanes} more live ${moreLanes === 1 ? "lane" : "lanes"}`} />}
        {!hideTitle && <strong>{label}</strong>}
        {agentName && <span className="shell-v2-station-agent">{agentName}</span>}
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
      {!ownMockFrame && menu && <div className="shell-v2-station-menu" aria-label="Send to lane">
        {lanes.length === 0 && <span>No live lanes in this project.</span>}
        {inChat && lanes.length > 0 && <span>Adds this to the One Chat draft. Nothing is sent until you press Send in One Chat. For:</span>}
        {lanes.map(({ id, label: lane, agent }) =>
          <button key={id} type="button" disabled={unavailable} onClick={() => {
            setMenu(false);
            void toLane(agent.id, lane);
          }}>{lane}</button>)}
      </div>}
      {!ownMockFrame && !displayOnly && pin && <div className="shell-v2-station-for">Click what looks wrong, then Ask Overlord.</div>}
      {!ownMockFrame && !mockFrame && Body && forLine && <p className="shell-v2-station-for">{forLine}</p>}
      <div className="shell-v2-station-body" data-pinning={pin || undefined} onClickCapture={event => {
        if (!pin || !(event.target instanceof Element)) return;
        event.preventDefault();
        event.stopPropagation();
        const target = event.target.closest("[data-tag], [aria-label], button, a, [title]") ?? event.target;
        setTag((target.getAttribute("data-tag") || target.getAttribute("aria-label")
          || target.getAttribute("title") || target.textContent || label).trim().slice(0, 120) || label);
        setPin(false);
      }}>
        {!Body ? <StationConceptCard description={station?.forLine ?? tab.forLine} />
          : project || tab.id === "usage" || tab.id === "gallery"
            ? <Body project={project} screenId={screenId} artifactId={artifactId} />
            : <p className="shell-v2-station-empty">Choose a project to open this station.</p>}
      </div>
      {result && <p className="shell-v2-station-result" role={result.error ? "alert" : "status"}>{result.text}</p>}
    </section>
  );
}
