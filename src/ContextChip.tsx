import { useEffect, useState } from "react";
import { contextDirectionParts, formatContextBuild, latestContextBuild, messageSource, type ContextBuild } from "./contextChipLogic";
import type { PaseoAgent } from "./agentTypes";
import { laneDisplayName } from "./boringLocation";
import { usePaseo } from "./paseo";
import { getTeams, teamForAgent, UNASSIGNED, useTeams } from "./teams";
import "./contextChip.css";

const inFlight = new Map<string, Promise<ContextBuild | undefined>>();

function fetchBuild(teamId: string) {
  const active = inFlight.get(teamId);
  if (active) return active;
  const query = new URLSearchParams({ project: teamId, since: new Date(0).toISOString() });
  const request = fetch(`/__vibesquad/versions?${query}`)
    .then(async response => response.ok ? latestContextBuild((await response.json()).versions) : undefined)
    .catch(() => undefined)
    .finally(() => inFlight.delete(teamId));
  inFlight.set(teamId, request);
  return request;
}

export function ContextChip({ teamId, laneId }: { teamId: string; laneId?: string }) {
  useTeams();
  const team = getTeams().find(item => item.id === teamId);
  const [build, setBuild] = useState<{ teamId: string; version?: ContextBuild }>();
  useEffect(() => {
    if (!teamId || teamId === UNASSIGNED.id) return;
    let active = true;
    const refresh = () => void fetchBuild(teamId).then(version => { if (active) setBuild({ teamId, version }); });
    refresh();
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 60_000);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [teamId]);

  if (!teamId || teamId === UNASSIGNED.id) return null;
  const lane = laneId ? laneDisplayName(team ?? { id: teamId, lanes: [] }, laneId) : undefined;
  const project = team?.name ?? teamId;
  const location = lane ? `${project} › ${lane}` : project;
  const direction = contextDirectionParts(team?.direction);
  const settings = contextDirectionParts({ priority: team?.direction?.priority, autonomy: team?.direction?.autonomy });
  const version = build?.teamId === teamId ? build.version : undefined;
  const summary = version && formatContextBuild(version);
  const details = summary && version ? `${summary.label} (${version.versionId})` : undefined;
  const title = [direction, location, details].filter(Boolean).join(" · ");
  return <span className="vs-context-chip vs-project-context" data-testid="context-chip" title={title} aria-label={title}>
    {team?.direction?.hold && <span className="vs-context-direction">Hold · </span>}
    {settings && <span className="vs-context-direction vs-context-extra">{settings} · </span>}
    <span>{location}</span>
    {summary && <span className="vs-context-extra"> · {summary.label} <span className="vs-context-build-id">{summary.shortId}</span></span>}
  </span>;
}

export function AgentContextChip({ agent }: { agent: PaseoAgent }) {
  useTeams();
  const { team, laneId } = teamForAgent(agent);
  // Match the chat header's labelled lane when cwd inference lands on the project hub.
  const chatLane = agent.labels?.lane?.trim() || agent.labels?.lead?.trim() || laneId;
  return <ContextChip teamId={team.id} laneId={chatLane || undefined} />;
}

export function SourceChatChip({ sourceRef, chat }: { sourceRef?: string; chat?: string }) {
  const { agents } = usePaseo();
  const source = messageSource(sourceRef);
  if (!source) return null;
  const name = agents.get(source.agentId)?.title || chat || source.agentId;
  return <span className="vs-context-chip" data-testid="source-chat-chip" title={sourceRef}>from {name}</span>;
}
