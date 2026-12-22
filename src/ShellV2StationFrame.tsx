import { useState } from "react";
import { useRunnerLink, useStationSchedulerFresh } from "./WorkingSignal";
import { bustUrl } from "./boringBusts";
import { DEMO } from "./demoFlag";
import { isLive, pinsForSquad } from "./pins";
import { getPaseoState, sendMessage } from "./paseo";
import { prefillOverlordChat } from "./prefillOverlordChat";
import { skyZonesFor } from "./skyZonesLogic";
import type { StationTab } from "./stations/catalog";
import { StationConceptCard } from "./stations/StationConceptCard";
import { useStationProject } from "./stations/project";
import type { StationDescriptor } from "./stations/types";
import { getDeviceRole, getLocalReadOnly, useLocalReadOnly } from "./userName";

const pending = new Set<string>();

export function ShellV2StationFrame({ tab, station, project, projectName, screenId, artifactId, owner, hideTitle }: {
  tab: StationTab;
  station?: StationDescriptor;
  project: string;
  projectName: string;
  screenId?: string;
  artifactId?: string;
  owner: boolean;
  /** Cockpit: the strip already names the station, so the panel header drops its own title. */
  hideTitle?: boolean;
}) {
  const view = useStationProject(project);
  const [pin, setPin] = useState(false);
  const [tag, setTag] = useState("");
  const [menu, setMenu] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ text: string; error?: boolean }>();
  const readOnly = useLocalReadOnly();
  const link = useRunnerLink();
  const schedulerFresh = useStationSchedulerFresh();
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
  const agentName = member && ("agent" in member ? member.agent.title : member.title);

  async function send(agentId: string, text: string, success: string) {
    const message = `Project: ${projectName}\nStation: ${label}\nLooking at: ${lookingAt}\n\n${text}`;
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

  return (
    <section className="shell-v2-station-panel" data-testid="shell-v2-station-panel" data-looking-at={lookingAt} aria-labelledby={`station-tab-${tab.id}`}>
      <header className="shell-v2-station-header">
        <img src={bustUrl(tab.role)} alt="" width={24} height={24} title={agentName || undefined} />
        {!hideTitle && <strong>{label}</strong>}
        {agentName && <span className="shell-v2-station-agent">{agentName}</span>}
        {(!Body || (link === "up" && schedulerFresh)) && <span className="shell-v2-station-badge">{Body ? "Live" : "Concept"}</span>}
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
              prefillOverlordChat(id, `Project: ${projectName}\nStation: ${label}\nLooking at: ${lookingAt}\n`);
              setResult({ text: "Added to the Overlord chat draft. Nothing was sent." });
            }}>Ask Overlord</button>
          <button type="button" aria-expanded={menu} disabled={!canSend} onClick={() => { setMenu(!menu); setPin(false); }}>
            Send to lane ▾
          </button>
        </div>}
      </header>
      {menu && <div className="shell-v2-station-menu" aria-label="Send to lane">
        {lanes.length === 0 && <span>No live lanes in this project.</span>}
        {lanes.map(({ id, label: lane, agent }) =>
          <button key={id} type="button" disabled={unavailable} onClick={() => {
            setMenu(false);
            void send(agent.id, "Review this part of the station and draft a Promise for owner approval before building.", `Sent to ${lane}.`);
          }}>{lane}</button>)}
      </div>}
      {!displayOnly && pin && <div className="shell-v2-station-for">Click what looks wrong, then Ask Overlord.</div>}
      {Body && forLine && <p className="shell-v2-station-for">{forLine}</p>}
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
