import { useLaneStages } from "./LaneStageBadges";
import { projectHasAuthorizedWork } from "./laneStage";
import { openBriefEditor } from "./pinActions";
import { ThinkingSpacePill } from "./ThinkingSpacePill";

export function ChatPromiseStatus({ active, teamId, projectName, laneId, laneName }: {
  active: boolean;
  teamId?: string;
  projectName: string;
  laneId: string;
  laneName: string;
}) {
  const stages = useLaneStages(active && !!teamId);
  const lanes = teamId ? stages?.[teamId] : undefined;
  const noAuthorizedWork = projectHasAuthorizedWork(lanes) === false;
  const openPromises = teamId && laneId
    ? () => openBriefEditor({
      squadId: teamId, laneId, laneName,
      initialView: lanes?.[laneId]?.hasAuthorizedPromise ? "authorized" : "all",
    })
    : undefined;
  return (
    <span className="chat-promise-status">
      <ThinkingSpacePill onOpenPromises={openPromises} />
      {noAuthorizedWork && (openPromises ? (
        <button type="button" className="chat-promise-empty" onClick={openPromises} title={`View proposals for ${laneName}`}>
          No authorized work in {projectName} · View {laneName} proposals
        </button>
      ) : <span className="muted">No authorized work in {projectName}</span>)}
    </span>
  );
}
