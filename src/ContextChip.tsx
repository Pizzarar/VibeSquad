import { useEffect, useState } from "react";
import { formatContextChip, latestBuildId, messageSource } from "./contextChipLogic";
import type { PaseoAgent } from "./agentTypes";
import { laneDisplayName } from "./boringLocation";
import { usePaseo } from "./paseo";
import { getTeams, teamForAgent, UNASSIGNED, useTeams } from "./teams";
import "./contextChip.css";

const inFlight = new Map<string, Promise<string | undefined>>();

function fetchBuild(teamId: string) {
  const active = inFlight.get(teamId);
  if (active) return active;
  const query = new URLSearchParams({ project: teamId, since: new Date(0).toISOString() });
  const request = fetch(`/__vibesquad/versions?${query}`)
    .then(async response => response.ok ? latestBuildId((await response.json()).versions) : undefined)
    .catch(() => undefined)
    .finally(() => inFlight.delete(teamId));
  inFlight.set(teamId, request);
  return request;
}

export function ContextChip({ teamId, laneId }: { teamId: string; laneId?: string }) {
  useTeams();
  const team = getTeams().find(item => item.id === teamId);
  const [build, setBuild] = useState<{ teamId: string; id?: string }>();
  useEffect(() => {
    if (!teamId || teamId === UNASSIGNED.id) return;
    let active = true;
    const refresh = () => void fetchBuild(teamId).then(id => { if (active) setBuild({ teamId, id }); });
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
  const label = formatContextChip(team?.name ?? teamId, laneId && laneDisplayName(team ?? { id: teamId, lanes: [] }, laneId),
    build?.teamId === teamId ? build.id : undefined, team?.direction);
  return <span className="vs-context-chip" data-testid="context-chip" title={label}>{label}</span>;
}

export function AgentContextChip({ agent }: { agent: PaseoAgent }) {
  useTeams();
  const { team, laneId } = teamForAgent(agent);
  return <ContextChip teamId={team.id} laneId={laneId || team.id} />;
}

export function SourceChatChip({ sourceRef, chat }: { sourceRef?: string; chat?: string }) {
  const { agents } = usePaseo();
  const source = messageSource(sourceRef);
  if (!source) return null;
  const name = agents.get(source.agentId)?.title || chat || source.agentId;
  return <span className="vs-context-chip" data-testid="source-chat-chip" title={sourceRef}>from {name}</span>;
}
